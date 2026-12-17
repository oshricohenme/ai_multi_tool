#!/usr/bin/env node
// factory: run your factory.yml over GitHub issues. Commands: init, validate, run, start (default), stop, status, report.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { loadConfig, stepGraph } from './config.mjs'
import { parse } from './vendor/yaml.mjs'
import { makeGithub, ghExec } from './github.mjs'
import { createEngine } from './engine.mjs'
import { startMcp } from './mcp.mjs'
import { runCommand } from './runs.mjs'

const SELF = import.meta.filename
const ROOT = path.resolve(import.meta.dirname, '..')
const HOME = process.env.FACTORY_HOME || path.join(os.homedir(), '.factory')

const USAGE = `factory [command] [factory.yml]

  start     start the engine in the background (the default)
  run       run the engine in this terminal
  stop      stop the engine
  status    what the engine is doing (--json for the raw snapshot)
  validate  check factory.yml and print its step graph
  init      write a starter factory.yml here (--force to overwrite)
  report    for agents: report <outcome> [--notes text]`

class Exit extends Error { constructor(code, msg) { super(msg); this.code = code } }
const die = msg => { throw new Exit(1, msg) }

function load(file = 'factory.yml') {
  if (!fs.existsSync(file)) die(`no ${file} here; run factory init to write a starter one`)
  try { return { config: loadConfig(file), file: path.resolve(file) } }
  catch (e) { die(e.errors ? e.errors.join('\n') : e.message) }
}
// stop and status need only the repo, so a factory.yml mid-edit can't keep you from stopping the engine.
function loadRepo(file = 'factory.yml') {
  if (!fs.existsSync(file)) die(`no ${file} here; run factory init to write a starter one`)
  let repo
  try { repo = parse(fs.readFileSync(file, 'utf8'))?.tracker?.repo } catch {}
  if (typeof repo !== 'string' || !repo.includes('/')) die(`${file}: tracker.repo is missing`)
  return { tracker: { repo } }
}
const repoHome = config => path.join(HOME, config.tracker.repo.replace('/', '__'))
const enginePath = config => path.join(repoHome(config), 'engine.json')
const readEngine = config => { try { return JSON.parse(fs.readFileSync(enginePath(config), 'utf8')) } catch { return null } }
function writeEngine(config, info) {
  fs.mkdirSync(repoHome(config), { recursive: true, mode: 0o700 })
  fs.writeFileSync(enginePath(config), JSON.stringify(info, null, 2), { mode: 0o600 })
  fs.chmodSync(enginePath(config), 0o600)
}
const isAlive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// A live pid is not proof: after a reboot it can belong to anything. The engine is ours only if it answers /status
// with our token (or has just started and not yet written its port).
async function engineAlive(j) {
  if (!j || !isAlive(j.pid)) return false
  if (!j.port) return true
  try {
    const r = await fetch(`http://127.0.0.1:${j.port}/status`, { headers: { authorization: 'Bearer ' + j.statusToken }, signal: AbortSignal.timeout(3000) })
    return r.ok
  } catch { return false }
}
const gh = args => { try { return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' } }

function init(args) {
  if (fs.existsSync('factory.yml') && !args.includes('--force')) die('factory.yml exists; use --force to overwrite it')
  let text = fs.readFileSync(path.join(ROOT, 'templates', 'factory.yml'), 'utf8')
  const repo = gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])
  const owner = gh(['api', 'user', '--jq', '.login'])
  if (repo) text = text.replace('repo: OWNER/REPO', `repo: ${repo}`)
  if (owner) text = text.replace('owner: OWNER_LOGIN ', `owner: ${owner} `)
  fs.writeFileSync('factory.yml', text)
  console.log('wrote factory.yml' + (repo && owner ? '' : ' (fill in tracker.repo and tracker.owner)'))
  console.log('next: set FACTORY_GH_TOKEN to the bot account token, edit self_qa, then run factory validate and factory start')
}

function validate(args) {
  const { config } = load(args[0])
  console.log(stepGraph(config))
}

function gitTop(dir) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return dir }
}

async function run(args) {
  const { config, file } = load(args[0])
  const existing = readEngine(config)
  if (!process.env.FACTORY_LAUNCHED && existing && existing.pid !== process.pid && await engineAlive(existing)) die(`factory is already running (pid ${existing.pid})`)
  const say = line => console.log(`${new Date().toISOString()} ${line}`)
  const tokenEnv = config.tracker.token_env
  if (!process.env[tokenEnv]) say(`warning: ${tokenEnv} is not set, so the engine acts as your own gh login, not a bot account`)
  const exec = ghExec(tokenEnv)
  const who = config.tracker.bot ? null : await exec(['api', 'user', '--jq', '.login'])
  const bot = config.tracker.bot || (who.code === 0 ? who.stdout.trim() : '')
  if (!bot) die('could not find the bot login (gh api user failed); set tracker.bot in factory.yml or check FACTORY_GH_TOKEN')
  process.on('unhandledRejection', err => say(`unexpected error, carrying on: ${err?.stack || err}`))
  const tracker = makeGithub({ repo: config.tracker.repo, project: config.tracker.project, owner: config.tracker.owner, bot, tokenEnv, exec })
  const engine = createEngine({ config, tracker, home: HOME, repoDir: gitTop(path.dirname(file)), startMcp, runCommand, pluginDir: ROOT, log: say })
  let stopping = false, timer = null
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    clearTimeout(timer)
    say('stopping')
    await engine.stop()
    if (readEngine(config)?.pid === process.pid) fs.rmSync(enginePath(config), { force: true })
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  const info = await engine.start()
  if (stopping) return
  writeEngine(config, { pid: process.pid, mcpUrl: info.mcpUrl, port: info.port, statusToken: info.statusToken, startedAt: new Date().toISOString(), config: file })
  say(`engine running for ${config.tracker.repo} as ${bot || 'unknown'}; polling every ${config.poll / 1000}s`)
  const loop = async () => { await engine.tick(); if (!stopping) timer = setTimeout(loop, config.poll) }
  await loop()
  await new Promise(() => {})
}

