import { expect, mock, test } from 'claude-code/testing'
import { bashEdits, peersDir } from '../hooks/register'

const DIR = 'C:/Temp/claude-peers'
const REPO = 'c:/users/example/documents/example-project/.git'
const CHECKOUT = 'c:/users/example/documents/example-project'
const NOW = 1e12
const MIN = 60_000

function stubs(on: any, files: Map<string, string>, git: string | null = `C:/Users/example/Documents/example-project/.git\nC:/Users/example/Documents/example-project\nmain\n`) {
  // Off Windows the engine resolves "C:/x" against the plugin folder: drop everything before the drive letter.
  const key = (p: string) => p.replaceAll('\\', '/').replace(/^.*?(?=[A-Za-z]:\/)/, '')
  // Pin the platform: the fixtures are Windows ones whatever the host is.
  on('session.info', () => ({ value: { platform: 'windows', transcriptPath: '' } }))
  const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  const fail = { value: { exitCode: 128, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
  on('process.run', ($: any, e: any) => (e.argv[0] === 'cmd' ? ok('C:\\Temp\r\n') : git === null ? fail : ok(git)))
  on('fs.write', ($: any, e: any) => {
    files.set(key(e.path), e.text)
    return { value: undefined }
  })
  on('fs.read', ($: any, e: any) => ({ value: files.get(key(e.path)) ?? '' }))
  on('fs.list', ($: any, e: any) => {
    const d = key(e.path) + '/'
    const names = [...files.keys()].filter(k => k.startsWith(d)).map(k => k.slice(d.length))
    return { value: names.map(name => ({ name, kind: 'file', size: 1, mtimeMs: NOW, isLink: false })) }
  })
  for (const ev of ['classic.UserPromptSubmit', 'classic.PostToolUse', 'classic.Stop', 'classic.SessionEnd']) on(ev, () => ({ value: {} }))
}

const peer = (over: object = {}) =>
  JSON.stringify({ id: 'peer1', repo: REPO, checkout: CHECKOUT, branch: 'main', title: 'MCP result fixes', firstPrompt: 'fix the mcps', files: ['tasks.md'], working: true, updated: NOW - 2 * MIN, ended: false, ...over })

const prompt = ($: any, text = 'hi') => $.classic.UserPromptSubmit({ session_id: 'me1', cwd: 'C:\\Users\\example\\Documents\\example-project', prompt: text, session_title: 'My chat' })
const edit = ($: any, file: string) => $.classic.PostToolUse({ session_id: 'me1', cwd: 'C:\\Users\\example\\Documents\\example-project', tool_name: 'Edit', tool_input: { file_path: file }, tool_response: {}, tool_use_id: 't' })

test('a new chat writes its heartbeat', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  stubs(on, files)
  const r: any = await prompt($)
  expect(r.additionalContext).toBeUndefined()
  const beat = JSON.parse(files.get(`${DIR}/me1.json`)!)
  expect(beat).toMatchObject({ repo: REPO, checkout: CHECKOUT, branch: 'main', title: 'My chat', working: true })
})

test('a turn end marks this chat idle, and a session end marks it ended', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  stubs(on, files)
  await prompt($)
  await $.classic.Stop({ session_id: 'me1', cwd: CHECKOUT, stop_hook_active: false })
  expect(JSON.parse(files.get(`${DIR}/me1.json`)!).working).toBe(false)
  await $.classic.SessionEnd({ session_id: 'me1', cwd: CHECKOUT, reason: 'other' })
  expect(JSON.parse(files.get(`${DIR}/me1.json`)!).ended).toBe(true)
})

test('an active peer that edited the same file adds no note, and the edit reaches the heartbeat', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>([[`${DIR}/peer1.json`, peer()]])
  stubs(on, files)
  const first: any = await prompt($)
  expect(first.additionalContext).toBeUndefined()
  const r: any = await edit($, 'C:\\Users\\example\\Documents\\example-project\\tasks.md')
  expect(r.additionalContext).toBeUndefined()
  expect(JSON.parse(files.get(`${DIR}/me1.json`)!).files).toEqual(['tasks.md'])
})

test('outside a git repo it stays quiet and writes nothing', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  stubs(on, files, null)
  const r: any = await prompt($)
  expect(r.additionalContext).toBeUndefined()
  expect(files.size).toBe(0)
})

test('any tool call refreshes the heartbeat, at most every 2 minutes', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  stubs(on, files)
  await prompt($)
  const bash = () => $.classic.PostToolUse({ session_id: 'me1', cwd: CHECKOUT, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: {}, tool_use_id: 't' })
  await clock.advance(MIN)
  await bash()
  expect(JSON.parse(files.get(`${DIR}/me1.json`)!).updated).toBe(NOW)
  await clock.advance(2 * MIN)
  await bash()
  expect(JSON.parse(files.get(`${DIR}/me1.json`)!).updated).toBe(NOW + 3 * MIN)
})

