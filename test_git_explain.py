#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["textual==8.2.8"]
# ///
"""Pruebas con repos git temporales y un `claude` falso en el PATH. Ejecuta: uv run --script test_git_explain.py"""
import asyncio
import contextlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import git_explain as ge  # noqa: E402

FAKE = """#!{py}
import json, os, re, sys, time
a = sys.argv[1:]
log = open(os.environ["FAKE_LOG"], "a")
if a[:2] == ["auth", "status"]:
    log.write(json.dumps({{"auth": True, "env": [k for k in os.environ if k.startswith("ANTHROPIC")]}}) + "\\n")
    print(json.dumps({{"authMethod": os.environ.get("FAKE_AUTH", "claude.ai"), "apiProvider": "firstParty", "subscriptionType": "max"}}))
    sys.exit()
data = sys.stdin.read()
log.write(json.dumps({{"argv": a, "stdin": data, "env": [k for k in os.environ if k.startswith(("ANTHROPIC", "CLAUDE_CODE_USE"))]}}) + "\\n")
log.close()
ids = re.findall(r"^\\[(L\\d+)\\]", data, re.M)
time.sleep(float(os.environ.get("FAKE_DELAY", "0")))
if os.environ.get("FAKE_FAIL") == "1":
    print(json.dumps({{"type": "result", "is_error": True, "result": "boom"}}))
    sys.exit()
ids = ids[:-1] if os.environ.get("FAKE_SKIP") == "1" else ids
inferred = "(sin evidencia)" in data
print(json.dumps({{"type": "rate_limit_event", "rate_limit_info": {{"status": "allowed", "isUsingOverage": os.environ.get("FAKE_OVERAGE") == "1"}}}}))
print(json.dumps({{"type": "result", "is_error": False, "structured_output": {{"items": [
    {{"id": i, "what": "QUE " + i, "why": "PORQUE " + i, "why_inferred": inferred}} for i in ids] + [{{"id": "X9", "what": "", "why": "", "why_inferred": True}}]}}}}))
"""


