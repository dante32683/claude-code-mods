// usage-context: plan usage and the context window, in one pane.
//
// Pane "usage-context" draws on every surface (the terminal and the Desktop
// app); the band above the prompt carries the usage rows as a fallback only
// while the pane is not placed.
//
// session.measure / turn.complete: take the plan windows (five_hour, seven_day)
//   the last response reported and save a sample per window in $.store, so the
//   recent rate survives restarts and parallel sessions.
// ui.render (Pane, AbovePrompt): draw them.
//
// The context figures (tokens, the breakdown by category) come from
// $.session.usage({ breakdown: 'summary' }), the engine's free local estimate
// (never a token-count request; 'Exact count' asks the API on demand). They are
// re-read at session start, after every main-loop model response (turn.step,
// at most every CONTEXT_REFRESH_MS) and at each turn's end. They used to be
// read only at session start and turn end, so during a long turn of tool calls
// (and after a /compact) the dial showed the previous turn's number.
//
// Under opencodex the proxy drops the rate-limit headers, so there is no live
// reading; the status line script and this mod save the last live one in
// ~/.claude/statusline-limits.json and this mod falls back to that, dimmed.
//
// turn.step / session.measure: log each response's tokens and the session's
//   API-priced cost per hour (stats.js: store layout). Only the forecast reads
//   it: it learns which hours you typically use Claude (from local logs after seven
//   days), so inactive hours weigh less in the forecast. That cut
//   the error on 5-hour windows running into sleep from 18.0 points to 14.3
//   (2026-11-09, 164 readings). The Usage stats view (totals, weekly-share and
//   per-percent figures, models, last 7 days) was removed 2026-11-15.
//
// Window records (`win:<account>` in the store: { r: reset hour, p: the 5-hour
// figure the window ended at }, 400 kept) give the forecast its usual pace.

const PANE = 'usage-context'
import * as st from './stats.js'

const HOUR = 3_600_000
const WIN_PREFIX = 'win:'
const KEEP_WINDOWS = 400
// Context is re-read after a model response at most this often.
const CONTEXT_REFRESH_MS = 10_000
// The forecast (figures) in hours. tau: how far back the "now" rate looks, an
// exponential average; burst: how long a burst at the "now" rate is expected
// to last before use settles back to the usual pace; weight: how many hours of
// the usual pace (past windows) count against this window's own average, so a
// young window's first minutes don't decide the forecast; floor: the least
// elapsed time the window's own average divides by when there is no history.
// Tuned on 26 real 5-hour windows (2026-11-02), replayed minute by minute:
// against the old two-point rate it halved the forecast's average change per
// minute, cut its largest jump from 69 points to 10 and its colour flips from
// 61 to 8, and missed the final figure by 9.8 points on average against 11.5.
// All of these count active hours (activeClock), so sleep barely uses them up.
// That cut the error on 5-hour windows running into sleep from 18.0 points to
// 14.3 (2026-11-09, 164 readings), and the overshoot from +8.0 to -2.9.
const WINDOWS = {
  five_hour: { label: '5h', length: 5 * HOUR, tau: 0.5, burst: 1, weight: 2, floor: 0.5, perHour: 1, unit: '/h' },
  seven_day: { label: 'wk', length: 7 * 24 * HOUR, tau: 12, burst: 24, weight: 24, floor: 24, perHour: 24, unit: '/day' },
}
const ORDER = ['five_hour', 'seven_day']
const MAX_SAMPLES = 300
const KEY_PREFIX = 'rl:'
const HIDDEN_KEY = 'paneHidden'
// Segment colours for the context bar; free space and the buffer are dim blocks.
const PALETTE = ['cyan', 'magenta', 'yellow', 'green', 'blue', 'red', 'white']
const LIST_MAX = 8
// The Desktop app's own context colours (sampled from its Context panel, app
// 3.6556): the four largest used categories in these, the rest grey, the
// autocompact buffer darker, free space the bare track. Plan bars use the
// first, or the app's amber and danger red as they near the limit.
const APP = { ranked: ['#338ced', '#e76624', '#00a888', '#d28e05'], other: '#959595', buffer: '#5e5e5e', track: '#2b2b2b' }
const APP_LEVEL = { success: '#338ced', warning: '#d28e05', error: '#dc3c3d' }

// Latest plan readings: { kind, percent, resetsAtMs, isCached }, in ORDER.
let readings = []
// Saved samples per window id: [[timeMs, percent], ...], oldest first.
const samples = new Map()
// The clock as of the last tick, so rendering never waits on a call.
let nowMs = 0
// The account's plan, such as "Max 5x" or "Pro", once read; percentages mean more on a bigger plan.
let planName = null
// Latest context figures: { tokens, window, percent, breakdown | null, isExact }.
let context = null
let isRefreshing = false
// An exact count is under way, and why the last one failed (null when it didn't).
let isCounting = false
let countFailure = null
// Which detail lists the pane has open.
const open = { files: false, mcp: false, agents: false, skills: false }
let isPaneOpen = false
// True once the surface has drawn the pane.
let isPanePlaced = false
// Cancel the previous refresh if the session starts again.
let timer = null
// When the context was last re-read after a model response.
let lastContextStepMs = 0
// The clock the forecast runs on, from the hours of day the user is active.
let clock = st.wallClock

// Hour log: this session's record, the merged hours and other sessions' hours
// of this account (stats.js), and the windows finished 5-hour windows ended
// at: [{ r, p }], oldest first.
let sessionId = null
let mine = { last: 0, usdSeen: 0, h: {} }
let merged = {}
const others = new Map()
let records = []
let lastFlushMs = 0
let isDirty = false
let ticks = 0

// ---- pure helpers ----

// Which account's windows these are: the CLAUDE_CONFIG_DIR folder name, or
// "main". The plugin store is shared, so two accounts whose windows reset in
// the same hour would otherwise mix their samples.
let account = 'main'

// A window's storage id: the account, the window kind and the hour its reset
// falls in (last, so loadSamples can age it out).
function windowId(kind, resetsAtMs) {
  return KEY_PREFIX + account + ':' + kind + ':' + Math.round(resetsAtMs / HOUR)
}

