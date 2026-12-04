import { expect, mock, test } from 'claude-code/testing'

const HOUR = 3_600_000
const NOW = Date.parse('2026-10-02T12:00:00Z')

const category = (name: string, tokens: number, kind = 'used') => ({ name, tokens, color: 'inactive', isDeferred: kind === 'deferred', kind })

const breakdown = {
  categories: [
    category('System prompt', 8_000),
    category('System tools', 12_000),
    category('Memory files', 6_000),
    category('Messages', 120_000),
    category('Free space', 700_000, 'free'),
    category('Autocompact buffer', 40_000, 'buffer'),
    category('Deferred tools', 30_000, 'deferred'),
  ],
  totalTokens: 146_000,
  maxTokens: 400_000,
  rawMaxTokens: 400_000,
  autocompactSource: 'window',
  percentage: 15,
  gridRows: [],
  model: 'opus',
  memoryFiles: [{ path: 'C:\\Users\\x\\repo\\AGENTS.md', type: 'Project', tokens: 4_000 }],
  mcpTools: [{ name: 'mcp__a__b', serverName: 'a', tokens: 900, isLoaded: true }],
  agents: [{ agentType: 'sonnet-high', source: 'userSettings', tokens: 200 }],
  skills: { totalSkills: 1, includedSkills: 1, tokens: 300, skillFrontmatter: [{ name: 'run', source: 'built-in', tokens: 300 }] },
  autoCompactThreshold: 800_000,
  isAutoCompactEnabled: true,
  apiUsage: null,
}

const PANE = {
  plugin: 'usage-context',
  component: 'Pane',
  requestId: 'usage-context',
  viewport: { columns: 120, rows: 40 },
  props: { title: 'Usage & context', isFocused: false, bodyColumns: 46, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const BAND = {
  plugin: 'usage-context',
  component: 'AbovePrompt',
  requestId: 'band',
  viewport: { columns: 120, rows: 40 },
  props: { hasSurvey: false, isWorking: false, maxRows: 8, bodyColumns: 120, scroll: { offset: 0, bodyRows: 8 }, view: {} },
} as const

// A test sets this to replace the environment the mod sees (Windows by default); null keeps the default.
let env: Record<string, string> | null = null

// Every fs.read path, for tests that check which files were read.
const readPaths: string[] = []

// A test sets this to take over session.usage (to hold or fail a count); null leaves the default reading.
let onUsage: ((e: any) => any) | null = null

function stubs(on: any, store: Map<string, unknown>, rateLimits: unknown[], band: unknown = { type: 'engine', ref: 1 }, opened: string[] = []) {
  const clock = mock.clock(on, { now: NOW })
  on('store.get', ($: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', ($: any, e: any) => (store.set(e.key, e.value), { value: undefined }))
  on('store.delete', ($: any, e: any) => (store.delete(e.key), { value: undefined }))
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('env.get', ($: any, e: any) => ({ value: (env ?? { USERPROFILE: 'C:\\Users\\x' })[e.name] }))
  on('fs.read', ($: any, e: any) => (readPaths.push(e.path), {
    value: String(e.path).endsWith('.claude.json') ? JSON.stringify({ oauthAccount: { organizationRateLimitTier: 'default_claude_max_5x' } }) : '{}',
  }))
  on('ui.open', ($: any, e: any) => (opened.push(e.id), { value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/work' }))
  on('session.usage', async ($: any, e: any) => ({
    value: (onUsage && (await onUsage(e))) ?? {
      context: { tokens: 146_000, window: 1_000_000, percent: 15, breakdown },
      rateLimits,
    },
  }))
  // In the band, the engine's own (empty) drawing unless a test puts another plugin's tree there.
  on('ui.render', ($: any, e: any) => (e.component === 'AbovePrompt' ? band : { type: 'Text', props: {}, children: ['drawn by Claude Code'] }))
  return clock
}

const limits = (fiveHourPct: number) => [
  { kind: 'five_hour', percentUsed: fiveHourPct, resetsAt: new Date(NOW + 3 * HOUR).toISOString() },
  { kind: 'seven_day', percentUsed: 7, resetsAt: new Date(NOW + 4 * 24 * HOUR).toISOString() },
]

test('the pane draws usage and the context breakdown in both apps', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: 'Plan usage' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^ +52%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^System prompt/ })).toBeDefined()
    // The breakdown's window (as the app shows it), not the measured 1M.
    expect(await ui.find({ type: 'Text', text: '  146k / 400k' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '37%' })).toBeDefined()
    // The desktop draws the bar as an SVG; the terminal as glyphs.
    // The desktop draws the plan and context bars as SVG in the app's colours; the terminal as glyphs.
    const bars = await ui.findAll({ type: 'Svg' })
    expect(bars.length).toBe(surface === 'desktop' ? 3 : 0)
    if (surface === 'desktop') {
      // Messages is the largest used category, so it takes the app's first colour.
      expect(bars[2]?.props.source).toContain('fill="#338ced"')
      const first = (await ui.findAll({ type: 'Text', text: /^■ $/ }))[0]
      expect(first?.props.color).toBe('#338ced')
    }
    expect(await ui.find({ key: 'exact' })).toBeDefined()
    // Open the memory-file list, check it, and close it again for the next app.
    await ui.press({ key: 'toggle-files' })
    expect(await ui.find({ type: 'Text', text: /AGENTS\.md/ })).toBeDefined()
    await ui.press({ key: 'toggle-files' })
    await ui.unmount()
  }
})

test('the band draws the usage rows in the terminal', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^ +52%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^5h $/ })).toBeDefined()
  await ui.unmount()
})