def sh(cwd, *args):
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    return subprocess.run(["git", "-c", "commit.gpgsign=false", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout


def write(root, rel, text):
    p = Path(root, rel)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def mk_repo(root, name, files):
    d = os.path.join(root, name)
    os.makedirs(d)
    sh(d, "init", "-q", "-b", "main")
    for rel, text in files.items():
        write(d, rel, text)
    sh(d, "add", "-A")
    sh(d, "commit", "-q", "-m", "init")
    return d


NUMS = "".join(f"linea {i}\n" for i in range(1, 31))


def mk_world(root):
    """alpha: 40 archivos de una línea + one.py con 3 hunks; beta: main.py y .env (sensible)."""
    a = mk_repo(root, "alpha", {"src/one.py": NUMS, "src/two.py": NUMS, **{f"f{i:02}.dat": "a\nb\nc\n" for i in range(40)}})
    for i in range(40):
        write(a, f"f{i:02}.dat", "a\nB\nc\n")
    write(a, "src/one.py", NUMS.replace("linea 5\n", "cinco = 5\n").replace("linea 15\n", "quince\n").replace("linea 25\n", "veinticinco\n"))
    write(a, "src/two.py", NUMS.replace("linea 10\n", "diez\n"))
    b = mk_repo(root, "beta", {"main.py": NUMS, ".env": "A=1\nB=2\n"})
    write(b, "main.py", NUMS.replace("linea 3\n", "tres\n"))
    write(b, ".env", "A=1\nB=SECRETO\n")
    return a, b


@contextlib.contextmanager
def sandbox():
    """Directorio temporal + `claude` falso en el PATH + credenciales de API en el entorno (que deben limpiarse)."""
    saved = (dict(os.environ), ge.CACHE_DIR, ge.PROJECTS_DIR, ge.REST, ge.Claude)
    made = []

    class Recording(ge.Claude):  # para esperar a los hilos del pool antes de restaurar CACHE_DIR
        def __init__(self):
            super().__init__()
            made.append(self)

    ge.Claude = Recording
    with tempfile.TemporaryDirectory() as tmp:
        tmp = os.path.realpath(tmp)
        os.makedirs(tmp + "/bin")
        fake = Path(tmp, "bin", "claude")
        fake.write_text(FAKE.format(py=sys.executable))
        fake.chmod(0o755)
        # el `claude` real nunca debe ser alcanzable desde las pruebas: se quitan del PATH los directorios que lo tengan
        keep = [d for d in os.environ["PATH"].split(os.pathsep) if not os.path.exists(os.path.join(d, "claude"))]
        os.environ.update(PATH=os.pathsep.join([tmp + "/bin", *keep]), FAKE_LOG=tmp + "/log", ANTHROPIC_API_KEY="sk-ant-x",
                          ANTHROPIC_BASE_URL="http://x", CLAUDE_CODE_USE_BEDROCK="1")
        assert shutil.which("claude") == tmp + "/bin/claude", "el claude real no debe usarse en las pruebas"
        os.environ.pop("FAKE_AUTH", None)
        ge.REST = 0.15
        ge.CACHE_DIR, ge.PROJECTS_DIR = Path(tmp, "cache"), Path(tmp, "projects")
        ge.PROJECTS_DIR.mkdir()
        world = os.path.join(tmp, "world")
        os.makedirs(world)
        try:
            yield tmp, world
        finally:
            for c in made:
                c.shutdown()  # mata los procesos: un hilo en vuelo falla sin escribir en la caché
                for th in list(c.pool._threads):  # espera acotada: sandbox() corre dentro del bucle, y un hilo que espera
                    th.join(0.5)  # a call_from_thread no puede terminar hasta que el bucle vuelva a correr
            os.environ.clear()
            os.environ.update(saved[0])
            ge.CACHE_DIR, ge.PROJECTS_DIR, ge.REST, ge.Claude = saved[1:]


def log_of(tmp):
    p = Path(tmp, "log")
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def calls(tmp):
    return [e for e in log_of(tmp) if "argv" in e]


async def until(pilot, cond, t=15):
    end = time.time() + t
    while not cond():
        assert time.time() < end, "tiempo agotado esperando la condición"
        await pilot.pause(0.05)


async def boot(app, pilot):
    await until(pilot, lambda: app.ready)
    await pilot.pause()


def row_of(app, path, kind="+", nth=0):
    ix = [i for i, r in enumerate(app.view.rows) if r.kind == "line" and r.f.path == path and r.ln.k == kind]
    return ix[nth]


async def click_star(app, pilot, path, kind="+", nth=0):
    v = app.view
    i = row_of(app, path, kind, nth)
    v.scroll_to(y=max(0, i - 3), animate=False)
    await pilot.pause()
    await pilot.click(ge.DiffView, offset=(1, i - int(v.scroll_y)))
    await pilot.pause()


def run(coro):
    asyncio.run(coro)


# ------------------------------------------------------------------ git
def test_parse_patch_line_numbers():
    patch = "--- a/x\n+++ b/x\n@@ -10,4 +20,5 @@ ctx\n a\n-b\n+B\n+C\r\n d\n\\ No newline at end of file\n"
    (h,), binary = ge.parse_patch(patch)
    assert not binary and h.header.startswith("@@ -10,4 +20,5")
    got = [(l.k, l.old, l.new, l.text) for l in h.lines]
    assert got == [(" ", 10, 20, "a"), ("-", 11, None, "b"), ("+", None, 21, "B"), ("+", None, 22, "C"), (" ", 12, 23, "d")], got


def test_clean_strips_controls():
    s = ge.clean("a\x1b[31mred\x07\tb\x9b")
    assert "\x1b" not in s and "\x07" not in s and "\x9b" not in s and "  " in s


def test_repo_cases():
    with sandbox() as (tmp, world):
        r = mk_repo(world, "r", {"a.txt": "1\n2\n3\n4\n5\n", "viejo.txt": "uno\ndos\ntres\ncuatro\ncinco\nseis\n", "gone.txt": "x\n",
                                 "dir con espacio/ñandú ü.txt": "x\ny\n", "b.bin": "ok\n"})
        write(r, "a.txt", "1\n2\nTRES\n4\n5\n")
        sh(r, "mv", "viejo.txt", "nuevo.txt")
        write(r, "nuevo.txt", "uno\ndos\ntres\ncuatro\ncinco\nSEIS\n")
        os.remove(os.path.join(r, "gone.txt"))
        write(r, "dir con espacio/ñandú ü.txt", "x\nz\n")
        write(r, "sin seguimiento.txt", "n1\nn2\r\n")
        Path(r, "b.bin").write_bytes(b"\0\1\2")
        Path(r, "latin.txt").write_bytes(b"caf\xe9\n")
        before = {p: os.stat(os.path.join(r, ".git", p)).st_mtime_ns for p in ("index",)}
        repos, errors = ge.load_all(r)
        assert not errors and len(repos) == 1
        files = {f.path: f for f in repos[0].files}
        assert set(files) == {"a.txt", "nuevo.txt", "gone.txt", "dir con espacio/ñandú ü.txt", "sin seguimiento.txt", "b.bin", "latin.txt"}, set(files)
        a = files["a.txt"].hunks[0].lines
        assert [(l.k, l.old, l.new, l.text) for l in a if l.k != " "] == [("-", 3, None, "3"), ("+", None, 3, "TRES")]
        assert files["nuevo.txt"].status == "R" and files["nuevo.txt"].old == "viejo.txt" and (files["nuevo.txt"].add, files["nuevo.txt"].dele) == (1, 1)
        assert files["gone.txt"].status == "D" and files["gone.txt"].dele == 1
        assert files["sin seguimiento.txt"].status == "A" and [l.text for l in files["sin seguimiento.txt"].hunks[0].lines] == ["n1", "n2"]
        assert files["b.bin"].note.startswith("Archivo binario") and not files["b.bin"].hunks
        assert "\ufffd" in files["latin.txt"].hunks[0].lines[0].text
        assert files["dir con espacio/ñandú ü.txt"].add == 1
        assert repos[0].branch == "main"
        after = {p: os.stat(os.path.join(r, ".git", p)).st_mtime_ns for p in ("index",)}
        assert before == after and not os.path.exists(os.path.join(r, ".git", "index.lock")), "git no debe escribir"


def test_no_commits_and_worktree():
    with sandbox() as (tmp, world):
        n = os.path.join(world, "nuevo")
        os.makedirs(n)
        sh(n, "init", "-q", "-b", "main")
        write(n, "staged.txt", "s\n")
        sh(n, "add", "staged.txt")
        write(n, "free.txt", "f\n")
        (repo,), _ = ge.load_all(n)
        assert {f.path for f in repo.files} == {"staged.txt", "free.txt"} and repo.branch == "main"
        base = mk_repo(world, "base", {"a.txt": "1\n"})
        wt = os.path.join(world, "wt")
        sh(base, "worktree", "add", "-q", "-b", "otra", wt)
        assert os.path.isfile(os.path.join(wt, ".git"))
        write(wt, "a.txt", "2\n")
        repos, _ = ge.load_all(world)  # descubre repos debajo, incluido el worktree con `.git` archivo
        assert sorted(os.path.basename(r.path) for r in repos) == ["nuevo", "wt"], [r.path for r in repos]


def test_scrubbed_env_and_privacy_names():
    with sandbox():
        env = ge.scrubbed_env()
        assert not [k for k in env if k.startswith(("ANTHROPIC_", "CLAUDE_CODE_USE_"))] and "PATH" in env
    for p in (".env", ".ENV.local", "a/id_rsa.pub", "x/Server.PEM", "my.key", "AWS_Credentials.json", "client_secret.json"):
        assert ge.blocked_reason(p), p
    for p in ("package-lock.json", "a/yarn.lock", "app.min.js", "dist/x.js"):
        assert ge.blocked_reason(p), p
    assert not ge.blocked_reason("src/app.py")


# ------------------------------------------------------------------- UI
def test_scroll_fold_sidebar():
    async def go():
        with sandbox() as (tmp, world):
            a, b = mk_world(world)
            app = ge.GitExplain(world)
            app.user_pause = True
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                v, ids = app.view, [f.id for f in app.visible_files()]
                first_beta = next(i for i, r in enumerate(v.rows) if r.f.repo.path == os.path.realpath(b) and r.kind == "repo")
                first_alpha = next(i for i, r in enumerate(v.rows) if r.kind == "repo")
                v.scroll_to(y=first_beta, animate=False)
                await pilot.pause()
                assert app.cur[0] == os.path.realpath(b), app.cur
                assert "beta" in str(app.query_one("#hrepo").render()) and "rama main" in str(app.query_one("#hrepo").render())
                v.scroll_to(y=first_alpha + 3, animate=False)
                await pilot.pause()
                assert app.cur[0] == os.path.realpath(a)
                # la barra lateral sigue al archivo actual (hay más archivos que filas visibles)
                last_alpha = [f for f in app.visible_files() if f.repo.path == os.path.realpath(a)][-1]
                app.jump(last_alpha)
                await pilot.pause()
                assert app.cur == last_alpha.id and app.side.scroll_y > 0
                idx = next(i for i, (k, o) in enumerate(app.side.items) if k == "file" and o is last_alpha)
                assert app.side.scroll_y <= idx < app.side.scroll_y + app.side.size.height
                # plegar beta con un clic en el nombre: sus filas desaparecen y el scroll lo salta
                bi = next(i for i, (k, o) in enumerate(app.side.items) if k == "repo" and o.path == os.path.realpath(b))
                app.side.scroll_to(y=bi, animate=False)
                await pilot.pause()
                await pilot.click(ge.Side, offset=(3, bi - int(app.side.scroll_y)))
                await pilot.pause()
                assert os.path.realpath(b) in app.folded and not any(r.f.repo.path == os.path.realpath(b) for r in v.rows if r.key[0] < 10**9)
                assert [f.id for f in app.visible_files()] == [i for i in ids if i[0] != os.path.realpath(b)]
                await pilot.click(ge.Side, offset=(3, bi - int(app.side.scroll_y)))  # desplegar
                await pilot.pause()
                assert os.path.realpath(b) not in app.folded
                # el último archivo puede llegar a ser el actual aunque sea corto
                app.jump(app.visible_files()[-1])
                await pilot.pause()
                assert app.cur == app.visible_files()[-1].id
                # Tab / Shift+Tab
                await pilot.press("shift+tab")
                assert app.cur == app.visible_files()[-2].id
                await pilot.press("tab")
                assert app.cur == app.visible_files()[-1].id
    run(go())


async def settle(app, pilot, extra=0.6):
    """Espera a que no haya procesos en curso y el número de llamadas deje de crecer."""
    last, since = -1, time.time()
    n = lambda: len(calls(os.environ["FAKE_LOG"].rsplit("/", 1)[0]))
    while True:
        await pilot.pause(0.05)
        if app.running or n() != last:
            last, since = n(), time.time()
        elif time.time() - since > extra:
            return


def path_of(c):
    return re.search(r"^ARCHIVO: (.*)$", c["stdin"], re.M).group(1)


def paths(tmp):
    return [path_of(c) for c in calls(tmp)]


def boxes(app, path=None):
    return [r.text[0] for r in app.view.rows if r.kind == "box" and (path is None or r.f.path == path)]


def stripped(app, i):
    return "".join(s.text for s in app.view.render_line(i - int(app.view.scroll_y)))


def lines_of(f):
    return [l for h in f.hunks for l in h.lines if l.ck is not None]


def test_prefetch_only_visible_and_ahead_closed_by_default():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                v = app.view
                vis = {r.ln.unit.uhash for r in v.rows[:v.size.height] if r.ln and r.ln.k != " "}
                assert 1 <= len(calls(tmp)) <= len(vis) + ge.AHEAD, (len(calls(tmp)), len(vis))
                ps = paths(tmp)
                assert "f39.dat" not in ps and "src/two.py" not in ps and "main.py" not in ps, ps
                f0 = app.visible_files()[0]
                assert app.counter(f0)[0] == app.counter(f0)[1] > 0, "precargada"
                assert not boxes(app) and not app.opened, "cerradas por defecto: ninguna caja aunque la precarga terminó"
                assert "✦" in stripped(app, row_of(app, "f00.dat", "+", 0))
                assert all(e["env"] == [] for e in calls(tmp))
                assert "auto" in str(app.query_one("#stat").render()) and "pausa" not in str(app.query_one("#stat").render())
    run(go())


def test_fast_scroll_makes_no_calls():
    async def go():
        with sandbox() as (tmp, world):
            a, b = mk_world(world)
            app = ge.GitExplain(world)
            app.user_pause = True
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                app.user_pause = False
                v = app.view
                first_beta = next(i for i, r in enumerate(v.rows) if r.f.repo.path == os.path.realpath(b) and r.kind == "repo")
                for k in range(24):  # cada paso llega antes de que reposen REST segundos
                    v.scroll_to(y=(k * 7) % first_beta, animate=False)
                    await pilot.pause(0.03)
                    assert not calls(tmp), "no debe llamar a Claude mientras se hace scroll rápido"
                v.scroll_to(y=first_beta, animate=False)
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                assert set(paths(tmp)) == {"main.py"}, paths(tmp)  # .env está bloqueado y nada más es visible
    run(go())


def test_errors_do_not_loop_and_pause_after_two_failures():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            os.environ["FAKE_FAIL"] = "1"
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: app.err_pause)
                await settle(app, pilot, 0.8)
                n = len(calls(tmp))
                assert 2 <= n <= ge.MAX_PROCS + 1 and app.err_pause == "2 fallos seguidos", (n, app.err_pause)
                s = str(app.query_one("#stat").render())
                assert "auto en pausa (2 fallos seguidos)" in s, s
                # un reintento manual con éxito reanuda el modo automático
                del os.environ["FAKE_FAIL"]
                f = app.visible_files()[0]
                bad = next(l for l in lines_of(f) if app.units.get(l.unit.uhash) and app.units[l.unit.uhash].status == "err")
                app.toggle(f, bad)
                await until(pilot, lambda: not app.err_pause and app.units[bad.unit.uhash].status == "ok")
                await settle(app, pilot)
                assert len(calls(tmp)) > n and "pausa" not in str(app.query_one("#stat").render())
    run(go())


def test_p_toggles_pause_and_resumes_after_errors():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            os.environ["FAKE_FAIL"] = "1"
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: app.err_pause)
                await settle(app, pilot)
                n = len(calls(tmp))
                del os.environ["FAKE_FAIL"]
                await pilot.press("p")  # reanuda (también limpia el motivo del error)
                assert not app.paused()
                await until(pilot, lambda: len(calls(tmp)) > n)
                await settle(app, pilot)
                await pilot.press("p")
                assert app.user_pause and "auto en pausa (pausa manual)" in str(app.query_one("#stat").render())
                m = len(calls(tmp))
                app.view.scroll_to(y=20, animate=False)
                await pilot.pause(0.6)
                assert len(calls(tmp)) == m, "en pausa no se llama a Claude"
    run(go())


