// Task 9: the engine loop. Fake tracker, fake agent (real processes over the real MCP endpoint), injected shell runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateConfig } from '../bin/config.mjs'
import { createEngine, spawnProcess, gitStageRoots } from '../bin/engine.mjs'
import { spawn, execFileSync } from 'node:child_process'
import { startMcp } from '../bin/mcp.mjs'
import { newState, encodeState } from '../bin/state.mjs'
import { makeFakeTracker } from './fixtures/fake-tracker.mjs'

const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-agent.mjs')
const agent = (outcome, tag = '') => ({ command: [process.execPath, FAKE, outcome, tag] })

function config(steps, { agents = {}, start, seats, commands } = {}) {
  const raw = {
    tracker: { repo: 'o/r', owner: 'me', pick: 'label:approved' },
    worktree: { root: 'wt' },
    seats, commands, start,
    agents: { designer: agent('designed'), coder: agent('done'), reviewer: agent('ready'), ...agents },
    prompts: { bootstrap: 'Use the factory-step skill.', p: 'Work on #{{issue.number}}.', merge_review: 'Check the merge.' },
    steps,
  }
  const { config, errors } = validateConfig(raw, import.meta.dirname)
  assert.deepEqual(errors, [])
  return config
}

// cmds: { 'npm test': [1, 0] } -> exit codes in order (last one repeats).
function shell(cmds = {}) {
  const ran = []
  const run = async ({ cmd }) => {
    ran.push(cmd)
    const q = cmds[cmd]
    const code = Array.isArray(q) ? (q.length > 1 ? q.shift() : q[0]) : (q ?? 0)
    return { code, output: `ran ${cmd}\n`, timedOut: false }
  }
  run.ran = ran
  return run
}

// A shell whose 'slow' command waits until release(); it also honours the abort signal.
function blockingShell() {
  let release
  const gate = new Promise(r => { release = r })
  const run = async opts => {
    run.calls.push(opts)
    if (opts.cmd !== 'slow') return { code: 0, output: '', timedOut: false }
    if (opts.signal?.aborted) { run.aborted = true; return { code: null, output: '', timedOut: false } }
    return Promise.race([gate.then(() => ({ code: 0, output: '', timedOut: false })),
      new Promise(r => opts.signal?.addEventListener('abort', () => { run.aborted = true; r({ code: null, output: '', timedOut: false }) }))])
  }
  run.calls = []
  run.release = () => release()
  return run
}

async function setup(cfg, issues, { runCommand = shell(), seed, worktrees = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-engine-'))
  if (worktrees) for (const i of issues) fs.mkdirSync(path.join(home, 'wt', 'issue-' + i.number), { recursive: true })
  const tracker = makeFakeTracker(issues)
  if (seed) await seed(tracker)
  const log = path.join(home, 'agents.log')
  process.env.FAKE_AGENT_LOG = log
  const engine = createEngine({ config: cfg, tracker, home, repoDir: home, startMcp, runCommand, now: () => Date.parse('2026-12-17T12:00:00Z'), log: () => {} })
  await engine.start()
  const agentRuns = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
  return { engine, tracker, agentRuns, runCommand }
}

async function drive(engine, until, max = 30) {
  for (let i = 0; i < max; i++) {
    await engine.tick()
    await engine.idle()
    if (until()) return
  }
  throw new Error('did not settle')
}

const lifecycle = {
  design: { agent: 'designer', prompt: 'p', outcomes: ['designed'], next: { designed: 'code' } },
  code: { agent: 'coder', prompt: 'p', next: 'open_pr' },
  open_pr: { pr_open: { title: '{{issue.title}}' }, next: { opened: 'self_qa' } },
  self_qa: { run: 'npm test', max_visits: 3, next: { pass: 'review', fail: 'code', exhausted: 'done' } },
  review: { agent: 'reviewer', prompt: 'p', outcomes: ['ready', 'changes'], max_visits: 3, next: { ready: 'merge', changes: 'code', exhausted: 'done' } },
  merge: { pr_merge: { approve: 'auto', method: 'squash' }, next: { merged: 'done' } },
}

test('happy path', async t => {
  const { engine, tracker } = await setup(config(lifecycle), [{ number: 1, title: 'Add export' }])
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.deepEqual(tracker.stateOf(1).path, ['design:designed', 'code:done', 'open_pr:opened', 'self_qa:pass', 'review:ready', 'merge:merged'])
  assert.ok(tracker.calls.some(c => c[0] === 'mergePr' && c[1] === 100 && c[2] === 'squash'))
  assert.equal(tracker.prs.get(100).title, 'Add export')
})

test('run steps get issue facts as environment variables, not in the command text', async t => {
  const seen = []
  const run = async ({ cmd, env }) => { seen.push({ cmd, env }); return { code: 0, output: '', timedOut: false } }
  const steps = { push: { run: 'git push origin "$FACTORY_BRANCH"', next: { pass: 'done', fail: 'done' } } }
  const { engine, tracker } = await setup(config(steps), [{ number: 7, title: 'x"; rm -rf ~; echo "' }], { runCommand: run })
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(7)?.step === 'done')
  const r = seen.find(s => s.cmd.startsWith('git push'))
  assert.equal(r.cmd, 'git push origin "$FACTORY_BRANCH"')
  assert.equal(r.env.FACTORY_ISSUE, '7')
  assert.equal(r.env.FACTORY_BRANCH, 'issue-7')
  assert.equal(r.env.FACTORY_TITLE, 'x"; rm -rf ~; echo "')
  assert.equal(r.env.FACTORY_BASE, 'main')
  assert.ok('FACTORY_WORKTREE' in r.env && 'FACTORY_PR' in r.env)
})

