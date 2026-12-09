import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_TEXT_BYTES = 200 * 1024;
export const TITLE_MAX_CHARS = 120;

/**
 * Extract the clean user prompt text from Antigravity's XML-wrapped USER_INPUT content.
 */
export function extractUserRequest(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(trimmed);
  if (match) {
    return match[1].trim();
  }

  // Strip trailing metadata tags if USER_REQUEST wrapper wasn't used.
  const stripped = trimmed
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
  return stripped;
}

/**
 * Compute a short deterministic fingerprint for user prompt deduplication.
 */
export function hashText(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Derive a single-line Delta thread title from the first user prompt.
 */
export function deriveThreadTitle(text, maxChars = TITLE_MAX_CHARS) {
  const clean = extractUserRequest(text)
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

/**
 * Truncate text safely on UTF-8 byte boundary without splitting surrogate pairs.
 */
export function truncateUtf8(text, maxBytes = MAX_TEXT_BYTES) {
  const str = String(text ?? '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const suffix = '\n… [truncated by delta-recorder]';
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = Math.min(str.length, budget);
  while (end > 0 && Buffer.byteLength(str.slice(0, end), 'utf8') > budget) {
    end = Math.floor(end * 0.85);
  }
  // Avoid cutting a UTF-16 surrogate pair in half.
  if (end > 0 && end < str.length) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end) + suffix;
}

/**
 * Unwrap double-encoded JSON strings occasionally written in Antigravity transcript.jsonl tool_calls.
 */
export function unwrapTranscriptValue(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.parse(t);
    } catch {
      return value;
    }
  }
  return value;
}

export function normalizeToolArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = unwrapTranscriptValue(v);
  }
  return out;
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function isAnyAbsolute(p) {
  return /^([A-Za-z]:[\\/]|\/)/.test(p);
}

export function displayPath(filePath, workspaceRoot) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const clean = filePath.trim();
  if (!workspaceRoot) return clean;
  const rootStr = isAnyAbsolute(workspaceRoot) ? workspaceRoot : path.resolve(workspaceRoot);
  const normRoot = toPosix(rootStr).replace(/\/+$/, '');
  const normFile = toPosix(clean);
  if (normFile.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
    return normFile.slice(normRoot.length + 1);
  }
  return clean;
}

function strField(obj, ...keys) {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function numField(obj, ...keys) {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
  }
  return null;
}

function cleanTitle(title) {
  const compact = String(title || '').replace(/\s+/g, ' ').trim();
  if (compact.length <= 160) return compact;
  return `${compact.slice(0, 159)}…`;
}

/**
 * Map Antigravity tool calls to ACP tool titles and kinds for crisp rendering in Delta.
 */
export function toolInfo(name, rawArgs, workspaceRoot) {
  const args = normalizeToolArgs(rawArgs);
  const toolName = String(name || 'Tool');

  switch (toolName) {
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item': {
      const target = displayPath(strField(args, 'Path', 'AbsolutePath', 'file_path', 'path'), workspaceRoot) || 'file';
      const start = numField(args, 'StartLine', 'start_line', 'offset');
      const end = numField(args, 'EndLine', 'end_line');
      const range = start && end ? ` (${start}-${end})` : start ? ` (from line ${start})` : '';
      return { title: cleanTitle(`Read ${target}${range}`), kind: 'read' };
    }
    case 'write_file':
    case 'write_to_file': {
      const target = displayPath(strField(args, 'Path', 'TargetFile', 'file_path', 'path'), workspaceRoot) || 'file';
      return { title: cleanTitle(`Write ${target}`), kind: 'edit' };
    }
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const target = displayPath(strField(args, 'Path', 'TargetFile', 'file_path', 'path'), workspaceRoot) || 'file';
      return { title: cleanTitle(`Edit ${target}`), kind: 'edit' };
    }
    case 'run_command': {
      const summary = strField(args, 'toolSummary');
      const cmd = strField(args, 'CommandLine', 'command');
      return { title: cleanTitle(summary || cmd || 'Run command'), kind: 'execute' };
    }
    case 'manage_task': {
      const action = strField(args, 'Action', 'action') || 'manage';
      return { title: cleanTitle(`Task ${action}`), kind: 'execute' };
    }
    case 'grep_search': {
      const query = strField(args, 'Query', 'query', 'pattern');
      const target = displayPath(strField(args, 'SearchPath', 'path'), workspaceRoot);
      const parts = ['Search'];
      if (query) parts.push(`"${query}"`);
      if (target) parts.push(`in ${target}`);
      return { title: cleanTitle(parts.join(' ')), kind: 'search' };
    }
    case 'find_by_name':
    case 'list_dir': {
      const target = displayPath(strField(args, 'SearchDirectory', 'DirectoryPath', 'path'), workspaceRoot);
      const pattern = strField(args, 'Pattern', 'pattern');
      const parts = [toolName === 'list_dir' ? 'List' : 'Find'];
      if (pattern) parts.push(pattern);
      if (target) parts.push(target);
      return { title: cleanTitle(parts.join(' ')), kind: 'search' };
    }
    case 'search_web': {
      const query = strField(args, 'query');
      return { title: cleanTitle(query ? `Web search "${query}"` : 'Web search'), kind: 'fetch' };
    }
    case 'read_url_content': {
      const url = strField(args, 'Url', 'url');
      return { title: cleanTitle(url ? `Fetch ${url}` : 'Fetch URL'), kind: 'fetch' };
    }
    case 'call_mcp_tool': {
      const server = strField(args, 'ServerName');
      const mcpTool = strField(args, 'ToolName');
      const label = server && mcpTool ? `MCP ${server}:${mcpTool}` : mcpTool || server || 'MCP tool';
      return { title: cleanTitle(label), kind: 'other' };
    }
    case 'invoke_subagent': {
      const role = strField(args, 'Role', 'TypeName') || 'subagent';
      return { title: cleanTitle(`Subagent: ${role}`), kind: 'think' };
    }
    case 'update_focus': {
      const focus = strField(args, 'focus');
      return { title: cleanTitle(focus ? `Focus: ${focus}` : 'Update focus'), kind: 'think' };
    }
    case 'update_steps': {
      return { title: 'Update plan steps', kind: 'think' };
    }
    default:
      return { title: cleanTitle(toolName), kind: 'other' };
  }
}

