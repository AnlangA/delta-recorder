#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for Zed Delta.
 * Exposes 100% of probed Delta CLI & Delta Recorder capabilities — including
 * long-lived checkout mounts, bounded thread watching, Personal Runner hosting,
 * and local DeltaDB storage diagnostics.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  addNote,
  addUntrackedPaths,
  aliasCommit,
  archiveThread,
  askThreads,
  attachWorktree,
  authCancel,
  authLogin,
  authLogout,
  authWait,
  blameFile,
  blameSchema,
  checkAuthStatus,
  checkDeltaUpdate,
  createOrganization,
  createOrReuseThread,
  createWorktree,
  currentOrganization,
  dbAttribute,
  dbNode,
  dbRoot,
  dbStats,
  dbUsers,
  dbWorktreeFiles,
  deleteThread,
  detachWorktree,
  diffWorktree,
  discardThread,
  findDeltaBinary,
  forkThread,
  getGpuiState,
  getThreadData,
  getThreadRequest,
  getThreadStatus,
  getThreadTree,
  globalDeltaFlags,
  importThreads,
  inspectThread,
  installDeltaUpdate,
  inviteToOrganization,
  inviteToThread,
  listNoteKinds,
  listNotes,
  listOrganizations,
  listThreads,
  listWorktrees,
  mergeThreadWorktrees,
  mergeWorktree,
  mountWorktree,
  openInDelta,
  registerIntegration,
  removeNote,
  searchDeltaMcpTools,
  searchThreads,
  sendThreadMessage,
  separateWorktree,
  shareThread,
  showNote,
  showThread,
  stopThread,
  switchOrganization,
  syncThreads,
  threadCaptureStart,
  threadCaptureStop,
  unarchiveThread,
  unshareThread,
  watchThreadSnapshot,
} from './delta-cli.mjs';
import { attachContentToThread, resolveTargetSession, runManageCommand } from './manage.mjs';
import { handleHookEvent } from './record.mjs';
import { loadConfig, loadSessionState, resolveDataDir, saveConfig, saveSessionState } from './state.mjs';

const SERVER_INFO = {
  name: 'delta-recorder',
  version: '0.4.0',
};

/**
 * Managed long-lived child processes owned by this MCP server instance
 * (live worktree/thread mounts and optional local Personal Runner).
 */
const liveMounts = new Map(); // id -> { id, kind, target, directory, pid, startedAt, logs[], child }
let liveRunner = null; // { name, pid, startedAt, logs[], child }

