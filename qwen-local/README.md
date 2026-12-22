# qwen-local

**A local Qwen that works for Claude Code, and the books on what it saves.** The plugin runs
[Splash](https://github.com/incoai/splash) on your Mac and gives Claude two tools:

| Tool | For |
|---|---|
| `qwen_ask` | One question about files, logs or images Claude can name. Only the answer comes back. |
| `qwen_do` | A whole job in Qwen's own agent loop: read many files, research the web, write small self-contained code. Only the report comes back. |

Claude is told to hand such work to Qwen first. When it opens a log, an image or a web page itself, the call bounces
once per prompt with a pointer to Qwen; the same call again goes through, so Qwen never blocks the work.

## Install

```
/plugin install qwen-local --marketplace oshricohenme/ai_multi_tool
/qwen setup
```

`/qwen setup` shows what it will do, and `/qwen setup yes` does it in the background: `brew install incoai/tap/splash`, then
the models from Hugging Face (tens of GB each). `/qwen upgrade` runs `brew upgrade` and restarts Splash if it is idle.

**Needs:** an Apple silicon Mac on macOS 26.4 or later, [Homebrew](https://brew.sh) in `/opt/homebrew`, Python 3, and memory for
the model: the 4-bit one takes about 28 GB. The 6-bit one is only downloaded on Macs with 48 GB or more. With
[an engine of your own](#an-engine-you-already-run), only Python 3 is needed.

## The engine

Splash starts with the session, is checked before every job, is started again if it died, and stays up when the session ends.
All sessions share it. There is no watcher between jobs: a crash is noticed by the next job.

Reading, logs and web research use the 4-bit model; images and code use the 6-bit one. Splash holds one model at a time, so
changing it means restarting it. The plugin does that only when Splash is idle, and goes back to the 4-bit model only after
five quiet minutes. Otherwise the job runs on the model that is loaded.

**It never stops or swaps an engine it did not start**, such as the Splash app's server on the same port: it uses that as it is.

## /qwen

| Command | |
|---|---|
| `/qwen` | The pane: engine, totals, on/off switches for this repo, the latest jobs and their thinking |
| `/qwen <question>` | Ask Qwen yourself |
| `/qwen setup`, `upgrade`, `start`, `stop`, `restart` | The engine |

## What the numbers mean

| | |
|---|---|
| **Sent** | The brief plus everything Qwen read for the job, each thing once |
| **Thinking** | Qwen's reasoning. It stays on your machine; press a job in the pane to read it |
| **Returned** | What came back into Claude's context |
| **Saved** | What Qwen read and wrote, less the brief and the report. A failed job counts as a loss |

**Saved is an estimate.** It assumes Claude would have read and written the same, and it counts with Qwen's tokenizer, not
Claude's. It leaves out what would raise it (Claude reads its context again on every request) and what would lower it (the tool
descriptions, and checking Qwen's work).

## Settings

`.claude/qwen.json` in a repo, over `~/.config/qwen/settings.json` for you. Both take the same keys, all optional:

```json
{
  "url": "http://127.0.0.1:8001",
  "send": { "read": true, "logs": true, "web": false, "images": true, "code": true },
  "tasks": { "read": "4bit", "logs": "4bit", "web": "4bit", "images": "6bit", "code": "6bit" },
  "models": { "4bit": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", "6bit": "mlx-community/Qwen4-35B-A3B-6bit" },
  "instructions": { "all": "", "images": "" },
  "imageBriefMin": 0,
  "port": 8001,
  "autostart": true,
  "nudge": true
}
```

- **`send`**: what may go to Qwen. The switches in the pane write this to the repo's file.
- **`tasks`**, **`models`**: which model does what.
- **`instructions`**: added to Qwen's system prompt, for every job (web research excepted) or for image questions.
- **`port`**, **`autostart`**: the plugin's own Splash. **`nudge`**: the bounces and reminders.

### An engine you already run

Set `url`. The plugin then uses that engine and never starts, stops or swaps one. `qwen_ask` needs an OpenAI-style API
(`/v1/chat/completions`), and `qwen_do` an Anthropic-style one (`/v1/messages`); Splash has both. A key goes in the
`QWEN_API_KEY` environment variable.

An address off your machine is refused until its host is in `allowedHosts` in **your own** settings, so that a repo you clone
cannot have your files sent elsewhere.

## In a shell

`qwen-ask`, `qwen-do` and `qwen-lesson` are on the `PATH` of Claude's shell. `qwen-mod link` puts them in `~/.local/bin` for
every shell and keeps any file of the same name as `<name>.before-qwen-local`. `qwen-mod --help` lists the rest.

`qwen-lesson "#12" "what to do instead"` adds a mistake to `~/.config/qwen-lessons.md`, which goes into every job.

## Privacy and security

- Files and thinking stay between you and the engine. Web research sends its queries to DuckDuckGo and opens pages; it has
  no access to your files.
- Each job's first 160 characters, numbers and thinking are kept in `~/.local/state/qwen/jobs.jsonl`, readable by you only.
  The thinking can quote your files. Delete the file to clear the statistics.
- `qwen_do` can touch only the folder it is given, changes files only in `write` mode, and runs no command you did not allow.

## Development

```bash
claude plugin validate qwen-local
claude plugin test qwen-local
python3 -m unittest discover -s qwen-local/test
```