/**
 * Convert Antigravity's `update_steps` tool arguments into an ACP `plan_update` record.
 */
export function buildPlanUpdate(rawArgs) {
  const args = normalizeToolArgs(rawArgs);
  const steps = Array.isArray(args.steps) ? args.steps : null;
  if (!steps || steps.length === 0) return null;

  const entries = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.title !== 'string' || !step.title.trim()) {
      continue;
    }
    const rawStatus = String(step.status || 'pending');
    const status = rawStatus === 'done'
      ? 'completed'
      : rawStatus === 'in_progress'
        ? 'in_progress'
        : 'pending';
    entries.push({
      content: step.title.trim(),
      priority: 'medium',
      status,
    });
  }
  if (entries.length === 0) return null;

  return {
    sessionUpdate: 'plan_update',
    plan: {
      type: 'items',
      planId: 'plan',
      entries,
    },
  };
}

/**
 * Strip Antigravity's "Created At: ...\nCompleted At: ...\n" prefix from GENERIC tool result steps.
 */
export function cleanToolResultContent(content) {
  if (typeof content !== 'string') return '';
  return content
    .replace(/^Created At:[^\r\n]*\r?\n(?:Completed At:[^\r\n]*\r?\n)?/, '')
    .trim();
}

/**
 * Read Antigravity's transcript.jsonl safely and return steps with `step_index > afterStepIndex`.
 */
export function readTranscriptSteps(transcriptPath, afterStepIndex = -1) {
  if (!transcriptPath) return { steps: [], maxStepIndex: afterStepIndex };
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return { steps: [], maxStepIndex: afterStepIndex };
  }

  const allSteps = [];
  let maxStepIndex = afterStepIndex;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const idx = typeof obj.step_index === 'number' ? obj.step_index : null;
    if (idx === null) continue;
    if (idx > maxStepIndex) maxStepIndex = idx;
    if (idx > afterStepIndex) {
      allSteps.push(obj);
    }
  }

  allSteps.sort((a, b) => a.step_index - b.step_index);
  return { steps: allSteps, maxStepIndex };
}

/**
 * Read a single specific step by step_index from transcript.jsonl (for PostToolUse output enrichment).
 */
export function readTranscriptStepByIndex(transcriptPath, targetIndex) {
  if (!transcriptPath || typeof targetIndex !== 'number') return null;
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  // Scan backwards because targetIndex is usually near the tail of the file.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj.step_index === targetIndex) return obj;
      if (obj && typeof obj.step_index === 'number' && obj.step_index < targetIndex) break;
    } catch {
      continue;
    }
  }
  return null;
}

export function buildEnvelope(sequence, update, turnSequence) {
  const env = { schemaVersion: 1, sequence };
  if (typeof turnSequence === 'number' && turnSequence >= 1) {
    env.turnSequence = turnSequence;
  }
  env.update = update;
  return env;
}

export function buildRunningUpdate() {
  return {
    sessionUpdate: 'state_update',
    state: 'running',
    _meta: {
      delta: {
        execution_location: 'local',
      },
    },
  };
}

export function buildIdleUpdate(terminationReason, errorText) {
  const update = {
    sessionUpdate: 'state_update',
    state: 'idle',
  };
  if (terminationReason === 'USER_CANCELED') {
    update.stopReason = 'cancelled';
  } else if (terminationReason === 'ERROR' || errorText) {
    update.stopReason = 'error';
    update.error = {
      code: -32603,
      message: String(errorText || 'Antigravity reported an execution error').slice(0, 500),
    };
  }
  return update;
}

export function buildUserMessageUpdate(messageId, text) {
  return {
    sessionUpdate: 'user_message',
    messageId,
    content: [{ type: 'text', text: truncateUtf8(text) }],
  };
}

export function buildAgentMessageUpdate(messageId, text) {
  return {
    sessionUpdate: 'agent_message',
    messageId,
    content: [{ type: 'text', text: truncateUtf8(text) }],
  };
}

export function buildAgentThoughtUpdate(messageId, text) {
  return {
    sessionUpdate: 'agent_thought',
    messageId,
    content: [{ type: 'text', text: truncateUtf8(text) }],
  };
}

export function buildToolCallStartUpdate({ toolCallId, name, rawArgs, workspaceRoot }) {
  const args = normalizeToolArgs(rawArgs);
  const info = toolInfo(name, args, workspaceRoot);
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    name: String(name || 'Tool'),
    title: info.title,
    kind: info.kind,
    status: 'in_progress',
    rawInput: args,
  };
}

export function buildToolCallResultUpdate({ toolCallId, outputText, errorText }) {
  const isError = Boolean(errorText);
  const display = isError
    ? String(errorText)
    : truncateUtf8(outputText || '');
  const update = {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: isError ? 'failed' : 'completed',
    rawOutput: display || null,
  };
  if (display) {
    update.content = [
      {
        type: 'content',
        content: {
          type: 'text',
          text: display,
        },
      },
    ];
  }
  return update;
}

export function buildTitleUpdate(title) {
  return {
    sessionUpdate: 'session_info_update',
    title,
  };
}
