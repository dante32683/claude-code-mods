"""guards.sh shell functions, run in Git Bash with a stand-in for the native program."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GUARDS = os.path.join(HERE, "..", "hooks", "guards.sh")


class GhApi(unittest.TestCase):
    def setUp(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None:
            self.skipTest("Windows Git Bash only")
        self.bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        # A bash stand-in for gh that hands its arguments to native python,
        # which sees them after Git Bash's path rewriting, as gh.exe would.
        with open(os.path.join(self.dir, "gh"), "w", newline="\n") as f:
            f.write("#!/usr/bin/env bash\nexec python -c 'import json,sys; print(json.dumps(sys.argv[1:]))' \"$@\"\n")
        self.file = os.path.join(self.dir, "body.json")
        open(self.file, "w").close()

    def unix(self, path):
        return subprocess.run(["cygpath", "-u", path], capture_output=True, text=True, check=True).stdout.strip()

    def mixed(self, path):
        return subprocess.run(["cygpath", "-m", path], capture_output=True, text=True, check=True).stdout.strip()

    def gh(self, *args):
        script = f'source "$1"; shift; PATH="$(cygpath -u "{self.dir}"):$PATH"; gh "$@"'
        out = subprocess.run([self.bash, "-c", script, "x", GUARDS, *args], capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def test_api_keeps_endpoint_and_fields_and_converts_real_files(self):
        f = self.unix(self.file)
        got = self.gh("api", "/advisories/GHSA-x", "-f", "path=/docs", "-F", f"body=@{f}", "--input", f)
        self.assertEqual(got, ["api", "/advisories/GHSA-x", "-f", "path=/docs", "-F", f"body=@{self.mixed(self.file)}", "--input", self.mixed(self.file)])

    def test_other_commands_keep_default_rewriting(self):
        got = self.gh("repo", "clone", "o/r", "/c/not-made-yet")
        self.assertEqual(got, ["repo", "clone", "o/r", "C:/not-made-yet"])


class Stdin(unittest.TestCase):
    def test_a_program_reading_stdin_does_not_wait_on_the_tool_pipe(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None:
            self.skipTest("Windows Git Bash only")
        bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        # stdin is a pipe nobody writes to or closes, like claude.exe's. After the
        # guards, stdin is the empty hooks/empty-stdin, so a reader ends at once,
        # and pipes inside the command still work.
        script = 'source "$1"; readlink /proc/$$/fd/0; timeout 8 cat | wc -c; printf "a\\nb\\n" | grep -c b'
        p = subprocess.run([bash, "-c", script, "x", GUARDS], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=20)
        lines = p.stdout.split()
        self.assertTrue(lines[0].endswith("/hooks/empty-stdin"), lines[0])
        self.assertEqual(lines[1:], ["0", "1"])

    def test_sourcing_runs_no_program(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None:
            self.skipTest("Windows Git Bash only")
        bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        # guards.sh runs before every command, and on Git Bash each fork costs
        # ~45 ms. With PATH empty, any program it ran would fail and print.
        script = 'PATH=; source "$1"; echo "${PATH%%:*}"'
        p = subprocess.run([bash, "-c", script, "x", GUARDS], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=20)
        self.assertEqual(p.stderr, "")
        self.assertTrue(p.stdout.strip().endswith("/bin"), p.stdout)
        self.assertNotIn(":", p.stdout.strip())

    def test_tool_functions_run_their_scripts(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None:
            self.skipTest("Windows Git Bash only")
        bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        script = 'source "$1"; for t in edits ff publish rx outside screen-color; do $t --help >/dev/null 2>&1 || echo "$t failed"; done'
        p = subprocess.run([bash, "-c", script, "x", GUARDS], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.stdout, "")

    def test_rg_with_no_path_searches_the_folder_but_keeps_piped_input(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None or shutil.which("rg") is None:
            self.skipTest("Windows Git Bash with ripgrep only")
        bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        with open(os.path.join(folder, "a.kt"), "w") as f:
            f.write("class A\n")
        # Seen 2026-11-10: on the tool's closed stdin pipe, `rg -g '*.kt' class` searched
        # that empty pipe instead of the folder and found nothing.
        script = (
            'source "$1"; cd "$2"; rg -l -g "*.kt" class; echo "--"; '
            'printf "x class\\n" | rg -c class; rg -c class <<< "y class"'
        )
        p = subprocess.run([bash, "-c", script, "x", GUARDS, folder], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=20)
        self.assertEqual(p.stdout.split(), ["a.kt", "--", "1", "1"])

    def test_python_isolated_mode_ends_on_no_input(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None:
            self.skipTest("Windows Git Bash only")
        bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        # On /dev/null, `python -I -` starts the REPL and spins forever.
        script = 'source "$1"; timeout 8 python -I - >/dev/null 2>&1; echo $?'
        p = subprocess.run([bash, "-c", script, "x", GUARDS], stdin=subprocess.PIPE, capture_output=True, text=True, timeout=20)
        self.assertEqual(p.stdout.strip(), "0")


class WinSwitchTools(unittest.TestCase):
    def setUp(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None:
            self.skipTest("Windows Git Bash only")
        self.bash = os.path.join(os.path.dirname(cygpath), "bash.exe")
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        # A stand-in powercfg that prints its arguments as native python sees them.
        with open(os.path.join(self.dir, "powercfg"), "w", newline="\n") as f:
            f.write("#!/usr/bin/env bash\nexec python -c 'import json,sys; print(json.dumps(sys.argv[1:]))' \"$@\"\n")

    def test_switches_stay_and_real_paths_become_windows_paths(self):
        unix = subprocess.run(["cygpath", "-u", self.dir], capture_output=True, text=True, check=True).stdout.strip()
        script = f'source "$1"; shift; PATH="{unix}:$PATH"; powercfg "$@"'
        out = subprocess.run([self.bash, "-c", script, "x", GUARDS, "/change", "standby-timeout-dc", "0", "/output", unix],
                             capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), ["/change", "standby-timeout-dc", "0", "/output", os.path.normpath(self.dir)])

    def test_one_letter_switches_stay_though_drive_mounts_exist(self):
        # /c and /e exist in Git Bash (the C: and E: mounts), but icacls /c and
        # robocopy /e are switches.
        unix = subprocess.run(["cygpath", "-u", self.dir], capture_output=True, text=True, check=True).stdout.strip()
        script = f'source "$1"; shift; PATH="{unix}:$PATH"; powercfg "$@"'
        out = subprocess.run([self.bash, "-c", script, "x", GUARDS, "/grant", "u:F", "/t", "/c", "/e"],
                             capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), ["/grant", "u:F", "/t", "/c", "/e"])


if __name__ == "__main__":
    unittest.main()


class PwshStdin(unittest.TestCase):
    """`pwsh -Command -` skipped a multi-line block with no blank line after it."""

    def setUp(self):
        cygpath = shutil.which("cygpath")
        if os.name != "nt" or cygpath is None or shutil.which("pwsh") is None:
            self.skipTest("Windows Git Bash with pwsh only")
        self.bash = os.path.join(os.path.dirname(cygpath), "bash.exe")

    def run_ps(self, script, *args):
        # guards.sh swaps stdin for a closed pipe, so the script is piped in after it.
        cmd = 'source "$1"; s=$2; shift 2; printf "%s" "$s" | pwsh -NoProfile "$@"'
        return subprocess.run([self.bash, "-c", cmd, "x", GUARDS, script, *args],
                              capture_output=True, text=True, timeout=60)

    def test_a_block_with_no_blank_line_after_it_runs(self):
        out = self.run_ps('foreach ($i in 1,2) {\n  Write-Output "loop $i"\n}\nWrite-Output after\n', "-Command", "-")
        self.assertEqual(out.stdout.split(), ["loop", "1", "loop", "2", "after"])
        self.assertEqual(out.returncode, 0)

    def test_exit_status_matches_command_mode(self):
        self.assertEqual(self.run_ps("Write-Output x\nGet-Item C:\\nope-xyz\n", "-c", "-").returncode, 1)
        self.assertEqual(self.run_ps("exit 3\n", "-Command", "-").returncode, 3)
