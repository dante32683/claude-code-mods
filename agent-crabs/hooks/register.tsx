// agent-crabs: above the prompt, one animated Clawd per running subagent and what it
//   is doing now (reading, searching, editing, running a command, on the web). The crab
//   throws confetti when its subagent finishes and goes gray under a rain cloud if it
//   fails; finished rows leave after 20 s, fading a second, then collapsing to one line
//   a second, so the rows below don't jump. Activity comes from the subagents' own tool
//   calls; whether one is still running comes from $.agent.list(), so a missed end event
//   never leaves a row stuck. /crabs-demo plays every animation with two pretend crabs.
//
//   Each pose is an interactive Svg, which draws in its own frame. Changing a frame's
//   source flashes it blank while it reloads, so a new pose loads hidden beside the one
//   showing and takes over after WARM_MS. Only those two are mounted, because the app
//   refuses a drawing over 100,000 characters.
//   A new crab's first pose warms the same way, with its first frame drawn as a plain
//   image Svg (no frame to load) until then, so the crab shows the moment its row does.
//
//   The desktop app draws each pose as an interactive Svg (SMIL runs only
//   there); the terminal gets a glyph crab. Three rows show (the oldest running, so
//   they stay put), then one "+N" chip whose hover lists the rest (the terminal lists
//   them in text). Claude runs use Clawd, and Codex runs get a green pulsing mark.
//   Each row names its runner. Credits: the idea and event
//   wiring come from hamzafer's agent-radar (MIT); the crab's shape from
//   Codrops' reverse-engineered official mascot (2026-05-05).
//
//   Headless runs get crabs too: a background Bash call that launches `claude ... -p`
//   or `codex exec`, labeled by the
//   call's description. The engine's task notification ends the row (a prompt.submit
//   whose origin is `task-notification`) or a TaskStop call does, and each Stop's list of in-flight background
//   tasks ends any row whose task is gone, in case a notification never came. Activity
//   comes from the run's transcript: the new .jsonl that appears in
//   ~/.claude/projects/<slug of its folder> or in a Codex home's sessions/YYYY/MM/DD
//   within DISCOVER_MS, followed by one `tail -F` child per run (no polling, no full
//   reads). The folder comes from a `cd` before the launch or Codex's `-C`; when it
//   can't be told, or `tail` is missing, the row is a plain 'run' crab with its time.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, ProcessSpawnResult, Register, Timer } from 'claude-code'

import type { Account, Activity, Crab, RunKind } from '../types'
import { claudeLine, codexLine, describe, parseLaunch, projectSlug, sameDir, taskEnds } from './headless'
import type { Step } from './headless'
import { BODY, crabGlyph, crabStill, crabSvg, markSvg, tintOf } from './sprite'

export { describe } from './headless'

const SHOW_DONE_MS = 20_000
const EXIT_MS = 2_000 // a finished row's exit: half fading, half collapsed (the tick is 1 s)
const WARM_MS = 900 // a new pose loads hidden this long before it shows
const DEMO_STEP_MS = 3_000
const REST_MS = 2_500 // with no tool running this long, the subagent is thinking again
const ROWS = 3 // rows shown; the rest collapse into the "+N" chip
const CHIP_GRAY = '#8A8A8A' // 3:1 or better on both a dark (#262624) and a white background
const TAG_WIDTH = 6 // the longest runner name, so labels line up
const KEEP = 20
const LIVE = new Set(['pending', 'running', 'waiting'])
const DISCOVER_MS = 60_000 // a headless run's transcript must appear this soon to be followed
const MAX_LINE = 4 * 1024 * 1024 // a transcript line longer than this is dropped, not held
export const ACTIVITIES: Activity[] = ['think', 'read', 'search', 'edit', 'run', 'web', 'done', 'failed']
const drawings = (draw: (activity: Activity) => string) =>
  Object.fromEntries(ACTIVITIES.map(activity => [activity, draw(activity)])) as Record<Activity, string>
const SVGS = drawings(crabSvg)
const STILLS = drawings(crabStill)
// A Codex run's mark has one drawing per state: running, done, failed.
const MARKS = Object.fromEntries(ACTIVITIES.map(a => [a, markSvg(a)])) as Record<Activity, string>

// A pose's drawing for the crab's account: Clawd in its color, or the Codex mark.
export const poseSvg = (c: Pick<Crab, 'account'>, a: Activity) => (c.account === 'codex' ? MARKS[a] : SVGS[a])
const stillSvg = (c: Pick<Crab, 'account'>, a: Activity) => (c.account === 'codex' ? MARKS[a] : STILLS[a])

