// Command checks and the guards.sh prefix. Pure functions, so tests reach them.
import { commandLines, commandSegments, commandText, commandWords, lexCommand, startsCommand } from './command-text'

// A pwsh or powershell call with -c or -Command and a double-quoted body.
const PWSH_BODY = /(?:^|[\s;&|(])(?:pwsh|powershell)(?:\.exe)?\b[^\n;&|]*?\s-(?:c|command)\s+"((?:[^"\\]|\\.)*)"/gi

// A heredoc feeding edits or rx must preserve its text and close exactly.
export type EditsHeredocProblem = { kind: 'unquoted' } | { kind: 'unclosed' | 'repeated' | 'merged'; delimiter: string; pair?: [string, string] }

export function editsHeredocProblem(command: string, tool: 'edits' | 'rx' = 'edits'): EditsHeredocProblem | undefined {
  const parsed = lexCommand(command)
  const target = new RegExp(startsCommand(tool))
  const closed = new Set<string>()
  for (const line of parsed.lines) {
    const text = line.raw.replace(/^\t+/, '')
    if (closed.has(text)) return { kind: 'repeated', delimiter: text }
    for (const doc of line.heredocs) {
      if (!target.test(doc.consumer)) continue
      if (!doc.quoted) return { kind: 'unquoted' }
      const pair: [string, string] | undefined = line.heredocs.length === 2
        ? [line.heredocs[0]!.delimiter, line.heredocs[1]!.delimiter] : undefined
      const merged = doc.body.split('\n').some(body => lexCommand(body).heredocs.some(next => target.test(next.consumer) && next.delimiter === doc.delimiter))
      if (merged || !doc.closed) return { kind: merged ? 'merged' : 'unclosed', delimiter: doc.delimiter, ...(pair ? { pair } : {}) }
      closed.add(doc.delimiter)
    }
  }
  return undefined
}

function heredocOrder(problem: EditsHeredocProblem, tool: 'edits' | 'rx'): string | undefined {
  if (problem.kind === 'unquoted' || !problem.pair) return undefined
  const [first, second] = problem.pair
  return `This line opens two heredocs (${first}, then ${second}), and Bash reads their bodies in that order: the ${first} text first, ended by ${first}, then the next, ended by ${second}. Put the bodies in that order, or run ${tool} as its own command.`
}

// Why an edits heredoc in this command would hand edits the wrong text, if it would.
export function editsReason(command: string): string | undefined {
  const edits = editsHeredocProblem(command)
  if (edits === undefined) return undefined
  if (edits.kind === 'unquoted') {
    return (
      "Quote the edits heredoc delimiter, as in edits <<'EDITS': unquoted, Bash expands $, backticks and " +
      'backslashes in the edit text before edits sees it.'
    )
  }
  const order = heredocOrder(edits, 'edits')
  if (order) return order
  const d = edits.delimiter
  if (edits.kind === 'unclosed') {
    return (
      `The edits heredoc never closes: no line is exactly ${d}, so Bash would hand edits the ` +
      `rest of the command as edit text. End the edit text with a line that is exactly ${d}.`
    )
  }
  if (edits.kind === 'merged') {
    return (
      `An edits heredoc has no ${d} line before the next edits <<'${d}', so Bash would feed both ` +
      `calls to the first edits as one input. End each with a line that is exactly ${d}.`
    )
  }
  return (
    `A line of the edit text is exactly ${d}, which ends the heredoc early: edits would apply ` +
    'the text above it and Bash would run the rest as commands. Pick a delimiter no content line equals, ' +
    "such as edits <<'END_EDITS'."
  )
}

// Why an rx heredoc in this command would hand rx the wrong script, if it would.
export function rxReason(command: string): string | undefined {
  const rx = editsHeredocProblem(command, 'rx')
  if (rx === undefined) return undefined
  if (rx.kind === 'unquoted') {
    return (
      "Quote the rx heredoc delimiter, as in rx HOST <<'RX': unquoted, Bash here expands $, backticks and " +
      'backslashes in the script before the remote machine sees it.'
    )
  }
  const order = heredocOrder(rx, 'rx')
  if (order) return order
  const d = rx.delimiter
  if (rx.kind === 'repeated') {
    return `A script line is exactly ${d}, which ends the rx heredoc early and runs the rest here. Pick a delimiter no script line equals, such as rx HOST <<'END_RX'.`
  }
  return `The rx heredoc never closes cleanly: end the script with a line that is exactly ${d}.`
}

