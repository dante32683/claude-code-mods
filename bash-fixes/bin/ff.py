"""ff: find files and folders by name, fast, without crawling the disk.

    ff report                 this repo (or, outside a repo, the whole machine)
    ff report some/folder     only under that folder
    ff -m report              the whole machine
    ff -m "editor config"      several words: the last is in the file's name, the rest
                              anywhere in its path, so a folder name narrows the search
                              (with -m the quotes are optional: there's no folder to give)
    ff -m "Exports *"         everything under a folder whose path holds Exports
    ff '*.test.ts'            wildcards work; otherwise any part of the name matches
    ff src/app.py             a / in the pattern matches against the path too

Options:
    -m, --machine   search the whole machine using Everything's index
    -d, --dirs      folders instead of files
    -e, --ext EXT   only this extension (repeatable: -e pdf -e docx)
    -t, --recent    newest first, with each file's modified date
    -n, --limit N   show at most N (default 40)
    -a, --all       include what's normally skipped (Temp, build output, .gitignored files)

Matching ignores case.

Prints one path per line, best match first, so it chains:

    ff -e md notes | xargs rg -l TODO

Search *inside* files with rg. Notes go to stderr, so stdout holds only paths.
Exit status: 0 found, 1 nothing found, 2 error.
"""

import argparse
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime

TIMEOUT = 20
# Copies and caches that bury the real file in a machine-wide search.
JUNK = re.compile(
    r"/(node_modules|__pycache__|\.git|\.venv|venv|site-packages|\$Recycle\.Bin|System Volume Information"
    r"|Windows|WinSxS|WindowsApps|Program Files/WindowsApps|\.cache|\.gradle|\.cargo|\.rustup|\.npm|\.nuget"
    r"|target/(debug|release)|build/intermediates"
    r"|AppData/Local/(Temp|Packages|Microsoft/Edge|Google/Chrome|pnpm|npm-cache)"
    r"|\.claude/(worktrees|projects|plugins|shell-snapshots|file-history|compact-history|backups))(/|$)",
    re.I,
)
# Never listed, even with --all: credentials and browser profiles.
SENSITIVE = re.compile(
    r"/AppData/(Local|Roaming)/(Google/Chrome/User Data|Mozilla/Firefox/Profiles|Microsoft/Credentials)(/|$)"
    r"|/\.(ssh|aws|azure|gnupg)(/|$)",
    re.I,
)
# File names that usually hold a secret (keys, certificates with private keys, password stores, tokens). Listed
# only when the search asks for that exact name, so an agent's broad search doesn't surface them.
SECRET_NAME = re.compile(
    r"(^|/)(\.env(\.local|\.production|\.development)?|auth\.json|credentials(\.json|\.xml)?|[^/]*\bcred(ential)?s?\b[^/]*\.xml"
    r"|id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(key|pem|pfx|p12|ppk|kdbx|jks|keystore))$",
    re.I,
)


def asked_name(a):
    """The file name the search asks for: the pattern's last word, after any folder part."""
    return (a.pattern.replace("\\", "/").split() or [""])[-1].rsplit("/", 1)[-1].lower()


def secret(path, a):
    return bool(SECRET_NAME.search(path)) and path.rsplit("/", 1)[-1].lower() != asked_name(a)


def clean(path):
    return path.strip().replace("\\", "/").rstrip("/")


def run(cmd, cwd=None):
    """(stdout lines, finished in time, return code)"""
    try:
        p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           stdin=subprocess.DEVNULL, timeout=TIMEOUT)
        return [x for x in p.stdout.splitlines() if x.strip()], True, p.returncode
    except subprocess.TimeoutExpired as e:
        out = e.stdout or b""
        out = out.decode("utf-8", "replace") if isinstance(out, bytes) else out
        return [x for x in out.splitlines() if x.strip()], False, 0


def repo_root():
    try:
        p = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True,
                           stdin=subprocess.DEVNULL, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return p.stdout.strip() if p.returncode == 0 and p.stdout.strip() else None


def has_wild(pat):
    return any(c in pat for c in "*?[")


def term_test(term, whole_path):
    pat = term.lower()
    target = (lambda p: p.lower()) if whole_path or "/" in pat else (lambda p: p.rsplit("/", 1)[-1].lower())
    if has_wild(pat):
        glob = re.escape(pat).replace(r"\*", ".*").replace(r"\?", ".").replace(r"\[", "[").replace(r"\]", "]")
        if whole_path:
            return lambda p: bool(re.search(glob, target(p)))  # a wildcard path word matches anywhere
        # A wildcard name covers the whole name, as Everything's and fd's globs do: *.stl is a .stl file, not any
        # name with .stl in it. In the last word, src/*.rs is a .rs name in a folder whose name ends in src (a
        # folder name with spaces arrives as several words: `design draft print/*`).
        rx = re.compile(f"{glob}$" if "/" in pat else f"^{glob}$")
        return lambda p: bool(rx.search(target(p)))
    return lambda p: pat in target(p)


