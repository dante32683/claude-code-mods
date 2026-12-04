import { test, expect } from 'claude-code/testing'
import {
  recycleDialogsReason,
  guardRmTargets,
  hasExpandedPwshDollar,
  hkcuNote,
  ps1Paths,
  editsHeredocProblem,
  editsReason,
  rxReason,
  detachedJobReason,
  rootFindReason,
  bareNotepadReason,
  endlessFollow,
  longSleepReason,
  longForegroundReason,
  hasUnquotedEditsHeredoc,
  needsErrexit,
  needsPipefail,
  rmAskAdvice,
  openMode,
  rewritesFileInScript,
  scriptEditNote,
  topLevelLines,
  withGuards,
  withPipefail,
} from '../hooks/guards'

const hkcuReadNote = (command: string, scripts: string[] = []) => hkcuNote(command, 'read', scripts)
const hkcuWriteNote = (command: string, scripts: string[] = []) => hkcuNote(command, 'write', scripts)

test('a double-quoted pwsh body with $ is caught', () => {
  expect(hasExpandedPwshDollar('pwsh -NoProfile -Command "1,2 | % { $_ * 10 }"')).toBe(true)
  expect(hasExpandedPwshDollar('cd x && pwsh -NoProfile -Command "Get-Item $env:TEMP"')).toBe(true)
  expect(hasExpandedPwshDollar('powershell.exe -c "$(Get-Date)"')).toBe(false)
})

test('safe pwsh calls pass', () => {
  expect(hasExpandedPwshDollar("pwsh -NoProfile -Command '1,2 | % { $_ * 10 }'")).toBe(false)
  expect(hasExpandedPwshDollar('pwsh -NoProfile -Command "1,2 | % { \\$_ * 10 }"')).toBe(false)
  expect(hasExpandedPwshDollar('pwsh -NoProfile -Command "Get-Date"')).toBe(false)
  expect(hasExpandedPwshDollar('echo "$HOME" && pwsh -Command \'Get-Date\'')).toBe(false)
})

test('Bash interpolation passes; assignments inside PowerShell are caught', () => {
  expect(hasExpandedPwshDollar('S="C:/tmp" && pwsh -NoProfile -Command "Get-Item \'$S/a.ttf\'"')).toBe(false)
  expect(hasExpandedPwshDollar('export DIR=/x; pwsh -Command "ls ${DIR}"')).toBe(false)
  expect(hasExpandedPwshDollar('for f in *.ttf; do pwsh -Command "Get-Item $f"; done')).toBe(false)
  expect(hasExpandedPwshDollar('S=1 && pwsh -Command "\\$g = 2; $S + \\$g"')).toBe(false)
  // Set elsewhere, a PowerShell variable without its backslash, or a subexpression.
  expect(hasExpandedPwshDollar('pwsh -Command "Get-Item \'$S/a.ttf\'"')).toBe(false)
  expect(hasExpandedPwshDollar('S=1 && pwsh -Command "$g = 2; $S + $g"')).toBe(true)
  expect(hasExpandedPwshDollar('S=1 && pwsh -Command "$(Get-Date)"')).toBe(false)
})

test('pwsh calls quoted in a heredoc body pass', () => {
  expect(hasExpandedPwshDollar("edits <<'EDITS'\n=== t.ts\n+++ new\npwsh -Command \"$x\"\nEDITS")).toBe(false)
  expect(hasExpandedPwshDollar("cat > a.md <<'EOF'\npwsh -c \"$env:TEMP\"\nEOF\npwsh -Command 'Get-Date'")).toBe(false)
  // The command line after the heredoc is still checked.
  expect(hasExpandedPwshDollar("cat > a.md <<'EOF'\ntext\nEOF\npwsh -Command \"$env:TEMP\"")).toBe(true)
})

