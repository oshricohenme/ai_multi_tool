// Task 3: routing decisions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { matches, resolveStep, nextStep, enter } from '../bin/route.mjs'

const facts = o => ({ labels: [], title: '', body: '', files: [], outcome: null, visit: 1, output: '', ...o })
const no = async () => false
const yes = async () => true

test('labels any / labels_all', async () => {
  assert.equal(await matches({ labels: ['image', 'video'] }, facts({ labels: ['video'] }), no), true)
  assert.equal(await matches({ labels_all: ['image', 'video'] }, facts({ labels: ['video'] }), no), false)
})
test('files glob', async () => {
  assert.equal(await matches({ files: ['**/*.tsx'] }, facts({ files: ['web/a/b.tsx'] }), no), true)
  assert.equal(await matches({ files: ['**/*.tsx'] }, facts({ files: ['b.ts'] }), no), false)
  assert.equal(await matches({ files: ['**/*.tsx'] }, facts({ files: ['top.tsx'] }), no), true)
})
test('visit compare', async () => {
  assert.equal(await matches({ visit: '>=2' }, facts({ visit: 2 }), no), true)
  assert.equal(await matches({ visit: '>=2' }, facts({ visit: 1 }), no), false)
  assert.equal(await matches({ visit: '2' }, facts({ visit: 2 }), no), true)
})
test('regex on title, body, output', async () => {
  assert.equal(await matches({ title: 'video' }, facts({ title: 'Add VIDEO export' }), no), true)
  assert.equal(await matches({ output: 'FAIL' }, facts({ output: 'all good' }), no), false)
})
test('cmd uses the runner', async () => {
  assert.equal(await matches({ cmd: 'test -f x' }, facts(), yes), true)
  assert.equal(await matches({ cmd: 'test -f x' }, facts(), no), false)
})
test('all keys must match', async () => {
  assert.equal(await matches({ labels: ['x'], outcome: 'ready' }, facts({ labels: ['x'], outcome: 'changes' }), no), false)
})

const agents = { media: { cli: 'claude', model: 'opus', effort: 'high' }, coder: { cli: 'claude', model: 'sonnet' } }
const code = { choose: [{ when: { labels: ['image', 'video'] }, agent: 'media', prompt: 'code_media' }, { else: { agent: 'coder', prompt: 'code' } }], next: 'open_pr' }
test('choose picks the first match', async () => {
  const r = await resolveStep(code, facts({ labels: ['image'] }), no, agents)
  assert.equal(r.prompt, 'code_media')
  assert.equal(r.agent.name, 'media')
  assert.equal(r.agent.model, 'opus')
  assert.equal(r.agent.effort, 'high')
  assert.equal(r.choose, undefined)
  assert.equal(r.next, 'open_pr')
  const e = await resolveStep(code, facts(), no, agents)
  assert.equal(e.prompt, 'code')
  assert.equal(e.agent.model, 'sonnet')
})
test('step-level model and effort override the profile', async () => {
  const r = await resolveStep({ agent: 'coder', effort: 'max', prompt: 'code', next: 'done' }, facts(), no, agents)
  assert.equal(r.agent.effort, 'max')
  assert.equal(r.agent.model, 'sonnet')
})

test('next forms', async () => {
  assert.equal(await nextStep({ next: 'b' }, 'done', facts(), no), 'b')
  assert.equal(await nextStep({ next: 'b' }, 'failed', facts(), no), null)
  assert.equal(await nextStep({ next: 'b' }, 'conflict', facts(), no), null)
  assert.equal(await nextStep({ next: 'b' }, 'exhausted', facts(), no), null)
  assert.equal(await nextStep({ next: { ready: 'merge' } }, 'ready', facts(), no), 'merge')
  assert.equal(await nextStep({ next: { ready: 'merge' } }, 'failed', facts(), no), null)
  const list = { next: [{ when: { outcome: 'ready', labels: ['risky'] }, go: 'owner_review' }, { when: { outcome: 'ready' }, go: 'merge' }, { else: 'fix' }] }
  assert.equal(await nextStep(list, 'ready', facts({ labels: ['risky'] }), no), 'owner_review')
  assert.equal(await nextStep(list, 'ready', facts(), no), 'merge')
  assert.equal(await nextStep(list, 'changes', facts(), no), 'fix')
})

test('max_visits', () => {
  assert.equal(enter({ fix: 3 }, 'fix', { max_visits: 3 }).exhausted, true)
  const r = enter({ fix: 2 }, 'fix', { max_visits: 3 })
  assert.equal(r.exhausted, false)
  assert.equal(r.visits.fix, 3)
  assert.equal(enter({}, 'code', {}).visits.code, 1)
})