// Samples since the window's figure last dropped. Usage only falls when the
// window resets early, as a plan upgrade does, and older samples then belong
// to a different count. Small dips are rounding noise. save() starts a list
// over at a real restart, so this only trims lists saved before it did.
function sinceDrop(list) {
  let start = 0
  for (let i = 1; i < list.length; i++) if (list[i][1] < list[i - 1][1] - 2) start = i
  return start === 0 ? list : list.slice(start)
}

// "2h10m", "45m", "3d4h": a duration in milliseconds, two units at most.
function span(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return minutes + 'm'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h' + String(minutes % 60).padStart(2, '0') + 'm'
  return Math.floor(hours / 24) + 'd' + (hours % 24) + 'h'
}

// A rate with one decimal under 10, none above.
function rate(n) {
  return n < 10 ? n.toFixed(1) : String(Math.round(n))
}

// 1234 -> "1.2k", 1500000 -> "1.5M".
function short(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1) + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1) + 'k'
  return String(Math.round(n))
}

// The last two parts of a path, for a narrow list.
function tail(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('/')
}

// The "now" rate in %/h at `now`: an exponential average over the last few
// `tau` hours. Each rise is spread over the gap since the sample before it,
// since the figure is whole points and a point accrues over that gap; dips
// under the highest figure so far are stale readings and add nothing. It
// starts from `base` at the first sample, so a short history leans on the
// usual pace instead of zero.
function nowRate(saved, now, tau, base, time) {
  const ago = (t) => Math.max(0, time(now) - time(t))
  let r = base * Math.exp(-ago(saved[0][0]) / tau)
  let top = saved[0][1]
  for (let i = 1; i < saved.length; i++) {
    const rise = saved[i][1] - top
    if (rise <= 0) continue
    top = saved[i][1]
    const a = ago(saved[i - 1][0])
    const b = ago(saved[i][0])
    r += a > b ? (rise / (a - b)) * (Math.exp(-b / tau) - Math.exp(-a / tau)) : (rise * Math.exp(-b / tau)) / tau
  }
  return r
}

// The usual pace in % per active hour from this account's past windows, or
// null without them: for the 5-hour window, the average end of the last 30
// finished ones; for the week, how far the last finished week got.
function usualPace(kind, resetsAtMs) {
  if (kind === 'five_hour') {
    const ends = records.slice(-30)
    if (ends.length === 0) return null
    const active = ends.reduce((a, r) => a + clock(r.r * HOUR) - clock((r.r - 5) * HOUR), 0)
    return ends.reduce((a, r) => a + r.p, 0) / active
  }
  const prefix = KEY_PREFIX + account + ':seven_day:'
  let last = null
  for (const [key, list] of samples) {
    if (!key.startsWith(prefix) || list.length === 0) continue
    const hour = Number(key.slice(prefix.length))
    if (hour * HOUR < resetsAtMs - 6 * 24 * HOUR && hour * HOUR < nowMs && (!last || hour > last.hour)) last = { hour, list }
  }
  return last ? Math.max(...last.list.map((s) => s[1])) / (clock(last.hour * HOUR) - clock((last.hour - 7 * 24) * HOUR)) : null
}

// The figures for one window, from its reading, its samples, the usual pace
// (usualPace) and the clock.
//
// The forecast: use runs at the "now" rate (nowRate) at first and settles to
// the usual pace over about `burst` hours, so a burst neither runs on to the
// reset nor is forgotten at once. The usual pace is this window's average
// pulled toward past windows' by `weight` hours of them. The forecast counts
// active hours, so hours the user usually sleeps add almost nothing; the rates
// the pane shows stay per real hour or day.
function figures(reading, saved, now, usual) {
  const w = WINDOWS[reading.kind]
  const opened = reading.resetsAtMs - w.length
  const elapsed = Math.min(w.length, Math.max(0, now - opened)) / HOUR
  const remaining = Math.max(0, reading.resetsAtMs - now)
  const own = reading.percent / Math.max(w.floor, elapsed)
  const activeElapsed = Math.max(0, clock(Math.min(now, reading.resetsAtMs)) - clock(opened))
  const activeLeft = Math.max(0, clock(reading.resetsAtMs) - clock(now))
  const activeOwn = reading.percent / Math.max(w.floor, activeElapsed)
  const base = usual === null ? activeOwn : (reading.percent + usual * w.weight) / (activeElapsed + w.weight)

  saved = sinceDrop(saved)
  const rate = saved.length > 0 ? nowRate(saved, now, w.tau, base, clock) : base
  // The "now" rate shows once the samples cover tau; before that, the average.
  const recent = saved.length > 1 && now - saved[0][0] >= w.tau * HOUR ? nowRate(saved, now, w.tau, own, st.wallClock) * w.perHour : null
  const avg = own * w.perHour

  // Points used in the next s active hours.
  const ahead = (s) => base * s + (rate - base) * w.burst * (1 - Math.exp(-s / w.burst))
  const projected = reading.percent + Math.max(0, ahead(activeLeft))
  const willFill = projected >= 100 && reading.percent < 100
  let hoursToFull = Infinity
  if (willFill) {
    // The use rate stays positive, so `ahead` rises: bisect for the real hour it reaches 100%.
    let lo = 0
    let hi = remaining / HOUR
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2
      if (reading.percent + ahead(clock(now + mid * HOUR) - clock(now)) >= 100) hi = mid
      else lo = mid
    }
    hoursToFull = hi
  }
  // Budget: the most you can use per unit of time from now and still reach the
  // reset. With less than one unit left (an hour, a day) it says nothing useful.
  const unitsLeft = (remaining / HOUR) * (1 / w.perHour)
  const budget = unitsLeft >= 1 ? (100 - reading.percent) / unitsLeft : null
  return { w, remaining, avg, recent, projected, willFill, hoursToFull, budget }
}

// Theme colours, so the pane follows the user's theme: fine while the pace
// ends under 90%, a warning under 100%, an error when it fills early.
function colorOf(percent, f) {
  if (f.willFill || percent >= 90) return 'error'
  if (f.projected >= 90) return 'warning'
  return 'success'
}

