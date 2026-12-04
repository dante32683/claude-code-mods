import { test, expect } from 'claude-code/testing'

const PAD = 'C:/tmp/claude/hash/session/scratchpad'

function setup(on: any, pad: string | null = 'C:\\tmp\\claude\\hash\\session\\scratchpad') {
  const scratchpadDir = pad ?? undefined
  const seen: string[] = []
  const envSets: [string, unknown][] = []
  on('tool.call', (_: any, e: any) => {
    seen.push(e.command)
    return { result: { stdout: 'done' }, context: ['original context'] }
  })
  on('tool.check', () => ({ decision: 'allow' }))
  for (const ev of ['classic.UserPromptSubmit', 'classic.PostToolUse']) on(ev, () => ({ value: {} }))
  on('session.cwd', () => ({ value: 'C:/x/.claude/worktrees/agent-one' }))
  on('session.id', () => ({ value: 'session' }))
  on('session.info', () => ({ value: { platform: 'windows', transcriptPath: '', scratchpadDir } }))
  on('process.run', () => ({ value: { stdout: 'C:/tmp\n', stderr: '', exitCode: 0 } }))
  on('env.get', () => ({ value: '' }))
  on('env.set', (_: any, e: any) => {
    envSets.push([e.name, e.value])
    return { value: {} }
  })
  return { seen, envSets }
}

const prompt = ($: any, mode: string) =>
  $.classic.UserPromptSubmit({ session_id: 'session', cwd: 'C:/x', prompt: 'hi', permission_mode: mode })

test("normal Bash commands export the engine's scratchpad before running", async ($, on) => {
  const { seen, envSets } = setup(on)
  await prompt($, 'default')
  await $.tool.call({ tool: 'Bash', command: 'echo "$SCRATCH"' })
  expect(seen[0]).toContain(`export SCRATCH='${PAD}';`)
  expect(seen[0]).toContain('guards.sh')
  expect(envSets).toEqual([['SCRATCH', PAD]])
})

test('auto mode gets SCRATCH through the environment and runs the command as written', async ($, on) => {
  const { seen, envSets } = setup(on)
  await prompt($, 'auto')
  await $.tool.call({ tool: 'Bash', command: 'echo "$SCRATCH"' })
  expect(seen).toEqual(['echo "$SCRATCH"'])
  expect(envSets).toEqual([['SCRATCH', PAD]])
})

test('isolation worktrees export SCRATCH without sourcing guards', async ($, on) => {
  const { seen } = setup(on)
  await prompt($, 'default')
  await $.tool.call({ tool: 'Bash', command: 'pwd', agentId: 'one' })
  expect(seen[0]).toBe(`export SCRATCH='${PAD}'; [ -d "$SCRATCH" ] || mkdir -p "$SCRATCH"; pwd`)
})

test('a headless run with no scratchpad gets its own folder under %TEMP%', async ($, on) => {
  const { seen, envSets } = setup(on, null)
  await prompt($, 'default')
  await $.tool.call({ tool: 'Bash', command: 'pwd' })
  const own = 'C:/tmp/claude/headless/session/scratchpad'
  expect(seen[0]).toContain(`export SCRATCH='${own}';`)
  expect(envSets).toEqual([['SCRATCH', own]])
})

test('script edits run and attach their note after the result, including auto mode', async ($, on) => {
  const { seen } = setup(on)
  await prompt($, 'auto')
  const command = `python -c 'from pathlib import Path; p=Path("f"); p.write_text(p.read_text().replace("old","new"))'`
  const verdict = await $.tool.check({ tool: 'Bash', input: { command } })
  expect(verdict.decision).toBe('allow')
  const result = await $.tool.call({ tool: 'Bash', command })
  expect(seen).toEqual([command])
  expect(result.context).toEqual([
    'original context',
    'bash-fixes: this script rewrote a file with replace or slicing, which skips a missing match without an error. Check the result (`git diff`). `edits` does this job and fails loudly on a miss.',
  ])
})
