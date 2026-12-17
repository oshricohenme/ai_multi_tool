// Shell runs the engine starts for 'run' steps, 'until' checks and 'cmd' conditions.
import fs from 'node:fs'
import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'

export function runDir(home, repo, issue, step, n) {
  const d = path.join(home, repo.replace('/', '__'), 'runs', String(issue), `${step}-${n}`)
  fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  return d
}

export function runCommand({ cmd, cwd, env = {}, timeoutMs, logFile, spawn = nodeSpawn, setTimer = setTimeout, clearTimer = clearTimeout }) {
  return new Promise(resolve => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 })
    const log = fs.openSync(logFile, 'a', 0o600)
    fs.writeSync(log, `$ ${cmd}\n`)
    let output = '', timedOut = false, done = false
    // detached: the run gets its own process group, so a timeout kills everything it started.
    const child = spawn('sh', ['-c', cmd], { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const take = d => { output += d; fs.writeSync(log, String(d)) }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const finish = code => {
      if (done) return
      done = true
      clearTimer(timer)
      fs.writeSync(log, timedOut ? `\n[timed out after ${timeoutMs}ms]\n` : `\n[exit ${code}]\n`)
      fs.closeSync(log)
      resolve({ code: timedOut ? null : code, output, timedOut })
    }
    const timer = setTimer(() => {
      timedOut = true
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('error', e => { take(e.message); finish(127) })
    child.on('close', code => finish(code))
  })
}