def matcher(pattern):
    """A case-insensitive test on a path. Of several words the last is in the name, the rest anywhere in the path."""
    terms = pattern.replace("\\", "/").split()
    tests = [term_test(t, True) for t in terms[:-1]] + [term_test(t, False) for t in terms[-1:]]
    return lambda p: all(t(p) for t in tests)


def rank(pattern, paths):
    pat = (pattern.replace("\\", "/").split() or [""])[-1].rsplit("/", 1)[-1].lower()

    def key(path):
        name = path.rsplit("/", 1)[-1].lower()
        stem = name.rsplit(".", 1)[0]
        return (0 if name == pat or stem == pat else 1 if name.startswith(pat) else 2, path.count("/"), len(path))

    return sorted(paths, key=key)


def folders_named(a):
    """Folders with exactly this name, since a project's folder is usually what a name search is after."""
    if a.dirs or a.ext or not a.pattern or has_wild(a.pattern) or "/" in a.pattern or " " in a.pattern:
        return []
    found, _ = search_machine(argparse.Namespace(**{**vars(a), "dirs": True}))
    return rank(a.pattern, [p for p in visible(found, a) if p.rsplit("/", 1)[-1].lower() == a.pattern.lower()])[:3]


def only_exact(pattern, paths):
    """A full file name (es.exe, config.toml) shouldn't drown in names that merely contain it."""
    name = (pattern.replace("\\", "/").split() or [""])[-1].rsplit("/", 1)[-1].lower()
    if "." not in name or has_wild(name):
        return paths, 0
    exact = [p for p in paths if p.rsplit("/", 1)[-1].lower() == name]
    return (exact, len(paths) - len(exact)) if exact else (paths, 0)


def search_folder(a, root):
    if shutil.which("fd") is None:
        fail("fd isn't on PATH")
    cmd = ["fd", "--hidden", "--exclude", ".git", "--ignore-case", "--color", "never", "--path-separator", "/",
           "--type", "d" if a.dirs else "f"]
    if a.all:
        cmd.append("--no-ignore")
    for e in a.ext or []:
        cmd += ["--extension", e.lstrip(".")]
    pat = a.pattern.replace("\\", "/")
    # A pattern with a / or several words is matched here, on the path relative to the search root.
    simple = pat and "/" not in pat and len(pat.split()) == 1
    if simple:
        cmd += ["--glob", pat if has_wild(pat) else f"*{pat}*"]
    lines, done, _ = run(cmd, cwd=root)
    paths = [clean(x) for x in lines]
    if pat and not simple:
        wanted = matcher(pat)
        paths = [p for p in paths if wanted(p)]
    return paths, done


def search_machine(a):
    es = shutil.which("es")
    if es is None:
        fail("Everything's es.exe isn't on PATH")
    pat = a.pattern.replace("\\", "/")
    # A backslash in a term makes Everything match against the whole path, as path: does.
    words = pat.split()
    if words and "/" in words[-1] and has_wild(words[-1]) and not words[-1].startswith("*"):
        # Everything matches a wildcard path from a folder's start (print\* misses "draft print\"); ff's
        # matcher wants the end of the path, so let the start match anything.
        words[-1] = "*" + words[-1]
    terms = [f"path:{w.replace('/', chr(92))}" for w in words[:-1]] + [w.replace("/", "\\") for w in words[-1:]]
    if a.ext:
        terms.append("ext:" + ";".join(e.lstrip(".") for e in a.ext))
    terms.append("folder:" if a.dirs else "file:")
    lines, done, rc = run([es, "-n", "4000", *terms])
    if rc != 0 and not lines:
        fail("Everything didn't answer. Is the Everything app running?")
    paths = [clean(x) for x in lines]
    wanted = matcher(pat)
    return [p for p in paths if wanted(p)], done


def visible(paths, a):
    kept = [p for p in paths if not SENSITIVE.search(p)]
    return kept if a.all else [p for p in kept if not JUNK.search(p)]


def modified(path, root):
    try:
        return os.path.getmtime(os.path.join(root, path) if root else path)
    except OSError:
        return 0


def shown(path, root):
    """The path to print: relative to the current folder when it's under it, else absolute."""
    full = os.path.abspath(os.path.join(root, path) if root else path)
    cwd = os.getcwd()
    try:
        inside = os.path.commonpath([full, cwd]).lower() == cwd.lower()
    except ValueError:
        inside = False
    return clean(os.path.relpath(full, cwd) if inside else full)


