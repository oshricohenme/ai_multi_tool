// The engine loop: reads issues, applies owner commands, pulls new work into free seats, and walks each issue
// through factory.yml. Every decision is a lookup in the YAML; models only do the agent steps.
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { render } from './template.mjs'
import { resolveStep, nextStep, enter } from './route.mjs'
import { newState } from './state.mjs'
import { buildRun, parseResult } from './agents.mjs'
import { runDir } from './runs.mjs'
import { isInline, kindOf } from './config.mjs'

const TAIL = 4000
const TRACKER_RETRIES = 5   // a step whose tracker call fails this many ticks in a row blocks with the error
const tail = s => String(s ?? '').slice(-TAIL)
const isTrackerError = err => err?.name === 'TrackerError'
class Stopped extends Error {}

// Start an agent CLI; stdout is kept for parseResult, stdout and stderr go to the run's log file. kill() sends SIGTERM to
// the run's process group and SIGKILL after killGraceMs; done resolves when the process exits, after at most exitGraceMs
// more for its output, so a background child holding the pipe can't hold the step.
export function spawnProcess(argv, { cwd, env, logFile, killGraceMs = 5000, exitGraceMs = 2000 }) {
  const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let stdout = '', closed = false, grace = null, hard = null
  const log = logFile ? fs.openSync(logFile, 'a', 0o600) : null
  const write = d => { if (log !== null && !closed) fs.writeSync(log, String(d)) }
  child.stdout.on('data', d => { if (!closed) stdout += d; write(d) })
  child.stderr.on('data', write)
  const signal = sig => { try { process.kill(-child.pid, sig) } catch {} try { child.kill(sig) } catch {} }
  const done = new Promise(resolve => {
    const end = code => {
      if (closed) return
      if (log !== null) fs.closeSync(log)
      closed = true
      clearTimeout(grace); clearTimeout(hard)
      signal('SIGKILL')
      child.stdout.destroy(); child.stderr.destroy()
      resolve({ code, stdout })
    }
    child.on('error', e => { write(e.message); end(127) })
    child.on('exit', code => { grace = setTimeout(() => end(code), exitGraceMs) })
    child.on('close', end)
  })
  const kill = () => { signal('SIGTERM'); hard ??= setTimeout(() => signal('SIGKILL'), killGraceMs) }
  return { done, kill, pid: child.pid }
}

// A process the engine started before a crash: kill its group, but only if that pid still runs the same program.
export function killOrphan({ pid, cmd }) {
  if (!pid || !cmd) return false
  try {
    const now = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    if (!now.includes(cmd)) return false
    process.kill(-pid, 'SIGKILL')
    return true
  } catch { return false }
}

// A worktree's index and objects live in the main checkout's .git, outside the folder Codex's sandbox lets an agent
// write. These two are what 'git add' needs; hooks, config and branches stay locked.
export function gitStageRoots(cwd) {
  return new Promise(r => execFile('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd }, (e, out) => {
    const [own, common] = e ? [] : out.trim().split('\n')
    r(common && own !== common ? [own, path.join(common, 'objects')] : [])
  }))
}

// Files changed in a worktree against the base branch, including untracked ones.
export function gitFiles(cwd, base) {
  const git = args => new Promise(r => execFile('git', args, { cwd }, (e, out) => r(e ? [] : out.split('\n').filter(Boolean))))
  return Promise.all([git(['diff', '--name-only', base]), git(['ls-files', '--others', '--exclude-standard'])]).then(([a, b]) => [...new Set([...a, ...b])])
}

