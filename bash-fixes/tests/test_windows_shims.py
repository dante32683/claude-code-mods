"""Exercise Windows command discovery and the Python entry point without SSH."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest


BIN = Path(__file__).resolve().parents[1] / "bin"


@unittest.skipUnless(os.name == "nt", "Windows command shims")
class WindowsShims(unittest.TestCase):
    def run_command(self, *args):
        env = {**os.environ, "PATH": f"{BIN}{os.pathsep}{os.environ['PATH']}"}
        return subprocess.run(args, env=env, text=True, capture_output=True, timeout=20)

    @unittest.skipUnless(shutil.which("pwsh"), "PowerShell 7 is not installed")
    def test_powershell_resolves_python_shims(self):
        shims = "edits,ff,outside,publish,rx,screen-color"
        result = self.run_command(
            "pwsh", "-NoProfile", "-Command",
            f"(Get-Command {shims} -ErrorAction Stop).Source",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [str(BIN / f"{name}.cmd") for name in shims.split(",")])
        self.assert_rx_hosts("pwsh", "-NoProfile", "-Command", "rx hosts")

    def test_cmd_runs_rx(self):
        self.assert_rx_hosts("cmd.exe", "/d", "/c", "rx hosts")

    def assert_rx_hosts(self, *command):
        expected = self.run_command(sys.executable, str(BIN / "rx.py"), "hosts")
        self.assertEqual(expected.returncode, 0, expected.stderr)
        result = self.run_command(*command)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, expected.stdout)
