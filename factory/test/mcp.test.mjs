// Task 7: MCP endpoint with run tokens. Real server on port 0, real fetch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startMcp } from '../bin/mcp.mjs'

async function setup() {
  const reports = [], statuses = []
  const mcp = await startMcp({
    handlers: {
      getStep: run => ({ step: run.step, prompt: 'do the thing' }),
      status: (run, s) => statuses.push(s),
      report: (run, r) => reports.push(r),
    },
    statusToken: 'st', statusJson: () => ({ paused: false }),
  })
  let id = 0
  const rpc = (token, method, params) => fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  })
  const call = async (token, name, args = {}) => (await (await rpc(token, 'tools/call', { name, arguments: args })).json()).result
  return { mcp, reports, statuses, rpc, call }
}

test('initialize and tools/list', async t => {
  const { mcp, rpc } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'review', outcomes: ['ready', 'changes'], reported: false })
  assert.match(mcp.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  const init = await (await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } })).json()
  assert.equal(init.result.serverInfo.name, 'factory')
  assert.equal(init.result.protocolVersion, '2025-06-18')
  const note = await fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  assert.equal(note.status, 202)
  const list = await (await rpc(token, 'tools/list', {})).json()
  assert.deepEqual(list.result.tools.map(t => t.name), ['get_step', 'status', 'report'])
  const report = list.result.tools.find(t => t.name === 'report')
  assert.deepEqual(report.inputSchema.properties.outcome.enum, ['ready', 'changes'])
})

test('no token or unknown token is 401', async t => {
  const { mcp, rpc } = await setup(); t.after(() => mcp.close())
  assert.equal((await rpc(null, 'tools/list', {})).status, 401)
  assert.equal((await rpc('nope', 'tools/list', {})).status, 401)
})

test('get_step returns the handler object', async t => {
  const { mcp, call } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'code', outcomes: ['done'], reported: false })
  const r = await call(token, 'get_step')
  assert.deepEqual(JSON.parse(r.content[0].text), { step: 'code', prompt: 'do the thing' })
})

test('status checks phase', async t => {
  const { mcp, call, statuses } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'code', outcomes: ['done'], reported: false })
  assert.equal((await call(token, 'status', { phase: 'editing', text: 'x'.repeat(300) })).isError, undefined)
  assert.equal(statuses[0].text.length, 200)
  assert.equal((await call(token, 'status', { phase: 'dancing', text: 'x' })).isError, true)
})

test('report rejects an outcome not allowed here', async t => {
  const { mcp, call, reports } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'review', outcomes: ['ready'], reported: false })
  const r = await call(token, 'report', { outcome: 'changes', notes: '' })
  assert.equal(r.isError, true)
  assert.equal(r.content[0].text, "outcome 'changes' is not allowed here; allowed: ready")
  assert.equal((await call(token, 'report', { outcome: 'waiting', notes: '' })).isError, true)
  assert.equal(reports.length, 0)
})

test('report once, the second is rejected', async t => {
  const { mcp, call, reports } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'review', outcomes: ['ready'], reported: false })
  assert.equal((await call(token, 'report', { outcome: 'ready', notes: 'lgtm' })).isError, undefined)
  const again = await call(token, 'report', { outcome: 'ready', notes: '' })
  assert.equal(again.isError, true)
  assert.equal(again.content[0].text, 'already reported')
  assert.deepEqual(reports, [{ outcome: 'ready', notes: 'lgtm' }])
})

test('revoked token is 401', async t => {
  const { mcp, rpc } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'code', outcomes: ['done'], reported: false })
  mcp.revoke(token)
  assert.equal((await rpc(token, 'tools/list', {})).status, 401)
})

test('bad requests get errors and the server stays up', async t => {
  const { mcp, rpc } = await setup(); t.after(() => mcp.close())
  const token = mcp.issueToken({ runId: 'r1', issue: 5, step: 'code', outcomes: ['done'], reported: false })
  const post = body => fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body })
  assert.equal((await post('null')).status, 400)
  assert.equal((await post('[null]')).status, 400)
  assert.equal((await post('"x"')).status, 400)
  // a client that goes away in the middle of its body
  const net = await import('node:net')
  await new Promise(resolve => {
    const sock = net.connect(mcp.port, '127.0.0.1', () => {
      sock.write(`POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"jsonrpc"`)
      setTimeout(() => { sock.destroy(); resolve() }, 20)
    })
  })
  const list = await (await rpc(token, 'tools/list', {})).json()
  assert.equal(list.result.tools.length, 3)
})

test('a status snapshot that throws is a 500, not a crash', async t => {
  const mcp = await startMcp({ handlers: {}, statusToken: 'st', statusJson: () => { throw new Error('boom') } })
  t.after(() => mcp.close())
  const base = mcp.url.replace(/\/mcp$/, '')
  assert.equal((await fetch(base + '/status', { headers: { authorization: 'Bearer st' } })).status, 500)
  assert.equal((await fetch(base + '/status', { headers: { authorization: 'Bearer st' } })).status, 500)
})

test('GET /status needs the status token', async t => {
  const { mcp } = await setup(); t.after(() => mcp.close())
  const base = mcp.url.replace(/\/mcp$/, '')
  assert.equal((await fetch(base + '/status')).status, 401)
  const ok = await fetch(base + '/status', { headers: { authorization: 'Bearer st' } })
  assert.deepEqual(await ok.json(), { paused: false })
})