function spawnManagedDelta(deltaBin, args, env = process.env) {
  const fullArgs = [...globalDeltaFlags(env), ...args];
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(deltaBin);
  const execBin = isWinBatch ? (process.env.ComSpec || 'cmd.exe') : deltaBin;
  const execArgs = isWinBatch ? ['/d', '/c', deltaBin, ...fullArgs] : fullArgs;
  return spawn(execBin, execArgs, {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function appendRingLog(arr, chunk, max = 30) {
  for (const line of chunk.toString('utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    arr.push(trimmed);
    if (arr.length > max) arr.shift();
  }
}

export function cleanupManagedProcesses() {
  for (const entry of liveMounts.values()) {
    try { entry.child.kill(); } catch { /* ignore */ }
  }
  liveMounts.clear();
  if (liveRunner) {
    try { liveRunner.child.kill(); } catch { /* ignore */ }
    liveRunner = null;
  }
}

export const TOOLS = [
  {
    name: 'delta_status',
    description: 'Inspect Delta CLI installation, contract compatibility, auth account, organizations, recorder config, active session binding, live Delta thread status, and recent diagnostic logs.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional Antigravity conversation ID to inspect.' },
        verbose: { type: 'boolean', description: 'Include full recordedToolCalls map (default false for concise output).' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_recording_control',
    description: 'Pause or resume automatic Delta recording (globally or per conversation), update recorder config options, or manually backfill/sync a transcript into Delta.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['pause', 'resume', 'config', 'sync'], description: 'Control action to perform.' },
        conversationId: { type: 'string', description: 'Conversation ID (optional for pause/resume, required for sync).' },
        transcriptPath: { type: 'string', description: 'Absolute path to transcript.jsonl (required for sync).' },
        cwd: { type: 'string', description: 'Workspace directory (optional for sync).' },
        settings: {
          type: 'object',
          description: 'Config patch for action="config".',
          properties: {
            paused: { type: 'boolean' },
            autoAttachWorktree: { type: 'boolean' },
            recordThinking: { type: 'boolean' },
            recordToolOutput: { type: 'boolean' },
            recordImages: { type: 'boolean' },
            recordFiles: { type: 'boolean' },
            recordDiffs: { type: 'boolean' },
            recordSummaries: { type: 'boolean' },
            recordToolMedia: { type: 'boolean' },
            captureEdits: { type: 'boolean' },
            organization: { type: ['string', 'null'] },
            visibility: { type: 'string', enum: ['private', 'organization'] },
          },
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_attach_file',
    description: 'Attach any local file (PNG/JPG/WebP/GIF image, MP3/WAV/OGG audio, CSV/TSV/Markdown/JSON/code text resource, or PDF/XLSX/DOCX binary resource), external URL resource link, custom notice, or thread title update to a recorded Delta thread.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Recorded Antigravity conversation ID (defaults to most recent).' },
        threadId: { type: 'string', description: 'Explicit Delta thread ID.' },
        filePath: { type: 'string', description: 'Absolute path to a local file to attach inline.' },
        url: { type: 'string', description: 'External URL to attach as a resource_link.' },
        urlName: { type: 'string', description: 'Display name for the external URL.' },
        caption: { type: 'string', description: 'Optional text caption paired with the attachment.' },
        noticeTitle: { type: 'string', description: 'Optional notice title to append.' },
        noticeDescription: { type: 'string', description: 'Optional notice body text.' },
        noticeSeverity: { type: 'string', enum: ['info', 'warning', 'error'] },
        renameTitle: { type: 'string', description: 'Optional new title to apply via session_info_update.' },
      },
    },
  },
  {
    name: 'delta_thread_list',
    description: 'List persisted Zed Delta threads and cached search metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum threads to return (default 20).' },
        subagents: { type: 'boolean', description: 'List only the current thread subagent threads.' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_thread_show',
    description: 'Inspect one or more Delta thread transcripts in full, summarize, prose, messages, highlights, or comments format.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Single Delta thread ID, share ID, URL, or list index.' },
        threadIds: { type: 'array', items: { type: 'string' }, description: 'Multiple thread IDs to show in one call.' },
        format: { type: 'string', enum: ['summarize', 'prose', 'full', 'messages', 'highlights', 'comments'], description: 'Transcript projection format (default summarize).' },
        messages: { type: 'string', description: 'Inclusive message range FIRST-LAST (1 to 20 messages; requires format="messages").' },
        current: { type: 'boolean', description: 'Read active conversation thread via DELTA_CURRENT_THREAD_ID (automatically uses format="highlights").' },
        conversationId: { type: 'string', description: 'Optional Antigravity conversation ID used to resolve current thread when current=true.' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_thread_search',
    description: 'Search Delta threads using full query syntax (phrases, AND/OR/NOT, title:, body:, repo:, from:, after:, before:, during:, is:archived, wrote:PATH#L1-L20, worktree:).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Delta thread search query.' },
        local: { type: 'boolean', description: 'Search local workspace threads (required for body: and unpublished threads).' },
        subagents: { type: 'boolean', description: 'Search only current thread subagents locally.' },
        similarTo: { type: 'string', description: 'Rank local threads by similarity to this thread ID.' },
        limit: { type: ['integer', 'string'], description: 'Max threads to return (or "all" with local=true).' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_thread_ask',
    description: 'Answer a natural-language question synthesized from persisted Delta threads.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Natural-language question to answer from past threads.' },
        threads: { type: 'array', items: { type: 'string' }, description: 'Specific thread IDs/URLs to answer from.' },
        from: { type: 'string', description: 'Search query selecting threads to answer from.' },
        local: { type: 'boolean', description: 'Run --from search over local workspace threads.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum transcripts to answer from (default 5).' },
        model: { type: 'string', description: 'Optional model ID.' },
      },
      required: ['question'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_thread_tree',
    description: 'Show the parent/child/fork tree containing a Delta thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Any thread ID/URL in the tree.' },
        cursor: { type: 'integer', minimum: 0, description: 'Row offset cursor (default 0).' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_thread_share',
    description: 'Share a Delta thread with the organization, make it private again (unshare), or invite specific collaborators by email.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['share', 'unshare', 'invite'] },
        threadId: { type: 'string', description: 'Delta thread ID (defaults to active conversation thread).' },
        conversationId: { type: 'string', description: 'Antigravity conversation ID used to resolve threadId.' },
        emails: { type: 'array', items: { type: 'string' }, description: 'Email addresses for action="invite".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_thread_manage',
    description: 'Full Delta thread lifecycle, inter-thread messaging, import, capture attribution, and debug inspection: create, status, fork (including version/anchor rewind), sync, archive, unarchive, stop, discard, delete, send, merge, import, inspect, request, data, capture_start, capture_stop.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'create', 'status', 'fork', 'sync', 'archive', 'unarchive', 'stop', 'discard', 'delete',
            'send', 'merge', 'import', 'inspect', 'request', 'data', 'capture_start', 'capture_stop',
          ],
        },
        threadId: { type: 'string', description: 'Target or source thread ID.' },
        threadIds: { type: 'array', items: { type: 'string' }, description: 'Thread IDs for action="sync".' },
        conversationId: { type: 'string', description: 'Antigravity conversation ID (used to resolve externalId/threadId).' },
        source: { type: 'string', description: 'Producer source name (default "antigravity") or import source ("conductor").' },
        externalId: { type: 'string', description: 'Producer external session ID for status/capture.' },
        toolCallId: { type: 'string', description: 'Tool call ID for capture_start / capture_stop.' },
        startedAtMs: { type: 'number', description: 'Unix ms timestamp for capture_start.' },
        endedAtMs: { type: 'number', description: 'Unix ms timestamp for capture_stop.' },
        intoThreadId: { type: 'string', description: 'Destination thread ID for action="merge".' },
        fromThreadId: { type: 'string', description: 'Sender thread ID for action="send" or "create".' },
        parentThreadId: { type: 'string', description: 'Parent thread ID for action="create".' },
        title: { type: 'string', description: 'Title for action="create".' },
        name: { type: 'string', description: 'Child/fork display name.' },
        prompt: { type: 'string', description: 'Initial prompt for action="create".' },
        message: { type: 'string', description: 'Message text for action="send".' },
        model: { type: 'string', description: 'Optional provider/model-id (optionally with [effort=LEVEL]) for action="create".' },
        start: { type: 'boolean', description: 'Start the agent immediately on action="create".' },
        subthread: { type: 'boolean', description: 'Create fork as a subthread.' },
        sharedWorktrees: { type: 'boolean', description: 'Share parent worktrees.' },
        isolatedWorktrees: { type: 'boolean', description: 'Give child isolated worktree forks.' },
        noWorktrees: { type: 'boolean', description: 'Give fork no worktrees (for create --fork-after).' },
        forkAfter: { type: 'string', description: 'Message or tool call ID to fork after (action="create").' },
        forkExternalId: { type: 'string', description: 'Producer external ID that recorded forkAfter (action="create").' },
        atVersion: { type: 'string', description: 'Exact history version for action="fork".' },
        fromVersion: { type: 'string', description: 'Snapshot containing atAnchor for action="fork".' },
        atAnchor: { type: 'string', description: 'Encoded anchor to rewind from in action="fork".' },
        revertToAnchor: { type: 'boolean', description: 'Rewind to anchor in copied Delta URL (action="fork").' },
        revertNotice: { type: 'string', enum: ['record', 'omit'], description: 'Whether anchor rewind records a model-facing notice.' },
        dryRun: { type: 'boolean', description: 'Preview without importing (action="import", default true).' },
        stub: { type: 'string', description: 'Stub file path for action="data".' },
        organization: { type: 'string', description: 'Organization ID for action="create".' },
        visibility: { type: 'string', enum: ['private', 'organization'] },
        force: { type: 'boolean', description: 'Execute destructive delete/discard instead of preview.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_worktree',
    description: 'Manage Delta shared worktrees and untracked directory syncing: list, create, attach, detach, diff, merge, mount, separate, or add (sync untracked paths via `delta add`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'attach', 'detach', 'diff', 'merge', 'mount', 'separate', 'add'] },
        threadId: { type: 'string', description: 'Thread ID for list/attach/detach.' },
        reference: { type: 'string', description: 'Worktree UUID or UUID#t=TIMELINE reference.' },
        destinationReference: { type: 'string', description: 'Destination worktree reference for merge.' },
        mergeSource: { type: 'string', description: 'Source worktree reference to preview merge in diff.' },
        version: { type: 'string', description: 'Exact source history frontier for diff/merge.' },
        repository: { type: 'string', description: 'Git repository checkout path for create.' },
        revision: { type: 'string', description: 'Git revision for create (default HEAD).' },
        organization: { type: 'string', description: 'Organization ID for create.' },
        directory: { type: 'string', description: 'Checkout directory for mount/separate/add.' },
        existingCheckout: { type: 'boolean', description: 'Adopt existing checkout on mount.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Paths for action="add".' },
        force: { type: 'boolean', description: 'Include gitignored files on action="add".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_live',
    description: 'Manage long-lived Delta daemon connections owned by the plugin MCP server: keep a checkout or thread mounted for live file sync (`mount_checkout`, `mount_thread`, `unmount`, `list_mounts`), capture a bounded live event snapshot (`watch_thread`), or manage a local Personal Runner (`runner_start`, `runner_status`, `runner_stop`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['mount_checkout', 'mount_thread', 'unmount', 'list_mounts', 'watch_thread', 'runner_start', 'runner_status', 'runner_stop'],
        },
        mountId: { type: 'string', description: 'Mount ID returned by mount_checkout/mount_thread (for action="unmount").' },
        reference: { type: 'string', description: 'Worktree reference for action="mount_checkout".' },
        directory: { type: 'string', description: 'Local directory to adopt/mount for action="mount_checkout".' },
        existingCheckout: { type: 'boolean', description: 'Adopt existing checkout (default true for mount_checkout).' },
        threadId: { type: 'string', description: 'Thread ID for mount_thread or watch_thread.' },
        owner: { type: 'string', description: 'Owner identifier for mount_thread (auto-generated if omitted).' },
        join: { type: 'boolean', description: 'Pass --join for explicit join attempt on mount_thread.' },
        source: { type: 'string', description: 'Optional --source for watch_thread.' },
        externalId: { type: 'string', description: 'Optional --external-id for watch_thread.' },
        participate: { type: 'string', description: 'Optional --participate display name for watch_thread.' },
        maxEvents: { type: 'integer', minimum: 1, maximum: 200, description: 'Max JSONL events to read in watch_thread (default 25).' },
        timeoutMs: { type: 'integer', minimum: 200, maximum: 30000, description: 'Timeout ms for watch_thread (default 3000).' },
        runnerName: { type: 'string', description: 'Display name for local Personal Runner (`delta runner serve --name`).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_note',
    description: 'Create, list, read, remove, or inspect kinds of persistent file-range notes in Delta (`delta note`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['kinds', 'list', 'show', 'add', 'remove'] },
        file: { type: 'string', description: 'File path relative to repository (for list/add).' },
        kind: { type: 'string', description: 'Note kind such as todo, review, rationale, decision (for list/add).' },
        text: { type: 'string', description: 'Inline note payload text (for add).' },
        payloadFile: { type: 'string', description: 'Read note payload from this file path (for add).' },
        noteId: { type: 'string', description: 'Note ID or 6+ digit prefix (for show/remove).' },
        lines: { type: 'array', items: { type: 'string' }, description: 'Line ranges like ["10,25"] (for list/add).' },
        repository: { type: 'string', description: 'Git repository directory.' },
        revision: { type: 'string', description: 'Optional committed Git revision.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_blame',
    description: 'Attribute file line ranges to Git commits and captured AI tool calls (`delta blame`), inspect blame JSON schema, or alias rewritten commits after rebase/squash (`delta commit alias`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['blame', 'schema', 'commit_alias'], description: 'Default "blame".' },
        file: { type: 'string', description: 'File to blame relative to repository.' },
        repository: { type: 'string', description: 'Repository directory.' },
        revision: { type: 'string', description: 'Committed Git revision to blame.' },
        lines: { type: 'string', description: 'Line range like "1,40" or "10,+20".' },
        jsonVersion: { type: 'string', enum: ['v1', 'v2'], description: 'Delta blame JSON schema version (default v2).' },
        from: { type: 'string', description: 'Original commit/range for action="commit_alias".' },
        to: { type: 'string', description: 'Rewritten commit/range for action="commit_alias".' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delta_account',
    description: 'Manage Delta authentication (status, login handoff, wait, cancel, logout), organizations (list, current, create, switch, invite), app open, updates, GPUI desktop state, integration registration, and Delta MCP tool search.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'auth_status', 'auth_login', 'auth_wait', 'auth_cancel', 'auth_logout',
            'org_list', 'org_current', 'org_create', 'org_switch', 'org_invite',
            'open', 'update_check', 'update_install', 'integration_register', 'gpui_state', 'mcp_search',
          ],
        },
        loginId: { type: 'string', description: 'Sign-in attempt ID (for auth_wait / auth_cancel).' },
        noBrowser: { type: 'boolean', description: 'Do not auto-open browser on auth_login (default true).' },
        noWait: { type: 'boolean', description: 'Return sign-in handoff immediately on auth_login (default true).' },
        name: { type: 'string', description: 'New organization name (for org_create).' },
        orgId: { type: 'string', description: 'Organization ID (for org_switch or org_invite).' },
        emails: { type: 'array', items: { type: 'string' }, description: 'Member emails (for org_invite).' },
        integration: { type: 'string', description: 'Integration name for integration_register (e.g. "claude-code").' },
        pathOrUrl: { type: 'string', description: 'Path or Delta link to open (for open).' },
        query: { type: 'string', description: 'Search text (for mcp_search).' },
        server: { type: 'string', description: 'Filter by MCP server ID or display name (for mcp_search).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'delta_db',
    description: 'Inspect local DeltaDB SQLite storage (`delta db`): users, streaming stats, node attribution, largest worktree files, or decode individual node/root blobs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['users', 'stats', 'attribute', 'worktree_files', 'node', 'root'] },
        database: { type: 'string', description: 'Optional path to a specific SQLite database file.' },
        top: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max paths for worktree_files (default 100).' },
        digests: { type: 'boolean', description: 'Also count byte-identical copies in worktree_files.' },
        id: { type: 'string', description: 'Node or root ID for action="node" or "root".' },
      },
      required: ['action'],
    },
    annotations: { readOnlyHint: true },
  },
];

export async function callTool(name, args = {}, env = process.env) {
  const dataDir = resolveDataDir({ env });
  const deltaBin = findDeltaBinary(env);

  if (name === 'delta_status') {
    const argv = ['status'];
    if (args.conversationId) argv.push('--conversation', String(args.conversationId));
    if (args.verbose) argv.push('--verbose');
    return runManageCommand(argv, env);
  }

  if (name === 'delta_recording_control') {
    if (args.action === 'pause' || args.action === 'resume') {
      const paused = args.action === 'pause';
      if (args.conversationId) {
        const s = loadSessionState(dataDir, args.conversationId);
        s.paused = paused;
        saveSessionState(dataDir, s);
        return { ok: true, scope: 'session', conversationId: s.conversationId, paused };
      }
      const cfg = saveConfig(dataDir, { paused });
      return { ok: true, scope: 'global', paused: cfg.paused };
    }
    if (args.action === 'config') {
      const cfg = args.settings && typeof args.settings === 'object'
        ? saveConfig(dataDir, args.settings)
        : loadConfig(dataDir);
      return { ok: true, config: cfg };
    }
    if (args.action === 'sync') {
      if (!args.conversationId || !args.transcriptPath) {
        return { ok: false, error: 'conversationId and transcriptPath are required for action="sync".' };
      }
      const res = handleHookEvent({
        hookEventName: 'Stop',
        conversationId: args.conversationId,
        transcriptPath: args.transcriptPath,
        cwd: args.cwd || process.cwd(),
        workspacePaths: args.cwd ? [args.cwd] : [],
        terminationReason: 'NO_TOOL_CALL',
      }, { env, deltaBinOverride: deltaBin || undefined });
      return { ok: res.status === 'ok', ...res };
    }
    return { ok: false, error: `Unsupported action: ${args.action}` };
  }

  if (!deltaBin) {
    return { ok: false, error: 'Delta CLI not found. Install Delta from https://delta.dev and run `delta auth login`.' };
  }

  switch (name) {
    case 'delta_attach_file':
      return attachContentToThread({
        deltaBin,
        dataDir,
        env,
        conversationId: args.conversationId,
        threadId: args.threadId,
        filePath: args.filePath,
        url: args.url,
        urlName: args.urlName,
        caption: args.caption,
        noticeTitle: args.noticeTitle,
        noticeDescription: args.noticeDescription,
        noticeSeverity: args.noticeSeverity || 'info',
        renameTitle: args.renameTitle,
      });

    case 'delta_thread_list':
      return listThreads(deltaBin, { limit: args.limit ?? 20, subagents: Boolean(args.subagents) });

    case 'delta_thread_show': {
      const targets = Array.isArray(args.threadIds) && args.threadIds.length > 0 ? args.threadIds : args.threadId;
      let showEnv = env;
      if (args.current && !env.DELTA_CURRENT_THREAD_ID) {
        const activeTid = resolveTargetSession(dataDir, args.conversationId)?.threadId;
        if (activeTid) {
          showEnv = { ...env, DELTA_CURRENT_THREAD_ID: activeTid };
        }
      }
      return showThread(deltaBin, targets, {
        format: args.current ? 'highlights' : (args.format || 'summarize'),
        messages: args.messages,
        current: Boolean(args.current),
        env: showEnv,
      });
    }

    case 'delta_thread_search':
      return searchThreads(deltaBin, args.query || '', {
        local: Boolean(args.local),
        subagents: Boolean(args.subagents),
        similarTo: args.similarTo,
        limit: args.limit,
      });

    case 'delta_thread_ask':
      return askThreads(deltaBin, args.question, {
        threads: Array.isArray(args.threads) ? args.threads : [],
        from: args.from,
        local: Boolean(args.local),
        limit: args.limit ?? 5,
        model: args.model,
      });

    case 'delta_thread_tree':
      return getThreadTree(deltaBin, args.threadId, { cursor: args.cursor ?? 0 });

    case 'delta_thread_share': {
      const tid = args.threadId || resolveTargetSession(dataDir, args.conversationId)?.threadId;
      if (!tid) return { ok: false, error: 'No Delta threadId provided or bound to the session.' };
      if (args.action === 'share') return shareThread(deltaBin, tid);
      if (args.action === 'unshare') return unshareThread(deltaBin, tid);
      if (args.action === 'invite') {
        if (!Array.isArray(args.emails) || args.emails.length === 0) {
          return { ok: false, error: 'emails array is required for action="invite".' };
        }
        return inviteToThread(deltaBin, tid, args.emails);
      }
      return { ok: false, error: `Unsupported share action: ${args.action}` };
    }

    case 'delta_thread_manage': {
      const a = args.action;
      if (a === 'create') {
        return createOrReuseThread(deltaBin, {
          source: args.source || null,
          externalId: args.externalId || null,
          title: args.title,
          prompt: args.prompt,
          model: args.model,
          start: Boolean(args.start),
          fromThread: args.fromThreadId,
          parentThreadId: args.parentThreadId,
          childName: args.name,
          sharedWorktrees: Boolean(args.sharedWorktrees),
          isolatedWorktrees: Boolean(args.isolatedWorktrees),
          forkAfter: args.forkAfter,
          forkExternalId: args.forkExternalId,
          noWorktrees: Boolean(args.noWorktrees),
          organization: args.organization,
          visibility: args.visibility,
        });
      }
      if (a === 'import') {
        return importThreads(deltaBin, args.source || 'conductor', { dryRun: args.dryRun !== false });
      }
      if (a === 'sync') {
        const ids = Array.isArray(args.threadIds) && args.threadIds.length > 0 ? args.threadIds : [args.threadId].filter(Boolean);
        return syncThreads(deltaBin, ids);
      }
      const resolvedSession = resolveTargetSession(dataDir, args.conversationId);
      const tid = args.threadId || resolvedSession?.threadId;
      if (a === 'data') return getThreadData(deltaBin, tid, { stub: args.stub });
      if (!tid) return { ok: false, error: `threadId is required for action="${a}".` };
      if (a === 'status') {
        const extId = args.externalId || resolvedSession?.conversationId;
        if (!extId) return { ok: false, error: 'externalId or conversationId is required for action="status".' };
        return getThreadStatus(deltaBin, { threadId: tid, source: args.source || 'antigravity', externalId: extId });
      }
      if (a === 'fork') {
        return forkThread(deltaBin, tid, {
          name: args.name,
          subthread: Boolean(args.subthread),
          sharedWorktrees: Boolean(args.sharedWorktrees),
          atVersion: args.atVersion,
          fromVersion: args.fromVersion,
          atAnchor: args.atAnchor,
          revertToAnchor: Boolean(args.revertToAnchor),
          revertNotice: args.revertNotice,
        });
      }
      if (a === 'archive') return archiveThread(deltaBin, tid);
      if (a === 'unarchive') return unarchiveThread(deltaBin, tid);
      if (a === 'stop') return stopThread(deltaBin, tid);
      if (a === 'discard') return discardThread(deltaBin, tid, { force: Boolean(args.force) });
      if (a === 'delete') return deleteThread(deltaBin, tid, Boolean(args.force));
      if (a === 'inspect') return inspectThread(deltaBin, tid);
      if (a === 'request') return getThreadRequest(deltaBin, tid);
      if (a === 'send') {
        if (!args.message) return { ok: false, error: 'message is required for action="send".' };
        return sendThreadMessage(deltaBin, tid, args.message, { fromThread: args.fromThreadId });
      }
      if (a === 'merge') {
        if (!args.intoThreadId) return { ok: false, error: 'intoThreadId is required for action="merge".' };
        return mergeThreadWorktrees(deltaBin, tid, args.intoThreadId);
      }
      if (a === 'capture_start' || a === 'capture_stop') {
        const extId = args.externalId || resolvedSession?.conversationId;
        if (!extId || !args.toolCallId) return { ok: false, error: 'externalId (or conversationId) and toolCallId are required for capture.' };
        return a === 'capture_start'
          ? threadCaptureStart(deltaBin, { threadId: tid, source: args.source || 'antigravity', externalId: extId, toolCallId: args.toolCallId, startedAtMs: args.startedAtMs })
          : threadCaptureStop(deltaBin, { threadId: tid, source: args.source || 'antigravity', externalId: extId, toolCallId: args.toolCallId, endedAtMs: args.endedAtMs });
      }
      return { ok: false, error: `Unsupported thread manage action: ${a}` };
    }

    case 'delta_worktree': {
      const a = args.action;
      if (a === 'list') return listWorktrees(deltaBin, { threadId: args.threadId });
      if (a === 'create') return createWorktree(deltaBin, args.repository || process.cwd(), { revision: args.revision, organization: args.organization });
      if (a === 'attach') return attachWorktree(deltaBin, args.reference, args.threadId);
      if (a === 'detach') return detachWorktree(deltaBin, args.reference, args.threadId);
      if (a === 'diff') return diffWorktree(deltaBin, args.reference, { mergeSource: args.mergeSource, version: args.version });
      if (a === 'merge') return mergeWorktree(deltaBin, args.reference, args.destinationReference, { version: args.version });
      if (a === 'mount') return mountWorktree(deltaBin, args.reference, args.directory, { existingCheckout: Boolean(args.existingCheckout) });
      if (a === 'separate') return separateWorktree(deltaBin, args.directory);
      if (a === 'add') return addUntrackedPaths(deltaBin, args.paths || [], { force: Boolean(args.force), cwd: args.directory || process.cwd() });
      return { ok: false, error: `Unsupported worktree action: ${a}` };
    }

    case 'delta_live': {
      const a = args.action;
      if (a === 'watch_thread') {
        if (!args.threadId) return { ok: false, error: 'threadId is required for watch_thread.' };
        return watchThreadSnapshot(deltaBin, args.threadId, {
          source: args.source,
          externalId: args.externalId,
          participate: args.participate,
          maxEvents: args.maxEvents ?? 25,
          timeoutMs: args.timeoutMs ?? 3000,
          env,
        });
      }
      if (a === 'list_mounts') {
        return {
          ok: true,
          mounts: Array.from(liveMounts.values()).map(({ child, ...meta }) => meta),
        };
      }
      if (a === 'unmount') {
        if (!args.mountId) return { ok: false, error: 'mountId is required for unmount.' };
        const entry = liveMounts.get(args.mountId);
        if (!entry) return { ok: false, error: `Mount not found: ${args.mountId}` };
        try { entry.child.kill(); } catch { /* ignore */ }
        liveMounts.delete(args.mountId);
        return { ok: true, unmounted: args.mountId };
      }
      if (a === 'mount_checkout' || a === 'mount_thread') {
        const id = `mount_${crypto.randomBytes(4).toString('hex')}`;
        const cliArgs = a === 'mount_checkout'
          ? ['--json', 'worktree', 'mount', ...(args.existingCheckout !== false ? ['--existing-checkout'] : []), args.reference, args.directory]
          : ['--json', 'thread', 'mount', '--owner', args.owner || `antigravity-${id}`, ...(args.join ? ['--join'] : []), args.threadId];
        if (a === 'mount_checkout' && (!args.reference || !args.directory)) {
          return { ok: false, error: 'reference and directory are required for mount_checkout.' };
        }
        if (a === 'mount_thread' && !args.threadId) {
          return { ok: false, error: 'threadId is required for mount_thread.' };
        }
        const logs = [];
        const child = spawnManagedDelta(deltaBin, cliArgs, env);
        const entry = {
          id,
          kind: a,
          target: a === 'mount_checkout' ? args.reference : args.threadId,
          directory: args.directory || null,
          pid: child.pid,
          startedAt: new Date().toISOString(),
          logs,
          child,
        };
        liveMounts.set(id, entry);
        child.stdout.on('data', (c) => appendRingLog(logs, c));
        child.stderr.on('data', (c) => appendRingLog(logs, c));
        child.on('exit', () => { liveMounts.delete(id); });
        // Give the process a brief moment to emit initial mount confirmation or immediate error.
        await new Promise((r) => setTimeout(r, 400));
        const running = liveMounts.has(id);
        return {
          ok: running,
          mountId: id,
          running,
          pid: entry.pid,
          logs: [...logs],
          error: running ? null : (logs.join(' | ') || 'Mount process exited immediately'),
        };
      }
      if (a === 'runner_status') {
        if (!liveRunner) {
          return { ok: true, running: false, hint: 'Use action="runner_start" with runnerName to start a local Personal Runner.' };
        }
        return {
          ok: true,
          running: true,
          name: liveRunner.name,
          pid: liveRunner.pid,
          startedAt: liveRunner.startedAt,
          logs: [...liveRunner.logs],
        };
      }
      if (a === 'runner_stop') {
        if (!liveRunner) return { ok: true, stopped: false, message: 'No managed Personal Runner is running.' };
        const stoppedName = liveRunner.name;
        try { liveRunner.child.kill(); } catch { /* ignore */ }
        liveRunner = null;
        return { ok: true, stopped: true, name: stoppedName };
      }
      if (a === 'runner_start') {
        if (liveRunner) {
          return { ok: true, alreadyRunning: true, name: liveRunner.name, pid: liveRunner.pid, logs: [...liveRunner.logs] };
        }
        const cliArgs = ['runner', 'serve'];
        if (args.runnerName) cliArgs.push('--name', String(args.runnerName));
        const logs = [];
        const child = spawnManagedDelta(deltaBin, cliArgs, env);
        liveRunner = {
          name: args.runnerName || 'default-host',
          pid: child.pid,
          startedAt: new Date().toISOString(),
          logs,
          child,
        };
        child.stdout.on('data', (c) => appendRingLog(logs, c));
        child.stderr.on('data', (c) => appendRingLog(logs, c));
        child.on('exit', () => { liveRunner = null; });
        await new Promise((r) => setTimeout(r, 600));
        const running = Boolean(liveRunner);
        return {
          ok: running,
          running,
          name: args.runnerName || 'default-host',
          pid: child.pid,
          logs: [...logs],
          error: running ? null : (logs.join(' | ') || 'Runner process exited immediately'),
        };
      }
      return { ok: false, error: `Unsupported live action: ${a}` };
    }

    case 'delta_note': {
      const opts = { repository: args.repository, cwd: args.repository || process.cwd() };
      if (args.action === 'kinds') return listNoteKinds(deltaBin, opts);
      if (args.action === 'list') return listNotes(deltaBin, { ...opts, file: args.file, kind: args.kind, lines: args.lines || [], revision: args.revision });
      if (args.action === 'show') return showNote(deltaBin, args.noteId, opts);
      if (args.action === 'add') return addNote(deltaBin, { ...opts, file: args.file, kind: args.kind, text: args.text, payloadFile: args.payloadFile, lines: args.lines || [], revision: args.revision });
      if (args.action === 'remove') return removeNote(deltaBin, args.noteId, opts);
      return { ok: false, error: `Unsupported note action: ${args.action}` };
    }

    case 'delta_blame': {
      if (args.action === 'schema') {
        return blameSchema(deltaBin, { jsonVersion: args.jsonVersion });
      }
      if (args.action === 'commit_alias') {
        if (!args.from || !args.to) return { ok: false, error: 'from and to are required for commit_alias.' };
        return aliasCommit(deltaBin, { from: args.from, to: args.to, repository: args.repository, cwd: args.repository || process.cwd() });
      }
      if (!args.file) return { ok: false, error: 'file is required for delta_blame.' };
      return blameFile(deltaBin, args.file, {
        cwd: args.repository || process.cwd(),
        repository: args.repository,
        revision: args.revision,
        lines: args.lines,
        jsonVersion: args.jsonVersion,
      });
    }

    case 'delta_account': {
      switch (args.action) {
        case 'auth_status': return { ok: true, ...checkAuthStatus(deltaBin) };
        case 'auth_login': return authLogin(deltaBin, { noBrowser: args.noBrowser !== false, noWait: args.noWait !== false });
        case 'auth_wait': return args.loginId ? authWait(deltaBin, args.loginId) : { ok: false, error: 'loginId is required.' };
        case 'auth_cancel': return args.loginId ? authCancel(deltaBin, args.loginId) : { ok: false, error: 'loginId is required.' };
        case 'auth_logout': return authLogout(deltaBin);
        case 'org_list': return listOrganizations(deltaBin);
        case 'org_current': return currentOrganization(deltaBin);
        case 'org_create': return createOrganization(deltaBin, args.name);
        case 'org_switch': return switchOrganization(deltaBin, args.orgId);
        case 'org_invite': return inviteToOrganization(deltaBin, args.emails || [], args.orgId);
        case 'open': return openInDelta(deltaBin, args.pathOrUrl);
        case 'update_check': return checkDeltaUpdate(deltaBin);
        case 'update_install': return installDeltaUpdate(deltaBin);
        case 'integration_register': return registerIntegration(deltaBin, args.integration || 'claude-code');
        case 'gpui_state': return getGpuiState(deltaBin);
        case 'mcp_search': return searchDeltaMcpTools(deltaBin, args.query || '', { server: args.server });
        default: return { ok: false, error: `Unsupported account action: ${args.action}` };
      }
    }

    case 'delta_db': {
      const dbOpt = { database: args.database };
      switch (args.action) {
        case 'users': return dbUsers(deltaBin, dbOpt);
        case 'stats': return dbStats(deltaBin, dbOpt);
        case 'attribute': return dbAttribute(deltaBin, dbOpt);
        case 'worktree_files': return dbWorktreeFiles(deltaBin, { ...dbOpt, top: args.top ?? 100, digests: Boolean(args.digests) });
        case 'node': return args.id ? dbNode(deltaBin, args.id, dbOpt) : { ok: false, error: 'id is required for action="node".' };
        case 'root': return args.id ? dbRoot(deltaBin, args.id, dbOpt) : { ok: false, error: 'id is required for action="root".' };
        default: return { ok: false, error: `Unsupported db action: ${args.action}` };
      }
    }

    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}

export async function handleJsonRpcMessage(msg, env = process.env) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    try {
      const outcome = await callTool(toolName, toolArgs, env);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
          isError: outcome?.ok === false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }],
          isError: true,
        },
      };
    }
  }

  if (isNotification) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);
  let framing = 'ndjson';
  let chain = Promise.resolve();

  function send(response) {
    if (!response) return;
    const body = JSON.stringify(response);
    if (framing === 'content-length') {
      const len = Buffer.byteLength(body, 'utf8');
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${body}`);
    } else {
      process.stdout.write(`${body}\n`);
    }
  }

  function dispatch(rawMsg) {
    chain = chain.then(async () => {
      try {
        const resp = await handleJsonRpcMessage(JSON.parse(rawMsg));
        send(resp);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
    });
  }

  function processBuffer() {
    while (buffer.length > 0) {
      const headPreview = buffer.slice(0, 32).toString('utf8');
      if (/^Content-Length:/i.test(headPreview)) {
        framing = 'content-length';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerStr = buffer.slice(0, sepIdx).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m) {
          buffer = buffer.slice(sepIdx + 4);
          continue;
        }
        const contentLen = parseInt(m[1], 10);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + contentLen) return;
        const rawMsg = buffer.slice(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.slice(bodyStart + contentLen);
        dispatch(rawMsg);
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).toString('utf8').trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      dispatch(line);
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    processBuffer();
  });

  process.stdin.on('end', () => {
    chain.finally(() => cleanupManagedProcesses());
  });

  process.stdin.on('error', () => {
    cleanupManagedProcesses();
    process.exit(0);
  });

  process.on('SIGINT', () => { cleanupManagedProcesses(); process.exit(0); });
  process.on('SIGTERM', () => { cleanupManagedProcesses(); process.exit(0); });
  process.on('exit', () => cleanupManagedProcesses());
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  startStdioServer();
}