// An inline script (python or node from a heredoc, -c or -e) that reads a file,
// changes its text (replace, re.sub, or index/find for slicing) and writes it
// back to the same path. edits does that job and fails loudly: str.replace
// changes nothing when its text is missing, so a missed edit passes silently,
// and C or shell text in a Python string has its backslashes read as escapes.
const INLINE_SCRIPT = /(?:^|[\s;&|(`/\\])(?:python[\d.]*|py|node)(?:\.exe)?(?=[ \t])[^\n]*?(?:<<|[ \t]-[ce][ \t])/m
const TRANSFORM = /\.replace\(|\bre\.subn?\(|\.r?(?:index|find)\(/
const OPEN = /\b(?:io\.|codecs\.)?open\(\s*([^,()]+?)\s*(?:,([^()]*))?\)/g
const PATH_METHOD = /([\w.]+(?:\[[^\]\n]*\])?(?:\([^()\n]*\))?)\.(read|write)_(?:text|bytes)\(/g
const NODE_FS = /\b(read|write)FileSync\(\s*([^,()]+?)\s*[,)]/g

// The mode of an open() call from its arguments after the path: the second
// positional argument or mode=, else 'r'. encoding='latin-1' is not a mode.
export function openMode(rest: string | undefined): string {
  const args = (rest ?? '').split(',').map(a => a.trim())
  for (const [i, a] of args.entries()) {
    const named = /^mode\s*=\s*(['"])(.*?)\1$/.exec(a)
    if (named) return named[2]!
    const literal = /^(['"])(.*?)\1$/.exec(a)
    if (i === 0 && literal) return literal[2]!
  }
  return 'r'
}

// Only the Python/Node inputs that actually run, rather than quoted examples or file contents.
export function scriptText(command: string): string {
  return commandText(command, 'scripts')
}

export function rewritesFileInScript(full: string): boolean {
  const command = scriptText(full)
  if (!INLINE_SCRIPT.test(command) || !TRANSFORM.test(command)) return false
  const reads = new Set<string>()
  const writes = new Set<string>()
  const path = (p: string) => p.trim().replaceAll('"', "'")
  for (const m of command.matchAll(OPEN)) {
    const mode = openMode(m[2])
    if (/[wax+]/.test(mode)) writes.add(path(m[1]!))
    if (!/[wax]/.test(mode) || mode.includes('+')) reads.add(path(m[1]!))
  }
  for (const m of command.matchAll(PATH_METHOD)) (m[2] === 'read' ? reads : writes).add(path(m[1]!))
  for (const m of command.matchAll(NODE_FS)) (m[1] === 'read' ? reads : writes).add(path(m[2]!))
  return [...writes].some(w => reads.has(w))
}

// Advisory after the command runs; file rewrites remain allowed.
export function scriptEditNote(command: string): string | undefined {
  if (!rewritesFileInScript(command)) return undefined
  return 'bash-fixes: this script rewrote a file with replace or slicing, which skips a missing match without an error. Check the result (`git diff`). `edits` does this job and fails loudly on a miss.'
}

export function hasUnquotedEditsHeredoc(command: string): boolean {
  return editsHeredocProblem(command)?.kind === 'unquoted'
}

// Refuse only PowerShell-owned variables Bash would expand, while allowing
// intentional Bash interpolation and command substitutions.
export function hasExpandedPwshDollar(command: string): boolean {
  const lines = commandLines(command)
  const raw = lines.map(line => line.raw).join('\n')
  const bare = lines.map(line => line.bare).join('\n')
  for (const m of raw.matchAll(PWSH_BODY)) {
    const host = m[0].search(/\b(?:pwsh|powershell)(?:\.exe)?\b/i)
    if (!/^(?:pwsh|powershell)(?:\.exe)?\b/i.test(bare.slice(m.index + host))) continue
    const body = m[1] ?? ''
    const assigned = new Set([...body.matchAll(/(?<!\\)\$([A-Za-z_]\w*)\s*=(?!=)/g)].map(a => a[1]!.toLowerCase()))
    for (const dollar of body.matchAll(/(?<!\\)\$([A-Za-z_]\w*)(:?)/g)) {
      const name = dollar[1]!.toLowerCase()
      if (assigned.has(name) || /^(?:_|null|true|false|psitem|lastexitcode|args|error|psscriptroot)$/.test(name) || (name === 'env' && dollar[2] === ':')) return true
    }
  }
  return false
}

// Microsoft.VisualBasic's FileSystem.DeleteDirectory/DeleteFile with UIOption.OnlyErrorDialogs: when the Recycle Bin
// can't take an item it deletes it permanently without asking.
// Checked in heredoc bodies too, since `outside <<'PS'` and `rx` bodies run.
const VB_DELETE_QUIET = /FileSystem\]::Delete(?:Directory|File)\([^\n]*OnlyErrorDialogs/i

export function recycleDialogsReason(command: string): string | undefined {
  if (!VB_DELETE_QUIET.test(commandText(command, 'executable'))) return undefined
  return (
    'FileSystem.DeleteDirectory/DeleteFile with OnlyErrorDialogs permanently deletes anything the Recycle Bin ' +
    "can't take, without asking. Recycle through the shell instead, which asks when an item can't be recycled: " +
    "(New-Object -ComObject Shell.Application).Namespace(10).MoveHere('<path>'), one large folder in pieces, and " +
    'confirm each landed in the bin before the next.'
  )
}

// Compatibility wrapper for callers that need raw shell lines.
export function withoutHeredocBodies(command: string): string {
  return commandText(command, 'raw')
}

// An rm or rmdir whose target starts with a shell variable is risky: when the
// variable is empty, "$S"/x turns into /x. Bash's :? guard makes the command
// stop with an error instead when the variable is empty or unset, and changes
// nothing when it's set. So add it: "$S"/x and ${S}/x become "${S:?}"/x and
// ${S:?}/x in the arguments of an rm or rmdir that starts a command, including
// one inside a -c script string (bash -c "rm ...", wsl.exe -e bash -c '... &&
// rm ...'). Claude Code's empty-variable rm check accepts the guarded form.
// Positional parameters and ${S:-...} forms are left alone.
const RM = /(^|[\n;&|(`]|\b(?:then|do|else)\b|-c[ \t]+["'])([ \t]*)(rm|rmdir)(?=[ \t])([^\n;&|)`]*)/g
const TARGET = /(^|[ \t])("?)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?="?\/)/g

export function guardRmTargets(command: string): string {
  return command.replace(RM, (_m, start, space, rm, args: string) =>
    start + space + rm + args.replace(TARGET, (_t, lead, quote, braced, bare) => `${lead}${quote}\${${braced ?? bare}:?}`),
  )
}

// The rm commands the guard above can't make safe: an rm inside a bash -c,
// sh -c, wsl or eval script, which Claude Code can't inspect, and a variable a
// guard doesn't protect ($HOME-style, or set in the command from a value that
// can be / or a top-level folder). Claude Code flags these for review; the hook
// refuses them instead and says how to rewrite the command with a literal path.
// Matches Claude Code's own wording (2.1.304), both its dialog line and its
// longer message.
const SHELL_C_RM = /shell -c script (?:that )?runs rm|Dangerous rm(?:dir)? operation in a shell -c script/
const UNGUARDED_RM = /^Dangerous rm(?:dir)? operation[\s\S]*(?:is a shell variable expansion|This command sets \$|on possibly-empty variable path)/

// Claude Code 2.1.318 can't parse any command whose text holds a dollar sign,
// a second dollar sign, and an open paren in a row, even inside single quotes or
// a quoted heredoc, and asks for approval as an unchecked rm though no rm is
// there. It mostly comes from jQuery-style JavaScript in an edits heredoc.
const UNPARSED = /could not be checked for dangerous rm operations: the shell may read it differently/
const DOUBLE_DOLLAR_PAREN = /\$\$\(/

export function rmAskAdvice(reason: string | undefined, command?: string): string | undefined {
  if (reason === undefined) return undefined
  if (UNPARSED.test(reason) && command !== undefined && DOUBLE_DOLLAR_PAREN.test(command) && !/\brm\b/.test(command)) {
    return (
      "Claude Code's command parser fails on the text $$ followed by ( anywhere in a command, even inside quotes " +
      'or a quoted heredoc, so it would stop for approval though this command runs no rm. Write that text to a ' +
      'file with the Write tool (the edit spec, script, or code) and pass the file instead, as in edits < spec.edits.'
    )
  }
  if (SHELL_C_RM.test(reason)) {
    return (
      'Claude Code cannot check an rm inside a bash -c, sh -c, wsl or eval script, so it would stop for approval. ' +
      'Run the rm as its own Git Bash command on the Windows path, e.g. D="C:/.../dir" && rm -f "$D"/*.png ' +
      '(the $D target is guarded automatically), then run the rest in WSL or the -c script.'
    )
  }
  if (UNGUARDED_RM.test(reason)) {
    const why = reason.split('\n')[0]!.replace(/ This requires explicit approval[^.]*\./, '')
    return `This rm would stop for approval: ${why} Write the target as a literal absolute path.`
  }
  return undefined
}

// An isolation-worktree subagent's folder, where Claude Code refuses any Bash
// command that runs text through `source` (it can't verify the text stays in
// the worktree), so the guards prefix and the script offload would block
// every command there.
const AGENT_WORKTREE = /[\\/]\.claude[\\/]worktrees[\\/]agent-[^\\/]+(?:[\\/]|$)/i

export function isAgentWorktree(cwd: string | undefined, agentId: string | undefined): boolean {
  return agentId !== undefined && cwd !== undefined && AGENT_WORKTREE.test(cwd)
}

export function withGuards(command: string, root: string): string {
  const script = root.replaceAll('\\', '/') + '/hooks/guards.sh'
  return `source '${script}' 2>/dev/null; ${command}`
}

// Git Bash runs without pipefail, so `check | tail -1 && git commit` commits
// after a failed check, and `git push 2>&1 | tail -1` reports success when
// the push failed. Turn pipefail on when a pipeline's status is consumed: a
// `&&` or `||` after a pipe, or a git command that changes the repository or a
// remote anywhere in a command with a pipe. A pipe into `head` can then fail
// on SIGPIPE; that stops the chain visibly, which is the safe way to be wrong.
const PIPE = /(?<![|])\|(?![|&])/
const CHAIN_AFTER_PIPE = /(?<![|])\|(?![|&])[\s\S]*(?:&&|\|\|)/
const GIT_WRITE = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push|merge|rebase|pull|tag|reset|cherry-pick|am)\b/

export function needsPipefail(command: string): boolean {
  const text = commandText(command)
  if (!PIPE.test(text) || /\bpipefail\b/.test(text)) return false
  return CHAIN_AFTER_PIPE.test(text) || GIT_WRITE.test(text)
}

export function withPipefail(command: string): string {
  return needsPipefail(command) ? `set -o pipefail; ${command}` : command
}

// Lines separated by newlines run one after another whatever the earlier ones
// returned, so a failed edit or check on line 1 still lets `git commit` on
// line 2 run. When a command with a git write has more than one top-level
// line, it runs in a child `bash -e` (register.ts) so the first failing line
// stops it. A `set -e` in the command itself does nothing: Claude Code runs
// it inside `eval '...' && ...`, and bash ignores errexit in an && list
// (checked 2026-10-27). A top-level line
// is a non-blank, non-comment line outside a heredoc body; a heredoc's body
// and closing word don't count, and a line ending in \, |, && or || runs on
// into the next. So `edits <<'EOF' && git commit ...` with only body lines
// after it stays one line and gets nothing; anything after the heredoc's
// closing word is a new line. Quoted arguments stay opaque in the lexer's
// command-line view.
const RUNS_ON = /(?:\\|\||&&)[ \t]*$/

export function topLevelLines(command: string): number {
  let count = 0
  let runsOn = false
  for (const { bare } of commandLines(command)) {
    const text = bare.trim()
    const closers = /^[)};\s]+$/.test(text)
    if (!runsOn && text !== '' && !closers) count++
    runsOn = RUNS_ON.test(bare)
  }
  return count
}

export function needsErrexit(command: string): boolean {
  return GIT_WRITE.test(commandText(command)) && topLevelLines(command) > 1
}

// A watch built on `tail -f` never ends by itself: after the log stops growing,
// tail keeps waiting, so a Monitor or background Bash job outlives the work it
// watched (on Windows its tail can outlive the job's shell too, which keeps a
// chat from archiving). `--pid` or `timeout` gives it an end.
const FOLLOW = /\btail\b[^|;&\n]*\s(?:-[A-Za-z0-9]*[fF][A-Za-z0-9]*|--follow(?:=\w+)?)(?=\s|$)/
const HAS_END = /--pid\b|\btimeout\s+-?\w/

export function endlessFollow(command: string): string | undefined {
  const text = commandText(command)
  if (!FOLLOW.test(text) || HAS_END.test(text)) return undefined
  return (
    '`tail -f` never exits, so this watch would keep running after the job ends. Wait with a loop that ' +
    "stops when the job is done, for example `until grep -q 'EXIT=' log; do sleep 5; done; grep -E " +
    "'error|EXIT=' log`, or bound the tail with `timeout 600 tail -f ...` or `tail --pid=<pid> -f ...`."
  )
}

// Claude Code refuses a foreground command that starts with `sleep N` for N of
// at least 25 s (its validateInput, CLI 2.1.334: `var i2s=25`), so a wait polls
// with Monitor or ends with a background job's notice instead. It checks the
// first segment of the command it runs, and on Windows that is guards.sh's
// `source` prefix, so its check never fired here: chats chained `sleep 30; tail
// log` 38 times on 2026-12-01. The same check, on the command as written.
export const SLEEP_LIMIT_S = 25

export function longSleepReason(command: string): string | undefined {
  const first = commandLines(command)[0]
  const head = first && commandSegments(first)[0]?.bare.trim()
  const sleep = head === undefined ? null : /^sleep\s+(\d+(?:\.\d*)?)\s*$/.exec(head)
  const seconds = sleep?.[1]
  if (seconds === undefined || parseFloat(seconds) < SLEEP_LIMIT_S) return undefined
  return (
    `Blocked: sleep ${seconds}. To wait for a condition, use Monitor with an until-loop ` +
    '(e.g. `until <check>; do sleep 2; done`). To wait for a command you started, use ' +
    'run_in_background: true. Do not chain shorter sleeps to work around this block.'
  )
}

// Long foreground calls delay delivery of new user messages.
// working-rules.md: such commands go in run_in_background). Only clear signs
// count, so a quick command is never refused: a Bash `timeout` over the limit,
// a `timeout N` cap over it, or a runner that always takes minutes, unless the
// segment ends in `&`. Test-suite discovery isn't one: most suites here finish
// in seconds, and a slow one shows itself with a `timeout` cap.
export const FOREGROUND_LIMIT_S = 120

const DURATION_S: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }
// coreutils timeout: options (-k 5, -s KILL, --signal=KILL, --foreground), then DURATION.
const TIMEOUT_CAP = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*timeout\s+(?:(?:-[ks]\s+\S+|-\S+)\s+)*(\d+(?:\.\d*)?)([smhd]?)\s/
const LONG_RUNNERS: [RegExp, string][] = [
  [new RegExp(startsCommand(String.raw`(?:gradlew(?:\.bat)?|gradle)`) + String.raw`.*\b(?:assemble|build|bundle|install|connected)\w*`), 'a Gradle build'],
  [new RegExp(startsCommand('cargo') + String.raw`\s+(?:build|install)\b.*(?:--release|\s-r\b)`), 'a release Cargo build'],
]

