import type { EngineInterface } from 'claude-code'

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

// The engine supplies an interactive session's scratchpad. Headless sessions
// without one get a folder under the temporary directory, named by session ID.
export async function sessionScratch(
  $: EngineInterface,
  root: () => Promise<string | undefined>,
): Promise<string | undefined> {
  try {
    const dir = (await $.session.info()).scratchpadDir
    if (dir) return dir.includes("'") ? undefined : dir.replaceAll('\\', '/')
    return headlessScratch(await root(), await $.session.id())
  } catch {
    return undefined
  }
}

export function headlessScratch(root: string | undefined, id: string | undefined): string | undefined {
  if (!root || !id || !/^[\w-]+$/.test(id) || root.includes("'")) return undefined
  return `${root.replaceAll('\\', '/').replace(/\/+$/, '')}/claude/headless/${id}/scratchpad`
}

// SCRATCH goes into the session process's environment, which every Bash child
// inherits. That reaches auto mode too, where the command text must stay as
// the classifier reviewed it, so no export prefix can be added there.
let exported: string | undefined
export async function exportScratch($: EngineInterface, path: string | undefined): Promise<void> {
  if (path === undefined || path === exported) return
  try {
    const r = await $.env.set('SCRATCH', path)
    if (r.deny === undefined) exported = path
  } catch {}
}

/** Exports SCRATCH and makes the folder if it's missing; `[` is a builtin, so an existing one costs no process. */
export function withScratch(command: string, path: string | undefined): string {
  if (path === undefined) return command
  return `export SCRATCH=${shellQuote(path)}; [ -d "$SCRATCH" ] || mkdir -p "$SCRATCH"; ${command}`
}
