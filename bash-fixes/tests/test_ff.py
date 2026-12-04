"""ff, run against real fd in a throwaway git repo. Everything's index isn't tested here."""

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
FF = os.path.join(HERE, "..", "bin", "ff.py")
spec = importlib.util.spec_from_file_location("ff", FF)
ff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ff)


class Folders(unittest.TestCase):
    def test_lists_only_folders_with_the_exact_name(self):
        a = ff.argparse.Namespace(pattern="chart-app", dirs=False, ext=None, all=False)
        with unittest.mock.patch.object(ff, "search_machine", return_value=(["C:/dev/chart-app", "C:/dev/chart-app-old"], True)):
            self.assertEqual(ff.folders_named(a), ["C:/dev/chart-app"])

    def test_skipped_when_the_search_is_for_something_narrower(self):
        a = ff.argparse.Namespace(pattern="chart-app", dirs=False, ext=["js"], all=False)
        self.assertEqual(ff.folders_named(a), [])


class Repo(unittest.TestCase):
    def setUp(self):
        if shutil.which("fd") is None:
            self.skipTest("fd isn't installed")
        self.dir = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, True)
        subprocess.run(["git", "init", "-q"], cwd=self.dir, check=True)
        for f, text in [("src/app.py", ""), ("src/app_test.py", ""), ("docs/notes.md", ""), ("docs/app.md", ""),
                        ("out/gen.py", ""), (".gitignore", "out/\n")]:
            path = os.path.join(self.dir, f)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as h:
                h.write(text)

    def ff(self, *args, cwd=None):
        return subprocess.run([sys.executable, FF, *args], cwd=cwd or self.dir, capture_output=True, text=True, timeout=30)

    def lines(self, *args, cwd=None):
        return self.ff(*args, cwd=cwd).stdout.split()

    def test_exact_name_comes_first(self):
        self.assertEqual(self.lines("app.py")[0], "src/app.py")

    def test_a_full_file_name_shows_only_exact_matches(self):
        self.assertEqual(self.lines("app.py"), ["src/app.py"])
        self.assertEqual(sorted(self.lines("*app.py*")), ["src/app.py"])

    def test_wildcards_and_extension(self):
        self.assertEqual(sorted(self.lines("*_test.py")), ["src/app_test.py"])
        self.assertEqual(sorted(self.lines("app", "-e", "md")), ["docs/app.md"])

    def test_gitignored_files_need_all(self):
        self.assertEqual(self.lines("gen.py"), [])
        self.assertEqual(self.lines("gen.py", "-a"), ["out/gen.py"])

    def test_a_slash_matches_the_path(self):
        self.assertEqual(sorted(self.lines("src/app_t")), ["src/app_test.py"])
        self.assertEqual(sorted(self.lines("docs/*.md")), ["docs/app.md", "docs/notes.md"])

    def test_paths_work_from_where_you_stand(self):
        sub = os.path.join(self.dir, "src")
        self.assertEqual(self.lines("notes", cwd=sub), [ff.clean(os.path.join(self.dir, "docs/notes.md"))])
        self.assertEqual(self.lines("app_test", cwd=sub), ["app_test.py"])
        self.assertEqual(self.lines("notes", "docs"), ["docs/notes.md"])

    def test_several_words_use_folder_names(self):
        self.assertEqual(self.lines("src app_t"), ["src/app_test.py"])
        self.assertEqual(self.lines("docs app"), ["docs/app.md"])
        self.assertEqual(self.lines("src notes"), [])

    def test_i_is_accepted(self):
        self.assertEqual(self.lines("APP.PY", "-i")[0], "src/app.py")

    def test_folders(self):
        self.assertEqual(self.lines("doc", "-d"), ["docs"])

    def test_nothing_found_is_status_1_with_a_note_and_clean_stdout(self):
        p = self.ff("zzz-no-such-file")
        self.assertEqual((p.returncode, p.stdout), (1, ""))
        self.assertIn("no file matching", p.stderr)

    def test_limit_goes_to_stderr(self):
        p = self.ff("a", "-n", "1")
        self.assertEqual(len(p.stdout.split()), 1)
        self.assertIn("showing 1 of", p.stderr)

    def test_recent_prints_dates(self):
        out = self.ff("notes", "-t").stdout
        self.assertRegex(out, r"^\d{4}-\d\d-\d\d \d\d:\d\d  docs/notes.md")

    def test_a_missing_folder_is_an_error(self):
        p = self.ff("app", "no/such/folder")
        self.assertEqual(p.returncode, 2)
        self.assertIn("isn't a folder", p.stderr)

    def test_three_words_without_m_ask_for_quotes(self):
        p = self.ff("src", "app", "docs")
        self.assertEqual(p.returncode, 2)
        self.assertIn('quote several words', p.stderr)

    def test_a_longer_name_note_keeps_the_folder_words(self):
        p = self.ff("src app_test.py")
        self.assertEqual(p.stdout.split(), ["src/app_test.py"])
        with open(os.path.join(self.dir, "src", "app_test.py.bak"), "w"):
            pass
        p = self.ff("src app_test.py")
        self.assertIn("ff 'src *app_test.py*' lists them too", p.stderr)


class Filters(unittest.TestCase):
    def test_copies_are_junk_and_real_files_are_not(self):
        for p in ["C:/Users/d/AppData/Local/Temp/x/quiz.md", "C:/r/node_modules/a/b.js", "C:/Users/d/.claude/projects/p/s.jsonl"]:
            self.assertTrue(ff.JUNK.search(p), p)
        for p in ["C:/Users/d/Documents/example-project/quiz.md", "C:/Users/d/.claude/skills/x/SKILL.md", "C:/Users/d/dev/example-tools/a.py"]:
            self.assertFalse(ff.JUNK.search(p), p)

    def test_secret_names_show_only_when_asked_for_by_exact_name(self):
        a = ff.argparse.Namespace(pattern="tools key")
        for p in ["C:/r/ca.key", "C:/r/.env", "C:/r/app/auth.json", "C:/vm/guest-cred.xml", "C:/r/id_ed25519", "C:/r/c.pfx"]:
            self.assertTrue(ff.secret(p, a), p)
        for p in ["C:/r/keys.md", "C:/r/.env.example", "C:/r/key.rs", "C:/r/credits.xml"]:
            self.assertFalse(ff.secret(p, a), p)
        self.assertFalse(ff.secret("C:/r/ca.key", ff.argparse.Namespace(pattern="ca.key")))
        self.assertFalse(ff.secret("C:/r/.env", ff.argparse.Namespace(pattern="dev .env")))

    def test_credentials_are_never_listed(self):
        for p in ["C:/Users/d/.ssh/id_rsa", "C:/Users/d/AppData/Local/Google/Chrome/User Data/Default/Cookies"]:
            self.assertTrue(ff.SENSITIVE.search(p), p)


if __name__ == "__main__":
    unittest.main()
