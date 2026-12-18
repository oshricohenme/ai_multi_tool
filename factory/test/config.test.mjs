import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
// Task 1: factory.yml loading and validation.
// Run: node --test factory/test/config.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parse } from '../bin/vendor/yaml.mjs'
import { loadConfig, validateConfig, stepGraph } from '../bin/config.mjs'

const dir = path.join(import.meta.dirname, 'fixtures')
const starter = () => parse(fs.readFileSync(path.join(dir, 'starter.yml'), 'utf8'))
const errorsOf = mutate => { const raw = starter(); mutate(raw); return validateConfig(raw, dir).errors }

test('validates the starter workflow', () => {
  assert.deepEqual(validateConfig(starter(), dir).errors, [])
})

test('unmapped outcome', () => {
  assert.ok(errorsOf(r => { r.steps.review.next = { ready: 'merge' } }).includes("steps.review: outcome 'changes' has no next"))
})

test('unknown target', () => {
  assert.ok(errorsOf(r => { r.steps.fix.next = 'nowhere' }).includes("steps.fix: next 'nowhere' is not a step"))
})

test('undeclared prompt', () => {
  assert.ok(errorsOf(r => { r.steps.design.prompt = 'missing_one' }).includes("steps.design: prompt 'missing_one' is not declared under prompts"))
})

test('inline prompt text needs no declaration', () => {
  assert.deepEqual(errorsOf(r => { r.steps.design.prompt = 'Design issue {{issue.number}} now.' }), [])
})

test('choose needs else', () => {
  assert.ok(errorsOf(r => { r.steps.code.choose.pop() }).includes('steps.code: choose has no else'))
})

test('next list needs else', () => {
  assert.ok(errorsOf(r => { r.steps.review.next = [{ when: { outcome: 'ready' }, go: 'merge' }] }).includes('steps.review: next list has no else'))
})

test('until needs max', () => {
  assert.ok(errorsOf(r => { r.steps.fix.until = { check: 'npm test' } }).includes('steps.fix: until has no max'))
})

test('unknown condition key', () => {
  assert.ok(errorsOf(r => { r.steps.code.choose[0].when = { colour: 'red' } }).includes("steps.code: unknown condition 'colour'"))
})

test('agent must be declared', () => {
  assert.ok(errorsOf(r => { r.steps.fix.agent = 'ghost' }).includes("steps.fix: agent 'ghost' is not declared"))
  assert.deepEqual(errorsOf(r => { r.steps.fix.agent = { cli: 'claude', model: 'opus' } }), [])
})

test('bootstrap prompt is required when there are agent steps', () => {
  assert.ok(errorsOf(r => { delete r.prompts.bootstrap }).includes('prompts: bootstrap is not declared'))
})

test('prompt files are read relative to the YAML', () => {
  const raw = starter()
  raw.prompts.review = { file: 'review-prompt.md' }
  fs.writeFileSync(path.join(dir, 'review-prompt.md'), 'Review from a file.')
  try {
    const { config, errors } = validateConfig(raw, dir)
    assert.deepEqual(errors, [])
    assert.equal(config.prompts.review, 'Review from a file.')
  } finally { fs.rmSync(path.join(dir, 'review-prompt.md')) }
  assert.ok(errorsOf(r => { r.prompts.review = { file: 'nope.md' } }).includes("prompts.review: file 'nope.md' not found"))
})

test('unknown step keys are rejected', () => {
  assert.ok(errorsOf(r => { r.steps.fix.colour = 'red' }).includes("steps.fix: unknown key 'colour'"))
  assert.ok(errorsOf(r => { r.steps.code.choose[0].colour = 'red' }).includes("steps.code: unknown key 'colour' in choose"))
})

test('pr_merge settings are checked, and approve defaults to human', () => {
  assert.ok(errorsOf(r => { r.steps.merge.pr_merge.approve = 'humans' }).includes("steps.merge: approve must be human, auto or agent"))
  assert.ok(errorsOf(r => { r.steps.merge.pr_merge.require = ['checks_green', 'vibes'] }).includes("steps.merge: unknown require 'vibes'"))
  assert.ok(errorsOf(r => { r.steps.merge.pr_merge.method = 'yolo' }).includes("steps.merge: method must be squash, merge or rebase"))
  const raw = starter(); delete raw.steps.merge.pr_merge.approve
  assert.equal(validateConfig(raw, dir).config.steps.merge.pr_merge.approve, 'human')
})

test('approve: agent needs a reviewer and its prompt', () => {
  const errs = errorsOf(r => { r.steps.merge.pr_merge.approve = 'agent'; r.steps.merge.next.changes = 'fix'; delete r.agents.reviewer })
  assert.ok(errs.includes("steps.merge: reviewer 'reviewer' is not declared"))
  assert.ok(errs.includes("steps.merge: prompt 'merge_review' is not declared under prompts"))
})