test('an unquoted edits heredoc is caught', () => {
  expect(hasUnquotedEditsHeredoc('edits <<EDITS\n=== a\nEDITS')).toBe(true)
  expect(hasUnquotedEditsHeredoc('cd x && edits << EOF\n=== a\nEOF')).toBe(true)
  expect(hasUnquotedEditsHeredoc("edits <<'EDITS'\n=== a\nEDITS")).toBe(false)
  expect(hasUnquotedEditsHeredoc('edits <<"EDITS"\n=== a\nEDITS')).toBe(false)
  expect(hasUnquotedEditsHeredoc('edits --retry f && cat <<EOF\nx\nEOF')).toBe(false)
  expect(hasUnquotedEditsHeredoc('python edits.py <<EOF\nx\nEOF')).toBe(false)
  // Mentions in heredoc bodies, quotes and comments pass.
  expect(hasUnquotedEditsHeredoc("edits <<'EDITS'\n=== a\n--- old\ncd x && edits << EOF\n+++ new\ny\nEDITS")).toBe(false)
  expect(hasUnquotedEditsHeredoc("cat > doc.md <<'EOF'\nedits <<EDITS\nEOF")).toBe(false)
  expect(hasUnquotedEditsHeredoc('git commit -m "refuse edits <<EDITS"')).toBe(false)
  expect(hasUnquotedEditsHeredoc('# edits <<EOF is wrong')).toBe(false)
  expect(hasUnquotedEditsHeredoc('echo use edits <<X')).toBe(false)
  expect(hasUnquotedEditsHeredoc('edits <<E"DITS"\nx\nEDITS')).toBe(false)
  // Unquoted forms that still expand are caught.
  expect(hasUnquotedEditsHeredoc('x=`edits <<X\na\nX`')).toBe(true)
  expect(hasUnquotedEditsHeredoc('edits 2>&1 <<EDITS\na\nEDITS')).toBe(true)
  expect(hasUnquotedEditsHeredoc('\\edits <<EDITS\na\nEDITS')).toBe(true)
  expect(hasUnquotedEditsHeredoc('out=$(edits <<X\na\nX)')).toBe(true)
  expect(hasUnquotedEditsHeredoc("cat <<'EOF'\nx\nEOF\nedits <<EDITS\na\nEDITS")).toBe(true)
})

test('an edits heredoc that ends early or never ends is caught', () => {
  const doc = "edits <<'EDITS'\n=== a\n--- old\nx\n+++ new\nEDITS\ny\nEDITS"
  expect(editsHeredocProblem(doc)).toEqual({ kind: 'repeated', delimiter: 'EDITS' })
  expect(editsHeredocProblem("edits <<'EDITS'\n=== a\nEOF\necho done")).toEqual({ kind: 'unclosed', delimiter: 'EDITS' })
  expect(editsHeredocProblem("edits <<'EDITS'\n=== a\nedits <<'EDITS'\n=== b\nEDITS")).toEqual({ kind: 'merged', delimiter: 'EDITS' })
  // A doc that shows an edits call with another delimiter is fine.
  expect(editsHeredocProblem("edits <<'END'\n=== a\n+++ new\nedits <<'EDITS'\nEND")).toBeUndefined()
  // Fine: one call, two calls with the same delimiter, other heredocs after.
  expect(editsHeredocProblem("edits <<'EDITS' && make\n=== a\nEDITS")).toBeUndefined()
  expect(editsHeredocProblem("edits <<'EDITS'\n=== a\nEDITS\nedits <<'EDITS'\n=== b\nEDITS")).toBeUndefined()
  expect(editsHeredocProblem("edits <<'EDITS'\n=== a\nEDITS\ncat <<'EOF'\nEDITS\nEOF")).toBeUndefined()
  expect(editsHeredocProblem("cat <<'EOF'\nedits <<'EDITS'\nEOF")).toBeUndefined()
})

test('commands get the guards sourced first', () => {
  expect(withGuards('rg x', 'C:\\Users\\d\\project\\bash-fixes')).toBe(
    "source 'C:/Users/d/project/bash-fixes/hooks/guards.sh' 2>/dev/null; rg x",
  )
})

test('rm and rmdir targets that start with a variable get the :? guard', () => {
  expect(guardRmTargets('S="C:/x" && rm -f "$S"/*.png && python a.py')).toBe(
    'S="C:/x" && rm -f "${S:?}"/*.png && python a.py',
  )
  expect(guardRmTargets('rm -rf $OUT/build ${TMPD}/a "$D/b"')).toBe('rm -rf ${OUT:?}/build ${TMPD:?}/a "${D:?}/b"')
  expect(guardRmTargets('cd x; rmdir "${DIR}"/empty')).toBe('cd x; rmdir "${DIR:?}"/empty')
  expect(guardRmTargets('if true; then rm -f "$S"/a; fi')).toBe('if true; then rm -f "${S:?}"/a; fi')
  expect(guardRmTargets('echo hi | (rm -- "$S"/x)')).toBe('echo hi | (rm -- "${S:?}"/x)')
  expect(guardRmTargets('a\n  rm "$S"/x\nb "$S"/y')).toBe('a\n  rm "${S:?}"/x\nb "$S"/y')
  expect(guardRmTargets('D=/mnt/c/x; wsl.exe -e bash -c "cd \'/mnt/c\' && rm -f $D/*.png && ls $D"')).toBe(
    'D=/mnt/c/x; wsl.exe -e bash -c "cd \'/mnt/c\' && rm -f ${D:?}/*.png && ls $D"',
  )
  expect(guardRmTargets('bash -c "rm -rf $S/x"')).toBe('bash -c "rm -rf ${S:?}/x"')
  expect(guardRmTargets("sh -c 'rm -rf \"$S\"/x'")).toBe("sh -c 'rm -rf \"${S:?}\"/x'")
})