test('run steps do not get the bot token', async t => {
  const seen = []
  const run = async ({ cmd, env }) => { seen.push(env); return { code: 0, output: '', timedOut: false } }
  process.env.FACTORY_GH_TOKEN = 'secret'
  t.after(() => { delete process.env.FACTORY_GH_TOKEN })
  const steps = { test: { run: 'npm test', next: { pass: 'done', fail: 'done' } } }
  const { engine, tracker } = await setup(config(steps), [{ number: 8, title: 't' }], { runCommand: run })
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(8)?.step === 'done')
  for (const k of ['FACTORY_GH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) assert.ok(k in seen[0] && seen[0][k] === undefined, k)
})

test('fix loop is bounded by max_visits', async t => {
  const steps = {
    review: { agent: 'reviewer', prompt: 'p', outcomes: ['ready', 'changes'], next: { ready: 'done', changes: 'fix' } },
    fix: { agent: 'coder', prompt: 'p', max_visits: 2, next: { done: 'review', exhausted: 'finisher' } },
    finisher: { agent: 'coder', prompt: 'p', next: 'done' },
  }
  const { engine, tracker } = await setup(config(steps, { agents: { reviewer: agent('changes') } }), [{ number: 1, title: 't' }])
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  const p = tracker.stateOf(1).path
  assert.equal(p.filter(x => x === 'fix:done').length, 2)
  assert.ok(p.includes('fix:exhausted'))
  assert.equal(p.at(-1), 'finisher:done')
})

test('choose picks the agent by label', async t => {
  const steps = { code: { choose: [{ when: { labels: ['image'] }, agent: 'media', prompt: 'p' }, { else: { agent: 'coder', prompt: 'p' } }], next: 'done' } }
  const { engine, tracker, agentRuns } = await setup(config(steps, { agents: { media: agent('done', 'media'), coder: agent('done', 'coder') } }),
    [{ number: 1, title: 'pic', labels: ['image'] }, { number: 2, title: 'txt' }])
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done' && tracker.stateOf(2)?.step === 'done')
  const tags = agentRuns().map(r => r.argv[1]).sort()
  assert.deepEqual(tags, ['coder', 'media'])
})

test('until loop meets its check', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', until: { check: 'make check', max: 5 }, next: { met: 'done', exhausted: 'done' } } }
  const run = shell({ 'make check': [1, 1, 0] })
  const { engine, tracker, agentRuns } = await setup(config(steps), [{ number: 1, title: 't' }], { runCommand: run })
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.deepEqual(tracker.stateOf(1).path, ['code:met'])
  assert.equal(tracker.stateOf(1).untilRounds.code, 3)
  assert.equal(agentRuns().length, 3)
})

test('until loop runs out', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', until: { check: 'make check', max: 2 }, next: { met: 'done', exhausted: 'done' } } }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { runCommand: shell({ 'make check': [1] }) })
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.deepEqual(tracker.stateOf(1).path, ['code:exhausted'])
})

