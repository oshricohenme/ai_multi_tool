# Software factory engine: design

Status: draft for owner approval, 2026-12-17. Working name: **factory**.

## Why

The owner's intent in one line: **launch the factory CLI and let it go to work.**


Today an AI agent runs the software factory: it picks issues, launches sessions, decides
what each one does next, moves board cards, merges, and routes owner comments. Almost all of
that is fixed rules, yet it costs model tokens on every check (Opus coordinator every 30
minutes in `~/.claude/skills/software-factory`). The engine takes orchestration away from AI.
A YAML file defines the steps and prompts. A program reads it, keeps state, runs commands,
starts headless coding-agent runs, and tells each agent exactly what to do next. Models are
spent only on the work itself: design, code, review, fixes.

Prior art in the owner's setup: `~/.claude/skills/oshri-soft-factory` already has token-free
pieces (`dispatch.sh`, `router.sh`). The engine generalizes them into one configurable program.

## Goals

- One YAML file per repo describes the whole factory: where issues come from, agent profiles,
  steps, prompts, routing between steps, limits, owner commands.
- Deterministic orchestration: the next step is always a lookup, never a model's judgment.
- Works with many coding agents: Claude Code, Codex, Qwen Code, Command Code, and any other
  CLI through a raw command template.
- State lives in the issue tracker (GitHub Issues first), so the owner sees everything on the
  board and the engine can be killed and restarted at any time without losing work.
- A local web UI, started by the same CLI, shows the board, the runs and their logs, and lets the
  owner act on gates.
- Ships as a Claude Code plugin in this repo: a mod (slash command, status line), an MCP server,
  and a skill.

## Non-goals (v1)

- Other trackers (Linear, Jira). The tracker sits behind an adapter so they can be added; only
  GitHub is built.
- Running on a remote or always-on machine. This Mac only.
- Interactive agent sessions. All agent runs are headless.
- A visual YAML editor. The YAML is edited as text; the web UI shows it read-only.
- Model-written routing, summaries, or "smart" coordination of any kind.

## Anti-goals (failure even if it works)

- The engine calls a model to decide anything.
- State that matters exists only on this machine (a restart or a wiped cache loses work).
- An agent can move its issue to a step the YAML does not allow.
- The engine merges, closes or deletes anything without a step in the YAML that says so.

## Decided by the owner (2026-12-17)

| Decision | Choice |
|---|---|
| Source of truth | The user's issue tracker. GitHub Issues first; adapter for Linear etc. later |
| Agent runs | Headless (`claude -p`, `codex exec`, `qwen -p`, ...) |
| Where it runs | This Mac |
| Packaging | Part of this repo as a Claude Code plugin with a mod, started by a command |
| Engine shape | A long-running CLI process that also serves a local web UI |
| Agent contract | An MCP server the engine serves, plus a skill that tells agents how to use it |
| Model use | Models are used almost entirely for coding: design, code, fixes and review. Every mechanical step (worktree, commit, push, opening the PR, tests, merging the base in, comments, labels, board moves, monitoring, merging) is a command the engine runs |
| Agent status | Agents must report status over MCP regularly; the UI shows it live |
| Questions | Agents ask the engine through an `ask` MCP tool (answered by YAML rules or the owner, then resumed); Claude Code also runs on a live two-way stream so owner messages and permission prompts reach a running agent |
| Monitoring | When an agent needs something watched (CI, a deploy, a long test run, a PR state), the skill makes it hand the watch to the engine over MCP instead of polling itself. The engine starts the shell script, keeps its state, and brings the agent back with the result |
| Command trust | The engine and all agents act through a separate bot account or GitHub App. Owner commands count only when the owner's own account posts them |
| v1 scope | A standalone engine shipped with the draft YAML. It does not replace `dispatch.sh` / `router.sh` / `automerge.sh` on live repos yet; cutover is later work |
| Where it lives | This repo, same marketplace as Token Accounting Statement, on a new branch |
| Engines | One engine per repo (its own pid/port/token file, seat limits per repo). A shared limit across repos is later work |
| Board moves | The engine writes lanes, and follows two manual moves: a card dragged to Backlog pauses the issue (as `/hold`), dragged to the pick lane restarts it at its current step. Any other manual move is overwritten on the next poll |
| Agent CLIs in v1 | Claude Code and Codex fully (start, resume, MCP config, cost). Qwen Code, Command Code and others run through the raw `command:` template: no resume, and MCP only if their CLI takes a config flag |

