import { test, expect } from 'claude-code/testing'
import { gitHazards, livePeers, gitGuardReason, peersDir, resolveDir } from '../hooks/git-guard'

const what = (command: string, own: string[] = []) => gitHazards(command, own).map(h => h.what)

test('autostash is an option only for merge, rebase, and pull, not message or path text', () => {
  expect(what("git commit -m '--autostash'")).toEqual([])
  expect(what("git restore -- '--autostash'", ['--autostash'])).toEqual([])
  for (const sub of ['pull', 'merge', 'rebase'])
    expect(what(`git ${sub} '--autostash'`)).toEqual([`git ${sub} --autostash`])
})

test('stash, autostash, and hard resets are caught', () => {
  expect(what('git stash')).toEqual(['git stash'])
  expect(what('git stash push -m wip')).toEqual(['git stash push'])
  expect(what('git stash pop')).toEqual(['git stash pop'])
  expect(what('git pull --rebase --autostash')).toEqual(['git pull --autostash'])
  expect(what('git rebase --autostash origin/main')).toEqual(['git rebase --autostash'])
  expect(what('git reset --hard origin/main')).toEqual(['git reset --hard'])
  expect(what('git reset --merge')).toEqual(['git reset --merge'])
  expect(what('git reset --keep HEAD~1')).toEqual(['git reset --keep'])
})

test('merges and pulls that are not fast-forwards are caught', () => {
  expect(what('git merge origin/claude/x')).toEqual(['git merge without --ff-only'])
  expect(what('git merge --no-ff topic')).toEqual(['git merge without --ff-only'])
  expect(what('git merge --abort')).toEqual(['git merge --abort'])
  expect(what('git pull')).toEqual(['git pull without --ff-only'])
  expect(what('git pull origin main')).toEqual(['git pull without --ff-only'])
})

test('checkout and restore of paths this chat did not write are caught', () => {
  expect(what('git checkout -- .')).toEqual(['git checkout of .'])
  expect(what('git checkout .')).toEqual(['git checkout of .'])
  expect(what('git checkout docs/note.md')).toEqual(['git checkout of docs/note.md']) // Codex review 11-30
  expect(what('git checkout HEAD -- TASKS.md')).toEqual(['git checkout of TASKS.md'])
  expect(what('git restore NOW.md')).toEqual(['git restore of NOW.md'])
  expect(what('git restore --worktree --staged projects/x')).toEqual(['git restore of projects/x'])
  // A path this chat wrote (repo-peers' list) may be put back.
  expect(what('git restore projects/a/context.md', ['projects/a/context.md'])).toEqual([])
  expect(what('git checkout -- ./projects/a/context.md', ['projects/a/context.md'])).toEqual([])
  expect(what('git restore projects/a', ['projects/a/context.md'])).toEqual(['git restore of projects/a'])
})

test('safe shapes pass', () => {
  for (const ok of [
    'git stash list',
    'git stash show -p stash@{0}',
    'git reset',
    'git reset HEAD TASKS.md',
    'git reset --soft HEAD~1',
    'git merge --ff-only origin/main',
    'git pull --ff-only',
    'git pull --rebase',
    'git pull -q --ff-only origin main',
    'git checkout main',
    'git checkout -b topic',
    'git checkout feature/x',
    'git restore --staged TASKS.md',
    'git merge-base HEAD origin/main',
    'git status --short && git log --oneline -3',
    'git commit -m "never git stash or git reset --hard here" -- a.md',
    "cat > notes.md <<'EOF'\ngit stash\ngit merge x\nEOF",
    'echo done # git stash later',
  ]) {
    expect(what(ok)).toEqual([])
  }
})

test('the folder comes from git -C or a cd before it', () => {
  expect(gitHazards('git -C "C:/Users/x/proj" stash')).toEqual([{ what: 'git stash', dir: 'C:/Users/x/proj' }])
  expect(gitHazards('cd /c/Users/x/dev/project && git status && git stash')).toEqual([{ what: 'git stash', dir: '/c/Users/x/dev/project' }])
  expect(gitHazards('git reset --hard')).toEqual([{ what: 'git reset --hard', dir: undefined }])
})