export function longForegroundReason(command: string, timeoutMs?: number): string | undefined {
  let why: string | undefined
  if (timeoutMs !== undefined && timeoutMs > FOREGROUND_LIMIT_S * 1000) why = `its timeout is ${timeoutMs} ms`
  for (const line of why === undefined ? commandLines(command) : []) {
    for (const { bare, end } of commandSegments(line)) {
      if (why !== undefined || end === '&') continue
      const cap = TIMEOUT_CAP.exec(bare)
      // A cap decides alone: one within the limit vouches for a runner too.
      if (cap) {
        if (parseFloat(cap[1]!) * DURATION_S[cap[2]!]! > FOREGROUND_LIMIT_S) why = `\`timeout ${cap[1]}${cap[2]}\` lets it run that long`
      } else why = LONG_RUNNERS.find(([pattern]) => pattern.test(bare))?.[1]
    }
  }
  if (why === undefined) return undefined
  return (
    `Blocked: this foreground call can run past ${FOREGROUND_LIMIT_S / 60} minutes (${why}), and new user messages ` +
    'wait until it returns. Rerun it with run_in_background: true, then keep working or end the turn; ' +
    `the exit notice wakes you. If it really finishes quickly, cap it at ${FOREGROUND_LIMIT_S} s or less.`
  )
}

