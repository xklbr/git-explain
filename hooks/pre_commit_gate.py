#!/usr/bin/env python3
"""Hook PreToolUse (Bash): antes de un `git commit` real abre `revisar` y pide tu aprobación.

Solo biblioteca estándar. Cualquier error interno termina en exit 0 sin salida.
"""
import json
import os
import re
import shlex
import shutil
import subprocess
import sys

SEPARATORS = set("();|&")
ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
WRAPPERS = {"env", "command", "exec", "time", "nohup"}


def _newlines_to_semicolons(command):
    """Convierte los saltos de línea fuera de comillas en `;` (shlex los trata como espacio)."""
    out, quote, escaped = [], None, False
    for ch in command:
        if escaped:
            escaped = False
        elif ch == "\\" and quote != "'":
            escaped = True
        elif quote:
            if ch == quote:
                quote = None
        elif ch in "'\"":
            quote = ch
        elif ch == "\n":
            ch = " ; "
        out.append(ch)
    return "".join(out)


def _segments(command):
    lex = shlex.shlex(_newlines_to_semicolons(command), posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    segment = []
    for tok in lex:
        if tok and set(tok) <= SEPARATORS:
            if segment:
                yield segment
            segment = []
        else:
            segment.append(tok)
    if segment:
        yield segment


def commit_dirs(command, cwd):
    """Directorios desde los que corre cada `git commit` real del comando (sin --dry-run ni GATE=off)."""
    found = []
    for seg in _segments(command):
        gate_off, i = False, 0
        while i < len(seg) and (ENV_ASSIGN.match(seg[i]) or seg[i] in WRAPPERS):
            gate_off = gate_off or seg[i] == "GIT_EXPLAIN_GATE=off"
            i += 1
        if i >= len(seg):
            continue
        if seg[i] == "cd":
            args = [a for a in seg[i + 1:] if a != "--"]
            target = os.path.expanduser(args[0]) if args else os.path.expanduser("~")
            if "$" not in target and "`" not in target:
                cwd = os.path.normpath(os.path.join(cwd, target))
            continue
        if os.path.basename(seg[i]) != "git":
            continue
        where, j = cwd, i + 1
        while j < len(seg) and seg[j].startswith("-"):
            if seg[j] == "-C" and j + 1 < len(seg):
                where = os.path.normpath(os.path.join(where, os.path.expanduser(seg[j + 1])))
                j += 2
            elif seg[j] in ("-c", "--git-dir", "--work-tree", "--namespace"):
                j += 2
            else:
                j += 1
        if j < len(seg) and seg[j] == "commit" and not gate_off:
            if not any(a.startswith("--dry-run") for a in seg[j + 1:]):
                found.append(where)
    return found


def _git(repo, *args):
    env = dict(os.environ, GIT_OPTIONAL_LOCKS="0")
    done = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, timeout=10, env=env)
    return done.stdout.strip() if done.returncode == 0 else ""


def repo_with_changes(dirs):
    for d in dirs:
        root = _git(d, "rev-parse", "--show-toplevel")
        if root and _git(root, "status", "--porcelain"):
            return os.path.normpath(root)
    return None


def parent_args():
    out = subprocess.run(["ps", "-o", "args=", "-p", str(os.getppid())], capture_output=True, text=True, timeout=5)
    return out.stdout.split()


def non_interactive():
    """Heurística: la documentación de hooks no define un campo ni variable para `-p`/SDK,
    así que se mira si el proceso padre (claude) se lanzó con -p o --print."""
    return any(a in ("-p", "--print") for a in parent_args()[1:])


def pane_command(revisar, repo, env=None):
    env = os.environ if env is None else env
    rex, tmux = shutil.which("rex"), shutil.which("tmux")
    if env.get("REX_BLOCK") and rex:
        return [rex, "split", "-b", env["REX_BLOCK"], "-c", repo, "--", revisar, repo]
    if env.get("TMUX") and tmux:
        target = ["-t", env["TMUX_PANE"]] if env.get("TMUX_PANE") else []
        return [tmux, "split-window", "-h", *target, "-c", repo, revisar, repo]
    return None


def already_open(repo):
    lines = subprocess.run(["ps", "-axo", "args="], capture_output=True, text=True, timeout=5).stdout.splitlines()
    for line in lines:
        line = line.strip()
        if line.endswith(" " + repo):
            prefix = line[: -len(repo) - 1].split()
            if prefix and os.path.basename(prefix[-1]) in ("revisar", "git_explain.py"):
                return True
    return False


def decide(data, env=None):
    """Devuelve el motivo del `ask` o None si no hay que intervenir."""
    env = os.environ if env is None else env
    if data.get("tool_name") != "Bash" or data.get("agent_id"):
        return None
    if env.get("GIT_EXPLAIN_GATE") == "off":
        return None
    command = (data.get("tool_input") or {}).get("command") or ""
    dirs = commit_dirs(command, data.get("cwd") or os.getcwd())
    if not dirs or non_interactive():
        return None
    repo = repo_with_changes(dirs)
    if not repo:
        return None
    q = shlex.quote(repo)
    revisar = shutil.which("revisar")
    if not revisar:
        return ("`revisar` no está instalado, así que no se pudo mostrar la revisión. "
                "Instálalo con `uv tool install git+https://github.com/xklbr/git-explain` (ver INSTALAR.md) "
                "o desactiva este aviso con GIT_EXPLAIN_GATE=off. ¿Confirmas el commit sin revisar?")
    if already_open(repo):
        return f"Ya hay un panel de `revisar` abierto para {repo}. Revisa los cambios y aprueba o rechaza el commit."
    cmd = pane_command(revisar, repo)
    if cmd:
        try:
            subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10, check=True)
            return f"Se abrió `revisar` en un panel lateral para {repo}. Revisa los cambios y aprueba o rechaza el commit."
        except (OSError, subprocess.SubprocessError):
            pass
    return (f"Revisa los cambios antes de confirmar: ejecuta `revisar {q}` en otra terminal "
            "y luego aprueba o rechaza el commit aquí.")


def main():
    try:
        reason = decide(json.load(sys.stdin))
        if reason:
            print(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "ask",
                "permissionDecisionReason": reason,
            }}))
    except Exception:
        pass
    sys.exit(0)


if __name__ == "__main__":
    main()