test('git ignores quoted prose and data heredocs, while shell heredocs execute', () => {
  for (const command of [
    "echo 'one\ngit stash\nthree'",
    'git commit -m "literal ; git stash && cd imaginary"',
    "cat <<'DATA'\ngit reset --hard\nDATA",
    'echo "cat <<FAKE"\ngit status',
  ]) expect(what(command)).toEqual([])
  expect(what("bash <<'SH'\ngit stash\nSH")).toEqual(['git stash'])
  expect(gitHazards('git -C "C:/a;b&c" stash')).toEqual([{ what: 'git stash', dir: 'C:/a;b&c' }])
  expect(gitHazards('cd "C:/a;b&c" && git stash')).toEqual([{ what: 'git stash', dir: 'C:/a;b&c' }])
})

test('only live chats in the same checkout count', () => {
  const now = 1_000_000_000
  const beats = [
    { id: 'me', checkout: 'c:/proj', working: true, updated: now },
    { id: 'busy', checkout: 'c:/proj', title: 'Busy', working: true, updated: now - 60_000 },
    { id: 'edited', checkout: 'c:/proj', working: false, files: ['a.md'], updated: now - 20 * 60_000 },
    { id: 'idle', checkout: 'c:/proj', working: false, files: [], updated: now - 60_000 },
    { id: 'old', checkout: 'c:/proj', working: true, updated: now - 40 * 60_000 },
    { id: 'ended', checkout: 'c:/proj', working: true, ended: true, updated: now },
    { id: 'tree', checkout: 'c:/proj-wt', working: true, updated: now },
  ]
  expect(livePeers(beats, 'me', 'c:/proj', now).map(b => b.id)).toEqual(['busy', 'edited'])
  const reason = gitGuardReason({ what: 'git stash' }, 'C:/proj', livePeers(beats, 'me', 'c:/proj', now))
  expect(reason).toContain('"Busy"')
  expect(reason).toContain('git worktree add')
  expect(reason).toContain('--ff-only')
  expect(reason).toContain('[git-solo]')
})

