# Factory Engine Core Implementation Plan (plan 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `factory` CLI that reads `factory.yml`, keeps each GitHub issue's state in a bot comment, and runs the workflow end to end with no model doing orchestration: command steps, headless Claude Code and Codex steps that talk to the engine over MCP, branching, until-loops, owner gates and owner comment commands.

**Architecture:** A zero-dependency Node plugin next to `token-accounting-statement/`. Pure modules (config, template, route, state) hold every decision and are unit-tested; thin adapters (GitHub through `gh`, agent CLIs, shell runs, an HTTP MCP endpoint) are injected into one engine loop, so the loop is tested with an in-memory tracker and a fake agent script.

**Tech Stack:** Node 24 ESM (`.mjs`), `node:test`, `node:http`, `node:child_process`, the `gh` CLI, a vendored single-file build of the `yaml` package. Claude Code mod (`hooks/register.tsx`) as in the sibling plugin.

**Spec:** `docs/superpowers/specs/2026-12-17-software-factory-engine-design.md`

**Scope.** The spec is three subsystems; each gets its own plan and ships working software:
1. **This plan:** engine core, CLI, GitHub adapter, Claude/Codex/command agents, MCP `get_step`/`status`/`report`, routing (`next`, `choose`, `when`, `until`, `max_visits`), `run`/`wait`/`gate`/`pr_open`/`pr_merge` steps, owner commands, `factory init` with every prompt in the YAML, the `factory-step` skill, a minimal `/factory` mod.
2. **Plan 2:** the web UI served by the engine (the mockup at https://claude.ai/artifact/Fs6jeG7Ci51ncx21MzYk3N), live updates, UI actions posted as the owner.
3. **Plan 3:** `monitor`, `ask` + `answers:`, the live Claude stream and `permissions:` prompt tool, `parallel:` with the rectify loop, per-kind and per-step seat limits, sub-issue splitting, the quiet flag.

## Global Constraints

- Node 24+; no runtime npm dependencies. The only third-party code is `factory/bin/vendor/yaml.mjs` (built once from the `yaml` package, ISC licence kept beside it).
- The engine never calls a model to decide anything. Next steps are lookups in the YAML.
- The tracker is the record: one bot comment per issue, `<!-- factory-state {json} -->`, edited in place. `~/.factory/` (override: `FACTORY_HOME`) holds only logs and caches, created 0700, files 0600.
- Local server binds `127.0.0.1` only. MCP calls need a per-run token (`Authorization: Bearer <token>`).
- Agent runs get no `GH_TOKEN`/`GITHUB_TOKEN` in their environment. The engine's own `gh` calls use the token named by `tracker.token_env` (the bot's).
- Owner commands count only from comments whose author is `tracker.owner`; a processed comment gets a 🚀 reaction.
- Poll interval default 60s (`poll: 60s`); no webhooks.
- Tests run with `node --test factory/test/`, never sleep or wait on real time: clock, `exec` and spawn are injected.
- Every prompt the engine sends is declared under `prompts:` in `factory.yml`; the engine has no prompt text of its own except the fixed MCP tool descriptions.

## Review Focus

1. **Engine killed mid-run** (laptop sleep, crash): on restart, an issue whose state has `running` re-enters that step, the visit counts, `max_visits` still bounds it. → test in Task 9.
2. **Agent exits without a valid report, reports an undeclared outcome, or reports twice** → outcome `failed`, the bad call gets an MCP error, the second report is rejected. → tests in Tasks 7 and 9.
3. **`factory start` twice for one repo** → the second refuses while the first's pid is alive, and takes over a stale pid file. → test in Task 10.
4. **A human edits the state comment into invalid JSON** → the engine does not crash or overwrite it; the issue is marked blocked with a comment saying the state is unreadable. → tests in Tasks 4 and 9.
5. **`gh` fails mid-tick** (rate limit, network) → that tick is abandoned and logged; nothing is started twice; the next tick retries. → test in Task 9.

---

## File structure