def test_show_all_and_hide_all_keep_prefetch_going():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                f = next(f for f in app.visible_files() if f.path == "src/two.py")
                app.jump(f)
                await pilot.press("a")
                await until(pilot, lambda: len(boxes(app, "src/two.py")) >= 4 and any("QUE L1" in t for t in boxes(app, "src/two.py")))
                assert app.counter(f) == (1, 1) and len(app.opened) == 1
                await pilot.press("o")
                assert not app.opened and not boxes(app, "src/two.py") and app.counter(f) == (1, 1)
                n = len(calls(tmp))
                g = next(g for g in app.visible_files() if g.path == "f20.dat")
                assert "f20.dat" not in paths(tmp)
                app.jump(g)
                await until(pilot, lambda: "f20.dat" in paths(tmp))
                assert len(calls(tmp)) > n, "ocultar todo no detiene la precarga"
    run(go())


def test_rows_do_not_move_when_prefetch_arrives_nor_when_open_box_fills_in():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            app = ge.GitExplain(world)
            app.user_pause = True
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                v = app.view
                keys0, y0 = list(v.keys), v.scroll_y
                app.user_pause = False
                app.note_scroll()
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                assert v.keys == keys0 and v.scroll_y == y0, "la precarga de líneas cerradas no mueve ninguna fila"
                # con una línea abierta encima de la superior, su caja al llegar no mueve la línea superior
                os.environ["FAKE_DELAY"] = "0.8"
                f = next(f for f in app.visible_files() if f.path == "src/one.py")
                app.user_pause = True
                app.jump(f)
                await pilot.pause()
                l = lines_of(f)[0]
                app.toggle(f, l)  # pide a mano y muestra «Explicando…»
                await pilot.pause()
                v.scroll_to(y=row_of(app, "src/one.py", "+", 0), animate=False)
                await pilot.pause()
                key0 = v.rows[int(v.scroll_y)].key
                await until(pilot, lambda: any("QUE" in t for t in boxes(app, "src/one.py")))
                assert v.rows[int(v.scroll_y)].key == key0, (key0, v.rows[int(v.scroll_y)].key)
    run(go())


