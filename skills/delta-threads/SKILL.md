---
name: delta-threads
description: >-
  List, search, and inspect recorded Zed Delta threads, or query Delta blame
  for a file in the current Git repository. Use when the user asks to browse
  past Delta threads, search recorded agent conversations, inspect a specific
  Delta thread transcript, or see which Delta thread or tool call authored
  lines of code.
---

# Inspect Delta Threads & Blame

Use the bundled helper script `../../scripts/manage.mjs` (relative to this `SKILL.md` file) to query local and synced Delta threads and blame attribution.

## Instructions

1. **List recent Delta threads**:
   ```bash
   node <plugin-root>/scripts/manage.mjs threads --limit 20
   ```

2. **Search threads by keyword or topic**:
   ```bash
   node <plugin-root>/scripts/manage.mjs search "<query>"
   ```

3. **Inspect a specific thread's transcript**:
   ```bash
   node <plugin-root>/scripts/manage.mjs show "<thread-id>" --format summarize
   ```
   Supported `--format` options: `summarize` (default), `prose` (user prompts and agent replies), `messages`, `highlights`, `comments`, or `full`.

4. **Check Delta blame for a file** (attributes committed line ranges to Git commits and captured agent tool calls):
   ```bash
   node <plugin-root>/scripts/manage.mjs blame "<path-to-file>" --cwd "<workspace-root>"
   ```

5. **Summarize concisely**:
   Format thread lists as a compact Markdown table (Title, Thread ID, Updated/Status) and highlight relevant matches or blame attributions without dumping raw JSON unless the user asks for it.