## Approaches considered

1. **Long-running engine process (chosen).** `factory run` keeps a loop, an HTTP MCP endpoint
   and the web UI in one process. Survives the Claude Code window closing. Cost: a background
   process to look after (pid file, logs, resume from tracker after a crash).
2. **Periodic tick (launchd every minute, no process).** Most robust, but steps advance only
   once a minute and it drops the MCP server.
3. **Engine inside the cockpit Claude Code session's mod.** Least code, but closing the window
   stops the factory.

The owner picked 1, with the web UI served by the same process.

## The factory is in charge

Owner rule 2026-12-17: the factory runs and coordinates everything; coding agents are workers that
do exactly the step they are given and nothing else.

- **Agents never choose what happens next.** They can only call `get_step`, `status`, `monitor`,
  `ask` and `report`. The engine picks the issue, step, agent, model, effort, prompt, tools and
  time limit, and routes on the reported outcome.
- **Agents never touch GitHub.** All tracker and PR work is the engine's, so agent runs get no
  `GH_TOKEN`, and `permissions:` deny `git commit`, `git push` and `gh` by default.
- **Agents never orchestrate.** Runs start from a clean profile: only the engine's MCP server and the
  `factory-step` skill; no other MCP servers, plugins, hooks or user memory; subagent and workflow
  tools disabled (Claude Code's agent/task tools, the Workflow tool). This also keeps each run's
  context small. Exact flags per CLI are the builder's to verify.
- **Every run is bounded.** A step timeout, a kill from the engine (`/hold`, Pause, `factory stop`),
  and outcome `failed` if the process exits without a valid `report`.
- **The engine can steer a running agent** (Claude Code live stream): it pushes owner messages and
  answers into the running session.

## Parallel work

Owner rule 2026-12-17: the factory runs tasks in parallel.

- **Across issues:** up to `seats.agents` agent runs at once, plus any number of command steps and
  monitors. Limits can also be set per agent kind (`seats: { agents: 9, claude: 6, codex: 3 }`)
  and per step (`review: { max_parallel: 3, ... }`); an issue over a limit waits in that step's
  queue.
- **Within one issue:** a `parallel:` step runs several steps at once and joins them:

```yaml
checks:
  parallel:
    tests:    { run: "npm test -- --changed" }
    lint:     { run: "npm run lint" }
    security: { agent: reviewer, prompt: security_review, outcomes: [ok, findings] }
    ux:       { agent: reviewer, prompt: review, outcomes: [ready, changes] }
  join: all                       # rectify loop until every branch passes
  max_rounds: 10                  # optional safety cap; omit to loop until it passes
  next: { passed: merge, stuck: finisher, exhausted: finisher }
```

  **Join all is a rectify loop until everything passes** (owner rule 2026-12-17). When every branch has
  finished, the engine checks each against its pass outcomes (`pass` for a command; for an agent,
  the first outcome in its `outcomes` list, or a `pass:` list on the branch). All passed: outcome
  `passed`. Otherwise the issue goes back to **the step that ran before the `parallel:`** (here
  the step that wrote the code), resuming that agent's session, and its prompt gets every branch's
  outcome, notes and output tail, so it fixes all findings in one pass. When that step reports
  again, the whole `parallel:` runs again (all branches, since the code changed), and the loop
  repeats until every branch passes. Two guards, both deterministic: `stuck` when a round fails
  with exactly the same failing branches and the same findings as the round before (no progress),
  and, only if the owner sets `max_rounds`, `exhausted` after that many rounds. Each round shows
  on the board and in the issue's path (`checks → rectify 3`). If the step before was not an agent
  step (a command), the owner must name the rectify step with `rectify: <step>`; `validate`
  enforces it.

  Branches share the issue's worktree, so `validate` allows at most one branch per `parallel:`
  that may edit files; the rest are read-only (tests, lint, reviews). Each agent branch takes its
  own seat.

### Splitting one issue into parallel sub-issues

Owner decision 2026-12-17. A design step may report outcome `split` with a list of sub-tasks in
its notes (title, body, acceptance criteria each; the `design` prompt says the format). The engine:
1. creates one child issue per sub-task in the tracker, linked to the parent (GitHub sub-issues),
   labelled so the tracker query picks them up first;
2. parks the parent in a `join_children` step; each child runs the full workflow in its own
   worktree and branch, in parallel, under the normal seat limits;
3. moves the parent on (`next: { children_done: ... }`) once every child has reached `done`;
   a child that ends blocked or `stuck` leaves the parent waiting in its queue, shown on the board.
Children may not split again in v1.

## Running hands-off

Owner intent 2026-12-17: start it once and walk away.

- `factory` with no arguments, in a repo with `factory.yml`, validates the YAML, starts the engine
  in the background, opens the web UI, and returns. It keeps working until `factory stop`.
- **Waiting means queued at that step, never a stop.** Owner rule 2026-12-17. Every step has its
  own queue. An issue that waits (a `human` merge, a question no `answers:` rule matches, a
  permission prompt no rule covers, a monitor, a free seat) sits in that step's queue, holds no
  agent seat, and does not count toward `seats.issues`. Every other issue and every other step
  keeps moving, and the engine keeps pulling new issues into free seats. A queue is served oldest
  first when what it waits for arrives. Nothing in the engine waits globally except `factory stop`
  and the owner's Pause button.
- The skill tells agents to ask only about product decisions. For anything else they decide, keep
  going, and list the assumption in their `report` notes, which the engine posts on the PR.
- The shipped `factory.yml` allows edits and shell commands inside the issue's worktree through
  its `permissions:` rules, so routine permission prompts never reach the owner.
- Crashes, sleep and restarts: `factory` picks up from the tracker's state comments. (A launchd
  job to restart it at login is later work.)