def test_blocked_file_note_no_star_no_calls():
    async def go():
        with sandbox() as (tmp, world):
            a, b = mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                f = next(f for f in app.visible_files() if f.path == ".env")
                app.jump(f)
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                assert f.block and any(r.kind == "note" and r.f is f and "No se explica" in r.text for r in app.view.rows)
                assert not boxes(app, ".env") and ".env" not in paths(tmp)
                assert not any("SECRETO" in c["stdin"] for c in calls(tmp))
                assert app.counter(f)[0] == 0
                li = row_of(app, ".env", "+", 0)
                assert "✦" not in stripped(app, li)
                app.view.cursor = (f.id, 0, 0)
                app.action_toggle_cursor()
                await pilot.pause(0.3)
                assert ".env" not in paths(tmp)
                mi = row_of(app, "main.py", "+", 0)
                app.view.scroll_to(y=max(0, mi - 3), animate=False)
                await pilot.pause()
                assert any(g in stripped(app, mi) for g in "✦…·")
    run(go())


def test_cache_hit_spawns_nothing():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
            n = len(calls(tmp))
            assert n and list(ge.CACHE_DIR.glob("*.json"))
            app2 = ge.GitExplain(world)
            async with app2.run_test(size=(120, 30)) as pilot:
                await boot(app2, pilot)
                f = app2.visible_files()[0]
                await until(pilot, lambda: app2.counter(f)[0] == app2.counter(f)[1])
                assert not app2.running, "un acierto de caché no usa hueco"
                await settle(app2, pilot)
                assert len(calls(tmp)) == n, "la caché no debe lanzar procesos"
                assert app2.claude.lookup(f, lines_of(f)[0].unit) is not None
                app2.toggle(f, lines_of(f)[0])
                assert any("QUE L1" in t for t in boxes(app2)) and len(calls(tmp)) == n
    run(go())


