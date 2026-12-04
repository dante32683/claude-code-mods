// Git commands that can throw away other chats' uncommitted work in a shared
// checkout: git stash (but list and show), --autostash, reset --hard / --merge
// / --keep, checkout or restore of paths this chat didn't write, and a merge
// or pull that isn't a fast-forward. On 2026-10-28 an autostash pull and a
// failed merge can reset every chat's uncommitted work in a shared checkout.
//
// The command checks are pure (tests reach them); register.ts reads repo-peers'
// heartbeat files (peersDir: %TEMP%/claude-peers on Windows,
// ~/.cache/claude-peers elsewhere, one <session>.json per chat) to tell
// whether another chat is working in the same checkout or has edited files
// there in the last 30 minutes. `[git-solo]` in the Bash description skips
// the check, for when the user asks for one of these. Missing heartbeat files fail
// open: removing repo-peers silently disables this protection.
//
// It runs on POSIX hosts too, where
// bash-fixes keeps only this guard (register.ts, POSIX_PLATFORMS).

import { commandLines, commandSegments, commandWords } from './command-text'

export const SOLO_MARK = '[git-solo]'
const ACTIVE_MS = 30 * 60_000 // repo-peers' window for a live peer

// Where repo-peers writes heartbeats, which every chat on the machine must agree
// on. Windows keeps %TEMP% (as C:/..., from `cmd /c echo %TEMP%`). Elsewhere a
// fixed folder under home, not $TMPDIR, which can differ between sessions.
// repo-peers/hooks/register.ts has the same rule; change both together.
export function peersDir(posix: boolean, temp: string | undefined, home: string | undefined): string | undefined {
  if (!posix) return temp ? `${temp}/claude-peers` : undefined
  return home?.startsWith('/') ? `${home.replace(/\/+$/, '')}/.cache/claude-peers` : undefined
}

// The folder a git command runs in, as a path git -C takes: relative to cwd,
// ~ to home, and on Windows Git Bash's /c/... to C:/....
export function resolveDir(dir: string | undefined, cwd: string, home: string, posix: boolean): string {
  if (!dir) return cwd
  const p = posix ? dir : dir.replaceAll('\\', '/')
  if (p === '~' || p.startsWith('~/')) return home + p.slice(1)
  if (posix) return p.startsWith('/') ? p : `${cwd}/${p}`
  const drive = /^\/([A-Za-z])(\/.*)?$/.exec(p)
  if (drive) return `${drive[1]!.toUpperCase()}:${drive[2] ?? '/'}`
  return /^[A-Za-z]:\//.test(p) ? p : `${cwd}/${p}`
}

export type GitHazard = { what: string; dir?: string }

