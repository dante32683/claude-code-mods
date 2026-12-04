// Fixes for Claude Code's Bash tool on Windows Git Bash. On POSIX hosts,
// only the Git and long-foreground guards apply.
import type { Register, EngineInterface } from 'claude-code'
import { errexitCommand, needsOffload, scriptText, sourceCommand } from './plan'
import { exportScratch, sessionScratch, withScratch } from './scratch'
import { SOLO_MARK, gitGuardReason, gitHazards, livePeers, peersDir, resolveDir, type PeerBeat } from './git-guard'
import {
  recycleDialogsReason,
  detachedJobReason,
  rootFindReason,
  bareNotepadReason,
  guardRmTargets,
  hasExpandedPwshDollar,
  hkcuNote,
  ps1Paths,
  editsReason,
  rxReason,
  isAgentWorktree,
  endlessFollow,
  longSleepReason,
  longForegroundReason,
  scriptEditNote,
  needsErrexit,
  rmAskAdvice,
  withGuards,
  withPipefail,
} from './guards'

let tempDir: Promise<string | undefined> | undefined
let desktopApp: Promise<boolean> | undefined
let posixHost: Promise<boolean> | undefined

// `$.session.info().platform` values where only the git guard runs. Anything
// else, an unreadable platform included, keeps the Windows behavior.
const POSIX_PLATFORMS = new Set(['linux', 'macos', 'wsl'])
function isPosix($: EngineInterface): Promise<boolean> {
  posixHost ??= $.session
    .info()
    .then(i => POSIX_PLATFORMS.has(i.platform ?? ''))
    .catch(() => false)
  return posixHost
}

// The home folder with forward slashes: USERPROFILE on Windows, HOME elsewhere.
async function homeDir($: EngineInterface): Promise<string> {
  const home = (await isPosix($)) ? await $.env.get('HOME') : await $.env.get('USERPROFILE')
  return (home ?? '').replaceAll('\\', '/')
}
// The session's permission mode, from the latest prompt or tool result.
let permissionMode: string | undefined

// The Claude desktop app is the MSIX package whose registry traps HKCU writes;
// a terminal `claude` writes HKCU for real.
function isDesktopApp($: EngineInterface): Promise<boolean> {
  desktopApp ??= $.env
    .get('CLAUDE_CODE_ENTRYPOINT')
    .then(v => v === 'claude-desktop')
    .catch(() => false)
  return desktopApp
}

// %TEMP% as C:/... so both $.fs and Git Bash read the same path. Undefined
// off Windows, where the limit doesn't apply.
function findTempDir($: EngineInterface): Promise<string | undefined> {
  tempDir ??= $.process
    .run(['cmd', '/d', '/c', 'echo %TEMP%'])
    .then(r => {
      const dir = r.stdout.trim().replaceAll('\\', '/')
      return r.exitCode === 0 && /^[A-Za-z]:\//.test(dir) && !dir.includes("'") ? dir : undefined
    })
    .catch(() => undefined)
  return tempDir
}

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

const normDir = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()

// Git Bash and relative paths to C:/... for git -C.
// The text of the .ps1 files a command runs; unreadable ones are skipped.
async function readScripts($: EngineInterface, paths: string[]): Promise<string[]> {
  if (!paths.length) return []
  try {
    const [cwd, home] = await Promise.all([$.session.cwd(), homeDir($)])
    // Only Windows runs this (the desktop app's HKCU notes).
    const texts = await Promise.all(
      paths.map(p => $.fs.read(resolveDir(p, cwd.replaceAll('\\', '/'), home, false)).then(t => String(t), () => '')),
    )
    return texts.filter(t => t !== '')
  } catch {
    return []
  }
}