def test_missing_ids_requested_twice_not_cached_failed_box_can_close():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            os.environ["FAKE_SKIP"] = "1"
            app = ge.GitExplain(world)
            app.user_pause = True
            async with app.run_test(size=(120, 40)) as pilot:
                await boot(app, pilot)
                f = next(f for f in app.visible_files() if f.path == "src/two.py")
                app.jump(f)
                await pilot.pause()
                app.user_pause = False
                app.note_scroll()
                await until(pilot, lambda: paths(tmp).count("src/two.py") >= 2)
                await settle(app, pilot)
                assert paths(tmp).count("src/two.py") == 2, paths(tmp)  # una repetición, no más
                assert not list(ge.CACHE_DIR.glob("*.json")), "una respuesta incompleta no se cachea"
                assert app.counter(f) == (0, 1) and not boxes(app)
                miss = next(l for l in lines_of(f) if l.ck[1] not in app.units[l.unit.uhash].items)
                assert "!" in stripped(app, row_of(app, "src/two.py", miss.k, 0 if miss.k == "-" else 0))
                app.user_pause = True
                app.toggle(f, miss)  # abrir una línea que faltó la reintenta
                await until(pilot, lambda: any("no devolvió" in t for t in boxes(app, "src/two.py")))
                await settle(app, pilot)
                n = len(calls(tmp))
                app.toggle(f, miss)  # cerrar no reintenta: no hay trampa
                assert not boxes(app, "src/two.py") and len(calls(tmp)) == n
                del os.environ["FAKE_SKIP"]
                app.toggle(f, miss)
                await until(pilot, lambda: app.counter(f) == (1, 1) and any("QUE" in t for t in boxes(app, "src/two.py")))
                assert len(calls(tmp)) > n
    run(go())


def test_reveal_hide_one_line_no_extra_call_and_open_while_pending():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                f = app.visible_files()[0]
                await until(pilot, lambda: app.counter(f)[0] == app.counter(f)[1])
                await settle(app, pilot)
                n, v = len(calls(tmp)), app.view
                keys0 = list(v.keys)
                ls = lines_of(f)
                await click_star(app, pilot, "f00.dat", "+", 0)  # el icono revela solo esa línea
                assert app.opened == {ls[0].ck} and len(boxes(app)) == 4 and len(calls(tmp)) == n
                assert "QUE L1" in boxes(app)[1]
                await click_star(app, pilot, "f00.dat", "+", 0)
                assert not app.opened and not boxes(app) and v.keys == keys0 and len(calls(tmp)) == n
                # abrir una línea pendiente muestra «Explicando…» y se rellena al llegar
                os.environ["FAKE_DELAY"] = "0.8"
                app.user_pause = True
                g = next(g for g in app.visible_files() if g.path == "src/one.py")
                app.jump(g)
                await pilot.pause()
                l = lines_of(g)[0]
                app.toggle(g, l)
                assert app.units[l.unit.uhash].status == "pending" and boxes(app, "src/one.py") == ["Explicando…"]
                assert "…" in stripped(app, row_of(app, "src/one.py", "+", 0))
                await until(pilot, lambda: any("QUE" in t for t in boxes(app, "src/one.py")))
                assert "✦" in stripped(app, row_of(app, "src/one.py", "+", 0))
    run(go())