// A job left running with a trailing & or nohup outlives the Bash call, and
// with it the hidden console that call ran in, so every console program it
// starts later (gradlew, adb, git, claude -p) opens a visible terminal window
// on the user's desktop (seen 2026-11-05). A `wait` later in the command ends the
// job inside the call, which is fine. Any lone & counts, mid-line too
// (`server & sleep 2; curl x`, `sleep 10&`); &&, |&, >&, <& and &> don't.
const DETACH_AMP = /(?<![&|><])&(?![&>])/

const NOHUP = new RegExp(startsCommand('nohup'), 'm')

export function detachedJobReason(command: string): string | undefined {
  const text = commandText(command)
  if (/(?:^|[;&|\n])\s*wait\b/m.test(text)) return undefined
  if (!DETACH_AMP.test(text) && !NOHUP.test(text)) return undefined
  return (
    'A job detached with `&` or `nohup` outlives this call and its hidden console, so every console ' +
    'program it starts (gradlew, adb, git, claude -p) opens a terminal window on the user\'s desktop. Run it ' +
    'with run_in_background instead (one Bash call per job; wait for its own completion notice), or end ' +
    'the command with `wait` if the parallel jobs should finish inside this call.'
  )
}

// `find /` in Git Bash walks every drive, Google Drive's virtual folders included,
// and one left a core busy for hours after its chat ended (seen 2026-11-10).
const ROOT_FIND = new RegExp(startsCommand('find') + String.raw`\s+`, 'm')

