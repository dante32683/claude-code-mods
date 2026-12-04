"""screen-color: turn Windows auto color management off for screenshots, and back on after.

    screen-color            show each display's state
    screen-color off        turn it off on every display that has it on, and remember which
    screen-color restore    turn it back on for the displays `off` turned off
    screen-color on|off KEY set one display (KEY is the hardware ID `screen-color` prints)

Why: with auto color management ("Automatically manage color for apps" in Settings > Display) on, Windows runs
a wide-color panel in its wide-color mode, and desktop-duplication captures (the Claude app's computer-use
screenshots, ffmpeg ddagrab) come out far darker than the screen. GDI captures and Glimpse are unaffected.
Turn it off before screenshot work and `restore` when done, so the person's setting comes back.

The switch is per user, set through DisplayConfigSetDeviceInfo by screen_color.ps1 run through `outside`.
Exit codes: 0 done, 1 a display call failed, 2 bad usage.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "screen_color.ps1"
OUTSIDE = HERE / "outside.py"
# Which displays `off` turned off, so `restore` turns back on only those.
STATE = Path.home() / ".cache" / "screen-color" / "turned-off.json"


def run(*args):
    proc = subprocess.run([sys.executable, str(OUTSIDE), str(SCRIPT), *args], capture_output=True, text=True)
    if proc.returncode:
        sys.stderr.write(proc.stdout + proc.stderr)
        sys.exit(1)
    displays = []
    for line in proc.stdout.splitlines():
        parts = line.strip().split("|")
        if len(parts) == 4:
            key, name, supported, enabled = parts
            displays.append({"key": key, "name": name, "supported": supported == "True", "enabled": enabled == "True"})
    return displays


def show(displays):
    for d in displays:
        state = "on" if d["enabled"] else "off"
        if not d["supported"]:
            state = "not supported"
        print(f"{d['key']}  {d['name']}: auto color management {state}")


def main(argv):
    if argv[:1] in (["--help"], ["-h"]):
        print(__doc__)
        return 0
    if not argv:
        show(run("get"))
        return 0
    mode, rest = argv[0], argv[1:]
    if mode in ("on", "off") and len(rest) == 1:
        show(run("set", mode, rest[0]))
        return 0
    if mode == "off" and not rest:
        displays = run("get")
        before = [d["key"] for d in displays if d["enabled"]]
        remembered = set(json.loads(STATE.read_text())) if STATE.exists() else set()
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(sorted(remembered | set(before))))
        for key in before:
            displays = run("set", "off", key)
        show(displays)
        if before:
            print("Run `screen-color restore` when the screenshots are done.")
        return 0
    if mode == "restore" and not rest:
        keys = json.loads(STATE.read_text()) if STATE.exists() else []
        displays = run("get")
        for key in keys:
            displays = run("set", "on", key)
        STATE.unlink(missing_ok=True)
        show(displays)
        if not keys:
            print("Nothing to restore: `screen-color off` didn't turn any display off.")
        return 0
    sys.stderr.write("usage: screen-color [off | restore | on KEY | off KEY]   (screen-color --help)\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
