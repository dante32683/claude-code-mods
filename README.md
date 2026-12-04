# claude-code-mods

A few mods for Claude Code that I use every day. They work in the terminal and in the desktop app.

![agent-crabs](docs/crabs.svg)

## Install

From a shell:

```
claude plugin marketplace add dante32683/claude-code-mods
claude plugin install agent-crabs@dante32683-mods
```

Swap `agent-crabs` for any mod below. In the desktop app, click + next to the prompt box, then Plugins, add the marketplace `dante32683/claude-code-mods`, and pick the mods you want.

Mods load when a chat starts, so open a new chat after installing.

## Mods

### agent-crabs

A little Clawd above the prompt for each subagent that's running, with what it's doing right now. The crab acts it out: reading a book, walking around with a magnifying glass while it searches, writing on paper while it edits, jogging while a command runs, holding a globe while it's on the web, and thinking in between. It throws confetti when the subagent finishes and sits under a rain cloud if it fails. `/crabs-demo` plays every animation.

Background Bash jobs that launch `claude -p` or `codex exec` also get a row. Each row names the runner, and Codex runs have their own animated mark. Up to three rows stay visible, with the rest listed under `+N`. The desktop app shows the animations, and the terminal uses text glyphs. Live activity for background jobs uses local transcripts and requires `tail` on `PATH`.

### usage-context

Usage bars above the prompt show how much of your plan's 5-hour and weekly limits you've used, how fast you're using them, and how much per hour or day you can spend and still make the reset. Forecasts learn when you typically use Claude. The desktop app shows context use as a dial, and the terminal shows a percentage. **Details** opens a pane with a breakdown of the context window, including memory files, MCP tools, agents, and skills.

`/meter` shows or hides the pane. `/burn` (also `/quota`) prints plan usage, burn rate, and whether you're on pace. It also works in Remote Control. The activity log for the forecast counts Claude Code's own requests and is kept per `CLAUDE_CONFIG_DIR` in the plugin store for 35 days. The last limits reading is saved to `statusline-limits.json` in your Claude folder.

### compact-plus

Before Claude Code compacts, compact-plus saves a searchable history file in `~/.claude/compact-history/`. The saved history caps tool inputs at 2,000 characters and tool results at 12,000. The original `.jsonl` transcript retains full tool payloads. The summary uses handoff-style instructions and can keep recent user messages verbatim, up to 8,000 characters per message and within the `verbatimUserTokens` budget. It preserves precomputed summaries and refreshes instruction files from disk. History older than 30 days is deleted. Claude Code controls when compaction runs.

### repo-peers

Records which checkouts Claude chats are working in and which files they've edited, including writes through `edits` or `cat >`. Install it alongside `bash-fixes` to protect other chats' uncommitted edits in a shared checkout. It records activity on Windows, Linux, and macOS without adding chat notices.

### aside

`/aside <task>` hands a side task to a background worker while your chat keeps going. Unlike `/btw`, the worker has tools. It sees the last few messages for context, and its answer opens in a pane where you can send it to the chat or dismiss it. Haiku by default; `/aside opus: <task>` uses Opus.

### bash-fixes

Windows Git Bash only. It fixes a few ways Claude's Bash tool breaks there: very long commands get cut off or mangled, arguments starting with `/` get turned into Windows paths (`rg` patterns, `gh api` endpoints like `/repos/x`, phone paths like `/sdcard` in `adb`, and `/switches` for `powercfg`, `schtasks`, `reg`, and other Windows tools), a bare `rg pattern` that waits forever on the tool's open stdin, `sed -i` doesn't say when nothing changed, and `rm "${DIR:?}"/...` keeps asking for approval. It also stops a `git commit` from running after a failed check or edit earlier in the same command (pipefail where a pipe gates the rest, and `bash -e` for multi-line commands, since the tool's own shell ignores `set -e`).

`edits` makes exact-text edits from a quoted heredoc. It checks every match before writing, preserves each file's line endings, and accepts `~` and environment variables in file headers. A `--- from` / `--- until` range replaces a block without retyping it. A miss explains the closest match and saves the input for `edits --retry`. Range runs save an `edits --undo`.

It refuses a few commands that go wrong quietly and explains what to run instead. Inline Python or Node file rewrites now run with a note suggesting `edits`.

- a `$` inside a double-quoted `pwsh -Command` body, which Bash expands first;
- a Monitor or background job built on `tail -f` with no end, which outlives what it watches;
- a job detached with a trailing `&` or `nohup`, which outlives the call's hidden console so that every console program it starts later opens a terminal window (use `run_in_background`, or end the command with `wait`);
- root-wide `find`, bare `Start-Process notepad`, and Visual Basic deletes that can silently skip the Recycle Bin;
- foreground sleeps of at least 25 seconds on Windows and main-chat commands that can clearly take more than two minutes;
- with `repo-peers` installed, git commands that can throw away another chat's uncommitted work (`stash`, `--autostash`, `reset --hard`, a merge or pull that isn't a fast-forward, checking out paths this chat didn't write) in a checkout where another chat is working; `[git-solo]` in the description skips it.

In the desktop app, reads and writes to `HKCU` can hit the MSIX package's registry. `outside` runs PowerShell against the normal user registry. `screen-color` checks and changes Windows auto color management for screenshots. `ff` finds files by name with `fd` for a repository or folder, or with Everything's `es.exe` for a machine-wide search. `rx` runs quoted Bash or PowerShell scripts over SSH and supports file transfers and Windows desktop actions. `publish` pushes commits from a shared checkout while leaving working files in place. Each command has `--help`.

The Git and long-foreground guards also work on POSIX hosts. In Claude Code's auto permission mode, Windows commands run as written, with guard refusals and result notes still applied.

## Development

`./check.sh` validates every mod and runs its tests; `./check.sh bash-fixes` checks one.

## Credits

agent-crabs takes its idea from [hamzafer's agent-radar](https://github.com/hamzafer/claude-code-mods) (MIT), and Clawd's shape from Codrops' article on reverse-engineering Claude's mascot animations. Clawd is Anthropic's mascot; this is a fan project, not affiliated with Anthropic. compact-plus's summary style is modeled on OpenAI's Codex CLI.

## License

MIT
