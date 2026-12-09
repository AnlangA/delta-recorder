import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SUPPORTED_CONTRACT_MIN = 8;
export const SUPPORTED_CONTRACT_MAX = 13;
export const DEFAULT_SOURCE = 'antigravity';
export const DEFAULT_PRODUCER_NAME = 'Antigravity';

function isExecutableFile(filePath, platform) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') {
      const ext = path.extname(filePath).toLowerCase();
      return ext === '.exe' || ext === '.cmd' || ext === '.bat';
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the Delta CLI executable across Windows, macOS, and Linux.
 * Explicitly skips Windows `.lnk` shortcuts that may appear on PATH.
 */
export function findDeltaBinary(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  const explicit = env.DELTA_BIN?.trim();
  if (explicit && isExecutableFile(explicit, platform)) {
    return explicit;
  }

  const pathEnv = env.PATH || env.Path || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const names = platform === 'win32' ? ['delta.exe', 'delta.cmd', 'delta.bat'] : ['delta'];

  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }

  const fallbackCandidates = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    fallbackCandidates.push(
      path.join(localAppData, 'Programs', 'Delta', 'bin', 'delta.exe'),
      path.join(homeDir, '.local', 'bin', 'delta.exe'),
    );
  } else if (platform === 'darwin') {
    fallbackCandidates.push(
      path.join(homeDir, '.local', 'bin', 'delta'),
      '/Applications/Delta.app/Contents/MacOS/delta',
      '/opt/homebrew/bin/delta',
      '/usr/local/bin/delta',
    );
  } else {
    fallbackCandidates.push(
      path.join(homeDir, '.local', 'bin', 'delta'),
      '/usr/local/bin/delta',
      '/usr/bin/delta',
    );
  }

  for (const candidate of fallbackCandidates) {
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }

  return null;
}

export function runCommandSync(binary, args, { input, cwd, timeoutMs = 5000, env } = {}) {
  try {
    const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
    const execBin = isWinBatch ? (process.env.ComSpec || 'cmd.exe') : binary;
    const execArgs = isWinBatch ? ['/d', '/c', binary, ...args] : args;
    const stdout = execFileSync(execBin, execArgs, {
      input,
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env || process.env,
    });
    return { ok: true, code: 0, stdout: stdout || '', stderr: '' };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.status === 'number' ? err.status : -1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message || err),
      timedOut: Boolean(err.killed && err.signal),
    };
  }
}

export function parseJsonLines(text) {
  const items = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      items.push(JSON.parse(line));
    } catch {
      // Ignore non-JSON trailing lines.
    }
  }
  return items;
}

export function parseSingleJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = parseJsonLines(trimmed);
    return lines.length > 0 ? lines[lines.length - 1] : null;
  }
}

export function extractErrorMessage(result) {
  const parsed = parseSingleJson(result.stdout) || parseSingleJson(result.stderr);
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error && typeof parsed.error.message === 'string') return parsed.error.message;
    if (typeof parsed.message === 'string') return parsed.message;
  }
  return (result.stderr || result.stdout || `exit code ${result.code}`).trim();
}

export function getDeltaVersion(bin) {
  const res = runCommandSync(bin, ['--version'], { timeoutMs: 3000 });
  if (!res.ok) return null;
  return res.stdout.trim() || null;
}

export function checkContract(bin) {
  const res = runCommandSync(bin, ['--json', 'thread', 'contract'], { timeoutMs: 3000 });
  if (!res.ok) {
    return { ok: false, error: extractErrorMessage(res) };
  }
  const data = parseSingleJson(res.stdout);
  if (!data || data.operation !== 'contract' || typeof data.min !== 'number' || typeof data.max !== 'number') {
    return { ok: false, error: 'Unexpected contract response from delta CLI' };
  }
  const compatible = data.min <= SUPPORTED_CONTRACT_MAX && data.max >= SUPPORTED_CONTRACT_MIN;
  return { ok: compatible, min: data.min, max: data.max, error: compatible ? null : `Incompatible contract range ${data.min}..${data.max}` };
}