test('a fast recent pace shows full-in time and saves samples', async ($, on) => {
  const store = new Map<string, unknown>()
  const id = 'rl:main:five_hour:' + Math.round((NOW + 3 * HOUR) / HOUR)
  // 40 minutes ago the window stood at 30%; now it is 52%: 33%/h.
  store.set(id, [[NOW - 40 * 60_000, 30]])
  stubs(on, store, limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /now 3\d%\/h/})).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^full in / })).toBeDefined()
  expect((store.get(id) as unknown[]).length).toBe(2)
  await ui.unmount()
})

test('/burn prints each window with its rate, ending, and a verdict', async ($, on) => {
  const store = new Map<string, unknown>()
  // 40 minutes ago the window stood at 30%; now it is 52%: fast enough to fill before the reset.
  store.set('rl:main:five_hour:' + Math.round((NOW + 3 * HOUR) / HOUR), [[NOW - 40 * 60_000, 30]])
  stubs(on, store, limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const out: any = await ($ as any).command.run({ command: 'burn', args: '' })
  expect(out.isTextDisplayOnly).toBe(true)
  expect(out.text).toMatch(/^Plan usage \(Max 5x\)\n5h: 52% · now 3\d%\/h · budget 16%\/h · full in \S+ · resets in 3h00m/)
  expect(out.text).toMatch(/\nWeek: 7% · /)
  expect(out.text).toMatch(/\nSlow down: at this pace the 5h window runs out in \S+, before it resets\.$/)
})

test('/burn says on pace when every window ends under 90%', async ($, on) => {
  stubs(on, new Map(), [{ kind: 'seven_day', percentUsed: 5, resetsAt: new Date(NOW + 166 * HOUR).toISOString() }])
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const out: any = await ($ as any).command.run({ command: 'burn', args: '' })
  expect(out.text).toMatch(/\nOn pace: every window ends under 90%\.$/)
})

test('before any reading the band says it is waiting', async ($, on) => {
  stubs(on, new Map(), [])
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /waiting for the first response/ })).toBeDefined()
  await ui.unmount()
})

test('the pane names the plan and shows the budget left per hour', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'Plan usage' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Max 5x' })).toBeDefined()
  // 48% left over the 3 hours to the reset: 16%/h.
  expect(await ui.find({ type: 'Text', text: /budget 16%\/h/ })).toBeDefined()
  await ui.unmount()
})