def test_only_added_lines_and_one_icon_for_pure_removals():
    async def go():
        with sandbox() as (tmp, world):
            base = "#!/bin/sh\nVERSION=\"$1\"\na\nb\nrm -f tmp1\nrm -f tmp2\nc\nd\nold1\nold2\ne\n"
            r = mk_repo(world, "dep", {"deploy.sh": base})
            write(r, "deploy.sh", base.replace('VERSION="$1"', 'VERSION="${1:?uso}"').replace("rm -f tmp1\nrm -f tmp2\n", "")
                  .replace("old1\nold2\n", "new1\nnew2\nnew3\n"))
            (repo,), _ = ge.load_all(r)
            f = repo.files[0]
            assert len(f.hunks) == 1
            ex = [(l.k, l.text) for l in lines_of(f)]
            assert ex == [("+", 'VERSION="${1:?uso}"'), ("-", "rm -f tmp1"), ("+", "new1"), ("+", "new2"), ("+", "new3")], ex
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 40)) as pilot:
                await boot(app, pilot)
                f = app.visible_files()[0]
                await until(pilot, lambda: app.counter(f) == (5, 5))
                await settle(app, pilot)
                assert len(app.view.chg) == 5 and app.counter(f) == (5, 5)
                icon = lambda k, n: stripped(app, row_of(app, "deploy.sh", k, n))[1]
                assert icon("+", 0) == "✦" and icon("-", 0) == " ", "reemplazo: icono solo en la línea añadida"
                assert icon("-", 1) == "✦" and icon("-", 2) == " ", "bloque solo de eliminaciones: un icono en su primera línea"
                assert icon("-", 3) == " " and icon("-", 4) == " " and icon("+", 3) == "✦", "bloque mixto: solo las añadidas"
                # las líneas sin icono no hacen nada al hacer clic
                await click_star(app, pilot, "deploy.sh", "-", 0)
                await click_star(app, pilot, "deploy.sh", "-", 2)
                assert not app.opened
                # el falso recibió exactamente los ids explicables y el diff completo como contexto
                cs = calls(tmp)
                assert len(cs) == 1
                data = cs[0]["stdin"]
                assert re.findall(r"^\[(L\d+)\]", data, re.M) == ["L1", "L2", "L3", "L4", "L5"]
                assert "     - VERSION=" in data and "     - rm -f tmp2" in data and "     - old1" in data and "[L2] - rm -f tmp1" in data
                # abrir la línea del bloque de eliminaciones muestra su explicación bajo esa línea
                await click_star(app, pilot, "deploy.sh", "-", 1)
                assert any("QUE L2" in t for t in boxes(app))
                assert app.view.rows[row_of(app, "deploy.sh", "-", 1) + 1].kind == "box"
    run(go())


def test_translation_catalogs_are_read_only_but_i18n_code_is_explained():
    catalogs = ["src/locales/es-419.json", "src/i18n/locales/fr-ca.json", "src/i18n/es.json", "locales/en/common.json",
                "ios/de.lproj/Localizable.strings", "po/app.pot", "lib/l10n/app_es.arb"]
    explained = ["scripts/sync-i18n.mjs", "src/locales/index.ts", "src/locales/locales.test.ts", "src/i18n/routes.json",
                 "src/i18n/helpers.ts", "src/data/i18n/load-locale-messages.ts", "scripts/i18n-untranslated-allowlist.json",
                 "next-i18next.config.js"]
    for c in catalogs:
        assert ge.blocked_reason(c) == "son textos de traducción; se muestran solo para leerlos.", c
    for e in explained:
        assert ge.blocked_reason(e) is None, e


def test_docs_are_read_only_but_config_text_is_explained():
    for b in ["README.md", "docs/a.txt", "CHANGELOG.markdown", "notes/Todo.TXT"]:
        assert ge.blocked_reason(b) == "es documentación; se muestra solo para leerla.", b
    for e in ["requirements-dev.txt", "requirements.txt", "constraints-py311.txt", "CMakeLists.txt", "page.mdx", "src/app.py"]:
        assert ge.blocked_reason(e) is None, e


def test_symbol_only_lines_are_not_explainable():
    def ex(old, new):
        h = ge.Hunk("@@")
        h.lines = [ge.Line("-", i, None, t) for i, t in enumerate(old, 1)] + [ge.Line("+", None, i, t) for i, t in enumerate(new, 1)]
        e = ge.explainable(h.lines)
        return [(l.k, l.text) for l in h.lines if id(l) in e]
    assert ex(["a = 1"], ["a = 2", "}", ""]) == [("+", "a = 2")]
    assert ex(["    return x;", "  }"], ["}"]) == [("-", "    return x;")], "solo símbolos añadidos: primera eliminada con contenido"
    assert ex(["}", "  foo()"], []) == [("-", "  foo()")]
    assert ex(["}", ");"], ["", "  }"]) == [], "sin contenido en ninguna: nada se explica"
    assert ex(["x"], ["_", "ñ", "7"]) == [("+", "_"), ("+", "ñ"), ("+", "7")]


