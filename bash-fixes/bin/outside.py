"""outside: run a PowerShell script outside the Claude desktop app's MSIX package.

Run unelevated, with no window, and wait for it. The script's output and
exit code come back here.

    outside <<'PS'
    Set-ItemProperty HKCU:\\Software\\X -Name A -Value 1
    PS

    outside script.ps1 [args...]

The script comes on stdin (a quoted heredoc, so this shell changes nothing)
or from a path. Options:
    --timeout SECONDS   stop waiting after this long (default 120); outside
                        then prints the partial output and exits 124
    --help              this text

Why: the Claude desktop app is an MSIX package. HKCU registry writes and new
folders under %LOCALAPPDATA% made from its processes land in the package's
private copy, so Windows and Explorer-launched apps never see them, and reads
from inside can return that stale copy. outside hands the script to
explorer.exe, which starts it outside the package. Use it for HKCU writes,
new %LOCALAPPDATA% folders, and anything Windows or Explorer-launched apps
must see, and check the results with outside too.

In Session 0 (an SSH login, a service) there is no desktop shell for
explorer.exe to hand the script to, so it would never run. Nothing there is
inside the app's package either, so outside runs pwsh directly, with this
process's token (elevated if this process is).

The script runs in pwsh (ExecutionPolicy Bypass), unelevated, in no visible
window; its stdin is empty. Output, errors, and warnings are all returned in
one stream. The script is not stopped on timeout. Exit codes: the script's
(1 after an uncaught error), 124 timeout, 2 bad usage.
"""

import ctypes
import os
import shutil
import subprocess
import sys
import tempfile
import time

DEFAULT_TIMEOUT = 120


class UsageError(Exception):
    pass


def parse_args(argv):
    """Return (timeout, script_path or None, script_args)."""
    timeout = DEFAULT_TIMEOUT
    i = 0
    while i < len(argv) and argv[i].startswith("-"):
        if argv[i] == "--timeout":
            if i + 1 >= len(argv):
                raise UsageError("--timeout needs a number of seconds")
            try:
                timeout = float(argv[i + 1])
            except ValueError:
                raise UsageError(f"--timeout needs a number of seconds, got {argv[i + 1]!r}")
            if timeout <= 0:
                raise UsageError("--timeout must be positive")
            i += 2
        elif argv[i] == "--":
            i += 1
            break
        else:
            raise UsageError(f"unknown option {argv[i]}")
    rest = argv[i:]
    return timeout, (rest[0] if rest else None), rest[1:]


def ps_quote(s):
    return "'" + s.replace("'", "''") + "'"


def build_wrapper(script, args, log, done):
    """The .ps1 that runs the script, logs every stream, and writes its exit code."""
    arglist = ", ".join(ps_quote(a) for a in args)
    return "\n".join([
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
        "$code = 1",
        "try {",
        f"  $a = @({arglist})",
        f"  & pwsh -NoProfile -ExecutionPolicy Bypass -File {ps_quote(script)} @a *>> {ps_quote(log)}",
        "  $code = $LASTEXITCODE",
        "} catch {",
        f"  $_ | Out-String | Add-Content -LiteralPath {ps_quote(log)}",
        "}",
        f"Set-Content -LiteralPath {ps_quote(done + '.tmp')} -Value $code -Encoding ascii",
        f"Move-Item -LiteralPath {ps_quote(done + '.tmp')} -Destination {ps_quote(done)} -Force",
        "",
    ])


def build_vbs(wrapper):
    """The .vbs explorer.exe opens: runs the wrapper in a headless console, waiting for it."""
    cmd = f'conhost.exe --headless pwsh -NoProfile -ExecutionPolicy Bypass -File ""{wrapper}""'
    return f'CreateObject("WScript.Shell").Run "{cmd}", 0, True\r\n'


def session_id():
    """This process's Windows session; 0 is the services session (SSH logins, no desktop)."""
    sid = ctypes.c_ulong()
    kernel32 = ctypes.windll.kernel32
    if not kernel32.ProcessIdToSessionId(kernel32.GetCurrentProcessId(), ctypes.byref(sid)):
        return None
    return sid.value


def launch(wrapper, vbs):
    """Start the wrapper without waiting: through explorer.exe, or directly in Session 0."""
    if session_id() == 0:
        subprocess.Popen(["pwsh", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", wrapper],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL)
    else:
        subprocess.Popen(["explorer.exe", vbs], stdin=subprocess.DEVNULL)


def read_log(path):
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8-sig", errors="replace")
    except OSError:
        return ""


def read_done(path):
    try:
        with open(path, encoding="ascii", errors="replace") as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return None


def run(argv, stdin_text=None):
    timeout, path, args = parse_args(argv)
    if os.name != "nt":
        raise UsageError("outside only works on Windows")
    work = tempfile.mkdtemp(prefix="outside-")
    try:
        if path is None:
            if stdin_text is None:
                stdin_text = sys.stdin.read()
            if not stdin_text.strip():
                raise UsageError("no script: give a path or a script on stdin (outside <<'PS' ... PS)")
            script = os.path.join(work, "script.ps1")
            with open(script, "w", encoding="utf-8-sig", newline="") as f:
                f.write(stdin_text)
        else:
            script = os.path.abspath(path)
            if not os.path.isfile(script):
                raise UsageError(f"no such script: {path}")
        log = os.path.join(work, "log.txt")
        done = os.path.join(work, "done.txt")
        wrapper = os.path.join(work, "wrapper.ps1")
        vbs = os.path.join(work, "run.vbs")
        with open(wrapper, "w", encoding="utf-8-sig", newline="") as f:
            f.write(build_wrapper(script, args, log, done))
        with open(vbs, "w", encoding="ascii", newline="") as f:
            f.write(build_vbs(wrapper))
        launch(wrapper, vbs)
        deadline = time.monotonic() + timeout
        code = read_done(done)
        while code is None and time.monotonic() < deadline:
            time.sleep(0.2)
            code = read_done(done)
        out = read_log(log)
        if out:
            sys.stdout.write(out if out.endswith("\n") else out + "\n")
        if code is None:
            print(f"outside: timed out after {timeout:g}s; the script may still be running", file=sys.stderr)
            return 124
        return code
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    argv = sys.argv[1:]
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    try:
        return run(argv)
    except UsageError as e:
        print(f"outside: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