## Components

All in a new plugin directory `factory/` next to `token-accounting-statement/`, following its
shape (Node `.mjs` in `bin/`, mod in `hooks/register.tsx`, local server on 127.0.0.1 with a
random token):

| Part | What it does |
|---|---|
| `bin/factory.mjs` (the engine CLI) | Loads and validates the YAML, runs the loop, starts runs, serves MCP and the web UI |
| Tracker adapter (GitHub) | The only code that talks to the tracker (`gh` CLI or REST) |
| Agent adapters | Know how to start, resume and read the result of each CLI |
| MCP endpoint | `/mcp` on the engine's local server, used by every headless run |
| Skill `factory-step` | Teaches an agent: call `get_step`, write code, report status regularly, hand any waiting to `monitor`, leave commits, pushes, PRs and test suites to the engine, call `report`, stop |
| Web UI | Pages served by the engine (see below) |
| Mod | `/factory start | stop | status | open`, a status line with the live counts |

## CLI

- `factory run [factory.yml]`: starts the engine in the foreground (logs to stdout and a file).
- `factory start [factory.yml]`: same, detached; writes a pid/port/token file; prints the UI URL.
- `factory init`: writes a starter `factory.yml` (the draft lifecycle, agent profiles, and every
  shipped prompt in full under `prompts:`).