test('a young weekly window does not project its first hours across the week', async ($, on) => {
  // 5% used two hours into the week: a straight line says 420%, but the
  // average divides by at least a day, so the week ends near 40%.
  stubs(on, new Map(), [{ kind: 'seven_day', percentUsed: 5, resetsAt: new Date(NOW + 166 * HOUR).toISOString() }])
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^ends near 40%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^full in / })).toBeUndefined()
  await ui.unmount()
})

test('a window that started over mid-way (a plan upgrade) ignores the old count', async ($, on) => {
  const store = new Map<string, unknown>()
  const reset = NOW + 3 * HOUR
  const id = 'rl:main:seven_day:' + Math.round(reset / HOUR)
  // 95% a day ago on the old plan, 0% after the upgrade two hours ago, 1% now.
  store.set(id, [[NOW - 26 * HOUR, 90], [NOW - 20 * HOUR, 95], [NOW - 2 * HOUR, 0]])
  stubs(on, store, [{ kind: 'seven_day', percentUsed: 1, resetsAt: new Date(reset).toISOString() }])
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // Only two hours since the drop: too little for a weekly recent rate, so the
  // average shows, and no budget with under a day left.
  expect(await ui.find({ type: 'Text', text: /now 0\.0%/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /budget/ })).toBeUndefined()
  await ui.unmount()
})

// Off Windows the engine resolves "C:\\x" against the plugin folder; drop everything before the drive letter.
const driveOnward = (path: string) => String(path).replace(/^.*?(?=[A-Za-z]:[\\/])/, '')

test('a live reading refreshes the saved fallback', async ($, on) => {
  const writes: Record<string, string> = {}
  stubs(on, new Map(), limits(52))
  on('fs.write', ($: any, e: any) => ((writes[driveOnward(e.path)] = e.text), { value: undefined }))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const saved = JSON.parse(writes['C:\\Users\\x\\.claude\\statusline-limits.json'] ?? '{}')
  expect(saved.five_hour).toEqual({ used_percentage: 52, resets_at: Math.round((NOW + 3 * HOUR) / 1000) })
  expect(saved.seven_day.used_percentage).toBe(7)
})