// Split `width` cells among `weights` by largest remainder, each present one at least 1.
function apportion(weights, width) {
  const total = weights.reduce((a, b) => a + b, 0)
  if (total <= 0 || width <= 0) return weights.map(() => 0)
  const exact = weights.map((x) => (x / total) * width)
  const cells = exact.map((x, i) => (weights[i] > 0 ? Math.max(1, Math.floor(x)) : 0))
  let left = width - cells.reduce((a, b) => a + b, 0)
  const order = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0])
  for (let k = 0; left > 0 && order.length > 0; k = (k + 1) % order.length, left--) cells[order[k][1]]++
  // Over-allocation from the 1-cell minimum: take back from the widest.
  while (left < 0) {
    const widest = cells.indexOf(Math.max(...cells))
    cells[widest]--
    left++
  }
  return cells
}

// One window's figures and the words every view shows for them: the rate notes
// ("now 1.2%/h", "budget 16%/h") and where the window is headed.
function windowView(r) {
  const f = figures(r, samples.get(windowId(r.kind, r.resetsAtMs)) ?? [], nowMs, usualPace(r.kind, r.resetsAtMs))
  // The average only until there is a recent rate, so the notes fit the pane.
  const notes = [f.recent === null ? 'avg ' + rate(f.avg) + '%' + f.w.unit : 'now ' + rate(f.recent) + '%' + f.w.unit]
  if (f.budget !== null && r.percent < 100) notes.push('budget ' + rate(f.budget) + '%' + f.w.unit)
  const ending = f.willFill ? 'full in ' + span(f.hoursToFull * HOUR) : 'ends near ' + Math.min(100, Math.round(f.projected)) + '%'
  return { f, notes, ending }
}

// "Thu 20:00": a reset time in the session's local time zone.
function clockTime(ms) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms)).replace(',', '')
}

// The usage figures as plain text, for /burn: Remote Control (the app's and the
// phone's) shows a command's output but not the band or the pane (11-30). One
// line per window, then a verdict on whether to slow down.
function burnText() {
  if (readings.length === 0) return 'Plan usage: no reading yet; it comes with the first model response.'
  const lines = ['Plan usage' + (planName ? ' (' + planName + ')' : '') + (readings[0].isCached ? ', last saved reading' : '')]
  const filling = []
  const close = []
  for (const r of readings) {
    const { f, notes, ending } = windowView(r)
    const name = r.kind === 'five_hour' ? '5h' : 'Week'
    lines.push(name + ': ' + Math.round(r.percent) + '% · ' + [...notes, ending].join(' · ') + ' · resets in ' + span(f.remaining) + ' (' + clockTime(r.resetsAtMs) + ')')
    if (f.willFill) filling.push((r.kind === 'five_hour' ? 'the 5h window' : 'the week') + ' runs out in ' + span(f.hoursToFull * HOUR))
    else if (f.projected >= 90 || r.percent >= 90) close.push((r.kind === 'five_hour' ? 'the 5h window' : 'the week') + ' ends near ' + Math.min(100, Math.round(f.projected)) + '%')
  }
  if (filling.length) lines.push('Slow down: at this pace ' + filling.join(' and ') + ', before it resets.')
  else if (close.length) lines.push('Close: ' + close.join(' and ') + '.')
  else lines.push('On pace: every window ends under 90%.')
  return lines.join('\n')
}

// ---- drawing (take the element table, never `$`) ----

// A section title: larger on the Desktop app, bold in the terminal.
function heading(Text, children) {
  return Text({ weight: 'semibold', size: 'heading', children })
}

// A row with `left` at the start and `right` flush with the end.
function spread(Box, left, right, props = {}) {
  return Box({ flexDirection: 'row', justifyContent: 'space-between', columnGap: 2, ...props, children: [left, right] })
}

// One row per plan window: a single line when the surface is wide, otherwise
// two lines in a block no wider than the pane, figures flush right.
function usageRows(els, columns, isDesktop) {
  const { Box, Text } = els
  if (readings.length === 0) {
    return [Text({ dimColor: true, children: 'plan usage: waiting for the first response' })]
  }
  // One row per window when it fits. The Desktop app's proportional text is
  // narrower than a terminal cell, so its one-row layout fits in fewer columns
  // (about 75; the band is near 97 with the app's Context panel open).
  const isWide = columns >= (isDesktop ? 80 : 100)
  const width = Math.min(columns - 2, 48)
  const barWidth = columns >= 40 ? 14 : 10
  const rows = []
  for (const r of readings) {
    const { f, notes, ending: endText } = windowView(r)
    const dim = r.isCached
    const color = dim ? undefined : colorOf(r.percent, f)
    const filled = Math.max(0, Math.min(barWidth, Math.round((r.percent / 100) * barWidth)))
    const endColor = f.willFill && !dim ? 'error' : undefined

    const meter = Box({
      flexDirection: 'row',
      children: [
        Text({ weight: 'semibold', dimColor: dim, children: f.w.label + ' ' }),
        ...(isDesktop && els.Svg
          ? [els.Svg({ source: svgMeter(r.percent, dim ? APP.other : APP_LEVEL[color]), alt: f.w.label + ' ' + Math.round(r.percent) + '%', width: 120, height: 5 })]
          : [Text({ color, dimColor: dim, children: '█'.repeat(filled) }), Text({ dimColor: true, children: '░'.repeat(barWidth - filled) })]),
        Text({ weight: dim ? undefined : 'semibold', dimColor: dim, tabular: true, children: ' ' + (Math.round(r.percent) + '%').padStart(4) }),
      ],
    })
    const resets = Text({ dimColor: true, tabular: true, children: (dim ? 'saved · ' : '') + 'resets in ' + span(f.remaining) })
    const rates = Text({ dimColor: true, tabular: true, children: notes.join('  ') })
    const ending = Text({
      color: endColor,
      dimColor: endColor === undefined,
      tabular: true,
      children: endText,
    })
    if (isWide) {
      rows.push(Box({ flexDirection: 'row', columnGap: 2, children: [meter, resets, rates, ending] }))
    } else {
      rows.push(
        Box({
          key: 'stacked-' + r.kind,
          flexDirection: 'column',
          width,
          children: [spread(Box, meter, resets), spread(Box, rates, ending, { paddingLeft: 3 })],
        }),
      )
    }
  }
  return rows
}