export function rootFindReason(command: string): string | undefined {
  const root = commandLines(command, true).flatMap(commandSegments).some(segment => {
    const find = ROOT_FIND.exec(segment.bare)
    if (!find) return false
    const args = commandWords(segment.raw.slice(find.index + find[0].length))
    while (/^-[HLP]$/.test(args[0] ?? '')) args.shift()
    return /^\/(?:[A-Za-z]\/?)?$/.test(args[0] ?? '')
  })
  if (!root) return undefined
  return (
    '`find` from the root or a whole drive here walks every drive, Google Drive included, and can run for ' +
    'hours. Use `ff -m NAME` to find a named file anywhere on this machine instantly, or start `find` in ' +
    'the folder that should hold the file.'
  )
}

// Git for Windows puts an extensionless `notepad` shell script (usr/bin/notepad) ahead of
// System32 on the PATH this shell hands to pwsh, so `Start-Process notepad` resolves to that
// script and Windows, with no app for an extensionless file, puts a "Select an app to open
// 'notepad'" picker on the user's desktop (seen in several chats, last 2026-11-14). `notepad.exe`
// resolves to the real one. Executable heredocs count too; a .ps1 file being
// written by cat is data until a later command runs it.
const BARE_NOTEPAD = /\b(?:Start-Process|saps)\s+(?:-FilePath\s+)?(['"]?)notepad\1(?=[\s;)|&"']|$)/im