test('a lower figure is a stale reading until it lasts, then the samples start over', async ($, on) => {
  const store = new Map<string, unknown>()
  const id = 'rl:main:five_hour:' + Math.round((NOW + 3 * HOUR) / HOUR)
  store.set(id, [[NOW - 40 * 60_000, 80]])
  const clock = stubs(on, store, limits(5))
  on('session.measure', ($: any, e: any) => ({ changed: e.changed }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  // Another session's old figure: skipped.
  expect(store.get(id)).toEqual([[NOW - 40 * 60_000, 80]])
  // Still low 16 minutes later with nothing higher saved: the window started over.
  await clock.advance(16 * 60_000)
  await ($ as any).session.measure({ context: { tokens: 1, window: 2 }, rateLimits: limits(6), changed: ['rateLimits'] })
  expect(store.get(id)).toEqual([[NOW + 16 * 60_000, 6]])
})

test('a reading near the top restarts the low-figure timer', async ($, on) => {
  const store = new Map<string, unknown>()
  const id = 'rl:main:five_hour:' + Math.round((NOW + 3 * HOUR) / HOUR)
  store.set(id, [[NOW - 40 * 60_000, 80]])
  const clock = stubs(on, store, limits(5))
  on('session.measure', ($: any, e: any) => ({ changed: e.changed }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const measure = (p: number) => ($ as any).session.measure({ context: { tokens: 1, window: 2 }, rateLimits: limits(p), changed: ['rateLimits'] })
  // 10 minutes later a figure near the top (not saved), then 10 more minutes of a low one:
  // the low figure has lasted only 10 minutes since the near-top reading.
  await clock.advance(10 * 60_000)
  await measure(79)
  await clock.advance(10 * 60_000)
  await measure(5)
  expect(store.get(id)).toEqual([[NOW - 40 * 60_000, 80]])
})

test('a burst fades toward the usual pace instead of running on to the reset', async ($, on) => {
  const store = new Map<string, unknown>()
  const reset = NOW + 3 * HOUR
  const id = 'rl:main:five_hour:' + Math.round(reset / HOUR)
  // Past windows ended near 20% (4%/h). This one idled at 10% for over an
  // hour, then jumped 10 points in the last 10 minutes: 60%/h right now. Run
  // on for 3 hours that fills the window; fading over about an hour, it ends
  // near 50%.
  store.set('win:main', Array.from({ length: 10 }, (_, i) => ({ r: 1000 + i * 5, p: 20, d5: 20, dw: 2 })))
  store.set(id, [[NOW - 2 * HOUR, 0], [NOW - 100 * 60_000, 10], [NOW - 10 * 60_000, 10], [NOW, 20]])
  stubs(on, store, limits(20))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const end = await ui.find({ type: 'Text', text: /^ends near \d+%$/ })
  expect(end).toBeDefined()
  const pct = Number(/(\d+)%/.exec(JSON.stringify(end))![1])
  expect(pct).toBeGreaterThan(35)
  expect(pct).toBeLessThan(65)
  await ui.unmount()
})

test("another plugin's band rows are stacked with the usage rows by the engine", async ($, on) => {
  // Another plugin drawing a line in the band: the engine asks each plugin
  // separately, so both trees show and neither hides the other.
  stubs(on, new Map(), limits(52), { type: 'Text', props: {}, children: ['a line'] })
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'a line' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^ +52%$/ })).toBeDefined()
  await ui.unmount()
})

// A model request whose response reports this usage, through the turn.step stream.
function stepStub(on: any, usage: Record<string, number>, model = 'claude-opus-5-5') {
  on('turn.step', async function* (_$: any, e: any): AsyncGenerator<any, any> {
    yield { kind: 'stop', stopReason: 'end_turn', usage: { ...usage, model } }
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: { ...usage, model } }
  })
}

async function step($: any, agentId?: string) {
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId })) {
    // drain the stream
  }
}

