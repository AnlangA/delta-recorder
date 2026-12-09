---
name: delta-worktrees
description: >-
  List, create, attach, detach, diff, merge, mount, or separate Zed Delta
  shared worktrees, or sync untracked directories with `delta add`. Use when
  the user asks about Delta worktrees, syncing uncommitted/untracked files,
  previewing worktree merge diffs, or managing checkouts across threads.
---

# Manage Delta Worktrees & Untracked File Sync

Prefer the bundled `delta-recorder_delta` MCP server tool `delta_worktree`; fall back to `node <plugin-root>/scripts/manage.mjs worktree ...` or `manage.mjs add ...`.

## Instructions

1. **List worktrees**:
   - Standalone local worktrees: `delta_worktree` with `{ "action": "list" }`.
   - Worktrees attached to a specific shared thread: `{ "action": "list", "threadId": "<thread-id>" }`.

2. **Create, attach, or detach worktrees**:
   - Create: `{ "action": "create", "repository": "<repo-path>", "revision": "HEAD" }`.
   - Attach to thread: `{ "action": "attach", "reference": "<worktree-ref>", "threadId": "<thread-id>" }`.
   - Detach from thread: `{ "action": "detach", "reference": "<worktree-ref>", "threadId": "<thread-id>" }`.

3. **Preview diffs & merge timelines**:
   - Diff worktree (or preview a merge without modifying files): `{ "action": "diff", "reference": "<worktree-ref>", "mergeSource": "<source-ref>" }`.
   - Merge timelines: `{ "action": "merge", "reference": "<source-ref>", "destinationReference": "<dest-ref>" }`.

4. **Mount, live-sync existing checkouts, or separate checkouts**:
   - Live background checkout sync (keeps `delta worktree mount --existing-checkout` or `delta thread mount` running while Antigravity is open so uncommitted local edits sync live): call `delta_live` with `action: "mount_checkout"` (`reference`, `directory`), `action: "mount_thread"` (`threadId`), `action: "list_mounts"`, or `action: "unmount"` (`mountId`).
   - One-shot CLI mount: `delta_worktree` with `{ "action": "mount", "reference": "<worktree-ref>", "directory": "<dir>", "existingCheckout": false }`.
   - Separate shared checkout: `{ "action": "separate", "directory": "<checkout-dir>" }`.

5. **Sync untracked directories/files (`delta add`)**:
   - When new directories contain files not yet tracked by Git, call `delta_worktree` with `{ "action": "add", "paths": ["path/to/dir"], "directory": "<workspace-root>", "force": false }` (use `force: true` only when explicitly asked to include gitignored files).