export function checkAuthStatus(bin) {
  const res = runCommandSync(bin, ['--json', 'auth', 'status'], { timeoutMs: 4000 });
  if (!res.ok) {
    return { signedIn: false, error: extractErrorMessage(res) };
  }
  const data = parseSingleJson(res.stdout);
  if (!data || typeof data !== 'object') {
    return { signedIn: false, error: 'Invalid auth status JSON' };
  }
  const signedIn = data.status === 'signed_in';
  return {
    signedIn,
    status: data.status || 'unknown',
    login: data.account?.login || null,
    accountId: data.account?.account_id || null,
    raw: data,
  };
}

export function listOrganizations(bin) {
  const res = runCommandSync(bin, ['--json', 'org', 'list'], { timeoutMs: 4000 });
  if (!res.ok) {
    return { ok: false, organizations: [], error: extractErrorMessage(res) };
  }
  const data = parseSingleJson(res.stdout);
  return {
    ok: true,
    organizations: Array.isArray(data?.organizations) ? data.organizations : [],
  };
}

export function createOrReuseThread(bin, {
  source = DEFAULT_SOURCE,
  externalId,
  organization,
  visibility,
  parentThreadId,
  childName,
  sharedWorktrees = false,
  timeoutMs = 5000,
}) {
  // Note: Delta CLI forbids combining `--source` with `--title`; set titles via `session_info_update`.
  const args = ['--json', 'thread', 'create', '--source', source, '--external-id', externalId];
  if (parentThreadId) {
    args.push('--parent', parentThreadId);
    if (childName) args.push('--name', childName);
    if (sharedWorktrees) args.push('--shared-worktrees');
  } else {
    if (organization) args.push('--organization', organization);
    if (visibility) args.push('--visibility', visibility);
  }

  const res = runCommandSync(bin, args, { timeoutMs });
  if (!res.ok) {
    return { ok: false, error: extractErrorMessage(res) };
  }
  const data = parseSingleJson(res.stdout);
  if (!data || typeof data.thread_id !== 'string') {
    return { ok: false, error: `Unexpected thread create output: ${res.stdout.trim()}` };
  }
  return {
    ok: true,
    threadId: data.thread_id,
    created: Boolean(data.created),
    raw: data,
  };
}

export function getThreadStatus(bin, {
  threadId,
  source = DEFAULT_SOURCE,
  externalId,
  timeoutMs = 5000,
}) {
  const args = ['--json', 'thread', 'status', threadId, '--source', source, '--external-id', externalId];
  const res = runCommandSync(bin, args, { timeoutMs });
  if (!res.ok) {
    return { ok: false, error: extractErrorMessage(res) };
  }
  const data = parseSingleJson(res.stdout);
  if (!data || typeof data.thread_id !== 'string') {
    return { ok: false, error: 'Unexpected thread status output' };
  }
  const nextSequence = typeof data.producer?.next_sequence === 'number' && data.producer.next_sequence >= 1
    ? data.producer.next_sequence
    : 1;
  return {
    ok: true,
    threadId: data.thread_id,
    title: data.title || null,
    url: data.url || null,
    visibility: data.visibility || null,
    upload: data.upload || null,
    access: data.access || null,
    worktrees: data.worktrees || null,
    producer: data.producer || null,
    nextSequence,
    raw: data,
  };
}

const MAX_BATCH_BYTES = 1_500_000;

/**
 * Append schema-1 JSONL records to a Delta thread in bounded batches.
 * Defaults to `--acknowledge local` so synchronous lifecycle hooks never stall on network sync.
 */
