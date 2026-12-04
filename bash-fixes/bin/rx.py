"""rx: run a script on another machine over ssh, with no quoting to get right.

The script comes on stdin, meant for a quoted heredoc, so neither this shell
nor ssh changes a character of it. Write it in the remote machine's own
shell, exactly as you would type it there:

    rx windows-host <<'RX'
    cd D:\\workspace\\repo
    & D:\\workspace\\venv\\Scripts\\python.exe -c "import sys; print(sys.argv)"
    RX

    rx linux-host <<'RX'
    cd ~/example-project && git pull --ff-only
    docker ps --format '{{.Names}}'
    RX

Quote the delimiter (<<'RX'; unquoted, the shell here expands $, backticks
and backslashes first) and pick one no script line equals.

Forms:
    rx HOST [options] <<'RX' ... RX   run a script
    rx HOST [options] -- COMMAND...   run a one-line command (this shell
                                      parses its quotes first; anything with
                                      quotes, $ or backslashes goes in a heredoc)
    rx HOST put LOCAL... REMOTE       copy files or folders there (scp -r)
    rx HOST get REMOTE... LOCAL       copy files or folders here
    rx HOST screenshot [LOCAL.png]    capture what's on a Windows host's
                                      screen (every monitor) and copy it
                                      here; prints the PNG's path to open
    rx HOST click X Y                 left-click at screen pixel X,Y on a
                                      Windows host (the screenshot's pixels)
    rx HOST type "text" [X Y]         type text there, literally; with X Y,
                                      click that spot first to focus the field
    rx hosts                          list hosts and their shells

Options:
    -C DIR        start in DIR on the remote machine
    --keep-going  don't stop at the first failing command
    --shell SH    bash, pwsh or powershell, instead of what rx detected
    --no-check    skip the check that the script is in the host's shell
    --refresh     detect the host's shell again (it changed)

HOST is a Host alias from ~/.ssh/config. rx detects each host's shell once
and caches it (rx hosts shows it): Linux and macOS scripts run in bash,
Windows scripts in PowerShell 7 (pwsh) when installed, else Windows
PowerShell 5.1. A Windows host can't idle-sleep while a script runs: rx
holds a system power request for the job's length (`powercfg /requests`
there shows "rx remote job").

Scripts stop at the first failure by default: bash runs with `set -eo
pipefail`; PowerShell with $ErrorActionPreference = 'Stop', and in pwsh a
program's nonzero exit stops it too. Exit status: the script's (bash); in
PowerShell, `exit N`, 1 after an error that stopped it, else the last
program's exit code. A script whose syntax clearly belongs to the other
shell (export or fi on Windows, $env: on Linux) is refused before anything
runs. -C ~/x works on Linux. The script can't read stdin; its own
stdin is empty. Progress bars are off, and output is UTF-8.

ssh runs with BatchMode (a missing key fails instead of prompting) and a
10-second connect timeout. rx drops ssh's post-quantum warning lines.
Stopping rx here doesn't stop a Windows script there: end it with
Stop-Process. For a long job, redirect its output to a file and start it
detached. On Windows a process started inside the call (Start-Process
included) ends when rx returns, so start it with Invoke-CimMethod
Win32_Process -MethodName Create -Arguments @{CommandLine='...'}; on Linux,
use nohup or setsid.

Exit codes: the script's own (rx then prints "rx: the script on HOST exited
N"); 2 with an "rx:" message for bad usage or a refused script; 255 ssh
couldn't connect (or the script exited 255).
"""

import base64
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time

SSH_OPTS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4"]
SHELLS = ("bash", "pwsh", "powershell")
PQ_WARNING = re.compile(r"^\*\* (WARNING: connection is not using a post-quantum"
                        r"|This session may be vulnerable|The server may need to be upgraded)")


class UsageError(Exception):
    pass


class ConnectError(Exception):
    pass


def ssh_bin(name):
    """The ssh or scp first on PATH, as the calling shell would run it: Git's, not
    Windows' older one, which a bare name would get (Windows looks in System32
    before PATH). RX_SSH or RX_SCP overrides it."""
    return os.environ.get("RX_" + name.upper()) or shutil.which(name) or name


