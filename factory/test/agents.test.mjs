// Task 8: agent adapters.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRun, parseResult } from '../bin/agents.mjs'

const base = { prompt: 'Use the factory-step skill.', sessionId: null, mcpUrl: 'http://127.0.0.1:5000/mcp', token: 'tok', mcpConfigFile: '/runs/x/mcp.json', pluginDir: '/plugins/factory', tokenEnv: 'FACTORY_BOT_TOKEN', baseEnv: { PATH: '/bin', HOME: '/h' } }
const has = (argv, ...seq) => argv.some((_, i) => seq.every((s, j) => argv[i + j] === s))

test('claude argv', () => {
  const { argv, files } = buildRun({ cli: 'claude', model: 'opus', effort: 'high' }, { ...base, sessionId: 's1' })
  assert.deepEqual(argv.slice(0, 2), ['claude', '-p'])
  assert.ok(has(argv, '--output-format', 'json'))
  assert.ok(has(argv, '--model', 'opus'))
  assert.ok(has(argv, '--effort', 'high'))
  assert.ok(has(argv, '--resume', 's1'))
  assert.ok(has(argv, '--mcp-config', '/runs/x/mcp.json'))
  assert.ok(argv.includes('--strict-mcp-config'))
  assert.ok(has(argv, '--plugin-dir', '/plugins/factory'))
  assert.ok(has(argv, '--setting-sources', 'project'))
  const denied = argv[argv.indexOf('--disallowedTools') + 1]
  for (const t of ['Agent', 'Workflow', 'Bash(git commit:*)', 'Bash(git push:*)', 'Bash(gh:*)']) assert.ok(denied.includes(t), t)
  assert.deepEqual(argv.slice(-2), ['--', base.prompt])
  const cfg = JSON.parse(files['/runs/x/mcp.json'])
  assert.deepEqual(cfg.mcpServers.factory, { type: 'http', url: base.mcpUrl, headers: { Authorization: 'Bearer tok' } })
})

test('claude without session has no --resume; bare is opt-in', () => {
  assert.ok(!buildRun({ cli: 'claude' }, base).argv.includes('--resume'))
  assert.ok(!buildRun({ cli: 'claude' }, base).argv.includes('--bare'))
  assert.ok(buildRun({ cli: 'claude', bare: true }, base).argv.includes('--bare'))
})

test('codex argv', () => {
  const { argv } = buildRun({ cli: 'codex', model: 'gpt-5', effort: 'high' }, { ...base, sessionId: 't9' })
  assert.deepEqual(argv.slice(0, 4), ['codex', 'exec', 'resume', 't9'])
  assert.ok(argv.includes('--json'))
  assert.ok(has(argv, '-m', 'gpt-5'))
  assert.ok(has(argv, '-c', 'model_reasoning_effort="high"'))
  assert.ok(has(argv, '-c', 'mcp_servers.factory.url="http://127.0.0.1:5000/mcp"'))
  assert.ok(has(argv, '-c', 'mcp_servers.factory.bearer_token_env_var="FACTORY_RUN_TOKEN"'))
  assert.equal(argv.at(-1), base.prompt)
  assert.deepEqual(buildRun({ cli: 'codex' }, base).argv.slice(0, 3), ['codex', 'exec', '--json'])
})

test('command template', () => {
  const { argv } = buildRun({ command: ['node', 'fake.mjs', '{{prompt}}', 'ready'] }, base)
  assert.deepEqual(argv, ['node', 'fake.mjs', base.prompt, 'ready'])
})

test('profile args are appended before the prompt', () => {
  const { argv } = buildRun({ cli: 'claude', args: ['--max-turns', '50'] }, base)
  assert.ok(has(argv, '--max-turns', '50'))
  assert.equal(argv.at(-1), base.prompt)
})

test('no GitHub access for agents', () => {
  const { env } = buildRun({ cli: 'claude' }, { ...base, baseEnv: { PATH: '/bin', GH_TOKEN: 'a', GITHUB_TOKEN: 'b', FACTORY_BOT_TOKEN: 'c' } })
  for (const k of ['GITHUB_TOKEN', 'FACTORY_BOT_TOKEN']) assert.equal(k in env, false, k)
  assert.equal(env.GH_TOKEN, 'factory-agents-have-no-github-access')
  assert.match(env.GH_CONFIG_DIR, /factory/)
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper')
  assert.equal(env.GIT_CONFIG_VALUE_0, '')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_SSH_COMMAND, 'false')
  assert.equal(env.FACTORY_RUN_TOKEN, 'tok')
  assert.equal(env.FACTORY_MCP_URL, base.mcpUrl)
  assert.equal(env.PATH, '/bin')
})

test('codex may call the factory tools unattended and loads no personal config', () => {
  for (const sessionId of [null, 'th-1']) {
    const { argv } = buildRun({ cli: 'codex' }, { ...base, sessionId })
    assert.ok(has(argv, '-c', 'mcp_servers.factory.default_tools_approval_mode="approve"'))
    assert.ok(argv.includes('--ignore-user-config'))
  }
})

test('codex may write the git folders it needs to stage files', () => {
  const { argv } = buildRun({ cli: 'codex' }, { ...base, gitRoots: ['/r/.git/worktrees/issue-1', '/r/.git/objects'] })
  assert.ok(has(argv, '-c', 'sandbox_workspace_write.writable_roots=["/r/.git/worktrees/issue-1","/r/.git/objects"]'))
  assert.ok(!buildRun({ cli: 'codex' }, base).argv.some(a => a.includes('writable_roots')))
})

test('parseResult claude', () => {
  assert.deepEqual(parseResult({ cli: 'claude' }, 'noise\n{"type":"result","session_id":"abc","total_cost_usd":0.12}\n'), { sessionId: 'abc', costUsd: 0.12 })
  assert.deepEqual(parseResult({ cli: 'claude' }, 'not json'), { sessionId: null, costUsd: null })
})

test('parseResult claude with verbose on prints one array', () => {
  const out = JSON.stringify([{ type: 'system', subtype: 'init', session_id: 'abc' }, { type: 'assistant', session_id: 'abc' },
    { type: 'result', session_id: 'abc', total_cost_usd: 0.04 }]) + '\n'
  assert.deepEqual(parseResult({ cli: 'claude' }, out), { sessionId: 'abc', costUsd: 0.04 })
})

test('parseResult codex', () => {
  const out = ['{"type":"thread.started","thread_id":"th-1"}', '{"type":"turn.completed"}'].join('\n')
  assert.deepEqual(parseResult({ cli: 'codex' }, out), { sessionId: 'th-1', costUsd: null })
})

test('parseResult command', () => {
  assert.equal(parseResult({ command: ['x'] }, '{"session_id":"fake-1"}\n').sessionId, 'fake-1')
})
