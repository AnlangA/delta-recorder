# Delta Recorder

> **Unofficial community plugin** for [Zed Delta](https://delta.dev) — automatically records your local Antigravity sessions, files, diffs, plans, and Git worktrees via lifecycle hooks, and exposes **all Delta CLI capabilities** through a zero-dependency local MCP server (`delta-recorder_delta`) and 5 slash-command skills.

## Features

### 1. Automatic Zero-Friction Session Recording (`hooks.json`)
- **Full lifecycle coverage**: Bridges Antigravity's `SessionStart`, `PreInvocation`, `PostToolUse`, and `Stop` hooks to Delta's external producer contract (`delta thread create` + `delta thread append` schema-1 JSONL).
- **Non-blocking & fail-open**: Appends records with `--acknowledge local` so local DeltaDB writes return immediately while Delta syncs to the cloud asynchronously. If `delta` is missing, signed out, or unavailable, hooks log diagnostics and exit `0` with `{}` without ever blocking your session.
- **Real Antigravity titles & subagent nesting**:
  - Automatically reads Antigravity's generated or renamed title from `annotations/<conversationId>.pbtxt` and syncs it via `session_info_update` (with smart UUID-stripped prompt fallback on turn 1).
  - Detects Antigravity subagent sessions and creates them as nested Delta child threads (`--parent --shared-worktrees --name`) instead of top-level `"Recorded conversation"` entries.
- **All media & file types**:
  - Embeds user-uploaded images (`.png`, `.jpg`, `.webp`, `.gif` → `image`), audio (`.mp3`, `.wav`, `.ogg`, `.m4a`, `.flac`, `.webm` → `audio`), text/spreadsheets/code (`.csv`, `.tsv`, `.md`, `.json`, `.yaml`, code files → inline rendered `resource.text`), and binary documents (`.pdf`, `.xlsx`, `.docx`, `.zip` → preserved `resource.blob`, or `resource_link` when above the inline size threshold).
  - Also captures tool-result media (`step.media`) inline inside tool cards.
- **Inline code diffs & search summaries**:
  - Synthesizes unified `git_patch` diffs (`type: "diff"`) for `edit_file` / `write_file` / `replace_file_content` so Delta renders colored inline diffs directly inside tool cards.
  - Emits turn & thread search `summary` envelopes (`generatedTitle`, `summary`, `keywords`, `intents`) on turn completion so recorded threads work seamlessly with `delta thread search` and `delta thread ask`.
- **Git worktrees & ACP guard**:
  - Automatically creates and attaches Git worktrees (`delta worktree create` + `attach`).
  - Automatically skips recording when already running inside Delta via ACP (`DELTA_CURRENT_THREAD_ID`) to prevent duplicate threads.

### 2. Full Delta MCP Tool Server (`mcp_config.json` → `delta-recorder_delta`)

Exposes **16 typed, zero-dependency MCP tools** covering 100% of probed Delta CLI capabilities:

| MCP Tool | Capabilities |
| --- | --- |
| `delta_status` | Compact CLI version, contract, auth, orgs, recorder config, active session counts (`verbose: true` for full map), live thread status, logs |
| `delta_recording_control` | `pause` / `resume` (global or session), update config toggles (`recordImages`/`recordFiles`/`recordDiffs`/`recordSummaries`/`captureEdits`…), manual `sync` backfill |
| `delta_attach_file` | Attach any local file (image, audio, PDF, CSV, XLSX, DOCX, code), external URL (`resource_link`), `notice`, or rename title |
| `delta_thread_list` | List persisted threads (`limit`, `subagents`) |
| `delta_thread_show` | Read one or multiple transcripts (`summarize`, `prose`, `full`, `messages`, `highlights`, `comments`, `--current`) |
| `delta_thread_search` | Full Delta query syntax (`repo:`, `from:`, `title:`, `body:`, `after:`, `wrote:`, `--local`, `--similar-to`) |
| `delta_thread_ask` | Ask natural-language questions answered across persisted Delta threads (`delta thread ask`) |
| `delta_thread_tree` | Inspect parent/child/fork thread hierarchy (`delta thread tree`) |
| `delta_thread_share` | `share` (`--visibility organization`), `unshare`, and `invite` collaborators by email |
| `delta_thread_manage` | `create` (incl. `--fork-after`), `status`, `fork` (incl. version/anchor rewind), `sync`, `archive`, `unarchive`, `stop`, `discard`, `delete`, `send`, `merge`, `import` (Conductor), `inspect`, `request`, `data`, `capture_start`/`capture_stop` |
| `delta_worktree` | `list`, `create`, `attach`, `detach`, `diff` (incl. `--merge` preview), `merge`, `mount`, `separate`, and `add` (`delta add`) |
| `delta_live` | Long-lived connections owned by the MCP daemon: live checkout/thread mounts (`mount_checkout`, `mount_thread`, `unmount`, `list_mounts`), bounded live event snapshot (`watch_thread`), and local Personal Runner (`runner_start`, `runner_status`, `runner_stop`) |
| `delta_note` | Persistent file-range notes (`kinds`, `list`, `show`, `add` via `--text` or `--payload-file`, `remove`) |
| `delta_blame` | Line-level Git & AI tool-call attribution (`delta blame` v1/v2), `--json-schema`, and rewritten commit aliasing (`delta commit alias`) |
| `delta_account` | Full auth (`auth_status`/`login`/`wait`/`cancel`/`logout`), orgs (`list`/`current`/`create`/`switch`/`invite`), `open`, `update_check`/`install`, `integration_register`, `gpui_state`, `mcp_search` |
| `delta_db` | Local DeltaDB SQLite storage inspection (`users`, `stats`, `attribute`, `worktree_files`, `node`, `root`) |

### 3. Bundled Slash-Command Skills (`skills/`)
- `/delta-status` — Status diagnostics, pause/resume/config, file attachment, organizations & Delta MCP search
- `/delta-share` — Share/unshare threads and invite teammates by email
- `/delta-threads` — List, search, Q&A (`ask`), inspect, fork, archive, merge, and message threads
- `/delta-worktrees` — Manage shared worktrees, merge previews, mounts, and `delta add`
- `/delta-notes` — Manage file-range notes, `delta blame`, and `delta commit alias`

## Prerequisites

1. **Node.js 18+** on `PATH` (`node --version`).
2. **Zed Delta CLI** installed (https://delta.dev) and signed in:
   ```bash
   delta auth login
   ```
3. **Local surfaces**: Runs on local Antigravity App, Antigravity CLI, and IDE surfaces (not Remote Agents cloud sandboxes).

## Installation

```bash
agy plugin install https://github.com/AnlangA/delta-recorder
```

Or from a local clone:

```bash
git clone https://github.com/AnlangA/delta-recorder.git
agy plugin install ./delta-recorder
```

## Configuration & Environment Variables

| Environment Variable | Purpose |
| --- | --- |
| `DELTA_BIN` | Explicit path to the `delta` / `delta.exe` binary (overrides automatic cross-platform discovery). |
| `DELTA_CHANNEL` | Optional Delta data channel flag (`stable`, `trunk`, or `dev`). |
| `DELTA_CLI_DATABASE_DIR` | Optional override for Delta's SQLite database directory (`--database-dir`). |
| `DELTA_ORGANIZATION` | Override the Delta organization ID used for newly recorded threads (defaults to active org from `delta org list`). |
| `DELTA_VISIBILITY` | Initial cloud record visibility: `private` (default) or `organization`. |
| `DELTA_RECORDER_DISABLED` | Set to `1` or `true` to disable automatic recording without disabling the plugin. |
| `DELTA_RECORDER_FORCE` | Set to `1` to record even when `DELTA_CURRENT_THREAD_ID` is set. |
| `DELTA_RECORDER_DATA_DIR` | Override persistent state/config/log directory (defaults to `PLUGIN_DATA`). |

## Validation & Testing

```bash
# Run unit, hook, and MCP stdio protocol tests (zero dependencies)
node --test tests/recorder.test.mjs

# Validate plugin manifest, MCP server config, hooks, skills, and assets strictly
agy plugin validate --strict .
```

## License

MIT © [AnlangA](https://github.com/AnlangA)