def fail(msg):
    print(f"ff: {msg}", file=sys.stderr)
    sys.exit(2)


def main():
    if len(sys.argv) == 1 or sys.argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0
    ap = argparse.ArgumentParser(prog="ff", add_help=False)
    ap.add_argument("words", nargs="*")
    ap.add_argument("-m", "--machine", action="store_true")
    ap.add_argument("-d", "--dirs", action="store_true")
    ap.add_argument("-e", "--ext", action="append")
    ap.add_argument("-t", "--recent", action="store_true")
    ap.add_argument("-n", "--limit", type=int, default=40)
    ap.add_argument("-a", "--all", action="store_true")
    ap.add_argument("-i", "--ignore-case", action="store_true")  # already the behavior; accepted for habit
    a = ap.parse_args()
    # ff PATTERN [FOLDER]; -m searches the whole machine, so there every word is part of the pattern.
    if a.machine:
        a.pattern, a.folder = " ".join(a.words), None
    elif len(a.words) > 2:
        fail(f"quote several words as one pattern: ff \"{' '.join(a.words[:-1])}\" [FOLDER], or use ff -m")
    else:
        a.pattern, a.folder = (a.words + ["", None])[:2] if a.words else ("", None)
    if not a.pattern and not a.ext:
        fail("give a name to look for, or -e EXT: ff PATTERN [FOLDER]")

    if a.folder and not os.path.isdir(a.folder):
        fail(f"{a.folder} isn't a folder. Give one pattern, then optionally a folder: ff PATTERN [FOLDER]")

    root = None
    machine = a.machine
    if a.folder and not machine:
        root = a.folder
    elif not machine:
        root = repo_root()
        machine = root is None
    where = "the whole machine" if machine else clean(root)

    if machine:
        paths, done = search_machine(a)
        root = None
    else:
        paths, done = search_folder(a, root)
    found = len(paths)
    paths = visible(paths, a) if machine else [p for p in paths if not SENSITIVE.search("/" + p)]
    hidden = found - len(paths)
    secrets = sum(secret(p, a) for p in paths)
    paths = [p for p in paths if not secret(p, a)]

    if not done:
        print(f"ff: stopped after {TIMEOUT} s, so this list may be missing files. Narrow the folder or use ff -m.", file=sys.stderr)

    if not paths:
        print(f"ff: no {'folder' if a.dirs else 'file'} matching {a.pattern!r} in {where}.", file=sys.stderr)
        if not machine:
            others, _ = search_machine(a)
            others = rank(a.pattern, visible(others, a))
            if others:
                print(f"ff: the whole machine has {len(others)}; ff -m {a.pattern} lists them:", file=sys.stderr)
                for p in others[:3]:
                    print(f"  {p}", file=sys.stderr)
        else:
            if len(a.pattern.split()) == 1 and "/" not in a.pattern and not has_wild(a.pattern):
                print(f"ff: one word matches names only; to search inside a folder, put the folder's name first: "
                      f"ff -m '{a.pattern} *'.", file=sys.stderr)
            if not a.all:
                print("ff: -a also searches Temp, build output, and other skipped folders.", file=sys.stderr)
        return 1

    if machine:
        for folder in folders_named(a):
            print(f"ff: folder with this name: {folder}", file=sys.stderr)
    paths, contains = only_exact(a.pattern, paths)
    if contains:
        *folders, name = a.pattern.split()
        wider = " ".join([*folders, f"*{name}*"])
        print(f"ff: {contains} more have that name inside a longer one (like {name}.bak); "
              f"ff{' -m' if machine else ''} '{wider}' lists them too.", file=sys.stderr)
    total = len(paths)
    if a.recent:
        dated = sorted(((modified(p, root), p) for p in paths), reverse=True)
        for ts, p in dated[: a.limit]:
            print(f"{datetime.fromtimestamp(ts):%Y-%m-%d %H:%M}  {shown(p, root)}")
    else:
        print("\n".join(shown(p, root) for p in rank(a.pattern, paths)[: a.limit]))
    if hidden and not a.all:
        print(f"ff: {hidden} more in Temp, caches, and other skipped folders; -a includes them.", file=sys.stderr)
    if secrets:
        print(f"ff: {secrets} more look like credentials (keys, .env, auth.json) and are hidden; search for one by "
              "its exact file name to list it.", file=sys.stderr)
    if total > a.limit:
        print(f"ff: showing {a.limit} of {total}. Narrow the pattern, add -e EXT or a folder, or raise -n.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(0)