test('other words and commands stay as written', () => {
  for (const command of [
    'rm -f "$S"', // no / after the variable: the check doesn't fire
    'rm -f "${S:?}"/x',
    'rm -f "${S:-/tmp}"/x',
    'rm -f "$1"/x',
    "rm -f '$S'/x",
    'cp "$S"/a b && echo "$S"/b',
    'find . -exec rm {} \;',
    'git rm "$S"/x', // rm is an argument to git, not a command
    'firm "$S"/x',
    'echo "rm $S/x"', // rm inside a plain string
    'bash -c "ls $S/x && echo ok"', // a -c script without rm
  ]) {
    expect(guardRmTargets(command)).toBe(command)
  }
})

test('rm asks the guard cannot clear get advice', () => {
  // The dialog line and the longer message Claude Code 2.1.304 gives.
  for (const reason of [
    'This shell -c script runs rm and could not be checked',
    'This command passes a shell -c script that runs rm, and Claude Code could not check the script for dangerous removals. Approve only if you have read the script.',
    'Dangerous rm operation in a shell -c script: its target is built from a variable or command output known only when it runs',
  ]) {
    expect(rmAskAdvice(reason)).toContain('own Git Bash command')
  }
  const home = rmAskAdvice(
    "Dangerous rm operation detected in `rm -rf \"$HOME\"/x`. The target '\"$HOME\"/x' is a shell variable expansion: when $HOME is unset or empty it becomes `/`. This requires explicit approval and cannot be auto-allowed by permission rules.\n\nmore",
  )
  expect(home).toContain('literal absolute path')
  expect(home).not.toContain('more')
  expect(home).not.toContain('requires explicit approval')
})

test('the double-dollar-paren parser failure gets advice only when no rm runs', () => {
  const reason =
    'This command could not be checked for dangerous rm operations: the shell may read it differently than it was parsed. This requires explicit approval.'
  const dd = '$$' + '('
  const edit = `edits <<'E'\n=== a.js\n--- old\nx\n+++ new\nfor (const el of ${dd}".c")) el.x = 1;\nE`
  expect(rmAskAdvice(reason, edit)).toContain('Write tool')
  expect(rmAskAdvice(reason, `rm -f a && echo '${dd}b)'`)).toBeUndefined()
  expect(rmAskAdvice(reason, 'echo hi')).toBeUndefined()
  expect(rmAskAdvice(reason)).toBeUndefined()
})

test('other asks pass through', () => {
  expect(rmAskAdvice(undefined)).toBeUndefined()
  expect(rmAskAdvice('A permission rule denies a command in this shell -c script')).toBeUndefined()
  expect(rmAskAdvice("Dangerous rm operation detected: '/'")).toBeUndefined()
  expect(rmAskAdvice("Dangerous rm operation detected in `rm -rf /`. The target '/' is the filesystem root.")).toBeUndefined()
  expect(rmAskAdvice('Command contains a git push')).toBeUndefined()
})

test('pipefail turns on where a pipeline gates what follows', () => {
  expect(withPipefail('npm test | tail -1 && git commit -m x')).toBe('set -o pipefail; npm test | tail -1 && git commit -m x')
  expect(needsPipefail('git push -q 2>&1 | tail -1')).toBe(true)
  expect(needsPipefail('git -C repo commit -qm x | tail -1; git log -1')).toBe(true)
  expect(needsPipefail('check | grep ok || echo failed')).toBe(true)
})

test('pipefail stays off for plain pipelines and chains without a pipe', () => {
  for (const c of ['rg x | head -5', 'git log --oneline | head -3', 'a && b || c', 'ls; git status | head', 'cmd |& tee log', 'set -o pipefail; a | b && c'])
    expect(needsPipefail(c)).toBe(false)
  expect(withPipefail('rg x | wc -l')).toBe('rg x | wc -l')
})

test('errexit turns on when a git write follows other top-level lines', () => {
  expect(needsErrexit("python edit.py\ngit commit -qam x")).toBe(true)
  expect(needsErrexit("cd repo\nmake check\ngit push")).toBe(true)
  expect(needsErrexit("edits <<'EOF'\n=== a.md\nEOF\ngit -C r commit -qam x")).toBe(true) // a line after the heredoc
  expect(needsErrexit('git commit -m "subject\n\nbody"')).toBe(false) // quoted text is one shell command
  expect(needsErrexit('set -euo pipefail\nmake\ngit push')).toBe(true) // its own set -e does nothing in the tool's shell
})

