import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_TEXT_BYTES = 200 * 1024;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
export const MAX_RESOURCE_TEXT_BYTES = 512 * 1024;
export const MAX_RESOURCE_BLOB_BYTES = 6 * 1024 * 1024;
export const TITLE_MAX_CHARS = 80;

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

const TEXT_RESOURCE_MIME_BY_EXT = {
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.sql': 'application/sql',
  '.log': 'text/plain',
  '.ini': 'text/plain',
  '.env': 'text/plain',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.java': 'text/x-java',
  '.sh': 'text/x-shellscript',
  '.ps1': 'text/plain',
};

const BINARY_RESOURCE_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.parquet': 'application/vnd.apache.parquet',
  '.sqlite': 'application/vnd.sqlite3',
  '.db': 'application/octet-stream',
};

const LEADING_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+/i;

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
 * Derive a concise single-line Delta thread title from a prompt or task string.
 * Strips a leading bare conversation UUID if descriptive text follows it.
 */
export function deriveThreadTitle(text, maxChars = TITLE_MAX_CHARS) {
  let clean = extractUserRequest(text)
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (LEADING_UUID_RE.test(clean)) {
    const withoutUuid = clean.replace(LEADING_UUID_RE, '').trim();
    if (withoutUuid) clean = withoutUuid;
  }
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

/**
 * Unescape a protobuf text-format double-quoted string (including UTF-8 octal escapes).
 */
export function unescapeProtoTextString(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = raw[i + 1];
    if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 2 < raw.length && raw[i + 2] >= '0' && raw[i + 2] <= '7') oct += raw[i + 2];
      if (i + 3 < raw.length && oct.length === 2 && raw[i + 3] >= '0' && raw[i + 3] <= '7') oct += raw[i + 3];
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length;
    } else if (next === 'n') {
      bytes.push(0x0a);
      i += 1;
    } else if (next === 'r') {
      bytes.push(0x0d);
      i += 1;
    } else if (next === 't') {
      bytes.push(0x09);
      i += 1;
    } else if (next === '"' || next === "'" || next === '\\') {
      bytes.push(next.charCodeAt(0));
      i += 1;
    } else {
      bytes.push(...Buffer.from(next, 'utf8'));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parse `title:"..."` from an Antigravity annotation `.pbtxt` file.
 */
export function parseAnnotationTitle(pbtxt) {
  if (typeof pbtxt !== 'string' || !pbtxt) return null;
  const match = /(?:^|[\s{])title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(pbtxt);
  if (!match) return null;
  const decoded = unescapeProtoTextString(match[1]).replace(/\s+/g, ' ').trim();
  return decoded || null;
}

/**
 * Infer Antigravity's appData directory (e.g. ~/.gemini/antigravity) from hook paths or env.
 */
export function inferAntigravityAppDataDirs({ transcriptPath, artifactDirectoryPath, env = process.env, homeDir = os.homedir() } = {}) {
  const dirs = [];
  const add = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!dirs.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
      dirs.push(resolved);
    }
  };

  if (env.ANTIGRAVITY_APP_DATA_DIR?.trim()) {
    add(env.ANTIGRAVITY_APP_DATA_DIR.trim());
  }

  for (const p of [artifactDirectoryPath, transcriptPath]) {
    if (!p) continue;
    const normalized = path.resolve(p);
    const parts = normalized.split(path.sep);
    const brainIdx = parts.lastIndexOf('brain');
    if (brainIdx > 0) {
      add(parts.slice(0, brainIdx).join(path.sep) || path.sep);
    }
  }

  const geminiRoot = path.join(homeDir, '.gemini');
  add(path.join(geminiRoot, 'antigravity'));
  add(path.join(geminiRoot, 'antigravity-cli'));
  add(path.join(geminiRoot, 'antigravity-ide'));
  return dirs;
}

/**
 * Read Antigravity's real conversation title from `annotations/<conversationId>.pbtxt`.
 */
