import type { EngineInterface, Register } from 'claude-code'

// /factory [start|stop|status]: drives the factory CLI (bin/factory.mjs) and keeps the status line current.
// Nothing here calls a model: the engine runs the workflow, this only starts, stops and reads it.
type Snapshot = {
  seats?: { agents: number; busy: number }
  issues?: { step: string; waiting: string | null; blocked: string | null }[]
}

export function statusLine(exitCode: number, stdout: string): string {
  if (exitCode !== 0) return 'Factory: not running'
  try {
    const s: Snapshot = JSON.parse(stdout)
    if (!s.seats || !s.issues) return 'Factory: starting'
    const waiting = s.issues.filter(i => i.waiting).length
    const inFlight = s.issues.filter(i => i.step !== 'done' && !i.waiting && !i.blocked).length
    return `Factory: ${s.seats.busy}/${s.seats.agents} agents · ${inFlight} in flight · ${waiting} waiting`
  } catch {
    return 'Factory: not running'
  }
}

const cli = ($: EngineInterface, ...args: string[]) =>
  $.process.run(['node', `${$.plugin.root}/bin/factory.mjs`, ...args], { timeoutMs: 60_000 })

async function refresh($: EngineInterface) {
  try {
    const ran = await cli($, 'status', '--json')
    $.ui.status(statusLine(ran.exitCode, ran.stdout))
  } catch {
    // the next /factory call tries again
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'factory',
      description: 'Software factory engine: start, stop, or see what it is doing',
      argumentHint: '[start | stop | status]',
    })
    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'factory' }, async ($, e) => {
    const want = e.args.trim().toLowerCase() || 'status'
    if (!['start', 'stop', 'status'].includes(want)) return { text: 'Usage: /factory [start | stop | status]' }
    const ran = await cli($, want)
    await refresh($)
    return { text: (ran.stdout || ran.stderr).trim() }
  })
}
