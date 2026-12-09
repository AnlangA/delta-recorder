---
name: delta-threads
description: >-
  List, search, inspect, ask questions across, fork, archive, merge, or message
  Zed Delta threads and inspect thread trees. Use when the user wants to browse
  or search past Delta sessions, ask a question across history, manage threads,
  or coordinate across Delta subthreads.
---

# Manage, Search & Query Delta Threads

Prefer the bundled `delta-recorder_delta` MCP server tools (`delta_thread_list`, `delta_thread_show`, `delta_thread_search`, `delta_thread_ask`, `delta_thread_tree`, `delta_thread_manage`); fall back to `node <plugin-root>/scripts/manage.mjs`.

## Instructions

1. **List & browse threads**:
   - MCP: `delta_thread_list` (`limit`, `subagents`).
   - CLI: `manage.mjs threads --limit 20`.

2. **Search threads with Delta query language**:
   - MCP: `delta_thread_search` (`query`, `local`, `subagents`, `similarTo`, `limit`).
   - Supports `"phrases"`, `AND`/`OR`/`NOT`, `title:`, `body:` (requires `local: true`), `repo:`, `from:me`, `after:7d`, `before:`, `during:`, `is:archived`, `wrote:PATH#L1-L40`, `worktree:`.

3. **Ask a natural-language question across past threads**:
   - MCP: `delta_thread_ask` (`question`, optional `threads`, `from`, `local`, `limit`, `model`).
   - CLI: `manage.mjs ask "<question>" --local`.

4. **Read a transcript or inspect its hierarchy tree**:
   - MCP: `delta_thread_show` (`threadId`, `format`: `summarize` | `prose` | `full` | `messages` | `highlights` | `comments`, `messages`: `"1-10"`).
   - MCP: `delta_thread_tree` (`threadId`, `cursor`).

5. **Lifecycle, import, live watch & debug inspection**:
   - MCP `delta_thread_manage`: `create` (supports `forkAfter`, `forkExternalId`, `noWorktrees`), `status`, `fork` (supports `name`, `subthread`, `sharedWorktrees`, `atVersion`, `fromVersion`, `atAnchor`, `revertToAnchor`, `revertNotice`), `sync`, `archive`, `unarchive`, `stop`, `discard` (`force`), `delete` (`force`), `send` (`message`, `fromThreadId`), `merge` (`intoThreadId`), `import` (Conductor chats, defaults to `dryRun: true`), `inspect`, `request`, `data`, and `capture_start` / `capture_stop`.
   - MCP `delta_live`: `watch_thread` to capture a bounded JSONL snapshot of live thread events (`maxEvents`, `timeoutMs`).
   - Always confirm before passing `force: true` on `delete` or `discard`.