test('errexit stays off for one-line chains, heredoc bodies, and commands without a git write', () => {
  for (const c of [
    'npm test && git commit -qam x',
    "edits <<'EOF' && git commit -qam x && git push\n=== a.md\n--- old\nx\n+++ new\ny\nEOF",
    "cat > f <<-EOF && git add f && git commit -qm f\n\tbody\n\tEOF\n",
    'python a.py \\\n  --flag && git commit -qam x',
    'npm test &&\n  git push',
    '# comment\n\ngit push',
    'cd repo\ngit status\ngit log -1',
  ])
    expect(needsErrexit(c)).toBe(false)
  expect(topLevelLines("a <<'X' && b <<Y\nx body\nX\ny body\nY\nc")).toBe(2)
  expect(topLevelLines('cat <<< "here string"\ngit push')).toBe(2)
})

test('the edits refusal reason is shared by the check and the call backstop', () => {
  expect(editsReason("edits <<EDITS; echo done\n=== a\nEDITS")).toContain("Quote the edits heredoc delimiter")
  expect(editsReason("edits <<'EDITS'\n=== a\nEDITS")).toBeUndefined()
})

test('a tail -f watch with no end is refused', () => {
  for (const c of ["tail -n +1 -f log | grep --line-buffered -E 'EXIT='", 'tail -F gate.log', 'tail --follow=name x.log | grep x', 'tail -n0 -qF a b'])
    expect(endlessFollow(c)).toContain('never exits')
})

// The shape from the chat that prompted the guard (2026-10-28).
const SLICE_SCRIPT = [
  "cd src && python - <<'EOF'",
  "p='em_core.c'",
  "t=open(p,encoding='latin-1').read()",
  "old=t[t.index('static int parse('):t.index('void em_digits(')]",
  "t=t.replace(old,'''new body''')",
  "open(p,'w',encoding='latin-1',newline='\\n').write(t)",
  'EOF',
  'gcc -std=c89 -c em_core.c',
].join('\n')

test('an inline script that rewrites a file in place gets an advisory note', () => {
  expect(rewritesFileInScript(SLICE_SCRIPT)).toBe(true)
  for (const c of [
    "python3 - <<'EOF'\nfrom pathlib import Path\np=Path('a.md')\ns=p.read_text()\np.write_text(s.replace('x','y'))\nEOF",
    "python -c \"import re;s=open('a.c').read();open('a.c','w').write(re.sub('x','y',s))\"",
    "python <<'EOF'\nwith open(f) as h: s=h.read()\nwith open(f, mode='w') as h: h.write(s.replace('a','b'))\nEOF",
    "node -e \"const fs=require('fs');const s=fs.readFileSync(p,'utf8');fs.writeFileSync(p,s.replace('a','b'))\"",
    "py -3 - <<'EOF'\nfor f in files:\n    t=open(f).read()\n    open(f,'w').write(t.replace('a','b'))\nEOF",
    "python - <<'EOF'\nt=open(\"a.md\").read()\nopen('a.md','w').write(t.replace('a','b'))\nEOF",
    // A file written by cat first doesn't hide the real edit after it.
    "cat > a.txt <<'EOF'\nhello\nEOF\npython - <<'EOF'\nt=open('a.md').read()\nopen('a.md','w').write(t.replace('a','b'))\nEOF",
  ])
    expect(rewritesFileInScript(c)).toBe(true)
  expect(scriptEditNote(SLICE_SCRIPT)).toBe('bash-fixes: this script rewrote a file with replace or slicing, which skips a missing match without an error. Check the result (`git diff`). `edits` does this job and fails loudly on a miss.')
})

test('scripts that read or write elsewhere pass', () => {
  for (const c of [
    "python - <<'EOF'\nt=open('a.c').read()\nprint(t.index('parse'))\nEOF", // reads only
    "python - <<'EOF'\nt=open('tmpl.md').read()\nopen('out.md','w').write(t.replace('X','1'))\nEOF", // another file
    "python - <<'EOF'\nimport json\nd=json.load(open(p))\nd['a']=1\njson.dump(d,open(p,'w'))\nEOF", // no text change
    'python scripts/fix.py a.c', // a saved script isn't read
    "cat > notes.md <<'EOF'\nt=open(p).read(); open(p,'w').write(t.replace('a','b'))\nEOF", // no interpreter runs it
    "edits <<'EDITS'\n=== a.md\n--- old\nx\n+++ new\ny\nEDITS",
    // A JSON round trip after writing a JS file whose source holds .replace( (2026-11-03).
    "cat > src/quiz.js <<'EOF'\nconst BASE = src.replace(/[^/]*$/, '')\nEOF\nnode -e 'const fs=require(\"fs\");const p=JSON.parse(fs.readFileSync(\"package.json\"));p.x=1;fs.writeFileSync(\"package.json\",JSON.stringify(p))'",
  ])
    expect(rewritesFileInScript(c)).toBe(false)
})

