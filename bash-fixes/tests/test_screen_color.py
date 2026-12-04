"""Tests for bin/screen_color.py, with the display calls faked. Run from the bash-fixes folder:

    python -m unittest discover -s tests -p "test_*.py"
"""

import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

BIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin")
sys.path.insert(0, BIN)

import screen_color  # noqa: E402


class FakeDisplays:
    """Stands in for screen_color.run: a panel with auto color management and a monitor without it."""

    def __init__(self, panel_on):
        self.state = {"EXAMPLE01": panel_on}
        self.calls = []

    def __call__(self, *args):
        self.calls.append(args)
        if args[0] == "set":
            _, mode, key = args
            self.state[key] = mode == "on"
        return [
            {"key": "EXAMPLE01", "name": "panel", "supported": True, "enabled": self.state["EXAMPLE01"]},
            {"key": "SAM03C7", "name": "monitor", "supported": False, "enabled": False},
        ]


class OffAndRestore(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.saved = (screen_color.run, screen_color.STATE)
        screen_color.STATE = Path(self.dir.name) / "turned-off.json"

    def tearDown(self):
        screen_color.run, screen_color.STATE = self.saved
        self.dir.cleanup()

    def main(self, *argv):
        with redirect_stdout(io.StringIO()) as out:
            code = screen_color.main(list(argv))
        return code, out.getvalue()

    def test_off_then_restore_returns_the_panel_to_on(self):
        fake = screen_color.run = FakeDisplays(panel_on=True)
        self.assertEqual(self.main("off")[0], 0)
        self.assertFalse(fake.state["EXAMPLE01"])
        self.assertEqual(self.main("restore")[0], 0)
        self.assertTrue(fake.state["EXAMPLE01"])
        self.assertFalse(screen_color.STATE.exists())

    def test_restore_leaves_a_display_that_was_already_off(self):
        fake = screen_color.run = FakeDisplays(panel_on=False)
        self.main("off")
        code, out = self.main("restore")
        self.assertEqual(code, 0)
        self.assertFalse(fake.state["EXAMPLE01"])
        self.assertIn("Nothing to restore", out)

    def test_a_second_off_keeps_what_the_first_turned_off(self):
        fake = screen_color.run = FakeDisplays(panel_on=True)
        self.main("off")
        self.main("off")
        self.main("restore")
        self.assertTrue(fake.state["EXAMPLE01"])

    def test_bad_usage_exits_2(self):
        screen_color.run = FakeDisplays(panel_on=True)
        with redirect_stdout(io.StringIO()):
            self.assertEqual(screen_color.main(["bogus"]), 2)
            self.assertEqual(screen_color.main(["on"]), 2)


if __name__ == "__main__":
    unittest.main()
