import { test, expect } from 'claude-code/testing'
import { commandText } from '../hooks/command-text'
import {
  bareNotepadReason,
  detachedJobReason,
  endlessFollow,
  recycleDialogsReason,
  rewritesFileInScript,
  rootFindReason,
  scriptEditNote,
} from '../hooks/guards'
import { gitHazards } from '../hooks/git-guard'

const what = (command: string, own: string[] = []) => gitHazards(command, own).map(h => h.what)

test('quoted search patterns stay prose across the command guards', () => {
  const search = "rg -n 'git reset --hard|server &|find /|tail -f|git stash' README.md"
  expect(commandText(search, 'bare')).not.toContain('git stash')
  expect(detachedJobReason(search)).toBeUndefined()
  expect(rootFindReason(search)).toBeUndefined()
  expect(endlessFollow(search)).toBeUndefined()
  expect(what(search)).toEqual([])
})

test('cat heredoc data is not executable shell or script input', () => {
  const data = "cat > notes.txt <<'DATA'\ngit reset --hard\nserver &\nfind /\ntail -f log\ngit stash\nDATA"
  expect(commandText(data, 'executable')).not.toContain('git reset --hard')
  expect(detachedJobReason(data)).toBeUndefined()
  expect(rootFindReason(data)).toBeUndefined()
  expect(endlessFollow(data)).toBeUndefined()
  expect(what(data)).toEqual([])
})

test('git -C keeps a quoted checkout path with spaces', () => {
  expect(gitHazards("git -C 'C:/my repo' stash")).toEqual([{ what: 'git stash', dir: 'C:/my repo' }])
})

test('git restore compares the complete quoted path with spaces', () => {
  const command = "git restore -- 'file with spaces.txt'"
  expect(what(command, ['file with spaces.txt'])).toEqual([])
  expect(what(command, ['another file.txt'])).toEqual(['git restore of file with spaces.txt'])
})

test('find still catches a quoted root, while allowing a quoted ordinary search folder', () => {
  expect(rootFindReason("find '/' -name '*.tmp'")).toContain('ff -m')
  expect(rootFindReason("find '/c/Users/me/my repo' -name '*.tmp'")).toBeUndefined()
})

test('tail follow checks the command while preserving a quoted log path', () => {
  expect(endlessFollow("tail -n 0 -f 'C:/logs/build output.log'")).toContain('never exits')
  expect(endlessFollow("timeout 600 tail -f 'C:/logs/build output.log'")).toBeUndefined()
})

test('detach detects the final operator but ignores an ampersand in a quoted filename', () => {
  expect(detachedJobReason("python job.py 'report & notes.txt'")).toBeUndefined()
  expect(detachedJobReason("python job.py 'report & notes.txt' &")).toContain('run_in_background')
})

test('Recycle Bin and Notepad guards inspect only heredocs consumed by a shell', () => {
  const consumers: [string, string][] = [
    [
      "outside <<'PS'\n[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin')\nPS",
      "outside <<'PS'\nStart-Process notepad\nPS",
    ],
    [
      "rx windows-host <<'RX'\n[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')\nRX",
      "rx windows-host <<'RX'\nStart-Process notepad\nRX",
    ],
    [
      "pwsh -NoProfile -Command - <<'PS'\n[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin')\nPS",
      "pwsh -NoProfile -Command - <<'PS'\nStart-Process notepad\nPS",
    ],
  ]
  for (const [recycle, notepad] of consumers) {
    expect(recycleDialogsReason(recycle)).toContain('Recycle Bin')
    expect(bareNotepadReason(notepad)).toContain('notepad.exe')
  }

  const written = "cat > cleanup.ps1 <<'PS'\n[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin')\nStart-Process notepad\nPS"
  expect(recycleDialogsReason(written)).toBeUndefined()
  expect(bareNotepadReason(written)).toBeUndefined()
})

test('rewrite notes cover quoted Python and Node script inputs, not examples or file data', () => {
  const python = [
    "python -c 'from pathlib import Path",
    'p = Path("file with spaces.txt")',
    'text = p.read_text()',
    'p.write_text(text.replace("old", "new"))\'',
  ].join('\n')
  const node = 'node -e \'const fs = require("fs"); const p = "file.txt"; const s = fs.readFileSync(p, "utf8"); fs.writeFileSync(p, s.replace("old", "new"));\''
  expect(rewritesFileInScript(python)).toBe(true)
  expect(scriptEditNote(python)).toContain('edits')
  expect(rewritesFileInScript(node)).toBe(true)
  expect(scriptEditNote(node)).toContain('edits')

  const examples = "rg -n 'python -c \"p.read_text().replace(old, new)\"' README.md"
  const written = "cat > fix.py <<'PY'\np = open('f').read()\nopen('f', 'w').write(p.replace('old', 'new'))\nPY"
  expect(scriptEditNote(examples)).toBeUndefined()
  expect(scriptEditNote(written)).toBeUndefined()
})