test('no report means failed, and an unmapped failure blocks', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', next: 'done' } }
  const { engine, tracker } = await setup(config(steps, { agents: { coder: agent('none') } }), [{ number: 1, title: 't' }])
  t.after(() => engine.stop())
  await drive(engine, () => !!tracker.stateOf(1)?.blocked)
  assert.equal(tracker.stateOf(1).blocked, 'failed at code')
  assert.deepEqual(tracker.stateOf(1).path, ['code:failed'])
  assert.ok(tracker.botComments(1).some(b => /failed at code/.test(b)))
})

test('a human gate waits without a seat, and /pass merges', async t => {
  const steps = {
    open_pr: { pr_open: { title: 't' }, next: { opened: 'merge' } },
    merge: { pr_merge: { approve: 'human' }, next: { merged: 'done' } },
  }
  const { engine, tracker } = await setup(config(steps, { seats: { issues: 1 } }), [{ number: 1, title: 'a', createdAt: '2026-01-01' }, { number: 2, title: 'b', createdAt: '2026-01-02' }])
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.gate === 'waiting' && tracker.stateOf(2)?.gate === 'waiting')
  assert.equal(engine.snapshot().issues.find(i => i.number === 1).waiting, 'merge')
  const cid = tracker.addComment(1, 'me', '/pass')
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.ok(tracker.issue(1).comments.find(c => c.id === cid).rocket)
  assert.equal(tracker.stateOf(2).step, 'merge')
})

test('a restart re-enters the running step and counts the visit', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', next: 'done' } }
  const seed = async tr => {
    const s = { ...newState(1, 'code', 'issue-1'), visits: { code: 1 }, running: { step: 'code', runId: 'old', startedAt: 'x' } }
    tr.addComment(1, 'factory-bot', encodeState(s))
  }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { seed })
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.equal(tracker.stateOf(1).visits.code, 2)
})

test('an unreadable state is reported once and left alone', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', next: 'done' } }
  const seed = async tr => { tr.addComment(1, 'factory-bot', '<!-- factory-state {broken -->') }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { seed })
  t.after(() => engine.stop())
  await engine.tick(); await engine.idle()
  await engine.tick(); await engine.idle()
  assert.equal(tracker.botComments(1).filter(b => /unreadable/.test(b)).length, 1)
  assert.equal(tracker.calls.filter(c => c[0] === 'writeState' && c[1] === 1).length, 0)
})

test('a tracker failure abandons the tick and the next tick recovers', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', next: 'done' } }
  const { engine, tracker, agentRuns } = await setup(config(steps), [{ number: 1, title: 't' }])
  t.after(() => engine.stop())
  tracker.failNext('findIssues')
  await engine.tick(); await engine.idle()
  assert.equal(agentRuns().length, 0)
  assert.match(engine.snapshot().events[0].text, /rate limit/)
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
})

test('commands from anyone but the owner are ignored', async t => {
  const steps = { merge: { pr_merge: { approve: 'human' }, next: { merged: 'done' } } }
  const seed = async tr => { tr.addComment(1, 'factory-bot', encodeState({ ...newState(1, 'merge', 'issue-1'), pr: 100, gate: 'waiting', visits: { merge: 1 } })) }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { seed })
  t.after(() => engine.stop())
  tracker.prs.set(100, { state: 'OPEN', mergeable: true, checksGreen: true, branch: 'issue-1' })
  tracker.addComment(1, 'factory-bot', '/pass')
  tracker.addComment(1, 'mallory', '/pass')
  await engine.tick(); await engine.idle()
  await engine.tick(); await engine.idle()
  assert.equal(tracker.stateOf(1).step, 'merge')
  assert.ok(!tracker.calls.some(c => c[0] === 'mergePr'))
})

test('/fix sends the issue to the command step with its text', async t => {
  const steps = {
    merge: { pr_merge: { approve: 'human' }, next: { merged: 'done' } },
    fix: { agent: 'coder', prompt: 'Fix: {{command.text}}', next: 'merge' },
  }
  const seed = async tr => { tr.addComment(1, 'factory-bot', encodeState({ ...newState(1, 'merge', 'issue-1'), pr: 100, gate: 'waiting', visits: { merge: 1 } })) }
  const { engine, tracker } = await setup(config(steps, { commands: { '/fix': { goto: 'fix' } } }), [{ number: 1, title: 't' }], { seed })
  t.after(() => engine.stop())
  tracker.prs.set(100, { state: 'OPEN', mergeable: true, checksGreen: true, branch: 'issue-1' })
  tracker.addComment(1, 'me', '/fix the label colour')
  await drive(engine, () => tracker.stateOf(1)?.path.includes('fix:done'))
  assert.equal(tracker.stateOf(1).step, 'merge')
  assert.equal(tracker.stateOf(1).command.text, 'the label colour')
})