export function bareNotepadReason(command: string): string | undefined {
  if (!BARE_NOTEPAD.test(commandText(command, 'executable'))) return undefined
  return (
    "`Start-Process notepad` from this shell finds Git's extensionless notepad script first, and Windows " +
    "opens an app picker on the user's desktop instead of Notepad. Write `notepad.exe` (or the full System32 " +
    "path)."
  )
}

// HKCU writes from the Claude desktop app's processes, elevated ones too, land
// in its MSIX package's private registry: they read back fine from here, but
// Windows, Explorer-launched apps, and services never see them (seen
// 2026-11-02: a Run value, a tray-icon pin, and a Lenovo hotkey setting had no
// effect). HKCU\Environment and HKLM writes were real. The note warns without
// blocking, since a command can mention HKCU for other reasons. Heredoc bodies
// are data (a .cmd or .ps1 being written), and a command that hands work to
// explorer.exe or `outside` is already taking the way out, so neither counts.
const HKCU_REF = /\bHKCU:?[\\/]+(?!Environment\b)|\bHKEY_CURRENT_USER\b(?![\\/]+Environment\b)|\b(?:Registry|RegistryHive)\]::CurrentUser\b(?!\.(?:Open|Create)SubKey\(\s*['"]Environment['"])|\bwinreg\.HKEY_CURRENT_USER\b/i
const REGISTRY_WRITE =
  /\breg(?:\.exe)?\s+(?:add|delete|copy|restore|load)\b|\b(?:Set|New|Remove|Rename|Clear|Copy|Move)-ItemProperty\b|\b(?:New|Remove|Set|Copy|Move|Rename)-Item\b|\.(?:SetValue|CreateSubKey|DeleteValue|DeleteSubKey(?:Tree)?)\s*\(|\b(?:winreg\.)?(?:SetValueEx|CreateKey(?:Ex)?|DeleteValue|DeleteKey(?:Ex)?)\s*\(/i
const EXPLORER = /(?:^|[\s;&|(])(?:explorer(?:\.exe)?|outside)\s/i

// .ps1 files the command runs with pwsh or powershell (-File, &, or a bare path), so the
// caller can read them: an installer script hides its HKCU writes from the command text
// (seen 2026-11-10: a cursor installer's scheme never reached Windows).
const PS_HOST = /(?:^|[\s;&|(])(?:pwsh|powershell)(?:\.exe)?\s/i
const PS1_PATH = /(?<!>\s*)(?<![\w.-])(?:"([^"\n]+?\.ps1)"|'([^'\n]+?\.ps1)'|([^\s"'<>|;&()]+?\.ps1))(?=[\s"';&|)]|$)/gi
export function ps1Paths(command: string): string[] {
  const text = withoutHeredocBodies(command)
  if (!PS_HOST.test(text) || EXPLORER.test(text)) return []
  return [...new Set([...text.matchAll(PS1_PATH)].map(m => m[1] ?? m[2] ?? m[3]).filter((p): p is string => p !== undefined))]
}

// HKCU reads from here can be stale too: a value an agent once wrote from inside the
// package reads back from the package's copy even after the real one changed or never
// existed (seen 2026-11-14: a Run value `reg query` showed was absent from the real
// hive, so an agent reported a stale startup entry that wasn't there).
const REGISTRY_READ =
  /\breg(?:\.exe)?\s+(?:query|export|compare)\b|\bGet-(?:ItemProperty(?:Value)?|Item|ChildItem)\b|\bTest-Path\b|\.(?:GetValue(?:Names)?|OpenSubKey|GetSubKeyNames)\s*\(|\b(?:winreg\.)?(?:QueryValue(?:Ex)?|OpenKey(?:Ex)?|EnumValue|EnumKey)\s*\(/i

// scripts: the text of the .ps1 files from ps1Paths that the caller could read.
export function hkcuNote(command: string, kind: 'read' | 'write', scripts: string[] = []): string | undefined {
  const text = withoutHeredocBodies(command)
  if (EXPLORER.test(text)) return undefined
  const operation = kind === 'read' ? REGISTRY_READ : REGISTRY_WRITE
  const matches = (t: string) => HKCU_REF.test(t) && operation.test(t)
  if (!matches(text) && !scripts.some(matches)) return undefined
  if (kind === 'read') {
    return (
      'bash-fixes: this command reads HKCU. From the Claude desktop app (an MSIX package), HKCU reads can return ' +
      "the package's private copy: a value once written from inside the package shows here even if the real " +
      "registry has a different value or none. Before you report or act on what it shows, read it with `outside` " +
      "(outside <<'PS' ... PS), which sees the real HKCU."
    )
  }
  return (
    'bash-fixes: this command writes to HKCU. From the Claude desktop app (an MSIX package), HKCU writes, ' +
    "elevated ones too, land in the package's private registry: they read back fine from this shell, but " +
    'Windows, Explorer-launched apps, and services never see them (HKLM and HKCU\\Environment writes are real). ' +
    'To write HKCU for real, run the PowerShell with `outside` (outside <<\'PS\' ... PS, or outside script.ps1): ' +
    'it runs unelevated, outside the package, with no window, and returns the output and exit code. Check the ' +
    'result with `outside` too.'
  )
}