export function readAntigravityTitle(conversationId, { transcriptPath, artifactDirectoryPath, env = process.env, homeDir = os.homedir() } = {}) {
  if (!conversationId) return null;
  const appDirs = inferAntigravityAppDataDirs({ transcriptPath, artifactDirectoryPath, env, homeDir });
  for (const appDir of appDirs) {
    const file = path.join(appDir, 'annotations', `${conversationId}.pbtxt`);
    try {
      const content = fs.readFileSync(file, 'utf8');
      const title = parseAnnotationTitle(content);
      if (title) return title;
    } catch {
      // File does not exist in this appData dir; try next.
    }
  }
  return null;
}

/**
 * Extract local uploaded file/image/audio/document paths from Antigravity's `<ADDITIONAL_METADATA>`.
 */
export function extractUploadedAttachmentPaths(raw) {
  if (typeof raw !== 'string') return [];
  const metaMatch = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i.exec(raw);
  const section = metaMatch ? metaMatch[1] : raw;

  const paths = [];
  const seen = new Set();
  const re = /The user has uploaded \d+ (?:image|file|video|audio|document|attachment)\(s\):\s*([\s\S]*?)(?:\r?\n\s*(?:You can embed|NOTE:|The user has uploaded|$)|$)/gi;
  let match;
  while ((match = re.exec(section)) !== null) {
    for (const line of match[1].split(/\r?\n/)) {
      const m = /^\s*-\s+(.+?)\s*$/.exec(line);
      if (m && m[1]) {
        const clean = m[1].trim();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          paths.push(clean);
        }
      }
    }
  }
  return paths;
}

/** Backward-compatible alias for image path extraction. */
export function extractUploadedImagePaths(raw) {
  return extractUploadedAttachmentPaths(raw).filter((p) => Boolean(IMAGE_MIME_BY_EXT[path.extname(p).toLowerCase()]));
}

function normalizeLocalFilePath(filePath) {
  if (typeof filePath !== 'string') return '';
  let clean = filePath.trim();
  if (clean.startsWith('file:///')) {
    clean = decodeURIComponent(clean.slice(8));
    // Preserve leading slash on POSIX (`file:///home/...` -> `/home/...`), strip only before Windows drive `C:/`.
    if (!/^[A-Za-z]:[\\/]/.test(clean) && !clean.startsWith('/')) {
      clean = `/${clean}`;
    }
  }
  return clean;
}

/**
 * Load a local image file into an ACP schema-1 inline image content block.
 */