test('/hold while a step runs stops the issue before its next step, and /resume carries on', async t => {
  const steps = { a: { run: 'slow', next: { pass: 'b', fail: 'b' } }, b: { run: 'quick', next: { pass: 'done', fail: 'done' } } }
  const run = blockingShell()
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { runCommand: run })
  t.after(() => engine.stop())
  await engine.tick()
  const hold = tracker.addComment(1, 'me', '/hold')
  await engine.tick()
  run.release()
  await engine.idle()
  assert.equal(tracker.stateOf(1).step, 'a')
  assert.equal(tracker.stateOf(1).paused, true)
  assert.ok(!run.calls.some(c => c.cmd === 'quick'))
  await engine.tick(); await engine.idle()
  assert.ok(tracker.issue(1).comments.find(c => c.id === hold).rocket)
  tracker.addComment(1, 'me', '/resume')
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
})

test('approve: agent reviews once, then waits for checks without reviewing again', async t => {
  const steps = { open_pr: { pr_open: {}, next: { opened: 'merge' } }, merge: { pr_merge: { approve: 'agent', reviewer: 'reviewer' }, next: { merged: 'done', changes: 'done' } } }
  const { engine, tracker, agentRuns } = await setup(config(steps), [{ number: 1, title: 't' }])
  t.after(() => engine.stop())
  tracker.prDefaults.checksGreen = false
  for (let i = 0; i < 4; i++) { await engine.tick(); await engine.idle() }
  tracker.prs.get(100).checksGreen = true
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.equal(agentRuns().filter(r => r.step === 'merge').length, 1)
})

test('gate: owner waits for /pass before the step runs', async t => {
  const steps = { deploy: { gate: 'owner', run: 'deploy', next: { pass: 'done', fail: 'done' } } }
  const run = shell()
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { runCommand: run })
  t.after(() => engine.stop())
  await engine.tick(); await engine.idle()
  await engine.tick(); await engine.idle()
  assert.equal(tracker.stateOf(1).gate, 'waiting')
  assert.ok(!run.ran.includes('deploy'))
  tracker.addComment(1, 'me', '/pass')
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  assert.ok(run.ran.includes('deploy'))
})

test('check on an agent step: a failing check makes the outcome failed', async t => {
  const steps = { code: { agent: 'coder', prompt: 'p', check: 'verify', next: 'done' } }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { runCommand: shell({ verify: 1 }) })
  t.after(() => engine.stop())
  await drive(engine, () => !!tracker.stateOf(1)?.blocked)
  assert.deepEqual(tracker.stateOf(1).path, ['code:failed'])
})

test('a restart kills the agent the crashed engine left behind', async t => {
  const orphan = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
  const gone = new Promise(r => orphan.on('exit', r))
  const steps = { code: { agent: 'coder', prompt: 'p', next: 'done' } }
  const seed = async tr => {
    tr.addComment(1, 'factory-bot', encodeState({ ...newState(1, 'code', 'issue-1'), visits: { code: 1 }, running: { step: 'code', runId: 'old', startedAt: 'x', pid: orphan.pid, cmd: 'sleep' } }))
  }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }], { seed })
  t.after(() => engine.stop())
  await drive(engine, () => tracker.stateOf(1)?.step === 'done')
  await gone
})

test('one issue that cannot be read does not stop the others', async t => {
  const steps = { merge: { pr_merge: { approve: 'human' }, next: { merged: 'done' } } }
  const seed = async tr => {
    for (const n of [1, 2]) tr.addComment(n, 'factory-bot', encodeState({ ...newState(n, 'merge', 'issue-' + n), pr: 100 + n, gate: 'waiting', visits: { merge: 1 } }))
  }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 'a' }, { number: 2, title: 'b' }], { seed })
  t.after(() => engine.stop())
  for (const n of [1, 2]) tracker.prs.set(100 + n, { state: 'OPEN', mergeable: true, checksGreen: true, branch: 'issue-' + n })
  await engine.tick(); await engine.idle()
  tracker.breakIssue('readState', 1)
  tracker.addComment(2, 'me', '/pass')
  await drive(engine, () => tracker.stateOf(2)?.step === 'done')
})

