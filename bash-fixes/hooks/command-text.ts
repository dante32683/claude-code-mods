// A small Bash lexer for guards, not a shell evaluator. Keep offsets intact when
// blanking quotes so callers can read arguments from the corresponding raw line.
export type QuotedSpan = { start: number; end: number; quote: string; text: string }
export type Heredoc = {
  delimiter: string; quoted: boolean; tabs: boolean; opener: string; offset: number
  body: string; closed: boolean; closeLine?: number; consumer: string
}
export type CommandLine = { raw: string; bare: string; start: number; heredocs: Heredoc[] }
export type CommandText = { lines: CommandLine[]; heredocs: Heredoc[]; quotes: QuotedSpan[] }

// Shared command prefix: assignments, an optional timeout, and a bare or path-qualified executable.
export function startsCommand(name: string): string {
  return String.raw`(?:^|[;&|(\x60]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:timeout\s+\S+\s+)?(?:["']?[^\s"';&|]*[\\/])?` + name + String.raw`(?:\.exe)?["']?(?=\s|$)`
}

const SCRIPT = new RegExp(startsCommand('(?:python[\\d.]*|py|node)'), 'i')
const EXECUTABLE = new RegExp(startsCommand('(?:outside|rx|pwsh|powershell|bash|sh|python[\\d.]*|py|node)'), 'i')

