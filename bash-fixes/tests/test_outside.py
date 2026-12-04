"""Tests for bin/outside.py. Run from the bash-fixes folder:

    python -m unittest discover -s tests -p "test_*.py"
"""

import os
import subprocess
import sys
import unittest
from unittest import mock

BIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin")
sys.path.insert(0, BIN)

import outside  # noqa: E402


class Args(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(outside.parse_args([]), (120, None, []))

    def test_path_and_args(self):
        self.assertEqual(outside.parse_args(["a.ps1", "x", "-y"]), (120, "a.ps1", ["x", "-y"]))

    def test_timeout(self):
        self.assertEqual(outside.parse_args(["--timeout", "5", "a.ps1"]), (5.0, "a.ps1", []))

    def test_bad(self):
        for argv in (["--timeout"], ["--timeout", "x"], ["--timeout", "0"], ["--nope"]):
            with self.assertRaises(outside.UsageError):
                outside.parse_args(argv)


class Files(unittest.TestCase):
    def test_wrapper(self):
        w = outside.build_wrapper(r"C:\t\s.ps1", ["a b", "it's"], r"C:\t\log.txt", r"C:\t\done.txt")
        self.assertIn("-ExecutionPolicy Bypass", w)
        self.assertIn("@('a b', 'it''s')", w)
        self.assertIn(r"-File 'C:\t\s.ps1' @a *>> 'C:\t\log.txt'", w)
        self.assertIn("$LASTEXITCODE", w)
        self.assertIn(r"'C:\t\done.txt'", w)

    def test_vbs(self):
        v = outside.build_vbs(r"C:\t\wrapper.ps1")
        self.assertIn("conhost.exe --headless pwsh", v)
        self.assertIn(r'-File ""C:\t\wrapper.ps1""', v)
        self.assertTrue(v.rstrip().endswith(", 0, True"))


@unittest.skipUnless(os.name == "nt", "needs Windows")
class Launch(unittest.TestCase):
    def launched(self, sid):
        calls = []
        with mock.patch.object(outside, "session_id", return_value=sid), \
             mock.patch.object(outside.subprocess, "Popen", side_effect=lambda a, **k: calls.append(a)):
            outside.launch(r"C:\t\wrapper.ps1", r"C:\t\run.vbs")
        return calls[0]

    def test_desktop_session_goes_through_explorer(self):
        self.assertEqual(self.launched(1), ["explorer.exe", r"C:\t\run.vbs"])

    def test_session_0_runs_pwsh_directly(self):
        # Over SSH explorer.exe has no shell to hand the script to; it never ran (check.sh hung).
        a = self.launched(0)
        self.assertEqual(a[0], "pwsh")
        self.assertEqual(a[-1], r"C:\t\wrapper.ps1")

    def test_session_id_reads_this_process(self):
        self.assertIsInstance(outside.session_id(), int)


@unittest.skipUnless(os.name == "nt", "needs Windows")
class EndToEnd(unittest.TestCase):
    def outside(self, script, *extra):
        return subprocess.run([sys.executable, os.path.join(BIN, "outside.py"), *extra],
                              input=script, capture_output=True, text=True, encoding="utf-8", timeout=90)

    def test_output_and_exit_code(self):
        r = self.outside("Write-Output hi; exit 3")
        self.assertEqual(r.stdout.strip(), "hi")
        self.assertEqual(r.returncode, 3)

    def test_uncaught_error(self):
        r = self.outside("$ErrorActionPreference = 'Stop'; throw 'boom'")
        self.assertIn("boom", r.stdout)
        self.assertNotEqual(r.returncode, 0)

    def test_sees_real_hkcu(self):
        r = self.outside("(Get-ItemProperty 'HKCU:\\Console\\%%Startup').DelegationConsole")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertRegex(r.stdout.strip(), r"^\{[0-9A-Fa-f-]{36}\}$")

    def test_timeout(self):
        r = self.outside("Write-Output early; Start-Sleep 30", "--timeout", "3")
        self.assertEqual(r.returncode, 124)
        self.assertIn("timed out", r.stderr)


if __name__ == "__main__":
    unittest.main()