```
factory/
  .claude-plugin/plugin.json
  bin/factory.mjs        CLI entry: init, validate, run, start, stop, status, report
  bin/config.mjs         load + validate factory.yml, step graph text
  bin/template.mjs       {{path | filter}} rendering
  bin/route.mjs          when / choose / next / visits / until: pure decisions
  bin/state.mjs          IssueState, encode/decode the state comment
  bin/github.mjs         Tracker over the gh CLI
  bin/runs.mjs           shell runs with timeout and log files
  bin/mcp.mjs            HTTP MCP endpoint, run tokens
  bin/agents.mjs         argv/env per agent CLI, result parsing
  bin/engine.mjs         the loop
  bin/vendor/yaml.mjs, bin/vendor/YAML-LICENSE
  templates/factory.yml  starter workflow with every prompt written out
  skills/factory-step/SKILL.md
  hooks/hooks.json, hooks/register.tsx
  test/*.test.mjs, test/fixtures/fake-tracker.mjs, test/fixtures/fake-agent.mjs
```

---

### Task 1: Plugin skeleton, YAML loading and `validate`

**Files:**
- Create: `factory/.claude-plugin/plugin.json`, `factory/bin/vendor/yaml.mjs`, `factory/bin/vendor/YAML-LICENSE`, `factory/bin/config.mjs`
- Modify: `.claude-plugin/marketplace.json` (add the `factory` plugin entry), `.github/workflows/validate-plugins.yml` (validate `factory`, `node --check` its bin files, `node --test factory/test/`)
- Test: `factory/test/config.test.mjs`

**Interfaces:**
- Produces: `loadConfig(file: string) -> Config` (throws `ConfigError` whose `.errors: string[]` lists every problem); `validateConfig(raw: object, baseDir: string) -> { config: Config|null, errors: string[] }`; `stepGraph(config: Config) -> string` (one line per step: `name -> outcome: target, ...`).
- `Config` = the YAML with defaults filled: `poll` (ms, default 60000), `seats` (`{agents: 9, issues: 18}`), `worktree` (`{root, branch, base}`), `tracker` (`{kind:'github', repo, project?, owner, token_env, pick, order, lanes}`), `agents`, `start`, `steps`, `commands`, `prompts` (each entry resolved to text; `{file}` read relative to the YAML), `schedules`.

