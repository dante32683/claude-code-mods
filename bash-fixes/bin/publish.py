#!/usr/bin/env python
"""Push this branch's commits without touching anyone's uncommitted work.

Usage: publish [remote]   (default: the branch's remote, else origin). Commit first.

`git pull --rebase` refuses to run while other chats have unsaved edits in a shared
checkout. When the remote has moved on, publish replays your commits on it in a throwaway
worktree, pushes from there, and then moves this checkout forward, leaving unsaved edits
alone. It pushes nothing if the commits conflict or if the remote changed a file that has
unsaved edits here.
"""
import os
import shutil
import subprocess
import sys
import tempfile

TRIES = 4


class Stop(Exception):
    pass


def git(*args, cwd=None, check=True):
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if check and r.returncode:
        raise Stop(f"git {' '.join(args)} failed: {(r.stderr or r.stdout).strip()}")
    return r


def out(*args, cwd=None):
    return git(*args, cwd=cwd).stdout.strip()


def lines(text):
    return [line for line in text.splitlines() if line]


def dirty_paths():
    # Not out(): stripping would eat the leading space of the first entry's status.
    entries = git("status", "--porcelain", "-z", "--untracked-files=all").stdout.split("\0")
    paths = set()
    i = 0
    while i < len(entries):
        entry = entries[i]
        i += 1
        if not entry:
            continue
        paths.add(entry[3:])
        if entry[0] in "RC":  # a rename's original path comes next
            paths.add(entries[i])
            i += 1
    return paths


def move_checkout(old, new):
    """Fast-forward the index and files from old to new, keeping unsaved edits."""
    moved = git("read-tree", "-m", "-u", old, new, check=False)
    if moved.returncode:
        return moved.stderr.strip()
    updated = git("update-ref", "-m", "publish", "HEAD", new, old, check=False)
    return updated.stderr.strip() if updated.returncode else ""


def replay(picks, base, branch, remote):
    """Cherry-pick picks onto base in a throwaway worktree and push. Returns the new commit, or None if the remote moved."""
    temp = tempfile.mkdtemp(prefix="publish-")
    tree = os.path.join(temp, "w")
    try:
        git("worktree", "add", "-q", "--detach", "--no-checkout", tree, base)
        git("checkout", "-q", "--detach", base, cwd=tree)
        for commit in picks:
            picked = git("cherry-pick", commit, cwd=tree, check=False)
            if picked.returncode:
                files = lines(out("diff", "--name-only", "--diff-filter=U", cwd=tree))
                title = out("log", "-1", "--format=%h %s", commit)
                raise Stop(f"Not published: {title} conflicts with the remote in {', '.join(files) or 'the working tree'}. Nothing was pushed; merge by hand in a separate worktree.")
        new = out("rev-parse", "HEAD", cwd=tree)
        pushed = git("push", "-q", remote, f"{new}:refs/heads/{branch}", cwd=tree, check=False)
        if pushed.returncode == 0:
            return new
        if "rejected" in pushed.stderr or "fetch first" in pushed.stderr:
            return None
        raise Stop(f"Push failed: {pushed.stderr.strip()}")
    finally:
        git("worktree", "remove", "--force", tree, check=False)
        shutil.rmtree(temp, ignore_errors=True)
        git("worktree", "prune", check=False)


def publish(remote):
    os.chdir(out("rev-parse", "--show-toplevel"))
    branch = git("symbolic-ref", "--short", "-q", "HEAD", check=False).stdout.strip()
    if not branch:
        raise Stop("Not on a branch.")
    gitdir = out("rev-parse", "--git-dir")
    if any(os.path.exists(os.path.join(gitdir, name)) for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply")):
        raise Stop("A merge or rebase is in progress here; publish after it ends.")
    remote = remote or git("config", f"branch.{branch}.remote", check=False).stdout.strip() or "origin"

    for _ in range(TRIES):
        # --no-write-fetch-head: each fetch truncates FETCH_HEAD and then appends to it, so two that
        # overlap leave two for-merge lines, and another chat's `git pull` in this shared checkout dies
        # with "Cannot fast-forward to multiple branches" (12-03). Only `git pull` needs FETCH_HEAD.
        git("fetch", "-q", "--no-write-fetch-head", remote, f"+refs/heads/{branch}:refs/remotes/{remote}/{branch}")
        upstream = f"{remote}/{branch}"
        head = out("rev-parse", "HEAD")
        base = out("rev-parse", upstream)
        ahead = int(out("rev-list", "--count", f"{upstream}..HEAD"))
        behind = int(out("rev-list", "--count", f"HEAD..{upstream}"))
        if not ahead:
            print(f"Nothing to publish: {branch} has no commits that {upstream} lacks.")
            return
        if not behind:
            pushed = git("push", "-q", remote, f"HEAD:refs/heads/{branch}", check=False)
            if pushed.returncode == 0:
                print(f"Published {ahead} commit(s) to {upstream} at {head[:8]}.")
                return
            if "rejected" in pushed.stderr or "fetch first" in pushed.stderr:
                continue
            raise Stop(f"Push failed: {pushed.stderr.strip()}")

        merge_base = out("merge-base", "HEAD", upstream)
        theirs = set(lines(out("diff", "--name-only", merge_base, upstream)))
        overlap = sorted(theirs & dirty_paths())
        if overlap:
            raise Stop(f"Not published: the remote changed {', '.join(overlap)}, which has uncommitted edits here. Commit or wait for those edits, then run publish again.")
        if git("rev-list", "--merges", "-n", "1", f"{upstream}..HEAD").stdout.strip():
            raise Stop("Not published: the local commits include a merge. Merge the remote by hand in a separate worktree.")
        picks = lines(out("rev-list", "--reverse", "--cherry-pick", "--right-only", "--no-merges", f"{upstream}...HEAD"))
        new = replay(picks, base, branch, remote) if picks else base
        if new is None:
            continue
        problem = move_checkout(head, new)
        if problem:
            print(f"Published to {upstream} at {new[:8]}, but this checkout couldn't move forward: {problem}\nRun publish again once that clears.")
            return
        print(f"Published {len(picks)} commit(s) to {upstream} at {new[:8]}, on top of {behind} new remote commit(s). This checkout moved forward; unsaved edits were left alone.")
        return
    raise Stop(f"The remote kept moving; gave up after {TRIES} tries. Run publish again.")


def main():
    args = sys.argv[1:]
    if args and args[0] in ("-h", "--help"):
        print(__doc__.strip())
        return 0
    if len(args) > 1:
        print("Usage: publish [remote]", file=sys.stderr)
        return 2
    try:
        publish(args[0] if args else "")
    except Stop as stop:
        print(stop, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