// The context sections: the window summary (a stacked bar by category and its
// legend), the detail lists behind toggles, and the exact-count footer. Each
// is one block; the pane spaces the blocks.
// A plan bar as the app draws its own: a rounded fill on a rounded track.
function svgMeter(percent, fill) {
  const w = Math.max(0, Math.min(100, percent)) * 10
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 5" width="1000" height="5" preserveAspectRatio="none">' +
    '<clipPath id="m"><rect width="1000" height="5" rx="2.5"/></clipPath><g clip-path="url(#m)">' +
    '<rect width="1000" height="5" fill="' + APP.track + '"/><rect width="' + w + '" height="5" fill="' + fill + '"/></g></svg>'
  )
}

// The context bar as an SVG 1000 units wide, stretched to the pane: one
// segment per category, a hairline gap between, free space left as the track.
function svgBar(segments) {
  const widths = apportion(segments.map((s) => s.c.tokens), 1000)
  let x = 0
  const rects = segments.map((s, i) => {
    const rect = s.c.kind === 'free' ? '' : '<rect x="' + x + '" width="' + Math.max(0, widths[i] - 3) + '" height="5" fill="' + s.hex + '"/>'
    x += widths[i]
    return rect
  })
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 5" width="1000" height="5" preserveAspectRatio="none">' +
    '<clipPath id="r"><rect width="1000" height="5" rx="2.5"/></clipPath><g clip-path="url(#r)">' +
    '<rect width="1000" height="5" fill="' + APP.track + '"/>' + rects.join('') + '</g></svg>'
  )
}

// The context figures both views show. Before the first response there is no
// measured count, and the measured window can differ from the one the breakdown
// (and the app) use; prefer the breakdown's window, and its local estimate until
// a count arrives.
function contextNow() {
  const b = context.breakdown
  const window = b?.rawMaxTokens || context.window
  const tokens = context.tokens || b?.totalTokens || 0
  const pct = window ? (tokens / window) * 100 : context.percent ?? 0
  return { b, window, tokens, pct }
}

// The app's Context panel turns amber and red at these; the band and pane match.
const contextColor = (pct) => (pct >= 85 ? 'error' : pct >= 65 ? 'warning' : undefined)

function contextBlocks(els, columns, redraw, actions, isDesktop) {
  const { Box, Text, Button } = els
  const column = (children) => Box({ flexDirection: 'column', children })
  if (!context) return [Text({ dimColor: true, children: 'context: waiting for the first response' })]
  const { b, window, tokens, pct } = contextNow()
  const summary = [
    spread(
      Box,
      heading(Text, 'Context'),
      Text({
        tabular: true,
        children: [
          Text({ weight: 'semibold', color: contextColor(pct), children: Math.round(pct) + '%' }),
          Text({ dimColor: true, children: '  ' + short(tokens) + ' / ' + short(window) }),
        ],
      }),
    ),
  ]
  if (!b) {
    summary.push(Text({ dimColor: true, children: 'no breakdown yet' }))
    return [column(summary)]
  }

  const barWidth = Math.max(10, Math.min(columns - 2, 60))
  // Used categories largest first, as the app lists them, then the buffer and free space.
  const shown = b.categories.filter((c) => c.kind !== 'deferred' && c.tokens > 0)
  const cats = [...shown.filter((c) => c.kind === 'used').sort((x, y) => y.tokens - x.tokens), ...shown.filter((c) => c.kind !== 'used')]
  const widths = apportion(cats.map((c) => c.tokens), barWidth)
  let used = 0
  const segments = cats.map((c, i) => {
    const rank = c.kind === 'used' ? used++ : -1
    const hex = rank >= 0 ? APP.ranked[rank] ?? APP.other : c.kind === 'buffer' ? APP.buffer : APP.track
    const color = isDesktop ? hex : rank >= 0 ? PALETTE[rank % PALETTE.length] : undefined
    const glyph = c.kind === 'free' ? '░' : c.kind === 'buffer' ? '▒' : '█'
    return { c, color, hex, text: glyph.repeat(widths[i]) }
  })
  // The desktop's proportional font makes a glyph bar wrap; it gets an SVG bar
  // that fills the pane instead.
  summary.push(
    isDesktop && els.Svg
      ? Box({ marginBottom: 1, children: [els.Svg({ source: svgBar(segments), alt: 'Context ' + Math.round(pct) + '% used', height: 5 })] })
      : Box({
          flexDirection: 'row',
          marginBottom: 1,
          children: segments.map((s) => Text({ color: s.color, dimColor: s.color === undefined, children: s.text })),
        }),
  )
  for (const s of segments) {
    const share = ((s.c.tokens / b.rawMaxTokens) * 100).toFixed(1) + '%'
    summary.push(
      spread(
        Box,
        Box({
          flexDirection: 'row',
          flexShrink: 1,
          children: [
            Text({ color: s.color, dimColor: s.color === undefined, children: '■ ' }),
            Text({ dimColor: s.color === undefined, wrap: 'truncate', children: s.c.name }),
          ],
        }),
        Text({ dimColor: true, tabular: true, children: short(s.c.tokens).padStart(6) + share.padStart(7) }),
      ),
    )
  }
  const deferred = b.categories.filter((c) => c.kind === 'deferred').reduce((a, c) => a + c.tokens, 0)
  if (deferred > 0) summary.push(Text({ dimColor: true, children: 'on-demand tools ' + short(deferred) + ', outside the window' }))
  if (b.autoCompactThreshold) summary.push(Text({ dimColor: true, children: 'compacts at ' + short(b.autoCompactThreshold) }))

  // Detail lists, each behind a toggle.
  const total = (list) => list.reduce((a, x) => a + x.tokens, 0)
  const byTokens = (list) => [...list].sort((x, y) => y.tokens - x.tokens)
  const servers = new Map()
  for (const t of b.mcpTools) {
    const s = servers.get(t.serverName) ?? { tokens: 0, count: 0 }
    s.tokens += t.tokens
    s.count++
    servers.set(t.serverName, s)
  }
  const sections = [
    { key: 'files', hotkey: 'f', title: 'Memory files', sum: total(b.memoryFiles), items: byTokens(b.memoryFiles).map((x) => [x.type + ' ' + tail(x.path), x.tokens]) },
    {
      key: 'mcp',
      hotkey: 'm',
      title: 'MCP servers',
      sum: total(b.mcpTools),
      items: [...servers.entries()].sort((x, y) => y[1].tokens - x[1].tokens).map(([name, s]) => [name + ' (' + s.count + ' tools)', s.tokens]),
    },
    { key: 'agents', hotkey: 'a', title: 'Agents', sum: total(b.agents), items: byTokens(b.agents).map((x) => [x.agentType, x.tokens]) },
    {
      key: 'skills',
      hotkey: 's',
      title: 'Skills',
      sum: b.skills ? b.skills.tokens : 0,
      items: b.skills ? byTokens(b.skills.skillFrontmatter).map((x) => [x.name, x.tokens]) : [],
    },
  ]
  const details = []
  for (const sec of sections) {
    if (sec.items.length === 0) continue
    details.push(
      spread(
        Box,
        Button({
          key: 'toggle-' + sec.key,
          label: (open[sec.key] ? '▾ ' : '▸ ') + sec.title,
          hotkey: sec.hotkey,
          plain: true,
          onPress: () => {
            open[sec.key] = !open[sec.key]
            redraw()
          },
        }),
        Text({ dimColor: true, tabular: true, children: short(sec.sum) }),
      ),
    )
    if (!open[sec.key]) continue
    for (const [name, tokens] of sec.items.slice(0, LIST_MAX)) {
      details.push(
        spread(
          Box,
          Box({ flexShrink: 1, children: [Text({ wrap: 'truncate', children: name })] }),
          Text({ dimColor: true, tabular: true, children: short(tokens) }),
          { paddingLeft: 2 },
        ),
      )
    }
    if (sec.items.length > LIST_MAX) {
      details.push(Text({ dimColor: true, children: '  … ' + (sec.items.length - LIST_MAX) + ' more' }))
    }
  }

  const footer = Box({
    flexDirection: 'row',
    columnGap: 2,
    alignItems: 'center',
    children: [
      isCounting
        ? Text({ dimColor: true, children: 'Counting…' })
        : Button({ key: 'exact', label: context.isExact ? 'Recount' : 'Exact count', hotkey: 'e', variant: 'secondary', onPress: actions.exact }),
      countFailure
        ? Text({ color: 'error', wrap: 'truncate', children: countFailure })
        : Text({ dimColor: true, children: isCounting ? '' : context.isExact ? 'counted by the API' : 'local estimate' }),
    ],
  })

  const blocks = [column(summary)]
  if (details.length > 0) blocks.push(column(details))
  blocks.push(footer)
  return blocks
}