test('open modes come from the argument after the path or mode=', () => {
  expect(openMode(" encoding='latin-1'")).toBe('r')
  expect(openMode(" 'w', encoding='utf-8'")).toBe('w')
  expect(openMode(' encoding="utf-8", mode="a"')).toBe('a')
  expect(openMode(undefined)).toBe('r')
})

test('tail with an end, or without follow, passes', () => {
  for (const c of ['timeout 600 tail -f log', 'tail --pid=123 -f log', 'tail -n 20 log', "until grep -q 'EXIT=' log; do sleep 5; done", 'tail -n +5 file | head -f2'])
    expect(endlessFollow(c)).toBeUndefined()
})

test('HKCU reads get the stale-copy note; writes, explorer, and outside do not', () => {
  expect(hkcuReadNote('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"')).toContain('outside')
  expect(hkcuReadNote("pwsh -NoProfile -Command \"Get-ItemProperty 'HKCU:\\Software\\X'\"")).toBeDefined()
  expect(hkcuReadNote('pwsh -NoProfile -File check.ps1', ['Get-ItemProperty HKCU:\\Software\\X'])).toBeDefined()
  expect(hkcuReadNote("outside <<'PS'\nGet-ItemProperty HKCU:\\Software\\X\nPS")).toBeUndefined()
  expect(hkcuReadNote('reg query "HKLM\\Software\\X"')).toBeUndefined()
  expect(hkcuReadNote('reg query HKCU\\Environment')).toBeUndefined()
  expect(hkcuReadNote('echo HKCU is the user hive')).toBeUndefined()
})

test('HKCU writes get the package-registry note', () => {
  expect(hkcuWriteNote('reg add "HKCU\\Software\\X" /v A /d 1 /f')).toContain('outside')
  const installer = "$key = 'HKCU:\\Control Panel\\Cursors'\nSet-ItemProperty $key Arrow x"
  expect(hkcuWriteNote('pwsh -NoProfile -File install.ps1', [installer])).toBeDefined()
  expect(hkcuWriteNote('pwsh -NoProfile -File install.ps1', ['Get-ItemProperty HKCU:\\Software\\X'])).toBeUndefined()
  expect(hkcuWriteNote('outside install.ps1', [installer])).toBeUndefined()
  expect(ps1Paths('pwsh -NoProfile -File "C:/a b/install.ps1" -X 1')).toEqual(['C:/a b/install.ps1'])
  expect(ps1Paths("powershell -ExecutionPolicy Bypass -File ./x.ps1; pwsh -c \"& 'y.ps1'\"")).toEqual(['./x.ps1', 'y.ps1'])
  expect(ps1Paths('cat > x.ps1 <<EOF\nSet-ItemProperty HKCU:\\X A 1\nEOF\npwsh -File x.ps1')).toEqual(['x.ps1'])
  expect(ps1Paths('python make.py x.ps1')).toEqual([])
  expect(ps1Paths('outside x.ps1')).toEqual([])
  expect(hkcuWriteNote("pwsh -NoProfile -Command 'Set-ItemProperty HKCU:\\Software\\X A 1'")).toBeDefined()
  // The path in a variable, as $k = "HKCU:\..."; New-Item $k; Set-ItemProperty $k ...
  expect(hkcuWriteNote("pwsh -Command '$k = \"HKCU:\\Software\\X\"; New-Item $k -Force; Set-ItemProperty $k A 1'")).toBeDefined()
  expect(hkcuWriteNote("pwsh -Command '[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey(\"Software\\X\").SetValue(\"A\", 1)'")).toBeDefined()
  expect(hkcuWriteNote('python -c "import winreg; k = winreg.CreateKey(winreg.HKEY_CURRENT_USER, r\'Software\\X\')"')).toBeDefined()
  expect(hkcuWriteNote('reg delete "HKEY_CURRENT_USER\\Software\\X" /f')).toBeDefined()
})