- `factory stop`, `factory status` (counts per step, active runs), `factory open` (UI in browser).
- `factory validate [factory.yml]`: checks the YAML and prints the step graph; exits non-zero on errors.
- `factory report <outcome> [--notes ...]` and `factory monitor <script> [--until ...]`: fallback
  for an agent CLI without MCP support; uses the run token from its environment.

The mod's `/factory` commands call these. Default config path: `./factory.yml` in the repo root.

## The YAML

Draft, built on the owner's current issue lifecycle. Field names may change during the build;
the semantics below may not.

```yaml
name: issue-lifecycle
tracker:
  kind: github
  repo: owner/name
  project: 7                      # optional GitHub Project number; lanes map to its Status field
  pick: "label:approved -label:blocked"
  order: [priority, oldest]
  lanes:                          # step -> tracker status, so the board shows where work is
    design: Building
    review: In PR
    merge: Final QA

seats: { agents: 9, issues: 18 }  # max concurrent agent runs / issues in flight
worktree: { root: ../wt, branch: "issue-{{issue.number}}", base: main }

agents:
  designer: { cli: claude, model: opus,   args: ["--permission-mode", "acceptEdits"] }
  coder:    { cli: claude, model: sonnet }
  reviewer: { cli: codex }
  other:    { command: ["mytool", "--prompt", "{{prompt}}"] }   # any CLI

start: setup
steps:
  setup:  { run: "git worktree add {{worktree}} -b {{branch}} origin/main", next: design }
  design:
    agent: designer
    session: new
    prompt: design                # an entry under prompts: below
    outcomes: [designed, blocked, already_done]
    next: { designed: code, blocked: wait_owner, already_done: done }
  code:
    agent: coder
    prompt: code
    outcomes: [pr_opened]
    check: "gh pr view {{branch}} --json number"   # outcome accepted only if this exits 0
    next: self_qa
  self_qa: { run: "npm test -- --changed", timeout: 20m, next: { pass: review, fail: fix } }
  fix:
    agent: coder
    session: continue
    prompt: "Tests failed:\n{{steps.self_qa.output | tail 80}}"
    max_visits: 3
    next: { done: self_qa, exhausted: finisher }
  review:
    agent: reviewer
    session: new
    outcomes: [ready, changes]
    max_visits: 3
    next: { ready: merge, changes: fix, exhausted: finisher }
  wait_owner: { wait: { command: [/answer, /unblock] }, next: design }
  merge:
    pr_merge: { approve: human, method: squash, require: [checks_green, mergeable] }
    next: { merged: done, changes: fix, conflict: update_base }

commands:                         # owner comments on the issue
  /fix:      { goto: fix, prompt: "Owner asked: {{command.text}}. Do only that." }
  /redesign: { goto: design }
  /hold:     { pause: true }
  /pass:     { approve_gate: true }

prompts:                          # every prompt the factory uses, shipped ones included
  bootstrap: "Use the factory-step skill. Call get_step, do only that step, report, stop."
  design: |
    You are designing issue #{{issue.number}}: {{issue.title}}.
    ...full text written out by factory init...
  code: |
    ...
  review: { file: prompts/review.md }   # allowed, still declared here
  # fix, merge_review, finisher, security_review: written out the same way

schedules:                        # plain commands on a timer, not tied to an issue
  - { every: 5m, run: "scripts/drop-stale-test-dbs.sh" }
```

### Step kinds

- **agent**: a headless run of an `agents:` profile in the issue's worktree.
  - `session: new` (default) starts fresh; `continue` resumes the last session of the same
    agent on this issue (`claude -p --resume <id>`, `codex exec resume <id>`). If the CLI cannot
    resume, the step starts fresh with the prior step outputs in its prompt.
  - `outcomes`: the only values the agent may report. Default `[done]`.
  - `check`: optional command; a reported outcome is accepted only when it exits 0. Otherwise
    the outcome becomes `failed`.
  - Exit without a valid report, crash or `timeout` (default 60m) gives outcome `failed`.