- [ ] **Step 1: Vendor YAML.** `npx esbuild node_modules/yaml/dist/index.js --bundle --format=esm --platform=node --outfile=factory/bin/vendor/yaml.mjs` from a scratch install of `yaml@2`; copy its LICENSE to `YAML-LICENSE`. Check: `node -e "import('./factory/bin/vendor/yaml.mjs').then(m=>console.log(m.parse('a: 1').a))"` prints `1`.
- [ ] **Step 2: Write failing tests** in `config.test.mjs`:
  - `validates the starter workflow`: `validateConfig(parse(starter), dir).errors` deep-equals `[]` (starter = the YAML from the spec's draft, inlined in the test until Task 10 ships `templates/factory.yml`).
  - `unmapped outcome`: step `review` with `outcomes: [ready, changes]` and `next: { ready: merge }` → errors include `"steps.review: outcome 'changes' has no next"`.
  - `unknown target`: `next: nowhere` → `"steps.code: next 'nowhere' is not a step"`.
  - `undeclared prompt`: `prompt: missing_one` with no `prompts.missing_one` and no inline text marker → `"steps.design: prompt 'missing_one' is not declared under prompts"`. Inline prompt text is any value containing a space or newline.
  - `choose needs else`, `next list needs else`, `until needs max`, `unknown when key 'colour'`: one assertion each, exact messages `"steps.<s>: choose has no else"`, `"steps.<s>: next list has no else"`, `"steps.<s>: until has no max"`, `"steps.<s>: unknown condition 'colour'"`.
  - `agent step only on declared agent`: `agent: ghost` → `"steps.code: agent 'ghost' is not declared"` (an inline `{cli, model}` object is allowed).
  - `defaults`: `config.poll === 60000`, `config.seats.agents === 9`, `config.seats.issues === 18`.
  - `stepGraph` of a two-step config equals `"a -> done: b\nb -> pass: done, fail: a"`.
- [ ] **Step 3: Run** `node --test factory/test/config.test.mjs` → FAIL (module missing).
- [ ] **Step 4: Implement** `config.mjs`. Step kinds are detected by key: `agent`, `run`, `wait`, `pr_open`, `pr_merge`, `until` (with `agent`), `choose`. Outcomes a step can produce: agent → declared `outcomes` (default `[done]`) + `failed` + `exhausted` when `max_visits` set; run → `pass`, `fail`; `until` → `met`, `exhausted`, `failed`; `pr_open` → `opened`, `failed`; `pr_merge` → `merged`, `changes`, `conflict`, `failed`; `wait` → its single `next`. `failed` may stay unmapped (the engine blocks the issue). Durations accept `20m`, `60s`, `1h`.
- [ ] **Step 5: Run** the tests → PASS. Also `claude plugin validate factory` passes.
- [ ] **Step 6: Commit** `feat(factory): plugin skeleton, factory.yml loading and validation`.

### Task 2: Templates

**Files:** Create `factory/bin/template.mjs`; Test `factory/test/template.test.mjs`

**Interfaces:**
- Produces: `render(text: string, ctx: object) -> { text: string, missing: string[] }`. `{{ a.b.c }}` looks up dotted paths; `{{ x | tail 80 }}` / `{{ x | head 5 }}` keep the last / first N lines; a missing path renders `""` and is listed in `missing`. Arrays render joined by `\n`. No expressions.

- [ ] **Step 1: Failing tests:** `render('#{{issue.number}}', {issue:{number:7}}).text === '#7'`; `render('{{out | tail 2}}', {out:'a\nb\nc'}).text === 'b\nc'`; `render('{{out | head 1}}', ...)` → `'a'`; `render('{{nope.x}}', {}).missing` deep-equals `['nope.x']` and `.text === ''`; braces without a path stay literal: `render('{ x }', {}).text === '{ x }'`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): prompt templates`.

### Task 3: Routing decisions (pure)

**Files:** Create `factory/bin/route.mjs`; Test `factory/test/route.test.mjs`

**Interfaces:**
- Consumes: `Config` step definitions from Task 1.
- Produces:
  - `Facts` = `{ labels: string[], title: string, body: string, files: string[], outcome: string|null, visit: number, output: string }`.
  - `matches(when: object, facts: Facts, runCmd: (cmd: string) => Promise<boolean>) -> Promise<boolean>`: keys `labels` (any), `labels_all`, `title`, `body`, `output` (regex, case-insensitive), `files` (glob: `**`, `*`, `?`), `outcome`, `visit` (`">=2"`, `"<3"`, `"2"`), `cmd`.
  - `resolveStep(step: StepDef, facts, runCmd) -> Promise<ResolvedStep>`: applies the first matching `choose` branch (or `else`) over the step's own fields; returns the step without `choose`.
  - `nextStep(step: StepDef, outcome: string, facts, runCmd) -> Promise<string|null>`: string `next` → it; map → `map[outcome]` (null if unmapped); list → first `{when, go}` whose `when` matches with `facts.outcome = outcome`, else `else`.
  - `enter(visits: Record<string,number>, stepName: string, step: StepDef) -> { visits, exhausted: boolean }`: increments the count; `exhausted` when the new count exceeds `max_visits`.

- [ ] **Step 1: Failing tests** (`runCmd` is a stub returning a preset boolean):
  - `labels any`: `matches({labels:['image','video']}, {labels:['video']})` → true; `labels_all` with one missing → false.
  - `files glob`: `{files:['**/*.tsx']}` with files `['web/a/b.tsx']` → true; `['b.ts']` → false.
  - `visit compare`: `{visit:'>=2'}` with visit 2 → true, 1 → false.
  - `all keys must match`: `{labels:['x'], outcome:'ready'}` with labels x and outcome changes → false.
  - `choose picks first match`: the spec's media example; facts with label `image` → `resolved.prompt === 'code_media'` (prompt name) and `resolved.agent.model === 'opus'`, `resolved.agent.effort === 'high'`; no labels → `prompt === 'code'`.
  - `next list`: `[{when:{outcome:'ready',labels:['risky']},go:'owner_review'},{when:{outcome:'ready'},go:'merge'},{else:'fix'}]` → `owner_review` / `merge` / `fix` for the three cases.
  - `max_visits`: `enter({fix:3},'fix',{max_visits:3}).exhausted === true`; `enter({fix:2},...)` → false and `visits.fix === 3`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (glob → RegExp: `**/` → `(.*/)?`, `**` → `.*`, `*` → `[^/]*`, `?` → `[^/]`). **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): routing decisions`.

