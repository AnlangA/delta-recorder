---
name: delta-notes
description: >-
  Leave, list, show, or remove persistent Zed Delta notes on file line ranges
  (`delta note`), query line-level Git and AI tool-call attribution
  (`delta blame`), or alias rewritten commits after rebase/squash
  (`delta commit alias`). Use when the user asks to annotate code with Delta
  notes, inspect who or which agent wrote lines, or preserve attribution across
  rebased commits.
---

# Delta Code Notes, Blame & Commit Aliasing

Prefer the bundled `delta-recorder_delta` MCP server tools (`delta_note`, `delta_blame`); fall back to `node <plugin-root>/scripts/manage.mjs note|blame|commit-alias ...`.

## Instructions

1. **Inspect existing note kinds before adding new notes**:
   - Call `delta_note` with `{ "action": "kinds", "repository": "<repo-root>" }` so you reuse established kinds (such as `todo`, `review`, `rationale`, `decision`).

2. **List, read, add, or remove file notes**:
   - List on a file or line range: `{ "action": "list", "file": "src/main.rs", "kind": "review", "lines": ["1,80"], "repository": "<repo-root>" }`.
   - Show a specific note: `{ "action": "show", "noteId": "<note-id>", "repository": "<repo-root>" }`.
   - Add a note: `{ "action": "add", "file": "src/main.rs", "kind": "rationale", "lines": ["12,24"], "text": "...", "repository": "<repo-root>" }`.
   - Remove a note (affects everyone; confirm if destructive): `{ "action": "remove", "noteId": "<note-id>", "repository": "<repo-root>" }`.

3. **Query Delta blame (Git commits + captured AI tool calls)**:
   - Call `delta_blame` with `{ "action": "blame", "file": "src/main.rs", "repository": "<repo-root>", "lines": "1,60" }` (supports optional `revision` and `jsonVersion`: `"v1"` | `"v2"`).

4. **Preserve notes and attribution after rebase, squash, or cherry-pick**:
   - Call `delta_blame` with `{ "action": "commit_alias", "from": "<old-rev-or-range>", "to": "<new-rev-or-range>", "repository": "<repo-root>" }`.