- **run**: a shell command in the worktree. Exit 0 gives `pass`, anything else `fail`.
  Output is kept and available to later prompts.
- **wait**: parks the issue until a listed owner command arrives as an issue comment.
- **gate: owner**: before the step's `run`, the issue waits for `/pass` (comment or web UI button).
- **Built-in PR steps**, run by the engine with `gh` (no model unless asked):
  - `pr_open: { title, body_from: <step>, draft: false }` opens the PR for the issue's branch.
  - `pr_merge: { approve, method, require, delete_branch, reviewer, prompt }` merges it. Owner
    decision 2026-12-17, `approve` takes one of:
    - `auto`: merge as soon as every `require` holds (`checks_green`, `mergeable`,
      `review_ready` = the latest review step reported `ready`);
    - `human`: wait for the owner's `/pass` (web UI button or comment), then merge;
    - `agent`: a fresh agent (`reviewer` profile) reviews the PR with the built-in
      `merge_review` prompt (or `prompt` to override); `ready` merges, `changes` routes on.
    Outcomes: `merged`, `changes`, `conflict` (base moved; route it to a base-update step).
    The shipped `factory.yml` uses `approve: human`.
- **Every prompt lives in the YAML.** Owner rule 2026-12-17: the engine has no hidden prompts.
  `factory.yml` has a `prompts:` section holding the full text of every prompt the factory uses,
  the ones it ships included: `design`, `code`, `fix`, `review`, `merge_review`, `finisher`,
  `security_review`, and `bootstrap`: the starting prompt of every agent run, which carries the
  worker rules the `factory-step` skill states (report status, hand waits to `monitor`, ask through
  `ask`, no commits, pushes or `gh`), so CLIs that don't load skills get them too and the owner can
  edit them. A step's
  `prompt:` names an entry there (`prompt: review`) or gives text inline. An entry may be
  `{ file: prompts/review.md }` when the owner prefers a file, but it is still declared in the YAML.
  `factory init` writes a starter `factory.yml` with every shipped prompt written out in full, so
  the owner reads and edits them in one place; the engine refuses to run a step whose prompt is not
  declared.

### Branching and loops

