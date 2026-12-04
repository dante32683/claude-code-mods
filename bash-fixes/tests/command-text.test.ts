import { test, expect } from 'claude-code/testing'
import { commandLines, commandText, commandWords, lexCommand } from '../hooks/command-text'

test('one lexer records ordered heredocs, delimiter quoting, openers, and bodies', () => {
  const opener = "cat <<E'ND' && rx linux-host <<-'RX'"
  const parsed = lexCommand(`${opener}\nfirst\nEND\n\tsecond\n\tRX\necho done`)
  expect(parsed.lines.map(line => line.raw)).toEqual([opener, 'echo done'])
  expect(parsed.heredocs.map(doc => ({ delimiter: doc.delimiter, quoted: doc.quoted, tabs: doc.tabs, body: doc.body, closed: doc.closed, opener: doc.opener }))).toEqual([
    { delimiter: 'END', quoted: true, tabs: false, body: 'first', closed: true, opener },
    { delimiter: 'RX', quoted: true, tabs: true, body: '\tsecond', closed: true, opener },
  ])
})

test('quoted heredoc-looking text and comments never consume subsequent command lines', () => {
  const command = 'echo "cat <<FAKE" # <<MORE\nfind / -name real'
  expect(lexCommand(command).heredocs).toEqual([])
  expect(commandText(command)).toContain('find / -name real')
  expect(commandText('cat <<< "here string"\ngit stash')).toContain('git stash')
  expect(lexCommand("echo 'literal ; edits' <<EOF\nx\nEOF").heredocs[0]!.consumer).toContain('echo')
  expect(lexCommand("echo 'literal ; edits' <<EOF\nx\nEOF").heredocs[0]!.consumer).not.toContain('edits')
})

test('quoted spans retain offsets, suppress prose, and expose real substitutions', () => {
  const source = 'echo "quoted & text $(adb devices)"; echo \'find /\''
  const parsed = lexCommand(source)
  expect(parsed.quotes.map(span => source.slice(span.start + 1, span.end - 1))).toEqual(parsed.quotes.map(span => span.text))
  expect(commandText(source)).toContain('$(adb devices)')
  expect(commandText(source)).not.toContain('quoted & text')
  expect(commandText(source)).not.toContain('find /')
  expect(commandLines('echo "a\nb"; git stash').map(line => line.bare).join('\n')).toContain('git stash')
  expect(commandWords('git restore -- "file with spaces.txt"')).toEqual(['git', 'restore', '--', 'file with spaces.txt'])
  expect(commandWords("git restore -- file' with 'spaces.txt # quoted pieces")).toEqual(['git', 'restore', '--', 'file with spaces.txt'])
  const executable = '"C:/Android SDK/platform-tools/adb.exe" devices'
  expect(commandText(executable)).toContain('adb.exe')
  expect(commandLines(executable)[0]!.bare.length).toBe(executable.length)
})

test('views distinguish shell commands, executable heredocs, scripts, and data', () => {
  const source = [
    "cat <<'DATA'", 'data-only', 'DATA',
    "outside <<'PS'", 'Start-Process notepad', 'PS',
    "python <<'PY'", "open('x','w').write(open('x').read().replace('a','b'))", 'PY',
    "bash <<'SH'", 'tail -f log', 'SH',
  ].join('\n')
  expect(commandText(source)).toContain('tail -f log')
  expect(commandText(source)).not.toContain('Start-Process')
  expect(commandText(source, 'executable')).toContain('Start-Process notepad')
  expect(commandText(source, 'executable')).not.toContain('data-only')
  expect(commandText(source, 'scripts')).toContain("open('x','w')")
  expect(commandText(source, 'scripts')).not.toContain('Start-Process')
  expect(commandText(source, 'raw')).not.toContain('tail -f log')
})
