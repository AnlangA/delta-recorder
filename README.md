# Delta Recorder

> **Unofficial community plugin** — automatically records your local Antigravity coding sessions, agent thoughts, tool calls, plan steps, and Git worktrees into [Zed Delta](https://delta.dev) via lifecycle hooks.

## Features

- **Automatic zero-friction recording**: Bridges Antigravity's `SessionStart`, `PreInvocation`, `PostToolUse`, and `Stop` lifecycle hooks directly to Delta's external producer CLI contract (`delta thread create` + `delta thread append` schema-1 JSONL).
- **Non-blocking & fail-open**: Appends records with `--acknowledge local` so local DeltaDB writes return immediately while the Delta app syncs to the cloud asynchronously. If `delta` is missing, signed out, or unavailable, hooks log diagnostics and exit cleanly without ever blocking or breaking your session.
- **Rich timeline mapping**:
  - Automatically syncs Antigravity's generated or renamed conversation title from `annotations/<conversationId>.pbtxt` (with smart prompt fallback on turn 1), and nests Antigravity subagents as Delta child threads (`--parent`).
  - Strips internal `<USER_REQUEST>` / metadata wrappers and embeds user-uploaded images (`.png`, `.jpg`, `.webp`, `.gif`, up to 4 MiB) inline as schema-1 image content blocks inside Delta threads.
  - Records agent thoughts (`agent_thought`), replies (`agent_message`), plan updates (`update_steps` → `plan_update`), and structured tool calls (`read`, `edit`, `execute`, `search`, `fetch`, `think`) with workspace-relative file paths.
  - Automatically attaches Git worktrees (`delta worktree create` + `delta worktree attach`) when working in a Git repository.
  - Skips recording automatically when running inside Delta via ACP (`DELTA_CURRENT_THREAD_ID` guard) to prevent duplicate threads.
- **Cross-platform (Windows, macOS, Linux)**: Zero external npm dependencies (pure Node.js ESM). Automatically discovers `delta` across standard install paths on Windows (`%LOCALAPPDATA%\Programs\Delta\bin\delta.exe`), macOS (`/Applications/Delta.app/Contents/MacOS/delta`, `~/.local/bin/delta`), and Linux (`~/.local/bin/delta`, `/usr/local/bin/delta`), or via `DELTA_BIN`.
- **Bundled slash-command skills**:
  - `/delta-status` — Inspect CLI/auth health, active Delta thread binding, recent logs, pause/resume recording, or backfill the current session.
  - `/delta-share` — Share the current recorded thread with your Delta organization, invite teammates by email, or make it private again.
  - `/delta-threads` — List, search, and inspect recorded Delta threads, or run `delta blame` on files in your workspace.

## Prerequisites

1. **Node.js 18+** available on `PATH` (`node --version`).
2. **Zed Delta CLI** installed (https://delta.dev) and signed in:
   ```bash
   delta auth login
   ```
3. **Local surfaces only**: Because this plugin invokes your local `delta` CLI, it runs on local Antigravity App, Antigravity CLI, and IDE surfaces (not Remote Agents cloud sandboxes).

## Installation

Install directly from GitHub with the Antigravity CLI:

```bash
agy plugin install https://github.com/AnlangA/delta-recorder
```

Or install from a local clone:

```bash
git clone https://github.com/AnlangA/delta-recorder.git
agy plugin install ./delta-recorder
```

Verify installation:

```bash
agy plugin list
```

## Configuration & Environment Variables

| Environment Variable | Purpose |
| --- | --- |
| `DELTA_BIN` | Explicit path to the `delta` / `delta.exe` binary (overrides automatic discovery). |
| `DELTA_ORGANIZATION` | Override the Delta organization ID used when creating recorded threads (defaults to your current active organization from `delta org list`). |
| `DELTA_VISIBILITY` | Initial cloud record visibility for newly recorded threads: `private` (default) or `organization`. |
| `DELTA_RECORDER_DISABLED` | Set to `1` or `true` to temporarily disable automatic recording without disabling the plugin. |
| `DELTA_RECORDER_FORCE` | Set to `1` to record even when `DELTA_CURRENT_THREAD_ID` is set. |
| `DELTA_RECORDER_DATA_DIR` | Override the directory where session cursors, config, and logs are stored (defaults to `PLUGIN_DATA`). |

You can also pause or resume recording persistently via `/delta-status` or:

```bash
node scripts/manage.mjs pause
node scripts/manage.mjs resume
```

## How It Works

| Antigravity Hook | Action |
| --- | --- |
| `SessionStart` | Checks Delta CLI contract (`delta thread contract`) and auth, idempotently creates or reuses a Delta thread keyed by `--source antigravity --external-id <conversationId>`, reconciles `next_sequence`, and attaches any Git repository worktree. |
| `PreInvocation` (`invocationNum == 0`) | Opens a new Delta turn (`state_update: running`), sets the thread title on the first turn (`session_info_update`), and immediately appends the cleaned user message (`user_message`) with `--acknowledge local`. |
| `PostToolUse` (`matcher: "*"`) | Flushes any preceding planner thinking/prose from `transcript.jsonl`, emits ACP-formatted `tool_call_update` records (plus `plan_update` for `update_steps`), and attaches tool output or errors. |
| `Stop` | Incrementally flushes all remaining transcript steps since the last cursor and closes the active turn (`state_update: idle`). |

## Validation & Testing

```bash
# Run unit & integration tests (zero dependencies, built-in Node test runner)
node --test tests/recorder.test.mjs

# Validate plugin manifest, hooks, skills, and assets strictly
agy plugin validate --strict .
```

## License

MIT © [AnlangA](https://github.com/AnlangA)