Owner rule 2026-12-17: the YAML branches on the work itself ("if it's image or video, use this model
at this effort with this prompt") and can iterate until a goal is met. Every condition is
evaluated by the engine from data, never by a model.

**Conditions** (`when:`), all listed keys must match:

| Key | True when |
|---|---|
| `labels: [image, video]` / `labels_all: [...]` | the issue has any / all of these labels |
| `title: <regex>`, `body: <regex>` | the issue's title / body matches |
| `files: ["**/*.png", "assets/**"]` | a file changed on the branch so far matches a glob |
| `outcome: ready` | the step's reported outcome is this |
| `visit: ">=2"` | this step's visit count compares so |
| `output: <regex>` | the last `run` step's output matches |
| `cmd: "<shell>"` | the command exits 0 (the escape hatch for anything else) |

**Choosing the agent, model, effort and prompt** (`choose:`, first match wins, `else` last):

```yaml
code:
  choose:
    - when: { labels: [image, video] }
      agent: { cli: claude, model: opus, effort: high }
      prompt: prompts/code-media.md
    - when: { files: ["**/*.tsx", "**/*.css"] }
      agent: coder
      effort: medium
      prompt: prompts/code-ui.md
    - else: { agent: coder, prompt: prompts/code.md }
  outcomes: [done]
  next: commit
```

`effort` (low, medium, high, xhigh, max) maps to each CLI's own setting in its agent adapter.
Any field of a step (`agent`, `model`, `effort`, `prompt`, `timeout`, `session`) can sit inside a
`choose` branch.

**Conditional routing:** `next` may also be a list of `{ when, go }` checked in order, e.g.
`[{ when: { outcome: ready, labels: [risky] }, go: owner_review }, { when: { outcome: ready }, go: merge }, { else: fix }]`.

**Iterate until a goal is met** (`until:`):

```yaml
polish_media:
  agent: { cli: claude, model: opus, effort: high }
  session: continue
  prompt: "Not there yet. The check said:\n{{until.output | tail 40}}\nKeep going."
  until:
    check: "scripts/check-render.sh {{worktree}}"   # engine runs it after every pass
    max: 6                                           # passes before giving up
  next: { met: commit, exhausted: finisher }
```

After each agent pass the engine runs `check`. Exit 0 ends the loop with outcome `met`; otherwise
the agent is resumed with the check's output in its prompt, until `max` passes give
`exhausted`. A check is any command (tests, a Lighthouse score, an image diff, a size limit). If
a goal needs judgment, the check can call a model the owner picks, such as the local Qwen on
Splash; that is the owner's choice in their YAML, the engine itself never does.

`validate` fails on a `choose` without `else`, a `next` list without `else`, an `until`
without `max`, or an unknown condition key.

### Routing rules

- `next` is either one step name or a map from outcome to step. `done` is the terminal step.
- Every outcome a step can produce must be mapped, or `validate` fails. `failed` with no
  mapping parks the issue as blocked for the owner, with the run's log linked.
- `max_visits` counts entries into a step for this issue. Entering it once more produces the
  outcome `exhausted` instead of running it.
- Templates: `{{issue.number|title|body|url}}`, `{{issue.comments}}`, `{{branch}}`,
  `{{worktree}}`, `{{pr}}`, `{{steps.<name>.outcome|notes|output}}`, `{{command.text}}`, filters
  `tail N`, `head N`. Prompt values ending in `.md` are files relative to the YAML.

## How a run works

1. The engine picks the issue's current step, renders its prompt, and starts the agent CLI
   headless in the worktree. It gives the run a one-time **run token** and the MCP address in
   the environment and in a per-run MCP config (`--mcp-config` for Claude, the equivalent for
   others).
2. The starting prompt is short: "Use the factory-step skill." The skill tells the agent to call
   `get_step` (returns the rendered prompt, issue context, prior outputs, allowed outcomes),
   do the work, call `status(phase, text)` regularly while working (owner rule 2026-12-17: the
   skill makes this mandatory), call `report(outcome, notes)` once, and stop.
3. The run token identifies the issue and step, so `get_step` takes no arguments and `report`
   cannot be sent for another issue. A second `report` is rejected.
4. When the process exits, the engine applies `check`, records the outcome, and routes.
5. Logs go to `~/.factory/runs/<repo>/<issue>/<step>-<n>/` (stdout, stderr, the rendered prompt).
   Where the CLI reports token use or cost (e.g. `claude -p --output-format json`), the engine
   keeps it and the UI shows it per run.

MCP tools in v1: `get_step`, `status`, `monitor`, `ask`, `report`. Nothing else until a workflow needs it.

**Status reports.** `status(phase, text)`: `phase` is one of reading, editing, testing, reviewing,
waiting; `text` is one line ("Running 6 targeted tests in test/lanes.test.mjs"). The skill tells
the agent to send one at every change of activity and at least every 60s. The engine keeps them
with the run, shows the latest per agent, and flags a run **quiet** after 2 minutes without one
(configurable). Quiet is shown, not acted on; the step `timeout` still ends a stuck run.

## Models code; the engine does everything else

Owner rule 2026-12-17: the LLM is used primarily and almost entirely for coding. Agent steps are
limited to work on code: design, code, fix, finisher and review. Anything a command can do is a
`run` step or engine action, never an agent's job:

- worktree setup and cleanup, branch creation;
- `git commit` and `git push`: the agent stages the files it changed (`git add <files>`, part of
  coding: it knows which files are the issue's), the engine commits with
  `<issue title> (#<n>)` and pushes;
- opening the PR: the engine runs `gh pr create`, using the agent's `report` notes as the body;
- tests, lint, type checks (`self_qa`), merging the base branch in;
- issue and PR comments (the engine posts what the agent put in its notes), labels, board moves;
- waiting and watching (monitors, below), merging.

So in the draft YAML, `code` reports `done` and is followed by engine steps
`commit: { run: "git commit -m '{{issue.title}} (#{{issue.number}})' && git push -u origin {{branch}}" }`
and `open_pr: { run: "gh pr create --fill-first --body-file {{steps.code.notes_file}}" }`
before `self_qa`. The skill tells agents not to run git commit/push, gh, or test suites
themselves, except the few targeted tests they need while coding.

## Questions and answers between the engine and agents

Owner decision 2026-12-17: an `ask` tool for every agent, plus a live two-way stream for Claude Code.

**`ask` (every CLI with MCP).** The skill tells agents to put every question to the engine with
`ask({ question, options?, why })`, never their built-in question prompt (nobody answers it in a
headless run).
1. The engine first checks the YAML's `answers:` list: entries of `{ when, match: <regex on the
   question>, answer }`. A match is answered at once and the call returns the answer.
2. Otherwise the question goes to the owner: shown in the web UI (Waiting on you lane, issue panel,
   with the options as buttons) and posted on the issue. The agent calls `report("waiting")` and
   exits, freeing its seat, as with monitors.
3. The owner answers in the web UI or with `/answer <text>` on the issue. The engine records the
   answer in the state comment and resumes the agent's session (`session: continue`); `get_step`
   returns the question and the answer.
4. Open questions survive an engine restart (they live in the state comment).

**Live stream (Claude Code in v1).** The engine runs Claude Code with
`-p --input-format stream-json --output-format stream-json` and keeps the process for the whole
step. It then:
- reads every message as it happens (the agents table and run log show them live, on top of the
  `status` reports);
- pushes a message into the running session when an owner command arrives for that issue mid-run
  (`/fix`, `/hold`, or an answer to an `ask` the agent chose to wait on), instead of waiting for
  the step to end;
- answers permission prompts through `--permission-prompt-tool` pointing at the engine's MCP:
  allowed or denied by an `permissions:` rule list in the YAML, else sent to the owner like a
  question.

Codex gets the stream read-only in v1 (`codex exec --json`); its two-way channel (`codex
app-server`, experimental today, or `codex queue`) is later work. Qwen Code and other CLIs get
`ask` only.

## Monitors (agent-requested)

Owner rule 2026-12-17: an agent never polls or sleeps to wait for something. The skill tells it to
hand the wait to the engine, which runs it as a shell script and keeps its state.

1. The agent calls `monitor({ script, until, every, timeout, why })`:
   - `script`: a shell command or script run in the issue's worktree (`gh pr checks {{pr}}`,
     `curl -fs https://staging.example/health`, `./scripts/wait-deploy.sh`).
   - `until`: `exit0` (default; the script is re-run every `every` until it exits 0) or
     `finish` (the script runs once, however long, and its exit code is the result).
   - `every` (default 30s), `timeout` (default 30m), `why` (one line shown in the UI).
2. The engine answers with a monitor id. The agent then calls `report("waiting")` and exits, so
   it holds no seat and spends no tokens while the script runs. `waiting` is an outcome every
   agent step accepts without declaring it, and it never routes to another step.
3. The engine starts the script itself, streams its output to the run directory, and records the
   monitor in the issue's state comment: id, script, started, last exit code, last output line,
   attempts, deadline.
4. When it ends (condition met, failed for good, or timed out), the engine re-enters the same
   step with `session: continue`, resuming the agent's session. `get_step` then returns the
   monitor result (status, exit code, tail of output) along with the step's prompt.
5. A restarted engine reads open monitors from the state comments and starts them again.
6. Limits: at most 3 open monitors per issue and 20 per engine (configurable); a request over
   the limit is refused with a message the agent can act on.

The board and agents table show a waiting issue as **Monitoring**, with the `why` line, the
script's last output line and the time left before its timeout. The seat it freed shows as free.

## State

- **The tracker is the record.** Each issue the engine touches gets one bot comment it edits in
  place: `<!-- factory-state {json} -->` holding the current step, visit counts per step, the
  session id per agent, the last outcome and notes per step, the PR number, open monitors, and paused/blocked.
  The engine also sets the lane (`lanes:` map) and posts a short human-readable comment on
  each step change.
- **Local cache** (`~/.factory/`) holds run logs and a cache of tracker state. Deleting it loses
  logs only; on start the engine rebuilds state from the tracker.
- **Restart rule:** on start, any issue whose state says a run was in progress is re-entered at
  that step (the visit counts as a retry, so `max_visits` still bounds it).
- **Owner commands** are read from new issue comments whose author is the owner's account (never the bot's). A processed comment gets a
  🚀 reaction, so processing survives restarts.

