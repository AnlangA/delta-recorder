#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for Zed Delta.
 * Exposes all probed Delta CLI & Delta Recorder capabilities as typed MCP tools.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  addNote,
  addUntrackedPaths,
  aliasCommit,
  archiveThread,
  askThreads,
  attachWorktree,
  blameFile,
  checkAuthStatus,
  checkDeltaUpdate,
  createOrganization,
  createOrReuseThread,
  createWorktree,
  currentOrganization,
  deleteThread,
  detachWorktree,
  diffWorktree,
  discardThread,
  findDeltaBinary,
  forkThread,
  getThreadTree,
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
  unarchiveThread,
  unshareThread,
} from './delta-cli.mjs';
import { attachContentToThread, resolveTargetSession, runManageCommand } from './manage.mjs';
import { handleHookEvent } from './record.mjs';
import { loadConfig, loadSessionState, resolveDataDir, saveConfig, saveSessionState } from './state.mjs';

const SERVER_INFO = {
  name: 'delta-recorder',
  version: '0.3.0',
};

export const TOOLS = [
  {
    name: 'delta_status',
    description: 'Inspect Delta CLI installation, contract compatibility, auth account, organizations, recorder config, active session binding, live Delta thread status, and recent diagnostic logs.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional Antigravity conversation ID to inspect.' },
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
    description: 'Inspect a Delta thread transcript in full, summarize, prose, messages, highlights, or comments format.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Delta thread ID, share ID, URL, or list index.' },
        format: { type: 'string', enum: ['summarize', 'prose', 'full', 'messages', 'highlights', 'comments'], description: 'Transcript projection format (default summarize).' },
        messages: { type: 'string', description: 'Inclusive message range FIRST-LAST (1 to 20 messages; requires format="messages").' },
      },
      required: ['threadId'],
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
    description: 'Manage Delta thread lifecycle and inter-thread orchestration: create, fork, sync, archive, unarchive, stop, discard, delete, send (message another thread agent), or merge (merge subthread worktrees).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'fork', 'sync', 'archive', 'unarchive', 'stop', 'discard', 'delete', 'send', 'merge'] },
        threadId: { type: 'string', description: 'Target or source thread ID.' },
        threadIds: { type: 'array', items: { type: 'string' }, description: 'Thread IDs for action="sync".' },
        intoThreadId: { type: 'string', description: 'Destination thread ID for action="merge".' },
        fromThreadId: { type: 'string', description: 'Sender thread ID for action="send" or "create".' },
        parentThreadId: { type: 'string', description: 'Parent thread ID for action="create".' },
        title: { type: 'string', description: 'Title for action="create".' },
        name: { type: 'string', description: 'Child/fork display name.' },
        prompt: { type: 'string', description: 'Initial prompt for action="create".' },
        message: { type: 'string', description: 'Message text for action="send".' },
        model: { type: 'string', description: 'Optional provider/model-id for action="create".' },
        start: { type: 'boolean', description: 'Start the agent immediately on action="create".' },
        subthread: { type: 'boolean', description: 'Create fork as a subthread.' },
        sharedWorktrees: { type: 'boolean', description: 'Share parent worktrees.' },
        isolatedWorktrees: { type: 'boolean', description: 'Give child isolated worktree forks.' },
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
    name: 'delta_note',
    description: 'Create, list, read, remove, or inspect kinds of persistent file-range notes in Delta (`delta note`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['kinds', 'list', 'show', 'add', 'remove'] },
        file: { type: 'string', description: 'File path relative to repository (for list/add).' },
        kind: { type: 'string', description: 'Note kind such as todo, review, rationale, decision (for list/add).' },
        text: { type: 'string', description: 'Note payload text (for add).' },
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
    description: 'Attribute file line ranges to Git commits and captured AI tool calls (`delta blame`), or alias rewritten commits after rebase/squash (`delta commit alias`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['blame', 'commit_alias'], description: 'Default "blame".' },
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
    description: 'Inspect Delta auth status, manage organizations (list, current, create, switch, invite), open the Delta desktop app, check updates, or search Delta connected MCP tools.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['auth_status', 'org_list', 'org_current', 'org_create', 'org_switch', 'org_invite', 'open', 'update_check', 'mcp_search'],
        },
        name: { type: 'string', description: 'New organization name (for org_create).' },
        orgId: { type: 'string', description: 'Organization ID (for org_switch or org_invite).' },
        emails: { type: 'array', items: { type: 'string' }, description: 'Member emails (for org_invite).' },
        pathOrUrl: { type: 'string', description: 'Path or Delta link to open (for open).' },
        query: { type: 'string', description: 'Search text (for mcp_search).' },
        server: { type: 'string', description: 'Filter by MCP server ID or display name (for mcp_search).' },
      },
      required: ['action'],
    },
  },
];

