// Task 6: shell runs with logs and timeout. No real waiting: the timeout test uses a stub child and a fake timer.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { runCommand, runDir } from '../bin/runs.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'factory-runs-'))

test('echo hi', async () => {
  const d = tmp(), logFile = path.join(d, 'log')
  const r = await runCommand({ cmd: 'echo hi', cwd: d, timeoutMs: 60000, logFile })
  assert.equal(r.code, 0)
  assert.equal(r.output, 'hi\n')
  assert.equal(r.timedOut, false)
  assert.match(fs.readFileSync(logFile, 'utf8'), /hi/)
  assert.equal(fs.statSync(logFile).mode & 0o777, 0o600)
})

test('exit code is kept and stderr is captured', async () => {
  const d = tmp()
  const r = await runCommand({ cmd: 'echo oops >&2; exit 3', cwd: d, timeoutMs: 60000, logFile: path.join(d, 'log') })
  assert.equal(r.code, 3)
  assert.match(r.output, /oops/)
})

test('env is passed through', async () => {
  const d = tmp()
  const r = await runCommand({ cmd: 'printf %s "$FOO"', cwd: d, env: { FOO: 'bar' }, timeoutMs: 60000, logFile: path.join(d, 'log') })
  assert.equal(r.output, 'bar')
})

test('an undefined env value removes the variable', async () => {
  const d = tmp()
  process.env.FACTORY_TEST_SECRET = 'x'
  const r = await runCommand({ cmd: 'printf %s "${FACTORY_TEST_SECRET:-unset}"', cwd: d, env: { FACTORY_TEST_SECRET: undefined }, timeoutMs: 60000, logFile: path.join(d, 'log') })
  delete process.env.FACTORY_TEST_SECRET
  assert.equal(r.output, 'unset')
})

test('timeout kills the run', async () => {
  const d = tmp()
  let killed = false, fire
  const spawn = () => {
    const c = new EventEmitter()
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter()
    c.kill = () => { killed = true; queueMicrotask(() => c.emit('close', null)) }
    queueMicrotask(() => { c.stdout.emit('data', Buffer.from('working\n')); fire() })
    return c
  }
  const setTimer = (fn) => { fire = fn; return 1 }
  const r = await runCommand({ cmd: 'sleep 999', cwd: d, timeoutMs: 5, logFile: path.join(d, 'log'), spawn, setTimer, clearTimer: () => {} })
  assert.equal(r.timedOut, true)
  assert.equal(r.code, null)
  assert.equal(killed, true)
  assert.match(r.output, /working/)
})

test('a background child holding stdout does not hold the run', async () => {
  const d = tmp()
  const r = await runCommand({ cmd: 'sleep 30 & echo hi', cwd: d, timeoutMs: 60000, logFile: path.join(d, 'log'), exitGraceMs: 50 })
  assert.equal(r.code, 0)
  assert.equal(r.output, 'hi\n')
})

test('an abort signal kills the run', async () => {
  const d = tmp()
  const ac = new AbortController()
  const p = runCommand({ cmd: 'sleep 30', cwd: d, timeoutMs: 60000, logFile: path.join(d, 'log'), signal: ac.signal, exitGraceMs: 50 })
  ac.abort()
  const r = await p
  assert.equal(r.code, null)
})

test('runDir is per repo, issue and step visit', () => {
  const home = tmp()
  const d = runDir(home, 'o/r', 5, 'code', 2)
  assert.equal(d, path.join(home, 'o__r', 'runs', '5', 'code-2'))
  assert.ok(fs.statSync(d).isDirectory())
  assert.equal(fs.statSync(d).mode & 0o777, 0o700)
})