// At most ROWS crabs show, the oldest started first so they stay put as others come
// and go; the rest are hidden behind the chip. The shown ones keep the list's order.
export function capCrabs<T extends Pick<Crab, 'startedAt'>>(list: T[]): { shown: T[]; hidden: T[] } {
  const oldest = new Set([...list].sort((a, b) => a.startedAt - b.startedAt).slice(0, ROWS))
  return { shown: list.filter(c => oldest.has(c)), hidden: list.filter(c => !oldest.has(c)) }
}

// A new activity; its pose shows once it has loaded (see tick).
export function setActivity(c: Crab, activity: Activity, at: number): Crab {
  return activity === c.activity ? c : { ...c, activity, changedAt: at }
}

const crabs = atom({ plugin: 'agent-crabs', key: 'crabs' } as const, [] as Crab[])
const now = atom({ plugin: 'agent-crabs', key: 'now' } as const, 0)

// Per headless crab: the transcript files its folders held at launch (a reload loses
// them, and that crab then keeps its plain row), and the `tail` child following its
// transcript, which finish() ends.
const before = new Map<string, Set<string>>()
const tails = new Map<string, { return: (value: ProcessSpawnResult) => Promise<unknown> }>()

export const register: Register = on => {
  let timers: Timer[] = []

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    for (const t of timers) t.cancel()
    // One tick a second while a row shows: elapsed times, the glyph crab's steps, and a
    // check against the engine's own agent list.
    timers = [$.clock.every(1000, () => void tick($).catch(() => {}))]
    await $.command.register({ name: 'crabs-demo', description: 'Play every agent-crabs animation with two pretend runs' }).catch(() => {})
    return r
  })

  on('command.run', { command: 'crabs-demo' }, async $ => {
    const t = Date.now()
    const demo = (n: number, offset: number, account: Account): Crab => ({ id: `demo-${n}-${t}`, label: `Demo crab ${n}`, account, activity: 'think', shown: 'think', changedAt: t, detail: 'demo: think', tools: 0, startedAt: t - offset })
    await update($, crabs, list => [demo(1, 0, 'claude'), demo(2, DEMO_STEP_MS / 2, 'codex'), ...list].slice(0, KEEP))
    await update($, now, () => t)
    return { text: `Two pretend runs (Claude and Codex) play each animation for ${DEMO_STEP_MS / 1000} s.` }
  })

  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (r.agentId) {
      const crab: Crab = {
        id: r.agentId,
        label: e.description || e.subagentType || 'subagent',
        account: 'claude',
        activity: 'think',
        shown: 'think',
        changedAt: Date.now(),
        detail: 'starting',
        tools: 0,
        startedAt: Date.now(),
      }
      await update($, crabs, list => [crab, ...list.filter(c => c.id !== crab.id)].slice(0, KEEP)).catch(() => {})
    }
    return r
  })

  // A background `claude -p` or `codex exec` gets a crab of its own (see the header).
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const r = await next(e)
    const taskId = (r as { result?: { backgroundTaskId?: unknown } }).result?.backgroundTaskId
    if (typeof taskId === 'string') await startRun($, taskId, e.command, e.description).catch(() => {})
    return r
  })

  // TaskStop sends no task notification, so without this a stopped run would
  // show as running until the turn's Stop.
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const r = await next(e)
    const taskId = (e as { task_id?: unknown }).task_id
    if (typeof taskId === 'string') await finish($, `run-${taskId}`, true, 'stopped').catch(() => {})
    return r
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification') {
      for (const end of taskEnds(e.text)) await finish($, `run-${end.taskId}`, end.failed, end.detail).catch(() => {})
    }
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    const live = e.background_tasks
    if (Array.isArray(live)) {
      const ids = new Set(live.map(t => t.id))
      const list = await read($, crabs).catch(() => [] as Crab[])
      for (const c of list) if (c.run && !c.endedAt && !ids.has(c.run.taskId)) await finish($, c.id, false).catch(() => {})
    }
    return next(e)
  })

  // A subagent's tool call sets what its crab is doing; the main loop's calls pass by.
  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (!id) return next(e)
    const { activity, detail } = describe(e as unknown as Record<string, unknown>)
    // Drawing must never fail a tool call, so these updates swallow their errors.
    await update($, crabs, list =>
      list.map(c =>
        c.id === id && !c.endedAt
          ? { ...setActivity(c, activity, Date.now()), detail, tools: c.tools + 1, busy: (c.busy ?? 0) + 1, lastToolAt: Date.now() }
          : c,
      ),
    ).catch(() => {})
    try {
      return await next(e)
    } finally {
      await update($, crabs, list =>
        list.map(c => (c.id === id ? { ...c, busy: Math.max(0, (c.busy ?? 1) - 1), lastToolAt: Date.now() } : c)),
      ).catch(() => {})
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) await finish($, e.agentId, e.reason === 'error' || e.reason === 'aborted')
    return r
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e)
    const at = await read($, now) // subscribes the band to the tick
    const live = (await read($, crabs)).filter(c => isShown(c, at || Date.now()))
    if (e.props.hasSurvey || live.length === 0) return rest
    const { shown, hidden } = capCrabs(live)
    const isDesktop = e.surface !== 'terminal'
    const els = $.ui.resolve(e)
    const { Box, Text } = els
    const Svg = 'Svg' in els ? els.Svg : undefined
    const frame = Math.floor((at || Date.now()) / 1000)
    const rows = shown.map(c => {
      const leaving = exitStage(c, at || Date.now())
      return (
      <Box key={`crab-${c.id}`} flexDirection="row" alignItems="center" gap={1}>
        {leaving === 2 ? null : isDesktop && Svg ? (
          <Box key={`art-${c.id}`} width={6} height={2}>
            {warming(c, at) && (
              <Box key="still">
                <Svg key="still" source={stillSvg(c, c.shown)} alt={`${c.account} ${c.shown} still`} width={48} height={28} />
              </Box>
            )}
            {[...new Set([c.shown, c.activity])].map(a => (
              <Box key={`pose-${a}`} display={a === c.shown && !warming(c, at) ? 'flex' : 'none'}>
                <Svg key={`sprite-${a}`} source={poseSvg(c, a)} alt={`${c.account} ${a}`} width={48} height={28} isInteractive />
              </Box>
            ))}
          </Box>
        ) : (
          <Text color={c.activity === 'failed' ? 'gray' : BODY[tintOf(c.account)]} dimColor={leaving > 0}>{crabGlyph(c.activity, frame, c.account)}</Text>
        )}
        <Text wrap="truncate-end">
          <Text dimColor>{`${c.account.padEnd(TAG_WIDTH)} `}</Text>
          <Text bold dimColor={c.activity === 'failed' || leaving > 0}>{c.label}</Text>
          <Text dimColor>{`  ${c.detail} · ${elapsed(c, at)}${c.tools ? ` · ${c.tools} tool${c.tools === 1 ? '' : 's'}` : ''}`}</Text>
        </Text>
      </Box>
      )
    })
    const mine = (
      <Box key="agent-crabs" flexDirection="column" paddingX={1}>
        {rows}
        {hidden.length > 0 &&
          (isDesktop && Svg ? (
            <Box key="more" height={1}>
              <Svg key={`more-${hidden.length}`} source={chipSvg(hidden.length, hiddenList(hidden, at))} alt={`${hidden.length} more: ${hidden.map(c => c.account).join(', ')}`} width={CHIP_W} height={CHIP_H} isInteractive />
            </Box>
          ) : (
            <Text dimColor wrap="truncate-end">{`  +${hidden.length} more: ${hidden.map(c => `${c.account} ${c.label}`).join(', ')}`}</Text>
          ))}
      </Box>
    )
    return rest ? (
      <Box flexDirection="column">
        {mine}
        {rest}
      </Box>
    ) : (
      mine
    )
  })
}