test('HKCU reads, HKCU\\Environment, HKLM, Explorer hand-offs, and heredoc bodies pass', () => {
  expect(hkcuWriteNote('reg query "HKCU\\Software\\X"')).toBeUndefined()
  expect(hkcuWriteNote("pwsh -Command 'Get-ItemProperty HKCU:\\Software\\X'")).toBeUndefined()
  expect(hkcuWriteNote('reg add "HKCU\\Environment" /v Path /d x /f')).toBeUndefined()
  expect(hkcuWriteNote("pwsh -Command '[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(\"Environment\", $true).SetValue(\"Path\", $p)'")).toBeUndefined()
  expect(hkcuWriteNote('reg add "HKLM\\SOFTWARE\\X" /v A /d 1 /f')).toBeUndefined()
  expect(hkcuWriteNote("printf 'reg add HKCU\\\\Software\\\\X /v A /d 1 /f\\r\\n' > x.cmd && explorer.exe x.cmd")).toBeUndefined()
  expect(hkcuWriteNote("outside <<'PS'\nSet-ItemProperty HKCU:\\Software\\X A 1\nPS")).toBeUndefined()
  expect(hkcuWriteNote("outside fix.ps1 && reg add HKCU\\Software\\X /v A /d 1 /f")).toBeUndefined()
  expect(hkcuWriteNote("cat > fix.ps1 <<'EOF'\nSet-ItemProperty HKCU:\\Software\\X A 1\nEOF")).toBeUndefined()
  expect(hkcuWriteNote('rg -n "HKCU" notes.md && New-Item -ItemType Directory x')).toBeUndefined()
  // A known false positive, harmless since the note never blocks: an HKCU path that is only searched for.
  expect(hkcuWriteNote("rg -n 'HKCU:\\Software' notes.md && New-Item -ItemType Directory x")).toBeDefined()
})

test('a job detached with & or nohup is refused', () => {
  for (const c of [
    './gradlew.bat assemble > log 2>&1 &',
    'cd x && (claude 2 -p < p.md > r.md; echo rc=$?) &\necho launched',
    'nohup ./gradlew.bat build > log 2>&1 &',
    'A=1 nohup python job.py',
    'sleep 60 & # watcher',
  ])
    expect(detachedJobReason(c)).toContain('run_in_background')
})

test('&&, redirects, quoted &, and a later wait pass', () => {
  for (const c of [
    'make && make test',
    'cmd > log 2>&1',
    'cmd &> log',
    'cmd |& tee log',
    "echo 'a & b'",
    'echo "x &"',
    'a & b & wait',
    "cat <<'EOF'\nrun &\nEOF",
  ])
    expect(detachedJobReason(c)).toBeUndefined()
})

test('rxReason refuses an unquoted or early-ending rx heredoc', () => {
  expect(rxReason('rx windows-host <<RX\nGet-Item $env:TEMP\nRX')).toContain('Quote the rx heredoc')
  expect(rxReason('rx linux-host -C /tmp --keep-going <<EOF\necho $HOME\nEOF')).toContain('Quote the rx heredoc')
  expect(rxReason("rx windows-host <<'RX'\nGet-Item $env:TEMP\nRX")).toBeUndefined()
  expect(rxReason("rx linux-host -C /tmp <<'RX' > log 2>&1\necho $HOME\nRX")).toBeUndefined()
  expect(rxReason("rx linux-host <<'RX'\necho a\nRX\necho b\nRX")).toContain('ends the rx heredoc early')
  expect(rxReason('rx linux-host -- ls /tmp')).toBeUndefined()
  expect(rxReason('cat <<EOF\nrx\nEOF')).toBeUndefined()
  expect(rxReason('echo prefix <<EOF\nx\nEOF')).toBeUndefined()
})

test('review 2026-11-06: a mid-line & detaches too, comments and redirects pass', () => {
  for (const c of ['server & sleep 2; curl x', 'ls & ls', 'setsid foo & disown', 'sleep 10&'])
    expect(detachedJobReason(c)).toContain('run_in_background')
  for (const c of ['cmd >&2', 'cmd 2>&1 | tail', 'cmd <&3', 'make # build & test', 'a & b\nwait'])
    expect(detachedJobReason(c)).toBeUndefined()
})

test('operators inside multi-line quoted text pass; real ones outside it are still refused', () => {
  for (const c of [
    "bash build.sh windows-host '$env:TEMP = \"D:\\tmp\"\n& cargo build *> log.txt\n& { git status }'",
    "pwsh -NoProfile -Command '\n& $exe install\nGet-Item x *> out.txt\n'",
    'pwsh -Command "\n& \\"C:/x.exe\\" run\n"',
    "echo $'it\\'s & fine'",
    "# don't stop\nls",
    'echo ${#arr[@]} && ls',
  ])
    expect(detachedJobReason(c)).toBeUndefined()
  for (const c of ["echo 'a\nb' & sleep 1", "pwsh -c '\nx\n' &", "# it's a note\nserver &", 'echo "multi\nline" ; job &'])
    expect(detachedJobReason(c)).toContain('run_in_background')
  expect(rootFindReason("echo 'find /\n' && find / -name x")).toBeDefined()
  expect(rootFindReason("rx windows-host 'find /\nx'")).toBeUndefined()
})

