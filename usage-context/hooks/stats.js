// usage-context hour log and activity profile: the per-hour token log that
// shows which hours of the day you typically use Claude, and the active-hours
// clock the forecast runs on (hours he usually sleeps count for almost
// nothing). Pure helpers plus the store layout; register.js wires them to the
// engine. The Usage stats view (totals, weekly-share and per-percent figures,
// last 7 days) was removed 2026-11-15; this log stays because the forecast
// needs it.
//
// Store layout (the plugin store is one JSON file shared by every session and
// every account, so every key names the account):
//   tok:<account>:<session id>  this session's hours, written only by it:
//                               { last, usdSeen, h: { <hour>: Bucket } }
//   toks:<account>              hours of sessions that ended, merged: { <hour>: Bucket }
//   merge                       { by, at }: which session is merging right now
// Bucket: { usd, m: { <model>: [input, output, cacheRead, cacheWrite, requests] } }
// <hour> is Math.floor(ms / HOUR). The activity profile counts an hour as used
// when its API-priced dollars (usd) reach PROFILE_MIN_USD, which is why the
// log keeps dollars.

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
// How long the token hours and window records are kept.
export const KEEP_HOURS_MS = 35 * DAY
// A session's hours are merged once it has been quiet this long.
export const MERGE_AFTER_MS = 6 * HOUR
// The activity profile (activityProfile): how many days of use it needs before
// it counts, the API-priced dollars that make an hour count as used (so a small
// background job doesn't), and the least any hour of the day can weigh.
export const PROFILE_MIN_DAYS = 7
export const PROFILE_MIN_USD = 0.5
export const PROFILE_FLOOR = 0.05

export const TOK_PREFIX = 'tok:'
export const MERGED_PREFIX = 'toks:'
export const MERGE_KEY = 'merge'

// "claude-opus-5-5-20261001" -> "opus-5-5".
export function modelName(id) {
  return String(id || 'unknown')
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
}

function bucketOf(hours, hour) {
  let b = hours[hour]
  if (!b) hours[hour] = b = { usd: 0, m: {} }
  return b
}

// Add one response's usage to the hour it arrived in.
export function addUsage(hours, nowMs, model, usage) {
  const b = bucketOf(hours, Math.floor(nowMs / HOUR))
  const name = modelName(model)
  const row = b.m[name] ?? (b.m[name] = [0, 0, 0, 0, 0])
  row[0] += usage.input_tokens || 0
  row[1] += usage.output_tokens || 0
  row[2] += usage.cache_read_input_tokens || 0
  row[3] += usage.cache_creation_input_tokens || 0
  row[4] += 1
}

// Add API-priced dollars to the hour they were measured in.
export function addCost(hours, nowMs, usd) {
  if (!(usd > 0)) return
  bucketOf(hours, Math.floor(nowMs / HOUR)).usd += usd
}

// Add every bucket of `from` into `into`.
export function mergeHours(into, from) {
  for (const [hour, b] of Object.entries(from)) {
    const t = bucketOf(into, hour)
    t.usd += b.usd || 0
    for (const [name, row] of Object.entries(b.m || {})) {
      const r = t.m[name] ?? (t.m[name] = [0, 0, 0, 0, 0])
      for (let i = 0; i < 5; i++) r[i] += row[i] || 0
    }
  }
  return into
}

// Drop hours older than the cutoff.
export function pruneHours(hours, cutoffMs) {
  const keep = Math.floor(cutoffMs / HOUR)
  for (const hour of Object.keys(hours)) if (Number(hour) < keep) delete hours[hour]
  return hours
}
const localMs = (ms) => ms - new Date(ms).getTimezoneOffset() * 60_000

// How active each local hour of the day usually is, from 0 to 1: the number of
// days it saw real use, smoothed with its neighbours and capped at the busier
// hours' typical count, so the quiet hours stand out and one heavy day doesn't
// matter. Every account's hours count, since one person's sleep covers both.
// Null until there are PROFILE_MIN_DAYS days of use.
export function activityProfile(maps) {
  const usd = new Map()
  for (const hours of maps) {
    for (const [key, b] of Object.entries(hours)) usd.set(key, (usd.get(key) ?? 0) + (b.usd || 0))
  }
  const days = new Set()
  const counts = new Array(24).fill(0)
  for (const [key, spent] of usd) {
    const local = localMs(Number(key) * HOUR)
    days.add(Math.floor(local / DAY))
    if (spent >= PROFILE_MIN_USD) counts[Math.floor(local / HOUR) % 24]++
  }
  if (days.size < PROFILE_MIN_DAYS) return null
  const smooth = counts.map((c, i) => (counts[(i + 23) % 24] + 2 * c + counts[(i + 1) % 24]) / 4)
  const sorted = [...smooth].sort((a, b) => a - b)
  const busy = (sorted[17] + sorted[18]) / 2
  if (busy <= 0) return null
  return smooth.map((x) => Math.max(PROFILE_FLOOR, Math.min(1, x / busy)))
}

export const wallClock = (ms) => ms / HOUR

// A clock that runs only as fast as `profile` says: an active hour passes as
// one hour, a sleeping hour as almost none. Without a profile it is the wall clock.
export function activeClock(profile) {
  if (!profile) return wallClock
  const start = [0]
  for (let i = 0; i < 24; i++) start.push(start[i] + profile[i])
  return (ms) => {
    const hours = localMs(ms) / HOUR
    const day = Math.floor(hours / 24)
    const inDay = hours - day * 24
    const i = Math.min(23, Math.floor(inDay))
    return day * start[24] + start[i] + (inDay - i) * profile[i]
  }
}