const CHIP_W = 32
const CHIP_H = 14

// The "+N" chip: a small outlined pill. Its hover tooltip (`<title>`) lists the hidden
// agents, one line each, like the rows.
export function chipSvg(count: number, tooltip: string) {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CHIP_W} ${CHIP_H}"><title>${esc(tooltip)}</title>` +
    `<rect x="1" y="1" width="${CHIP_W - 2}" height="${CHIP_H - 2}" rx="6" fill="none" stroke="${CHIP_GRAY}"/>` +
    `<text x="${CHIP_W / 2}" y="10" text-anchor="middle" font-family="system-ui, sans-serif" font-size="9" font-weight="600" fill="${CHIP_GRAY}">+${count}</text></svg>`
  )
}

// One line per hidden agent, in the rows' own wording.
export function hiddenList(hidden: Crab[], at: number) {
  return hidden.map(c => `${c.account} · ${c.label} · ${c.detail} · ${elapsed(c, at)}`).join('\n')
}

async function tick($: EngineInterface) {
  const list = await read($, crabs)
  const t = Date.now()
  if (!list.some(c => isShown(c, t - 2_000))) {
    if (list.length) await update($, crabs, () => []) // all gone: stop redrawing
    return
  }
  // A running crab whose agent the engine no longer lists as live has ended.
  if (list.some(c => !c.endedAt)) {
    const agents = await $.agent.list().catch(() => null)
    if (agents) {
      const status = new Map(agents.map(a => [a.id, a.status]))
      for (const c of list) {
        const s = status.get(c.id)
        if (!c.endedAt && s !== undefined && !LIVE.has(s)) await finish($, c.id, s !== 'completed' && s !== 'idle')
      }
    }
  }
  // Pretend crabs step through every animation, then the first finishes and the second fails.
  if (list.some(c => c.id.startsWith('demo-') && !c.endedAt)) {
    await update($, crabs, all => all.map(c => (c.id.startsWith('demo-') && !c.endedAt ? demoStep(c, t) : c)))
  }
  // A headless run's transcript, once it appears, is followed for its activity.
  for (const c of list) {
    if (c.run && !c.endedAt && !c.run.path && t < c.run.until && before.has(c.id)) await discover($, c, list).catch(() => {})
  }
  // A subagent with no tool running for a while is thinking about its next step.
  if (list.some(c => settle(c, t) !== c)) await update($, crabs, all => all.map(c => settle(c, t)))
  // A pose that has had time to load takes over from the one showing.
  if (list.some(c => c.activity !== c.shown)) {
    await update($, crabs, all => all.map(c => (c.activity !== c.shown && t - c.changedAt >= WARM_MS ? { ...c, shown: c.activity } : c)))
  }
  await update($, now, () => t)
}