// ---- hooks ----

export function register(on) {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    nowMs = await $.clock.now()
    const dir = await $.env.get('CLAUDE_CONFIG_DIR')
    account = (dir && String(dir).split(/[\\/]/).filter(Boolean).pop()) || 'main'
    try {
      sessionId = await $.session.id()
    } catch {
      sessionId = null
    }
    await loadTokens($)
    await loadSamples($)
    await harvest($)
    await pruneSamples($)
    await readPlan($)
    await takeReading($)
    await takeContext($, 'summary')
    timer?.cancel?.()
    timer = $.clock.every(30_000, async () => {
      nowMs = await $.clock.now()
      // Every five minutes: save this session's hours, read other sessions',
      // and record the 5-hour windows that finished.
      if (++ticks % 10 === 0) {
        await flushTokens($, true)
        await loadOthers($)
        await harvest($)
      }
      // The local estimate is free, and catches what no turn hook sees (/compact, /clear).
      await takeContext($, 'summary')
      $.ui.invalidate('ui.render')
    })
    // Open the pane unless the user closed it themselves last time. In a narrow
    // terminal the open waits, and the band shows the usage rows meanwhile.
    try {
      if (!(await $.store.get(HIDDEN_KEY))) await openPane($)
      await $.command.register({ name: 'meter', description: 'Show or hide the usage and context pane', immediate: true })
    } catch {
      // The pane is optional; the band still draws.
    }
    try {
      await $.command.register({ name: 'burn', aliases: ['quota'], description: 'Plan usage, burn rate, and where each window is headed, as text', immediate: true })
    } catch {
      // The pane is optional; the band still draws.
    }
    return result
  })

  on('command.run', { command: 'meter' }, async ($) => {
    if (isPaneOpen) {
      await $.ui.close({ id: PANE })
      isPaneOpen = false
      isPanePlaced = false
      await $.store.set(HIDDEN_KEY, true)
    } else {
      await $.store.delete(HIDDEN_KEY)
      await openPane($)
    }
    return {}
  })

  // Text, so it shows wherever the session is viewed, Remote Control included, and costs no tokens.
  on('command.run', { command: 'burn' }, async ($) => {
    await takeReading($)
    return { text: burnText(), isTextDisplayOnly: true }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) {
      isPaneOpen = false
      isPanePlaced = false
      // The user closed it: stay closed in later sessions until /meter.
      if (e.origin && e.origin.kind === 'person') await $.store.set(HIDDEN_KEY, true)
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    nowMs = await $.clock.now()
    if (e.changed.includes('rateLimits')) await accept($, e.rateLimits)
    if (e.cost && e.changed.includes('cost')) {
      // The session's running total: add what it grew by. A total under the
      // last one seen is a new count (a restarted process), so all of it is new.
      const delta = e.cost.usd >= mine.usdSeen ? e.cost.usd - mine.usdSeen : e.cost.usd
      mine.usdSeen = e.cost.usd
      st.addCost(mine.h, nowMs, delta)
      isDirty = true
    }
    return result
  })

  // Every model request of the session, main loop and subagents alike: log what
  // the response used, and (main loop) re-read the context, at most every
  // CONTEXT_REFRESH_MS, so the dial moves during a long turn, not only at its
  // end. The stream passes through untouched.
  on('turn.step', async function* ($, e, next) {
    const response = yield* next(e)
    try {
      if (response && response.usage) {
        nowMs = await $.clock.now()
        st.addUsage(mine.h, nowMs, response.usage.model || e.model, response.usage)
        isDirty = true
        await flushTokens($, false)
      }
    } catch {
      // Logging is best effort; the response already went through.
    }
    if (!e.agentId) {
      try {
        const now = await $.clock.now()
        if (now - lastContextStepMs >= CONTEXT_REFRESH_MS) {
          lastContextStepMs = now
          await takeContext($, 'summary')
        }
      } catch {
        // The next step or the turn's end reads it again.
      }
    }
    return response
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId) {
      await takeReading($)
      await takeContext($, 'summary')
      await flushTokens($, true)
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    await flushTokens($, true)
    return next(e)
  })

  // Restrict invalidation to this pane so a redraw cannot steal focus from another pane.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    isPanePlaced = true
    const els = $.ui.resolve(e)
    const { Box, Text } = els
    const columns = e.props.bodyColumns ?? 40
    const redraw = () => $.ui.invalidate('ui.render')
    const actions = { exact: () => takeContext($, 'full') }
    const usage = Box({
      flexDirection: 'column',
      children: [
        spread(Box, heading(Text, 'Plan usage'), Text({ dimColor: true, children: planName ?? '' })),
        ...usageRows(els, columns, e.surface !== 'terminal'),
      ],
    })
    // The pane is the extra view: plan usage, then the context breakdown.
    return Box({
      flexDirection: 'column',
      paddingX: 1,
      rowGap: 1,
      children: [usage, ...contextBlocks(els, columns, redraw, actions, e.surface !== 'terminal')],
    })
  })

  // The usage rows above the prompt, with a Details button
  // at the right end of the first row that opens the side pane. Drawn whether
  // or not the pane is open.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    // The engine asks each plugin for its band separately and stacks the trees,
    // so next(e) never carries another plugin's rows;
    // whatever it does return stays above the usage rows.
    const theirs = await next(e)
    const els = $.ui.resolve(e)
    const columns = e.props.bodyColumns ?? 80
    const details = els.Button({ key: 'details', label: 'Details', hotkey: 'u', plain: true, dimColor: true, onPress: showDetails($) })
    const rows = usageRows(els, columns, e.surface !== 'terminal')
    rows[0] = spread(els.Box, rows[0], details, { alignItems: 'flex-start' })
    // This chat's context use under the Details button, so it reads at a glance
    // without opening the app's side panel. Refreshed after each turn.
    // The desktop gets a small filling ring whose hover tooltip lists what fills
    // the window; Details above it opens the full breakdown. The terminal has no
    // SVG, so it keeps the text.
    if (context && rows[1]) {
      const { pct } = contextNow()
      const used =
        e.surface !== 'terminal' && els.Svg
          ? els.Svg({ source: svgDial(pct, contextTooltip()), alt: 'Context ' + Math.round(pct) + '% used', width: DIAL_PX, height: DIAL_PX, isInteractive: true })
          : els.Text({
              tabular: true,
              children: [els.Text({ dimColor: true, children: 'context ' }), els.Text({ weight: 'semibold', color: contextColor(pct), children: Math.round(pct) + '%' })],
            })
      rows[1] = spread(els.Box, rows[1], used, { alignItems: 'center' })
    }
    const band = els.Box({ flexDirection: 'column', paddingX: 1, children: rows })
    return theirs ? els.Box({ flexDirection: 'column', children: [theirs, band] }) : band
  })
}