## Tracker adapter (GitHub)

Operations, and nothing else touches GitHub: find issues by query, read an issue with comments,
read/write the state comment, post a comment, react to a comment, set lane (Project Status
field), add/remove labels, find the PR for a branch. Polling interval default 60s (configurable),
staying under GitHub rate limits; webhooks are out of scope for v1.

## Web UI

Served by the engine on `127.0.0.1`, random port, URL carries a random token (same pattern as
`token-accounting-statement/bin/statement.mjs`). Pages:

- **Board**: every issue in flight by step, time in step, visit counts, blocked/paused markers.
- **Issue**: its step history with outcomes and notes, links to the issue/PR, each run's log.
- **Runs / agents**: one row per seat: agent, issue and step, latest status report and its phase,
  time since the last report (quiet flagged), time running, spend. A streaming tail of output.
- **Engine events**: every routing decision as it happens.
- Design mockup: https://claude.ai/artifact/Fs6jeG7Ci51ncx21MzYk3N
- **Workflow**: the step graph from the YAML (read-only).
- **Actions**: approve a gate, retry a failed step, pause/resume an issue, pause the whole
  factory. Each action is written to the tracker as the matching owner comment (`/pass`,
  `/hold`, ...) so the tracker stays the record and the UI holds no state of its own.

