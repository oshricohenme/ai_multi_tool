// factory.yml: load, fill defaults, and check everything the engine relies on before it runs.
import fs from 'node:fs'
import path from 'node:path'
import { parse } from './vendor/yaml.mjs'

export class ConfigError extends Error {
  constructor(errors) { super(errors.join('\n')); this.name = 'ConfigError'; this.errors = errors }
}

const CONDITIONS = ['labels', 'labels_all', 'title', 'body', 'files', 'outcome', 'visit', 'output', 'cmd']
const KINDS = ['agent', 'run', 'wait', 'pr_open', 'pr_merge']
const STEP_KEYS = ['agent', 'prompt', 'outcomes', 'next', 'max_visits', 'timeout', 'choose', 'until', 'session', 'model', 'effort',
  'run', 'wait', 'pr_open', 'pr_merge', 'gate', 'check', 'description']
const BRANCH_KEYS = ['when', 'agent', 'prompt', 'model', 'effort', 'session', 'else']
const REQUIRE = ['checks_green', 'mergeable', 'review_ready']
// Template paths that carry text from the issue or its comments: never let the shell parse them.
const UNTRUSTED = /\{\{\s*(issue\.title|issue\.body|command\.\w+|answer|steps\.\w+\.(?:notes|output)|until\.output)\b/
const posInt = v => Number.isInteger(v) && v > 0

// '20m', '60s', '1h', '500ms'; a bare number is seconds.
export function parseDuration(v, fallback) {
  if (v === undefined || v === null) return fallback
  if (typeof v === 'number') return v * 1000
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(String(v).trim())
  if (!m) return NaN
  return Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2]]
}

// Inline prompt text has a space or a newline; anything else names an entry under prompts.
export const isInline = p => /[\s]/.test(p)

export function kindOf(step) {
  if (step.choose) {
    const b = step.choose.find(x => x.agent || x.else?.agent)
    if (b) return 'agent'
  }
  return KINDS.find(k => step[k] !== undefined) || null
}

// What a step can end with, split into those that must be routed and those that may not be.
export function outcomesOf(step) {
  const kind = kindOf(step)
  let out
  if (kind === 'agent') out = step.until ? ['met', 'exhausted'] : [...(step.outcomes || ['done'])]
  else if (kind === 'run') out = ['pass', 'fail']
  else if (kind === 'pr_open') out = ['opened']
  else if (kind === 'pr_merge') out = step.pr_merge?.approve === 'agent' ? ['merged', 'changes'] : ['merged']
  else out = ['done']
  if (step.max_visits && !out.includes('exhausted')) out.push('exhausted')
  const optional = kind === 'pr_merge' ? ['failed', 'conflict'] : kind === 'wait' ? [] : ['failed']
  return { required: out, optional }
}

function checkWhen(when, where, errors) {
  for (const k of Object.keys(when || {})) if (!CONDITIONS.includes(k)) errors.push(`${where}: unknown condition '${k}'`)
}

