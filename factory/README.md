# factory

A software factory engine. You describe the workflow in `factory.yml`: steps, routes, agents and every prompt. The
engine runs it over your GitHub issues, starts headless coding agents (Claude Code, Codex, or any command) for the
coding steps, and does everything else itself: state, commands, commits, pull requests, merges. No model spends tokens
on orchestration.

## Install

In Claude Code (2.1.275 or later):

```
/plugin install factory --marketplace oshricohenme/ai_multi_tool
```

The CLI is `node <plugin>/bin/factory.mjs`; put an alias named `factory` on your PATH for the commands below.

## Try an unmerged branch in another repo

Nothing here touches the installed plugins, and every merge waits for your `/pass`.

```sh
git clone -b factory-engine https://github.com/oshricohenme/ai_multi_tool ~/factory-src
ln -s ~/factory-src/factory/bin/factory.mjs ~/.local/bin/factory     # any folder on your PATH

cd ~/code/some-repo
factory init && factory validate      # then edit factory.yml: self_qa, worktree.base, agents
gh label create approved              # then put it on one small issue
factory run                           # in this terminal; Ctrl-C stops it
claude --plugin-dir ~/factory-src/factory     # optional: /factory and the status line
```

A new worktree has no installed dependencies, so `self_qa` usually needs them first: `npm ci && npm test --silent`.
Without `FACTORY_GH_TOKEN` the engine acts as your own `gh` login, which is fine for a trial.

To undo it: `factory stop`, `rm ~/.local/bin/factory`, delete `factory.yml`, `~/.factory` and the worktrees
(`git worktree remove ../worktrees/issue-N`), and close the PR.

## Start

```sh
factory init          # writes factory.yml with the starter workflow, repo and owner filled in
export FACTORY_GH_TOKEN=...   # a bot account's token: the engine posts and merges as the bot
factory validate      # prints the step graph, or every problem it found
factory               # starts the engine in the background
factory status        # what it is doing now
factory stop
```

In Claude Code: `/factory`, `/factory start`, `/factory stop`. The status line shows busy agents, issues in flight
and issues waiting on you.

## How it works

- Issues matching `tracker.pick` (default `label:approved`) are picked up oldest first while seats are free.
- Each issue's state lives in one bot comment on the issue (`<!-- factory-state ... -->`), edited in place. Delete it
  to start the issue over. `~/.factory/` (or `FACTORY_HOME`) holds only logs.
- Agent steps run the agent CLI headless with a run token for the engine's MCP endpoint (`get_step`, `status`,
  `report`) on 127.0.0.1. Agents get no GitHub token and may not commit, push or call `gh`. They skip your
  personal plugins and MCP servers; Codex also skips its default model, so name one in the profile if you want it.
- Routing is a lookup: `next` (a step, a map of outcomes, or a `when` list), `choose` (pick agent, model, effort and
  prompt by labels, files, title, ...), `until` (loop an agent until a check passes), `max_visits` (`exhausted`).
- Waiting at a gate (`wait`, `pr_merge approve: human`) holds no seat; everything else keeps moving.

## Owner commands

Comment on an issue as `tracker.owner`: `/pass` (approve a merge gate), `/answer <text>`, `/unblock`,
`/hold`, `/resume`, and whatever `commands:` declares (the starter has `/fix <what>` and `/redesign <how>`).
The engine reacts 🚀 when it has acted on a command.

## Not yet

Plan 2: the live web UI. Plan 3: monitors, the `ask` tool, the live Claude stream, `parallel:` with the rectify loop,
per-agent seat limits, sub-issues.

## Tests

```sh
node --test factory/test/*.test.mjs
claude plugin test factory
```