test('finished 5h windows are recorded with the figure they ended at', async ($, on) => {
  const store = new Map<string, unknown>()
  for (const hoursAgo of [20, 15]) {
    const reset = NOW - hoursAgo * HOUR
    store.set('rl:main:five_hour:' + Math.round(reset / HOUR), [[reset - 4 * HOUR, 5], [reset - 10 * 60_000, 55]])
  }
  stubs(on, store, limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const saved = store.get('win:main') as any[]
  expect(saved).toEqual([
    { r: Math.round((NOW - 20 * HOUR) / HOUR), p: 55 },
    { r: Math.round((NOW - 15 * HOUR) / HOUR), p: 55 },
  ])
})

test('every response adds its tokens and the measured cost to this session’s hours', async ($, on) => {
  const store = new Map<string, unknown>()
  stubs(on, store, limits(52))
  on('session.id', () => ({ value: 'sess-1' }))
  on('turn.complete', () => ({ text: 'ok' }))
  on('session.measure', ($: any, e: any) => ({ changed: e.changed }))
  stepStub(on, { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 8_500 })
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  await step($)
  await step($, 'agent-1')
  await ($ as any).session.measure({ context: { tokens: 1, window: 2 }, rateLimits: [], cost: { usd: 1.5 }, changed: ['cost'] })
  await ($ as any).turn.complete({ turnId: 't', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' })

  const rec = store.get('tok:main:sess-1') as any
  const bucket = rec.h[String(Math.floor(NOW / HOUR))]
  // Main loop and subagent alike, by model: input, output, cache read, cache write, calls.
  expect(bucket.m['opus-5-5']).toEqual([2_000, 1_000, 180_000, 17_000, 2])
  expect(bucket.usd).toBe(1.5)
  // The Usage stats view is gone; the log only feeds the forecast.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'Usage stats' })).toBeUndefined()
  await ui.unmount()
})

test('a quiet session’s hours are merged into the account’s and its key removed', async ($, on) => {
  const store = new Map<string, unknown>()
  const hour = String(Math.floor((NOW - 8 * HOUR) / HOUR))
  store.set('tok:main:old', { last: NOW - 7 * HOUR, usdSeen: 3, h: { [hour]: { usd: 3, m: { 'haiku-5-5': [10, 20, 30, 40, 2] } } } })
  store.set('tok:main:busy', { last: NOW - 10 * 60_000, usdSeen: 1, h: { [hour]: { usd: 1, m: { 'haiku-5-5': [1, 1, 1, 1, 1] } } } })
  store.set('tok:.claude-work:other', { last: NOW - 9 * HOUR, usdSeen: 2, h: {} })
  stubs(on, store, limits(52))
  on('session.id', () => ({ value: 'sess-3' }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  expect(store.has('tok:main:old')).toBe(false)
  expect(store.has('tok:main:busy')).toBe(true)
  // Another account's sessions are that account's to merge.
  expect(store.has('tok:.claude-work:other')).toBe(true)
  expect((store.get('toks:main') as any)[hour].m['haiku-5-5']).toEqual([10, 20, 30, 40, 2])
  expect(store.has('merge')).toBe(false)
})

test('hours the user usually sleeps add almost nothing to the forecast', async ($, on) => {
  const store = new Map<string, unknown>()
  const id = 'rl:main:five_hour:' + Math.round((NOW + 3 * HOUR) / HOUR)
  // The same fast pace that fills the window in the test above, but for two
  // weeks, on the other account, the next 8 hours of the day have been idle.
  store.set(id, [[NOW - 40 * 60_000, 30]])
  const hours: Record<number, { usd: number; m: object }> = {}
  const nowHour = Math.floor(NOW / HOUR)
  for (let k = 1; k <= 14 * 24; k++) if ((24 - (k % 24)) % 24 >= 8) hours[nowHour - k] = { usd: 5, m: {} }
  store.set('toks:.claude-work', hours)
  stubs(on, store, limits(52))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^full in / })).toBeUndefined()
  const end = await ui.find({ type: 'Text', text: /^ends near \d+%$/ })
  expect(end).toBeDefined()
  expect(Number(/(\d+)%/.exec(JSON.stringify(end))![1])).toBeLessThan(70)
  await ui.unmount()
})

test('the context is re-read after a main-loop response, at most every 10 seconds, not after a subagent’s', async ($, on) => {
  const clock = stubs(on, new Map(), limits(52))
  let reads = 0
  let tokens = 100_000
  onUsage = (e) => {
    if (e.breakdown !== 'summary') return null
    reads++
    return { context: { tokens, window: 1_000_000, percent: tokens / 10_000, breakdown }, rateLimits: [] }
  }
  on('turn.step', async function* (_$: any, e: any): AsyncGenerator<any, any> {
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: { model: 'claude-opus-5-5' } }
  })
  const step = async (agentId?: string) => {
    for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId })) {
      // drain the stream
    }
  }
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const atStart = reads
  await step('agent-1')
  expect(reads).toBe(atStart)
  await step()
  expect(reads).toBe(atStart + 1)
  await step()
  expect(reads).toBe(atStart + 1)
  tokens = 200_000
  await clock.advance(11_000)
  await step()
  expect(reads).toBe(atStart + 2)
  onUsage = null
})

test('the band keeps the usage rows while the side pane is open', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The pane is the extra view: plan usage and the context breakdown, no stats.
  expect(await pane.find({ type: 'Text', text: 'Plan usage' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Usage stats' })).toBeUndefined()
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /^ +52%$/ })).toBeDefined()
  expect(await band.find({ key: 'details' })).toBeDefined()
  await band.unmount()
  await pane.unmount()
})

