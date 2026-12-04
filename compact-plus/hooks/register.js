// compact-plus saves searchable history and uses handoff-style summary instructions
// modeled on OpenAI's Codex CLI.
//
// session.compact   writes the conversation about to be summarized to a searchable
//                   history file, adds Codex-style handoff instructions for the
//                   summarizer, and picks the user's messages to keep word for word.
// session.append    appends those messages and a pointer to the history file to the
//                   summary row as the engine stores it (the engine's own summary
//                   message can't be edited from session.compact).
// prompt.context    checks instruction files against disk when the engine re-reads
//                   them (after a compaction), so a stale CLAUDE.md or AGENTS.md copy
//                   is swapped for the file as it is now; logged when it happens.
//
// It never starts a compaction itself; the engine's own auto-compact and /compact do.
//
// The summary carries the user's own messages within a budget of
// `verbatimUserTokens` (default 8,000 tokens, estimated at four characters per
// token), carried across compactions; one message is capped at 8,000
// characters with its middle cut. The saved Markdown history keeps ordinary
// message text whole but caps tool inputs at 2,000 characters and results at
// 12,000 (lib.js); the session JSONL transcript has everything. The budget is
// an option under `pluginConfigs`.
//
// Everything fails open: on an error the engine's own behaviour runs unchanged.

import * as lib from './lib.js'

// Per-session state; a module reload starts it over.
// `precomputed`: a background precompute of the main conversation's summary finished with our
// instructions, and no compaction has used it yet (see the session.compact hook).
const state = { pending: null, pruned: false, precomputed: false }
const KEEP_DAYS = 30

async function historyDir($) {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return null
  const id = await $.session.id()
  return `${home.replace(/\\/g, '/')}/.claude/compact-history/${id}`
}

async function log($, dir, entry) {
  try {
    const file = `${dir}/log.jsonl`
    const prior = (await $.fs.exists(file)) ? await $.fs.read(file) : ''
    await $.fs.write(file, prior + JSON.stringify({ at: new Date(await $.clock.now()).toISOString(), ...entry }) + '\n')
  } catch {}
}