export function demoStep(c: Crab, at: number): Crab {
  const i = Math.floor((at - c.startedAt) / DEMO_STEP_MS)
  const steps = ACTIVITIES.slice(0, 6)
  if (i < steps.length) {
    const activity = steps[i]!
    return activity === c.activity ? c : { ...setActivity(c, activity, at), detail: `demo: ${activity}`, tools: i }
  }
  const failed = c.label.endsWith('2')
  return { ...setActivity(c, failed ? 'failed' : 'done', at), detail: failed ? 'stopped' : 'done', endedAt: at }
}

export function settle(c: Crab, t: number): Crab {
  if (c.endedAt || c.busy || c.activity === 'think' || c.id.startsWith('demo-')) return c
  return t - (c.lastToolAt ?? c.changedAt) >= REST_MS ? setActivity(c, 'think', t) : c
}

async function finish($: EngineInterface, id: string, failed: boolean, detail = failed ? 'stopped' : 'done') {
  before.delete(id)
  void tails.get(id)?.return({ code: null, signal: null }).catch(() => {})
  await update($, crabs, list =>
    list.map(c =>
      c.id === id && !c.endedAt ? { ...setActivity(c, failed ? 'failed' : 'done', Date.now()), detail, endedAt: Date.now() } : c,
    ),
  )
}

async function startRun($: EngineInterface, taskId: string, command: string, description?: string) {
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').replace(/\\/g, '/')
  const launch = parseLaunch(command, await $.session.cwd(), home)
  if (!launch) return
  const t = Date.now()
  let dirs: string[] = []
  if (launch.cwd !== undefined) {
    dirs = launch.kind === 'claude' ? [`${home}/.claude/projects/${projectSlug(launch.cwd)}`] : await codexDirs($, home, t)
  }
  const id = `run-${taskId}`
  const held = await Promise.all(dirs.map(async d => (await $.fs.list(d).catch(() => [])).map(f => `${d}/${f.name}`)))
  before.set(id, new Set(held.flat()))
  const crab: Crab = {
    id,
    label: description || (launch.kind === 'claude' ? 'claude -p' : 'codex exec'),
    account: launch.kind,
    activity: 'run',
    shown: 'run',
    changedAt: t,
    detail: launch.kind === 'claude' ? 'claude -p run' : 'codex run',
    tools: 0,
    startedAt: t,
    busy: 1, // a plain 'run' crab until its transcript shows what it is doing
    run: { kind: launch.kind, taskId, dirs, verify: launch.kind === 'codex' && launch.isNamed ? launch.cwd : undefined, until: t + DISCOVER_MS },
  }
  await update($, crabs, list => [crab, ...list.filter(c => c.id !== id)].slice(0, KEEP))
}

