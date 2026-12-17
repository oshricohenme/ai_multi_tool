// The issue's state lives in one bot comment: <!-- factory-state {json} --> plus a line a human can read.
const MARK = /<!-- factory-state ([\s\S]*?) -->/
// '-->' inside a JSON string would end the HTML comment early; a unicode escape for '>' parses back to the same JSON.
const GT_ESCAPE = '--' + String.fromCharCode(92) + 'u003e'

export function newState(issue, start, branch) {
  return { v: 1, issue, step: start, visits: {}, sessions: {}, outcomes: {}, path: [], pr: null, branch,
    paused: false, blocked: null, running: null, gate: null, untilRounds: {} }
}

export function encodeState(s) {
  const json = JSON.stringify(s).replaceAll('-->', GT_ESCAPE)
  let line = `**Factory:** step \`${s.step}\` · visit ${s.visits[s.step] || 0}`
  if (s.paused) line += ' · on hold'
  if (s.blocked) line += ` · blocked: ${s.blocked}`
  return `<!-- bot -->\n<!-- factory-state ${json} -->\n${line}`
}

export function decodeState(body) {
  if (!String(body).includes('<!-- factory-state')) return { state: null, error: null }
  const m = MARK.exec(body)
  if (!m) return { state: null, error: 'unreadable' }
  try {
    const s = JSON.parse(m[1])
    if (!s || s.v !== 1) return { state: null, error: 'unreadable' }
    return { state: s, error: null }
  } catch { return { state: null, error: 'unreadable' } }
}
