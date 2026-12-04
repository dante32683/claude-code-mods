import { expect, test } from 'claude-code/testing'
import { ACTIVITIES, capCrabs, chipSvg, demoStep, describe as describeCall, elapsed, exitStage, isShown, setActivity, settle } from '../hooks/register'
import { BODY, crabStill, crabSvg, markSvg, tintOf } from '../hooks/sprite'
import type { Crab } from '../types'

const BAND = {
  plugin: 'agent-crabs',
  component: 'AbovePrompt',
  requestId: 'band',
  viewport: { columns: 120, rows: 40 },
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 8, bodyColumns: 120, scroll: { offset: 0, bodyRows: 8 }, view: {} },
} as const

function stubs(on: any, agents: { id: string; status: string }[] = []) {
  const state = new Map<string, unknown>()
  let version = 0
  on('state.get', ($: any, e: any) => ({ value: { value: state.get(e.key), version } }))
  on('state.set', ($: any, e: any) => {
    state.set(e.key, e.value)
    return { value: { isSet: true, version: ++version } }
  })
  on('session.start', () => ({ cwd: '/work' }))
  on('clock.every', () => ({ value: { cancel: () => {} } }))
  on('agent.spawn', () => ({ agentId: 'a1', model: 'haiku' }))
  on('agent.list', () => ({ value: agents.map(a => ({ ...a, description: 'x', type: 'explorer' })) }))
  // A background Bash call answers with its task id, as the engine's Bash tool does.
  on('tool.call', ($: any, e: any) => ({ result: e.tool === 'Bash' && e.run_in_background ? { backgroundTaskId: 'bq1' } : {} }))
  on('turn.complete', ($: any, e: any) => ({ text: e.answer }))
  on('ui.render', () => ({ type: 'engine', ref: 1 }))
  return state
}

async function spawnOne($: any) {
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  await $.agent.spawn({ prompt: 'look', description: 'Find mod examples', subagent_type: 'explorer', run_in_background: true })
}

test('a running subagent gets a crab and its current activity', async ($, on) => {
  const state = stubs(on)
  await spawnOne($)
  await ($ as any).tool.call({ tool: 'Read', file_path: 'C:\\Users\\x\\notes\\TODO.md', agentId: 'a1' })
  // The Read has returned: nothing in flight, the pose still 'read' until REST_MS passes.
  const list = [...state.values()].find(v => Array.isArray(v)) as any[]
  expect(list[0]).toMatchObject({ busy: 0, activity: 'read' })

  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const svg: any = (await desk.findAll({ type: 'Svg' })).find((s: any) => s.props.isInteractive)
  expect(svg?.props.alt).toBe('claude think') // 'read' is still loading hidden
  expect(svg?.props.source).toContain('attributeName="visibility"')
  expect((await desk.find({ type: 'Text', text: /Find mod examples/ }))).toBeDefined()
  expect((await desk.find({ type: 'Text', text: /reading TODO\.md/ }))).toBeDefined()
  await desk.unmount()

  const term = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await term.find({ type: 'Svg' })).toBeUndefined()
  expect(await term.find({ type: 'Text', text: /reading TODO\.md · \d+s · 1 tool/ })).toBeDefined()
  await term.unmount()
})