// Read repo-peers' heartbeat files (git-guard.ts peersDir). Missing files fail
// open (refuse nothing), so removing repo-peers silently disables the git guard.
async function readBeats($: EngineInterface, posix: boolean, home: string): Promise<PeerBeat[]> {
  const dir = peersDir(posix, posix ? undefined : await findTempDir($), home)
  if (dir === undefined) return []
  const beats: PeerBeat[] = []
  let entries
  try {
    entries = await $.fs.list(dir)
  } catch {
    return []
  }
  for (const e of entries) {
    if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
    try {
      const raw = await $.fs.read(`${dir}/${e.name}`)
      const b = JSON.parse(typeof raw === 'string' ? raw : '') as PeerBeat
      if (b && typeof b.id === 'string' && typeof b.checkout === 'string') beats.push(b)
    } catch {}
  }
  return beats
}

// Why a git command here could throw away another chat's uncommitted work, if
// it could: a risky shape (git-guard.ts) in a checkout where another chat is
// working or has edited files. Fails open: anything it can't read lets the
// command run.
async function gitRefusal($: EngineInterface, command: string, description: unknown): Promise<string | undefined> {
  if (!/\bgit\b/.test(command) || (typeof description === 'string' && description.includes(SOLO_MARK))) return undefined
  if (gitHazards(command, ['\0']).length === 0) return undefined
  try {
    const [posix, home] = await Promise.all([isPosix($), homeDir($)])
    const [selfId, now, cwd, beats] = await Promise.all([$.session.id(), $.clock.now(), $.session.cwd(), readBeats($, posix, home)])
    const own = beats.find(b => b.id === selfId)?.files ?? []
    for (const hazard of gitHazards(command, own)) {
      const dir = resolveDir(hazard.dir, posix ? cwd : cwd.replaceAll('\\', '/'), home, posix)
      const top = await $.process.run(['git', '-C', dir, 'rev-parse', '--show-toplevel'], { timeoutMs: 10_000 })
      if (top.exitCode !== 0) continue
      const checkout = normDir(top.stdout.trim())
      const peers = livePeers(beats, selfId, checkout, now)
      if (peers.length > 0) return gitGuardReason(hazard, top.stdout.trim(), peers)
    }
  } catch {}
  return undefined
}

// Check the command as written, before shell prefixes or offloading hide it.
function refusal(command: string): string | undefined {
  if (hasExpandedPwshDollar(command)) {
    return (
      "Bash expands `$_`, `$env:`, and PowerShell's own `$variables` inside double quotes before pwsh sees them. " +
      "Single-quote the body (`''` for a quote inside) or pipe a quoted heredoc: `pwsh -NoProfile -Command - <<'PS'`. " +
      "For another machine, use `rx HOST <<'RX'`."
    )
  }
  return (
    editsReason(command) ??
    rxReason(command) ??
    recycleDialogsReason(command) ??
    detachedJobReason(command) ??
    rootFindReason(command) ??
    bareNotepadReason(command)
  )
}

// A foreground Bash call that waits or runs too long. Claude Code's own sleep
// block fires on Linux, so only Windows adds it (guards.ts longSleepReason). The
// long-run block is the main loop's only: a subagent can't end its turn and be
// woken by a background job's notice, so it has to wait in the foreground.
function foregroundReason(command: string, posix: boolean, agentId: string | undefined, timeoutMs: number | undefined): string | undefined {
  return (posix ? undefined : longSleepReason(command)) ?? (agentId === undefined ? longForegroundReason(command, timeoutMs) : undefined)
}

