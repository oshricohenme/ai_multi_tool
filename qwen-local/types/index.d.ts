// What the pane shows: bin/qwen-mod status --json and stats --json, as they print them.
export type Kind = 'read' | 'logs' | 'web' | 'images' | 'code'
export type Status = {
  engine: { up: boolean; model: string; name: string; own: boolean; url: string; setup: string; ready: boolean }
  send: Record<Kind, boolean>
  nudge: boolean
  autostart: boolean
}
export type Sums = { jobs: number; failed: number; sent: number; written: number; thinking: number; returned: number; saved: number }
export type Job = {
  t: number
  tool: string
  kind: Kind
  model: string
  task: string
  ok: boolean
  sent: number
  written: number
  thinking: number
  thought: string
  returned: number
  saved: number
  secs: number
}
export type Stats = { totals: { session: Sums; repo: Sums; all: Sums }; jobs: Job[] }
export type View = { status: Status; stats: Stats }

declare module 'claude-code' {
  interface PluginState {
    'qwen-local': { view: Shaped<View | null>; problem: string; open: string }
  }
}