test('the main loop draws nothing extra', async ($, on) => {
  stubs(on)
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  await ($ as any).tool.call({ tool: 'Read', file_path: '/a.md' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Svg' })).toBeUndefined()
  await ui.unmount()
})

test('a finished subagent hops, a failed one goes gray', async ($, on) => {
  stubs(on)
  await spawnOne($)
  await ($ as any).turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', agentId: 'a1', reason: 'answer' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const alts = (await ui.findAll({ type: 'Svg' })).map((s: any) => s.props.alt)
  expect(alts).toContain('claude done')
  expect(await ui.find({ type: 'Text', text: /done/ })).toBeDefined()
  await ui.unmount()
})

test('a just-spawned crab shows its first frame at once while its pose loads', async ($, on) => {
  stubs(on)
  await spawnOne($)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const svgs: any[] = await ui.findAll({ type: 'Svg' })
  const still = svgs.find(s => !s.props.isInteractive)
  expect(still?.props.alt).toBe('claude think still')
  expect(still?.props.source).not.toContain('<animate')
  expect(svgs.filter(s => s.props.isInteractive).map(s => s.props.alt)).toEqual(['claude think'])
  await ui.unmount()
})

test('activities and labels', () => {
  expect(describeCall({ tool: 'Grep', pattern: 'agent.spawn' })).toEqual({ activity: 'search', detail: 'searching agent.spawn' })
  expect(describeCall({ tool: 'Edit', file_path: 'C:\\mods\\hooks\\register.tsx' })).toEqual({ activity: 'edit', detail: 'editing register.tsx' })
  expect(describeCall({ tool: 'Bash', command: 'npm test', description: 'Run the tests' })).toEqual({ activity: 'run', detail: 'Run the tests' })
  expect(describeCall({ tool: 'WebFetch', url: 'https://code.claude.com/docs' })).toEqual({ activity: 'web', detail: 'reading code.claude.com' })
  expect(describeCall({ tool: 'mcp__notes__search_notes' }).detail).toBe('using notes search notes')
  expect(elapsed({ startedAt: 0, endedAt: 75_000 }, 0)).toBe('1m 15s')
  expect(isShown({ id: 'a', label: '', account: 'claude', activity: 'done', detail: '', tools: 0, startedAt: 0, endedAt: 1_000, shown: 'done', changedAt: 0 }, 30_000)).toBe(false)
  for (const a of ['think', 'read', 'search', 'edit', 'run', 'web', 'done', 'failed'] as const) {
    expect(crabSvg(a).startsWith('<svg')).toBe(true)
    expect(crabSvg(a).length).toBeLessThan(131072)
    expect(crabStill(a).startsWith('<svg')).toBe(true)
  }
})

test('a new pose loads beside the one showing, and the band stays under the size cap', async ($, on) => {
  stubs(on)
  await spawnOne($)
  await ($ as any).tool.call({ tool: 'Grep', pattern: 'x', agentId: 'a1' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const alts = (await ui.findAll({ type: 'Svg' })).filter((s: any) => s.props.isInteractive).map((s: any) => s.props.alt)
  expect(alts.sort()).toEqual(['claude search', 'claude think'])
  await ui.unmount()
  // Three rows mid-swap, each holding the two largest poses, fit in a 100,000-character
  // drawing (the chip is a few hundred characters).
  const sizes = ACTIVITIES.map(a => crabSvg(a).length).sort((a, b) => b - a)
  expect(3 * (sizes[0]! + sizes[1]!)).toBeLessThan(80_000)
})

test('the demo steps through each activity, then ends', () => {
  const c = { id: 'demo-2-0', label: 'Demo crab 2', account: 'claude' as const, activity: 'think' as const, shown: 'think' as const, changedAt: 0, detail: '', tools: 0, startedAt: 0 }
  expect(setActivity(c, 'think', 5)).toBe(c)
  expect(setActivity(c, 'edit', 5)).toMatchObject({ activity: 'edit', shown: 'think', changedAt: 5 })
  expect(demoStep(c, 3_100).activity).toBe('read')
  expect(demoStep(c, 16_000).activity).toBe('web')
  expect(demoStep(c, 18_100)).toMatchObject({ activity: 'failed', endedAt: 18_100 })
})

test('a crab with no tool running goes back to thinking, but not mid-tool', () => {
  const c = { id: 'a1', label: 'x', account: 'claude' as const, activity: 'run' as const, shown: 'run' as const, changedAt: 0, detail: '', tools: 1, startedAt: 0, lastToolAt: 1_000 }
  expect(settle({ ...c, busy: 1 }, 60_000)).toMatchObject({ activity: 'run' })
  expect(settle({ ...c, busy: 0 }, 2_000)).toMatchObject({ activity: 'run' })
  expect(settle({ ...c, busy: 0 }, 4_000)).toMatchObject({ activity: 'think', changedAt: 4_000 })
  expect(settle({ ...c, busy: 0, endedAt: 2_000 }, 9_000).activity).toBe('run')
})

test('a finished row stays through a short exit, collapsing before it goes', async ($, on) => {
  const state = stubs(on)
  await spawnOne($)
  await ($ as any).turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', agentId: 'a1', reason: 'answer' })
  // Draw the band with the row's subagent having ended `ago` ms before now.
  const check = async (ago: number, want: 'art' | 'text only' | 'gone') => {
    const t = Date.now()
    state.set('crabs', (state.get('crabs') as any[]).map(c => ({ ...c, endedAt: t - ago, startedAt: t - ago - 5_000 })))
    state.set('now', t)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const svgs = (await ui.findAll({ type: 'Svg' })).length
    const row = await ui.find({ type: 'Text', text: /Find mod examples/ })
    expect(svgs > 0).toBe(want === 'art')
    expect(row === undefined).toBe(want === 'gone')
    await ui.unmount()
  }
  await check(19_000, 'art')
  await check(20_500, 'art') // fading: the row and its art are still there
  await check(21_500, 'text only') // collapsed to one line: art gone, text kept
  await check(22_500, 'gone')
})

test('exit stages run from fading to collapsed, and the row is shown until they end', () => {
  const c = { endedAt: 1_000 }
  expect([1_000, 20_999, 21_000, 21_999, 22_000].map(at => exitStage(c, at))).toEqual([0, 0, 1, 1, 2])
  expect(exitStage({}, 99_000)).toBe(0)
  const full = { id: 'a', label: '', account: 'claude' as const, activity: 'done' as const, detail: '', tools: 0, startedAt: 0, endedAt: 1_000, shown: 'done' as const, changedAt: 0 }
  expect(isShown(full, 22_999)).toBe(true)
  expect(isShown(full, 23_000)).toBe(false)
})

test('a background claude -p gets a crab that its task notification ends', async ($, on) => {
  const state = stubs(on)
  on('env.get', () => ({ value: '/home/me' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.list', () => ({ value: [] }))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text }))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  await ($ as any).tool.call({ tool: 'Bash', command: 'claude 2 -p "review" > r.log 2>&1', description: 'Headless review', run_in_background: true })
  await ($ as any).tool.call({ tool: 'Bash', command: 'claude 2 -p "x"', description: 'Foreground run' })
  const list = () => state.get('crabs') as any[]
  expect(list().map(c => c.id)).toEqual(['run-bq1'])
  expect(list()[0]).toMatchObject({ label: 'Headless review', activity: 'run', run: { kind: 'claude', taskId: 'bq1', dirs: ['/home/me/.claude/projects/-work'] } })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /claude -p run · \d+s/ })).toBeDefined()
  await ui.unmount()

  await ($ as any).prompt.submit({ text: '<task-notification><task-id>bq1</task-id><status>failed</status><summary>failed with exit code 2</summary></task-notification>', origin: { kind: 'task-notification' } })
  expect(list()[0]).toMatchObject({ activity: 'failed', detail: 'failed, exit 2' })
  expect(list()[0].endedAt).toBeGreaterThan(0)
})

test('stopping a headless run ends its row at once', async ($, on) => {
  const state = stubs(on)
  on('env.get', () => ({ value: '/home/me' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.list', () => ({ value: [] }))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  await ($ as any).tool.call({ tool: 'Bash', command: 'codex exec -C . - < p.md > c.log 2>&1', description: 'Codex review', run_in_background: true })
  const list = () => state.get('crabs') as any[]
  expect(list()[0]).toMatchObject({ id: 'run-bq1', activity: 'run' })
  await ($ as any).tool.call({ tool: 'TaskStop', task_id: 'bq1' })
  expect(list()[0]).toMatchObject({ activity: 'failed', detail: 'stopped' })
  expect(list()[0].endedAt).toBeGreaterThan(0)
})

const crabAt = (id: string, account: Crab['account'], startedAt: number): Crab => ({
  id,
  label: `Job ${id}`,
  account,
  activity: 'think',
  shown: 'think',
  changedAt: startedAt,
  detail: 'thinking',
  tools: 0,
  startedAt,
})

test('with more than three agents, the three oldest show and the rest fold into a +N chip', async ($, on) => {
  const state = stubs(on)
  const t = Date.now()
  // The list holds the newest first, as the hooks write it.
  state.set('crabs', [crabAt('e', 'codex', t - 1_000), crabAt('d', 'claude', t - 2_000), crabAt('c', 'claude', t - 3_000), crabAt('b', 'claude', t - 4_000), crabAt('a', 'claude', t - 5_000)])
  expect(capCrabs([{ startedAt: 3 }, { startedAt: 1 }, { startedAt: 2 }]).hidden).toEqual([])
  const cap = capCrabs(state.get('crabs') as Crab[])
  expect(cap.shown.map(c => c.id)).toEqual(['c', 'b', 'a'])
  expect(cap.hidden.map(c => c.id)).toEqual(['e', 'd'])

  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const alts = (await desk.findAll({ type: 'Svg' })).map((s: any) => s.props.alt as string)
  expect(alts.filter(a => /^claude think$/.test(a)).length).toBe(3)
  const chip: any = (await desk.findAll({ type: 'Svg' })).find((s: any) => /^2 more/.test(s.props.alt))
  expect(chip.props.alt).toBe('2 more: codex, claude')
  expect(chip.props.source).toContain('>+2<')
  expect(chip.props.source).toContain('codex · Job e · thinking')
  expect(chip.props.source).toContain('claude · Job d · thinking')
  expect(await desk.find({ type: 'Text', text: /Job e/ })).toBeUndefined()
  await desk.unmount()

  const term = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await term.find({ type: 'Text', text: /\+2 more: codex Job e, claude Job d/ })).toBeDefined()
  await term.unmount()

  // Three or fewer: no chip.
  state.set('crabs', (state.get('crabs') as Crab[]).slice(2))
  const few = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await few.find({ type: 'Text', text: /more:/ })).toBeUndefined()
  await few.unmount()
})

test('each row names its runner, and a Codex run gets the mark instead of a crab', async ($, on) => {
  const state = stubs(on)
  const t = Date.now()
  state.set('crabs', [crabAt('x', 'codex', t - 1), crabAt('z', 'claude', t - 3)])
  const term = await $.ui.mount({ ...BAND, surface: 'terminal' })
  for (const tag of [/codex +/, /claude +/]) expect(await term.find({ type: 'Text', text: tag })).toBeDefined()
  await term.unmount()

  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const svgs = (await desk.findAll({ type: 'Svg' })).filter((s: any) => s.props.isInteractive) as any[]
  const by = (alt: string) => svgs.find(s => s.props.alt === alt).props.source as string
  expect(by('codex think')).toContain(BODY.green)
  expect(by('codex think')).toContain('repeatCount="indefinite"') // pulses
  expect(by('claude think')).toContain(BODY.orange)
  await desk.unmount()
})

test('crab colors, the Codex mark states, and the chip are plain drawings', () => {
  expect([tintOf('claude'), tintOf('codex')]).toEqual(['orange', 'green'])
  expect(markSvg('think')).toContain('<animate attributeName="opacity"')
  expect(markSvg('done')).toContain('repeatCount="4"')
  expect(markSvg('failed')).not.toContain('<animate')
  expect(markSvg('failed')).not.toContain(BODY.green)
  expect(chipSvg(3, 'a < b')).toContain('a &lt; b')
})

// The box [left, top, right, bottom] of the rectangles in an SVG's paths, or only in
// the paths of one fill color.
function bounds(svg: string, fill?: string): number[] {
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [, color, d] of svg.matchAll(/<path fill="([^"]+)" d="([^"]+)"/g)) {
    if (fill && color !== fill) continue
    for (const [, x, y, w, h] of d!.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)) {
      box[0] = Math.min(box[0]!, +x!)
      box[1] = Math.min(box[1]!, +y!)
      box[2] = Math.max(box[2]!, +x! + +w!)
      box[3] = Math.max(box[3]!, +y! + +h!)
    }
  }
  return box
}

test('the Codex mark fills the same box as Clawd, so the two weigh the same in a row', () => {
  expect(bounds(markSvg('failed'))).toEqual(bounds(crabStill('think'), BODY.orange))
})