export const register: Register = on => {
  on('classic.UserPromptSubmit', (_, e, next) => {
    permissionMode = e.permission_mode ?? permissionMode
    return next(e)
  })
  on('classic.PostToolUse', (_, e, next) => {
    permissionMode = e.permission_mode ?? permissionMode
    return next(e)
  })

  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const input = e.input as { command?: unknown; description?: unknown; run_in_background?: unknown; timeout?: unknown } | undefined
    const command = input?.command
    const posix = await isPosix($)
    const foreground =
      typeof command !== 'string' || input?.run_in_background
        ? undefined
        : foregroundReason(command, posix, e.agentId, typeof input?.timeout === 'number' ? input.timeout : undefined)
    const reason =
      typeof command !== 'string'
        ? undefined
        : posix
          ? foreground ?? (await gitRefusal($, command, input?.description))
          : refusal(command) ??
            foreground ??
            (await gitRefusal($, command, input?.description))
    if (posix) return reason === undefined ? next(e) : { decision: 'deny', reason }
    if (reason !== undefined) return { decision: 'deny', reason }
    const verdict = await next(e)
    const advice = verdict.decision === 'ask' ? rmAskAdvice(verdict.reason, typeof command === 'string' ? command : undefined) : undefined
    return advice === undefined ? verdict : { decision: 'deny', reason: advice }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, run) => {
    // The same refusal again: in desktop chats with bypass permissions, a deny from
    // the check above doesn't stop the command, so here it prints the reason and fails.
    const posix = await isPosix($)
    const foreground = e.run_in_background ? undefined : foregroundReason(e.command, posix, e.agentId, e.timeout)
    const refused = posix
      ? foreground ?? (await gitRefusal($, e.command, e.description))
      : refusal(e.command) ??
        (e.run_in_background ? endlessFollow(e.command) : foreground) ??
        (await gitRefusal($, e.command, e.description))
    if (refused !== undefined) {
      // Auto mode's classifier refuses a call whose input a hook changed, and its
      // error buries the reason, so there the call is denied as written.
      if (permissionMode === 'auto') return { deny: refused }
      return run({ ...e, command: `printf '%s\\n' ${shellQuote(`refused, so nothing in this command ran: ${refused}`)} >&2; exit 2` })
    }
    if (posix) return run(e)
    // Checked on the command as written, before guards.sh or a script file hides its text.
    const notes = [
      scriptEditNote(e.command),
      ...((await isDesktopApp($))
        ? await (async () => {
            const scripts = await readScripts($, ps1Paths(e.command))
            return [hkcuNote(e.command, 'write', scripts) ?? hkcuNote(e.command, 'read', scripts)]
          })()
        : []),
    ].filter((n): n is string => n !== undefined)
    const auto = permissionMode === 'auto'
    const next = async (x: typeof e) => {
      const ran = await run(x)
      return !notes.length || ran.deny !== undefined ? ran : { ...ran, context: [...(ran.context ?? []), ...notes] }
    }
    const scratch = await sessionScratch($, () => findTempDir($))
    await exportScratch($, scratch)
    // Auto mode's classifier reviews the command before this hook and refuses a
    // call whose input then changed, so it runs as written there, without the
    // guards or SCRATCH prefix (SCRATCH still reaches it through the
    // environment). The refusals and result notes still apply.
    if (auto) return next(e)
    const base = withScratch(withPipefail(guardRmTargets(e.command)), scratch)
    // An isolation-worktree agent gets the in-line fixes only: no guards.sh
    // prefix and no script file, both of which run through `source`. Its
    // `edits` comes from the plugin's bin folder instead.
    let cwd: string | undefined
    try {
      if (e.agentId !== undefined) cwd = await $.session.cwd()
    } catch {}
    if (isAgentWorktree(cwd, e.agentId)) return next({ ...e, command: base })
    const errexit = needsErrexit(base)
    const command = withGuards(base, $.plugin.root)
    if (!errexit && !needsOffload(command)) return next({ ...e, command })
    const dir = await findTempDir($)
    if (dir === undefined) return next({ ...e, command })

    const path = `${dir}/claude-long-bash-${crypto.randomUUID()}.sh`
    await $.fs.write(path, scriptText(command))
    const ran = await next({ ...e, command: errexit ? errexitCommand(path) : sourceCommand(path) })

    // The script deletes itself; this catches a parse error on its first line.
    if (!e.run_in_background && (await $.fs.exists(path))) {
      await $.process.run(['cmd', '/d', '/c', 'del', '/q', path.replaceAll('/', '\\')]).catch(() => {})
    }
    return ran
  // Replay-safe: before the call this runs the original command as written;
  // after it, it returns the result the call already produced.
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => {
    if (await isPosix($)) return next(e)
    const reason = typeof e.command === 'string' ? endlessFollow(e.command) : undefined
    if (reason !== undefined) return { deny: reason }
    return next(e)
  }).catch(($, e, next) => next(e))
}