// Deletes this mod's history folders for sessions that last compacted over
// KEEP_DAYS ago (the age of each folder's log.jsonl), once per session.
async function pruneOld($, dir) {
  if (state.pruned) return
  state.pruned = true
  const root = dir.slice(0, dir.lastIndexOf('/'))
  const cutoff = (await $.clock.now()) - KEEP_DAYS * 86400000
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  for (const entry of await $.fs.list(root)) {
    if (entry.kind !== 'dir' || !/^[0-9a-f-]{36}$/.test(entry.name)) continue
    const folder = `${root}/${entry.name}`
    if (folder === dir) continue
    let mtime = 0
    try {
      mtime = (await $.fs.stat(`${folder}/log.jsonl`)).mtimeMs
    } catch {
      continue
    }
    if (mtime >= cutoff) continue
    const argv = isWindows ? ['cmd', '/c', 'rd', '/s', '/q', folder.replace(/\//g, '\\')] : ['rm', '-rf', folder]
    await $.process.run(argv, { timeoutMs: 20000 })
  }
}

async function prepare($, e, verbatimTokens) {
  const dir = await historyDir($)
  const verbatim = lib.selectVerbatim(e.messages, verbatimTokens)
  let file = null
  if (dir) {
    const now = await $.clock.now()
    file = `${dir}/${lib.stamp(now)}-${e.trigger}.md`
    const text = lib.renderHistory(e.messages, {
      sessionId: await $.session.id(),
      at: new Date(now).toISOString(),
      trigger: e.trigger,
    })
    // A failed write (over the 4 MiB limit, say) costs the file alone.
    await $.fs.write(file, text).catch(() => (file = null))
  }
  return { dir, file, verbatim }
}

export function register(on, options) {
  const verbatimTokens = Number(options?.verbatimUserTokens ?? 8000)

  state.pending = null // blocks for the next summary row of the main conversation
  state.pruned = false

  on('session.compact', async ($, e, next) => {
    // A subagent's or fork's own compaction: the handoff instructions alone.
    if (e.agentId) {
      let down = e
      try {
        down = { ...e, instructions: lib.joinInstructions(e.instructions, lib.handoffInstructions(null)) }
      } catch {}
      return next(down)
    }

    // Claude Code precomputes the summary in the background (trigger "precompute", which runs this
    // hook, so the precomputed summary already follows our instructions) and swaps it in when the
    // automatic compaction comes due. It discards that summary ("precomputed compact: discarded
    // (hook_rewrite)" in its debug log) if a hook adds instructions to the compaction that would use
    // it, so that one gets none from us. Verified 12-03 on Claude Code 2.1.334 with a debug log:
    // before this, every desktop chat's precompute was thrown away and the summary ran from scratch.
    // If the engine refuses the precomputed summary for another reason, that one compaction runs
    // without the handoff instructions; the verbatim messages and history pointer still go.
    const usesPrecompute = e.trigger === 'auto' && state.precomputed
    let prep = null
    let down = e
    try {
      prep = await prepare($, e, verbatimTokens)
      if (!usesPrecompute) {
        const extra = lib.handoffInstructions(prep.verbatim[0]?.text)
        down = { ...e, instructions: lib.joinInstructions(e.instructions, extra) }
      }
    } catch (err) {
      prep = null
      down = e
    }

    const result = await next(down)
    if (e.trigger === 'precompute') state.precomputed = Array.isArray(result?.messages) && result.messages.length > 0
    else if (e.trigger === 'auto') state.precomputed = false // used now, or refused and summarized afresh

    try {
      if (result && Array.isArray(result.messages) && prep) {
        const kept = new Set(result.messages.map((m) => m.handle).filter(Boolean))
        const verbatim = prep.verbatim.filter((v) => !v.handle || !kept.has(v.handle))
        const blocks = []
        if (verbatim.length) blocks.push(lib.renderVerbatim(verbatim))
        if (prep.file) blocks.push(lib.pointerText(prep.file, prep.dir))
        state.pending = blocks.length ? blocks : null
        if (prep.dir) {
          await pruneOld($, prep.dir).catch(() => {})
          await log($, prep.dir, {
            event: 'compact',
            trigger: e.trigger,
            messages: e.messages.length,
            kept: result.messages.length - 1,
            verbatim: verbatim.length,
            tokensBefore: result.tokensBefore,
            tokensAfter: result.tokensAfter,
            file: prep.file,
          })
        }
      }
    } catch {}
    return result
  })

  on('session.append', { door: 'compaction' }, async ($, e, next) => {
    if (!state.pending || e.agentId || e.message.type !== 'user' || e.message.role !== 'user') return next(e)
    const blocks = state.pending
    state.pending = null
    const content = [...e.message.content, ...blocks.map((text) => ({ type: 'text', text }))]
    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => next(e))

  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    try {
      const files = result.instructionFiles ?? e.instructionFiles
      if (!files || files.length === 0) return result
      const refreshed = []
      const fresh = await Promise.all(
        files.map(async (f) => {
          if (f.kind === 'memory' || f.kind === 'managed') return f
          let raw
          try {
            raw = await $.fs.read(f.path)
          } catch {
            return f
          }
          // The engine expands @imports into the content; disk text would drop them.
          if (typeof raw !== 'string' || /^@\S/m.test(raw)) return f
          const text = lib.stripInstructionText(raw)
          if (lib.sameText(text, f.content)) return f
          refreshed.push(f.path)
          return { ...f, content: text }
        }),
      )
      if (refreshed.length === 0) return result
      const dir = await historyDir($)
      if (dir) await log($, dir, { event: 'instructions-refreshed', files: refreshed })
      return { ...result, instructionFiles: fresh }
    } catch {
      return result
    }
  })
}
