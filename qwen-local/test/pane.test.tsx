import { expect, test } from 'claude-code/testing'

/* eslint-disable @typescript-eslint/no-explicit-any -- inputs and results of several tools */
const sums = { jobs: 2, failed: 0, sent: 41200, written: 0, thinking: 900, returned: 300, saved: 40700 }
const job = {
  t: 1, tool: 'ask', kind: 'logs', model: 'm', task: 'first error', ok: true, sent: 41200, written: 0, thinking: 900,
  thought: 'The linker fails first.', returned: 300, saved: 40700, secs: 12.4,
}
const status = (over: object = {}) => ({
  engine: { up: true, model: 'org/Qwen-4bit', name: '4bit', own: true, url: 'http://127.0.0.1:8001', setup: '', ready: true },
  send: { read: true, logs: true, web: true, images: true, code: true },
  nudge: true,
  autostart: true,
  ...over,
})

// Stands in for bin/qwen-mod: keeps the calls made and answers status, stats and everything else.
function engine(on: any, st: any = status()) {
  const calls: string[][] = []
  const said: string[] = []
  on('process.run', (_: any, e: any) => {
    const args = (e.argv as string[]).slice(1)
    calls.push(args)
    if (args[0] === 'set') st.send[args[1]!.slice(5)] = args[2] === 'on'
    const stdout =
      args[0] === 'status' ? JSON.stringify(st)
      : args[0] === 'stats' ? JSON.stringify({ totals: { session: sums, repo: sums, all: sums }, jobs: [job] })
      : 'answer'
    return { value: { exitCode: args.includes('fail') ? 1 : 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.info', () => ({ value: { transcriptPath: '/x/abc.jsonl' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('tool.register', (_: any, e: any) => ({ value: { tool: e.name } }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', (_: any, e: any) => {
    said.push(e.text)
    return { value: undefined }
  })
  on('tool.call', () => ({ result: 'ok' }))
  return { calls, said }
}
const start = ($: any) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const once = async ($: any, input: object) => {
  const r = (await $.tool.call(input)) as any
  return r.deny !== undefined || r.isError === true
}
const log = { tool: 'Read', file_path: '/a/build.log' }
const web = { tool: 'WebSearch', query: 'x' }

test('log, web and image calls bounce once, then go through', async ($, on) => {
  engine(on)
  await start($)
  for (const input of [log, web, { tool: 'Read', file_path: '/a/shot.png' }]) {
    expect(await once($, input)).toBe(true)
    expect(await once($, input)).toBe(false)
  }
  expect(await once($, { tool: 'Agent', subagent_type: 'Explore', description: 'd', prompt: 'p' })).toBe(false)
  expect(await once($, { tool: 'Bash', command: 'git log | head' })).toBe(false)
})

test('a log read in the shell bounces; after a Qwen call nothing does', async ($, on) => {
  engine(on)
  await start($)
  expect(await once($, { tool: 'Bash', command: 'tail -50 /a/build.log' })).toBe(true)
  await $.tool.call({ tool: 'Bash', command: 'qwen-ask -f x "q"' } as any)
  expect(await once($, web)).toBe(false)
})

test('work the settings keep from Qwen is never bounced, nor is any while there is no engine', async ($, on) => {
  engine(on, status({ send: { read: true, logs: false, web: false, images: true, code: true } }))
  await start($)
  expect(await once($, log)).toBe(false)
  expect(await once($, web)).toBe(false)
})

test('no engine to use: no nudges', async ($, on) => {
  const s = status()
  engine(on, { ...s, engine: { ...s.engine, up: false, ready: false } })
  await start($)
  expect(await once($, log)).toBe(false)
})

test('the sixth read in a row gets a reminder', async ($, on) => {
  engine(on)
  await start($)
  const tips = async () => ((await $.tool.call({ tool: 'Read', file_path: '/a/b.py' } as any)) as any).context?.length ?? 0
  for (let i = 0; i < 5; i++) expect(await tips()).toBe(0)
  expect(await tips()).toBe(1)
})

test('the status line and the pane show the savings, a job opens its thinking, a press turns a kind off', async ($, on) => {
  const { calls, said } = engine(on)
  await start($)
  expect(said.at(-1)).toBe('Qwen 4bit · 2 jobs · ~41k tokens saved')
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'qwen-local', component: 'Pane', requestId: 'qwen', surface,
      props: { title: 'Local Qwen', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
    } as any)
    expect(await ui.find({ type: 'Text', text: /This session/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /linker fails/ })).toBeUndefined()
    await ui.press({ key: 'job-1-0' })
    expect(await ui.find({ type: 'Text', text: /linker fails/ })).toBeDefined()
    await ui.press({ key: 'job-1-0' })
    await ui.unmount()
    if (surface === 'terminal') continue
    const again = await $.ui.mount({
      plugin: 'qwen-local', component: 'Pane', requestId: 'qwen', surface,
      props: { title: 'Local Qwen', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
    } as any)
    await again.press({ key: 'send-web' })
    expect(calls.some(c => c.join(' ') === 'set send.web off')).toBe(true)
    await again.unmount()
  }
})
