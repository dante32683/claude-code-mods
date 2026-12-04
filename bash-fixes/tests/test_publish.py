import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PUBLISH = Path(__file__).resolve().parent.parent / "bin" / "publish.py"


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True).stdout.strip()


class Publish(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        root = Path(self.tmp.name)
        self.bare, self.me, self.other = root / "r.git", root / "me", root / "other"
        git(root, "init", "-q", "--bare", "-b", "main", str(self.bare))
        for repo in (self.me, self.other):
            git(root, "init", "-q", "-b", "main", str(repo))
            git(repo, "config", "user.email", "t@t")
            git(repo, "config", "user.name", "t")
            git(repo, "config", "core.autocrlf", "false")
            git(repo, "remote", "add", "origin", str(self.bare))
        self.commit(self.me, "a.txt", "one\n", "first")
        git(self.me, "push", "-q", "-u", "origin", "main")
        git(self.other, "pull", "-q", "origin", "main")

    def tearDown(self):
        self.tmp.cleanup()

    def commit(self, repo, name, text, message):
        (repo / name).write_text(text)
        git(repo, "add", name)
        git(repo, "commit", "-q", "-m", message)

    def remote_moves(self, name="b.txt"):
        self.commit(self.other, name, "theirs\n", "theirs")
        git(self.other, "push", "-q", "origin", "main")

    def publish(self):
        return subprocess.run([sys.executable, "-I", str(PUBLISH)], cwd=self.me, capture_output=True, text=True)

    def remote_files(self):
        return git(self.bare, "ls-tree", "--name-only", "main").split()

    def test_plain_push(self):
        self.commit(self.me, "c.txt", "mine\n", "mine")
        self.assertEqual(self.publish().returncode, 0)
        self.assertIn("c.txt", self.remote_files())

    def test_replays_over_remote_and_keeps_unsaved_edits(self):
        self.remote_moves()
        self.commit(self.me, "c.txt", "mine\n", "mine")
        (self.me / "a.txt").write_text("unsaved\n")
        (self.me / "new.txt").write_text("untracked\n")
        r = self.publish()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(self.remote_files()), ["a.txt", "b.txt", "c.txt"])
        self.assertEqual((self.me / "a.txt").read_text(), "unsaved\n")
        self.assertEqual((self.me / "new.txt").read_text(), "untracked\n")
        self.assertEqual((self.me / "b.txt").read_text(), "theirs\n")
        self.assertEqual(git(self.me, "rev-parse", "HEAD"), git(self.bare, "rev-parse", "main"))
        self.assertEqual(git(self.me, "status", "--porcelain", "-uno"), "M a.txt")
        self.assertNotIn("publish-", git(self.me, "worktree", "list"))

    def test_stops_when_remote_changed_an_unsaved_file(self):
        self.remote_moves("a.txt")
        self.commit(self.me, "c.txt", "mine\n", "mine")
        (self.me / "a.txt").write_text("unsaved\n")
        before = git(self.bare, "rev-parse", "main")
        r = self.publish()
        self.assertEqual(r.returncode, 1)
        self.assertIn("a.txt", r.stderr)
        self.assertEqual(git(self.bare, "rev-parse", "main"), before)
        self.assertEqual((self.me / "a.txt").read_text(), "unsaved\n")

    def test_conflict_pushes_nothing(self):
        self.remote_moves("c.txt")
        self.commit(self.me, "c.txt", "mine\n", "mine")
        before = git(self.bare, "rev-parse", "main")
        r = self.publish()
        self.assertEqual(r.returncode, 1)
        self.assertIn("conflicts", r.stderr)
        self.assertEqual(git(self.bare, "rev-parse", "main"), before)
        self.assertEqual(git(self.me, "log", "-1", "--format=%s"), "mine")

    def test_nothing_to_publish(self):
        r = self.publish()
        self.assertEqual(r.returncode, 0)
        self.assertIn("Nothing to publish", r.stdout)


if __name__ == "__main__":
    unittest.main()