test('a step whose tracker call keeps failing is blocked with the error', async t => {
  const steps = { open_pr: { pr_open: {}, next: { opened: 'done' } } }
  const { engine, tracker } = await setup(config(steps), [{ number: 1, title: 't' }])
  t.after(() => engine.stop())
  tracker.breakIssue('openPr')
  await drive(engine, () => !!tracker.stateOf(1)?.blocked, 12)
  assert.match(tracker.stateOf(1).blocked, /tracker error at open_pr/)
  assert.ok(tracker.botComments(1).some(b => /rate limit/.test(b)))
})

test('a failed reaction does not apply the command twice', async t => {
  const steps = {
    merge: { pr_merge: { approve: 'human' }, next: { merged: 'done' } },
    fix: { agent: 'coder', prompt: 'p', next: 'merge' },
  }
  const seed = async tr => { tr.addComment(1, 'factory-bot', encodeState({ ...newState(1, 'merge', 'issue-1'), pr: 100, gate: 'waiting', visits: { merge: 1 } })) }
  const { engine, tracker, agentRuns } = await setup(config(steps, { commands: { '/fix': { goto: 'fix' } } }), [{ number: 1, title: 't' }], { seed })
  t.after(() => engine.stop())
  tracker.prs.set(100, { state: 'OPEN', mergeable: true, checksGreen: true, branch: 'issue-1' })
  const c = tracker.addComment(1, 'me', '/fix it')
  tracker.failNext('react')
  for (let i = 0; i < 4; i++) { await engine.tick(); await engine.idle() }
  assert.equal(agentRuns().filter(r => r.step === 'fix').length, 1)
  assert.ok(tracker.issue(1).comments.find(x => x.id === c).rocket)
})

test('a missing worktree blocks the step instead of using the main checkout', async t => {
  const steps = { setup: { run: 'make-worktree', next: { pass: 'code', fail: 'done' } }, code: { agent: 'coder', prompt: 'p', next: 'done' } }
  const { engine, tracker, agentRuns } = await setup(config(steps), [{ number: 1, title: 't' }], { worktrees: false })
  t.after(() => engine.stop())
  await drive(engine, () => !!tracker.stateOf(1)?.blocked)
  assert.match(tracker.stateOf(1).blocked, /worktree missing/)
  assert.equal(agentRuns().length, 0)
})

test('stop kills running shell steps', async () => {
  const steps = { a: { run: 'slow', next: { pass: 'done', fail: 'done' } } }
  const run = blockingShell()
  const { engine } = await setup(config(steps), [{ number: 1, title: 't' }], { runCommand: run })
  await engine.tick()
  await engine.stop()
  assert.equal(run.aborted, true)
})

test('spawnProcess escalates to SIGKILL when SIGTERM is ignored', async () => {
  const p = spawnProcess([process.execPath, '-e', 'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000)'], { cwd: os.tmpdir(), env: process.env, killGraceMs: 50, exitGraceMs: 50 })
  await new Promise(r => setTimeout(r, 300))
  p.kill()
  const r = await p.done
  assert.notEqual(r.code, 0)
})

test('spawnProcess does not wait on a background child holding stdout', async () => {
  const p = spawnProcess(['sh', '-c', 'sleep 30 & echo hi'], { cwd: os.tmpdir(), env: process.env, exitGraceMs: 50 })
  const r = await p.done
  assert.equal(r.stdout, 'hi\n')
})

test('gitStageRoots gives a worktree its own git folder and the objects, never the whole .git', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-git-')))
  const git = (...a) => execFileSync('git', a, { cwd: path.join(dir, 'r'), stdio: 'pipe' })
  fs.mkdirSync(path.join(dir, 'r'))
  git('init', '-q', '-b', 'main'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x')
  git('worktree', 'add', '-q', '-b', 'issue-1', '../wt')
  assert.deepEqual(await gitStageRoots(path.join(dir, 'wt')), [path.join(dir, 'r/.git/worktrees/wt'), path.join(dir, 'r/.git/objects')])
  assert.deepEqual(await gitStageRoots(path.join(dir, 'r')), [])
  assert.deepEqual(await gitStageRoots(dir), [])
})