// The band's context dial: a ring that fills clockwise from the top, in the
// plan bars' colours (blue, then amber and red at the app's thresholds), sized
// to sit in a text row like the app's own context ring by the composer.
const DIAL_PX = 14
const DIAL_STROKE = 2.5

function svgDial(pct, tooltip) {
  const r = (DIAL_PX - DIAL_STROKE) / 2
  const c = DIAL_PX / 2
  const circumference = 2 * Math.PI * r
  const filled = (Math.max(0, Math.min(100, pct)) / 100) * circumference
  const level = contextColor(pct) ?? 'success'
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + DIAL_PX + ' ' + DIAL_PX + '" width="' + DIAL_PX + '" height="' + DIAL_PX + '">' +
    '<title>' + escapeXml(tooltip) + '</title>' +
    '<circle cx="' + c + '" cy="' + c + '" r="' + r + '" fill="none" stroke="' + APP.buffer + '" stroke-width="' + DIAL_STROKE + '"/>' +
    '<circle cx="' + c + '" cy="' + c + '" r="' + r + '" fill="none" stroke="' + APP_LEVEL[level] + '" stroke-width="' + DIAL_STROKE + '"' +
    ' stroke-dasharray="' + filled.toFixed(2) + ' ' + circumference.toFixed(2) + '" transform="rotate(-90 ' + c + ' ' + c + ')"/>' +
    // A transparent disc so the whole dial, not just its stroke, shows the tooltip.
    '<circle cx="' + c + '" cy="' + c + '" r="' + c + '" fill="transparent"/></svg>'
  )
}

// The dial's hover text: the total, then the used categories largest first.
function contextTooltip() {
  const { b, window, tokens, pct } = contextNow()
  const lines = ['Context ' + Math.round(pct) + '%  (' + short(tokens) + ' / ' + short(window) + ')']
  if (b) {
    const used = b.categories.filter((x) => x.kind === 'used' && x.tokens > 0).sort((x, y) => y.tokens - x.tokens)
    for (const x of used) lines.push(x.name + '  ' + short(x.tokens))
    if (b.autoCompactThreshold) lines.push('Compacts at ' + short(b.autoCompactThreshold))
  }
  lines.push('Details opens the full breakdown')
  return lines.join('\n')
}

const escapeXml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// The Details button: open the side pane with fresh figures. A one-off: it
// leaves the pane's closed-by-the-user setting alone.
function showDetails($) {
  return async () => {
    nowMs = await $.clock.now()
    await openPane($)
    $.ui.invalidate('ui.render')
  }
}

async function openPane($) {
  const placed = await $.ui.open({ id: PANE, title: 'Usage & context', columns: 46 })
  isPaneOpen = true
  return placed
}

