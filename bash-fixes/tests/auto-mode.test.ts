// Auto mode refuses a call a hook changed after its review, so commands pass through unchanged there.
import { test, expect } from 'claude-code/testing'

function setup(on: any) {
  const seen: string[] = []
  on('tool.call', (_: any, e: any) => {
    seen.push(e.command)
    return { result: {} }
  })
  on('tool.check', () => ({ decision: 'allow' }))
  for (const ev of ['classic.UserPromptSubmit', 'classic.PostToolUse']) on(ev, () => ({ value: {} }))
  on('session.info', () => ({ value: { platform: 'windows', transcriptPath: '' } }))
  on('env.get', () => ({ value: '' }))
  on('session.cwd', () => ({ value: 'C:/x' }))
  on('process.run', () => ({ value: { stdout: 'C:/tmp\n', stderr: '', exitCode: 1 } }))
  return seen
}
const prompt = ($: any, mode: string) =>
  $.classic.UserPromptSubmit({ session_id: 's', cwd: 'C:/x', prompt: 'hi', permission_mode: mode })

test('auto mode runs the command exactly as written', async ($, on) => {
  const seen = setup(on)
  await prompt($, 'auto')
  await $.tool.call({ tool: 'Bash', command: 'echo a | cat' })
  expect(seen).toEqual(['echo a | cat'])
})

test('other modes still add the guards', async ($, on) => {
  const seen = setup(on)
  await prompt($, 'default')
  await $.tool.call({ tool: 'Bash', command: 'echo a | cat' })
  expect(seen[0]).toContain('guards.sh')
})

test('a mode change during a turn takes effect on the next call', async ($, on) => {
  const seen = setup(on)
  await prompt($, 'default')
  await $.classic.PostToolUse({ session_id: 's', cwd: 'C:/x', tool_name: 'Bash', tool_input: {}, tool_response: {}, tool_use_id: 't', permission_mode: 'auto' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(seen).toEqual(['ls'])
})
