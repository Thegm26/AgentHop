"""Temporarily blank the local X11 display and disable physical input."""

import json
import os
import re
import subprocess
from pathlib import Path
from threading import Lock


_lock = Lock()
_state = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "agenthop-desktop.json"
_power = ("org.gnome.SettingsDaemon.Power", "/org/gnome/SettingsDaemon/Power",
          "org.gnome.SettingsDaemon.Power.Screen", "Brightness")
_input_types = {"ID_INPUT_KEYBOARD=1", "ID_INPUT_MOUSE=1", "ID_INPUT_TOUCHPAD=1",
                "ID_INPUT_POINTINGSTICK=1", "ID_INPUT_TOUCHSCREEN=1", "ID_INPUT_TABLET=1"}


def _run(*args, env=None):
    return subprocess.run(args, env=env, check=True, capture_output=True, text=True, timeout=4).stdout


def _desktop():
    session = _run("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value").strip()
    if not session:
        raise ValueError("No active local desktop.")
    info = dict(line.split("=", 1) for line in
                _run("loginctl", "show-session", session, "-p", "User", "-p", "Type").splitlines())
    if info != {"User": str(os.getuid()), "Type": "x11"}:
        raise ValueError("Desktop controls require this user's local X11 session.")
    env = os.environ.copy()
    for line in _run("systemctl", "--user", "show-environment").splitlines():
        key, _, value = line.partition("=")
        if key in {"DISPLAY", "XAUTHORITY"}:
            env[key] = value
    if not re.fullmatch(r":\d+(?:\.\d+)?", env.get("DISPLAY", "")):
        raise ValueError("Could not find the local X11 display.")
    return session, env


def _devices(env):
    devices = {}
    device_ids = re.findall(r"(?m)\d+$", _run("xinput", "list", "--id-only", env=env))
    for device_id in device_ids:
        props = _run("xinput", "list-props", device_id, env=env)
        name = props.splitlines()[0]
        node = re.search(r'Device Node \(\d+\):\s*"(/dev/input/event\d+)"', props)
        enabled = re.search(r"Device Enabled \(\d+\):\s*([01])", props)
        if node and enabled and "'Power Button'" not in name:
            devices[device_id] = (name, node[1], enabled[1] == "1")
    return devices


def _outputs(env):
    outputs = {}
    blocks = re.split(r"(?m)^(?=\S+ (?:connected|disconnected)\b)", _run("xrandr", "--verbose", env=env))
    for block in blocks:
        active = re.match(r"(\S+) connected (?:primary )?\d+x\d+\+\d+\+\d+", block)
        brightness = re.search(r"(?m)^\s*Brightness:\s+([\d.]+)", block)
        gamma = re.search(r"(?m)^\s*Gamma:\s+([\d.:]+)", block)
        if active and brightness and gamma:
            outputs[active[1]] = (brightness[1], gamma[1])
    return outputs


def _set_backlight(value):
    _run("busctl", "--user", "set-property", *_power, "i", str(value))


def _restore(saved, env):
    errors = []

    def attempt(action, *args, **kwargs):
        try:
            return action(*args, **kwargs)
        except (OSError, subprocess.SubprocessError) as error:
            errors.append(error)

    if saved["backlight"] is not None:
        attempt(_set_backlight, saved["backlight"])
    listed = attempt(_run, "xrandr", "--query", env=env) or ""
    outputs = re.findall(r"(?m)^(\S+) connected ", listed)
    for name, (brightness, gamma) in saved["outputs"].items():
        if name in outputs:
            attempt(_run, "xrandr", "--output", name, "--brightness", brightness, "--gamma", gamma, env=env)
    devices = attempt(_devices, env) or {}
    for device_id, identity in saved["devices"].items():
        if device_id in devices and list(devices[device_id][:2]) == identity:
            attempt(_run, "xinput", "enable", device_id, env=env)
    if errors:
        raise errors[0]
    _state.unlink(missing_ok=True)


def desktop_controls(action=None):
    with _lock:
        session, env = _desktop()
        saved = json.loads(_state.read_text()) if _state.exists() else None
        if saved and (saved["session"], saved["display"]) != (session, env["DISPLAY"]):
            _state.unlink()
            saved = None
        if action == "restore" and saved:
            _restore(saved, env)
            saved = None
        if action == "hide" and not saved:
            outputs = _outputs(env)
            devices = {key: value[:2] for key, value in _devices(env).items()
                       if value[2] and _input_types.intersection(
                           _run("udevadm", "info", "--query=property", "--name", value[1]).splitlines()
                       )}
            if not outputs or not devices:
                raise ValueError("Could not find an active display and physical input devices.")
            try:
                backlight = int(_run("busctl", "--user", "get-property", *_power).split()[-1])
            except (subprocess.SubprocessError, ValueError):
                backlight = None
            saved = {"session": session, "display": env["DISPLAY"], "outputs": outputs,
                     "devices": devices, "backlight": backlight}
            pending = _state.with_suffix(".tmp")
            pending.write_text(json.dumps(saved))
            pending.replace(_state)
            try:
                for device_id in devices:
                    _run("xinput", "disable", device_id, env=env)
                for name in outputs:
                    _run("xrandr", "--output", name, "--brightness", "0", env=env)
                if backlight is not None:
                    _set_backlight(0)
            except (OSError, subprocess.SubprocessError):
                _restore(json.loads(_state.read_text()), env)
                raise
        return {"hidden": bool(saved)}