def test_symbol_only_hunk_makes_no_call():
    async def go():
        with sandbox() as (tmp, world):
            r = mk_repo(world, "sym", {"a.js": "f(1);\n}\n)\n", "b.js": "x\n"})
            write(r, "a.js", "f(1);\n};\n))\n")  # solo cambian símbolos
            write(r, "b.js", "x\ny\n")
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                fa = next(f for f in app.visible_files() if f.path == "a.js")
                assert not lines_of(fa) and app.counter(fa) == (0, 0)
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                assert paths(tmp) == ["b.js"], paths(tmp)
                app.view.cursor = None
                assert all(r.ln is None or r.ln.ck is None for r in app.view.rows if r.f is fa), "sin iconos ni paradas"
    run(go())


def test_closing_brace_replacing_code_gets_icon_on_first_removed_line():
    async def go():
        with sandbox() as (tmp, world):
            r = mk_repo(world, "br", {"a.js": "a\nreal_code(1);\nmore();\nz\n"})
            write(r, "a.js", "a\n}\nz\n")
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                f = app.visible_files()[0]
                assert [(l.k, l.text) for l in lines_of(f)] == [("-", "real_code(1);")]
                await until(pilot, lambda: app.counter(f) == (1, 1))
                await settle(app, pilot)
                assert stripped(app, row_of(app, "a.js", "-", 0))[1] == "✦"
                assert stripped(app, row_of(app, "a.js", "-", 1))[1] == " " and stripped(app, row_of(app, "a.js", "+", 0))[1] == " "
                data = calls(tmp)[0]["stdin"]
                assert re.findall(r"^\[(L\d+)\]", data, re.M) == ["L1"] and "     + }" in data and "     - more();" in data
    run(go())


def test_new_visible_units_requested_on_fold_and_resize_without_scroll():
    async def go():
        with sandbox() as (tmp, world):
            a, b = mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 14)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                before = set(paths(tmp))
                assert "main.py" not in before
                await pilot.resize_terminal(120, 60)
                await until(pilot, lambda: set(paths(tmp)) > before)  # más unidades visibles sin tocar el scroll
                await settle(app, pilot)
                await pilot.resize_terminal(120, 14)
                await pilot.pause()
                alpha = next(r for r in app.repos if r.path == os.path.realpath(a))
                app.side_click("repo", alpha)  # plegar alpha: beta sube a la pantalla
                await until(pilot, lambda: "main.py" in paths(tmp))
    run(go())


def test_opened_state_survives_reload_fold_and_resize():
    async def go():
        with sandbox() as (tmp, world):
            a, b = mk_world(world)
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                f = app.visible_files()[0]
                await until(pilot, lambda: app.counter(f)[0] == app.counter(f)[1])
                app.toggle(f, lines_of(f)[0])
                assert len(boxes(app)) == 4
                await pilot.press("r")
                await until(pilot, lambda: not app.loading)
                await pilot.pause(0.3)
                assert len(boxes(app)) == 4 and len(app.opened) == 1
                alpha = next(r for r in app.repos if r.path == os.path.realpath(a))
                app.side_click("repo", alpha)
                assert not boxes(app)
                app.side_click("repo", alpha)
                assert len(boxes(app)) == 4
                await pilot.resize_terminal(100, 40)
                await pilot.pause(0.3)
                assert len(app.opened) == 1 and boxes(app)
    run(go())


def test_overage_pauses_auto():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            os.environ["FAKE_OVERAGE"] = "1"
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: app.claude.halt)
                await settle(app, pilot)
                assert 1 <= len(calls(tmp)) <= ge.MAX_PROCS
                s = str(app.query_one("#stat").render())
                assert "crédito extra" in s and "auto en pausa" in s, s
                n = len(calls(tmp))
                app.view.scroll_to(y=25, animate=False)
                await pilot.pause(0.6)
                assert len(calls(tmp)) == n
    run(go())


def test_wrong_auth_pauses_auto_and_reload_resumes():
    async def go():
        with sandbox() as (tmp, world):
            mk_world(world)
            os.environ["FAKE_AUTH"] = "console"
            app = ge.GitExplain(world)
            async with app.run_test(size=(120, 30)) as pilot:
                await boot(app, pilot)
                await until(pilot, lambda: app.err_pause)
                await settle(app, pilot)
                assert not calls(tmp) and any(e.get("auth") for e in log_of(tmp)), "sin sesión de suscripción no hay llamadas -p"
                assert "auto en pausa (sin sesión de suscripción)" in str(app.query_one("#stat").render())
                del os.environ["FAKE_AUTH"]
                await pilot.press("r")
                await until(pilot, lambda: calls(tmp))
                await settle(app, pilot)
                assert not app.err_pause and app.counter(app.visible_files()[0])[0] > 0
    run(go())