export function appendThreadRecords(bin, {
  threadId,
  source = DEFAULT_SOURCE,
  externalId,
  producerName = DEFAULT_PRODUCER_NAME,
  acknowledge = 'local',
  records,
  timeoutMs = 6000,
}) {
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: true, acceptedCount: 0, receipts: [], nextSequence: null, fencedTurns: [] };
  }

  // Split into safe chunks below Delta's 2 MiB batch threshold.
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (const record of records) {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (current.length > 0 && currentBytes + bytes > MAX_BATCH_BYTES) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push({ record, line });
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);

  const receipts = [];
  const fencedTurns = [];
  let acceptedCount = 0;
  let lastNextSequence = null;

  for (const batch of batches) {
    const input = batch.map((b) => b.line).join('');
    const args = [
      '--json',
      'thread',
      'append',
      threadId,
      '--source',
      source,
      '--external-id',
      externalId,
      '--producer-name',
      producerName,
      '--acknowledge',
      acknowledge,
    ];
    const res = runCommandSync(bin, args, { input, timeoutMs });
    const parsed = parseJsonLines(res.stdout);
    for (const receipt of parsed) {
      if (receipt && receipt.operation === 'appended' && receipt.thread_id === threadId) {
        receipts.push(receipt);
        acceptedCount += 1;
        if (typeof receipt.next_sequence === 'number') {
          lastNextSequence = Math.max(lastNextSequence ?? 0, receipt.next_sequence);
        }
        if (receipt.disposition === 'fenced' && typeof receipt.turn_sequence === 'number') {
          fencedTurns.push(receipt.turn_sequence);
        }
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        acceptedCount,
        receipts,
        nextSequence: lastNextSequence,
        fencedTurns,
        error: extractErrorMessage(res),
      };
    }
  }

  return {
    ok: true,
    acceptedCount,
    receipts,
    nextSequence: lastNextSequence,
    fencedTurns,
  };
}

export function findGitRoot(directory) {
  if (!directory) return null;
  try {
    if (!fs.existsSync(directory)) return null;
  } catch {
    return null;
  }
  const res = runCommandSync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { timeoutMs: 2500 });
  if (!res.ok) return null;
  const root = res.stdout.trim();
  return root ? path.resolve(root) : null;
}

export function hasGitCommits(repoRoot) {
  const res = runCommandSync('git', ['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'], { timeoutMs: 2000 });
  return res.ok;
}

export function createAndAttachWorktree(bin, { threadId, repoRoot, timeoutMs = 5000 }) {
  if (!repoRoot || !hasGitCommits(repoRoot)) {
    return { ok: false, skipped: true, reason: 'Repository has no HEAD commit yet' };
  }
  const created = runCommandSync(bin, ['--json', 'worktree', 'create', repoRoot], { timeoutMs });
  if (!created.ok) {
    return { ok: false, error: extractErrorMessage(created) };
  }
  const createdData = parseSingleJson(created.stdout);
  const reference = createdData?.reference || createdData?.worktree_id;
  if (!reference) {
    return { ok: false, error: 'worktree create did not return a reference' };
  }
  const attached = runCommandSync(bin, ['--json', 'worktree', 'attach', '--thread', threadId, reference], { timeoutMs });
  if (!attached.ok) {
    return { ok: false, error: extractErrorMessage(attached) };
  }
  const attachedData = parseSingleJson(attached.stdout);
  return {
    ok: true,
    reference: attachedData?.reference || reference,
    raw: attachedData,
  };
}

export function shareThread(bin, threadId, timeoutMs = 10000) {
  const res = runCommandSync(bin, ['--json', 'thread', 'share', threadId], { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function unshareThread(bin, threadId, timeoutMs = 10000) {
  const res = runCommandSync(bin, ['--json', 'thread', 'unshare', threadId], { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function inviteToThread(bin, threadId, emails, timeoutMs = 10000) {
  const res = runCommandSync(bin, ['--json', 'thread', 'invite', threadId, ...emails], { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function listThreads(bin, limit = 20, timeoutMs = 6000) {
  const res = runCommandSync(bin, ['--json', 'thread', 'list'], { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  const data = parseSingleJson(res.stdout);
  if (typeof limit === 'number' && limit > 0) {
    if (Array.isArray(data)) {
      return { ok: true, data: data.slice(0, limit) };
    }
    if (data && Array.isArray(data.threads)) {
      return { ok: true, data: { ...data, threads: data.threads.slice(0, limit) } };
    }
  }
  return { ok: true, data };
}

export function showThread(bin, threadId, format = 'summarize', timeoutMs = 6000) {
  const res = runCommandSync(bin, ['--json', 'thread', 'show', '--format', format, threadId], { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function searchThreads(bin, query, timeoutMs = 6000) {
  const res = runCommandSync(bin, ['--json', 'thread', 'search', query], { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function deleteThread(bin, threadId, force = true, timeoutMs = 6000) {
  const args = ['--json', 'thread', 'delete', threadId];
  if (force) args.push('--force');
  const res = runCommandSync(bin, args, { timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function blameFile(bin, filePath, cwd, timeoutMs = 6000) {
  const res = runCommandSync(bin, ['--json', 'blame', filePath], { cwd, timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}