export function lexCommand(command: string): CommandText {
  const lines: CommandLine[] = []
  const heredocs: Heredoc[] = []
  const quotes: QuotedSpan[] = []
  const stack: { kind: string; start: number; depth: number }[] = []
  const pending: Heredoc[] = []
  let lineStart = 0
  let bare = ''
  let own: Heredoc[] = []
  let i = 0
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  while (i < command.length) {
    const c = command[i]!
    const frame = stack.at(-1)
    if (c === '\n') {
      // A newline inside a quoted argument does not end its shell command.
      // Keep the raw argument together for Python -c and PowerShell bodies.
      if (frame && ['single', 'ansi', 'double'].includes(frame.kind)) {
        bare += '\n'
        i++
        continue
      }
      lines.push({ raw: command.slice(lineStart, i), bare, start: lineStart, heredocs: own })
      i++
      for (const doc of pending) {
        const body: string[] = []
        while (i < command.length) {
          const end = command.indexOf('\n', i)
          const stop = end < 0 ? command.length : end
          const line = command.slice(i, stop)
          i = end < 0 ? command.length : end + 1
          if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.delimiter) {
            doc.closed = true
            doc.closeLine = stop
            break
          }
          body.push(line)
        }
        doc.body = body.join('\n')
      }
      pending.length = 0
      own = []
      bare = ''
      lineStart = i
      continue
    }
    const quoted = frame && ['single', 'ansi', 'double'].includes(frame.kind)
    if (c === '\\' && frame?.kind !== 'single') {
      const pair = command.slice(i, i + 2)
      bare += quoted ? blank(pair) : pair
      i += pair.length
      continue
    }
    if (quoted) {
      const endQuote = frame.kind === 'double' ? '"' : "'"
      if (c === endQuote) {
        quotes.push({ start: frame.start, end: i + 1, quote: endQuote, text: command.slice(frame.start + 1, i) })
        stack.pop()
      } else if (frame.kind === 'double' && c === '$' && command[i + 1] === '(') {
        stack.push({ kind: 'substitution', start: i, depth: 1 })
        bare += '$('
        i += 2
        continue
      } else if (frame.kind === 'double' && c === '`') {
        stack.push({ kind: 'backtick', start: i, depth: 0 })
        bare += c
        i++
        continue
      }
      bare += ' '
      i++
      continue
    }
    if (c === '#' && (i === lineStart || /[\s;&|(]/.test(command[i - 1]!))) {
      const end = command.indexOf('\n', i)
      const stop = end < 0 ? command.length : end
      bare += blank(command.slice(i, stop))
      i = stop
      continue
    }
    if (c === "'" || c === '"') {
      stack.push({ kind: c === '"' ? 'double' : command[i - 1] === '$' ? 'ansi' : 'single', start: i, depth: 0 })
      bare += '_'
      i++
      continue
    }
    if (c === '`') {
      if (frame?.kind === 'backtick') stack.pop()
      else stack.push({ kind: 'backtick', start: i, depth: 0 })
    } else if (c === '$' && command[i + 1] === '(') {
      stack.push({ kind: 'substitution', start: i, depth: 1 })
      bare += '$('
      i += 2
      continue
    } else if (frame?.kind === 'substitution') {
      if (c === '(') frame.depth++
      if (c === ')') {
        frame.depth--
        if (frame.depth === 0) stack.pop()
      }
    }
    if (command.startsWith('<<', i) && command[i - 1] !== '<' && command[i + 2] !== '<') {
      const m = /^<<(-?)[ \t]*((?:[^\s;&|<>()'"\\]|'[^']*'|"[^"\n]*"|\\.)+)/.exec(command.slice(i))
      if (m) {
        const word = m[2]!
        const prefix = command.slice(lineStart, i)
        const segment = prefix.split(/&&|\|\||[;|]/).at(-1) ?? prefix
        const doc: Heredoc = {
          delimiter: word.replace(/['"]/g, '').replace(/\\(.)/g, '$1'), quoted: /['"\\]/.test(word),
          tabs: m[1] === '-', opener: command.slice(lineStart, command.indexOf('\n', i) < 0 ? command.length : command.indexOf('\n', i)),
          offset: i, body: '', closed: false, consumer: segment,
        }
        own.push(doc)
        pending.push(doc)
        heredocs.push(doc)
        bare += blank(m[0])
        i += m[0].length
        continue
      }
    }
    bare += c
    i++
  }
  if (lineStart < command.length || command.length === 0) lines.push({ raw: command.slice(lineStart), bare, start: lineStart, heredocs: own })
  for (const frame of stack) {
    if (['single', 'double', 'ansi'].includes(frame.kind)) quotes.push({ start: frame.start, end: command.length, quote: frame.kind === 'double' ? '"' : "'", text: command.slice(frame.start + 1) })
  }
  // A quoted executable name is still a command. Restore just that word at
  // command boundaries, while keeping quoted arguments opaque.
  for (const line of lines) {
    for (const span of quotes) {
      const offset = span.start - line.start
      if (offset < 0 || span.end > line.start + line.raw.length) continue
      if (!/(?:^|[;&|(`]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:timeout\s+\S+\s+)?$/.test(line.bare.slice(0, offset))) continue
      if (!/^(?:(?:[^\n]*[\\/])?[\w.-]+|\$\{?\w+\}?)$/.test(span.text)) continue
      // Only the executable name matters to command recognition. Keeping a
      // quoted path's spaces and operators would make them look like shell syntax.
      const name = span.text.split(/[\\/]/).at(-1)!
      const word = (' ' + name).padEnd(span.end - span.start, ' ')
      line.bare = line.bare.slice(0, offset) + word + line.bare.slice(span.end - line.start)
    }
    for (const doc of line.heredocs) {
      const prefix = line.bare.slice(0, doc.offset - line.start)
      doc.consumer = prefix.split(/&&|\|\||[;|]/).at(-1) ?? prefix
    }
  }
  return { lines, heredocs, quotes }
}

export function commandLines(command: string, shellHeredocs = false): CommandLine[] {
  const lines = lexCommand(command).lines
  if (!shellHeredocs) return lines
  const shell = new RegExp(startsCommand('(?:bash|sh)'), 'i')
  return lines.flatMap(line => [line, ...line.heredocs.filter(doc => shell.test(doc.consumer)).flatMap(doc => commandLines(doc.body, true))])
}

// Split on shell operators at their original offsets, so quoted semicolons
// and ampersands never move a raw argument into a different command.
// Split a line at && || ; | & and |&, each segment with the separator after it
// (`end`, '' for the last). The & of a redirection (2>&1, &>log, <&3) is not one.
const SEPARATOR = /&&|\|\||\|&|(?<![<>])&(?!>)|[;|]/g

export function commandSegments(line: { bare: string; raw: string }): { bare: string; raw: string; end: string }[] {
  const out: { bare: string; raw: string; end: string }[] = []
  let start = 0
  for (const separator of line.bare.matchAll(SEPARATOR)) {
    out.push({ bare: line.bare.slice(start, separator.index), raw: line.raw.slice(start, separator.index), end: separator[0] })
    start = separator.index + separator[0].length
  }
  out.push({ bare: line.bare.slice(start), raw: line.raw.slice(start), end: '' })
  return out
}

// Recover arguments only after the bare view establishes the actual command.
// Quote boundaries come from the same lexer, including adjacent quoted pieces.
export function commandWords(raw: string): string[] {
  const parsed = lexCommand(raw)
  const quotes = new Map(parsed.quotes.map(span => [span.start, span]))
  const bare = parsed.lines.map(line => line.bare).join('\n')
  const words: string[] = []
  let word = ''
  let active = false
  for (let i = 0; i < raw.length; ) {
    const span = quotes.get(i)
    if (span) {
      word += span.quote === '"' ? span.text.replace(/\\(["\\$`])/g, '$1') : span.text
      active = true
      i = span.end
    } else if (/\s/.test(raw[i]!)) {
      if (active) words.push(word)
      word = ''
      active = false
      i++
    } else if (raw[i] === '#' && !active && bare[i] === ' ') {
      const end = raw.indexOf('\n', i)
      i = end < 0 ? raw.length : end
    } else {
      word += raw[i] === '\\' && i + 1 < raw.length ? raw[++i]! : raw[i]!
      active = true
      i++
    }
  }
  if (active) words.push(word)
  return words
}

export function commandText(command: string, view: 'raw' | 'bare' | 'scripts' | 'executable' = 'bare'): string {
  if (view === 'raw' || view === 'bare') return commandLines(command, view === 'bare').map(l => l[view]).join('\n')
  const parsed = lexCommand(command)
  const selected: string[] = []
  for (const line of parsed.lines) {
    for (const segment of commandSegments(line)) {
      if (view === 'scripts') {
        if (SCRIPT.test(segment.bare)) selected.push(segment.raw)
      } else {
        // PowerShell arguments are executable code; quoted prose handed to
        // echo, rg, or git is not. Select by command, not by physical line.
        selected.push(/\b(?:pwsh|powershell)(?:\.exe)?\b|\b(?:Start-Process|saps)\b|FileSystem\]::Delete/i.test(segment.bare) ? segment.raw : segment.bare)
      }
    }
    for (const doc of line.heredocs) {
      const runs = view === 'scripts' ? SCRIPT.test(doc.consumer) : EXECUTABLE.test(doc.consumer)
      // A heredoc piped through cat to an interpreter is executable input too.
      const piped = view === 'scripts'
        ? /\|\s*(?:python[\d.]*|py|node)(?:\.exe)?\b/i.test(line.bare)
        : /\|\s*(?:pwsh|powershell)(?:\.exe)?\b/i.test(line.bare)
      if (runs || piped) selected.push(doc.body)
    }
  }
  return selected.join('\n')
}
