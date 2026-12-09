---
name: delta-share
description: >-
  Share or unshare the current recorded Zed Delta thread, or invite teammates
  by email to collaborate on the thread and its attached worktrees. Use when
  the user asks to share their session in Delta, generate a Delta join link,
  invite someone to their Delta thread, or make a shared Delta thread private.
---

# Share a Recorded Delta Thread

Use the bundled helper script `../../scripts/manage.mjs` (relative to this `SKILL.md` file) to manage sharing for the current conversation's Delta thread.

## Instructions

1. **Ensure the conversation is synced first**:
   If you have the current conversation ID and transcript path, run a quick sync so the latest turns are recorded before sharing:
   ```bash
   node <plugin-root>/scripts/manage.mjs sync --conversation "<conversation-id>" --transcript "<transcript-path>" --cwd "<workspace-root>"
   ```

2. **Execute the requested sharing action**:
   - **Share with the active Delta organization** (and get the join URL):
     ```bash
     node <plugin-root>/scripts/manage.mjs share --conversation "<conversation-id>"
     ```
   - **Invite specific people by email**:
     ```bash
     node <plugin-root>/scripts/manage.mjs invite alice@example.com bob@example.com --conversation "<conversation-id>"
     ```
   - **Make a shared thread private again**:
     ```bash
     node <plugin-root>/scripts/manage.mjs unshare --conversation "<conversation-id>"
     ```
   - If the user provides an explicit Delta thread ID, pass `--thread "<thread-id>"` instead of `--conversation`.

3. **Report the result**:
   Present the thread ID, visibility state, and clickable Delta join URL (`https://delta.dev/...`) returned by the command. Remind the user that sharing uploads the recorded thread and attached worktree changes to their active Delta organization.
