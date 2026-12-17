// Task 4: issue state and the state comment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { newState, encodeState, decodeState } from '../bin/state.mjs'

test('new state starts at the start step', () => {
  const s = newState(12, 'setup', 'issue-12')
  assert.equal(s.v, 1)
  assert.equal(s.issue, 12)
  assert.equal(s.step, 'setup')
  assert.deepEqual(s.visits, {})
  assert.deepEqual(s.path, [])
  assert.equal(s.running, null)
  assert.equal(s.blocked, null)
})

test('round trip', () => {
  const s = { ...newState(7, 'code', 'issue-7'), visits: { code: 2 }, path: ['design:designed'], sessions: { coder: 'abc' }, notes: 'has --> inside' }
  assert.deepEqual(decodeState(encodeState(s)).state, s)
})

test('no marker', () => assert.deepEqual(decodeState('just a comment'), { state: null, error: null }))

test('broken marker is unreadable', () => {
  assert.equal(decodeState('<!-- factory-state {not json -->').error, 'unreadable')
  assert.equal(decodeState('<!-- factory-state {"v":2} -->').error, 'unreadable')
})

test('a state missing fields or with an unsafe branch is unreadable', () => {
  assert.equal(decodeState('<!-- factory-state {"v":1,"issue":1,"step":"code"} -->').error, 'unreadable')
  const bad = { ...newState(1, 'code', '../../etc') }
  assert.equal(decodeState(encodeState(bad)).error, 'unreadable')
  assert.equal(decodeState(encodeState({ ...newState(1, 'code', '-x') })).error, 'unreadable')
  assert.equal(decodeState(encodeState(newState(1, 'code', 'feature/issue-1'))).error, null)
})

test('human summary line', () => {
  const s = { ...newState(7, 'code', 'issue-7'), visits: { code: 2 } }
  assert.match(encodeState(s), /step `code` · visit 2/)
  assert.match(encodeState({ ...s, blocked: 'failed at code' }), /· blocked: failed at code/)
  assert.ok(encodeState(s).startsWith('<!-- bot -->\n'))
})
