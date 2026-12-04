// What a background `claude -p` or `codex exec` run is doing, read from the Bash command
// that launched it and from the lines of its transcript. Pure functions only; the
// engine work (finding the transcript, tailing it) is in register.tsx.
import type { Activity, RunKind } from '../types'

export type Step = { kind: 'start'; activity: Activity; detail: string } | { kind: 'end' }

// Where a launch's run works, when the command says: `cd <dir> && claude ... -p`, or
// `codex exec -C <dir>` (`isNamed`). `cwd` is undefined when the command names a folder
// this can't resolve (an unset variable), and `base` (the session's folder) when it
// names none.
export type Launch = { kind: RunKind; cwd?: string; isNamed: boolean }

// A token in a shell command: a quoted string or a run of plain characters.
const ARG = String.raw`("[^"]*"|'[^']*'|[^\s;&|()]+)`
const START = String.raw`(?:^|[\s;&|(])`
const CLAUDE = new RegExp(String.raw`${START}claude(?:\.exe)?(?:\s[^;&|\n]*?)?\s(?:-p|--print)(?=\s|$)`)
const CODEX = new RegExp(String.raw`${START}codex(?:\.exe)?\s+exec(?=\s|$)`)
const CD = new RegExp(String.raw`${START}cd\s+${ARG}`, 'g')
const CODEX_DIR = new RegExp(String.raw`\s(?:-C|--cd)\s+${ARG}`)
const ASSIGN = new RegExp(String.raw`${START}(?:export\s+)?([A-Za-z_]\w*)=${ARG}?`, 'g')

export function parseLaunch(command: string, base: string, home: string): Launch | undefined {
  const claude = CLAUDE.exec(command)
  const codex = CODEX.exec(command)
  const hit = claude && (!codex || claude.index <= codex.index) ? claude : codex
  if (!hit) return undefined
  const kind: RunKind = hit === claude ? 'claude' : 'codex'
  const before = command.slice(0, hit.index)
  const vars = new Map<string, string>([['HOME', home]])
  for (const m of before.matchAll(ASSIGN)) vars.set(m[1]!, unquote(m[2] ?? ''))
  const flag = kind === 'codex' ? CODEX_DIR.exec(command.slice(hit.index))?.[1] : undefined
  const cd = [...before.matchAll(CD)].pop()?.[1]
  const named = flag ?? cd
  if (named === undefined) return { kind, cwd: base.replace(/\\/g, '/'), isNamed: false }
  return { kind, cwd: resolveDir(named, vars, base, home), isNamed: true }
}

function unquote(s: string) {
  return /^(["']).*\1$/s.test(s) ? s.slice(1, -1) : s
}

// An absolute folder with forward slashes and a drive letter (`C:/x`), or undefined.
export function resolveDir(arg: string, vars: Map<string, string>, base: string, home: string): string | undefined {
  const single = arg.startsWith("'")
  let p = unquote(arg)
  if (!single) {
    let unset = false
    p = p.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a: string | undefined, b: string | undefined) => {
      const v = vars.get((a ?? b)!)
      if (v === undefined) unset = true
      return v ?? ''
    })
    if (unset) return undefined
  }
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1)
  p = p.replace(/\\/g, '/').replace(/^\/([a-zA-Z])\//, (_, d: string) => `${d.toUpperCase()}:/`)
  if (!/^([a-zA-Z]:)?\//.test(p)) p = `${base.replace(/\\/g, '/').replace(/\/$/, '')}/${p}`
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg !== '.' && seg !== '') parts.push(seg)
  }
  const out = parts.join('/')
  return /^[a-zA-Z]:$/.test(parts[0] ?? '') ? out : `/${out}`
}

// The folder under ~/.claude/projects that holds a session's transcripts: its working
// folder with every character but a letter or digit turned into a dash.
export function projectSlug(dir: string) {
  return dir.replace(/[^A-Za-z0-9]/g, '-')
}

export function sameDir(a: string, b: string) {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
  return norm(a) === norm(b)
}

const short = (t: string, n = 48) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const file = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p

// What a person would say a tool call is doing, and which animation fits it.
export function describe(e: Record<string, unknown>): { activity: Activity; detail: string } {
  const tool = String(e.tool)
  const s = (k: string) => (typeof e[k] === 'string' ? (e[k] as string) : '')
  switch (tool) {
    case 'Read':
      return { activity: 'read', detail: `reading ${file(s('file_path'))}` }
    case 'Grep':
    case 'Glob':
      return { activity: 'search', detail: `searching ${short(s('pattern'), 32)}` }
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return { activity: 'edit', detail: `editing ${file(s('file_path') || s('notebook_path'))}` }
    case 'Bash':
    case 'PowerShell':
      return { activity: 'run', detail: short(s('description') || s('command')) }
    case 'WebSearch':
      return { activity: 'web', detail: `searching the web: ${short(s('query'), 40)}` }
    case 'WebFetch': {
      const host = /^https?:\/\/([^/]+)/.exec(s('url'))?.[1] ?? 'a page'
      return { activity: 'web', detail: `reading ${host}` }
    }
  }
  if (tool.startsWith('mcp__')) return { activity: 'think', detail: `using ${tool.split('__').slice(1).join(' ').replace(/_/g, ' ')}` }
  return { activity: 'think', detail: `using ${tool}` }
}