### Task 4: Issue state and the state comment

**Files:** Create `factory/bin/state.mjs`; Test `factory/test/state.test.mjs`

**Interfaces:**
- Produces:
  - `IssueState` = `{ v: 1, issue: number, step: string, visits: Record<string,number>, sessions: Record<string,string>, outcomes: Record<string,{outcome:string, notes:string, at:string}>, path: string[], pr: number|null, branch: string, paused: boolean, blocked: string|null, running: {step:string, runId:string, startedAt:string}|null, gate: 'waiting'|null, untilRounds: Record<string,number> }`. `path` holds `"step:outcome"` entries in order.
  - `newState(issue: number, start: string, branch: string) -> IssueState`.
  - `encodeState(s: IssueState) -> string`: `"<!-- bot -->\n<!-- factory-state " + JSON + " -->\n**Factory:** step `<step>` · visit <n>"` plus ` · blocked: <reason>` when blocked.
  - `decodeState(body: string) -> { state: IssueState|null, error: string|null }`: `{state:null,error:null}` when the marker is absent; `{state:null, error:'unreadable'}` when the marker is present but the JSON does not parse or `v` is not 1.

- [ ] **Step 1: Failing tests:** round trip `decodeState(encodeState(s)).state` deep-equals `s`; body without marker → `{state:null,error:null}`; body `<!-- factory-state {not json -->` → `error === 'unreadable'`; encoded text contains `step `code` · visit 2` for a state at code with `visits.code = 2`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): issue state comment`.

### Task 5: GitHub tracker over `gh`

**Files:** Create `factory/bin/github.mjs`, `factory/test/fixtures/fake-tracker.mjs`; Test `factory/test/github.test.mjs`

**Interfaces:**
- Consumes: `encodeState`, `decodeState` (Task 4).
- Produces: `makeGithub({ repo, project, owner, tokenEnv, exec }) -> Tracker`, where `exec(args: string[], opts?: {input?: string}) -> Promise<{code:number, stdout:string, stderr:string}>` runs `gh` (default: spawn `gh` with `GH_TOKEN = process.env[tokenEnv]`). `Tracker` methods (all async):
  - `findIssues(pick: string) -> Issue[]` (`gh issue list --search <pick> --state open --json number,title,body,labels,createdAt --limit 200`); `Issue` = `{number, title, body, labels: string[], createdAt}`.
  - `getIssue(n) -> Issue & { comments: Comment[] }`; `Comment` = `{id, author, body, rocket: boolean}` (`gh api repos/<repo>/issues/<n>/comments --paginate`, `rocket` from `reactions.rocket > 0`).
  - `readState(n) -> { state, error, commentId|null }` (finds the comment with the marker).
  - `writeState(n, state, commentId|null) -> commentId` (PATCH when id given, else POST).
  - `comment(n, body) -> void`; `react(commentId, 'rocket') -> void`.
  - `ownerCommands(issue: Issue & {comments}) -> {commentId, name, text}[]`: comments by `owner` whose body starts with `/` and `!rocket`; `name` = first word (`/fix`), `text` = the rest.
  - `setLane(n, lane: string) -> void`: no-op without `project`; otherwise `gh project item-edit` on the Status field (ids looked up once with `gh project field-list` and cached).
  - `openPr({branch, base, title, body}) -> number`, `prForBranch(branch) -> number|null`, `prStatus(pr) -> {mergeable: boolean, checksGreen: boolean, state: 'OPEN'|'MERGED'|'CLOSED'}`, `mergePr(pr, method) -> void`.
- `fake-tracker.mjs` exports `makeFakeTracker(issues)` implementing the same methods in memory, recording every call in `.calls`.

- [ ] **Step 1: Failing tests** with a recording `exec`:
  - `ownerCommands ignores others and processed`: comments `[{author:'bot',body:'/pass'},{author:'me',body:'/fix the label',rocket:false},{author:'me',body:'/pass',rocket:true}]`, owner `me` → `[{name:'/fix', text:'the label', ...}]`.
  - `writeState patches existing`: `writeState(5, s, 99)` → recorded args start with `['api','-X','PATCH','repos/o/r/issues/comments/99']`.
  - `readState reports unreadable`: a comment body with a broken marker → `error === 'unreadable'`, `commentId` set.
  - `gh failure throws TrackerError`: exec returns code 1, stderr `API rate limit exceeded` → rejects with `err.name === 'TrackerError'` and the stderr in its message.
  - `no project, setLane is a no-op`: no exec call recorded.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): GitHub tracker over gh`.

