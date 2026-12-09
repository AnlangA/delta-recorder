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
      maxBuffer: 24 * 1024 * 1024,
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

function runDeltaJson(bin, args, opts = {}) {
  const res = runCommandSync(bin, ['--json', ...args], opts);
  if (!res.ok) return { ok: false, error: extractErrorMessage(res), raw: res.stdout || res.stderr };
  const data = parseSingleJson(res.stdout);
  return { ok: true, data: data !== null ? data : res.stdout.trim() };
}

/* ============================================================================
 * Account, Auth, Organizations, App & Updates
 * ========================================================================== */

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

export function currentOrganization(bin) {
  return runDeltaJson(bin, ['org', 'current'], { timeoutMs: 4000 });
}

export function createOrganization(bin, name) {
  return runDeltaJson(bin, ['org', 'create', name], { timeoutMs: 8000 });
}

export function switchOrganization(bin, orgId) {
  return runDeltaJson(bin, ['org', 'switch', orgId], { timeoutMs: 5000 });
}

export function inviteToOrganization(bin, emails, orgId) {
  const args = ['org', 'invite'];
  if (orgId) args.push('--org', orgId);
  args.push(...emails);
  return runDeltaJson(bin, args, { timeoutMs: 10000 });
}

export function openInDelta(bin, pathOrUrl) {
  const args = ['open'];
  if (pathOrUrl) args.push(pathOrUrl);
  return runDeltaJson(bin, args, { timeoutMs: 5000 });
}

export function checkDeltaUpdate(bin) {
  return runDeltaJson(bin, ['update', '--check'], { timeoutMs: 10000 });
}

export function searchDeltaMcpTools(bin, query, { server } = {}) {
  const args = ['mcp', 'search'];
  if (server) args.push('--server', server);
  args.push(query);
  return runDeltaJson(bin, args, { timeoutMs: 8000 });
}

/* ============================================================================
 * Threads: Recording Contract & Lifecycle
 * ========================================================================== */

export function createOrReuseThread(bin, {
  source = DEFAULT_SOURCE,
  externalId,
  organization,
  visibility,
  parentThreadId,
  childName,
  sharedWorktrees = false,
  isolatedWorktrees = false,
  prompt,
  title,
  model,
  start = false,
  fromThread,
  timeoutMs = 8000,
}) {
  const args = ['--json', 'thread', 'create'];
  if (source && externalId) {
    // Delta CLI forbids combining `--source` with `--title`; producer titles are set via `session_info_update`.
    args.push('--source', source, '--external-id', externalId);
  } else {
    if (title) args.push('--title', title);
    if (prompt) args.push('--prompt', prompt);
    if (model) args.push('--model', model);
    if (start) args.push('--start');
    if (fromThread) args.push('--from', fromThread);
  }
  if (parentThreadId) {
    args.push('--parent', parentThreadId);
    if (childName) args.push('--name', childName);
    if (sharedWorktrees) args.push('--shared-worktrees');
    else if (isolatedWorktrees) args.push('--isolated-worktrees');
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
    version: data.version || null,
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
    return { ok: true, acceptedCount: 0, receipts: [], nextSequence: null, lastVersion: null, fencedTurns: [] };
  }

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
  let lastVersion = null;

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
        if (typeof receipt.version === 'string' && receipt.version) {
          lastVersion = receipt.version;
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
        lastVersion,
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
    lastVersion,
    fencedTurns,
  };
}

export function threadCaptureStart(bin, { threadId, source = DEFAULT_SOURCE, externalId, toolCallId, startedAtMs, ownerPid, timeoutMs = 3000 }) {
  const args = ['thread', 'capture', 'start', threadId, '--source', source, '--external-id', externalId, '--tool-call-id', toolCallId];
  if (typeof startedAtMs === 'number') args.push('--started-at', String(Math.floor(startedAtMs)));
  if (typeof ownerPid === 'number') args.push('--owner-pid', String(ownerPid));
  return runDeltaJson(bin, args, { timeoutMs });
}

export function threadCaptureStop(bin, { threadId, source = DEFAULT_SOURCE, externalId, toolCallId, endedAtMs, timeoutMs = 3000 }) {
  const args = ['thread', 'capture', 'stop', threadId, '--source', source, '--external-id', externalId, '--tool-call-id', toolCallId];
  if (typeof endedAtMs === 'number') args.push('--ended-at', String(Math.floor(endedAtMs)));
  return runDeltaJson(bin, args, { timeoutMs });
}

/* ============================================================================
 * Threads: Discovery, Sharing, Collaboration & Orchestration
 * ========================================================================== */

export function listThreads(bin, { limit = 20, subagents = false, timeoutMs = 6000 } = {}) {
  const args = ['thread', 'list'];
  if (subagents) args.push('--subagents');
  const res = runDeltaJson(bin, args, { timeoutMs });
  if (!res.ok) return res;
  const data = res.data;
  if (typeof limit === 'number' && limit > 0) {
    if (Array.isArray(data)) {
      return { ok: true, data: data.slice(0, limit) };
    }
    if (data && Array.isArray(data.threads)) {
      return { ok: true, data: { ...data, threads: data.threads.slice(0, limit) } };
    }
  }
  return res;
}

