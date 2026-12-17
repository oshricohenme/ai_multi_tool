// Shell runs the engine starts for 'run' steps, 'until' checks, 'check' and 'cmd' conditions.
import fs from 'node:fs'
import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'

export function runDir(home, repo, issue, step, n) {
  const d = path.join(home, repo.replace('/', '__'), 'runs', String(issue), `${step}-${n}`)
  fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  return d
}

// Kill the whole process group the run started (it runs detached, so its pid is the group id).
function killGroup(child) {
  try { process.kill(-child.pid, 'SIGKILL') } catch {}
  try { child.kill('SIGKILL') } catch {}
}

// Resolves when the shell exits (after up to exitGraceMs for its output), on timeout, or on abort. Whatever the
// command left running in the background is killed with it: a step does not outlive itself.
export function runCommand({ cmd, cwd, env = {}, timeoutMs, logFile, signal, exitGraceMs = 2000, spawn = nodeSpawn, setTimer = setTimeout, clearTimer = clearTimeout }) {
  return new Promise(resolve => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 })
    const log = fs.openSync(logFile, 'a', 0o600)
    fs.writeSync(log, `$ ${cmd}\n`)
    let output = '', timedOut = false, aborted = false, done = false, exitCode = null, grace = null
    const child = spawn('sh', ['-c', cmd], { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const take = d => { if (done) return; output += d; fs.writeSync(log, String(d)) }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const finish = () => {
      if (done) return
      done = true
      clearTimer(timer)
      if (grace) clearTimer(grace)
      signal?.removeEventListener('abort', onAbort)
      killGroup(child)
      child.stdout.destroy?.(); child.stderr.destroy?.()
      fs.writeSync(log, timedOut ? `\n[timed out after ${timeoutMs}ms]\n` : aborted ? '\n[stopped]\n' : `\n[exit ${exitCode}]\n`)
      fs.closeSync(log)
      resolve({ code: timedOut || aborted ? null : exitCode, output, timedOut })
    }
    const timer = setTimer(() => { timedOut = true; killGroup(child) }, timeoutMs)
    const onAbort = () => { aborted = true; killGroup(child); finish() }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort)
    child.on('error', e => { take(e.message); exitCode = 127; finish() })
    child.on('exit', code => { exitCode = code; grace = setTimer(finish, exitGraceMs) })
    child.on('close', code => { exitCode ??= code; finish() })
  })
}