test("review 2026-11-06: the )\" closing a $(cat <<'EOF') commit message isn't a second line", () => {
  expect(topLevelLines("git commit -m \"$(cat <<'EOF'\nsubject\n\nbody\nEOF\n)\"")).toBe(1)
  expect(topLevelLines("git add a\ngit commit -m \"$(cat <<'EOF'\nx\nEOF\n)\"")).toBe(2)
})

test("a bare Start-Process notepad is refused, since Git's extensionless notepad script wins", () => {
  for (const c of ['pwsh -NoProfile -Command "Start-Process notepad"', "saps 'notepad'", 'Start-Process -FilePath notepad -Wait'])
    expect(bareNotepadReason(c)).toContain('notepad.exe')
  for (const c of ["outside <<'PS'\nStart-Process notepad.exe\nPS", 'Start-Process (Join-Path $env:WINDIR System32\\notepad.exe)', 'Start-Process notepad++', 'Start-Process "C:\\Windows\\notepad.exe"'])
    expect(bareNotepadReason(c)).toBeUndefined()
})

test('find from the root or a whole drive is refused', () => {
  for (const c of ['find / -name x', 'find /c/ -name x', 'ls; find /d -type f', '/usr/bin/find -L / -name x', 'x=$(find / -name y)'])
    expect(rootFindReason(c)).toContain('ff -m')
  for (const c of ['find . -name x', 'find /c/Users/example/dev -name x', 'wsl -e find / -name x', 'git log --grep "find /"', "cat <<'E'\nfind /\nE"])
    expect(rootFindReason(c)).toBeUndefined()
})

test('recycleDialogsReason refuses VB deletes that can skip the Recycle Bin', () => {
  expect(recycleDialogsReason(`pwsh -Command '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, "OnlyErrorDialogs", "SendToRecycleBin")'`)).toContain('Recycle Bin')
  expect(recycleDialogsReason("outside <<'PS'\n[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin')\nPS")).toBeDefined()
  expect(recycleDialogsReason('[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, 2)')).toBeDefined()
  expect(recycleDialogsReason('rg -n "VB `DeleteDirectory` with `OnlyErrorDialogs`" docs/')).toBeUndefined()
  expect(recycleDialogsReason("(New-Object -ComObject Shell.Application).Namespace(10).MoveHere('C:\\x')")).toBeUndefined()
})

test('the PowerShell dollar refusal targets only its own variables and assignments', () => {
  for (const variable of ['$_', '$env:TEMP', '$null', '$true', '$false', '$PSItem', '$LASTEXITCODE', '$args', '$Error', '$PSScriptRoot', '$eRrOr']) {
    expect(hasExpandedPwshDollar(`pwsh -c "Write-Output ${variable}"`)).toBe(true)
    expect(hasExpandedPwshDollar(`pwsh -c "Write-Output \\${variable}"`)).toBe(false)
  }
  expect(hasExpandedPwshDollar('pwsh -c "$thing = 1; Write-Output $THING"')).toBe(true)
  expect(hasExpandedPwshDollar('rg \'foo; pwsh -Command "$null"\' notes.md')).toBe(false)
  for (const command of ['pwsh -c "echo $HOME ${X} $(date) $ordinary"', 'echo \'pwsh -Command "echo $null"\'', 'pwsh -c "echo $nullish $envName"'])
    expect(hasExpandedPwshDollar(command)).toBe(false)
})

test('guards ignore quoted mentions and data heredocs, while shell heredocs execute', () => {
  const samples = [
    { text: 'nohup server &', check: detachedJobReason },
    { text: 'find / -name x', check: rootFindReason },
    { text: 'tail -f log', check: endlessFollow },
  ]
  for (const { text, check } of samples) {
    expect(check(`echo '${text}'`)).toBeUndefined()
    expect(check(`cat <<'DATA'\n${text}\nDATA`)).toBeUndefined()
    expect(check(`bash <<'SCRIPT'\n${text}\nSCRIPT`)).toBeDefined()
  }
  expect(rootFindReason('echo "$(find / -name real)"')).toBeDefined()
  expect(detachedJobReason('echo "$(server &)"')).toBeDefined()
})

