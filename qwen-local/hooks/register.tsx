import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Kind, Stats, Status, Sums, View } from '../types'

// The local Qwen as two tools, the nudges that send work to it, and /qwen: the pane with what it did.
// bin/qwen-mod runs the engine and the jobs and keeps the books; this module only asks it.
const ASK = 'mcp__qwen-local__qwen_ask'
const DO = 'mcp__qwen-local__qwen_do'
const PANE = 'qwen'
const TITLE = 'Local Qwen'
const KINDS: Record<Kind, string> = { read: 'File reading', logs: 'Logs', web: 'Web research', images: 'Images', code: 'Code writing' }

// Change the tag when View's fields change: a value an earlier version stored outlives a reload.
const view = atom({ plugin: 'qwen-local', key: 'view' } as const, null, { shape: 'view-1' })
const problem = atom({ plugin: 'qwen-local', key: 'problem' } as const, '')
const open = atom({ plugin: 'qwen-local', key: 'open' } as const, '')

type Ask = { question?: string; images?: string[]; files?: string[]; kind?: string; effort?: string; maxTokens?: number }
type Do = { task?: string; mode?: string; dir?: string; allowCommands?: string[] }

const sessionId = async ($: EngineInterface) => (await $.session.info()).transcriptPath.split('/').pop()?.replace(/\.jsonl$/, '') ?? ''

async function run($: EngineInterface, args: string[]) {
  const env = { QWEN_SESSION: await sessionId($) }
  return $.process.run([$.plugin.root + '/bin/qwen-mod', ...args], { timeoutMs: 600_000, stdin: '', env })
}

// A command of qwen-mod as the text to show, whether it worked or not.
async function say($: EngineInterface, args: string[]) {
  const r = await run($, args)
  return [r.stdout, r.stderr].map(s => s.trim()).filter(Boolean).join('\n') || 'Done.'
}

const count = (n: number) => {
  const a = Math.abs(n)
  return a < 1000 ? String(n) : a < 1e6 ? (n / 1e3).toFixed(a < 1e4 ? 1 : 0) + 'k' : (n / 1e6).toFixed(1) + 'M'
}

async function refresh($: EngineInterface): Promise<View | null> {
  const [status, stats] = await Promise.all([run($, ['status', '--json']), run($, ['stats', '--json', '--session', await sessionId($)])])
  if (status.exitCode !== 0 || stats.exitCode !== 0) {
    const said = (status.stderr || stats.stderr).trim()
    await update($, problem, () => said)
    $.ui.status('Qwen: settings need a look, see /qwen')
    return null
  }
  const v: View = { status: JSON.parse(status.stdout) as Status, stats: JSON.parse(stats.stdout) as Stats }
  await update($, problem, () => '')
  await update($, view, () => v)
  const { engine } = v.status
  const s = v.stats.totals.session
  $.ui.status(
    !engine.up && !engine.ready ? 'Qwen: not set up, run /qwen setup'
    : 'Qwen ' + (engine.up ? engine.name : 'stopped') + ' · ' + s.jobs + (s.jobs === 1 ? ' job' : ' jobs') + ' · ~' + count(s.saved) + ' tokens saved',
  )
  return v
}

// Web, log and image calls bounce once per prompt with a pointer to Qwen; the same call again goes through, so a Qwen
// that is down, busy or wrong never blocks the work. Many reads in a row only get a reminder.
const READS = 6
const RULE = 'qwen-local: '
const AGAIN = ' If Qwen is down, busy or already failed at this, or you only need to check something it cited, repeat this call and it goes through.'
const LOG = /\.log$/i
const IMAGE = /\.(png|jpe?g|webp|gif)$/i
const LOG_COMMAND = /(^|[;&|]\s*)(cat|head|tail|less|grep|rg|sed|awk)\b[^;&|]*\.log\b/

const guide = (s: Status) => {
  const on = (Object.keys(KINDS) as Kind[]).filter(k => s.send[k])
  const how: Record<Kind, string> = {
    read: 'reading or summarising more than about 5 files (qwen_do, mode read)',
    logs: 'logs, build and test output (save it to a file, then qwen_ask with files)',
    web: 'web research (qwen_do, mode web)',
    images: 'looking at images and screenshots (qwen_ask with images)',
    code: 'small self-contained code, tests and mechanical edits (qwen_do, mode write)',
  }
  return (
    '# Local Qwen\nA free local model can work for you and return only a short report, which saves your context. Hand it this work first: ' +
    on.map(k => how[k]).join('; ') +
    '. Keep design, changes across many files, security decisions and the final review yourself. Its report is a claim: check what you act on.'
  )
}

// ponytail: one state for the session, subagents included; per agent if it misfires
let status: Status | null = null
let text = ''
let reads = 0
let passed = { web: false, logs: false, images: false }
function usedQwen() {
  reads = 0
  passed = { web: true, logs: true, images: true }
}
const sends = (k: Kind) => !!status && status.nudge && status.engine.ready && status.send[k]
const bounce = (k: 'web' | 'logs' | 'images') => sends(k) && !passed[k] && (passed[k] = true)
async function look($: EngineInterface) {
  status = (await refresh($))?.status ?? null
}