async function start(args) {
  const { config, file } = load(args[0])
  const j = readEngine(config)
  if (await engineAlive(j)) die(`factory is already running (pid ${j.pid})`)
  fs.mkdirSync(repoHome(config), { recursive: true, mode: 0o700 })
  fs.rmSync(enginePath(config), { force: true })
  // Create engine.json exclusively, so two starts at once can't both launch an engine.
  try { fs.writeFileSync(enginePath(config), JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 }) }
  catch { die('another factory start is under way') }
  const logFile = path.join(repoHome(config), 'engine.log')
  const out = fs.openSync(logFile, 'a', 0o600)
  const child = spawn(process.execPath, [SELF, 'run', file], { cwd: path.dirname(file), detached: true, stdio: ['ignore', out, out], env: { ...process.env, FACTORY_LAUNCHED: '1' } })
  child.unref()
  writeEngine(config, { pid: child.pid, startedAt: new Date().toISOString(), config: file })
  console.log(`factory started (pid ${child.pid}); log: ${logFile}`)
}

async function stop(args) {
  const config = loadRepo(args[0])
  const j = readEngine(config)
  if (!await engineAlive(j)) { fs.rmSync(enginePath(config), { force: true }); return console.log('not running') }
  try { process.kill(j.pid, 'SIGTERM') } catch {}
  // Wait for it to finish, so a start right after this can't run beside it.
  for (let i = 0; i < 300 && isAlive(j.pid); i++) await new Promise(r => setTimeout(r, 100))
  if (isAlive(j.pid)) try { process.kill(j.pid, 'SIGKILL') } catch {}
  fs.rmSync(enginePath(config), { force: true })
  console.log(`stopped (pid ${j.pid})`)
}

async function status(args) {
  const json = args.includes('--json')
  const config = loadRepo(args.find(a => !a.startsWith('--')))
  const j = readEngine(config)
  if (!await engineAlive(j)) throw new Exit(1, 'not running')
  if (!j.port) return console.log(json ? JSON.stringify({ pid: j.pid, starting: true }) : `starting (pid ${j.pid})`)
  const res = await fetch(`http://127.0.0.1:${j.port}/status`, { headers: { authorization: 'Bearer ' + j.statusToken } })
  if (!res.ok) die(`the engine answered ${res.status}`)
  const snap = await res.json().catch(() => die('the engine sent a status that could not be read'))
  if (json) return console.log(JSON.stringify({ pid: j.pid, ...snap }))
  const waiting = snap.issues.filter(i => i.waiting).length
  const live = snap.issues.filter(i => i.step !== 'done' && !i.waiting && !i.blocked)
  console.log(`factory running (pid ${j.pid})${snap.paused ? ' · paused' : ''} · ${snap.seats.busy}/${snap.seats.agents} agents · ${snap.seats.inFlight} in flight · ${waiting} waiting · $${snap.spendUsd.toFixed(2)}`)
  for (const i of snap.issues.filter(i => i.step !== 'done')) {
    const what = i.blocked ? `blocked: ${i.blocked}` : i.waiting ? 'waiting for you' : i.running ? `running${i.agent ? ' ' + i.agent : ''}${i.lastStatus ? ' · ' + i.lastStatus.phase + ': ' + i.lastStatus.text : ''}` : 'queued'
    console.log(`  #${i.number} ${i.step} (visit ${i.visit}) ${what}`)
  }
  if (!live.length && !waiting) console.log('  no issues in flight')
}

async function report(args) {
  const url = process.env.FACTORY_MCP_URL, token = process.env.FACTORY_RUN_TOKEN
  if (!url || !token) die('report only works inside a factory run (FACTORY_MCP_URL and FACTORY_RUN_TOKEN are not set)')
  const outcome = args[0]
  if (!outcome) die('usage: factory report <outcome> [--notes text]')
  const i = args.indexOf('--notes')
  const notes = i >= 0 ? args.slice(i + 1).join(' ') : ''
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'report', arguments: { outcome, notes } } }) })
  if (!res.ok) die(`the engine answered ${res.status}`)
  const { result } = await res.json()
  console.log(result.content[0].text)
  if (result.isError) throw new Exit(1, '')
}

const [cmd = 'start', ...rest] = process.argv.slice(2)
const commands = { init, validate, run, start, stop, status, report, help: () => console.log(USAGE) }
try {
  if (commands[cmd]) await commands[cmd](rest)
  else if (cmd.endsWith('.yml') || cmd.endsWith('.yaml')) await start([cmd, ...rest])
  else die(`unknown command '${cmd}'\n\n${USAGE}`)
} catch (e) {
  if (e instanceof Exit) { if (e.message) console.error(e.message); process.exit(e.code) }
  throw e
}