// Read the context window; `detail` is 'summary' (local, free) or 'full' (counted by the API).
async function takeContext($, detail) {
  const isFull = detail === 'full'
  if (isFull ? isCounting : isRefreshing) return
  if (isFull) {
    // Show "Counting…" at once; a second press while it runs does nothing.
    isCounting = true
    countFailure = null
    $.ui.invalidate('ui.render')
  } else {
    isRefreshing = true
  }
  try {
    const usage = await $.session.usage({ breakdown: detail, columns: 40 })
    const c = usage.context
    context = {
      tokens: c.tokens,
      window: c.window,
      percent: c.percent,
      breakdown: c.breakdown ?? (context ? context.breakdown : null),
      isExact: detail === 'full' && Boolean(c.breakdown),
    }
    if (isFull && !c.breakdown) countFailure = 'Count failed: no breakdown came back'
    $.ui.invalidate('ui.render')
  } catch (err) {
    // No reading this time; the pane keeps the last one. A count says why.
    if (isFull) countFailure = 'Count failed: ' + (err instanceof Error ? err.message : String(err)).slice(0, 80)
  } finally {
    if (isFull) {
      isCounting = false
      $.ui.invalidate('ui.render')
    } else {
      isRefreshing = false
    }
  }
}

// Read the live plan windows, or the status line's saved ones when there are none.
async function takeReading($) {
  try {
    nowMs = await $.clock.now()
    const usage = await $.session.usage()
    if (usage.rateLimits && usage.rateLimits.length > 0) {
      await accept($, usage.rateLimits)
      return
    }
    await takeCached($)
  } catch {
    // No reading this time; the pane keeps the last one.
  }
}

// By default the profile is ~/.claude.json and the rest is in ~/.claude.
// With CLAUDE_CONFIG_DIR set, both files are in that folder.
// The home is USERPROFILE on Windows and HOME elsewhere; paths join with the
// separator the base path already uses ('\\' for C:\..., else '/').
async function accountPaths($) {
  const dir = await $.env.get('CLAUDE_CONFIG_DIR')
  if (dir) return { profile: joinPath(dir, '.claude.json'), limits: joinPath(dir, 'statusline-limits.json') }
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return null
  return {
    profile: joinPath(home, '.claude.json'),
    limits: joinPath(home, '.claude', 'statusline-limits.json'),
  }
}

function joinPath(base, ...parts) {
  const sep = base.includes('\\') ? '\\' : '/'
  return [base.replace(/[\\/]+$/, ''), ...parts].join(sep)
}

// The plan from the profile's rate tier, such as default_claude_max_5x.
async function readPlan($) {
  try {
    const paths = await accountPaths($)
    if (!paths) return
    const account = JSON.parse(await $.fs.read(paths.profile)).oauthAccount ?? {}
    const tier = account.organizationRateLimitTier ?? ''
    const max = /max_(\d+)x/.exec(tier)
    planName = max ? 'Max ' + max[1] + 'x' : tier ? 'Pro' : null
  } catch {
    // No plan name; the pane works without it.
  }
}

async function takeCached($) {
  const paths = await accountPaths($)
  if (!paths) return
  const saved = JSON.parse(await $.fs.read(paths.limits))
  const found = []
  for (const kind of ORDER) {
    const w = saved[kind]
    if (!w || typeof w.used_percentage !== 'number') continue
    const resetsAtMs = w.resets_at * 1000
    // A window whose reset has passed says nothing about the new one.
    if (resetsAtMs > nowMs) found.push({ kind, percent: w.used_percentage, resetsAtMs, isCached: true })
  }
  if (found.length > 0) {
    readings = found
    $.ui.invalidate('ui.render')
  }
}

// Take the windows a response reported: show them and save a sample for each.
async function accept($, limits) {
  const found = []
  for (const l of limits) {
    if (!WINDOWS[l.kind] || !l.resetsAt) continue
    found.push({ kind: l.kind, percent: l.percentUsed, resetsAtMs: new Date(l.resetsAt).getTime(), isCached: false })
  }
  found.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
  if (found.length === 0) return
  readings = found
  for (const r of found) await save($, r)
  await saveCached($, found)
  $.ui.invalidate('ui.render')
}

// Save live windows in the status line's cache too. The Desktop app runs no
// status line, so without this the next session's first draw shows whatever
// the terminal last saw, days old.
async function saveCached($, found) {
  try {
    const paths = await accountPaths($)
    if (!paths) return
    const saved = {}
    for (const r of found) saved[r.kind] = { used_percentage: r.percent, resets_at: Math.round(r.resetsAtMs / 1000) }
    await $.fs.write(paths.limits, JSON.stringify(saved))
  } catch {
    // The cache is a fallback; the live reading still draws.
  }
}

// When this session first saw each window's figure fall under its saved top.
const lowSince = new Map()
// How long a lower figure must last, with nothing higher saved meanwhile,
// before it counts as the window starting over.
const RESTART_AFTER = 15 * 60_000

// Add a sample to a window's list unless the figure has not moved recently.
//
// Usage never falls inside a window, so a figure under the saved top is
// usually stale: another session reporting the last response it saw. Saving
// it would make the rate jump, so it is skipped. The window started over (a
// plan upgrade resets it) only once the lower figure has lasted RESTART_AFTER
// here with no session saving a higher one; then the list starts over.
async function save($, r) {
  const id = windowId(r.kind, r.resetsAtMs)
  // Read again right before writing: another session may have added samples.
  const stored = await $.store.get(id)
  const list = Array.isArray(stored) ? stored : (samples.get(id) ?? [])
  samples.set(id, list)
  let last = list[list.length - 1]
  const top = list.reduce((m, s) => Math.max(m, s[1]), -Infinity)
  if (last && r.percent < top) {
    if (r.percent >= top - 2) {
      // Near the top again: the lower figure did not last.
      lowSince.delete(id)
      return
    }
    const since = Math.max(lowSince.get(id) ?? nowMs, last[0])
    lowSince.set(id, since)
    if (nowMs - since < RESTART_AFTER) return
    list.length = 0
    last = undefined
  }
  lowSince.delete(id)
  if (!last || last[1] !== r.percent || nowMs - last[0] > 10 * 60_000) {
    list.push([nowMs, r.percent])
    if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES)
    await $.store.set(id, list)
  }
}