def test_evidence_and_why_inferred_and_icon_toggle():
    async def go():
        with sandbox() as (tmp, world):
            a, b = mk_world(world)
            tr = {"type": "user", "message": {"role": "user", "content": "cambia cinco a cinco = 5 por favor"}, "timestamp": "2026-12-01T10:00:00Z"}
            ed = {"type": "assistant", "timestamp": "2026-12-01T10:00:05Z", "message": {"role": "assistant", "content": [
                {"type": "text", "text": "Listo, definí la constante"},
                {"type": "tool_use", "name": "Edit", "input": {"file_path": os.path.join(a, "src/one.py"), "old_string": "linea 5", "new_string": "cinco = 5"}}]}}
            Path(ge.PROJECTS_DIR, "p").mkdir()
            Path(ge.PROJECTS_DIR, "p", "s.jsonl").write_text("\n".join(json.dumps(x, separators=(",", ":")) for x in (tr, ed)) + "\n")
            app = ge.GitExplain(world)
            app.user_pause = True
            async with app.run_test(size=(120, 40)) as pilot:
                await boot(app, pilot)
                f = next(f for f in app.visible_files() if f.path == "src/one.py")
                app.jump(f)
                await pilot.pause()
                app.user_pause = False
                await pilot.press("a")
                await until(pilot, lambda: app.counter(f)[0] == 3 and not app.running)
                one = [c for c in calls(tmp) if path_of(c) == "src/one.py"]
                assert any("cambia cinco" in c["stdin"] for c in one), "la evidencia de la sesión llega al prompt"
                labels = boxes(app, "src/one.py")
                assert "Por qué" in labels and "Por qué (deducido)" in labels, labels
                # el clic en el icono cierra y vuelve a abrir una línea (sin llamadas nuevas)
                app.user_pause = True
                n = len(calls(tmp))
                await click_star(app, pilot, "src/one.py", "+", 0)
                assert len(app.opened) == 2 and app.counter(f)[0] == 3
                await click_star(app, pilot, "src/one.py", "+", 0)
                assert len(app.opened) == 3 and len(calls(tmp)) == n
    run(go())


def test_nested_repos_and_dir_rules():
    with sandbox() as (tmp, world):
        outer = mk_repo(world, "outer", {"a.txt": "1\n"})
        inner = mk_repo(outer, "libs/inner", {"b.txt": "1\n"})
        deep = mk_repo(world, "x/y/deep", {"c.txt": "1\n"})
        for r, f in ((outer, "a.txt"), (inner, "b.txt"), (deep, "c.txt")):
            write(r, f, "2\n")
        real = os.path.realpath
        assert sorted(ge.find_repos(world)) == sorted(map(real, (outer, inner, deep)))
        assert sorted(ge.find_repos(outer)) == sorted(map(real, (outer, inner)))  # DIR es el toplevel: incluye anidados
        assert ge.find_repos(os.path.join(outer, "libs")) == [real(outer)]  # subcarpeta de un repo: solo ese repo
        assert ge.find_repos(inner) == [real(inner)]
        repos, errors = ge.load_all(world)
        assert len(repos) == 3 and not errors


def test_prompt_trims_context_not_diff():
    with sandbox() as (tmp, world):
        r = mk_repo(world, "r", {"a.txt": "x\n" * 5})
        write(r, "a.txt", "x\n" * 4 + "y\n")
        (repo,), _ = ge.load_all(r)
        f = repo.files[0]
        u = f.hunks[0].lines[-1].unit
        c = ge.Claude()
        try:
            ev = "e" * 70_000
            text = c.prompt_input(f, u, ev)
            assert len(text) <= ge.MAX_INPUT and "[L1] + y" in text and "     - x" in text
            big = ge.Unit(f, f.hunks[0], [ge.Line("+", None, i, "z" * 100) for i in range(1, 900)], "h")
            try:
                c.prompt_input(f, big, "")
                raise AssertionError("debía rechazar un diff demasiado grande")
            except ge.ExplainError as e:
                assert "demasiado grande" in str(e)
        finally:
            c.shutdown()


def test_load_errors_are_named():
    with sandbox() as (tmp, world):
        mk_repo(world, "ok", {"a.txt": "1\n"})
        write(os.path.join(world, "ok"), "a.txt", "2\n")
        os.makedirs(os.path.join(world, "roto", ".git"))  # .git inválido
        repos, errors = ge.load_all(world)
        assert len(repos) == 1 and len(errors) == 1 and errors[0].startswith("roto: "), errors


def real_cache():
    d = Path.home() / ".cache" / "git-explain"
    return sorted(x.name for x in d.iterdir()) if d.exists() else []


if __name__ == "__main__":
    fails = 0
    cache_before = real_cache()
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            t = time.time()
            try:
                fn()
                print(f"ok    {name} ({time.time() - t:.1f}s)")
            except Exception as e:  # noqa: BLE001
                import traceback
                traceback.print_exc()
                fails += 1
                print(f"FALLA {name}: {e!r}")
    if real_cache() != cache_before:
        print("FALLA la caché real ~/.cache/git-explain cambió durante las pruebas:", set(real_cache()) ^ set(cache_before))
        fails += 1
    sys.exit(1 if fails else 0)
