import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_LOG_BYTES = 512 * 1024;

export const DEFAULT_CONFIG = Object.freeze({
  paused: false,
  autoAttachWorktree: true,
  recordThinking: true,
  recordToolOutput: true,
  recordImages: true,
  recordFiles: true,
  recordDiffs: true,
  recordSummaries: true,
  recordToolMedia: true,
  captureEdits: false,
  source: 'antigravity',
  producerName: 'Antigravity',
  organization: null,
  visibility: 'private',
});

const DEFAULT_FALLBACK_DIR = () => path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'delta-recorder');
const BREADCRUMB_FILENAME = '.active-data-dir';

function recordActiveDataDirBreadcrumb(activeDir) {
  try {
    const fallbackDir = DEFAULT_FALLBACK_DIR();
    if (path.resolve(activeDir).toLowerCase() === path.resolve(fallbackDir).toLowerCase()) {
      return;
    }
    ensureDir(fallbackDir);
    const breadcrumb = path.join(fallbackDir, BREADCRUMB_FILENAME);
    let existing = '';
    try { existing = fs.readFileSync(breadcrumb, 'utf8').trim(); } catch { /* ignore */ }
    if (existing !== activeDir) {
      fs.writeFileSync(breadcrumb, `${activeDir}\n`, 'utf8');
    }
  } catch {
    // Breadcrumb is best-effort only.
  }
}

function readActiveDataDirBreadcrumb() {
  try {
    const breadcrumb = path.join(DEFAULT_FALLBACK_DIR(), BREADCRUMB_FILENAME);
    const saved = fs.readFileSync(breadcrumb, 'utf8').trim();
    if (saved && fs.existsSync(saved)) {
      return saved;
    }
  } catch {
    // Ignore missing breadcrumb.
  }
  return null;
}

/**
 * Resolve the persistent writable data directory for Delta Recorder.
 * Prefers explicit override -> Antigravity's PLUGIN_DATA -> remembered PLUGIN_DATA breadcrumb -> user fallback.
 */
export function resolveDataDir({ env = process.env, artifactDirectoryPath } = {}) {
  const explicit = env.DELTA_RECORDER_DATA_DIR?.trim();
  if (explicit) return path.resolve(explicit);

  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    const resolved = path.resolve(pluginData);
    recordActiveDataDirBreadcrumb(resolved);
    return resolved;
  }

  const remembered = readActiveDataDirBreadcrumb();
  if (remembered) return remembered;

  if (artifactDirectoryPath) {
    return path.join(path.resolve(artifactDirectoryPath), 'scratch', 'delta-recorder');
  }

  return DEFAULT_FALLBACK_DIR();
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Atomically write JSON to disk using a unique temp file + rename.
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.copyFileSync(tmpPath, filePath);
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}

export function sanitizeConversationId(conversationId) {
  const safe = String(conversationId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
  return safe.slice(0, 120) || 'unknown';
}

export function configPath(dataDir) {
  return path.join(dataDir, 'config.json');
}

export function loadConfig(dataDir) {
  const saved = readJsonSafe(configPath(dataDir));
  if (!saved || typeof saved !== 'object') {
    return { ...DEFAULT_CONFIG };
  }
  return { ...DEFAULT_CONFIG, ...saved };
}

export function saveConfig(dataDir, patch) {
  const next = { ...loadConfig(dataDir), ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(configPath(dataDir), next);
  return next;
}

export function sessionFilePath(dataDir, conversationId) {
  return path.join(dataDir, 'sessions', `${sanitizeConversationId(conversationId)}.json`);
}

export function createInitialSessionState(conversationId) {
  return {
    version: 1,
    conversationId,
    threadId: null,
    threadUrl: null,
    lastVersion: null,
    nextSequence: 1,
    activeTurnSequence: null,
    titleSet: false,
    title: null,
    titleSource: null,
    isSubagent: false,
    parentConversationId: null,
    lastTranscriptStep: -1,
    attachedRepos: [],
    recordedToolCalls: {},
    recordedUserSteps: [],
    lastUserPromptHash: null,
    lastRecordedUserHash: null,
    lastTurnUserText: null,
    lastTurnAgentText: null,
    touchedFiles: [],
    workspacePaths: [],
    transcriptPath: null,
    paused: false,
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export function loadSessionState(dataDir, conversationId) {
  const file = sessionFilePath(dataDir, conversationId);
  const saved = readJsonSafe(file);
  if (!saved || typeof saved !== 'object') {
    return createInitialSessionState(conversationId);
  }
  return {
    ...createInitialSessionState(conversationId),
    ...saved,
    attachedRepos: Array.isArray(saved.attachedRepos) ? saved.attachedRepos : [],
    recordedToolCalls: saved.recordedToolCalls && typeof saved.recordedToolCalls === 'object'
      ? saved.recordedToolCalls
      : {},
    recordedUserSteps: Array.isArray(saved.recordedUserSteps) ? saved.recordedUserSteps : [],
    touchedFiles: Array.isArray(saved.touchedFiles) ? saved.touchedFiles : [],
    workspacePaths: Array.isArray(saved.workspacePaths) ? saved.workspacePaths : [],
  };
}

export function saveSessionState(dataDir, state) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  writeJsonAtomic(sessionFilePath(dataDir, state.conversationId), next);
  return next;
}

export function listSessionStates(dataDir) {
  const sessionsDir = path.join(dataDir, 'sessions');
  try {
    const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    const states = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const data = readJsonSafe(path.join(sessionsDir, entry.name));
      if (data && data.conversationId) {
        states.push(data);
      }
    }
    states.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return states;
  } catch {
    return [];
  }
}

export function logFilePath(dataDir) {
  return path.join(dataDir, 'delta-recorder.log');
}

export function appendLog(dataDir, level, message, detail) {
  try {
    ensureDir(dataDir);
    const file = logFilePath(dataDir);
    try {
      const stat = fs.statSync(file);
      if (stat.size > MAX_LOG_BYTES) {
        const rotated = `${file}.1`;
        try { fs.unlinkSync(rotated); } catch { /* ignore */ }
        fs.renameSync(file, rotated);
      }
    } catch {
      // File does not exist yet.
    }
    const suffix = detail !== undefined ? ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '';
    const line = `${new Date().toISOString()} [${level}] ${message}${suffix}\n`;
    fs.appendFileSync(file, line, 'utf8');
  } catch {
    // Logging must never break hook execution.
  }
}

export function readRecentLogs(dataDir, maxLines = 30) {
  try {
    const raw = fs.readFileSync(logFilePath(dataDir), 'utf8');
    const lines = raw.trim().split(/\r?\n/);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}
