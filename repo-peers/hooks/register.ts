// repo-peers: a heartbeat file per chat, for bash-fixes' git guard.
//
// Each session keeps a small heartbeat file of its own (one writer per file, so
// no races) in %TEMP%/claude-peers on Windows and ~/.cache/claude-peers on Linux
// and macOS (peersDir; bash-fixes/hooks/git-guard.ts has the same rule, so change
// both together): its repo, checkout, branch, title, first
// prompt, files it edited, and whether a turn is running. bash-fixes' git-guard
// (bash-fixes/hooks/register.ts: readBeats and livePeers) reads them to refuse
// git commands that could discard a working peer's uncommitted edits, and fails
// open when the files are missing, so the file format and refresh stay as they
// are.
//
// The mod used to add notes to Claude's context naming peers and overlapping
// files.
import type { Register, EngineInterface } from 'claude-code'

export const ACTIVE_MS = 30 * 60_000 // a peer idle longer than this is left out
const MAX_FILES = 15
const BEAT_MS = 2 * 60_000

export type Beat = {
  id: string
  repo: string // git common dir: the same for every worktree of one repo
  checkout: string
  branch: string
  title: string
  firstPrompt: string
  files: string[]
  working: boolean
  updated: number
  ended: boolean
  started?: number // when this chat's first prompt ran (older beats lack it)
}

type Me = { beat: Beat }
let me: Me | null = null
let host: Promise<Host> | undefined

// The machine's shape, read once: POSIX or Windows, the home folder (forward
// slashes), and the heartbeat folder. `$.session.info().platform` values in
// POSIX_PLATFORMS are POSIX; anything else, unreadable included, is Windows.
type Host = { posix: boolean; home: string; dir: string | undefined }
const POSIX_PLATFORMS = new Set(['linux', 'macos', 'wsl'])

// Windows keeps %TEMP% (as C:/..., from cmd, which the hooks module reads the
// same way as Git Bash). Elsewhere a fixed folder under home, not $TMPDIR, which
// can differ between sessions.
export function peersDir(posix: boolean, temp: string | undefined, home: string | undefined): string | undefined {
  if (!posix) return temp ? `${temp}/claude-peers` : undefined
  return home?.startsWith('/') ? `${home.replace(/\/+$/, '')}/.cache/claude-peers` : undefined
}

async function windowsTemp($: EngineInterface): Promise<string | undefined> {
  try {
    const r = await $.process.run(['cmd', '/d', '/c', 'echo %TEMP%'])
    const d = r.stdout.trim().replaceAll('\\', '/')
    return r.exitCode === 0 && /^[A-Za-z]:\//.test(d) ? d : undefined
  } catch {
    return undefined
  }
}

function hostInfo($: EngineInterface): Promise<Host> {
  host ??= (async () => {
    const posix = await $.session.info().then(i => POSIX_PLATFORMS.has(i.platform ?? ''), () => false)
    let home = ''
    try {
      home = ((posix ? await $.env.get('HOME') : await $.env.get('USERPROFILE')) ?? '').replaceAll('\\', '/')
    } catch {}
    return { posix, home, dir: peersDir(posix, posix ? undefined : await windowsTemp($), home) }
  })()
  return host
}

const norm = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()

async function gitInfo($: EngineInterface, cwd: string) {
  const r = await $.process.run(['git', '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--abbrev-ref', 'HEAD'], { timeoutMs: 10_000 })
  if (r.exitCode !== 0) return null
  const [repo, checkout, branch] = r.stdout.trim().split(/\r?\n/)
  return repo && checkout ? { repo: norm(repo), checkout: norm(checkout), branch: branch ?? '' } : null
}

async function save($: EngineInterface): Promise<void> {
  const d = (await hostInfo($)).dir
  if (d && me) await $.fs.write(`${d}/${me.beat.id}.json`, JSON.stringify(me.beat))
}

const rel = (path: string) => (me ? norm(path).replace(me.beat.checkout + '/', '') : norm(path))

// Git Bash and Windows absolute paths: /c/x, C:/x, C:\x, ~/x. On POSIX, /x and ~/x.
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~\/)/