def config_hosts():
    """Host aliases from ~/.ssh/config, wildcards left out."""
    path = os.path.join(os.path.expanduser("~"), ".ssh", "config")
    hosts = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                words = line.split()
                if len(words) > 1 and words[0].lower() == "host":
                    hosts += [w for w in words[1:] if not set("*?!") & set(w)]
    except OSError:
        pass
    return hosts


def cache_path():
    base = os.environ.get("RX_CACHE") or os.path.join(
        os.environ.get("LOCALAPPDATA") or os.path.expanduser("~/.cache"), "rx")
    os.makedirs(base, exist_ok=True)
    return os.path.join(base, "shells.json")


def load_cache():
    try:
        with open(cache_path(), encoding="utf-8") as f:
            cache = json.load(f)
        return cache if isinstance(cache, dict) else {}
    except (OSError, ValueError):
        return {}


def save_shell(host, shell):
    """Record one host's shell, keeping entries other rx runs saved meanwhile."""
    cache = load_cache()
    cache[host] = {"shell": shell, "at": int(time.time())}
    tmp = f"{cache_path()}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cache, f, indent=1)
    try:
        os.replace(tmp, cache_path())
    except OSError:  # another run is replacing it; it re-detects next time
        os.remove(tmp)


# One line every shell rx supports can run: PowerShell prints its version
# table's type name inside the brackets, a POSIX shell prints nothing there.
PROBE = 'echo "rxprobe[$PSVersionTable]"; where.exe pwsh; command -v bash'


def parse_probe(out):
    """The shell to use from PROBE's output, or None."""
    m = re.search(r"rxprobe\[(.*?)\]", out)
    if not m:
        return None
    if m.group(1).startswith("$"):  # cmd.exe echoes the line as is
        return None
    if m.group(1):  # PowerShell
        return "pwsh" if re.search(r"pwsh\.exe\s*$", out, re.M | re.I) else "powershell"
    return "bash" if re.search(r"^/\S*/bash\s*$", out, re.M) else None


def detect_shell(host, refresh=False):
    hit = load_cache().get(host)
    if hit and not refresh and hit.get("shell") in SHELLS:
        return hit["shell"]
    try:
        r = subprocess.run([ssh_bin("ssh"), *SSH_OPTS, host, PROBE], capture_output=True,
                           stdin=subprocess.DEVNULL, timeout=60)
    except subprocess.TimeoutExpired:
        raise ConnectError(f"{host} didn't answer within 60 s")
    out = r.stdout.decode("utf-8", "replace")
    shell = parse_probe(out)
    if shell is None:
        err = "\n".join(l for l in r.stderr.decode("utf-8", "replace").splitlines() if not PQ_WARNING.match(l))
        if r.returncode == 255:
            raise ConnectError(f"can't reach {host}: {err.strip() or 'ssh exit 255'}")
        raise UsageError(f"can't tell {host}'s shell (rx needs bash, pwsh or powershell there); "
                         f"pass --shell. Probe output: {out.strip()[:200]!r}")
    save_shell(host, shell)
    return shell


# Lines that only make sense in the other family of shells, kept to ones
# that are almost never valid there, since a false refusal costs a turn.
# Each is a (pattern, what it is) pair, matched per line, comments skipped.
BASH_ONLY = [
    (re.compile(r"^\s*export\s+\w+="), "export VAR=..."),
    (re.compile(r"^\s*(fi|done|esac)\s*$"), "fi/done/esac"),
    (re.compile(r";\s*(then|do)\s*$"), "; then / ; do"),
]
POWERSHELL_ONLY = [
    (re.compile(r"\$env:[A-Za-z_]"), "$env:VAR"),
]


def dialect_problem(script, shell):
    """Why the script looks written for the other shell, or None."""
    rules = BASH_ONLY if shell in ("pwsh", "powershell") else POWERSHELL_ONLY
    for n, line in enumerate(script.splitlines(), 1):
        if line.lstrip().startswith("#"):
            continue
        for pattern, what in rules:
            if pattern.search(line):
                return n, line.strip(), what
    return None


def ps_quote(s):
    return "'" + s.replace("'", "''") + "'"


def bash_cd(cwd):
    """cd to cwd, with ~ and ~/ expanded as the user expects."""
    if cwd == "~":
        return "cd ~ || exit 1"
    if cwd.startswith("~/"):
        return "cd -- ~/" + shlex.quote(cwd[2:]) + " || exit 1"
    return "cd -- " + shlex.quote(cwd) + " || exit 1"


