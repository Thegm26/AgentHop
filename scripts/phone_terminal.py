import hashlib
import os
import re
import shlex
import subprocess
import threading
import time
from pathlib import Path


PANE = "=0:codex.0"
SESSION = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
PROFILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
RESUMING = threading.Lock()


def tmux(*args):
    return subprocess.check_output(["/usr/bin/tmux", *args], text=True, timeout=5).strip()


def terminal():
    try:
        pane, pid, command, cwd = tmux(
            "display-message", "-p", "-t", PANE,
            "#{pane_id}|#{pane_pid}|#{pane_current_command}|#{pane_current_path}",
        ).split("|", 3)
        if command != "codex" or not re.fullmatch(r"%\d+", pane):
            return None
        root = Path("/proc") / pid
        children = (root / "task" / pid / "children").read_text().split()
        for process in [root, *(Path("/proc") / child for child in children)]:
            if (process / "comm").read_text().strip() != "codex":
                continue
            fields = (process / "stat").read_text().rsplit(")", 1)[1].split()
            if fields[2] != fields[5]:
                continue
            start = fields[19]
            identity = {"pane": pane, "pid": pid, "cwd": cwd, "codex_pid": process.name, "start": start}
            rollouts = set()
            for entry in (process / "fd").iterdir():
                try:
                    name = Path(os.readlink(entry)).name
                except OSError:
                    continue
                match = re.search(r"(" + SESSION.pattern + r")\.jsonl$", name) if name.startswith("rollout-") else None
                if match:
                    rollouts.add(match[1])
            if len(rollouts) == 1:
                return {**identity, "session": rollouts.pop()}
            if rollouts:
                return None
            args = (process / "cmdline").read_bytes().decode().split("\0")
            if "resume" in args:
                resumed = next((arg for arg in args[args.index("resume") + 1:] if SESSION.fullmatch(arg)), None)
                if resumed:
                    return {**identity, "session": resumed}
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


def revision(current):
    return hashlib.sha256(f"{current['pane']}:{current['codex_pid']}:{current['start']}".encode()).hexdigest()[:24]


def resume(session, account, expected_revision):
    if not isinstance(session, str) or not SESSION.fullmatch(session):
        raise ValueError("The session ID is invalid.")
    if not isinstance(account, str) or not PROFILE.fullmatch(account):
        raise ValueError("Select an AgentHop profile first.")
    with RESUMING:
        profiles = Path.home() / ".codex-profiles"
        active = (profiles / ".active").read_text().strip()
        if active != account:
            raise ValueError("The selected profile changed. Refresh first.")
        home = Path.home() / ".codex" if account == "default" else profiles / account
        if not home.is_dir() or home.is_symlink():
            raise ValueError("The selected Codex profile is unavailable.")
        current = terminal()
        if not current or current["session"] != session or revision(current) != expected_revision:
            raise ValueError("The terminal session changed. Refresh first.")
        wrapper = Path.home() / ".local/bin/codex-auto"
        if not os.access(wrapper, os.X_OK):
            raise ValueError("codex-auto is unavailable.")
        command = shlex.join([
            "/usr/bin/env", f"CODEX_HOME={home}", f"CODEX_SQLITE_HOME={Path.home() / '.codex'}",
            str(wrapper), "resume", session, "continue",
        ])
        pane = current["pane"]
        tmux("send-keys", "-t", pane, "C-c")
        time.sleep(1)
        if terminal() != current or (profiles / ".active").read_text().strip() != account:
            raise ValueError("The terminal changed during the interrupt.")
        tmux("respawn-pane", "-k", "-t", pane, "-c", current["cwd"], command)