test('gate must be owner', () => {
  assert.deepEqual(errorsOf(r => { r.steps.self_qa.gate = 'owner' }), [])
  assert.ok(errorsOf(r => { r.steps.self_qa.gate = 'anyone' }).includes("steps.self_qa: gate must be owner"))
})

test('max_visits needs a next map that routes exhausted', () => {
  assert.ok(errorsOf(r => { r.steps.code.max_visits = 2 }).includes("steps.code: max_visits needs a next map with exhausted"))
  assert.ok(errorsOf(r => { r.steps.review.max_visits = 0 }).includes('steps.review: max_visits must be a whole number above 0'))
})

test('a loop with no max_visits, wait or gate is rejected', () => {
  const raw = { tracker: { repo: 'o/r', owner: 'me' }, agents: { c: { cli: 'claude' } }, prompts: { bootstrap: 'x y', p: 'do it' },
    steps: { a: { agent: 'c', prompt: 'p', next: 'b' }, b: { run: 'true', next: { pass: 'done', fail: 'a' } } } }
  assert.ok(validateConfig(raw, dir).errors.includes('steps: a -> b loops with no max_visits, wait or gate'))
  raw.steps.b.max_visits = 3; raw.steps.b.next.exhausted = 'done'
  assert.deepEqual(validateConfig(raw, dir).errors, [])
})

test('a loop that skips the bounded step is still rejected', () => {
  const errs = errorsOf(r => { delete r.steps.fix.max_visits; r.steps.fix.next = 'commit'; r.steps.commit = { run: 'git commit', next: { pass: 'self_qa', fail: 'fix' } }; r.steps.code.next = 'commit' })
  assert.ok(errs.includes('steps: fix -> commit loops with no max_visits, wait or gate'), errs.join('; '))
})

test('issue text may not reach the shell', () => {
  assert.ok(errorsOf(r => { r.steps.self_qa.run = 'git commit -m "{{issue.title}}"' }).includes('steps.self_qa: run uses {{issue.title}}; use $FACTORY_TITLE or leave issue text out of shell commands'))
  assert.ok(errorsOf(r => { r.steps.fix.until = { check: 'grep {{command.text}} x', max: 2 }; r.steps.fix.next = { met: 'self_qa', exhausted: 'finisher' } }).some(e => /until.check uses \{\{command.text\}\}/.test(e)))
  assert.deepEqual(errorsOf(r => { r.steps.self_qa.run = 'npm test -- {{issue.number}}' }), [])
})

test('defaults', () => {
  const { config } = validateConfig(starter(), dir)
  assert.equal(config.poll, 60000)
  assert.equal(config.seats.agents, 9)
  assert.equal(config.seats.issues, 18)
  assert.equal(config.tracker.token_env, 'FACTORY_GH_TOKEN')
  assert.equal(config.steps.review.timeoutMs, 60 * 60000)
  assert.equal(config.steps.self_qa.timeoutMs, 20 * 60000)
})

test('durations', () => {
  const raw = starter(); raw.poll = '30s'; raw.steps.self_qa.timeout = '2m'
  const { config } = validateConfig(raw, dir)
  assert.equal(config.poll, 30000)
  assert.equal(config.steps.self_qa.timeoutMs, 120000)
})

test('stepGraph', () => {
  const raw = { tracker: { repo: 'o/r', owner: 'me' }, agents: { c: { cli: 'claude' } }, prompts: { bootstrap: 'x y', p: 'do it' },
    steps: { a: { agent: 'c', prompt: 'p', next: 'b' }, b: { run: 'true', next: { pass: 'done', fail: 'a' }, gate: 'owner' } } }
  const { config, errors } = validateConfig(raw, dir)
  assert.deepEqual(errors, [])
  assert.equal(stepGraph(config), 'a -> done: b\nb -> pass: done, fail: a')
})

test('the starter commit step fails when the agent left nothing to commit', () => {
  const { run } = loadConfig(fileURLToPath(new URL('../templates/factory.yml', import.meta.url))).steps.commit
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-commit-'))
  const env = { ...process.env, FACTORY_BASE: 'main', FACTORY_ISSUE: '7', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const sh = cmd => spawnSync('sh', ['-c', cmd], { cwd: dir, env, encoding: 'utf8' })
  sh('git init -q -b main && echo a > a && git add a && git commit -q -m init && git update-ref refs/remotes/origin/main HEAD && git checkout -q -b issue-7 && echo b > a')
  const r = sh(run)
  assert.notEqual(r.status, 0)
  assert.match(r.stdout, /nothing was committed/)
  sh('git add a')
  assert.equal(sh(run).status, 0)
  assert.equal(sh('git log -1 --format=%s').stdout.trim(), 'factory: issue #7')
  assert.equal(sh(run).status, 0)   // a later round with no new change still passes
})