export function showThread(bin, threadId, { format = 'summarize', messages, timeoutMs = 8000 } = {}) {
  const args = ['thread', 'show', '--format', format];
  if (messages && format === 'messages') args.push('--messages', String(messages));
  if (Array.isArray(threadId)) args.push(...threadId);
  else if (threadId) args.push(String(threadId));
  return runDeltaJson(bin, args, { timeoutMs });
}

export function searchThreads(bin, query, { local = false, subagents = false, similarTo, limit, timeoutMs = 10000 } = {}) {
  const args = ['thread', 'search'];
  if (local) args.push('--local');
  if (subagents) args.push('--subagents');
  if (similarTo) args.push('--similar-to', similarTo);
  if (limit !== undefined && limit !== null) args.push('--limit', String(limit));
  if (query && String(query).trim()) args.push(String(query).trim());
  return runDeltaJson(bin, args, { timeoutMs });
}

export function askThreads(bin, question, { threads = [], from, local = false, limit = 5, model, timeoutMs = 30000 } = {}) {
  const args = ['thread', 'ask'];
  for (const t of threads) args.push('--thread', String(t));
  if (from) args.push('--from', from);
  if (local) args.push('--local');
  if (typeof limit === 'number' && limit > 0) args.push('--limit', String(limit));
  if (model) args.push('--model', model);
  args.push(question);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function getThreadTree(bin, threadId, { cursor = 0, timeoutMs = 6000 } = {}) {
  const args = ['thread', 'tree', '--cursor', String(cursor)];
  if (threadId) args.push(String(threadId));
  return runDeltaJson(bin, args, { timeoutMs });
}

export function shareThread(bin, threadId, { visibility = 'organization', timeoutMs = 10000 } = {}) {
  return runDeltaJson(bin, ['thread', 'share', '--visibility', visibility, threadId], { timeoutMs });
}

export function unshareThread(bin, threadId, timeoutMs = 10000) {
  return runDeltaJson(bin, ['thread', 'unshare', threadId], { timeoutMs });
}

export function inviteToThread(bin, threadId, emails, timeoutMs = 10000) {
  return runDeltaJson(bin, ['thread', 'invite', threadId, ...emails], { timeoutMs });
}

export function forkThread(bin, threadId, { name, subthread = false, sharedWorktrees = false, atVersion, fromVersion, atAnchor, revertToAnchor = false, timeoutMs = 10000 } = {}) {
  const args = ['thread', 'fork'];
  if (name) args.push('--name', name);
  if (subthread) args.push('--subthread');
  if (sharedWorktrees) args.push('--shared-worktrees');
  if (atVersion) args.push('--at-version', atVersion);
  if (fromVersion) args.push('--from-version', fromVersion);
  if (atAnchor) args.push('--at-anchor', atAnchor);
  if (revertToAnchor) args.push('--revert-to-anchor');
  args.push(threadId);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function syncThreads(bin, threadIds, timeoutMs = 15000) {
  const ids = Array.isArray(threadIds) ? threadIds : [threadIds];
  return runDeltaJson(bin, ['thread', 'sync', ...ids.filter(Boolean)], { timeoutMs });
}

export function archiveThread(bin, threadId, timeoutMs = 8000) {
  return runDeltaJson(bin, ['thread', 'archive', threadId], { timeoutMs });
}

export function unarchiveThread(bin, threadId, timeoutMs = 8000) {
  return runDeltaJson(bin, ['thread', 'unarchive', threadId], { timeoutMs });
}

export function stopThread(bin, threadId, timeoutMs = 8000) {
  return runDeltaJson(bin, ['thread', 'stop', threadId], { timeoutMs });
}

export function discardThread(bin, threadId, { force = false, timeoutMs = 8000 } = {}) {
  const args = ['thread', 'discard'];
  if (force) args.push('--force');
  args.push(threadId);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function deleteThread(bin, threadId, force = false, timeoutMs = 8000) {
  const args = ['thread', 'delete', threadId];
  if (force) args.push('--force');
  return runDeltaJson(bin, args, { timeoutMs });
}

export function sendThreadMessage(bin, targetThread, message, { fromThread, timeoutMs = 12000 } = {}) {
  const args = ['thread', 'send'];
  if (fromThread) args.push('--from', fromThread);
  args.push(targetThread, message);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function mergeThreadWorktrees(bin, sourceThread, destinationThread, timeoutMs = 12000) {
  return runDeltaJson(bin, ['thread', 'merge', '--into', destinationThread, sourceThread], { timeoutMs });
}

/* ============================================================================
 * Worktrees & Untracked File Sync
 * ========================================================================== */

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

export function listWorktrees(bin, { threadId, timeoutMs = 8000 } = {}) {
  const args = ['worktree', 'list'];
  if (threadId) args.push('--thread', threadId);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function createWorktree(bin, repository, { revision, organization, timeoutMs = 8000 } = {}) {
  const args = ['worktree', 'create'];
  if (organization) args.push('--organization', organization);
  args.push(repository);
  if (revision) args.push(revision);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function attachWorktree(bin, reference, threadId, timeoutMs = 8000) {
  return runDeltaJson(bin, ['worktree', 'attach', '--thread', threadId, reference], { timeoutMs });
}

export function detachWorktree(bin, reference, threadId, timeoutMs = 8000) {
  return runDeltaJson(bin, ['worktree', 'detach', '--thread', threadId, reference], { timeoutMs });
}

export function diffWorktree(bin, worktreeRef, { mergeSource, version, timeoutMs = 10000 } = {}) {
  const args = ['worktree', 'diff'];
  if (mergeSource) args.push('--merge', mergeSource);
  if (version) args.push('--version', version);
  args.push(worktreeRef);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function mergeWorktree(bin, sourceRef, destinationRef, { version, timeoutMs = 10000 } = {}) {
  const args = ['worktree', 'merge', '--into', destinationRef];
  if (version) args.push('--version', version);
  args.push(sourceRef);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function mountWorktree(bin, reference, directory, { existingCheckout = false, timeoutMs = 10000 } = {}) {
  const args = ['worktree', 'mount'];
  if (existingCheckout) args.push('--existing-checkout');
  args.push(reference, directory);
  return runDeltaJson(bin, args, { timeoutMs });
}

export function separateWorktree(bin, directory, timeoutMs = 10000) {
  return runDeltaJson(bin, ['worktree', 'separate', directory], { timeoutMs });
}

export function addUntrackedPaths(bin, paths, { force = false, cwd, timeoutMs = 8000 } = {}) {
  const args = ['add'];
  if (force) args.push('--force');
  args.push(...(Array.isArray(paths) ? paths : [paths]));
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}

export function createAndAttachWorktree(bin, { threadId, repoRoot, timeoutMs = 5000 }) {
  if (!repoRoot || !hasGitCommits(repoRoot)) {
    return { ok: false, skipped: true, reason: 'Repository has no HEAD commit yet' };
  }
  const created = createWorktree(bin, repoRoot, { timeoutMs });
  if (!created.ok) return created;
  const reference = created.data?.reference || created.data?.worktree_id;
  if (!reference) {
    return { ok: false, error: 'worktree create did not return a reference' };
  }
  const attached = attachWorktree(bin, reference, threadId, timeoutMs);
  if (!attached.ok) return attached;
  return {
    ok: true,
    reference: attached.data?.reference || reference,
    raw: attached.data,
  };
}

/* ============================================================================
 * Code Attribution (Blame), Commit Alias & File Notes
 * ========================================================================== */

export function blameFile(bin, filePath, { cwd, repository, revision, lines, jsonVersion, timeoutMs = 8000 } = {}) {
  const jsonFlag = jsonVersion ? `--json=${jsonVersion}` : '--json';
  const args = [jsonFlag, 'blame'];
  if (repository) args.push('--repository', repository);
  if (revision) args.push('--revision', revision);
  if (lines) args.push('-L', String(lines));
  if (filePath) args.push(filePath);
  const res = runCommandSync(bin, args, { cwd, timeoutMs });
  if (!res.ok) return { ok: false, error: extractErrorMessage(res) };
  return { ok: true, data: parseSingleJson(res.stdout) };
}

export function aliasCommit(bin, { from, to, repository, cwd, timeoutMs = 8000 }) {
  const args = ['commit', 'alias', '--from', from, '--to', to];
  if (repository) args.push('--repository', repository);
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}

export function listNoteKinds(bin, { repository, cwd, timeoutMs = 6000 } = {}) {
  const args = ['note', 'kinds'];
  if (repository) args.push('--repository', repository);
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}

export function listNotes(bin, { file, kind, lines = [], repository, revision, cwd, timeoutMs = 6000 }) {
  const args = ['note', 'list', '--kind', kind];
  if (repository) args.push('--repository', repository);
  if (revision) args.push('--revision', revision);
  for (const range of (Array.isArray(lines) ? lines : (lines ? [lines] : []))) {
    args.push('-L', String(range));
  }
  args.push(file);
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}

export function showNote(bin, noteId, { repository, cwd, timeoutMs = 6000 } = {}) {
  const args = ['note', 'show'];
  if (repository) args.push('--repository', repository);
  args.push(String(noteId));
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}

export function addNote(bin, { file, kind, text, lines = [], repository, revision, cwd, timeoutMs = 6000 }) {
  const args = ['note', 'add', '--kind', kind];
  if (repository) args.push('--repository', repository);
  if (revision) args.push('--revision', revision);
  for (const range of (Array.isArray(lines) ? lines : (lines ? [lines] : []))) {
    args.push('-L', String(range));
  }
  if (text !== undefined) args.push('--text', String(text));
  args.push(file);
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}

export function removeNote(bin, noteId, { repository, cwd, timeoutMs = 6000 } = {}) {
  const args = ['note', 'remove'];
  if (repository) args.push('--repository', repository);
  args.push(String(noteId));
  return runDeltaJson(bin, args, { cwd, timeoutMs });
}
