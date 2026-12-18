import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// Task 5: GitHub tracker over gh. exec is a recorder; nothing reaches GitHub.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeGithub, ownerCommands, ghExec } from '../bin/github.mjs'
import { newState, encodeState } from '../bin/state.mjs'

function recorder(replies = []) {
  const calls = []
  const exec = async (args, opts) => {
    calls.push(args)
    const r = replies.find(([match]) => args.join(' ').includes(match))
    return r ? { code: 0, stderr: '', ...r[1] } : { code: 0, stdout: '', stderr: '' }
  }
  return { calls, exec }
}
const gh = (rec, extra = {}) => makeGithub({ repo: 'o/r', owner: 'me', bot: 'factory-bot', exec: rec.exec, ...extra })

test('ownerCommands ignores others and processed', () => {
  const cmds = ownerCommands({ comments: [
    { id: 1, author: 'bot', body: '/pass', rocket: false },
    { id: 2, author: 'me', body: '/fix the label', rocket: false },
    { id: 3, author: 'me', body: '/pass', rocket: true },
    { id: 4, author: 'me', body: 'thanks!', rocket: false },
  ] }, 'me')
  assert.deepEqual(cmds, [{ commentId: 2, name: '/fix', text: 'the label' }])
})

test('findIssues flattens labels', async () => {
  const rec = recorder([['issue list', { stdout: JSON.stringify([{ number: 4, title: 't', body: 'b', labels: [{ name: 'approved' }], createdAt: 'x' }]) }]])
  const issues = await gh(rec).findIssues('label:approved')
  assert.deepEqual(issues, [{ number: 4, title: 't', body: 'b', labels: ['approved'], createdAt: 'x' }])
  assert.deepEqual(rec.calls[0].slice(0, 4), ['issue', 'list', '-R', 'o/r'])
})

test('writeState patches existing', async () => {
  const rec = recorder()
  const id = await gh(rec).writeState(5, newState(5, 'code', 'issue-5'), 99)
  assert.equal(id, 99)
  assert.deepEqual(rec.calls[0].slice(0, 4), ['api', '-X', 'PATCH', 'repos/o/r/issues/comments/99'])
})

test('writeState posts a new comment and returns its id', async () => {
  const rec = recorder([['issues/5/comments', { stdout: '123\n' }]])
  assert.equal(await gh(rec).writeState(5, newState(5, 'code', 'issue-5'), null), 123)
  assert.deepEqual(rec.calls[0].slice(0, 4), ['api', '-X', 'POST', 'repos/o/r/issues/5/comments'])
})

const commentsReply = list => ['issues/5/comments', { stdout: JSON.stringify(list) }]
const issueReply = ['issue view', { stdout: JSON.stringify({ number: 5, title: 't', body: '', labels: [], createdAt: 'x' }) }]

test('readState finds the bot state comment', async () => {
  const s = newState(5, 'code', 'issue-5')
  const rec = recorder([issueReply, commentsReply([[{ id: 7, user: { login: 'factory-bot' }, body: encodeState(s), reactions: { rocket: 0 } }]])])
  const r = await gh(rec).readState(5)
  assert.deepEqual(r.state, s)
  assert.equal(r.commentId, 7)
  assert.equal(r.issue.comments.length, 1)
})

test('readState ignores a state comment someone else wrote', async () => {
  const s = newState(5, 'done', 'issue-5')
  const rec = recorder([issueReply, commentsReply([[{ id: 7, user: { login: 'mallory' }, body: encodeState(s), reactions: { rocket: 0 } }]])])
  const r = await gh(rec).readState(5)
  assert.equal(r.state, null)
  assert.equal(r.commentId, null)
})

test('readState reports unreadable', async () => {
  const rec = recorder([issueReply, commentsReply([[{ id: 8, user: { login: 'factory-bot' }, body: '<!-- factory-state {oops -->', reactions: { rocket: 0 } }]])])
  const r = await gh(rec).readState(5)
  assert.equal(r.error, 'unreadable')
  assert.equal(r.commentId, 8)
})

