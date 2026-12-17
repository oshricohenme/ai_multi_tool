// Every routing decision the engine makes, as pure functions over the YAML and the issue's facts.

// Facts = { labels, title, body, files, outcome, visit, output }
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } else { re += '.*'; i += 1 }
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

function compare(spec, n) {
  const m = /^\s*(>=|<=|>|<|=)?\s*(\d+)\s*$/.exec(String(spec))
  if (!m) return false
  const v = Number(m[2])
  return { '>=': n >= v, '<=': n <= v, '>': n > v, '<': n < v, '=': n === v, undefined: n === v }[m[1]]
}

const rx = (p, s) => new RegExp(p, 'i').test(s || '')

export async function matches(when, facts, runCmd) {
  for (const [k, v] of Object.entries(when || {})) {
    let ok
    if (k === 'labels') ok = [].concat(v).some(l => facts.labels.includes(l))
    else if (k === 'labels_all') ok = [].concat(v).every(l => facts.labels.includes(l))
    else if (k === 'title' || k === 'body' || k === 'output') ok = rx(v, facts[k])
    else if (k === 'files') { const res = [].concat(v).map(globToRegExp); ok = facts.files.some(f => res.some(r => r.test(f))) }
    else if (k === 'outcome') ok = [].concat(v).includes(facts.outcome)
    else if (k === 'visit') ok = compare(v, facts.visit)
    else if (k === 'cmd') ok = await runCmd(v)
    else ok = false
    if (!ok) return false
  }
  return true
}

// The step with its choose branch applied and its agent resolved to a profile { name, cli|command, model, effort, args }.
export async function resolveStep(step, facts, runCmd, agents = {}) {
  let body = {}
  if (step.choose) {
    for (const b of step.choose) {
      if (b.else) { body = b.else; break }
      if (await matches(b.when, facts, runCmd)) { const { when, ...rest } = b; body = rest; break }
    }
  }
  const { choose, ...base } = step
  const r = { ...base, ...body }
  if (r.agent !== undefined) {
    const profile = typeof r.agent === 'string' ? { name: r.agent, ...agents[r.agent] } : { name: r.agent.name || 'inline', ...r.agent }
    if (r.model) profile.model = r.model
    if (r.effort) profile.effort = r.effort
    r.agent = profile
  }
  return r
}

export async function nextStep(step, outcome, facts, runCmd) {
  const n = step.next
  // A plain 'next: x' carries the step's normal outcomes; failed, conflict and exhausted must be routed by name or it blocks.
  if (typeof n === 'string') return ['failed', 'conflict', 'exhausted'].includes(outcome) ? null : n
  if (Array.isArray(n)) {
    const f = { ...facts, outcome }
    for (const r of n) {
      if (r.else !== undefined) return r.else
      if (await matches(r.when, f, runCmd)) return r.go
    }
    return null
  }
  return n && outcome in n ? n[outcome] : null
}

export function enter(visits, stepName, step) {
  const v = { ...visits, [stepName]: (visits[stepName] || 0) + 1 }
  return { visits: v, exhausted: !!step.max_visits && v[stepName] > step.max_visits }
}