// One line of a Claude Code transcript (~/.claude/projects/<slug>/<session>.jsonl): an
// assistant line holds the tool calls it makes, a user line the results that end them.
export function claudeLine(line: string): Step[] {
  if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return []
  const o = parseJson(line)
  const content = o?.message?.content
  if (!Array.isArray(content) || o.isSidechain) return []
  const steps: Step[] = []
  for (const b of content) {
    if (o.type === 'assistant' && b?.type === 'tool_use') steps.push({ kind: 'start', ...describe({ ...b.input, tool: b.name }) })
    if (o.type === 'user' && b?.type === 'tool_result') steps.push({ kind: 'end' })
  }
  return steps
}

// One line of a Codex rollout (<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl):
// `response_item` lines carry each tool call and, as `*_output`, its result.
export function codexLine(line: string): Step[] {
  if (!line.includes('"response_item"') || !line.includes('_call')) return []
  const p = parseJson(line)?.payload
  const type = String(p?.type ?? '')
  if (type.endsWith('_call_output')) return [{ kind: 'end' }]
  if (type === 'web_search_call') return [{ kind: 'start', activity: 'web', detail: 'searching the web' }, { kind: 'end' }]
  if (type === 'local_shell_call') return [{ kind: 'start', ...codexShell(argvText(p?.action?.command)) }]
  if (type !== 'custom_tool_call' && type !== 'function_call') return []
  return [{ kind: 'start', ...describeCodex(String(p.name ?? ''), String(p.input ?? p.arguments ?? '')) }]
}

export function describeCodex(name: string, input: string): { activity: Activity; detail: string } {
  if (name === 'apply_patch' || /\*\*\* (?:Update|Add|Delete) File: /.test(input)) {
    const f = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(input)?.[1]?.trim()
    return { activity: 'edit', detail: f ? `editing ${file(f)}` : 'editing files' }
  }
  if (/web|search_query/.test(name)) return { activity: 'web', detail: 'searching the web' }
  if (/^(exec|exec_command|shell|shell_command|container\.exec)$/.test(name)) {
    const args = parseJson(input)
    const cmd = args ? argvText(args.cmd ?? args.command) : jsString(/\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1])
    // `write_stdin` polls a command that is still running.
    if (!cmd && /\bwrite_stdin\b/.test(input)) return { activity: 'run', detail: 'waiting on a command' }
    return codexShell(cmd)
  }
  if (name === 'write_stdin') return { activity: 'run', detail: 'waiting on a command' }
  return { activity: 'think', detail: `using ${name.replace(/_/g, ' ')}` }
}

const READS = new Set(['cat', 'type', 'get-content', 'gc', 'sed', 'head', 'tail', 'less', 'more', 'nl', 'bat'])
const SEARCHES = new Set(['rg', 'grep', 'findstr', 'select-string', 'ls', 'dir', 'get-childitem', 'gci', 'find', 'fd', 'tree'])

function codexShell(cmd: string): { activity: Activity; detail: string } {
  const first = cmd.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const activity: Activity = READS.has(first) ? 'read' : SEARCHES.has(first) ? 'search' : 'run'
  return { activity, detail: cmd ? short(cmd.trim().replace(/\s+/g, ' ')) : 'running a command' }
}

function argvText(v: unknown): string {
  if (Array.isArray(v)) {
    // `["powershell", "-Command", "rg x"]` reads as its last part.
    const shell = typeof v[0] === 'string' && /(^|[\\/])(bash|sh|zsh|pwsh|powershell)(\.exe)?$/i.test(v[0])
    return shell ? String(v[v.length - 1] ?? '') : v.join(' ')
  }
  return typeof v === 'string' ? v : ''
}

function jsString(s: string | undefined) {
  if (s === undefined) return ''
  try {
    return JSON.parse(`"${s}"`) as string
  } catch {
    return s
  }
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// `<task-notification>` blocks in a prompt the engine sends when a background task ends.
export function taskEnds(text: string): { taskId: string; failed: boolean; detail: string }[] {
  const out: { taskId: string; failed: boolean; detail: string }[] = []
  for (const [block] of text.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)) {
    const taskId = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim()
    const status = /<status>([^<]+)<\/status>/.exec(block)?.[1]?.trim() ?? ''
    if (!taskId) continue
    const code = /exit code (\d+)/.exec(block)?.[1]
    const failed = status !== 'completed'
    out.push({ taskId, failed, detail: !failed ? 'done' : status === 'killed' ? 'stopped' : code ? `failed, exit ${code}` : status })
  }
  return out
}