test('gh failure throws TrackerError', async () => {
  const exec = async () => ({ code: 1, stdout: '', stderr: 'API rate limit exceeded' })
  await assert.rejects(makeGithub({ repo: 'o/r', owner: 'me', bot: 'b', exec }).findIssues('x'), err => err.name === 'TrackerError' && /rate limit/.test(err.message))
})

test('the tracker needs the bot login', () => {
  assert.throws(() => makeGithub({ repo: 'o/r', owner: 'me', exec: async () => ({ code: 0, stdout: '' }) }), /bot/)
})

test('prForBranch ignores pull requests from forks', async () => {
  const rec = recorder([['pr list', { stdout: JSON.stringify([{ number: 9, isCrossRepository: true }, { number: 10, isCrossRepository: false }]) }]])
  assert.equal(await gh(rec).prForBranch('issue-5'), 10)
  const rec2 = recorder([['pr list', { stdout: JSON.stringify([{ number: 9, isCrossRepository: true }]) }]])
  assert.equal(await gh(rec2).prForBranch('issue-5'), null)
})

test('no project, setLane is a no-op', async () => {
  const rec = recorder()
  await gh(rec).setLane(5, 'Building')
  assert.equal(rec.calls.length, 0)
})

test('setLane looks up ids once and edits the Status field', async () => {
  const rec = recorder([
    ['project view', { stdout: 'PID\n' }],
    ['field-list', { stdout: JSON.stringify({ fields: [{ id: 'F1', name: 'Status', options: [{ id: 'O1', name: 'Building' }, { id: 'O2', name: 'Done' }] }] }) }],
    ['item-add', { stdout: JSON.stringify({ id: 'ITEM5' }) }],
  ])
  const t = gh(rec, { project: 3 })
  await t.setLane(5, 'Building')
  await t.setLane(5, 'Done')
  const edits = rec.calls.filter(a => a.includes('item-edit'))
  assert.equal(edits.length, 2)
  assert.ok(edits[1].includes('O2') && edits[1].includes('ITEM5') && edits[1].includes('PID') && edits[1].includes('F1'))
  assert.equal(rec.calls.filter(a => a.includes('field-list')).length, 1)
})

test('openPr returns the number from the URL', async () => {
  const rec = recorder([['pr create', { stdout: 'https://github.com/o/r/pull/42\n' }]])
  assert.equal(await gh(rec).openPr({ branch: 'issue-5', base: 'main', title: 't', body: 'b' }), 42)
})

test('prStatus reads mergeable and checks', async () => {
  const rec = recorder([['pr view', { stdout: JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }, { conclusion: 'SKIPPED' }] }) }]])
  assert.deepEqual(await gh(rec).prStatus(42), { state: 'OPEN', mergeable: true, checksGreen: true })
  const rec2 = recorder([['pr view', { stdout: JSON.stringify({ state: 'OPEN', mergeable: 'CONFLICTING', statusCheckRollup: [{ conclusion: 'FAILURE' }] }) }]])
  assert.deepEqual(await gh(rec2).prStatus(42), { state: 'OPEN', mergeable: false, checksGreen: false })
  const rec3 = recorder([['pr view', { stdout: JSON.stringify({ state: 'OPEN', mergeable: 'UNKNOWN', statusCheckRollup: [] }) }]])
  assert.equal((await gh(rec3).prStatus(42)).mergeable, null)
})

test('gh exiting before it reads its input is a failed call, not a crash', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-gh-')), PATH = process.env.PATH
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  process.env.PATH = dir + path.delimiter + PATH
  t.after(() => { process.env.PATH = PATH })
  const r = await ghExec(null)(['api', 'user'], { input: 'x'.repeat(5_000_000) })
  assert.equal(r.code, 1)
})