export function createEngine({ config, tracker, home, repoDir, startMcp, runCommand, spawnAgent = spawnProcess, now = Date.now,
  log = () => {}, pluginDir, listFiles = gitFiles, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const entries = new Map()   // issue number -> entry
  const noState = new Set()   // open issues matching pick that have no state yet
  const notedUnreadable = new Set()
  const events = []
  const pending = new Set()
  const statusToken = randomBytes(24).toString('hex')
  let mcp = null, paused = false, stopping = false, ticking = null, spendUsd = 0

  const iso = () => new Date(now()).toISOString()
  const event = (issue, text) => {
    events.unshift({ at: iso(), issue, text })
    if (events.length > 200) events.length = 200
    log(`${issue ? '#' + issue + ' ' : ''}${text}`)
  }
  const flat = i => ({ number: i.number, title: i.title, body: i.body || '', labels: i.labels || [], createdAt: i.createdAt })
  const busyAgents = () => [...entries.values()].filter(e => e.live?.agent).length
  const isWaiting = s => s.gate === 'waiting'
  const inFlight = () => [...entries.values()].filter(e => { const s = e.state; return s.step !== 'done' && !isWaiting(s) && !s.blocked && !s.paused }).length
  const worktreePath = e => path.resolve(repoDir, config.worktree.root, e.state.branch)
  // The worktree, or the main checkout only for the start step (which creates the worktree). Anything else without its
  // worktree must not touch the main checkout.
  const cwdFor = e => fs.existsSync(worktreePath(e)) ? worktreePath(e) : e.state.step === config.start ? repoDir : null
  const cwdOf = e => cwdFor(e) ?? repoDir
  const promptText = p => isInline(p) ? p : config.prompts[p]
  const lastOutcome = s => s.path.length ? s.path.at(-1).split(':').pop() : null
  const track = p => { pending.add(p); p.finally(() => pending.delete(p)); return p }

  function context(e, extra = {}) {
    const s = e.state
    const steps = {}
    for (const [k, v] of Object.entries(s.outcomes)) steps[k] = { ...v, output: e.outputs[k] || '' }
    for (const [k, v] of Object.entries(e.outputs)) steps[k] ??= { output: v }
    return { issue: e.issue, branch: s.branch, base: config.worktree.base, worktree: worktreePath(e), pr: s.pr,
      steps, command: s.command || {}, answer: s.answer || '', until: e.until || {}, ...extra }
  }

  async function facts(e, { outcome = null, output = '' } = {}) {
    const wt = worktreePath(e)
    const files = fs.existsSync(wt) ? await listFiles(wt, config.worktree.base) : []
    return { labels: e.issue.labels, title: e.issue.title, body: e.issue.body, files, outcome, visit: e.state.visits[e.state.step] || 0, output }
  }

  // Issue facts for shell commands travel as environment variables, so text from the issue is never parsed by the shell.
  // ...and without the bot's token: a run step executes code an agent wrote (git push uses your own git credentials).
  const runEnv = e => ({ [config.tracker.token_env]: undefined, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, FACTORY_ISSUE: String(e.n), FACTORY_TITLE: e.issue.title, FACTORY_BRANCH: e.state.branch,
    FACTORY_BASE: config.worktree.base, FACTORY_WORKTREE: worktreePath(e), FACTORY_PR: e.state.pr ? String(e.state.pr) : '' })
  const condLog = e => path.join(runDir(home, config.tracker.repo, e.n, 'conditions', 0), 'cmd.log')
  const runCmd = e => async cmd => (await runCommand({ cmd, cwd: cwdOf(e), env: runEnv(e), timeoutMs: 60000, logFile: condLog(e) })).code === 0

  async function save(e) {
    try {
      e.commentId = await tracker.writeState(e.n, e.state, e.commentId)
      e.dirty = false
      return true
    } catch (err) {
      e.dirty = true
      event(e.n, `could not save state: ${err.message}`)
      return false
    }
  }
  function setLane(e) {
    const lane = config.tracker.lanes?.[e.state.step]
    if (lane) tracker.setLane(e.n, lane).catch(err => event(e.n, `could not move the card: ${err.message}`))
  }

  // Route an outcome to the next step and record it.
  async function finish(e, step, outcome, notes = '', output = '') {
    const s = e.state, name = s.step
    s.running = null
    e.trackerErrors = 0
    if (s.paused) {
      // /hold arrived while the step ran: stop here, and run the step again on /resume.
      s.fresh = true
      event(e.n, `${name}: on hold`)
      await save(e)
      return
    }
    s.path.push(`${name}:${outcome}`)
    s.outcomes[name] = { outcome, notes: String(notes).slice(0, 2000), at: iso() }
    e.outputs[name] = tail(output)
    const next = await nextStep(step, outcome, await facts(e, { outcome, output }), runCmd(e))
    if (!next) {
      s.blocked = `${outcome} at ${name}`
      event(e.n, `blocked: ${s.blocked}`)
      await save(e)
      await tracker.comment(e.n, `**Factory:** blocked (${s.blocked}). The workflow has no next step for this outcome. Fix the cause, then comment \`/unblock\` to run \`${name}\` again.${notes ? '\n\n> ' + String(notes).slice(0, 500) : ''}`).catch(() => {})
      return
    }
    s.step = next
    s.fresh = true
    s.gate = null
    event(e.n, `${name}: ${outcome} -> ${next}`)
    await save(e)
    setLane(e)
    if (next === 'done') await tracker.comment(e.n, `**Factory:** done. Path: ${s.path.join(' -> ')}`).catch(() => {})
  }

  // Write 'running' before anything starts, so a crash re-enters the step instead of starting it twice.
  async function begin(e, name, before) {
    e.state.running = { step: name, runId: randomBytes(6).toString('hex'), startedAt: iso() }
    if (await save(e)) return true
    Object.assign(e.state, before, { running: null })
    e.held = true
    return false
  }

  async function runAgent(e, name, profile, promptName, outcomes, resume) {
    const s = e.state
    const sessionId = resume ? (s.sessions[profile.name] ?? null) : null
    const round = e.until?.round || 0
    const dir = runDir(home, config.tracker.repo, e.n, name, (s.visits[name] || 1) * 100 + round)
    const ctx = context(e)
    const run = { runId: s.running?.runId, issue: e.n, step: name, outcomes, reported: false, result: null }
    run.payload = { issue: ctx.issue, step: name, prompt: render(promptText(promptName), ctx).text, outcomes, worktree: cwdOf(e),
      branch: s.branch, base: ctx.base, pr: s.pr, until: e.until || null, command: s.command || null, answer: s.answer || null }
    const token = mcp.issueToken(run)
    const gitRoots = profile.cli === 'codex' ? await gitStageRoots(cwdOf(e)) : []
    const { argv, env, files } = buildRun(profile, { gitRoots, prompt: render(config.prompts.bootstrap, ctx).text, sessionId, mcpUrl: mcp.url, token,
      mcpConfigFile: path.join(dir, 'mcp.json'), pluginDir, tokenEnv: config.tracker.token_env })
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(f, c, { mode: 0o600 })
    e.agentName = profile.name
    e.startedAt = iso()
    event(e.n, `${name}: started ${profile.name}`)
    if (stopping) throw new Stopped()
    const proc = spawnAgent(argv, { cwd: cwdOf(e), env, logFile: path.join(dir, 'agent.log') })
    e.kill = proc.kill
    if (proc.pid && s.running) { s.running.pid = proc.pid; s.running.cmd = path.basename(argv[0]); await save(e) }
    const timer = setTimer(() => { event(e.n, `${name}: timed out`); proc.kill() }, config.steps[name].timeoutMs)
    const { stdout } = await proc.done
    clearTimer(timer)
    mcp.revoke(token)
    e.kill = null
    if (stopping) throw new Stopped()
    const r = parseResult(profile, stdout)
    if (r.sessionId) s.sessions[profile.name] = r.sessionId
    if (r.costUsd) spendUsd += r.costUsd
    return run.result || { outcome: 'failed', notes: 'the agent exited without calling report' }
  }

  async function runStep(e) {
    const s = e.state, name = s.step, raw = config.steps[name]
    const step = await resolveStep(raw, await facts(e, { outcome: lastOutcome(s) }), runCmd(e), config.agents)
    const before = { visits: s.visits, fresh: s.fresh }
    if (s.fresh) {
      const r = enter(s.visits, name, step)
      s.visits = r.visits
      s.fresh = false
      s.untilRounds[name] = 0
      e.until = null
      if (r.exhausted) return finish(e, step, 'exhausted')
    }
    const kind = kindOf(raw)
    if (raw.gate === 'owner' && s.gate !== 'approved') {
      s.gate = 'waiting'
      event(e.n, `${name}: waiting for /pass`)
      await save(e)
      return setLane(e)
    }
    const executes = kind === 'run' || kind === 'agent' || (kind === 'pr_merge' && raw.pr_merge.approve === 'agent' && s.gate !== 'approved')
    if (executes && !cwdFor(e)) {
      s.blocked = `worktree missing: ${worktreePath(e)}`
      event(e.n, s.blocked)
      await save(e)
      await tracker.comment(e.n, `**Factory:** blocked (${s.blocked}). Recreate it or comment \`/redesign\`, then \`/unblock\`.`).catch(() => {})
      return
    }
    const shell = (cmd, logName) => {
      const ac = new AbortController()
      e.abort = () => ac.abort()
      if (stopping || s.paused) ac.abort()   // stop or /hold came before the command started
      const dir = runDir(home, config.tracker.repo, e.n, name, s.visits[name])
      return runCommand({ cmd: render(cmd, context(e)).text, cwd: cwdOf(e), env: runEnv(e), timeoutMs: step.timeoutMs, logFile: path.join(dir, logName), signal: ac.signal })
        .finally(() => { e.abort = null })
    }
    if (kind === 'run') {
      if (!await begin(e, name, before)) return
      const r = await shell(step.run, 'run.log')
      if (stopping) throw new Stopped()
      return finish(e, step, r.code === 0 ? 'pass' : 'fail', r.timedOut ? 'timed out' : '', r.output)
    }
    if (kind === 'agent') {
      if (!await begin(e, name, before)) return
      if (!step.until) {
        let r = await runAgent(e, name, step.agent, step.prompt, step.outcomes || ['done'], step.session === 'continue')
        if (r.outcome !== 'failed' && step.check && !s.paused) {
          const chk = await shell(step.check, 'check.log')
          if (stopping) throw new Stopped()
          if (chk.code !== 0) r = { outcome: 'failed', notes: `check failed: ${tail(chk.output).slice(-500)}` }
        }
        return finish(e, step, r.outcome, r.notes)
      }
      for (let round = 1; ; round++) {
        s.untilRounds[name] = round
        e.until = { ...(e.until || {}), round, max: step.until.max }
        const r = await runAgent(e, name, step.agent, step.prompt, ['done'], round > 1 || step.session === 'continue')
        if (r.outcome !== 'done') return finish(e, step, r.outcome, r.notes)
        if (s.paused) return finish(e, step, 'done')
        const chk = await shell(step.until.check, `check-${round}.log`)
        if (stopping) throw new Stopped()
        e.until = { round, max: step.until.max, output: tail(chk.output) }
        if (chk.code === 0) return finish(e, step, 'met', r.notes, chk.output)
        if (round >= step.until.max) return finish(e, step, 'exhausted', r.notes, chk.output)
        event(e.n, `${name}: check failed, round ${round + 1} of ${step.until.max}`)
      }
    }
    if (kind === 'wait') {
      s.gate = 'waiting'
      event(e.n, `${name}: waiting for ${[].concat(raw.wait?.command || ['/answer', '/unblock']).join(' or ')}`)
      await save(e)
      return setLane(e)
    }
    if (kind === 'pr_open') {
      const o = raw.pr_open || {}
      let pr = s.pr || await tracker.prForBranch(s.branch)
      if (!pr) pr = await tracker.openPr({ branch: s.branch, base: config.worktree.base,
        title: render(o.title ?? '{{issue.title}}', context(e)).text, body: render(o.body ?? 'Issue #{{issue.number}}', context(e)).text })
      s.pr = pr
      return finish(e, step, 'opened')
    }
    if (kind === 'pr_merge') {
      const pm = raw.pr_merge || {}
      if (!s.pr) s.pr = await tracker.prForBranch(s.branch)
      if (!s.pr) return finish(e, step, 'failed', 'no open pull request for ' + s.branch)
      if (pm.approve === 'human' && s.gate !== 'approved') {
        s.gate = 'waiting'
        event(e.n, `${name}: waiting for /pass on PR #${s.pr}`)
        await save(e)
        return setLane(e)
      }
      if (pm.approve === 'agent' && s.gate !== 'approved') {
        if (!await begin(e, name, before)) return
        const profile = typeof pm.reviewer === 'string' ? { name: pm.reviewer, ...config.agents[pm.reviewer] } : { name: 'reviewer', ...pm.reviewer }
        const r = await runAgent(e, name, profile, pm.prompt || 'merge_review', ['ready', 'changes'], false)
        if (r.outcome !== 'ready') return finish(e, step, r.outcome, r.notes)
        s.gate = 'approved'
        s.running = null
        await save(e)   // so a held re-check next tick doesn't review again
      }
      const st = await tracker.prStatus(s.pr)
      if (st.state === 'MERGED') return finish(e, step, 'merged')
      const req = [].concat(pm.require || ['checks_green', 'mergeable'])
      if (req.includes('review_ready')) {
        const last = [...s.path].reverse().find(p => /:(ready|changes)$/.test(p))
        if (!last?.endsWith(':ready')) return finish(e, step, 'failed', 'the last review did not say ready')
      }
      if (req.includes('mergeable') && st.mergeable === false) return finish(e, step, 'conflict')
      if ((req.includes('mergeable') && st.mergeable === null) || (req.includes('checks_green') && !st.checksGreen)) {
        e.held = true  // look again next tick
        return
      }
      await tracker.mergePr(s.pr, pm.method || 'squash')
      return finish(e, step, 'merged')
    }
    s.blocked = `step '${name}' has no kind`
    await save(e)
  }

  function advance(e) {
    if (paused || stopping || e.live || e.held || e.refreshing || e.unreadable || e.cmdsPending) return
    const s = e.state
    if (s.step === 'done' || s.blocked || s.paused || isWaiting(s)) return
    const raw = config.steps[s.step]
    if (!raw) { s.blocked = `unknown step '${s.step}'`; track(save(e)); return }
    const needsAgent = kindOf(raw) === 'agent' || (kindOf(raw) === 'pr_merge' && raw.pr_merge?.approve === 'agent' && s.gate !== 'approved')
    if (needsAgent && busyAgents() >= config.seats.agents) return
    e.live = { agent: needsAgent, step: s.step }
    track(runStep(e)
      .catch(err => {
        if (err instanceof Stopped) return
        if (isTrackerError(err)) {
          e.trackerErrors = (e.trackerErrors || 0) + 1
          if (e.trackerErrors < TRACKER_RETRIES) { e.held = true; event(e.n, `${s.step}: tracker error, will retry: ${err.message}`); return }
          s.running = null
          s.blocked = `tracker error at ${s.step}`
          event(e.n, `blocked: ${s.blocked}: ${err.message}`)
          return save(e).then(() => tracker.comment(e.n, `**Factory:** blocked (${s.blocked}) after ${TRACKER_RETRIES} tries: ${err.message}\nFix the cause, then comment \`/unblock\`.`)).catch(() => {})
        }
        else { event(e.n, `${s.step}: engine error: ${err.message}`); s.running = null; s.blocked = `engine error at ${s.step}`; return save(e) }
      })
      .finally(() => { e.live = null; e.agentName = null; e.startedAt = null; if (!stopping) advanceAll() }))
  }
  function advanceAll() { for (const e of entries.values()) advance(e) }

  async function applyCommands(e, issue) {
    const all = tracker.ownerCommands(issue)
    e.cmdsPending = false
    if (!all.length || e.state.step === 'done') return
    const s = e.state
    // Ids of commands already acted on are kept in the state, so a reaction that fails can't make one run twice.
    const handled = new Set(s.handled || [])
    const cmds = all.filter(c => !handled.has(c.commentId))
    for (const c of cmds) {
      const raw = config.steps[s.step] || {}
      const kind = kindOf(raw)
      if (c.name === '/hold') s.paused = true
      else if (c.name === '/resume') s.paused = false
      else if (c.name === '/pass' && isWaiting(s) && (kind === 'pr_merge' || raw.gate === 'owner')) s.gate = 'approved'
      else if (c.name === '/unblock' && s.blocked) { s.blocked = null; s.fresh = true }
      else if (kind === 'wait' && isWaiting(s) && [].concat(raw.wait?.command || ['/answer', '/unblock']).includes(c.name)) {
        s.answer = c.text
        s.gate = null
        await finish(e, raw, 'done', c.text)
      } else if (config.commands[c.name]?.goto) {
        s.step = config.commands[c.name].goto
        s.fresh = true
        s.gate = null
        s.blocked = null
        s.command = { name: c.name, text: c.text }
        s.path.push(c.name)
      } else {
        event(e.n, `ignored ${c.name}: nothing here takes it`)
        await tracker.comment(e.n, `**Factory:** \`${c.name}\` does nothing at step \`${s.step}\`.`).catch(() => {})
      }
      event(e.n, `owner: ${c.name}${c.text ? ' ' + c.text : ''}`)
    }
    if (cmds.length) {
      s.handled = [...handled, ...cmds.map(c => c.commentId)].slice(-50)
      if (!await save(e)) return
    }
    for (const c of all) await tracker.react(c.commentId, 'rocket')
  }

  // An issue with a step running: read its commands now. /hold stops the run at once; the rest wait until the step ends,
  // and no next step starts before they are applied.
  async function liveRead(e) {
    const issue = await tracker.getIssue(e.n)
    const handled = new Set(e.state.handled || [])
    const cmds = tracker.ownerCommands(issue).filter(c => !handled.has(c.commentId))
    if (!cmds.length) return
    e.cmdsPending = true
    if (cmds.some(c => c.name === '/hold') && !e.state.paused) {
      e.state.paused = true
      event(e.n, 'owner: /hold, stopping the running step')
      e.kill?.()
      e.abort?.()
    }
  }

  function unreadable(n) {
    if (notedUnreadable.has(n)) return
    notedUnreadable.add(n)
    event(n, 'state comment is unreadable')
    return tracker.comment(n, '**Factory:** the state comment is unreadable; fix or delete it to resume.')
  }

  async function refresh(e) {
    e.refreshing = true
    try {
      const r = await tracker.readState(e.n)
      if (r.error) { e.unreadable = true; return unreadable(e.n) }
      e.unreadable = false
      notedUnreadable.delete(e.n)
      e.issue = flat(r.issue)
      if (!r.state) {
        if (e.dirty) return save(e)
        entries.delete(e.n)   // someone deleted the state comment: the issue starts over
        return
      }
      if (!e.dirty) { e.state = r.state; e.commentId = r.commentId }
      await applyCommands(e, r.issue)
      if (e.dirty) await save(e)
    } finally { e.refreshing = false }
  }

  function entry(issue, state, commentId) {
    return { n: issue.number, issue: flat(issue), state, commentId, live: null, outputs: {}, until: null, lastStatus: null, agentName: null, startedAt: null }
  }

  async function adopt(i, r) {
    const e = entry(r.issue, r.state, r.commentId)
    entries.set(i.number, e)
    if (e.state.step === 'done') return
    if (e.state.running) {
      if (killOrphan(e.state.running)) event(i.number, `stopped the agent left running before the restart (pid ${e.state.running.pid})`)
      event(i.number, `re-entering ${e.state.running.step} after a restart`)
      e.state.running = null
      e.state.fresh = true
      e.dirty = true
    }
    e.refreshing = true
    try { await applyCommands(e, r.issue); if (e.dirty) await save(e) } finally { e.refreshing = false }
  }

  function ordered(found) {
    const newest = [].concat(config.tracker.order || []).includes('newest')
    return [...found].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) * (newest ? -1 : 1) || a.number - b.number)
  }

  async function tick() {
    if (ticking) return ticking
    ticking = (async () => {
      try {
        for (const e of entries.values()) e.held = false
        const found = ordered(await tracker.findIssues(config.tracker.pick))
        // One issue that can't be read must not hold up the others.
        const each = async (n, fn) => {
          try { await fn() } catch (err) {
            if (!isTrackerError(err)) throw err
            event(n, `tracker: ${err.message}`)
          }
        }
        for (const e of [...entries.values()]) {
          if (e.state.step === 'done') continue
          await each(e.n, () => e.live ? liveRead(e) : refresh(e))
        }
        for (const i of found) {
          if (entries.has(i.number) || noState.has(i.number)) continue
          await each(i.number, async () => {
            const r = await tracker.readState(i.number)
            if (r.error) return unreadable(i.number)
            notedUnreadable.delete(i.number)
            if (r.state) await adopt(i, r)
            else noState.add(i.number)
          })
        }
        const open = new Set(found.map(i => i.number))
        for (const n of noState) if (!open.has(n)) noState.delete(n)
        for (const i of found) {
          if (!noState.has(i.number)) continue
          if (paused || inFlight() >= config.seats.issues || busyAgents() >= config.seats.agents) break
          const branch = render(config.worktree.branch, { issue: i }).text
          const e = entry(i, { ...newState(i.number, config.start, branch), fresh: true }, null)
          if (!await save(e)) break
          entries.set(i.number, e)
          noState.delete(i.number)
          event(i.number, `picked up: ${i.title}`)
          setLane(e)
        }
      } catch (err) {
        event(null, isTrackerError(err) ? `tracker: ${err.message}` : `engine: ${err.message}`)
      } finally {
        ticking = null
      }
      advanceAll()
    })()
    return ticking
  }

  function snapshot() {
    return {
      paused, spendUsd,
      seats: { agents: config.seats.agents, busy: busyAgents(), issues: config.seats.issues, inFlight: inFlight() },
      issues: [...entries.values()].map(e => ({
        number: e.n, title: e.issue.title, step: e.state.step, visit: e.state.visits[e.state.step] || 0, running: !!e.live,
        blocked: e.state.blocked, waiting: isWaiting(e.state) ? e.state.step : null, paused: e.state.paused, pr: e.state.pr,
        agent: e.live?.agent ? e.agentName : null, startedAt: e.startedAt, lastStatus: e.lastStatus, path: e.state.path,
      })),
      events: events.slice(),
    }
  }

  return {
    tick, snapshot,
    async idle() { while (pending.size || ticking) await Promise.allSettled([...pending, ticking]) },
    pause(on) { paused = !!on; event(null, paused ? 'paused' : 'resumed'); if (!paused) advanceAll() },
    async start() {
      mcp = await startMcp({
        handlers: {
          getStep: run => run.payload,
          status: (run, st) => { const e = entries.get(run.issue); if (e) e.lastStatus = { ...st, at: iso() } },
          report: (run, r) => { run.result = r; event(run.issue, `${run.step}: reported ${r.outcome}`) },
        },
        statusToken, statusJson: () => snapshot(),
      })
      event(null, 'engine started')
      return { mcpUrl: mcp.url, port: mcp.port, statusToken }
    },
    async stop() {
      stopping = true
      for (const e of entries.values()) { e.kill?.(); e.abort?.() }
      await Promise.allSettled([...pending])
      if (mcp) await mcp.close()
    },
  }
}