## Security

- Local server binds 127.0.0.1 only; the UI needs the URL token; MCP calls need a run token.
- `gh` for the engine and every agent run uses the bot's token (`GH_TOKEN` in the run's environment), so nothing an agent posts can count as an owner command. Setting up the bot account or GitHub App is an owner step before first use.
- Headless agents run unattended, so each agent profile's `args` sets its permission mode;
  the engine never adds bypass flags on its own.
- The state comment holds no secrets. Prompts and logs may hold code and issue text; they stay
  under `~/.factory/` with user-only permissions.

## Left to the builder

- YAML parser and MCP server implementation. Constraint: a marketplace plugin gets no
  `npm install`, so either vendor what is needed into the plugin or write the small subset
  (MCP over HTTP needs only `initialize`, `tools/list`, `tools/call`).
- Exact flags per agent CLI (resume, MCP config, JSON output) for Claude, Codex, Qwen, Command Code.
- UI look and front-end approach (plain server-rendered HTML like the sibling plugin is fine).
- File layout inside `factory/`, log rotation, polling details.
- A self-check per non-trivial piece (YAML validation and routing especially).

## Calls made in the design (not the owner's words)

- Status reports: phases reading/editing/testing/reviewing/waiting, at least every 60s, quiet flag at 2 minutes.
- `factory report` CLI fallback for agents without MCP.
- Polling every 60s; no webhooks in v1.
- Logs under `~/.factory/`; the local cache is disposable.
- Web UI actions are written to the tracker as the owner's commands, posted with the owner's own `gh` login (not the bot's).
- The web UI follows the mockup linked above: workflow diagram with tickets on it, board, agents table, engine events, issue panel.