def bash_script(script, cwd, keep_going):
    """The script with its setup joined onto line 1, so bash's line numbers match the script's."""
    pre = [] if keep_going else ["set -eo pipefail"]
    if cwd:
        pre.append(bash_cd(cwd))
    return "; ".join(pre + [script]) if pre else script


# Runs as the remote login shell's command: saves the script from stdin to a
# temp file (no argument-length limit), then runs it with stdin empty, so a
# command in the script can't swallow the lines after it. Only ' " $ && ;
# here, all safe in bash, zsh, and sh.
BASH_RUNNER = ("""bash -c 'd=$(mktemp -d) && cat > "$d/script" && bash "$d/script" </dev/null; """
               """c=$?; rm -rf "$d"; exit $c'""")


# Encoded, so no shell between here and there parses it. It saves the script
# from stdin to a temp script.ps1 (BOM, so 5.1 reads UTF-8 too), sets it up
# (SETUP), runs it, and turns the outcome into an exit code. The setup stays
# out of the file, so error line numbers match the script's.
PS_BOOTSTRAP = r"""
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$env:PYTHONUTF8 = '1'
$ProgressPreference = 'SilentlyContinue'
if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }
$ms = [IO.MemoryStream]::new(); [Console]::OpenStandardInput().CopyTo($ms)
$text = [Text.Encoding]::UTF8.GetString($ms.ToArray())
$dir = Join-Path ([IO.Path]::GetTempPath()) ('rx-' + [guid]::NewGuid())
$f = Join-Path (New-Item -ItemType Directory $dir).FullName 'script.ps1'
[IO.File]::WriteAllText($f, $text, [Text.UTF8Encoding]::new($true))
# A system power request prevents idle sleep while the process runs. Windows releases
# it when the process exits. Keep running the script if the request is unavailable.
try {
  Add-Type -Namespace Rx -Name Power -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
public struct REASON_CONTEXT { public uint Version; public uint Flags; [MarshalAs(UnmanagedType.LPWStr)] public string Reason; }
[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr PowerCreateRequest(ref REASON_CONTEXT c);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool PowerSetRequest(IntPtr h, int type);
'@
  $rc = New-Object Rx.Power+REASON_CONTEXT
  $rc.Version = 0  # POWER_REQUEST_CONTEXT_VERSION
  $rc.Flags = 1    # POWER_REQUEST_CONTEXT_SIMPLE_STRING
  $rc.Reason = 'rx remote job'
  $null = [Rx.Power]::PowerSetRequest([Rx.Power]::PowerCreateRequest([ref]$rc), 1)  # 1 = PowerRequestSystemRequired
} catch { }
$global:LASTEXITCODE = 0
$code = 0
try {
  SETUP
  $Error.Clear()
  & $f
  if ($LASTEXITCODE) { $code = $LASTEXITCODE }
} catch {
  [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())
  $x = $_.Exception.PSObject.Properties['ExitCode']
  $code = if ($x -and $x.Value) { $x.Value } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }
} finally {
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}
exit $code
"""


def ps_runner(shell, cwd=None, keep_going=False):
    setup = []
    if cwd:
        setup.append("Set-Location -LiteralPath " + ps_quote(cwd) + " -ErrorAction Stop")
    if not keep_going:
        setup.append("$ErrorActionPreference = 'Stop'")
        if shell == "pwsh":
            setup.append("$PSNativeCommandUseErrorActionPreference = $true")
    bootstrap = PS_BOOTSTRAP.replace("SETUP", "\n  ".join(setup) or "# no setup")
    exe = "pwsh" if shell == "pwsh" else "powershell"
    encoded = base64.b64encode(bootstrap.encode("utf-16-le")).decode()
    # The login shell (Windows' default, PowerShell) would turn any failure
    # into exit 1 without the explicit exit.
    return (f"{exe} -NoProfile -NonInteractive -OutputFormat Text -ExecutionPolicy Bypass "
            f"-EncodedCommand {encoded}; exit $LASTEXITCODE")