// Load every window's saved samples; pruneSamples drops the old ones after
// harvest has read them.
async function loadSamples($) {
  const keys = await $.store.keys()
  for (const key of keys) {
    if (!key.startsWith(KEY_PREFIX)) continue
    const stored = await $.store.get(key)
    if (Array.isArray(stored)) samples.set(key, stored)
  }
}

// Drop the samples of windows that reset over 8 days ago.
async function pruneSamples($) {
  const keep = Math.round((nowMs - 8 * 24 * HOUR) / HOUR)
  for (const key of [...samples.keys()]) {
    const hourOfReset = Number(key.slice(key.lastIndexOf(':') + 1))
    if (hourOfReset >= keep) continue
    samples.delete(key)
    await $.store.delete(key)
  }
}

// ---- hour log (layout in stats.js) ----

const tokKey = (sid) => st.TOK_PREFIX + account + ':' + sid

// Every hour map of this account: merged, other sessions', this one's.
function allHours() {
  return [merged, ...others.values(), mine.h]
}

// Load this session's record (a hot reload or a resume continues it), merge
// the hours of this account's sessions that went quiet, read the rest, and load
// the finished-window records.
async function loadTokens($) {
  try {
    if (sessionId) {
      const stored = await $.store.get(tokKey(sessionId))
      if (stored && typeof stored === 'object' && stored.h) mine = { last: stored.last || 0, usdSeen: stored.usdSeen || 0, h: stored.h }
    }
    await mergeQuiet($)
    await loadOthers($)
    const saved = await $.store.get(WIN_PREFIX + account)
    records = Array.isArray(saved) ? saved : []
  } catch {
    // No history; usage and context still draw, and the forecast runs on wall-clock hours.
  }
}

// Fold the hours of sessions quiet for MERGE_AFTER_MS into toks:<account> and
// delete their keys. A marker keeps two sessions starting together from
// merging the same keys twice; a stale marker (a crashed merge) is ignored.
async function mergeQuiet($) {
  const prefix = st.TOK_PREFIX + account + ':'
  const keys = (await $.store.keys()).filter((k) => k.startsWith(prefix) && k !== tokKey(sessionId))
  const quiet = []
  for (const key of keys) {
    const rec = await $.store.get(key)
    if (!rec || typeof rec !== 'object' || nowMs - (rec.last || 0) >= st.MERGE_AFTER_MS) quiet.push([key, rec])
  }
  const savedMerged = await $.store.get(st.MERGED_PREFIX + account)
  merged = savedMerged && typeof savedMerged === 'object' ? savedMerged : {}
  if (quiet.length === 0) return
  const marker = await $.store.get(st.MERGE_KEY)
  if (marker && marker.by !== sessionId && nowMs - (marker.at || 0) < 60_000) return
  await $.store.set(st.MERGE_KEY, { by: sessionId, at: nowMs })
  const check = await $.store.get(st.MERGE_KEY)
  if (!check || check.by !== sessionId) return
  const fresh = await $.store.get(st.MERGED_PREFIX + account)
  merged = fresh && typeof fresh === 'object' ? fresh : {}
  for (const [, rec] of quiet) if (rec && rec.h) st.mergeHours(merged, rec.h)
  st.pruneHours(merged, nowMs - st.KEEP_HOURS_MS)
  await $.store.set(st.MERGED_PREFIX + account, merged)
  for (const [key] of quiet) await $.store.delete(key)
  await $.store.delete(st.MERGE_KEY)
}

// Read the hours other sessions of this account have saved, then refresh the
// activity profile from every account's hours.
async function loadOthers($) {
  try {
    const prefix = st.TOK_PREFIX + account + ':'
    const keys = (await $.store.keys()).filter((k) => k.startsWith(prefix) && k !== tokKey(sessionId))
    others.clear()
    for (const key of keys) {
      const rec = await $.store.get(key)
      if (rec && typeof rec === 'object' && rec.h) others.set(key, rec.h)
    }
    const maps = allHours()
    for (const key of await $.store.keys()) {
      const isSession = key.startsWith(st.TOK_PREFIX) && !key.startsWith(prefix)
      if (!isSession && !(key.startsWith(st.MERGED_PREFIX) && key !== st.MERGED_PREFIX + account)) continue
      const rec = await $.store.get(key)
      const hours = isSession ? rec?.h : rec
      if (hours && typeof hours === 'object') maps.push(hours)
    }
    clock = st.activeClock(st.activityProfile(maps))
  } catch {
    // Keep the last ones read.
  }
}

// Save this session's record: at most once a minute unless `force`.
async function flushTokens($, force) {
  if (!sessionId || !isDirty) return
  if (!force && nowMs - lastFlushMs < 60_000) return
  try {
    mine.last = nowMs
    st.pruneHours(mine.h, nowMs - st.KEEP_HOURS_MS)
    await $.store.set(tokKey(sessionId), mine)
    lastFlushMs = nowMs
    isDirty = false
  } catch {
    // Try again at the next flush.
  }
}

// Add a record ({ r: reset hour, p: the figure it ended at }) for each
// finished 5-hour window of this account not yet recorded.
async function harvest($) {
  try {
    const prefix = KEY_PREFIX + account + ':five_hour:'
    const known = new Set(records.map((r) => r.r))
    const added = []
    for (const [key, list] of samples) {
      if (!key.startsWith(prefix) || list.length === 0) continue
      const resetHour = Number(key.slice(prefix.length))
      // The key is the reset rounded to the hour, so the window may run up to
      // half an hour past it.
      if (resetHour * HOUR + HOUR / 2 > nowMs || known.has(resetHour)) continue
      added.push({ r: resetHour, p: list[list.length - 1][1] })
    }
    if (added.length === 0) return
    const saved = await $.store.get(WIN_PREFIX + account)
    const byReset = new Map((Array.isArray(saved) ? saved : records).map((r) => [r.r, r]))
    for (const r of added) if (!byReset.has(r.r)) byReset.set(r.r, r)
    records = [...byReset.values()].sort((a, b) => a.r - b.r).slice(-KEEP_WINDOWS)
    await $.store.set(WIN_PREFIX + account, records)
  } catch {
    // The window records are an estimate; try again next session.
  }
}