export function loadImageContentBlock(filePath, maxBytes = MAX_IMAGE_BYTES) {
  const cleanPath = normalizeLocalFilePath(filePath);
  if (!cleanPath) return null;
  const ext = path.extname(cleanPath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) return null;
  try {
    const stat = fs.statSync(cleanPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    const data = fs.readFileSync(cleanPath).toString('base64');
    return { type: 'image', data, mimeType };
  } catch {
    return null;
  }
}

/**
 * Load ANY supported local file (image, audio, CSV/text/code, PDF/XLSX/DOCX/binary)
 * into a Delta schema-1 ACP content block (`image`, `audio`, or `resource`).
 */
export function loadFileContentBlock(filePath, {
  allowImages = true,
  allowFiles = true,
  maxImageBytes = MAX_IMAGE_BYTES,
  maxAudioBytes = MAX_AUDIO_BYTES,
  maxTextBytes = MAX_RESOURCE_TEXT_BYTES,
  maxBlobBytes = MAX_RESOURCE_BLOB_BYTES,
} = {}) {
  const cleanPath = normalizeLocalFilePath(filePath);
  if (!cleanPath) return null;

  const ext = path.extname(cleanPath).toLowerCase();
  const baseName = path.basename(cleanPath) || 'attachment';

  if (IMAGE_MIME_BY_EXT[ext]) {
    if (!allowImages) return null;
    return loadImageContentBlock(cleanPath, maxImageBytes);
  }

  if (!allowFiles) return null;

  try {
    const stat = fs.statSync(cleanPath);
    if (!stat.isFile() || stat.size === 0) return null;

    if (AUDIO_MIME_BY_EXT[ext]) {
      if (stat.size > maxAudioBytes) return null;
      return {
        type: 'audio',
        data: fs.readFileSync(cleanPath).toString('base64'),
        mimeType: AUDIO_MIME_BY_EXT[ext],
      };
    }

    const uri = `urn:antigravity:document:${encodeURIComponent(baseName)}`;

    if (TEXT_RESOURCE_MIME_BY_EXT[ext]) {
      const mimeType = TEXT_RESOURCE_MIME_BY_EXT[ext];
      const rawText = fs.readFileSync(cleanPath, 'utf8');
      return {
        type: 'resource',
        resource: {
          uri,
          mimeType,
          text: truncateUtf8(rawText, maxTextBytes),
        },
      };
    }

    // Binary documents (PDF, XLSX, DOCX, ZIP, etc.) or unknown file extensions.
    if (stat.size > maxBlobBytes) {
      return {
        type: 'resource_link',
        uri,
        name: baseName,
        mimeType: BINARY_RESOURCE_MIME_BY_EXT[ext] || 'application/octet-stream',
        size: stat.size,
        description: `Attachment exceeds ${Math.round(maxBlobBytes / (1024 * 1024))} MiB inline limit (${stat.size} bytes)`,
      };
    }

    return {
      type: 'resource',
      resource: {
        uri,
        mimeType: BINARY_RESOURCE_MIME_BY_EXT[ext] || 'application/octet-stream',
        blob: fs.readFileSync(cleanPath).toString('base64'),
      },
    };
  } catch {
    return null;
  }
}

/**
 * Detect whether a transcript belongs to an Antigravity subagent by inspecting step 0's SYSTEM_MESSAGE.
 */
export function detectSubagentFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const first = steps[0];
  if (!first || first.step_index !== 0 || first.type !== 'SYSTEM_MESSAGE' || typeof first.content !== 'string') {
    return null;
  }
  const msgMatch = /\[Message\][^\n]*?\bsender=([0-9a-f-]{36})\b[^\n]*?\bcontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i.exec(first.content);
  if (!msgMatch) return null;
  const parentConversationId = msgMatch[1];
  const taskText = msgMatch[2].trim();
  const firstLine = taskText.split(/\r?\n/).find((l) => l.trim()) || taskText;
  const taskTitle = deriveThreadTitle(firstLine, 68);
  return {
    parentConversationId,
    taskText,
    taskTitle: taskTitle ? `Subagent: ${taskTitle}` : 'Subagent task',
  };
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

export const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

export function extractToolTargetPath(rawArgs) {
  const args = normalizeToolArgs(rawArgs);
  return strField(args, 'Path', 'TargetFile', 'AbsolutePath', 'file_path', 'path');
}

/**
 * Synthesize an ACP structured `diff` (`git_patch`) block for file-editing tools
 * so Delta Desktop renders colored unified diffs directly inside tool cards.
 */
export function buildToolDiffContent(toolName, rawArgs, workspaceRoot) {
  if (!EDIT_TOOL_NAMES.has(toolName)) return [];
  const args = normalizeToolArgs(rawArgs);
  const filePath = extractToolTargetPath(args);
  if (!filePath || /[\r\n]/.test(filePath)) return [];

  const shown = toPosix(displayPath(filePath, workspaceRoot) || filePath).replace(/^\/+/, '');
  const normalizedPath = toPosix(filePath);
  const hunks = [];
  let operation = 'modify';

  if (toolName === 'write_file' || toolName === 'write_to_file') {
    const content = typeof args.Content === 'string'
      ? args.Content
      : (typeof args.CodeContent === 'string' ? args.CodeContent : null);
    if (content === null) return [];
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const limited = lines.slice(0, 400);
    if (args.Overwrite === false || args.Append !== true) {
      operation = args.Overwrite ? 'modify' : 'add';
    }
    const body = limited.map((l) => `+${l}`).join('\n');
    const suffix = lines.length > limited.length ? `\n+... (${lines.length - limited.length} more lines)` : '';
    hunks.push(`@@ -0,0 +1,${limited.length} @@\n${body}${suffix}`);
  } else {
    const pairs = [];
    if (Array.isArray(args.Edits)) {
      for (const e of args.Edits) {
        if (e && typeof e === 'object' && typeof e.Target === 'string' && typeof e.Replacement === 'string') {
          pairs.push({ target: e.Target, replacement: e.Replacement });
        }
      }
    } else if (Array.isArray(args.ReplacementChunks)) {
      for (const c of args.ReplacementChunks) {
        if (c && typeof c === 'object' && typeof c.TargetContent === 'string' && typeof c.ReplacementContent === 'string') {
          pairs.push({ target: c.TargetContent, replacement: c.ReplacementContent, startLine: c.StartLine });
        }
      }
    } else if (typeof args.Target === 'string' && typeof args.Replacement === 'string') {
      pairs.push({ target: args.Target, replacement: args.Replacement });
    } else if (typeof args.TargetContent === 'string' && typeof args.ReplacementContent === 'string') {
      pairs.push({ target: args.TargetContent, replacement: args.ReplacementContent, startLine: args.StartLine });
    }

    if (pairs.length === 0) return [];
    for (const pair of pairs.slice(0, 20)) {
      const oldLines = pair.target.replace(/\r\n/g, '\n').split('\n');
      const newLines = pair.replacement.replace(/\r\n/g, '\n').split('\n');
      const start = Number.isInteger(pair.startLine) && pair.startLine > 0 ? pair.startLine : 1;
      const body = [
        ...oldLines.slice(0, 200).map((l) => `-${l}`),
        ...newLines.slice(0, 200).map((l) => `+${l}`),
      ].join('\n');
      hunks.push(`@@ -${start},${oldLines.length} +${start},${newLines.length} @@\n${body}`);
    }
  }

  if (hunks.length === 0) return [];
  const header = operation === 'add'
    ? `diff --git a/${shown} b/${shown}\nnew file mode 100644\n--- /dev/null\n+++ b/${shown}\n`
    : `diff --git a/${shown} b/${shown}\n--- a/${shown}\n+++ b/${shown}\n`;
  const patchText = truncateUtf8(`${header}${hunks.join('\n')}\n`, MAX_TEXT_BYTES);

  return [{
    type: 'diff',
    changes: [{ operation, path: normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}` }],
    patch: {
      format: 'git_patch',
      text: patchText,
    },
  }];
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
 * Extract inline image/media blocks from a GENERIC step's `media` array.
 */
export function extractStepMediaBlocks(step, { allowImages = true, allowFiles = true } = {}) {
  if (!step || !Array.isArray(step.media) || step.media.length === 0) return [];
  const blocks = [];
  for (const item of step.media.slice(0, 4)) {
    if (!item || typeof item !== 'object' || typeof item.uri !== 'string') continue;
    const block = loadFileContentBlock(item.uri, { allowImages, allowFiles });
    if (block) blocks.push(block);
  }
  return blocks;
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

/**
 * Build a Delta schema-1 turn & thread search summary envelope (contract >= 9)
 * so Antigravity threads become richly searchable via `delta thread search` and `delta thread ask`.
 */
export function buildSummaryEnvelope(sequence, turnSequence, { title, userText, agentText, touchedFiles = [], sourceVersion }) {
  if (!sourceVersion || typeof turnSequence !== 'number' || turnSequence < 1 || turnSequence >= sequence) {
    return null;
  }
  const cleanUser = String(userText || '').replace(/\s+/g, ' ').trim();
  const cleanAgent = String(agentText || '').replace(/\s+/g, ' ').trim();
  const turnSummary = truncateUtf8(
    cleanUser
      ? `${cleanUser.slice(0, 140)}${cleanAgent ? ` — ${cleanAgent.slice(0, 140)}` : ''}`
      : (cleanAgent.slice(0, 200) || title || 'Completed Antigravity turn'),
    450,
  ).replace(/\n… \[truncated by delta-recorder\]$/, '…');

  const generatedTitle = (title || deriveThreadTitle(cleanUser) || 'Antigravity conversation').slice(0, 180);
  const summaryText = truncateUtf8(
    [
      title ? `Topic: ${title}` : null,
      cleanUser ? `Latest request: ${cleanUser.slice(0, 300)}` : null,
      touchedFiles.length > 0 ? `Files: ${touchedFiles.slice(-8).join(', ')}` : null,
    ].filter(Boolean).join('. '),
    1800,
  );

  // Extract concise unique keywords from title + touched file basenames (skip raw URLs & noise tokens).
  const keywordSet = new Set();
  const stopWords = new Set(['https', 'http', 'www', 'com', 'org', 'net', 'edit', 'gid', 'docs', 'google']);
  for (const f of touchedFiles.slice(-8)) {
    const base = path.basename(f);
    if (base && Buffer.byteLength(base, 'utf8') <= 80) keywordSet.add(base);
  }
  const strippedPrompt = cleanUser.replace(/https?:\/\/\S+/gi, ' ').trim();
  for (const token of `${generatedTitle} ${strippedPrompt.slice(0, 200)}`.split(/[\s,.;:/\\()[\]{}"'`?!]+/)) {
    const t = token.trim();
    if (t.length >= 2 && !stopWords.has(t.toLowerCase()) && Buffer.byteLength(t, 'utf8') <= 60) {
      keywordSet.add(t);
      if (keywordSet.size >= 14) break;
    }
  }

  return {
    schemaVersion: 1,
    sequence,
    turnSequence,
    summary: {
      turnSummary,
      threadSummary: {
        generatedTitle,
        summary: summaryText || generatedTitle,
        keywords: Array.from(keywordSet).slice(0, 16),
        intents: strippedPrompt ? [strippedPrompt.slice(0, 90)] : (cleanUser ? [cleanUser.slice(0, 90)] : []),
      },
      sourceVersion,
    },
  };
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

export function buildUserMessageUpdate(messageId, text, attachmentBlocks = []) {
  const content = [];
  if (typeof text === 'string' && text.trim()) {
    content.push({ type: 'text', text: truncateUtf8(text) });
  }
  for (const block of attachmentBlocks) {
    if (block && typeof block === 'object' && typeof block.type === 'string') {
      content.push(block);
    }
  }
  if (content.length === 0) return null;
  return {
    sessionUpdate: 'user_message',
    messageId,
    content,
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

export function buildToolCallResultUpdate({ toolCallId, outputText, errorText, diffContent = [], mediaBlocks = [] }) {
  const isError = Boolean(errorText);
  const display = isError
    ? String(errorText)
    : truncateUtf8(outputText || '');

  const content = [];
  if (!isError && Array.isArray(diffContent) && diffContent.length > 0) {
    content.push(...diffContent);
  }
  if (display && (isError || diffContent.length === 0)) {
    content.push({
      type: 'content',
      content: {
        type: 'text',
        text: display,
      },
    });
  }
  if (!isError && Array.isArray(mediaBlocks)) {
    for (const block of mediaBlocks) {
      content.push({ type: 'content', content: block });
    }
  }

  const update = {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: isError ? 'failed' : 'completed',
    rawOutput: diffContent.length > 0 && !isError ? null : (display || null),
  };
  if (content.length > 0) {
    update.content = content;
  }
  return update;
}

export function buildTitleUpdate(title) {
  return {
    sessionUpdate: 'session_info_update',
    title,
  };
}