export function validateConfig(raw, baseDir) {
  const errors = []
  const c = structuredClone(raw || {})
  c.poll = parseDuration(c.poll, 60000)
  if (Number.isNaN(c.poll)) errors.push('poll: not a duration')
  c.seats = { agents: 9, issues: 18, ...(c.seats || {}) }
  c.worktree = { root: '../wt', branch: 'issue-{{issue.number}}', base: 'main', ...(c.worktree || {}) }
  c.tracker = { kind: 'github', token_env: 'FACTORY_GH_TOKEN', pick: 'label:approved', order: ['oldest'], lanes: {}, ...(c.tracker || {}) }
  if (!c.tracker.repo) errors.push('tracker: repo is missing')
  if (!c.tracker.owner) errors.push('tracker: owner is missing')
  c.agents = c.agents || {}
  c.commands = c.commands || {}
  c.schedules = c.schedules || []
  c.steps = c.steps || {}
  const names = Object.keys(c.steps)
  if (!names.length) errors.push('steps: none declared')
  c.start = c.start || names[0]
  if (c.start && !c.steps[c.start]) errors.push(`start: '${c.start}' is not a step`)

  // Prompts: every entry resolved to its text.
  const prompts = {}
  for (const [name, v] of Object.entries(c.prompts || {})) {
    if (typeof v === 'string') prompts[name] = v
    else if (v && typeof v.file === 'string') {
      const f = path.resolve(baseDir, v.file)
      if (fs.existsSync(f)) prompts[name] = fs.readFileSync(f, 'utf8')
      else errors.push(`prompts.${name}: file '${v.file}' not found`)
    } else errors.push(`prompts.${name}: must be text or { file }`)
  }
  c.prompts = prompts
  const checkPrompt = (s, p) => {
    if (p === undefined) return
    if (typeof p !== 'string') return errors.push(`steps.${s}: prompt must be text or a name`)
    if (!isInline(p) && !(p in prompts) && !(raw?.prompts && p in raw.prompts)) errors.push(`steps.${s}: prompt '${p}' is not declared under prompts`)
  }
  const checkAgent = (s, a) => {
    if (a === undefined) return
    if (typeof a === 'string') { if (!c.agents[a]) errors.push(`steps.${s}: agent '${a}' is not declared`) }
    else if (!a || (!a.cli && !a.command)) errors.push(`steps.${s}: agent needs cli or command`)
  }
  const isTarget = t => t === 'done' || !!c.steps[t]

  const shellField = (s, field, text) => {
    const m = typeof text === 'string' && UNTRUSTED.exec(text)
    if (m) errors.push(`steps.${s}: ${field} uses {{${m[1]}}}; use $FACTORY_TITLE or leave issue text out of shell commands`)
  }

  let anyAgent = false
  for (const s of names) {
    const step = c.steps[s]
    for (const k of Object.keys(step || {})) if (!STEP_KEYS.includes(k)) errors.push(`steps.${s}: unknown key '${k}'`)
    for (const b of step?.choose || []) for (const k of Object.keys(b)) if (!BRANCH_KEYS.includes(k)) errors.push(`steps.${s}: unknown key '${k}' in choose`)
    const kind = kindOf(step)
    if (!kind) { errors.push(`steps.${s}: no step kind (agent, run, wait, pr_open, pr_merge)`); continue }
    if (kind === 'agent') anyAgent = true
    step.timeoutMs = parseDuration(step.timeout, kind === 'agent' ? 60 * 60000 : 20 * 60000)
    if (Number.isNaN(step.timeoutMs)) errors.push(`steps.${s}: timeout is not a duration`)
    checkAgent(s, step.agent)
    checkPrompt(s, step.prompt)
    if (step.choose) {
      if (!step.choose.some(b => b.else)) errors.push(`steps.${s}: choose has no else`)
      for (const b of step.choose) {
        const body = b.else || b
        checkWhen(b.when, `steps.${s}`, errors)
        checkAgent(s, body.agent)
        checkPrompt(s, body.prompt)
      }
    }
    if (step.until && !step.until.max) errors.push(`steps.${s}: until has no max`)
    else if (step.until && !posInt(step.until.max)) errors.push(`steps.${s}: until.max must be a whole number above 0`)
    if (step.max_visits !== undefined && !posInt(step.max_visits)) errors.push(`steps.${s}: max_visits must be a whole number above 0`)
    if (step.max_visits !== undefined && typeof step.next === 'string') errors.push(`steps.${s}: max_visits needs a next map with exhausted`)
    if (step.gate !== undefined && step.gate !== 'owner') errors.push(`steps.${s}: gate must be owner`)
    shellField(s, 'run', step.run)
    shellField(s, 'until.check', step.until?.check)
    shellField(s, 'check', step.check)
    for (const r of [...(step.choose || []), ...(Array.isArray(step.next) ? step.next : [])]) shellField(s, 'when.cmd', r.when?.cmd)
    if (kind === 'pr_merge') {
      const pm = step.pr_merge = { approve: 'human', method: 'squash', require: ['checks_green', 'mergeable'], ...(step.pr_merge || {}) }
      if (!['human', 'auto', 'agent'].includes(pm.approve)) errors.push(`steps.${s}: approve must be human, auto or agent`)
      if (!['squash', 'merge', 'rebase'].includes(pm.method)) errors.push(`steps.${s}: method must be squash, merge or rebase`)
      for (const r of [].concat(pm.require)) if (!REQUIRE.includes(r)) errors.push(`steps.${s}: unknown require '${r}'`)
      if (pm.approve === 'agent') {
        pm.reviewer ??= 'reviewer'
        pm.prompt ??= 'merge_review'
        if (typeof pm.reviewer === 'string' && !c.agents[pm.reviewer]) errors.push(`steps.${s}: reviewer '${pm.reviewer}' is not declared`)
        checkPrompt(s, pm.prompt)
        anyAgent = true
      }
    }
    if (step.until && !step.until.check) errors.push(`steps.${s}: until has no check`)
    if (kind === 'agent' && step.prompt === undefined && !step.choose) errors.push(`steps.${s}: agent step has no prompt`)

    // Routing
    const { required, optional } = outcomesOf(step)
    const next = step.next
    if (next === undefined) errors.push(`steps.${s}: no next`)
    else if (typeof next === 'string') { if (!isTarget(next)) errors.push(`steps.${s}: next '${next}' is not a step`) }
    else if (Array.isArray(next)) {
      if (!next.some(r => r.else !== undefined)) errors.push(`steps.${s}: next list has no else`)
      for (const r of next) {
        checkWhen(r.when, `steps.${s}`, errors)
        const t = r.else !== undefined ? r.else : r.go
        if (!isTarget(t)) errors.push(`steps.${s}: next '${t}' is not a step`)
      }
    } else {
      for (const o of required) if (!(o in next)) errors.push(`steps.${s}: outcome '${o}' has no next`)
      for (const [o, t] of Object.entries(next)) {
        if (!required.includes(o) && !optional.includes(o)) errors.push(`steps.${s}: outcome '${o}' can't happen here`)
        if (!isTarget(t)) errors.push(`steps.${s}: next '${t}' is not a step`)
      }
    }
  }
  // Every loop must pass a step that ends it: a max_visits, a wait, or a gate the owner opens. So with those steps
  // taken out, what is left may not loop at all.
  const bounded = s => { const st = c.steps[s]; return !!st.max_visits || kindOf(st) === 'wait' || st.gate === 'owner' || (kindOf(st) === 'pr_merge' && st.pr_merge?.approve === 'human') }
  const edges = s => {
    const n = c.steps[s]?.next
    const t = typeof n === 'string' ? [n] : Array.isArray(n) ? n.map(r => r.else ?? r.go) : Object.values(n || {})
    return t.filter(x => c.steps[x] && !bounded(x))
  }
  let idx = 0; const index = {}, low = {}, stack = [], on = new Set()
  const visit = v => {
    index[v] = low[v] = idx++; stack.push(v); on.add(v)
    for (const w of edges(v)) {
      if (index[w] === undefined) { visit(w); low[v] = Math.min(low[v], low[w]) }
      else if (on.has(w)) low[v] = Math.min(low[v], index[w])
    }
    if (low[v] === index[v]) {
      const scc = []; let w
      do { w = stack.pop(); on.delete(w); scc.push(w) } while (w !== v)
      const loops = scc.length > 1 || edges(v).includes(v)
      if (loops) errors.push(`steps: ${scc.sort((a, b) => names.indexOf(a) - names.indexOf(b)).join(' -> ')} loops with no max_visits, wait or gate`)
    }
  }
  for (const s of names) if (index[s] === undefined && c.steps[s] && !bounded(s)) visit(s)

  if (anyAgent && !('bootstrap' in prompts) && !(raw?.prompts && 'bootstrap' in raw.prompts)) errors.push('prompts: bootstrap is not declared')
  for (const [name, cmd] of Object.entries(c.commands)) {
    if (!name.startsWith('/')) errors.push(`commands.${name}: must start with /`)
    if (cmd?.goto && !c.steps[cmd.goto]) errors.push(`commands.${name}: goto '${cmd.goto}' is not a step`)
  }
  return { config: errors.length ? null : c, errors }
}

export function loadConfig(file) {
  const text = fs.readFileSync(file, 'utf8')
  let raw
  try { raw = parse(text) } catch (e) { throw new ConfigError([`${file}: ${e.message}`]) }
  const { config, errors } = validateConfig(raw, path.dirname(path.resolve(file)))
  if (errors.length) throw new ConfigError(errors)
  return config
}

// One line per step: "name -> outcome: target, ...".
export function stepGraph(config) {
  return Object.entries(config.steps).map(([name, step]) => {
    const { required } = outcomesOf(step)
    const n = step.next
    let parts
    if (typeof n === 'string') parts = required.map(o => `${o}: ${n}`)
    else if (Array.isArray(n)) parts = n.map(r => r.else !== undefined ? `else: ${r.else}` : `when ${JSON.stringify(r.when)}: ${r.go}`)
    else parts = Object.entries(n).map(([o, t]) => `${o}: ${t}`)
    return `${name} -> ${parts.join(', ')}`
  }).join('\n')
}