test('the Desktop band keeps one row per window at a width that stacks the terminal’s', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const props = { ...BAND.props, bodyColumns: 90 }
  const desktop = await $.ui.mount({ ...BAND, props, surface: 'desktop' })
  expect(await desktop.find({ type: 'Text', text: /^ +52%$/ })).toBeDefined()
  expect(await desktop.find({ key: 'stacked-five_hour' })).toBeUndefined()
  await desktop.unmount()
  const terminal = await $.ui.mount({ ...BAND, props, surface: 'terminal' })
  expect(await terminal.find({ key: 'stacked-five_hour' })).toBeDefined()
  await terminal.unmount()
})

test('Exact count shows Counting…, ignores a second request, and says why a count failed', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  let counts = 0
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  onUsage = async (e) => {
    if (e.breakdown !== 'full') return null
    counts++
    await gate
    throw new Error('count refused')
  }
  const first = ui.press({ key: 'exact' })
  await new Promise((r) => setTimeout(r, 20))
  expect(await ui.find({ type: 'Text', text: 'Counting…' })).toBeDefined()
  expect(await ui.find({ key: 'exact' })).toBeUndefined()
  release()
  await first
  expect(counts).toBe(1)
  expect(await ui.find({ type: 'Text', text: 'Counting…' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^Count failed: / }))?.text).toMatch(/^Count failed: .+/)
  expect(await ui.find({ key: 'exact' })).toBeDefined()
  // Trying again clears the message and counts for real.
  onUsage = null
  await ui.press({ key: 'exact' })
  expect(await ui.find({ type: 'Text', text: /^Count failed/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'counted by the API' })).toBeDefined()
  await ui.unmount()
})

test('the band’s Details button opens the side pane and leaves the closed setting alone', async ($, on) => {
  const store = new Map<string, unknown>([['paneHidden', true]])
  const opened: string[] = []
  stubs(on, store, limits(52), undefined, opened)
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  expect(opened).toEqual([])
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'details' })
  expect(opened).toEqual(['usage-context'])
  expect(store.get('paneHidden')).toBe(true)
  await band.unmount()
})

test('the desktop band shows context as a dial whose tooltip lists what fills it; the terminal as text', async ($, on) => {
  stubs(on, new Map(), limits(52))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const dials = (await desktop.findAll({ type: 'Svg' })).filter((s: any) => s.props.alt.startsWith('Context'))
  expect(dials.length).toBe(1)
  expect(dials[0]?.props.isInteractive).toBe(true)
  expect(dials[0]?.props.source).toContain('<title>Context 37%  (146k / 400k)')
  expect(dials[0]?.props.source).toMatch(/Messages +\d/)
  await desktop.unmount()
  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await terminal.find({ type: 'Text', text: 'context ' })).toBeDefined()
  await terminal.unmount()
})

// Linux: no USERPROFILE, forward slashes; CLAUDE_CONFIG_DIR gets the same treatment.
for (const [name, vars, limitsPath] of [
  ['HOME', { HOME: '/home/x' }, '/home/x/.claude/statusline-limits.json'],
  ['CLAUDE_CONFIG_DIR', { HOME: '/home/x', CLAUDE_CONFIG_DIR: '/home/x/.claude-two/' }, '/home/x/.claude-two/statusline-limits.json'],
] as const) {
  test(`with only ${name} set (Linux), the plan is read and the fallback saved under / paths`, async ($, on) => {
    env = vars
    try {
      readPaths.length = 0
      const writes: Record<string, string> = {}
      stubs(on, new Map(), limits(52))
      on('fs.write', ($: any, e: any) => ((writes[e.path] = e.text), { value: undefined }))
      await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
      const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
      expect(await ui.find({ type: 'Text', text: 'Max 5x' })).toBeDefined()
      await ui.unmount()
      // The test engine runs on Windows and rewrites a POSIX path to C:\..., so compare modulo that.
      const posix = (p: string) => p.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
      expect(readPaths.map(posix).filter(p => p.endsWith('/.claude.json'))).toEqual([vars.CLAUDE_CONFIG_DIR ? '/home/x/.claude-two/.claude.json' : '/home/x/.claude.json'])
      expect(Object.keys(writes).map(posix)).toEqual([limitsPath])
    } finally {
      env = null
    }
  })
}
