// Task 1: factory.yml loading and validation.
// Run: node --test factory/test/config.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parse } from '../bin/vendor/yaml.mjs'
import { validateConfig, stepGraph } from '../bin/config.mjs'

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
    steps: { a: { agent: 'c', prompt: 'p', next: 'b' }, b: { run: 'true', next: { pass: 'done', fail: 'a' } } } }
  const { config, errors } = validateConfig(raw, dir)
  assert.deepEqual(errors, [])
  assert.equal(stepGraph(config), 'a -> done: b\nb -> pass: done, fail: a')
})