def pump_stderr(pipe):
    """Copy ssh's stderr through, minus the post-quantum warning."""
    out = sys.stderr.buffer
    for raw in iter(pipe.readline, b""):
        if not PQ_WARNING.match(raw.decode("utf-8", "replace")):
            out.write(raw)
            out.flush()


def run(argv, stdin_bytes=None):
    p = subprocess.Popen(argv, stdin=subprocess.PIPE if stdin_bytes is not None else subprocess.DEVNULL,
                         stderr=subprocess.PIPE)
    t = threading.Thread(target=pump_stderr, args=(p.stderr,), daemon=True)
    t.start()
    try:
        if stdin_bytes is not None:
            try:
                p.stdin.write(stdin_bytes)
                p.stdin.close()
            except BrokenPipeError:
                pass
        code = p.wait()
    except KeyboardInterrupt:
        p.kill()
        code = 130
    t.join(timeout=5)
    return code


def exists_here(path):
    """os.path.exists for Git Bash paths too (/c/x, /tmp)."""
    if path.startswith("/"):
        r = subprocess.run(["cygpath", "-w", path], capture_output=True, text=True)
        path = r.stdout.strip() or path
    return os.path.exists(path)


def local_path(path):
    """A path scp reads as local: C:/x would be host C, so make it /c/x."""
    m = re.match(r"^([A-Za-z]):[\\/](.*)", path)
    if m:
        return "/" + m.group(1).lower() + "/" + m.group(2).replace("\\", "/")
    return path


def remote_path(path, shell):
    return path.replace("\\", "/") if shell in ("pwsh", "powershell") else path


def copy(host, verb, paths, shell):
    if len(paths) < 2:
        raise UsageError(f"usage: rx {host} {verb} SOURCE... DEST")
    *sources, dest = paths
    if verb == "put":
        missing = [s for s in sources if not exists_here(s)]
        if missing:
            raise UsageError("no such local file: " + ", ".join(missing))
        args = [local_path(s) for s in sources] + [f"{host}:{remote_path(dest, shell)}"]
    else:
        args = [f"{host}:{remote_path(s, shell)}" for s in sources] + [local_path(dest)]
    code = run([ssh_bin("scp"), "-r", "-q", *SSH_OPTS[1:], *args])
    if code == 0:
        where = f"{host}:{dest}" if verb == "put" else dest
        print(f"rx: copied {len(sources)} item{'s' if len(sources) > 1 else ''} to {where}", file=sys.stderr)
    return code


# PowerShell shared by screenshot, click, and type. An ssh session has no desktop, so each
# action's script runs as a one-shot scheduled task in the console user's session, under conhost
# --headless so no window flashes. The task can't see a UAC prompt (the secure desktop) or a
# locked screen. Invoke-InUserSession returns the user's name once READY exists (30 s limit).
SESSION_PS = r"""
$ErrorActionPreference = 'Stop'
function Invoke-InUserSession($Id, $ScriptFile, $Ready, $RunLevel) {
    $user = (Get-CimInstance Win32_ComputerSystem).UserName
    if (-not $user) { throw 'nobody is signed in at the screen, so there is no desktop to act on' }
    $task = "rx-session-$Id"
    $action = New-ScheduledTaskAction -Execute conhost.exe -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ScriptFile`""
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel $RunLevel
    # The default settings never start a task on battery; it would sit Queued past the 30 s limit.
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    try {
        Start-ScheduledTask -TaskName $task
        $deadline = (Get-Date).AddSeconds(30)
        while (-not (Test-Path $Ready) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
        Start-Sleep -Milliseconds 500   # let the task finish writing
    } finally {
        Unregister-ScheduledTask -TaskName $task -Confirm:$false
        Remove-Item $ScriptFile -Force -ErrorAction SilentlyContinue
    }
    if (-not (Test-Path $Ready)) { throw "the task in $user's session did nothing within 30 s" }
    $user
}
$id = '__ID__'
$dir = Join-Path $env:ProgramData 'rx-session'
New-Item -ItemType Directory -Force $dir | Out-Null
Get-ChildItem $dir -File | Where-Object LastWriteTime -lt (Get-Date).AddMinutes(-30) | Remove-Item -Force -ErrorAction SilentlyContinue
$taskFile = Join-Path $dir "$id.ps1"
"""

