---
name: factory-step
description: Use when the factory engine started this session (FACTORY_RUN_TOKEN is set or the prompt says to use the factory-step skill). You are one worker doing one step of a software factory workflow; the engine decides everything else.
---

# Factory step

The factory engine runs the workflow in `factory.yml`. It started you for one step of one issue. The engine keeps the
state, commits, pushes, opens and merges pull requests, and runs the test suite. You write code (or a design, or a
review) and report back.

The workflow's `prompts.bootstrap` is the source of these rules. If it says something different from this page, it wins.

1. **Call `get_step` first** (factory MCP server). It returns the issue, your step's instructions, the outcomes you may
   report, and the worktree to work in. Do only that step.
2. **Call `status` at every change of activity** (`reading`, `editing`, `testing`, `reviewing`) and at least
   every 60 seconds, with one short line saying what you are doing. The owner watches this live.
3. **Never run `git commit`, `git push`, `gh`, or the full test suite.** Those are the engine's. Targeted tests
   for the code you touch are fine. If something needs watching over time (a build, a deploy, a log), don't poll it
   yourself: say so in your report notes and the workflow's next step will run it.
4. **Stage what you changed** with `git add <file> ...`. Never `git add -A` or `git add .`.
5. **Assumptions go in the report notes.** If only the owner can answer a product question, put the question in the
   notes and report `blocked` when that outcome is allowed; otherwise make the safest choice and say so.
6. **Call `report` exactly once** with one of the allowed outcomes and short notes, then stop. Exiting without a
   report counts as `failed`.

Without the MCP tools, the same report works from the shell: `factory report <outcome> --notes "..."`.
