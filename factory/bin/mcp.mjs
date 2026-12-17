// The engine's MCP endpoint: JSON-RPC over HTTP POST on 127.0.0.1, one bearer token per agent run.
import http from 'node:http'
import { randomBytes } from 'node:crypto'

const PHASES = ['reading', 'editing', 'testing', 'reviewing', 'waiting']
const MAX_BODY = 1 << 20

function tools(run) {
  return [
    { name: 'get_step', description: 'Call this first. Returns your one step: the issue, the prompt, the outcomes you may report, and the worktree.',
      inputSchema: { type: 'object', properties: {} } },
    { name: 'status', description: 'Tell the factory what you are doing. Call at every change of activity and at least every 60 seconds.',
      inputSchema: { type: 'object', properties: { phase: { type: 'string', enum: PHASES }, text: { type: 'string', maxLength: 200 } }, required: ['phase', 'text'] } },
    { name: 'report', description: 'Finish the step. Call exactly once, then stop.',
      inputSchema: { type: 'object', properties: { outcome: { type: 'string', enum: run.outcomes }, notes: { type: 'string' } }, required: ['outcome'] } },
  ]
}

export function startMcp({ port = 0, handlers, statusToken, statusJson = () => ({}) }) {
  const runs = new Map()
  const text = (t, isError) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

  async function callTool(run, name, args = {}) {
    if (name === 'get_step') return text(JSON.stringify(await handlers.getStep(run)))
    if (name === 'status') {
      if (!PHASES.includes(args.phase)) return text(`phase must be one of: ${PHASES.join(', ')}`, true)
      await handlers.status(run, { phase: args.phase, text: String(args.text ?? '').slice(0, 200) })
      return text('ok')
    }
    if (name === 'report') {
      if (run.reported) return text('already reported', true)
      if (!run.outcomes.includes(args.outcome)) return text(`outcome '${args.outcome}' is not allowed here; allowed: ${run.outcomes.join(', ')}`, true)
      run.reported = true
      await handlers.report(run, { outcome: args.outcome, notes: String(args.notes ?? '') })
      return text('reported; stop now')
    }
    return text(`unknown tool '${name}'`, true)
  }

  async function rpc(run, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }
    const { id, method, params = {} } = msg
    if (id === undefined) return null // notification
    const ok = result => ({ jsonrpc: '2.0', id, result })
    try {
      if (method === 'initialize') return ok({ protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'factory', version: '0.1.0' } })
      if (method === 'ping') return ok({})
      if (method === 'tools/list') return ok({ tools: tools(run) })
      if (method === 'tools/call') return ok(await callTool(run, params.name, params.arguments))
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
    } catch (e) {
      return ok(text(`factory error: ${e.message}`, true))
    }
  }

  const bearer = req => (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1]
  const send = (res, code, body) => {
    res.writeHead(code, body === undefined ? {} : { 'content-type': 'application/json' })
    res.end(body === undefined ? undefined : JSON.stringify(body))
  }

  // Nothing an agent sends may take the engine down: every request is answered or dropped, never thrown.
  const server = http.createServer((req, res) => {
    req.on('error', () => {})
    res.on('error', () => {})
    handle(req, res).catch(() => { try { if (!res.headersSent) send(res, 500, { error: 'internal error' }); else res.end() } catch {} })
  })

  async function handle(req, res) {
    const token = bearer(req)
    if (req.url === '/status' && req.method === 'GET') {
      if (!statusToken || token !== statusToken) return send(res, 401, { error: 'unauthorized' })
      return send(res, 200, await statusJson())
    }
    if (req.url !== '/mcp') return send(res, 404, { error: 'not found' })
    const run = token && runs.get(token)
    if (!run) return send(res, 401, { error: 'unauthorized' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    let body = ''
    for await (const chunk of req) { body += chunk; if (body.length > MAX_BODY) return send(res, 413, { error: 'too large' }) }
    let msg
    try { msg = JSON.parse(body) } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) }
    const valid = m => m && typeof m === 'object' && !Array.isArray(m) && typeof m.method === 'string'
    if (Array.isArray(msg) ? !msg.length || !msg.every(valid) : !valid(msg)) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map(m => rpc(run, m)))).filter(Boolean)
      return out.length ? send(res, 200, out) : send(res, 202)
    }
    const out = await rpc(run, msg)
    return out ? send(res, 200, out) : send(res, 202)
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const p = server.address().port
      resolve({
        url: `http://127.0.0.1:${p}/mcp`,
        port: p,
        issueToken(run) { const t = randomBytes(24).toString('hex'); runs.set(t, run); return t },
        revoke(t) { runs.delete(t) },
        close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()) }),
      })
    })
  })
}
