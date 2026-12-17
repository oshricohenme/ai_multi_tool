// How each coding agent CLI is started headless, and what we read back from it.
//
// Flags checked on 2026-12-17 against claude --help and codex-cli 0.173.0 (codex exec --help, codex mcp add --help):
// claude: -p, --output-format json, --model, --effort (low|medium|high|xhigh|max), --resume <id>, --mcp-config <file>,
//   --strict-mcp-config (only our MCP), --setting-sources project (skips user settings: their plugins, hooks and MCPs),
//   --plugin-dir (loads this plugin for the factory-step skill), --disallowedTools, --permission-mode.
//   --bare would also skip CLAUDE.md and memory, but it stops keychain/OAuth sign-in, so it is opt-in (profile.bare).
// codex: exec [resume <id>] --json, -m, -c model_reasoning_effort="...", -c sandbox_mode="...",
//   -c mcp_servers.<name>.url / .bearer_token_env_var for a streamable HTTP MCP server, thread id from the
//   thread.started JSONL event.
import { render } from './template.mjs'

const DENIED = ['Agent', 'Task', 'Workflow', 'Bash(git commit:*)', 'Bash(git push:*)', 'Bash(gh:*)', 'Bash(git merge:*)', 'Bash(git rebase:*)']

export function agentEnv(baseEnv, tokenEnv, mcpUrl, token) {
  const env = { ...baseEnv }
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', tokenEnv]) if (k) delete env[k]
  env.FACTORY_MCP_URL = mcpUrl
  env.FACTORY_RUN_TOKEN = token
  return env
}

// -> { argv, env, files }: files are { path: content } the engine writes (0600) before starting the run.
export function buildRun(profile, { prompt, sessionId = null, mcpUrl, token, mcpConfigFile, pluginDir, tokenEnv, baseEnv = process.env }) {
  const env = agentEnv(baseEnv, tokenEnv, mcpUrl, token)
  const extra = profile.args || []
  const model = profile.model, effort = profile.effort
  if (profile.command) {
    const argv = profile.command.map(a => render(a, { prompt, model, effort, sessionId, mcpUrl }).text)
    return { argv, env, files: {} }
  }
  if (profile.cli === 'codex') {
    const argv = ['codex', 'exec', ...(sessionId ? ['resume', sessionId] : []), '--json']
    if (model) argv.push('-m', model)
    if (effort) argv.push('-c', `model_reasoning_effort="${effort}"`)
    argv.push('-c', `sandbox_mode="${profile.sandbox || 'workspace-write'}"`)
    argv.push('-c', `mcp_servers.factory.url="${mcpUrl}"`, '-c', 'mcp_servers.factory.bearer_token_env_var="FACTORY_RUN_TOKEN"')
    argv.push(...extra, prompt)
    return { argv, env, files: {} }
  }
  if (profile.cli === 'claude') {
    const argv = ['claude', '-p', '--output-format', 'json']
    if (profile.bare) argv.push('--bare')
    if (model) argv.push('--model', model)
    if (effort) argv.push('--effort', effort)
    if (sessionId) argv.push('--resume', sessionId)
    argv.push('--mcp-config', mcpConfigFile, '--strict-mcp-config', '--setting-sources', 'project')
    if (pluginDir) argv.push('--plugin-dir', pluginDir)
    argv.push('--permission-mode', profile.permission_mode || 'auto', '--disallowedTools', DENIED.join(' '))
    argv.push(...extra, prompt)
    const cfg = { mcpServers: { factory: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }
    return { argv, env, files: { [mcpConfigFile]: JSON.stringify(cfg, null, 2) } }
  }
  throw new Error(`agent profile needs cli (claude, codex) or command`)
}

function jsonLines(stdout) {
  const out = []
  for (const line of String(stdout).split('\n')) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try { out.push(JSON.parse(t)) } catch {}
  }
  return out
}

export function parseResult(profile, stdout) {
  const lines = jsonLines(stdout)
  if (profile.cli === 'codex') {
    const started = lines.find(l => l.type === 'thread.started')
    return { sessionId: started?.thread_id ?? null, costUsd: null }
  }
  const r = [...lines].reverse().find(l => l.session_id)
  return { sessionId: r?.session_id ?? null, costUsd: typeof r?.total_cost_usd === 'number' ? r.total_cost_usd : null }
}
