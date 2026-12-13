#!/usr/bin/env python3
"""List live Codex processes with a terminal, including their tmux panes."""

import os
import re
import shlex
import subprocess
from pathlib import Path


def tmux_panes():
    uid = os.getuid()
    sockets = set()
    for base in {"/tmp", os.environ.get("TMUX_TMPDIR") or "/tmp"}:
        directory = Path(base) / f"tmux-{uid}"
        try:
            sockets.update(path for path in directory.iterdir() if path.is_socket())
        except OSError:
            pass
    if os.environ.get("TMUX"):
        sockets.add(Path(os.environ["TMUX"].rsplit(",", 2)[0]))
    panes = {}
    for socket in sorted(sockets):
        result = subprocess.run(
            ["tmux", "-S", str(socket), "list-panes", "-a", "-F",
             "#{pane_tty}\t#{pane_id}\t#{session_name}:#{window_index}.#{pane_index}"],
            capture_output=True, text=True, errors="replace", timeout=3,
        )
        if result.returncode:
            continue
        for line in result.stdout.splitlines():
            tty, _, value = line.partition("\t")
            pane_id, _, name = value.partition("\t")
            if not tty.startswith("/dev/") or not re.fullmatch(r"%[0-9]+", pane_id):
                continue
            command = ["tmux"]
            if socket != Path(f"/tmp/tmux-{uid}/default"):
                command.extend(["-S", str(socket)])
            command.extend(["attach-session", "-t", pane_id])
            panes.setdefault(tty, {"pane": name, "attach": shlex.join(command)})
    return panes


def live_terminals():
    try:
        panes = tmux_panes()
    except (OSError, subprocess.SubprocessError):
        panes = {}
    processes = subprocess.check_output(
        ["ps", "-u", str(os.getuid()), "-o", "pid=,tty=,stat=,comm=", "--sort=tty,pid"],
        text=True, errors="replace", timeout=3,
    )
    terminals = []
    for line in processes.splitlines():
        pid, tty, state, command = line.split(None, 3)
        if command != "codex" or tty == "?" or state.startswith("Z"):
            continue
        device = f"/dev/{tty}"
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
        except OSError:
            cwd = None
        terminals.append({"pid": int(pid), "tty": device, "cwd": cwd,
                          "pane": None, "attach": None, **panes.get(device, {})})
    return terminals


if __name__ == "__main__":
    print("PID\tTTY\tTMUX PANE\tDIRECTORY\tATTACH COMMAND")
    for terminal in live_terminals():
        fields = [terminal[name] for name in ("pid", "tty", "pane", "cwd", "attach")]
        print("\t".join("".join(char if char.isprintable() else "?" for char in str(field))
                        if field is not None else "-" for field in fields))
