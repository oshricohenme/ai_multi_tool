import { expect, test } from 'claude-code/testing'

const SNAP = {
  pid: 4242,
  paused: false,
  seats: { agents: 9, busy: 3, issues: 18, inFlight: 2 },
  issues: [
    { number: 1, step: 'code', waiting: null, blocked: null },
    { number: 2, step: 'review', waiting: null, blocked: null },
    { number: 3, step: 'merge', waiting: 'merge', blocked: null },
    { number: 4, step: 'done', waiting: null, blocked: null },
  ],
  events: [],
}
const ran = (exitCode: number, stdout: string) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
const run = (args: string) => ({ command: 'factory', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } }) as const

test('/factory shows the engine on the status line', async ($, on) => {
  const lines: unknown[] = []
  on('ui.status', (_, e) => { lines.push(e); return { value: undefined } })
  on('process.run', (_, e) => (e.argv.includes('--json') ? ran(0, JSON.stringify(SNAP)) : ran(0, 'factory running (pid 4242)')))
  const { text } = await $.command.run(run(''))
  expect(text).toBe('factory running (pid 4242)')
  expect(JSON.stringify(lines.at(-1))).toContain('Factory: 3/9 agents · 2 in flight · 1 waiting')
})

test('/factory says when the engine is not running', async ($, on) => {
  const lines: unknown[] = []
  on('ui.status', (_, e) => { lines.push(e); return { value: undefined } })
  on('process.run', () => ran(1, 'not running'))
  const { text } = await $.command.run(run('status'))
  expect(text).toBe('not running')
  expect(JSON.stringify(lines.at(-1))).toContain('Factory: not running')
})

test('/factory start runs the CLI start command', async ($, on) => {
  const argvs: string[][] = []
  on('ui.status', () => ({ value: undefined }))
  on('process.run', (_, e) => { argvs.push(e.argv); return e.argv.includes('--json') ? ran(0, JSON.stringify(SNAP)) : ran(0, 'factory started (pid 9)') })
  const { text } = await $.command.run(run('start'))
  expect(text).toBe('factory started (pid 9)')
  expect(argvs[0].slice(-1)).toEqual(['start'])
  expect(argvs[0][1]).toMatch(/bin\/factory\.mjs$/)
})