// One job; the pane and the status line follow without holding up the answer.
async function job($: EngineInterface, args: string[]) {
  const r = await run($, args)
  void look($).catch(() => {})
  const out = [r.stdout, r.stderr].map(s => s.trim()).filter(Boolean).join('\n') || 'Qwen gave no answer'
  return r.exitCode === 0 ? { result: out } : { deny: out }
}
const asked = (a: Ask) => [
  'ask',
  // reasoning spends the answer's tokens, so it is on only when an effort is asked for
  ...(a.effort ? ['--effort=' + a.effort] : ['--no-think']),
  ...(a.maxTokens ? ['--max-tokens=' + a.maxTokens] : []),
  ...(a.kind ? ['--task=' + a.kind] : []),
  ...(a.images ?? []).map(p => '--image=' + p),
  ...(a.files ?? []).map(p => '--file=' + p),
  '--',
  a.question ?? '',
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'qwen_ask',
      description:
        'Ask the local Qwen model (vision) a question and get only its answer. ' +
        'Use it to read long logs, tracebacks and screenshots instead of loading them into your own context: ' +
        'pass the paths in files (text) or images (png/jpg), and ask for a short verdict (PASS/FAIL plus reasons, the failing traceback, etc.).',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'What to answer; say the output format you want.' },
          images: { type: 'array', items: { type: 'string' }, description: 'Absolute image paths, sent as vision input.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Absolute text file paths, sent as context.' },
          kind: { type: 'string', enum: ['read', 'logs', 'images', 'code'], description: 'What kind of work it is, when the paths do not show it: logs for build or test output.' },
          effort: { type: 'string', enum: ['low', 'high', 'xhigh'], description: 'Reasoning effort; leave out for a fast answer without reasoning.' },
          maxTokens: { type: 'number', description: 'Token cap, reasoning included (default 16000).' },
        },
        required: ['question'],
      },
      isDeferred: false,
      isReadOnly: true,
      isConcurrencySafe: true,
    })
    await $.tool.register({
      name: 'qwen_do',
      description:
        'Hand a whole job to the local Qwen instead of doing it yourself; it works in its own agent loop and returns only a report. ' +
        'Use it for reading many files, small self-contained code changes, and web research. Use qwen_ask when you already know the exact files. ' +
        'Qwen sees nothing of this conversation: put paths, rules and the wanted output in the task. Check its work: read the diff, run the tests, open the cited lines. ' +
        'One job at a time, 570 s at most (longer: the qwen-do command in a background shell).',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'A complete brief: goal, exact paths, rules, what not to touch, output format.' },
          mode: {
            type: 'string',
            enum: ['read', 'write', 'web'],
            description: 'read (default): search and read files in dir. write: also create and edit files in dir. web: search and read web pages, no file access.',
          },
          dir: { type: 'string', description: 'Absolute folder it may work in (default: the session folder). It cannot leave it.' },
          allowCommands: {
            type: 'array',
            items: { type: 'string' },
            description: 'Shell command patterns it may run, such as "python3 -m pytest *". Default none; keep them narrow. Not with web.',
          },
        },
        required: ['task'],
      },
      isDeferred: false,
    })
    await $.command.register({
      name: 'qwen',
      description: 'Local Qwen: what it did, the tokens it saved and what may be sent to it; or ask it a question',
      argumentHint: '[question | setup | upgrade | start | stop | restart]',
    })
    await look($)
    // fixed for the session: a system prompt that changes is paid for again in full
    const now = status as Status | null
    if (now?.nudge && now.engine.ready && Object.values(now.send).some(Boolean)) text = guide(now)
    // Loading the model takes a while; the session does not wait for it.
    void run($, ['up', '--auto']).then(() => look($)).catch(() => {})
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const made = await next(e)
    return text ? { ...made, sections: [...made.sections, { id: 'qwen-local:guide', text, scope: 'session' as const }] } : made
  })

  on('prompt.submit', ($, e, next) => {
    reads = 0
    passed = { web: false, logs: false, images: false }
    return next(e)
  })
  on('tool.call', { tool: [ASK, DO] }, ($, e, next) => {
    usedQwen()
    return next(e)
  })
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (/\bqwen-(ask|do|mod)\b/.test(e.command)) {
      usedQwen()
      const ran = await next(e)
      void look($).catch(() => {})
      return ran
    }
    if (LOG_COMMAND.test(e.command) && bounce('logs')) return { deny: RULE + 'read logs with qwen_ask (files), not in your own context.' + AGAIN }
    return next(e)
  })
  on('tool.call', { tool: ['WebSearch', 'WebFetch', 'Agent'] }, ($, e, next) => {
    if (e.tool === 'Agent' && e.subagent_type !== 'web-fetch') return next(e)
    return bounce('web') ? { deny: RULE + 'hand web research to qwen_do with mode "web".' + AGAIN } : next(e)
  })
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    if (LOG.test(e.file_path) && bounce('logs')) return { deny: RULE + 'read logs with qwen_ask (files), not in your own context.' + AGAIN }
    if (IMAGE.test(e.file_path) && bounce('images')) return { deny: RULE + 'look at images with qwen_ask (images), not in your own context.' + AGAIN }
    const ran = await next(e)
    if (ran.deny !== undefined || !sends('read') || ++reads % READS !== 0) return ran
    const tip = RULE + reads + ' file reads since the last Qwen call. If more are coming, hand the sweep to qwen_do (mode "read") and take its report.'
    return { ...ran, context: [...(ran.context ?? []), tip] }
  })

  on('tool.run', { tool: ASK }, ($, e) => job($, asked(e as unknown as Ask)))
  on('tool.run', { tool: DO }, ($, e) => {
    const a = e as unknown as Do
    const dir = a.dir ? ['--dir=' + a.dir] : []
    return job($, ['do', '--timeout=570', '--mode=' + (a.mode ?? 'read'), ...dir, ...(a.allowCommands ?? []).map(c => '--allow-cmd=' + c), '--', a.task ?? ''])
  })

  on('command.run', { command: 'qwen' }, async ($, e) => {
    const want = e.args.trim()
    const commands: Record<string, string[]> = {
      setup: ['setup'],
      'setup yes': ['setup', '--yes'],
      upgrade: ['upgrade'],
      start: ['up'],
      stop: ['stop'],
      restart: ['restart'],
    }
    if (want === '') {
      await $.ui.open({ id: PANE, title: TITLE })
      await look($)
      return { text: await say($, ['stats', '--session', await sessionId($)]), isTextDisplayOnly: true as const }
    }
    const said = await say($, commands[want.toLowerCase()] ?? asked({ question: want }))
    await look($)
    return { text: said }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const v = await read($, view)
    const wrong = await read($, problem)
    const shown = await read($, open)
    if (wrong) return <Text color="error">{wrong}</Text>
    if (!v) return <Text dimColor>Looking for the engine…</Text>
    const { engine, send } = v.status

    const line = (name: string, s: Sums) => (
      <Text>
        {name.padEnd(13) + String(s.jobs).padStart(5) + [s.sent, s.thinking, s.returned].map(n => count(n).padStart(9)).join('')}
        <Text bold>{('~' + count(s.saved)).padStart(9)}</Text>
      </Text>
    )
    return (
      <Box flexDirection="column">
        <Text bold color={engine.up ? 'success' : 'warning'}>
          {engine.up ? 'Running ' + engine.name : engine.ready ? 'Stopped: starts with the next job' : 'Not set up: run /qwen setup'}
        </Text>
        {engine.up && <Text dimColor wrap="truncate">{engine.model + ' · ' + engine.url}</Text>}
        {engine.up && !engine.own && <Text dimColor>Your own engine: used as it is, never stopped or swapped.</Text>}
        {engine.setup !== '' && <Text color="warning">Setup: {engine.setup}</Text>}

        <Box flexDirection="column" marginTop={1} mono>
          <Text dimColor>{'Tokens'.padEnd(13) + ' jobs' + ['sent', 'thinking', 'returned', 'saved'].map(s => s.padStart(9)).join('')}</Text>
          {line('This session', v.stats.totals.session)}
          {line('This repo', v.stats.totals.repo)}
          {line('All time', v.stats.totals.all)}
        </Box>
        <Text dimColor>Saved is an estimate: what Qwen read and wrote, less the brief and the report.</Text>

        <Box flexDirection="column" marginTop={1}>
          <Text bold>What this repo sends to Qwen</Text>
          {(Object.keys(KINDS) as Kind[]).map(k => (
            <Button
              key={'send-' + k}
              plain
              onPress={async () => {
                const r = await run($, ['set', 'send.' + k, send[k] ? 'off' : 'on'])
                if (r.exitCode !== 0) $.ui.toast(r.stderr.trim())
                await look($)
              }}
            >
              {(send[k] ? '[x] ' : '[ ] ') + KINDS[k]}
            </Button>
          ))}
        </Box>

        <Box flexDirection="column" marginTop={1}>
          <Text bold>Latest jobs, all sessions. Press one for its thinking</Text>
          {v.stats.jobs.length === 0 && <Text dimColor>None yet.</Text>}
          {v.stats.jobs.map((j, i) => {
            const id = j.t + '-' + i
            return (
              <Box flexDirection="column">
                <Button key={'job-' + id} plain onPress={() => update($, open, was => (was === id ? '' : id))}>
                  {(j.ok ? '' : 'failed · ') + KINDS[j.kind] + ' · ' + j.task.slice(0, 60)}
                </Button>
                <Text dimColor>
                  {'  sent ' + count(j.sent) + ' · thinking ' + count(j.thinking) + ' · returned ' + count(j.returned) + ' · saved ~' + count(j.saved) + ' · ' + Math.round(j.secs) + ' s'}
                </Text>
                {shown === id && (
                  <Box paddingLeft={2}>
                    <Text>{j.thought || 'This job ran without thinking.'}</Text>
                  </Box>
                )}
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
