"""Pruebas del hook hooks/pre_commit_gate.py. Ejecuta: python3 -m unittest test_pre_commit_gate -v"""
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HOOK = Path(__file__).resolve().parent / "hooks" / "pre_commit_gate.py"
sys.path.insert(0, str(HOOK.parent))
import pre_commit_gate as gate  # noqa: E402


def fake(bin_dir, name, body="exit 0"):
    path = Path(bin_dir) / name
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return path


def make_repo(root, dirty=True):
    subprocess.run(["git", "init", "-q", root], check=True)
    if dirty:
        (Path(root) / "a.txt").write_text("x\n")
    return os.path.realpath(root)


class CommitDetection(unittest.TestCase):
    CWD = "/work/repo"
    CASES = [
        ("git commit -m x", ["/work/repo"]),
        ("git add -A && git commit -m x", ["/work/repo"]),
        ("git -C /other commit -m x", ["/other"]),
        ("git -C sub commit -m x", ["/work/repo/sub"]),
        ("cd /other && git commit -m x", ["/other"]),
        ("(cd /other; git commit -am x)", ["/other"]),
        ("FOO=1 BAR=2 git commit -m x", ["/work/repo"]),
        ("env FOO=1 git -c user.name=a commit -m x", ["/work/repo"]),
        ("git add .\ngit commit -m 'a\nb'", ["/work/repo"]),
        ('git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"', ["/work/repo"]),
        ("git commit --dry-run", []),
        ("git commit -n --dry-run -m x", []),
        ("GIT_EXPLAIN_GATE=off git commit -m x", []),
        ('echo "git commit"', []),
        ("git log --grep commit", []),
        ("git status && git diff", []),
        ("git commit-tree abc", []),
        ("echo 'git commit' | cat", []),
    ]

    def test_table(self):
        for command, expected in self.CASES:
            with self.subTest(command=command):
                self.assertEqual(gate.commit_dirs(command, self.CWD), expected)


class Decisions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bin = os.path.join(self.tmp.name, "bin")
        os.mkdir(self.bin)
        self.repo = make_repo(os.path.join(self.tmp.name, "repo"))
        self.data = {"tool_name": "Bash", "cwd": self.repo, "tool_input": {"command": "git commit -m x"}}
        env = {"PATH": f"{self.bin}:/usr/bin:/bin"}
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        p = mock.patch.object(gate, "parent_args", return_value=["claude"])
        p.start()
        self.addCleanup(p.stop)
        fake(self.bin, "revisar")

    def test_skips(self):
        clean = make_repo(os.path.join(self.tmp.name, "clean"), dirty=False)
        cases = {
            "subagente": dict(self.data, agent_id="agent-1"),
            "no es commit": dict(self.data, tool_input={"command": "git status"}),
            "repo sin cambios": dict(self.data, cwd=clean),
            "otra herramienta": dict(self.data, tool_name="Edit"),
        }
        for name, data in cases.items():
            with self.subTest(name):
                self.assertIsNone(gate.decide(data))
        with mock.patch.dict(os.environ, {"GIT_EXPLAIN_GATE": "off"}):
            self.assertIsNone(gate.decide(self.data))
        with mock.patch.object(gate, "parent_args", return_value=["claude", "-p", "hola"]):
            self.assertIsNone(gate.decide(self.data))

    def test_rex_pane(self):
        log = os.path.join(self.tmp.name, "rex.log")
        fake(self.bin, "rex", f'printf "%s\\n" "$@" > "{log}"')
        with mock.patch.dict(os.environ, {"REX_BLOCK": "block:1", "TMUX": "x"}):
            reason = gate.decide(self.data)
        self.assertIn("panel lateral", reason)
        revisar = os.path.join(self.bin, "revisar")
        self.assertEqual(Path(log).read_text().split("\n")[:-1],
                         ["split", "-b", "block:1", "-c", self.repo, "--", revisar, self.repo])

    def test_tmux_pane(self):
        log = os.path.join(self.tmp.name, "tmux.log")
        fake(self.bin, "tmux", f'printf "%s\\n" "$@" > "{log}"')
        with mock.patch.dict(os.environ, {"TMUX": "x"}):
            self.assertIn("panel lateral", gate.decide(self.data))
        args = Path(log).read_text().split("\n")[:-1]
        self.assertEqual(args[0], "split-window")
        self.assertEqual(args[-2:], [os.path.join(self.bin, "revisar"), self.repo])

    def test_no_pane_tells_human(self):
        reason = gate.decide(self.data)
        self.assertIn(f"revisar {self.repo}", reason)
        self.assertIn("otra terminal", reason)

    def test_pane_failure_falls_back(self):
        fake(self.bin, "rex", "exit 1")
        with mock.patch.dict(os.environ, {"REX_BLOCK": "b"}):
            self.assertIn("otra terminal", gate.decide(self.data))

    def test_missing_revisar(self):
        os.remove(os.path.join(self.bin, "revisar"))
        self.assertIn("uv tool install", gate.decide(self.data))

    def test_no_second_pane(self):
        log = os.path.join(self.tmp.name, "rex.log")
        fake(self.bin, "rex", f'echo called > "{log}"')
        fake(self.bin, "ps", f'echo "/venv/bin/python /venv/bin/revisar {self.repo}"')
        with mock.patch.dict(os.environ, {"REX_BLOCK": "b"}):
            self.assertIn("Ya hay un panel", gate.decide(self.data))
        self.assertFalse(os.path.exists(log))


class Process(unittest.TestCase):
    def run_hook(self, stdin):
        return subprocess.run([sys.executable, str(HOOK)], input=stdin, capture_output=True, text=True)

    def test_errors_exit_zero_silent(self):
        for stdin in ("", "no es json", "[]", json.dumps({"tool_name": "Bash", "tool_input": {"command": "git commit 'x"}})):
            with self.subTest(stdin=stdin):
                done = self.run_hook(stdin)
                self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))

    def test_ask_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(os.path.join(tmp, "r"))
            data = {"tool_name": "Bash", "cwd": repo, "tool_input": {"command": "git commit -m x"}}
            os.mkdir(os.path.join(tmp, "bin"))
            fake(os.path.join(tmp, "bin"), "revisar")
            env = {"PATH": f"{tmp}/bin:/usr/bin:/bin"}
            done = subprocess.run([sys.executable, str(HOOK)], input=json.dumps(data),
                                  capture_output=True, text=True, env=env)
        self.assertEqual(done.returncode, 0)
        out = json.loads(done.stdout)["hookSpecificOutput"]
        self.assertEqual((out["hookEventName"], out["permissionDecision"]), ("PreToolUse", "ask"))


if __name__ == "__main__":
    unittest.main()
