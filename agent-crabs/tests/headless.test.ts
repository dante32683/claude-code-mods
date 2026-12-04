import { expect, test } from 'claude-code/testing'
import { claudeLine, codexLine, describeCodex, parseLaunch, projectSlug, taskEnds } from '../hooks/headless'
import { applySteps } from '../hooks/register'

const HOME = 'C:/Users/me'
const BASE = 'C:\\Users\\me\\example-project'

test('launches of claude -p and codex exec are told apart from other commands', () => {
  expect(parseLaunch('claude -p "hi" > out.log 2>&1', BASE, HOME)).toEqual({ kind: 'claude', cwd: 'C:/Users/me/example-project', isNamed: false })
  expect(parseLaunch('cd ~/src/project && claude.exe --model opus -p "x"', BASE, HOME)).toEqual({ kind: 'claude', cwd: 'C:/Users/me/src/project', isNamed: true })
  expect(parseLaunch('claude --print --model haiku "x"', BASE, HOME)?.kind).toBe('claude')
  expect(parseLaunch('codex exec -C /c/Users/me/dev/w -o r.md - < p.md', BASE, HOME)).toEqual({ kind: 'codex', cwd: 'C:/Users/me/dev/w', isNamed: true })
  expect(parseLaunch('codex exec "do it"', BASE, HOME)?.kind).toBe('codex')
  for (const other of ['claude plugin validate .', 'claude status', 'echo codex', 'npm run claude-p', 'git log -p']) expect(parseLaunch(other, BASE, HOME)).toBeUndefined()
})

test('a launch folder resolves through the exports before it, and not past an unset variable', () => {
  const cmd = "source 'C:/x/guards.sh' 2>/dev/null; export SCRATCH='C:/Users/me/Temp/pad'; cd $SCRATCH && claude -p hi"
  expect(parseLaunch(cmd, BASE, HOME)?.cwd).toBe('C:/Users/me/Temp/pad')
  expect(parseLaunch('cd "$NOPE/x" && claude -p hi', BASE, HOME)).toEqual({ kind: 'claude', cwd: undefined, isNamed: true })
  expect(parseLaunch('cd ../dev && claude -p hi', BASE, HOME)?.cwd).toBe('C:/Users/me/dev')
  expect(projectSlug('C:/Users/me/Documents/example-project')).toBe('C--Users-me-Documents-example-project')
})

test('claude transcript lines become tool starts and ends', () => {
  const use = JSON.stringify({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'C:\\a\\NOTES.md' } }] } })
  const result = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } })
  expect(claudeLine(use)).toEqual([{ kind: 'start', activity: 'read', detail: 'reading NOTES.md' }])
  expect(claudeLine(result)).toEqual([{ kind: 'end' }])
  expect(claudeLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }))).toEqual([])
  expect(claudeLine('{"type":"assistant","message":{"content":[{"type":"tool_use"')).toEqual([]) // a cut line
})

test('codex rollout lines become tool starts and ends', () => {
  const exec = JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.exec_command({cmd:"rg -n \\"held\\" src/engine.rs"}))' } })
  expect(codexLine(exec)).toEqual([{ kind: 'start', activity: 'search', detail: 'rg -n "held" src/engine.rs' }])
  const fn = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'cargo test'] }) } })
  expect(codexLine(fn)).toEqual([{ kind: 'start', activity: 'run', detail: 'cargo test' }])
  expect(codexLine(JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'ok' } }))).toEqual([{ kind: 'end' }])
  expect(describeCodex('apply_patch', '*** Begin Patch\n*** Update File: src/a/main.rs\n@@')).toEqual({ activity: 'edit', detail: 'editing main.rs' })
  expect(codexLine(JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }))).toEqual([])
  expect(describeCodex('exec', 'text(await tools.write_stdin({session_id:63258,chars:""}));')).toEqual({ activity: 'run', detail: 'waiting on a command' })
})

test('task notifications name the run that ended and how', () => {
  const text = '<task-notification>\n<task-id>bzlea7m2s</task-id>\n<status>completed</status>\n<summary>Background command "x" completed (exit code 0)</summary>\n</task-notification>'
    + '<task-notification><task-id>b2</task-id><status>failed</status><summary>Background command "y" failed with exit code 3</summary></task-notification>'
  expect(taskEnds(text)).toEqual([
    { taskId: 'bzlea7m2s', failed: false, detail: 'done' },
    { taskId: 'b2', failed: true, detail: 'failed, exit 3' },
  ])
  expect(taskEnds('<task-notification><task-id>b3</task-id><status>killed</status></task-notification>')[0]?.detail).toBe('stopped')
})

test('a run crab marks a tool busy on start and idle on its result', () => {
  const c = { id: 'run-b1', account: 'claude' as const, label: 'x' as const, activity: 'think' as const, shown: 'think' as const, changedAt: 0, detail: '', tools: 0, startedAt: 0, busy: 0 }
  const a = applySteps(c, [{ kind: 'start', activity: 'edit', detail: 'editing a.ts' }], 5)
  expect(a).toMatchObject({ activity: 'edit', detail: 'editing a.ts', tools: 1, busy: 1, lastToolAt: 5 })
  expect(applySteps(a, [{ kind: 'end' }], 9)).toMatchObject({ activity: 'edit', busy: 0, lastToolAt: 9 })
  expect(applySteps({ ...a, endedAt: 6 }, [{ kind: 'end' }], 9)).toMatchObject({ busy: 1 })
})
