---
name: delta-status
description: >-
  Check Delta Recorder status, verify local Delta CLI installation and sign-in,
  manage Delta organizations, inspect the current session's bound Delta thread
  and logs, pause/resume/configure automatic recording, attach files, or
  backfill the current conversation transcript into Zed Delta.
---

# Delta Recording Status, Settings & Account Control

Prefer the bundled `delta-recorder_delta` MCP server tools (`delta_status`, `delta_recording_control`, `delta_account`, `delta_attach_file`) when available; fall back to `node <plugin-root>/scripts/manage.mjs` from the parent plugin directory of this `SKILL.md` file.

## Instructions

1. **Inspect status & diagnostics**:
   - MCP: call `delta_status` with `{ "conversationId": "<current-conversation-id>" }`.
   - CLI fallback: `node <plugin-root>/scripts/manage.mjs status --conversation "<conversation-id>"`.
   Summarize CLI version, contract range, signed-in account, active organization, recording config, bound `threadId`, live `title`, `url`, `nextSequence`, attached Git worktrees, and any `lastError` or `recentLogs`.

2. **Pause, resume, configure, or manually sync**:
   - MCP: call `delta_recording_control` with `action: "pause" | "resume" | "config" | "sync"`.
   - Configurable settings include `recordImages`, `recordFiles`, `recordDiffs`, `recordSummaries`, `recordThinking`, `recordToolOutput`, `recordToolMedia`, `autoAttachWorktree`, `organization`, and `visibility` (`private` | `organization`).
   - CLI fallback: `manage.mjs pause|resume|config|sync ...`.

3. **Attach any local file (PDF, CSV, XLSX, DOCX, image, audio, code) or URL to the thread**:
   - MCP: call `delta_attach_file` with `filePath`, `url`, `caption`, `noticeTitle`, or `renameTitle`.
   - CLI fallback: `node <plugin-root>/scripts/manage.mjs attach <file-path> --conversation "<id>" --caption "..."`.

4. **Auth, organizations, app state, updates, Personal Runner & DB diagnostics**:
   - MCP `delta_account`: `auth_status`, `auth_login` (`noBrowser`/`noWait` device link), `auth_wait`, `auth_cancel`, `auth_logout`, `org_list`, `org_current`, `org_create`, `org_switch`, `org_invite`, `open`, `update_check`, `update_install`, `integration_register`, `gpui_state`, `mcp_search`.
   - MCP `delta_live`: `runner_start` / `runner_status` / `runner_stop` to manage a local Personal Runner (`delta runner serve`).
   - MCP `delta_db`: `users`, `stats`, `attribute`, `worktree_files`, `node`, `root` to inspect local DeltaDB SQLite storage.
   - CLI fallback: `manage.mjs auth|org|open|update-check|gpui-state|mcp-search|db ...`.