# Runs on the Windows host after SESSION_PS: the capture, run in the user's session at normal rights.
SCREENSHOT_PS = SESSION_PS + r"""
$png = Join-Path $dir "$id.png"
Set-Content $taskFile @"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace RxShot -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr v);'
[void][RxShot.Dpi]::SetProcessDpiAwarenessContext([System.IntPtr]::new(-4))   # per-monitor v2: real pixels on scaled screens
`$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
`$bmp = New-Object System.Drawing.Bitmap `$b.Width, `$b.Height
`$g = [System.Drawing.Graphics]::FromImage(`$bmp)
`$g.CopyFromScreen(`$b.Left, `$b.Top, 0, 0, `$bmp.Size)
`$bmp.Save('$png', [System.Drawing.Imaging.ImageFormat]::Png)
"@
try { $user = Invoke-InUserSession $id $taskFile $png 'Limited' }
catch { throw "the capture failed: $_" }
$session = (Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object UserName -eq $user | Select-Object -First 1).SessionId
if (Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session) { Write-Warning "$user's session is locked or at the sign-in screen, so the image shows that" }
"""

# Runs on the Windows host after SESSION_PS: a click and/or typing at physical screen pixels (the
# screenshot's coordinates), in the user's session at Highest rights (at Limited, some windows,
# Google Drive for desktop's included, ignore the click). __PAYLOAD__ is base64 UTF-8 JSON
# {"x", "y", "keys"}: x is null for no click, keys is SendKeys text or "" for none. The task
# writes "ok" or "error: ..." to $done. Clicking first matters for typing: even headless, the
# task's console can take the foreground, and the click puts the keys in the target window.
INPUT_PS = SESSION_PS + r"""
$done = Join-Path $dir "$id.done"
Set-Content $taskFile @"
`$ErrorActionPreference = 'Stop'
try {
    `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -Namespace RxInput -Name Win -MemberDefinition '
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr v);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, System.UIntPtr extra);'
    [void][RxInput.Win]::SetProcessDpiAwarenessContext([System.IntPtr]::new(-4))   # same pixels as the screenshot
    if (`$null -ne `$p.x) {
        [void][RxInput.Win]::SetCursorPos([int]`$p.x, [int]`$p.y)
        Start-Sleep -Milliseconds 150   # without the gap some apps miss the click
        [RxInput.Win]::mouse_event(2, 0, 0, 0, [System.UIntPtr]::Zero)   # left down
        Start-Sleep -Milliseconds 90
        [RxInput.Win]::mouse_event(4, 0, 0, 0, [System.UIntPtr]::Zero)   # left up
        Start-Sleep -Milliseconds 400   # let the field take focus
    }
    if (`$p.keys) { [System.Windows.Forms.SendKeys]::SendWait(`$p.keys) }
    'ok' | Set-Content '$done'
} catch { "error: `$_" | Set-Content '$done' }
"@
$user = Invoke-InUserSession $id $taskFile $done 'Highest'
$result = (Get-Content $done -Raw).Trim()
Remove-Item $done -Force -ErrorAction SilentlyContinue
if ($result -ne 'ok') { throw "the input task in $user's session failed: $result" }
"""


def screenshot(host, paths, shell):
    """Capture the console user's screen on a Windows host and copy the PNG here."""
    if shell not in ("pwsh", "powershell"):
        raise UsageError(f"screenshot needs a Windows host; {host} runs {shell}")
    if len(paths) > 1:
        raise UsageError(f"usage: rx {host} screenshot [LOCAL.png]")
    shot_id = time.strftime("%Y%m%d-%H%M%S") + f"-{os.getpid()}"
    folder = (os.environ.get("SCRATCH") or os.environ.get("TEMP") or "/tmp").replace("\\", "/").rstrip("/")
    dest = paths[0] if paths else f"{folder}/rx-screenshot-{host}-{shot_id}.png"
    code = run([ssh_bin("ssh"), *SSH_OPTS, host, ps_runner(shell)],
               SCREENSHOT_PS.replace("__ID__", shot_id).encode("utf-8"))
    if code:
        print(f"rx: the screenshot on {host} failed (exit {code})", file=sys.stderr)
        return code
    remote = f"C:/ProgramData/rx-session/{shot_id}.png"
    code = run([ssh_bin("scp"), "-q", *SSH_OPTS[1:], f"{host}:{remote}", local_path(dest)])
    if code == 0:
        run([ssh_bin("ssh"), *SSH_OPTS, host, ps_runner(shell)],
            f"Remove-Item '{remote}' -Force -ErrorAction SilentlyContinue".encode("utf-8"))
        print(dest)
    return code