const unquote = (s: string) => s.replace(/^(["'])(.*)\1$/, '$2')

// The paths a checkout or restore names, or undefined when it names none (a
// branch switch). `--` starts the paths. Without it, `git checkout x` may be
// either; a branch switch is safe (git refuses one that would overwrite local
// edits), but a path discards its edits (Codex review 11-30: `git checkout
// docs/note.md` slipped through). So `.`, and any argument that looks like a
// file (a dot in its last segment, a glob, or a trailing slash), counts.
function namedPaths(sub: string, args: string[]): string[] | undefined {
  const dash = args.indexOf('--')
  if (sub === 'checkout') {
    if (dash >= 0) return args.slice(dash + 1)
    const fileLike = (a: string) => a === '.' || /[*?[]/.test(a) || /\/$/.test(a) || /\.[^./]+$/.test(a.split('/').pop() ?? '')
    const named = args.filter(a => !a.startsWith('-') && fileLike(unquote(a)))
    return named.length ? named : undefined
  }
  // restore: --staged alone only unstages; anything else writes the work tree.
  const staged = args.some(a => a === '--staged' || a === '-S')
  const worktree = args.some(a => a === '--worktree' || a === '-W')
  if (staged && !worktree) return undefined
  const paths: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--source' || a === '-s') i++
    else if (dash >= 0 ? i > dash : !a.startsWith('-')) paths.push(a)
  }
  return paths
}

const normPath = (p: string) => unquote(p).replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()

// Whether every path is one this chat wrote (repo-peers' list, relative to the
// checkout). `.`, a folder or a glob matches nothing.
function allOwn(paths: string[], own: string[]): boolean {
  const mine = own.map(normPath)
  return paths.length > 0 && paths.every(p => {
    const n = normPath(p)
    return n !== '' && n !== '.' && !/[*?[]/.test(n) && mine.some(f => f === n || f.endsWith('/' + n))
  })
}

// The risky git commands in `command`, each with the folder it runs in when
// the command names one (`git -C dir`, or a `cd dir` before it on the line).
export function gitHazards(command: string, ownFiles: string[] = []): GitHazard[] {
  const found: GitHazard[] = []
  let carried: string | undefined // a top-level cd carries to later lines
  for (const { bare, raw } of commandLines(command, true)) {
    let dir = carried
    const subshell = /^\s*\(/.test(bare)
    commandSegments({ bare, raw }).forEach(({ bare: seg, raw: rawSegment }) => {
      // Subshell and group brackets aren't part of the command: `(cd x && git stash)`.
      const strip = (s: string) => s.replace(/^\s*[({]\s*/, '').replace(/\s*[)}]\s*$/, '')
      const rawSeg = strip(rawSegment)
      seg = strip(seg)
      const cd = /^\s*cd\s+(\S+)/.exec(seg)
      if (cd) {
        dir = commandWords(rawSeg)[1] ?? cd[1]!
        return
      }
      const git = /^\s*(?:\w+=\S*\s+)*git\s+(.*)$/.exec(seg)
      if (!git) return
      const words = commandWords(rawSeg)
      const gitWord = words.findIndex(word => /(?:^|[\\/])git(?:\.exe)?$/.test(word))
      const tokens = words.slice(gitWord + 1)
      let at = dir
      let k = 0
      // Global options before the subcommand.
      while (k < tokens.length && tokens[k]!.startsWith('-')) {
        if (tokens[k] === '-C') {
          at = tokens[k + 1]
          k += 2
        } else if (tokens[k] === '-c') k += 2
        else k++
      }
      const sub = tokens[k]
      const args = tokens.slice(k + 1)
      const add = (what: string) => found.push({ what, dir: at })
      if (sub === undefined) return
      // Only merge/rebase (and pull, which delegates to them) take this option.
      // Other subcommands can carry the same word as a message or path.
      if (['pull', 'merge', 'rebase'].includes(sub) && args.includes('--autostash')) return add(`git ${sub} --autostash`)
      if (sub === 'stash') {
        if (args[0] !== 'list' && args[0] !== 'show') add('git stash' + (args[0] ? ' ' + args[0] : ''))
      } else if (sub === 'reset') {
        const mode = args.find(a => a === '--hard' || a === '--merge' || a === '--keep')
        if (mode) add(`git reset ${mode}`)
      } else if (sub === 'clean') {
        const dry = args.some(a => a === '-n' || a === '--dry-run' || (/^-[a-z]+$/.test(a) && a.includes('n')))
        const force = args.some(a => a === '--force' || (/^-[a-z]+$/.test(a) && a.includes('f')))
        if (force && !dry) add('git clean -f')
      } else if ((sub === 'checkout' || sub === 'switch') && args.some(a => a === '-f' || a === '--force' || a === '--discard-changes')) {
        add(`git ${sub} ${args.find(a => a === '-f' || a === '--force' || a === '--discard-changes')}`)
      } else if (sub === 'checkout' || sub === 'restore') {
        const paths = namedPaths(sub, args)
        if (paths !== undefined && !allOwn(paths, ownFiles)) add(`git ${sub} of ${paths.length ? paths.join(' ') : 'the work tree'}`)
      } else if (sub === 'merge') {
        if (args.includes('--abort')) add('git merge --abort')
        else if (!args.includes('--ff-only') && !args.includes('--continue') && !args.includes('--quit')) add('git merge without --ff-only')
      } else if (sub === 'pull') {
        const rebase = args.some(a => a === '--rebase' || a === '-r' || (a.startsWith('--rebase=') && a !== '--rebase=false'))
        if (!args.includes('--ff-only') && !rebase) add('git pull without --ff-only')
      }
    })
    if (!subshell) carried = dir
  }
  return found
}

export type PeerBeat = { id: string; checkout: string; title?: string; firstPrompt?: string; files?: string[]; working?: boolean; updated: number; ended?: boolean }

// Other chats in `checkout` (normalized as repo-peers writes it) that are
// working now or edited files there within the last 30 minutes.
export function livePeers(beats: PeerBeat[], selfId: string, checkout: string, now: number): PeerBeat[] {
  return beats.filter(
    b => b.id !== selfId && !b.ended && b.checkout === checkout && now - b.updated <= ACTIVE_MS && (b.working || (b.files?.length ?? 0) > 0),
  )
}

export function gitGuardReason(hazard: GitHazard, checkout: string, peers: PeerBeat[]): string {
  const names = peers
    .slice(0, 3)
    .map(p => (p.title ? `"${p.title}"` : `a chat starting "${(p.firstPrompt ?? '').slice(0, 40)}"`))
    .join(', ')
  return (
    `${hazard.what} in ${checkout} while other Claude chats work there (${names}${peers.length > 3 ? ', and more' : ''}) ` +
    'can throw away their uncommitted work. Instead: commit only your own paths (git commit -- <paths>) and run ' +
    'publish to push them, which leaves other chats\' edits alone. Do any other merge in a separate worktree (git worktree add), then bring it here with git merge --ff-only or git pull ' +
    `--ff-only. ${SOLO_MARK} in the Bash description skips this check; use it only when the user asked for ` +
    'this git operation in this chat knowing other chats share the checkout, not for a task step, a plan, or another ' +
    "chat's request. Otherwise tell him what you meant to run and why."
  )
}
