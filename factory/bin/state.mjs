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

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
// A branch name the engine will use as a path and a git ref: no '..', no leading '/' or '-'.
export const safeBranch = b => typeof b === 'string' && /^[A-Za-z0-9._/-]+$/.test(b) && !b.includes('..') && !/^[/-]/.test(b)

function wellFormed(s) {
  return isObj(s) && s.v === 1 && Number.isInteger(s.issue) && typeof s.step === 'string' && safeBranch(s.branch)
    && isObj(s.visits) && isObj(s.sessions) && isObj(s.outcomes) && Array.isArray(s.path)
    && (s.pr === null || Number.isInteger(s.pr)) && (s.running === null || isObj(s.running))
    && (s.blocked === null || typeof s.blocked === 'string') && (s.gate === null || typeof s.gate === 'string')
}

export function decodeState(body) {
  if (!String(body).includes('<!-- factory-state')) return { state: null, error: null }
  const m = MARK.exec(body)
  if (!m) return { state: null, error: 'unreadable' }
  try {
    const s = JSON.parse(m[1])
    if (!wellFormed(s)) return { state: null, error: 'unreadable' }
    s.untilRounds ??= {}
    s.paused ??= false
    return { state: s, error: null }
  } catch { return { state: null, error: 'unreadable' } }
}
