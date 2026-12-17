#!/usr/bin/env node
// A stand-in coding agent: talks to the engine over MCP like a real one, then prints a session id.
// argv[2] = the outcome to report, or 'none' to exit without reporting. FAKE_AGENT_LOG (optional) gets one line per run.
import fs from 'node:fs'

const url = process.env.FACTORY_MCP_URL, token = process.env.FACTORY_RUN_TOKEN
const outcome = process.argv[2] || 'done'
let id = 0
async function call(name, args = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })
  return (await r.json()).result
}
const step = JSON.parse((await call('get_step')).content[0].text)
await call('status', { phase: 'editing', text: 'working on ' + step.step })
if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ step: step.step, argv: process.argv.slice(2) }) + '\n')
if (outcome !== 'none') await call('report', { outcome, notes: 'fake' })
console.log(JSON.stringify({ session_id: 'fake-1' }))
