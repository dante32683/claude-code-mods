// What a subagent is doing, which picks its crab's animation.
export type Activity = 'think' | 'read' | 'search' | 'edit' | 'run' | 'web' | 'done' | 'failed'

// Which headless program a background Bash call launched.
export type RunKind = 'claude' | 'codex'

// Which program a row represents.
export type Account = RunKind

// A `claude -p` or `codex exec` run that a background Bash call launched. Its task's end
// ends the crab. `dirs` are the folders its transcript will appear in (empty when the
// command's folder can't be told), and `path` the transcript once found, before `until`.
// `verify` is the folder a Codex rollout must name as its cwd to be this run's.
export type HeadlessRun = {
  kind: RunKind
  taskId: string
  dirs: string[]
  verify?: string
  path?: string
  until: number
}

// One subagent this session started (`id` its agentId), or a headless run (`run-<task id>`).
export type Crab = {
  id: string
  label: string
  // Picks the crab's color and the tag beside it.
  account: Account
  activity: Activity
  detail: string
  tools: number
  startedAt: number
  endedAt?: number
  // The pose on screen. A new activity's pose loads hidden beside it and takes over
  // once it has had WARM_MS to load (changedAt), so a swap never shows a blank frame.
  shown: Activity
  changedAt: number
  // Its tool calls in flight, and when one last started or ended: a crab with none
  // running for a while goes back to thinking.
  busy?: number
  lastToolAt?: number
  run?: HeadlessRun
}

declare module 'claude-code' {
  interface PluginState {
    'agent-crabs': { crabs: Crab[]; now: number }
  }
}