SENDKEYS_SPECIAL = "+^%~(){}[]"  # SendKeys' own syntax (modifiers, Enter, groups, braces, repeat counts)


def sendkeys_escape(text):
    """Text that SendKeys types literally: each special character in braces, line breaks and tabs as keys."""
    out = []
    for ch in text.replace("\r\n", "\n"):
        if ch in SENDKEYS_SPECIAL:
            out.append("{" + ch + "}")
        elif ch == "\n":
            out.append("{ENTER}")
        elif ch == "\t":
            out.append("{TAB}")
        else:
            out.append(ch)
    return "".join(out)


def parse_xy(host, form, words):
    try:
        return int(words[0]), int(words[1])
    except ValueError:
        raise UsageError(f"X and Y must be whole numbers of screen pixels (as in the screenshot); usage: {INPUT_USAGE[form].format(host=host)}")


INPUT_USAGE = {"click": "rx {host} click X Y", "type": 'rx {host} type "text" [X Y]'}


def input_payload(host, form, args):
    """The {"x", "y", "keys"} the Windows task acts on, from click's or type's arguments."""
    usage = INPUT_USAGE[form].format(host=host)
    if form == "click":
        if len(args) != 2:
            raise UsageError(f"usage: {usage}")
        x, y = parse_xy(host, form, args)
        return {"x": x, "y": y, "keys": ""}
    if len(args) not in (1, 3):
        raise UsageError(f"usage: {usage}")
    if not args[0]:
        raise UsageError(f"the text to type is empty; usage: {usage}")
    x, y = parse_xy(host, form, args[1:]) if len(args) == 3 else (None, None)
    return {"x": x, "y": y, "keys": sendkeys_escape(args[0])}


def gui_input(host, form, args, shell):
    """Click, or type (after an optional click), in the console user's desktop on a Windows host."""
    if shell not in ("pwsh", "powershell"):
        raise UsageError(f"{form} needs a Windows host; {host} runs {shell}")
    payload = base64.b64encode(json.dumps(input_payload(host, form, args)).encode("utf-8")).decode()
    task_id = time.strftime("%Y%m%d-%H%M%S") + f"-{os.getpid()}"
    script = INPUT_PS.replace("__ID__", task_id).replace("__PAYLOAD__", payload)
    code = run([ssh_bin("ssh"), *SSH_OPTS, host, ps_runner(shell)], script.encode("utf-8"))
    if code:
        print(f"rx: the {form} on {host} failed (exit {code})", file=sys.stderr)
    return code


def parse(args):
    opts = {"cwd": None, "keep_going": False, "shell": None, "check": True, "refresh": False}
    host, rest = args[0], args[1:]
    while rest:
        a = rest[0]
        if a == "--":
            return host, opts, "command", rest[1:]
        if a in ("put", "get", "screenshot", "click", "type"):
            return host, opts, a, rest[1:]
        if a in ("-C", "--shell") and len(rest) < 2:
            raise UsageError(f"{a} needs a value; see rx --help")
        if a == "-C":
            opts["cwd"], rest = rest[1], rest[2:]
        elif a == "--keep-going":
            opts["keep_going"], rest = True, rest[1:]
        elif a == "--no-check":
            opts["check"], rest = False, rest[1:]
        elif a == "--refresh":
            opts["refresh"], rest = True, rest[1:]
        elif a == "--shell":
            if rest[1] not in SHELLS:
                raise UsageError(f"--shell takes {', '.join(SHELLS)}, not {rest[1]!r}")
            opts["shell"], rest = rest[1], rest[2:]
        else:
            hint = " (a command goes after --: rx HOST -- COMMAND, or in a heredoc)" if not a.startswith("-") else ""
            raise UsageError(f"unknown option {a!r}{hint}; see rx --help")
    return host, opts, "script", None


