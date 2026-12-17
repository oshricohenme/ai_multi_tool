// Task 9: the engine loop. Fake tracker, fake agent (real processes over the real MCP endpoint), injected shell runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateConfig } from '../bin/config.mjs'
import { createEngine } from '../bin/engine.mjs'
import { startMcp } from '../bin/mcp.mjs'
import { newState, encodeState } from '../bin/state.mjs'
import { makeFakeTracker } from './fixtures/fake-tracker.mjs'

const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-agent.mjs')
const agent = (outcome, tag = '') => ({ command: [process.execPath, FAKE, outcome, tag] })

function config(steps, { agents = {}, start, seats, commands } = {}) {
  const raw = {
    tracker: { repo: 'o/r', owner: 'me', pick: 'label:approved' },
    seats, commands, start,
    agents: { designer: agent('designed'), coder: agent('done'), reviewer: agent('ready'), ...agents },
    prompts: { bootstrap: 'Use the factory-step skill.', p: 'Work on #{{issue.number}}.' },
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

async function setup(cfg, issues, { runCommand = shell(), seed } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-engine-'))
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
  self_qa: { run: 'npm test', next: { pass: 'review', fail: 'code' } },
  review: { agent: 'reviewer', prompt: 'p', outcomes: ['ready', 'changes'], next: { ready: 'merge', changes: 'code' } },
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