test('Notepad and Recycle Bin checks see executable heredocs, without matching quoted prose', () => {
  const recycle = '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, "OnlyErrorDialogs", "SendToRecycleBin")'
  for (const consumer of ['outside', 'rx windows-host', 'pwsh -Command -', 'cat | pwsh -Command -']) {
    expect(bareNotepadReason(`${consumer} <<'PS'\nStart-Process notepad\nPS`)).toBeDefined()
    expect(recycleDialogsReason(`${consumer} <<'PS'\n${recycle}\nPS`)).toBeDefined()
  }
  expect(bareNotepadReason("cat > x.ps1 <<'PS'\nStart-Process notepad\nPS")).toBeUndefined()
  expect(recycleDialogsReason(`cat > x.ps1 <<'PS'\n${recycle}\nPS`)).toBeUndefined()
  expect(bareNotepadReason("echo 'Start-Process notepad'")).toBeUndefined()
  expect(recycleDialogsReason(`echo '${recycle}'`)).toBeUndefined()
  expect(bareNotepadReason("pwsh -Command '\nStart-Process notepad\n'")).toBeDefined()
  expect(recycleDialogsReason(`pwsh -Command '\n${recycle}\n'`)).toBeDefined()
})

test('the rewrite note uses actual Python and Node inputs, including multiple heredocs', () => {
  const rewrite = "open('x','w').write(open('x').read().replace('a','b'))"
  expect(scriptEditNote(`cat <<'DATA' && python <<'PY'\nexample\nDATA\n${rewrite}\nPY`)).toBeDefined()
  expect(scriptEditNote(`echo "python -c ${rewrite}"`)).toBeUndefined()
  expect(scriptEditNote(`echo "${rewrite}" && python -c 'print(1)'`)).toBeUndefined()
})

test('malformed paired heredocs explain Bash body order for rx and edits', () => {
  expect(rxReason("edits <<'EDITS' && rx linux-host <<'RX'\necho remote\nRX\n=== file\nEDITS")).toBe(
    'This line opens two heredocs (EDITS, then RX), and Bash reads their bodies in that order: the EDITS text first, ended by EDITS, then the next, ended by RX. Put the bodies in that order, or run rx as its own command.',
  )
  expect(editsReason("rx linux-host <<'RX' && edits <<'EDITS'\n=== file\nEDITS\necho remote\nRX")).toBe(
    'This line opens two heredocs (RX, then EDITS), and Bash reads their bodies in that order: the RX text first, ended by RX, then the next, ended by EDITS. Put the bodies in that order, or run edits as its own command.',
  )
  expect(rxReason("edits <<'EDITS' && rx linux-host <<'RX'\n=== file\nEDITS\necho remote\nRX")).toBeUndefined()
})

test('a foreground sleep of 25 s or more is refused, as Claude Code itself would', () => {
  for (const c of ['sleep 30', 'sleep 25; tail -5 log', 'sleep 60 && cat out.txt', 'sleep 45.5\ncat x']) {
    expect(longSleepReason(c)).toContain('Blocked: sleep')
  }
  for (const c of ['sleep 20; tail log', 'sleep 2', 'cd x && sleep 30', 'until grep -q done log; do sleep 30; done', 'echo sleep 30', 'sleep 30s']) {
    expect(longSleepReason(c)).toBeUndefined()
  }
})

test('a foreground call that clearly runs past 2 minutes is refused, and a quick one never is', () => {
  const slowSuite =
    'cd ~/Documents/example-project/src/widgets/tests && timeout 900 python -m unittest discover -s . -p "test_*.py" 2>&1 | tail -15; cd .. && ls tools'
  for (const c of [slowSuite, 'timeout 300 curl -s x', 'FOO=1 timeout -k 5 3m make', 'timeout --signal=KILL 1h ./run.sh',
    'codex exec -C ~/dev/x - < p.md > log 2>&1',
    'cd app && ./gradlew assembleDebug', 'gradlew.bat installDebug', 'cargo build --release']) {
    expect(longForegroundReason(c)).toContain('Blocked: this foreground call')
  }
  expect(longForegroundReason('git status', 180000)).toContain('its timeout is 180000 ms')
  for (const c of ['timeout 60 pytest', 'timeout 120 codex exec - < p.md', 'timeout 2m make', 'python -m unittest discover -s tests',
    'codex exec - < p.md > log 2>&1 & echo started', 'echo "timeout 900 x"', 'codex --help', 'cargo build', './gradlew tasks',
    'rg -n "timeout 900" src', 'git log --oneline -5']) {
    expect(longForegroundReason(c)).toBeUndefined()
  }
  expect(longForegroundReason('make', 120000)).toBeUndefined()
})