export function callTool(name, args = {}, env = process.env) {
  const dataDir = resolveDataDir({ env });
  const deltaBin = findDeltaBinary(env);

  if (name === 'delta_status') {
    const argv = ['status'];
    if (args.conversationId) argv.push('--conversation', String(args.conversationId));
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

    case 'delta_thread_show':
      return showThread(deltaBin, args.threadId, { format: args.format || 'summarize', messages: args.messages });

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
          source: null,
          externalId: null,
          title: args.title,
          prompt: args.prompt,
          model: args.model,
          start: Boolean(args.start),
          fromThread: args.fromThreadId,
          parentThreadId: args.parentThreadId,
          childName: args.name,
          sharedWorktrees: Boolean(args.sharedWorktrees),
          isolatedWorktrees: Boolean(args.isolatedWorktrees),
          organization: args.organization,
          visibility: args.visibility,
        });
      }
      if (a === 'sync') {
        const ids = Array.isArray(args.threadIds) && args.threadIds.length > 0 ? args.threadIds : [args.threadId].filter(Boolean);
        return syncThreads(deltaBin, ids);
      }
      if (!args.threadId) return { ok: false, error: `threadId is required for action="${a}".` };
      if (a === 'fork') return forkThread(deltaBin, args.threadId, { name: args.name, subthread: Boolean(args.subthread), sharedWorktrees: Boolean(args.sharedWorktrees) });
      if (a === 'archive') return archiveThread(deltaBin, args.threadId);
      if (a === 'unarchive') return unarchiveThread(deltaBin, args.threadId);
      if (a === 'stop') return stopThread(deltaBin, args.threadId);
      if (a === 'discard') return discardThread(deltaBin, args.threadId, { force: Boolean(args.force) });
      if (a === 'delete') return deleteThread(deltaBin, args.threadId, Boolean(args.force));
      if (a === 'send') {
        if (!args.message) return { ok: false, error: 'message is required for action="send".' };
        return sendThreadMessage(deltaBin, args.threadId, args.message, { fromThread: args.fromThreadId });
      }
      if (a === 'merge') {
        if (!args.intoThreadId) return { ok: false, error: 'intoThreadId is required for action="merge".' };
        return mergeThreadWorktrees(deltaBin, args.threadId, args.intoThreadId);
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

    case 'delta_note': {
      const opts = { repository: args.repository, cwd: args.repository || process.cwd() };
      if (args.action === 'kinds') return listNoteKinds(deltaBin, opts);
      if (args.action === 'list') return listNotes(deltaBin, { ...opts, file: args.file, kind: args.kind, lines: args.lines || [], revision: args.revision });
      if (args.action === 'show') return showNote(deltaBin, args.noteId, opts);
      if (args.action === 'add') return addNote(deltaBin, { ...opts, file: args.file, kind: args.kind, text: args.text, lines: args.lines || [], revision: args.revision });
      if (args.action === 'remove') return removeNote(deltaBin, args.noteId, opts);
      return { ok: false, error: `Unsupported note action: ${args.action}` };
    }

    case 'delta_blame': {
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
        case 'org_list': return listOrganizations(deltaBin);
        case 'org_current': return currentOrganization(deltaBin);
        case 'org_create': return createOrganization(deltaBin, args.name);
        case 'org_switch': return switchOrganization(deltaBin, args.orgId);
        case 'org_invite': return inviteToOrganization(deltaBin, args.emails || [], args.orgId);
        case 'open': return openInDelta(deltaBin, args.pathOrUrl);
        case 'update_check': return checkDeltaUpdate(deltaBin);
        case 'mcp_search': return searchDeltaMcpTools(deltaBin, args.query || '', { server: args.server });
        default: return { ok: false, error: `Unsupported account action: ${args.action}` };
      }
    }

    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}

export function handleJsonRpcMessage(msg, env = process.env) {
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
      const outcome = callTool(toolName, toolArgs, env);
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
  let framing = 'ndjson'; // Auto-switches to 'content-length' if client sends Content-Length headers.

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

  function processBuffer() {
    while (buffer.length > 0) {
      // Check for Content-Length header framing.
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
        try {
          send(handleJsonRpcMessage(JSON.parse(rawMsg)));
        } catch {
          send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }
        continue;
      }

      // Standard MCP stdio newline-delimited JSON framing.
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).toString('utf8').trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      try {
        send(handleJsonRpcMessage(JSON.parse(line)));
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    processBuffer();
  });

  process.stdin.on('error', () => {
    process.exit(0);
  });
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  startStdioServer();
}