function absolute(path: string, base: string, home: string, posix: boolean): string {
  const p = path.trim().replace(/^(["'])(.*)\1$/, '$2')
  if (p.startsWith('~/')) return `${home}/${p.slice(2)}`
  if (posix) return p.startsWith('/') ? p : `${base}/${p}`
  const drive = /^\/([A-Za-z])\/(.*)$/.exec(p)
  if (drive) return `${drive[1]!.toUpperCase()}:/${drive[2]}`
  return ABSOLUTE.test(p) ? p : `${base}/${p}`
}

// Files a Bash command writes, for the edit add-on: the `=== path` lines of an
// `edits` heredoc and the target of `cat > file <<`. A leading `cd dir &&`
// sets the folder relative paths start from. Other writes (sed -i, scripts)
// are left out; this is a hint for overlap, not a full record. The command
// may arrive with bash-fixes' prefixes (its guards `source` and pipefail)
// ahead of the cd, so those are skipped first.
export function bashEdits(command: string, cwd: string, home: string, posix = false): string[] {
  const body = command.replace(/^source '[^']*' 2>\/dev\/null; /, '').replace(/^set -o pipefail; /, '')
  const cd = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*&&/.exec(body)
  const base = cd ? absolute(cd[1]!, cwd, home, posix) : cwd
  const out: string[] = []
  if (/\bedits\s+<</.test(command)) for (const m of command.matchAll(/^=== (.+)$/gm)) out.push(absolute(m[1]!, base, home, posix))
  for (const m of command.matchAll(/\bcat\s+>>?\s*("[^"]+"|'[^']+'|[^\s<;&|]+)\s*<</g)) out.push(absolute(m[1]!, base, home, posix))
  return out
}

function editedPaths(tool: string, input: unknown, cwd: string, home: string, posix: boolean): string[] {
  if (!input || typeof input !== 'object') return []
  const i = input as Record<string, unknown>
  if (tool === 'Bash') return typeof i.command === 'string' ? bashEdits(i.command, cwd, home, posix) : []
  if (!/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return []
  const p = i.file_path ?? i.notebook_path
  return typeof p === 'string' ? [p] : []
}

export const register: Register = on => {
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const r = await next(e)
    if (e.agent_id) return r
    const now = await $.clock.now()
    if (!me || me.beat.id !== e.session_id) {
      const g = await gitInfo($, e.cwd)
      if (!g) return r
      const beat: Beat = { id: e.session_id, ...g, title: '', firstPrompt: e.prompt.replace(/\s+/g, ' ').slice(0, 80), files: [], working: true, updated: now, ended: false, started: now }
      me = { beat }
    }
    me.beat = { ...me.beat, title: e.session_title ?? me.beat.title, working: true, updated: now }
    await save($)
    return r
  }).catch(($, e, next) => next(e))

  // Every tool call keeps the heartbeat fresh (at most every 2 minutes), so a
  // long turn of Bash work doesn't read as idle; an edit is saved at once.
  on('classic.PostToolUse', async ($, e, next) => {
    const r = await next(e)
    if (!me) return r
    const now = await $.clock.now()
    const { posix, home } = await hostInfo($)
    const paths = editedPaths(e.tool_name, e.tool_input, (e.cwd ?? '').replaceAll('\\', '/'), home, posix).map(rel)
    if (paths.length || now - me.beat.updated >= BEAT_MS) {
      const files = [...me.beat.files.filter(f => !paths.includes(f)), ...paths].slice(-MAX_FILES)
      me.beat = { ...me.beat, files, updated: now }
      await save($)
    }
    return r
  }).catch(($, e, next) => next(e))

  on('classic.Stop', async ($, e, next) => {
    const r = await next(e)
    if (me) {
      me.beat = { ...me.beat, working: false, updated: await $.clock.now() }
      await save($)
    }
    return r
  }).catch(($, e, next) => next(e))

  on('classic.SessionEnd', async ($, e, next) => {
    const r = await next(e)
    if (me) {
      me.beat = { ...me.beat, working: false, ended: true }
      await save($)
    }
    return r
  }).catch(($, e, next) => next(e))
}