// Codex keeps a run's rollout under the local
// date it started; the UTC date is listed too in case the engine's clock reads UTC.
async function codexDirs($: EngineInterface, home: string, t: number) {
  const configDir = (await $.env.get('CODEX_HOME').catch(() => undefined)) || `${home}/.codex`
  const d = new Date(t)
  const pad = (n: number) => String(n).padStart(2, '0')
  const days = new Set([
    `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
    `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`,
  ])
  return [...days].map(day => `${configDir.replace(/[\\/]+$/, '')}/sessions/${day}`)
}

// The first transcript that is new since launch and not another crab's becomes this
// crab's, and a `tail` child starts following it.
async function discover($: EngineInterface, c: Crab, list: Crab[]) {
  const run = c.run!
  const seen = before.get(c.id)!
  const claimed = new Set(list.map(x => x.run?.path))
  for (const dir of run.dirs) {
    for (const f of await $.fs.list(dir).catch(() => [])) {
      const path = `${dir}/${f.name}`
      if (f.kind !== 'file' || !f.name.endsWith('.jsonl') || seen.has(path) || claimed.has(path)) continue
      if (run.kind === 'codex' && !f.name.startsWith('rollout-')) continue
      if (run.verify) {
        const head = await firstLine($, path)
        if (head === undefined) continue // not written yet: look again next tick
        if (!sameDir(String(parseHead(head)?.payload?.cwd ?? ''), run.verify)) {
          seen.add(path)
          continue
        }
      }
      await update($, crabs, all =>
        all.map(x => (x.id === c.id && x.run ? { ...x, busy: 0, lastToolAt: Date.now(), detail: 'thinking', run: { ...x.run, path } } : x)),
      )
      void follow($, c.id, path, run.kind)
      return
    }
  }
}

// A rollout's first line, its session_meta, read once while the file is still small.
async function firstLine($: EngineInterface, path: string) {
  const text = await $.fs.read(path).catch(() => '')
  const end = text.indexOf('\n')
  return end < 0 ? undefined : text.slice(0, end)
}

function parseHead(line: string): { payload?: { cwd?: unknown } } | undefined {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

async function follow($: EngineInterface, id: string, path: string, kind: RunKind) {
  const parse = kind === 'claude' ? claudeLine : codexLine
  let rest = ''
  try {
    const stream = $.process.spawn({ argv: ['tail', '-n', '+1', '-F', path] })
    tails.set(id, stream)
    for await (const piece of stream) {
      if (piece.stream !== 'stdout') continue
      const lines = (rest + piece.text).split('\n')
      rest = lines.pop() ?? ''
      if (rest.length > MAX_LINE) rest = ''
      const steps = lines.flatMap(parse)
      if (steps.length) await update($, crabs, all => all.map(c => (c.id === id ? applySteps(c, steps, Date.now()) : c)))
    }
  } catch {
    // No `tail`, or it was ended: the crab keeps the activity it last showed.
  } finally {
    tails.delete(id)
  }
}

// A headless run's tool calls, as its transcript lists them. A start marks it busy and an
// end idle, without counting, so a result line that was dropped can't hold a pose.
export function applySteps(c: Crab, steps: Step[], at: number): Crab {
  if (c.endedAt) return c
  let out = c
  for (const s of steps) {
    out = s.kind === 'start'
      ? { ...setActivity(out, s.activity, at), detail: s.detail, tools: out.tools + 1, busy: 1, lastToolAt: at }
      : { ...out, busy: 0, lastToolAt: at }
  }
  return out
}

// A new crab's first pose is still loading hidden.
export function warming(c: Pick<Crab, 'startedAt'>, at: number) {
  return (at || Date.now()) - c.startedAt < WARM_MS
}

export function isShown(c: Crab, at: number) {
  return !c.endedAt || at - c.endedAt < SHOW_DONE_MS + EXIT_MS
}

// How far a finished row is into leaving: 0 not yet, 1 fading, 2 collapsed to one line.
export function exitStage(c: Pick<Crab, 'endedAt'>, at: number): 0 | 1 | 2 {
  const late = c.endedAt ? at - c.endedAt - SHOW_DONE_MS : -1
  return late < 0 ? 0 : late < EXIT_MS / 2 ? 1 : 2
}

export function elapsed(c: Pick<Crab, 'startedAt' | 'endedAt'>, at: number) {
  const s = Math.max(0, Math.round(((c.endedAt ?? (at || Date.now())) - c.startedAt) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}