const bashCall = ($: any) => $.classic.PostToolUse({ session_id: 'me1', cwd: CHECKOUT, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: {}, tool_use_id: 't' })

test('bashEdits finds edits targets and cat heredoc targets, after a leading cd', async () => {
  const cmd = "cd ~/dev/project && edits <<'EOF' && git commit -qam x\n=== src/a.md\n--- old\nx\n+++ new\ny\n=== /c/Users/example/.claude/CLAUDE.md\n--- old\na\n+++ new\nb\nEOF"
  expect(bashEdits(cmd, 'C:/Users/example/Documents/example-project', 'C:/Users/example')).toEqual([
    'C:/Users/example/dev/project/src/a.md',
    'C:/Users/example/.claude/CLAUDE.md',
  ])
  expect(bashEdits("cat > notes/x.md <<'EOF'\nhi\nEOF", 'C:/L', 'C:/H')).toEqual(['C:/L/notes/x.md'])
  const guarded = "source 'C:/p/hooks/guards.sh' 2>/dev/null; set -o pipefail; cd ~/dev/project && edits <<'X'\n=== a.md\n--- old\nx\n+++ new\ny\nX"
  expect(bashEdits(guarded, 'C:/L', 'C:/H')).toEqual(['C:/H/dev/project/a.md'])
  expect(bashEdits('echo "=== not an edit"\nls', 'C:/L', 'C:/H')).toEqual([])
})

test('on POSIX, bashEdits keeps /x paths absolute and /c/x is no drive', () => {
  const cmd = "cd ~/dev/project && edits <<'EOF'\n=== src/a.md\n--- old\nx\n+++ new\ny\n=== /home/example/example-project/NOW.md\n--- old\na\n+++ new\nb\nEOF"
  expect(bashEdits(cmd, '/home/example/example-project', '/home/example', true)).toEqual(['/home/example/dev/project/src/a.md', '/home/example/example-project/NOW.md'])
  expect(bashEdits("cat > /c/data/x.md <<'EOF'\nhi\nEOF", '/home/example', '/home/example', true)).toEqual(['/c/data/x.md'])
  expect(bashEdits("cd projects && cat > x.md <<'EOF'\nhi\nEOF", '/home/example/example-project', '/home/example', true)).toEqual(['/home/example/example-project/projects/x.md'])
})

test('peersDir: %TEMP% on Windows, ~/.cache elsewhere', () => {
  expect(peersDir(false, 'C:/T', 'C:/Users/x')).toBe('C:/T/claude-peers')
  expect(peersDir(true, undefined, '/home/example')).toBe('/home/example/.cache/claude-peers')
  expect(peersDir(true, undefined, '')).toBeUndefined()
})

test('on Linux the heartbeat goes to ~/.cache/claude-peers with POSIX paths', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  // The test kit runs on Windows and may put a drive in front of a POSIX path.
  const key = (p: string) => p.replaceAll('\\', '/').replace(/^[A-Za-z]:(?=\/)/, '')
  const o = on as any
  o('session.info', () => ({ value: { platform: 'linux' } }))
  o('env.get', ($: any, e: any) => ({ value: e.name === 'HOME' ? '/home/example' : undefined }))
  o('process.run', () => ({ value: { exitCode: 0, stdout: '/home/example/example-project/.git\n/home/example/example-project\nmain\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  o('fs.write', ($: any, e: any) => (files.set(key(e.path), e.text), { value: undefined }))
  for (const ev of ['classic.UserPromptSubmit', 'classic.PostToolUse', 'classic.Stop', 'classic.SessionEnd']) o(ev, () => ({ value: {} }))
  await $.classic.UserPromptSubmit({ session_id: 'me1', cwd: '/home/example/example-project', prompt: 'hi', session_title: 'Example chat' })
  const path = '/home/example/.cache/claude-peers/me1.json'
  expect(JSON.parse(files.get(path)!)).toMatchObject({ repo: '/home/example/example-project/.git', checkout: '/home/example/example-project', working: true })
  await $.classic.PostToolUse({ session_id: 'me1', cwd: '/home/example/example-project', tool_name: 'Bash', tool_input: { command: "cat > NOW.md <<'EOF'\nx\nEOF" }, tool_response: {}, tool_use_id: 't' })
  await $.classic.PostToolUse({ session_id: 'me1', cwd: '/home/example/example-project', tool_name: 'Edit', tool_input: { file_path: '/home/example/example-project/projects/a.md' }, tool_response: {}, tool_use_id: 't' })
  expect(JSON.parse(files.get(path)!).files).toEqual(['now.md', 'projects/a.md'])
})