def main():
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(__doc__.strip())
        return 0
    hosts = config_hosts()
    try:
        if args[0] == "hosts":
            cache = load_cache()
            for h in hosts:
                print(f"{h}\t{cache.get(h, {}).get('shell', '(not detected yet)')}")
            return 0
        host, opts, form, rest = parse(args)
        if host not in hosts:
            raise UsageError(f"unknown host {host!r}; hosts in ~/.ssh/config: {', '.join(hosts) or 'none'}")
        shell = opts["shell"] or detect_shell(host, opts["refresh"])
        if form in ("put", "get"):
            return copy(host, form, rest, shell)
        if form == "screenshot":
            return screenshot(host, rest, shell)
        if form in ("click", "type"):
            return gui_input(host, form, rest, shell)
        if form == "command":
            if not rest:
                raise UsageError(f"nothing after --; usage: rx {host} -- COMMAND")
            script = " ".join(rest)
        else:
            if sys.stdin.isatty():
                raise UsageError(f"give the script on stdin: rx {host} <<'RX' ... RX (or rx {host} -- COMMAND)")
            data = sys.stdin.buffer.read()
            try:
                script = data.decode("utf-8")
            except UnicodeDecodeError:
                raise UsageError("the script on stdin is not UTF-8")
            if not script.strip():
                raise UsageError(f"the script on stdin is empty; give it in a quoted heredoc: rx {host} <<'RX' ... RX")
        script = script.lstrip("﻿").replace("\r\n", "\n")
        if opts["check"]:
            bad = dialect_problem(script, shell)
            if bad:
                n, line, what = bad
                other = "bash" if shell in ("pwsh", "powershell") else "PowerShell"
                raise UsageError(
                    f"{host} runs {shell}, but script line {n} ({line[:80]!r}) is {other} syntax ({what}). "
                    f"Write it in {shell}. If the line is right, add --no-check; if {host}'s shell "
                    f"changed, add --refresh.")
    except UsageError as e:
        print(f"rx: {e}", file=sys.stderr)
        return 2
    except ConnectError as e:
        print(f"rx: {e}", file=sys.stderr)
        hint = tailscale_hint(host)
        if hint:
            print(hint, file=sys.stderr)
        return 255
    if shell == "bash":
        body, runner = bash_script(script, opts["cwd"], opts["keep_going"]), BASH_RUNNER
    else:
        body, runner = script, ps_runner(shell, opts["cwd"], opts["keep_going"])
    code = run([ssh_bin("ssh"), *SSH_OPTS, host, runner], body.encode("utf-8"))
    if code == 255:
        print(f"rx: exit 255 from {host}: ssh couldn't connect, or the script exited 255", file=sys.stderr)
        hint = tailscale_hint(host)
        if hint:
            print(hint, file=sys.stderr)
    elif code:
        hint = "" if opts["keep_going"] else " (rx stops at the first failing command; --keep-going runs past failures)"
        print(f"rx: the script on {host} exited {code}{hint}", file=sys.stderr)
    return code


TAILSCALE_PREFIX = "100."  # Tailscale's CGNAT range (100.64.0.0/10); only those hosts get the check below


def tailscale_hint(host):
    """After an ssh connect failure, say whether this machine's Tailscale data path is down.

    After a network change, `tailscale status` still showed peers active and `tailscale ping`
    answered over DERP, but TSMP pings (which cross the WireGuard tunnel) and every TCP connection failed.
    Restarting the local Tailscale service fixed it.
    """
    try:
        cfg = subprocess.run([ssh_bin("ssh"), "-G", host], capture_output=True, text=True, timeout=10).stdout
        ip = next((l.split()[1] for l in cfg.splitlines() if l.startswith("hostname ")), "")
        if not ip.startswith(TAILSCALE_PREFIX):
            return ""
        def ping(*mode):
            return subprocess.run(["tailscale", "ping", *mode, "-c", "1", "--timeout", "5s", ip],
                                  capture_output=True, timeout=15).returncode == 0
        # The peer answers the control-plane ping but not one through the tunnel: the fault is local.
        # An offline peer fails both, and then the message would point at the wrong machine.
        if not ping() or ping("--tsmp"):
            return ""
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return ("rx: this machine's Tailscale tunnel isn't passing traffic (tailscale ping --tsmp fails); "
            "restart the local Tailscale service (pwsh: Restart-Service Tailscale -Force) and retry")


if __name__ == "__main__":
    sys.exit(main())
