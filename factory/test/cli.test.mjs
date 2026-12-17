// Task 10: the CLI. Spawns bin/factory.mjs with a stub gh first on PATH and a temp FACTORY_HOME.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'

const CLI = path.join(import.meta.dirname, '..', 'bin', 'factory.mjs')

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-'))
  const bin = path.join(dir, 'bin'), home = path.join(dir, 'home'), work = path.join(dir, 'work')
  for (const d of [bin, home, work]) fs.mkdirSync(d)
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'case "$*" in',
    '  "repo view"*) echo o/r ;;',
    '  "api user"*) [ -n "$GH_FAIL_USER" ] && exit 1; echo me ;;',
    '  "issue list"*) echo "[]" ;;',
    '  *) echo "" ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 })
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, FACTORY_HOME: home }
  delete env.FACTORY_MCP_URL; delete env.FACTORY_RUN_TOKEN
  const run = (...args) => new Promise(resolve => execFile(process.execPath, [CLI, ...args], { cwd: work, env: { ...env, ...(run.env || {}) } },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr })))
  return { dir, home, work, run, engineJson: path.join(home, 'o__r', 'engine.json') }
}

test('init writes the starter workflow with repo and owner filled in, and refuses to overwrite', async () => {
  const s = sandbox()
  const a = await s.run('init')
  assert.equal(a.code, 0, a.out)
  const yml = fs.readFileSync(path.join(s.work, 'factory.yml'), 'utf8')
  assert.match(yml, /repo: o\/r/)
  assert.match(yml, /owner: me /)
  const b = await s.run('init')
  assert.equal(b.code, 1)
  assert.match(b.out, /factory\.yml exists/)
  assert.equal((await s.run('init', '--force')).code, 0)
})

test('validate prints the step graph', async () => {
  const s = sandbox()
  await s.run('init')
  const r = await s.run('validate')
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /^design -> designed: code/m)
})

test('validate reports errors and exits 1', async () => {
  const s = sandbox()
  fs.writeFileSync(path.join(s.work, 'broken.yml'), 'tracker: { repo: o/r, owner: me }\nsteps:\n  a: { run: "true", next: { pass: done } }\n')
  const r = await s.run('validate', 'broken.yml')
  assert.equal(r.code, 1)
  assert.match(r.out, /steps\.a: outcome 'fail' has no next/)
})

test('a missing factory.yml says how to make one', async () => {
  const s = sandbox()
  const r = await s.run('validate')
  assert.equal(r.code, 1)
  assert.match(r.out, /factory init/)
})

test('start refuses while the engine is alive', async () => {
  const s = sandbox()
  await s.run('init')
  fs.mkdirSync(path.dirname(s.engineJson), { recursive: true })
  fs.writeFileSync(s.engineJson, JSON.stringify({ pid: process.pid }))
  const r = await s.run('start')
  assert.equal(r.code, 1)
  assert.match(r.out, new RegExp(`factory is already running \\(pid ${process.pid}\\)`))
})

test('start replaces a stale engine.json, and stop ends it', async () => {
  const s = sandbox()
  await s.run('init')
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  fs.mkdirSync(path.dirname(s.engineJson), { recursive: true })
  fs.writeFileSync(s.engineJson, JSON.stringify({ pid: dead }))
  const r = await s.run('start')
  assert.equal(r.code, 0, r.out)
  const { pid } = JSON.parse(fs.readFileSync(s.engineJson, 'utf8'))
  assert.notEqual(pid, dead)
  assert.doesNotThrow(() => process.kill(pid, 0))
  assert.equal(fs.statSync(s.engineJson).mode & 0o777, 0o600)
  const st = await s.run('stop')
  assert.equal(st.code, 0, st.out)
  assert.match(st.out, /stopped/)
  assert.equal(fs.existsSync(s.engineJson), false)
})

test('status with nothing running', async () => {
  const s = sandbox()
  await s.run('init')
  const r = await s.run('status')
  assert.equal(r.code, 1)
  assert.match(r.out, /not running/)
})

test('report needs a run token', async () => {
  const s = sandbox()
  const r = await s.run('report', 'done')
  assert.equal(r.code, 1)
  assert.match(r.out, /FACTORY_RUN_TOKEN/)
})

test('run refuses to start when the bot login is unknown', async () => {
  const s = sandbox()
  await s.run('init')
  s.run.env = { GH_FAIL_USER: '1' }
  const r = await s.run('run')
  assert.equal(r.code, 1)
  assert.match(r.out, /bot login/)
})

test('stop and status work while factory.yml has a validation error', async () => {
  const s = sandbox()
  fs.writeFileSync(path.join(s.work, 'factory.yml'), 'tracker: { repo: o/r, owner: me }\nsteps:\n  a: { run: "true", next: nowhere }\n')
  const st = await s.run('status')
  assert.equal(st.code, 1)
  assert.match(st.out, /not running/)
  assert.equal((await s.run('stop')).code, 0)
})

test('a live pid that is not our engine is treated as stale, and never signalled', async () => {
  const s = sandbox()
  await s.run('init')
  fs.mkdirSync(path.dirname(s.engineJson), { recursive: true })
  // our own pid, with a port nothing listens on: a reused pid, not an engine
  fs.writeFileSync(s.engineJson, JSON.stringify({ pid: process.pid, port: 9, statusToken: 'x' }))
  const st = await s.run('stop')
  assert.equal(st.code, 0)
  assert.match(st.out, /not running/)
  assert.equal(fs.existsSync(s.engineJson), false)
  const status = await s.run('status')
  assert.match(status.out, /not running/)
})
