---
name: delta-share
description: >-
  Share or unshare the current recorded Zed Delta thread, invite teammates by
  email, attach supporting files or rename the thread before sharing, or open
  the thread in the Delta desktop app.
---

# Share a Recorded Delta Thread

Prefer the bundled `delta-recorder_delta` MCP server tools (`delta_recording_control`, `delta_thread_share`, `delta_attach_file`, `delta_account`); fall back to `node <plugin-root>/scripts/manage.mjs`.

## Instructions

1. **Ensure the latest turns are synced**:
   Call `delta_recording_control` with `action: "sync"` (passing `conversationId`, `transcriptPath`, and `cwd`) when available so the thread reflects the latest messages.

2. **Execute the requested sharing action**:
   - **Share with the active Delta organization**: call `delta_thread_share` with `{ "action": "share", "conversationId": "<id>" }` (CLI: `manage.mjs share --conversation "<id>"`).
   - **Invite specific collaborators by email**: call `delta_thread_share` with `{ "action": "invite", "conversationId": "<id>", "emails": ["alice@example.com"] }` (CLI: `manage.mjs invite alice@example.com --conversation "<id>"`).
   - **Make a shared thread private again**: call `delta_thread_share` with `{ "action": "unshare", "conversationId": "<id>" }` (CLI: `manage.mjs unshare --conversation "<id>"`).
   - If the user provides an explicit Delta thread ID, pass `threadId` instead of `conversationId`.

3. **Report clearly**:
   Show the `threadId`, resulting visibility, and clickable Delta join link (`https://delta.dev/...`). Remind the user that sharing uploads the recorded thread and attached worktree changes to their active organization.