function engine(on: any, beats: object[], ran: string[]) {
  on('session.info', () => ({ value: { platform: 'windows', transcriptPath: '' } }))
  on('env.set', () => ({ value: {} }))
  on('process.run', ($: any, e: any) => {
    const argv: string[] = e.argv
    if (argv[0] === 'cmd') return { value: { exitCode: 0, stdout: 'C:\\T\r\n', stderr: '' } }
    if (argv[0] === 'git') return { value: { exitCode: 0, stdout: 'C:/Users/x/proj\n', stderr: '' } }
    return { value: { exitCode: 1, stdout: '', stderr: '' } }
  })
  on('fs.list', () => ({ value: beats.map((b: any) => ({ name: b.id + '.json', kind: 'file', size: 10, mtimeMs: 0, isLink: false })) }))
  on('fs.read', ($: any, e: any) => ({ value: JSON.stringify(beats.find((b: any) => String(e.path).replaceAll("\\", "/").endsWith(`claude-peers/${b.id}.json`))) }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.id', () => ({ value: 'me' }))
  on('session.cwd', () => ({ value: 'C:\\Users\\x\\proj' }))
  on('env.get', () => ({ value: 'C:\\Users\\x' }))
  on('clock.now', () => ({ value: 5_000_000 }))
  on('tool.call', { tool: 'Bash' }, ($: any, e: any) => (ran.push(e.command), { result: { stdout: '', stderr: '' } }))
}

test('a stash is refused while another chat works in the checkout, and runs alone or with [git-solo]', async ($, on) => {
  const beats: object[] = [{ id: 'me', checkout: 'c:/users/x/proj', working: true, files: [], updated: 5_000_000 }]
  const ran: string[] = []
  engine(on, beats, ran)
  await ($ as any).tool.call({ tool: 'Bash', command: 'git stash' })
  expect(ran.at(-1)).not.toContain('refused')

  beats.push({ id: 'peer', checkout: 'c:/users/x/proj', title: 'Docs cleanup', working: true, files: [], updated: 4_990_000 })
  await ($ as any).tool.call({ tool: 'Bash', command: 'git stash' })
  expect(ran.at(-1)).toContain('refused, so nothing in this command ran: git stash in C:/Users/x/proj')
  expect(ran.at(-1)).toContain('"Docs cleanup"')

  await ($ as any).tool.call({ tool: 'Bash', command: 'git stash', description: 'Stash as the user asked [git-solo]' })
  expect(ran.at(-1)).not.toContain('refused')
  await ($ as any).tool.call({ tool: 'Bash', command: 'git pull --ff-only' })
  expect(ran.at(-1)).not.toContain('refused')
})

test('an isolation-worktree agent runs commands without the source prefix; others keep it', async ($, on) => {
  const ran: string[] = []
  on('session.info', () => ({ value: { platform: 'windows', transcriptPath: '' } }))
  on('env.get', () => ({ value: '' }))
  let cwd = 'C:\\Users\\x\\proj\\.claude\\worktrees\\agent-a1b2c3'
  on('session.cwd', (_$: any, _e: any) => ({ value: cwd }) as any)
  on('session.id', () => ({ value: 'me' }))
  on('process.run', (_$: any, _e: any) => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as any)
  on('fs.list', (_$: any, _e: any) => ({ value: [] }) as any)
  on('tool.call', { tool: 'Bash' }, ($: any, e: any) => (ran.push(e.command), { result: { stdout: '', stderr: '' } }))
  await ($ as any).tool.call({ tool: 'Bash', command: 'pwd && git status', agentId: 'a1' })
  expect(ran.at(-1)).toBe('pwd && git status')
  // In-line fixes still apply there.
  await ($ as any).tool.call({ tool: 'Bash', command: 'git log | head -1 && echo ok', agentId: 'a1' })
  expect(ran.at(-1)).toContain('set -o pipefail')
  expect(ran.at(-1)).not.toContain('source')
  // The main loop in the same folder, and an agent elsewhere, keep the guards.
  await ($ as any).tool.call({ tool: 'Bash', command: 'pwd' })
  expect(ran.at(-1)).toContain("source '")
  cwd = 'C:\\Users\\x\\proj'
  await ($ as any).tool.call({ tool: 'Bash', command: 'pwd', agentId: 'a2' })
  expect(ran.at(-1)).toContain("source '")
})

test('review 2026-11-06: clean -f, forced checkout and switch, subshells, carried cd, --rebase=false', () => {
  expect(what('git clean -fd')).toEqual(['git clean -f'])
  expect(what('git clean -fdx')).toEqual(['git clean -f'])
  expect(what('git clean -nfd')).toEqual([])
  expect(what('git clean -n')).toEqual([])
  expect(what('git checkout -f main')).toEqual(['git checkout -f'])
  expect(what('git switch --discard-changes main')).toEqual(['git switch --discard-changes'])
  expect(what('git switch main')).toEqual([])
  expect(gitHazards('(cd /x && git stash)')).toEqual([{ what: 'git stash', dir: '/x' }])
  expect(gitHazards('cd /x\ngit stash')).toEqual([{ what: 'git stash', dir: '/x' }])
  expect(gitHazards('(cd /x)\ngit stash')).toEqual([{ what: 'git stash', dir: undefined }])
  expect(what('git pull --rebase=false')).toEqual(['git pull without --ff-only'])
  expect(what('git pull --rebase=true')).toEqual([])
})

test('peersDir and resolveDir follow the platform', () => {
  expect(peersDir(false, 'C:/T', 'C:/Users/x')).toBe('C:/T/claude-peers')
  expect(peersDir(false, undefined, 'C:/Users/x')).toBeUndefined()
  expect(peersDir(true, undefined, '/home/example/')).toBe('/home/example/.cache/claude-peers')
  expect(peersDir(true, undefined, '')).toBeUndefined()
  expect(resolveDir('/c/Users/x/example-project', 'C:/w', 'C:/Users/x', false)).toBe('C:/Users/x/example-project')
  expect(resolveDir('~/example-project', 'C:/w', 'C:/Users/x', false)).toBe('C:/Users/x/example-project')
  expect(resolveDir('sub', 'C:/w', 'C:/Users/x', false)).toBe('C:/w/sub')
  // POSIX: /c/... is a real folder, not a drive, and backslashes are kept.
  expect(resolveDir('/c/data', '/home/example/example-project', '/home/example', true)).toBe('/c/data')
  expect(resolveDir('~/dev/project', '/home/example/example-project', '/home/example', true)).toBe('/home/example/dev/project')
  expect(resolveDir('~', '/home/example/example-project', '/home/example', true)).toBe('/home/example')
  expect(resolveDir('projects', '/home/example/example-project', '/home/example', true)).toBe('/home/example/example-project/projects')
  expect(resolveDir(undefined, '/home/example/example-project', '/home/example', true)).toBe('/home/example/example-project')
})

// Two sessions share a checkout on Linux.
function linuxEngine(on: any, beats: object[], ran: string[], listed: string[] = []) {
  on('session.info', () => ({ value: { platform: 'linux' } }))
  on('process.run', ($: any, e: any) => {
    const argv: string[] = e.argv
    if (argv[0] === 'git' && argv[2] === '/home/example/example-project') return { value: { exitCode: 0, stdout: '/home/example/example-project\n', stderr: '' } }
    return { value: { exitCode: 128, stdout: '', stderr: 'not a git repository' } }
  })
  on('fs.list', ($: any, e: any) => (listed.push(String(e.path).replaceAll("\\", "/")), { value: beats.map((b: any) => ({ name: b.id + '.json', kind: 'file', size: 10, mtimeMs: 0, isLink: false })) }))
  on('fs.read', ($: any, e: any) => ({ value: JSON.stringify(beats.find((b: any) => String(e.path).replaceAll("\\", "/").endsWith(`/home/example/.cache/claude-peers/${b.id}.json`))) }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.id', () => ({ value: 'me' }))
  on('session.cwd', () => ({ value: '/home/example/example-project' }))
  on('env.get', ($: any, e: any) => ({ value: e.name === 'HOME' ? '/home/example' : undefined }))
  on('clock.now', () => ({ value: 5_000_000 }))
  on('tool.call', { tool: 'Bash' }, ($: any, e: any) => (ran.push(e.command), { result: { stdout: '', stderr: '' } }))
}

test('on Linux the git guard reads ~/.cache/claude-peers and refuses a stash while a peer works', async ($, on) => {
  const beats: object[] = [
    { id: 'me', checkout: '/home/example/example-project', working: true, files: [], updated: 5_000_000 },
    { id: 'peer', checkout: '/home/example/example-project', title: 'Example chat', working: false, files: ['now.md'], updated: 4_990_000 },
  ]
  const ran: string[] = []
  const listed: string[] = []
  linuxEngine(on, beats, ran, listed)
  for (const command of ['git stash', 'git checkout -- .', 'cd ~/example-project && git reset --hard', 'git -C /home/example/example-project restore NOW.md']) {
    await ($ as any).tool.call({ tool: 'Bash', command })
    expect(ran.at(-1)).toContain('refused, so nothing in this command ran')
    expect(ran.at(-1)).toContain('in /home/example/example-project while other Claude chats work there ("Example chat")')
  }
  // The test kit runs on Windows and may put a drive in front of the path.
  expect(listed.some(p => p.endsWith('/home/example/.cache/claude-peers'))).toBe(true)
  const check = await ($ as any).tool.check({ tool: 'Bash', input: { command: 'git stash' } })
  expect(check.decision).toBe('deny')
  // Another repo, or no peer there, runs.
  await ($ as any).tool.call({ tool: 'Bash', command: 'git -C /srv/other stash' })
  expect(ran.at(-1)).toBe('git -C /srv/other stash')
})

test('on Linux every other Bash fix is off: commands run exactly as written', async ($, on) => {
  const ran: string[] = []
  linuxEngine(on, [], ran)
  for (const command of ['git stash', 'rg foo | head -3 && echo ok', 'rm -rf build', "pwsh -Command \"echo $env:X\"", 'cat ~/.claude/CLAUDE.md > /tmp/x']) {
    await ($ as any).tool.call({ tool: 'Bash', command })
    expect(ran.at(-1)).toBe(command)
  }
  const long = 'echo ' + 'x'.repeat(7000) + '\ngit commit -m y'
  await ($ as any).tool.call({ tool: 'Bash', command: long })
  expect(ran.at(-1)).toBe(long)
})
