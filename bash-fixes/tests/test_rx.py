"""Tests for bin/rx.py's pure parts (no ssh). Run from the bash-fixes folder:

    python -m unittest discover -s tests -p "test_*.py"
"""

import base64
import os
import sys
import unittest
import io
from contextlib import redirect_stderr
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin"))

import rx  # noqa: E402


class Probe(unittest.TestCase):
    def test_shells(self):
        self.assertEqual(rx.parse_probe("rxprobe[System.Management.Automation.PSVersionHashTable]\nC:\\Program Files\\PowerShell\\7\\pwsh.exe\n"), "pwsh")
        self.assertEqual(rx.parse_probe("rxprobe[System.Management.Automation.PSVersionHashTable]\n"), "powershell")
        self.assertEqual(rx.parse_probe("rxprobe[]\n/usr/bin/bash\n"), "bash")
        self.assertIsNone(rx.parse_probe("rxprobe[]\n"))
        self.assertIsNone(rx.parse_probe("garbage"))
        self.assertIsNone(rx.parse_probe('"rxprobe[$PSVersionTable]"; where.exe pwsh'))  # cmd.exe


class Screenshot(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(rx.parse(["windows-host", "screenshot"])[2:], ("screenshot", []))
        self.assertEqual(rx.parse(["windows-host", "screenshot", "a.png"])[2:], ("screenshot", ["a.png"]))

    def test_refuses_linux_and_extra_args(self):
        with self.assertRaises(rx.UsageError):
            rx.screenshot("linux-host", [], "bash")
        with self.assertRaises(rx.UsageError):
            rx.screenshot("windows-host", ["a.png", "b.png"], "pwsh")

    def test_script_has_id(self):
        self.assertIn("__ID__", rx.SCREENSHOT_PS)
        self.assertIsNone(rx.dialect_problem(rx.SCREENSHOT_PS, "pwsh"))


class GuiInput(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(rx.parse(["windows-host", "click", "5", "6"])[2:], ("click", ["5", "6"]))
        self.assertEqual(rx.parse(["windows-host", "type", "hi", "1", "2"])[2:], ("type", ["hi", "1", "2"]))

    def test_click_payload(self):
        self.assertEqual(rx.input_payload("h", "click", ["10", "-20"]), {"x": 10, "y": -20, "keys": ""})
        for bad in ([], ["1"], ["1", "2", "3"], ["a", "2"]):
            with self.assertRaises(rx.UsageError):
                rx.input_payload("h", "click", bad)

    def test_type_payload(self):
        self.assertEqual(rx.input_payload("h", "type", ["ab"]), {"x": None, "y": None, "keys": "ab"})
        self.assertEqual(rx.input_payload("h", "type", ["ab", "3", "4"]), {"x": 3, "y": 4, "keys": "ab"})
        for bad in ([], [""], ["ab", "3"], ["ab", "3", "x"], ["ab", "1", "2", "3"]):
            with self.assertRaises(rx.UsageError):
                rx.input_payload("h", "type", bad)

    def test_refuses_linux(self):
        for form, args in (("click", ["1", "2"]), ("type", ["x"])):
            with self.assertRaisesRegex(rx.UsageError, f"{form} needs a Windows host"):
                rx.gui_input("linux-host", form, args, "bash")

    def test_sendkeys_escape(self):
        self.assertEqual(rx.sendkeys_escape("Hello {test} 100% + C:\\x"), "Hello {{}test{}} 100{%} {+} C:\\x")
        self.assertEqual(rx.sendkeys_escape("+^%~(){}[]"), "".join("{" + c + "}" for c in "+^%~(){}[]"))
        self.assertEqual(rx.sendkeys_escape("a\r\nb\tc"), "a{ENTER}b{TAB}c")

    def test_scripts_are_templates_in_powershell(self):
        self.assertIn("__PAYLOAD__", rx.INPUT_PS)
        self.assertIsNone(rx.dialect_problem(rx.INPUT_PS, "pwsh"))
        self.assertEqual(rx.INPUT_PS.count("__ID__"), 1)


class Dialect(unittest.TestCase):
    def test_bash_on_windows(self):
        self.assertEqual(rx.dialect_problem("Get-Item x\nexport A=1", "pwsh")[0], 2)
        self.assertIsNotNone(rx.dialect_problem("if true; then\n echo\nfi", "pwsh"))
        self.assertIsNone(rx.dialect_problem("$env:A = '1'\n& python -c \"print(1)\"", "pwsh"))
        # Valid PowerShell the first draft refused (reviewer, round 2).
        self.assertIsNone(rx.dialect_problem("$h = @{\n  Name='x'\n}", "pwsh"))
        self.assertIsNone(rx.dialect_problem("Write-Output 'use >/dev/null on linux'\n$s = @'\nb=c d\n'@", "pwsh"))
        self.assertIsNone(rx.dialect_problem("# export A=1 in a comment", "pwsh"))

    def test_powershell_on_linux(self):
        self.assertIsNotNone(rx.dialect_problem("echo $env:HOME", "bash"))
        self.assertIsNone(rx.dialect_problem("curl -H 'Content-Type: x' url\nx=1\necho $x", "bash"))
        self.assertIsNone(rx.dialect_problem("cat > a.ps1 <<'EOF'\nGet-ChildItem\nEOF\nperl -e '\n$x = 5;\n'", "bash"))


class Build(unittest.TestCase):
    def test_bash_setup_stays_on_line_one(self):
        s = rx.bash_script("echo a\necho b", "/srv/my dir", False)
        self.assertEqual(s.count("\n"), 1)
        self.assertTrue(s.startswith("set -eo pipefail; cd -- '/srv/my dir' || exit 1; echo a"))
        self.assertEqual(rx.bash_script("echo a", None, True), "echo a")
        self.assertEqual(rx.bash_cd("~"), "cd ~ || exit 1")
        self.assertEqual(rx.bash_cd("~/my dir"), "cd -- ~/'my dir' || exit 1")

    def test_ps_runner_has_no_quotes_to_mangle(self):
        r = rx.ps_runner("pwsh", "D:\\it's", False)
        self.assertNotIn("'", r.split("-EncodedCommand")[0])
        boot = base64.b64decode(r.split()[-3].rstrip(";")).decode("utf-16-le")
        self.assertIn("Set-Location -LiteralPath 'D:\\it''s' -ErrorAction Stop", boot)
        self.assertIn("$PSNativeCommandUseErrorActionPreference = $true", boot)
        self.assertTrue(r.endswith("; exit $LASTEXITCODE"))
        # The job-length keep-awake request comes before the script runs.
        self.assertLess(boot.index("PowerSetRequest([Rx.Power]::PowerCreateRequest"), boot.index("& $f"))
        boot51 = base64.b64decode(rx.ps_runner("powershell", None, True).split()[-3].rstrip(";")).decode("utf-16-le")
        self.assertNotIn("ErrorActionPreference = 'Stop'", boot51)

    def test_local_path(self):
        self.assertEqual(rx.local_path("C:\\Users\\x\\a.txt"), "/c/Users/x/a.txt")
        self.assertEqual(rx.local_path("rel/a.txt"), "rel/a.txt")


class ExitMessage(unittest.TestCase):
    def invoke(self, code, keep_going=False):
        args = ['rx', 'host', '--shell', 'bash']
        if keep_going:
            args.append('--keep-going')
        args += ['--', 'false']
        output = io.StringIO()
        with patch.object(sys, 'argv', args), patch.object(rx, 'config_hosts', return_value=['host']), \
                patch.object(rx, 'ssh_bin', return_value='ssh'), patch.object(rx, 'run', return_value=code), \
                redirect_stderr(output):
            self.assertEqual(rx.main(), code)
        return output.getvalue()

    def test_failure_explains_fail_fast(self):
        self.assertEqual(self.invoke(7), 'rx: the script on host exited 7 '
                         '(rx stops at the first failing command; --keep-going runs past failures)\n')

    def test_keep_going_has_no_fail_fast_hint(self):
        self.assertEqual(self.invoke(7, True), 'rx: the script on host exited 7\n')

    def test_success_and_connection_failure(self):
        self.assertEqual(self.invoke(0), '')
        self.assertEqual(self.invoke(255), "rx: exit 255 from host: ssh couldn't connect, or the script exited 255\n")


class Parse(unittest.TestCase):
    def test_forms(self):
        self.assertEqual(rx.parse(["h", "-C", "/x", "--", "ls", "-l"])[2:], ("command", ["ls", "-l"]))
        self.assertEqual(rx.parse(["h", "put", "a", "b"])[2:], ("put", ["a", "b"]))
        host, opts, form, _ = rx.parse(["h", "--keep-going", "--shell", "pwsh"])
        self.assertEqual((form, opts["keep_going"], opts["shell"]), ("script", True, "pwsh"))
        with self.assertRaisesRegex(rx.UsageError, "goes after --"):
            rx.parse(["h", "ls"])
        with self.assertRaisesRegex(rx.UsageError, "--shell takes"):
            rx.parse(["h", "--shell", "zsh"])
        with self.assertRaisesRegex(rx.UsageError, "-C needs a value"):
            rx.parse(["h", "-C"])


if __name__ == "__main__":
    unittest.main()
