---
name: delta-status
description: >-
  Check Delta Recorder status, verify local Delta CLI installation and sign-in,
  inspect the current session's bound Delta thread and logs, pause or resume
  automatic recording, or backfill the current conversation transcript into
  Zed Delta. Use whenever the user asks about Delta recording status, why a
  session is not syncing, or wants to pause, resume, or manually sync recording.
---

# Delta Recording Status & Control

Use the bundled helper script `../../scripts/manage.mjs` (relative to this `SKILL.md` file) to inspect and control automatic Delta session recording.

## Instructions

1. **Locate the helper script**: Resolve `scripts/manage.mjs` from the parent plugin directory of this `SKILL.md` file (for example, `<plugin-root>/scripts/manage.mjs`).

2. **Check status and diagnostics**:
   Pass the current conversation ID when available so the report focuses on the active session:
   ```bash
   node <plugin-root>/scripts/manage.mjs status --conversation "<conversation-id>"
   ```
   Summarize clearly for the user:
   - Whether `delta` CLI was found, its version, contract compatibility, signed-in account, and active organization.
   - Whether recording is active or paused (globally or for this session).
   - The bound Delta `threadId`, share `url` (if shared), `nextSequence` count, and attached Git worktrees.
   - Any `lastError` or recent diagnostic entries from `recentLogs`.

3. **Pause or resume automatic recording** (when requested):
   - Pause globally: `node <plugin-root>/scripts/manage.mjs pause`
   - Pause only this session: `node <plugin-root>/scripts/manage.mjs pause --conversation "<conversation-id>"`
   - Resume globally: `node <plugin-root>/scripts/manage.mjs resume`
   - Resume this session: `node <plugin-root>/scripts/manage.mjs resume --conversation "<conversation-id>"`

4. **Manually sync / backfill the current transcript** (when requested or if the plugin was enabled mid-conversation):
   ```bash
   node <plugin-root>/scripts/manage.mjs sync --conversation "<conversation-id>" --transcript "<transcript-path>" --cwd "<workspace-root>"
   ```

5. **Troubleshooting guidance**:
   - If `cli.found` is `false`: instruct the user to install Delta from https://delta.dev and ensure `delta` is installed in the standard path or `DELTA_BIN` is set.
   - If `cli.auth.signedIn` is `false`: instruct the user to run `delta auth login` in their terminal.
   - If `DELTA_CURRENT_THREAD_ID` is set in the environment: explain that Delta Recorder automatically skips recording to avoid duplicating threads when already running inside Delta via ACP.