### Task 6: Shell runs

**Files:** Create `factory/bin/runs.mjs`; Test `factory/test/runs.test.mjs`

**Interfaces:**
- Produces: `runCommand({ cmd: string, cwd: string, env?: object, timeoutMs: number, logFile: string, spawn? }) -> Promise<{ code: number|null, output: string, timedOut: boolean }>` (`sh -c cmd`, stdout+stderr appended to `logFile` and returned, process group killed on timeout); `runDir(home, repo, issue, step, n) -> string` = `<home>/<owner>__<name>/runs/<issue>/<step>-<n>`, created 0700.

- [ ] **Step 1: Failing tests:** `echo hi` → `code 0`, `output === 'hi\n'`, log file contains `hi`; `exit 3` → code 3; timeout via an injected `spawn` stub whose child never exits and a fake timer: `timedOut === true`, `code === null`, and the stub's `kill` was called. (Inject `setTimer` alongside `spawn`; no real waiting.)
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): shell runs with logs and timeout`.

### Task 7: MCP endpoint with run tokens

**Files:** Create `factory/bin/mcp.mjs`; Test `factory/test/mcp.test.mjs`

**Interfaces:**
- Produces: `startMcp({ port?: number, handlers, statusToken: string, statusJson: () => Snapshot }) -> Promise<{ url: string, port: number, close(): Promise<void>, issueToken(run: Run): string, revoke(token: string): void }>`. `url` = `http://127.0.0.1:<port>/mcp`. JSON-RPC 2.0 over POST, JSON responses (no SSE needed): `initialize` (protocolVersion echoed, `capabilities: {tools:{}}`, serverInfo `{name:'factory'}`), `notifications/initialized` (202, empty), `tools/list`, `tools/call`.
- `Run` = `{ runId, issue, step, outcomes: string[], reported: boolean }`.
- `handlers` = `{ getStep(run) -> object, status(run, {phase, text}) -> void, report(run, {outcome, notes}) -> void }`.
- Tools: `get_step` (no input; returns the handler's object as JSON text content), `status` (`phase` enum `reading|editing|testing|reviewing|waiting`, `text` string ≤ 200 chars), `report` (`outcome` string, `notes` string). `report` with an outcome not in `run.outcomes` (plus `waiting`, reserved for plan 3, rejected for now) → tool result `isError: true` text `"outcome '<x>' is not allowed here; allowed: a, b"`; a second `report` → `isError` `"already reported"`.
- Missing or unknown bearer token → HTTP 401.
- Also `GET /status` → `200` with `statusJson()` when the bearer is the engine's `statusToken` (both passed to `startMcp({ ..., statusToken, statusJson })`), else 401. Task 10's `factory status` uses it.

- [ ] **Step 1: Failing tests** (real server on port 0, real `fetch`): initialize returns `serverInfo.name === 'factory'`; `tools/list` names are `['get_step','status','report']`; no token → 401; report `changes` when allowed `['ready']` → `isError` with the exact text; valid report calls `handlers.report` once and a second gets `already reported`; revoked token → 401.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): MCP endpoint with run tokens`.

### Task 8: Agent adapters

**Files:** Create `factory/bin/agents.mjs`, `factory/test/fixtures/fake-agent.mjs`; Test `factory/test/agents.test.mjs`

**Interfaces:**
- Produces: `buildRun(profile: AgentProfile, { prompt, sessionId|null, mcpUrl, token, effort?, model?, mcpConfigFile }) -> { argv: string[], env: Record<string,string> }` and `parseResult(profile, stdout: string) -> { sessionId: string|null, costUsd: number|null }`. `AgentProfile` = `{ cli?: 'claude'|'codex', command?: string[], model?, effort?, args?: string[] }`.
- Every run's env: the engine's env minus `GH_TOKEN`, `GITHUB_TOKEN` and `tracker.token_env`, plus `FACTORY_MCP_URL`, `FACTORY_RUN_TOKEN`.
- `fake-agent.mjs`: reads the two env vars, calls `get_step`, `status` once, then `report` with the outcome given as `argv[2]` (or exits without reporting when `argv[2] === 'none'`), prints `{"session_id":"fake-1"}`.

- [ ] **Step 1: Verify the CLI flags** and write them into a comment at the top of `agents.mjs`: `claude --help` (`-p`, `--output-format json`, `--model`, `--effort`, `--resume`, `--mcp-config`, `--strict-mcp-config`, and the flags that start a run without user settings, plugins, hooks and memory, and that disable the agent/task and Workflow tools); `codex exec --help` (`--json`, `-m`, `-c model_reasoning_effort=...`, `-c mcp_servers.factory...` for an HTTP MCP server with a bearer header, `exec resume <id>`). Where a flag is missing, note the fallback used.
- [ ] **Step 2: Failing tests:**
  - `claude argv`: profile `{cli:'claude', model:'opus', effort:'high'}` with sessionId `s1` → argv starts `['claude','-p']`, contains `'--output-format','json'`, `'--model','opus'`, `'--effort','high'`, `'--resume','s1'`, `'--mcp-config'`, `'--strict-mcp-config'`.
  - `codex argv`: `{cli:'codex'}` with sessionId `t9` → argv starts `['codex','exec','resume','t9']` and contains `'--json'`.
  - `command template`: `{command:['node','fake.mjs','{{prompt}}']}` → argv `['node','fake.mjs','<the prompt>']`.
  - `no GitHub token leaks`: with `GH_TOKEN` and `FACTORY_BOT_TOKEN` set and `tokenEnv:'FACTORY_BOT_TOKEN'`, neither key is in `env`; `FACTORY_RUN_TOKEN` is.
  - `parseResult claude`: `'{"session_id":"abc","total_cost_usd":0.12}'` → `{sessionId:'abc', costUsd:0.12}`; codex JSONL with a `thread.started` event carrying `thread_id` → that id.
- [ ] **Step 3: Run** → FAIL. **Step 4: Implement.** **Step 5: Run** → PASS. **Step 6: Commit** `feat(factory): Claude, Codex and command agent adapters`.

### Task 9: The engine loop

**Files:** Create `factory/bin/engine.mjs`; Test `factory/test/engine.test.mjs`

**Interfaces:**
- Consumes: everything above.
- Produces: `createEngine({ config, tracker, home, startMcp, runCommand, spawnAgent, now, log }) -> Engine` with `tick() -> Promise<void>`, `start() -> Promise<{mcpUrl}>`, `stop() -> Promise<void>`, `pause(on: boolean)`, `snapshot() -> Snapshot`. `spawnAgent(argv, {cwd, env}) -> { done: Promise<{code, stdout}>, kill() }`. `Snapshot` = `{ paused, issues: [{number, title, step, visit, running: boolean, blocked: string|null, waiting: string|null, agent: string|null, startedAt: string|null, lastStatus: {phase,text,at}|null}], seats: {agents, busy}, events: {at, issue, text}[] }` (events newest first, last 200), the contract plan 2's UI reads.
- One `tick()`:
  1. For every issue with a state comment: read it; `error:'unreadable'` → comment once `"Factory: the state comment is unreadable; fix or delete it to resume."`, mark it blocked in memory, skip. Apply owner commands in comment order (`/hold` pause, `/resume` unpause, `/pass` approve a waiting gate, `/answer`, `/unblock` move a `wait` step on, `/fix <text>` → `commands['/fix']`, `/redesign` → `commands['/redesign']`), react 🚀, write state.
  2. Restart rule: a state with `running` and no live run in this process re-enters that step (counts a visit).
  3. Pull: while busy agent seats < `seats.agents` and in-flight (not waiting, not done) < `seats.issues`, take the next issue from `findIssues(pick)` in `order` without a state comment, create its state at `start`, write it.
  4. Advance every non-running, non-waiting issue: resolve its step (`resolveStep`), enter it (`enter`; `exhausted` routes at once), then run it by kind: `run` → `runCommand` (pass/fail); agent → render the step's prompt with `{issue, branch, worktree, pr, steps, command, until}`, issue a token, `spawnAgent`; on exit, outcome = the reported one, else `failed`; store the session id per agent name; `until` → after each agent pass run `check` (exit 0 → `met`, else resume with `until.output` until `max` → `exhausted`); `wait` → waiting until its command; `pr_open` → `openPr`; `pr_merge` → `approve: human` waits for `/pass`, `auto` merges when every `require` holds (else stays queued and re-checks next tick), `agent` runs `reviewer` with `prompt` (`ready` → merge); conflict → `conflict`.
  5. Route: `nextStep`; unmapped `failed` → `blocked: 'failed at <step>'` + comment; `done` → final comment, lane, state kept. Every step change: `path` entry, `setLane` from `tracker.lanes`, an event, `writeState`.
  A `TrackerError` anywhere aborts the rest of that tick (logged as an event); runs already started keep going; nothing is started twice because an issue's `running` is written before its process starts.
- Waiting issues hold no seat and don't count toward `seats.issues`.

- [ ] **Step 1: Failing tests** (fake tracker, fake agent through the `command` adapter, `runCommand` and `now` injected, real `startMcp`, ticks driven by awaiting `engine.tick()` and each run's `done`):
  - `happy path`: workflow `design(agent) -> code(agent) -> self_qa(run pass) -> review(agent ready) -> merge(pr_merge auto) -> done`; after enough ticks the issue's `path` deep-equals `['design:designed','code:done','self_qa:pass','review:ready','merge:merged']` and `tracker.calls` includes `mergePr`.
  - `fix loop bounded`: review always `changes`, `fix.max_visits: 2` → the issue reaches `finisher` and `path` has two `fix:done` entries.
  - `choose by label`: issue labelled `image` → the code run's argv used profile `media`.
  - `until loop`: check fails twice then passes → `until:met` with `untilRounds` 3; with `max: 2` and always failing → `exhausted`.
  - `no report = failed`: fake agent `none` → outcome `failed`; unmapped → `blocked` and a comment posted.
  - `human gate waits without a seat`: issue at `merge` with `approve: human` → `snapshot().seats.busy` excludes it and another queued issue is pulled; owner comment `/pass` → merged, comment gets 🚀.
  - `restart re-enters`: a state comment with `running: {step:'code'}` and `visits.code: 1` → the next tick starts `code` again with `visits.code === 2`.
  - `unreadable state`: broken marker → one comment posted, issue not advanced, no `writeState` call for it.
  - `tracker failure mid-tick`: `findIssues` throws `TrackerError` once → no run started that tick, an event logged, the next tick pulls normally.
  - `bot commands ignored`: `/pass` from the bot account does nothing.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. **Step 5: Commit** `feat(factory): engine loop`.

### Task 10: The CLI, `factory init` and the starter workflow

**Files:** Create `factory/bin/factory.mjs`, `factory/templates/factory.yml`; Test `factory/test/cli.test.mjs`

**Interfaces:**
- Consumes: `loadConfig`, `stepGraph`, `createEngine`, `makeGithub`, `startMcp`, `runCommand`.
- Produces the commands (`FACTORY_HOME` default `~/.factory`; per repo dir `<home>/<owner>__<name>/`, `engine.json` = `{pid, mcpUrl, statusToken, startedAt, config}`, mode 0600):
  - `factory init [--force]`: copies `templates/factory.yml` to `./factory.yml`, filling `tracker.repo` from `gh repo view --json nameWithOwner` and `tracker.owner` from `gh api user --jq .login`; refuses to overwrite without `--force`.
  - `factory validate [file]`: prints `stepGraph` and exits 0, or prints each error and exits 1.
  - `factory run [file]`: foreground engine; ticks every `poll`; SIGINT/SIGTERM → `stop()`.
  - `factory start [file]` and `factory` with no args: validate, refuse if `engine.json`'s pid is alive (`"factory is already running (pid N)"`, exit 1), replace a stale one, spawn `factory run` detached with logs to `<repo dir>/engine.log`, print the pid. (Plan 2 adds opening the UI.)
  - `factory stop`: SIGTERM the pid, remove `engine.json`. `factory status [--json]`: the engine's snapshot via a `GET /status` on the MCP server's port (same 127.0.0.1 server, token from `engine.json`), or `"not running"`.
  - `factory report <outcome> [--notes text]`: calls `report` over MCP using `FACTORY_MCP_URL`/`FACTORY_RUN_TOKEN`.
- `templates/factory.yml`: the spec's draft lifecycle using `pr_open`/`pr_merge (approve: human)`, `code` followed by `commit` and `open_pr` engine steps, agent profiles `designer` (claude opus), `coder` (claude sonnet), `reviewer` (codex), `media` (claude opus, effort high), the `choose` media branch on `code`, `commands` for `/fix`, `/redesign`, `/hold`, `/resume`, and `prompts:` with full text for `bootstrap`, `design`, `code`, `code_media`, `fix`, `review`, `merge_review`, `finisher`. `bootstrap` states the worker rules: call `get_step` first; do only that step; call `status` at every change of activity and at least every 60s; never run `git commit`, `git push`, `gh` or the full test suite (targeted tests while coding are fine); stage the files you changed with `git add <files>`; put any assumption in the report notes; ask only product questions (plan 3 adds the `ask` tool; until then write the question in the notes and report `blocked`); call `report` exactly once, then stop.

- [ ] **Step 1: Failing tests** (spawn the CLI with `process.execPath` and a temp `FACTORY_HOME`; `gh` replaced by a stub script first on `PATH`): `validate` on the template exits 0 and prints a line starting `design -> `; `validate` on a broken file exits 1 with `has no next`; `init` twice → second exits 1 with `factory.yml exists`; `start` with `engine.json` holding the test runner's own pid → exit 1 `already running`; with a dead pid → replaced; `status` with nothing running prints `not running`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Manual end-to-end** on a throwaway repo (`gh repo create factory-sandbox --private`, one issue labelled `approved`): `factory init`, set `tracker.token_env`, `factory start`, watch `factory status` until the issue's PR opens and waits at `merge`; comment `/pass` from the owner account; confirm it merges and the state comment shows `done`. Record what happened in the PR description.
- [ ] **Step 6: Commit** `feat(factory): CLI and starter workflow with every prompt`.

### Task 11: Skill and `/factory` mod

**Files:** Create `factory/skills/factory-step/SKILL.md`, `factory/hooks/hooks.json`, `factory/hooks/register.tsx`, `factory/README.md`; Test `factory/test/mod.test.tsx` (same harness as `token-accounting-statement/test/pane.test.tsx`)

**Interfaces:**
- Consumes: `factory status --json`, `factory start|stop`.
- Produces: `/factory [start|stop|status]` (no argument = status) running `node ${plugin.root}/bin/factory.mjs ...` with `$.process.run`; a status line `Factory: <busy>/<agents> agents · <inFlight> in flight · <waiting> waiting` refreshed on `session.start` and after each `/factory` call, or `Factory: not running`.
- `SKILL.md`: the same worker rules as `prompts.bootstrap`, saying the YAML's `bootstrap` is the source and wins on conflict.

- [ ] **Step 1: Failing test:** with `$.process.run` stubbed to return a snapshot JSON (`seats: {agents: 9, busy: 3}`, two in flight, one waiting), the status line equals `Factory: 3/9 agents · 2 in flight · 1 waiting`; with exit code 1, `Factory: not running`.
- [ ] **Step 2: Run** `claude plugin test factory` → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; `claude plugin validate factory` passes.
- [ ] **Step 5: Commit** `feat(factory): factory-step skill and /factory mod`.

---

## Self-review notes

- Spec sections covered here: YAML (Tasks 1, 3, 10), every prompt in the YAML (1, 10), state comment and restart rule (4, 9), tracker adapter (5), command trust and owner-only commands (5, 9), agent runs headless with resume and clean profile (8), MCP `get_step`/`status`/`report` (7), models code and the engine commits/pushes/opens PRs (10's template, 9's `pr_open`/`pr_merge`), branching `when`/`choose`/`next` lists and `until` (3, 9), waiting = queued without a seat (9), PR merge approve modes (9), CLI and hands-off `factory` (10), skill and mod (11).
- Deferred on purpose (plans 2 and 3): web UI and `factory open`; `monitor`; `ask`/`answers:`; live stream and `permissions:`; `parallel:`/rectify loop/`stuck`; per-kind and per-step seat limits; sub-issues; quiet flag; board-drag following; `schedules:` (validated in Task 1, run in plan 3).
