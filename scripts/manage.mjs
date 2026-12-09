#!/usr/bin/env node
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
  checkContract,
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
  getDeltaVersion,
  getGpuiState,
  getThreadData,
  getThreadRequest,
  getThreadStatus,
  getThreadTree,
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
} from './delta-cli.mjs';
import { ensureBinding, flushPending, handleHookEvent } from './record.mjs';
import {
  listSessionStates,
  loadConfig,
  loadSessionState,
  readRecentLogs,
  resolveDataDir,
  saveConfig,
  saveSessionState,
} from './state.mjs';
import {
  buildEnvelope,
  buildIdleUpdate,
  buildRunningUpdate,
  buildTitleUpdate,
  buildUserMessageUpdate,
  loadFileContentBlock,
} from './transcript.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        if (flags[key] === undefined) flags[key] = next;
        else if (Array.isArray(flags[key])) flags[key].push(next);
        else flags[key] = [flags[key], next];
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function asBool(v) {
  return v === true || v === 'true' || v === '1';
}

export function resolveTargetSession(dataDir, conversationId) {
  if (conversationId) {
    return loadSessionState(dataDir, conversationId);
  }
  const sessions = listSessionStates(dataDir);
  return sessions.length > 0 ? sessions[0] : null;
}

/**
 * Compact a session state for status reporting (avoids spilling hundreds of tool-call entries).
 */
export function summarizeSessionState(session, verbose = false) {
  if (!session) return null;
  if (verbose) return session;
  const { recordedToolCalls, recordedUserSteps, lastTurnAgentText, touchedFiles, ...rest } = session;
  const files = Array.isArray(touchedFiles) ? touchedFiles : [];
  return {
    ...rest,
    lastTurnAgentPreview: lastTurnAgentText ? `${String(lastTurnAgentText).slice(0, 140)}${String(lastTurnAgentText).length > 140 ? '…' : ''}` : '',
    touchedFileCount: files.length,
    recentTouchedFiles: files.slice(-5),
    recordedToolCallCount: Object.keys(recordedToolCalls || {}).length,
    recordedUserStepCount: Array.isArray(recordedUserSteps) ? recordedUserSteps.length : 0,
  };
}

/**
 * Attach any local file (image, audio, PDF, CSV, XLSX, DOCX, text/code), URL resource link,
 * custom notice, or title rename directly into a recorded Delta thread.
 */
export function attachContentToThread({
  deltaBin,
  dataDir,
  env = process.env,
  conversationId,
  threadId,
  filePath,
  url,
  urlName,
  caption,
  noticeTitle,
  noticeDescription,
  noticeSeverity = 'info',
  renameTitle,
}) {
  const config = loadConfig(dataDir);
  const session = resolveTargetSession(dataDir, conversationId);
  if (!session && !threadId) {
    return { ok: false, error: 'No recorded Delta session found. Provide conversationId or threadId.' };
  }

  const targetSession = session || loadSessionState(dataDir, conversationId || `manual-${threadId}`);
  if (threadId && !targetSession.threadId) {
    targetSession.threadId = threadId;
  }
  if (!targetSession.threadId) {
    const ok = ensureBinding(deltaBin, targetSession, config, {}, dataDir, env);
    if (!ok) return { ok: false, error: targetSession.lastError || 'Failed to bind Delta thread' };
  }

  const status = getThreadStatus(deltaBin, {
    threadId: targetSession.threadId,
    source: config.source,
    externalId: targetSession.conversationId,
    timeoutMs: 8000,
  });
  if (status.ok) {
    targetSession.nextSequence = Math.max(targetSession.nextSequence, status.nextSequence);
  }

  const pending = [];

  if (renameTitle) {
    const seq = targetSession.nextSequence;
    targetSession.nextSequence += 1;
    pending.push(buildEnvelope(seq, buildTitleUpdate(String(renameTitle).trim())));
    targetSession.title = String(renameTitle).trim();
    targetSession.titleSet = true;
    targetSession.titleSource = 'annotation';
  }

  if (noticeTitle) {
    // Delta requires `notice` records to carry a valid `turnSequence`.
    let turnSeq = targetSession.activeTurnSequence;
    let openedEphemeralTurn = false;
    if (!turnSeq) {
      turnSeq = targetSession.nextSequence;
      targetSession.nextSequence += 1;
      pending.push(buildEnvelope(turnSeq, buildRunningUpdate(), turnSeq));
      openedEphemeralTurn = true;
    }
    const seq = targetSession.nextSequence;
    targetSession.nextSequence += 1;
    pending.push(buildEnvelope(seq, {
      sessionUpdate: 'notice',
      severity: ['info', 'warning', 'error'].includes(noticeSeverity) ? noticeSeverity : 'info',
      title: String(noticeTitle),
      ...(noticeDescription ? { description: String(noticeDescription) } : {}),
    }, turnSeq));
    if (openedEphemeralTurn) {
      const idleSeq = targetSession.nextSequence;
      targetSession.nextSequence += 1;
      pending.push(buildEnvelope(idleSeq, buildIdleUpdate(), turnSeq));
    }
  }

  const blocks = [];
  if (filePath) {
    const block = loadFileContentBlock(filePath, { allowImages: true, allowFiles: true });
    if (!block) {
      return { ok: false, error: `Could not read or encode file: ${filePath}` };
    }
    blocks.push(block);
  }
  if (url) {
    blocks.push({
      type: 'resource_link',
      uri: String(url),
      name: String(urlName || url),
    });
  }

  if (blocks.length > 0 || caption) {
    const seq = targetSession.nextSequence;
    targetSession.nextSequence += 1;
    const msgUpdate = buildUserMessageUpdate(
      `ag:${targetSession.conversationId}:attach:${seq}`,
      caption || '',
      blocks,
    );
    if (msgUpdate) {
      pending.push(buildEnvelope(seq, msgUpdate));
    }
  }

  if (pending.length === 0) {
    return { ok: false, error: 'Nothing to attach. Provide filePath, url, caption, noticeTitle, or renameTitle.' };
  }

  const flushed = flushPending(deltaBin, targetSession, config, pending, dataDir);
  saveSessionState(dataDir, targetSession);
  return {
    ok: flushed.ok,
    threadId: targetSession.threadId,
    appended: flushed.acceptedCount,
    nextSequence: targetSession.nextSequence,
    attachedTypes: blocks.map((b) => b.type),
    error: flushed.ok ? null : targetSession.lastError,
  };
}

export function runManageCommand(argv, env = process.env) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] || 'status';
  const sub = positional[1] || '';
  const dataDir = resolveDataDir({ env, artifactDirectoryPath: flags['artifact-dir'] });
  const deltaBin = findDeltaBinary(env);

  /* ---- Recorder Controls ---- */
  if (cmd === 'pause') {
    if (flags.conversation) {
      const session = loadSessionState(dataDir, flags.conversation);
      session.paused = true;
      saveSessionState(dataDir, session);
      return { ok: true, scope: 'session', conversationId: session.conversationId, paused: true };
    }
    const cfg = saveConfig(dataDir, { paused: true });
    return { ok: true, scope: 'global', paused: cfg.paused };
  }

  if (cmd === 'resume') {
    if (flags.conversation) {
      const session = loadSessionState(dataDir, flags.conversation);
      session.paused = false;
      saveSessionState(dataDir, session);
      return { ok: true, scope: 'session', conversationId: session.conversationId, paused: false };
    }
    const cfg = saveConfig(dataDir, { paused: false });
    return { ok: true, scope: 'global', paused: cfg.paused };
  }

  if (cmd === 'config') {
    const patch = {};
    for (const boolKey of ['paused', 'autoAttachWorktree', 'recordThinking', 'recordToolOutput', 'recordImages', 'recordFiles', 'recordDiffs', 'recordSummaries', 'recordToolMedia', 'captureEdits']) {
      if (flags[boolKey] !== undefined) patch[boolKey] = asBool(flags[boolKey]);
    }
    if (flags.organization !== undefined) patch.organization = flags.organization === 'null' ? null : String(flags.organization);
    if (flags.visibility !== undefined) patch.visibility = String(flags.visibility);
    const cfg = Object.keys(patch).length > 0 ? saveConfig(dataDir, patch) : loadConfig(dataDir);
    return { ok: true, config: cfg };
  }

  if (cmd === 'status') {
    const config = loadConfig(dataDir);
    const sessions = listSessionStates(dataDir);
    const active = flags.conversation ? loadSessionState(dataDir, flags.conversation) : (sessions[0] || null);
    const verbose = asBool(flags.verbose);
    const cli = {
      found: Boolean(deltaBin),
      path: deltaBin,
      version: deltaBin ? getDeltaVersion(deltaBin) : null,
      contract: deltaBin ? checkContract(deltaBin) : null,
      auth: deltaBin ? checkAuthStatus(deltaBin) : null,
      organizations: deltaBin ? listOrganizations(deltaBin).organizations : [],
    };
    let liveThread = null;
    let liveThreadError = null;
    if (deltaBin && active?.threadId) {
      const st = getThreadStatus(deltaBin, {
        threadId: active.threadId,
        source: config.source,
        externalId: active.conversationId,
        timeoutMs: 10000,
      });
      if (st.ok) {
        liveThread = {
          threadId: st.threadId,
          title: st.title,
          url: st.url,
          visibility: st.visibility,
          nextSequence: st.nextSequence,
          upload: st.upload,
        };
      } else {
        liveThreadError = st.error || 'unknown error';
      }
    }
    return {
      ok: true,
      dataDir,
      config,
      cli,
      activeSession: summarizeSessionState(active, verbose),
      liveThread,
      liveThreadError,
      totalRecordedSessions: sessions.length,
      recentLogs: readRecentLogs(dataDir, verbose ? 15 : 8),
    };
  }

  if (!deltaBin) {
    return { ok: false, error: 'Delta CLI not found. Install Delta from https://delta.dev and sign in with `delta auth login`.' };
  }

  /* ---- Recording Sync & Attachments ---- */
  if (cmd === 'sync') {
    const conversationId = flags.conversation;
    const transcriptPath = flags.transcript;
    if (!conversationId || !transcriptPath) {
      return { ok: false, error: 'Usage: manage.mjs sync --conversation <id> --transcript <path> [--cwd <dir>]' };
    }
    const payload = {
      hookEventName: 'Stop',
      conversationId,
      transcriptPath,
      cwd: flags.cwd || process.cwd(),
      workspacePaths: flags.cwd ? [flags.cwd] : [],
      terminationReason: 'NO_TOOL_CALL',
    };
    const result = handleHookEvent(payload, { env, deltaBinOverride: deltaBin });
    return { ok: result.status === 'ok', ...result };
  }

  if (cmd === 'attach') {
    return attachContentToThread({
      deltaBin,
      dataDir,
      env,
      conversationId: flags.conversation,
      threadId: flags.thread,
      filePath: positional[1] || flags.file,
      url: flags.url,
      urlName: flags['url-name'],
      caption: flags.caption,
      noticeTitle: flags['notice-title'],
      noticeDescription: flags['notice-description'],
      noticeSeverity: flags.severity || 'info',
      renameTitle: flags.title,
    });
  }

  /* ---- Sharing ---- */
  if (cmd === 'share' || cmd === 'unshare' || cmd === 'invite') {
    const threadId = flags.thread || resolveTargetSession(dataDir, flags.conversation)?.threadId || null;
    if (!threadId) {
      return { ok: false, error: 'No recorded Delta thread found for this session. Pass --thread <id> or --conversation <id>.' };
    }
    if (cmd === 'share') {
      const res = shareThread(deltaBin, threadId, { visibility: flags.visibility || 'organization' });
      if (res.ok && res.data?.url && flags.conversation) {
        const session = loadSessionState(dataDir, flags.conversation);
        session.threadUrl = res.data.url;
        saveSessionState(dataDir, session);
      }
      return res;
    }
    if (cmd === 'unshare') return unshareThread(deltaBin, threadId);
    const emails = positional.slice(1);
    if (emails.length === 0) return { ok: false, error: 'Usage: manage.mjs invite <email...> [--conversation <id> | --thread <id>]' };
    return inviteToThread(deltaBin, threadId, emails);
  }

  /* ---- Thread Discovery, Q&A & Lifecycle ---- */
  if (cmd === 'threads') {
    const limit = flags.limit ? Number(flags.limit) : 20;
    return listThreads(deltaBin, { limit, subagents: asBool(flags.subagents) });
  }

  if (cmd === 'search') {
    const query = positional.slice(1).join(' ').trim();
    return searchThreads(deltaBin, query, {
      local: asBool(flags.local),
      subagents: asBool(flags.subagents),
      similarTo: flags['similar-to'],
      limit: flags.limit,
    });
  }

  if (cmd === 'ask') {
    const question = positional.slice(1).join(' ').trim();
    if (!question) return { ok: false, error: 'Usage: manage.mjs ask <question> [--thread <id>] [--from <query>] [--local]' };
    return askThreads(deltaBin, question, {
      threads: asArray(flags.thread),
      from: flags.from,
      local: asBool(flags.local),
      limit: flags.limit ? Number(flags.limit) : 5,
      model: flags.model,
    });
  }

  if (cmd === 'show') {
    const tids = positional.slice(1);
    const useCurrent = asBool(flags.current);
    const activeTid = resolveTargetSession(dataDir, flags.conversation)?.threadId;
    const target = useCurrent ? undefined : (tids.length > 0 ? tids : activeTid);
    if (!target && !useCurrent) {
      return { ok: false, error: 'Usage: manage.mjs show <thread-id...> [--format summarize|prose|full|messages|highlights|comments]' };
    }
    const showEnv = useCurrent && !env.DELTA_CURRENT_THREAD_ID && activeTid
      ? { ...env, DELTA_CURRENT_THREAD_ID: activeTid }
      : env;
    return showThread(deltaBin, target, {
      format: useCurrent ? 'highlights' : (typeof flags.format === 'string' ? flags.format : 'summarize'),
      messages: flags.messages,
      current: useCurrent,
      env: showEnv,
    });
  }

  if (cmd === 'tree') {
    const threadId = positional[1] || resolveTargetSession(dataDir, flags.conversation)?.threadId;
    return getThreadTree(deltaBin, threadId, { cursor: flags.cursor ? Number(flags.cursor) : 0 });
  }

  if (cmd === 'thread') {
    const tid = positional[2] || flags.thread || resolveTargetSession(dataDir, flags.conversation)?.threadId;
    if (sub === 'create') {
      return createOrReuseThread(deltaBin, {
        source: flags.source || null,
        externalId: flags['external-id'] || null,
        title: flags.title,
        prompt: flags.prompt,
        model: flags.model,
        start: asBool(flags.start),
        fromThread: flags.from,
        organization: flags.organization,
        visibility: flags.visibility,
        parentThreadId: flags.parent,
        childName: flags.name,
        sharedWorktrees: asBool(flags['shared-worktrees']),
        isolatedWorktrees: asBool(flags['isolated-worktrees']),
        forkAfter: flags['fork-after'],
        forkExternalId: flags['fork-external-id'],
        noWorktrees: asBool(flags['no-worktrees']),
      });
    }
    if (sub === 'status') {
      const session = resolveTargetSession(dataDir, flags.conversation);
      const extId = flags['external-id'] || session?.conversationId;
      if (!tid || !extId) return { ok: false, error: 'Usage: manage.mjs thread status <thread-id> --external-id <id> [--source antigravity]' };
      return getThreadStatus(deltaBin, { threadId: tid, source: flags.source || 'antigravity', externalId: extId });
    }
    if (sub === 'fork') {
      if (!tid) return { ok: false, error: 'Usage: manage.mjs thread fork <thread-id> [--name <name>] [--subthread]' };
      return forkThread(deltaBin, tid, {
        name: flags.name,
        subthread: asBool(flags.subthread),
        sharedWorktrees: asBool(flags['shared-worktrees']),
        atVersion: flags['at-version'],
        fromVersion: flags['from-version'],
        atAnchor: flags['at-anchor'],
        revertToAnchor: asBool(flags['revert-to-anchor']),
        revertNotice: flags['revert-notice'],
      });
    }
    if (sub === 'sync') return syncThreads(deltaBin, positional.slice(2).length ? positional.slice(2) : [tid]);
    if (sub === 'archive') return tid ? archiveThread(deltaBin, tid) : { ok: false, error: 'Missing thread id' };
    if (sub === 'unarchive') return tid ? unarchiveThread(deltaBin, tid) : { ok: false, error: 'Missing thread id' };
    if (sub === 'stop') return tid ? stopThread(deltaBin, tid) : { ok: false, error: 'Missing thread id' };
    if (sub === 'discard') return tid ? discardThread(deltaBin, tid, { force: asBool(flags.force) }) : { ok: false, error: 'Missing thread id' };
    if (sub === 'delete') return tid ? deleteThread(deltaBin, tid, asBool(flags.force)) : { ok: false, error: 'Missing thread id' };
    if (sub === 'send') {
      const msg = positional.slice(3).join(' ').trim() || flags.message;
      if (!tid || !msg) return { ok: false, error: 'Usage: manage.mjs thread send <thread-id> <message> [--from <sender-thread>]' };
      return sendThreadMessage(deltaBin, tid, msg, { fromThread: flags.from });
    }
    if (sub === 'merge') {
      if (!tid || !flags.into) return { ok: false, error: 'Usage: manage.mjs thread merge <source-thread> --into <dest-thread>' };
      return mergeThreadWorktrees(deltaBin, tid, flags.into);
    }
    if (sub === 'import') {
      return importThreads(deltaBin, positional[2] || 'conductor', { dryRun: flags['dry-run'] !== 'false' && asBool(flags['dry-run']) });
    }
    if (sub === 'inspect') return tid ? inspectThread(deltaBin, tid) : { ok: false, error: 'Missing thread id' };
    if (sub === 'request') return tid ? getThreadRequest(deltaBin, tid) : { ok: false, error: 'Missing thread id' };
    if (sub === 'data') return getThreadData(deltaBin, tid, { stub: flags.stub });
    if (sub === 'capture-start') {
      const session = resolveTargetSession(dataDir, flags.conversation);
      const extId = flags['external-id'] || session?.conversationId;
      if (!tid || !extId || !flags['tool-call-id']) return { ok: false, error: 'Missing threadId, --external-id, or --tool-call-id' };
      return threadCaptureStart(deltaBin, {
        threadId: tid,
        source: flags.source || 'antigravity',
        externalId: extId,
        toolCallId: flags['tool-call-id'],
        startedAtMs: flags['started-at'] ? Number(flags['started-at']) : undefined,
        ownerPid: flags['owner-pid'] ? Number(flags['owner-pid']) : undefined,
      });
    }
    if (sub === 'capture-stop') {
      const session = resolveTargetSession(dataDir, flags.conversation);
      const extId = flags['external-id'] || session?.conversationId;
      if (!tid || !extId || !flags['tool-call-id']) return { ok: false, error: 'Missing threadId, --external-id, or --tool-call-id' };
      return threadCaptureStop(deltaBin, {
        threadId: tid,
        source: flags.source || 'antigravity',
        externalId: extId,
        toolCallId: flags['tool-call-id'],
        endedAtMs: flags['ended-at'] ? Number(flags['ended-at']) : undefined,
      });
    }
    return { ok: false, error: `Unknown thread subcommand: ${sub}` };
  }

  /* ---- Worktrees & delta add ---- */
  if (cmd === 'worktree') {
    if (sub === 'list') return listWorktrees(deltaBin, { threadId: flags.thread });
    if (sub === 'create') {
      const repo = positional[2] || flags.repository || process.cwd();
      return createWorktree(deltaBin, repo, { revision: positional[3] || flags.revision, organization: flags.organization });
    }
    if (sub === 'attach') {
      const ref = positional[2] || flags.reference;
      const tid = flags.thread || resolveTargetSession(dataDir, flags.conversation)?.threadId;
      if (!ref || !tid) return { ok: false, error: 'Usage: manage.mjs worktree attach <reference> --thread <thread-id>' };
      return attachWorktree(deltaBin, ref, tid);
    }
    if (sub === 'detach') {
      const ref = positional[2] || flags.reference;
      const tid = flags.thread || resolveTargetSession(dataDir, flags.conversation)?.threadId;
      if (!ref || !tid) return { ok: false, error: 'Usage: manage.mjs worktree detach <reference> --thread <thread-id>' };
      return detachWorktree(deltaBin, ref, tid);
    }
    if (sub === 'diff') {
      const ref = positional[2] || flags.worktree;
      if (!ref) return { ok: false, error: 'Usage: manage.mjs worktree diff <worktree-ref> [--merge <source-ref>]' };
      return diffWorktree(deltaBin, ref, { mergeSource: flags.merge, version: flags.version });
    }
    if (sub === 'merge') {
      const src = positional[2] || flags.source;
      if (!src || !flags.into) return { ok: false, error: 'Usage: manage.mjs worktree merge <source-ref> --into <dest-ref>' };
      return mergeWorktree(deltaBin, src, flags.into, { version: flags.version });
    }
    if (sub === 'mount') {
      const ref = positional[2];
      const dir = positional[3];
      if (!ref || !dir) return { ok: false, error: 'Usage: manage.mjs worktree mount <reference> <directory> [--existing-checkout]' };
      return mountWorktree(deltaBin, ref, dir, { existingCheckout: asBool(flags['existing-checkout']) });
    }
    if (sub === 'separate') {
      const dir = positional[2] || flags.directory;
      if (!dir) return { ok: false, error: 'Usage: manage.mjs worktree separate <directory>' };
      return separateWorktree(deltaBin, dir);
    }
    return { ok: false, error: `Unknown worktree subcommand: ${sub}` };
  }

  if (cmd === 'add') {
    const paths = positional.slice(1);
    if (paths.length === 0) return { ok: false, error: 'Usage: manage.mjs add <path...> [--force] [--cwd <dir>]' };
    return addUntrackedPaths(deltaBin, paths, { force: asBool(flags.force), cwd: flags.cwd || process.cwd() });
  }

  /* ---- Notes, Blame & Commit Alias ---- */
  if (cmd === 'note') {
    const opts = { repository: flags.repository, cwd: flags.cwd || process.cwd() };
    if (sub === 'kinds') return listNoteKinds(deltaBin, opts);
    if (sub === 'list') {
      const file = positional[2] || flags.file;
      if (!file || !flags.kind) return { ok: false, error: 'Usage: manage.mjs note list <file> --kind <kind> [--lines START,END]' };
      return listNotes(deltaBin, { ...opts, file, kind: flags.kind, lines: asArray(flags.lines), revision: flags.revision });
    }
    if (sub === 'show') {
      const id = positional[2] || flags.id;
      if (!id) return { ok: false, error: 'Usage: manage.mjs note show <note-id>' };
      return showNote(deltaBin, id, opts);
    }
    if (sub === 'add') {
      const file = positional[2] || flags.file;
      if (!file || !flags.kind || (flags.text === undefined && !flags['payload-file'])) {
        return { ok: false, error: 'Usage: manage.mjs note add <file> --kind <kind> (--text <text> | --payload-file <path>) [--lines START,END]' };
      }
      return addNote(deltaBin, { ...opts, file, kind: flags.kind, text: flags.text, payloadFile: flags['payload-file'], lines: asArray(flags.lines), revision: flags.revision });
    }
    if (sub === 'remove') {
      const id = positional[2] || flags.id;
      if (!id) return { ok: false, error: 'Usage: manage.mjs note remove <note-id>' };
      return removeNote(deltaBin, id, opts);
    }
    return { ok: false, error: `Unknown note subcommand: ${sub}` };
  }

  if (cmd === 'blame') {
    if (asBool(flags.schema)) {
      return blameSchema(deltaBin, { jsonVersion: flags['json-version'] });
    }
    const filePath = positional[1];
    if (!filePath) return { ok: false, error: 'Usage: manage.mjs blame <file-path> [--cwd <dir>] [--lines START,END] [--revision <rev>] [--schema]' };
    return blameFile(deltaBin, filePath, {
      cwd: flags.cwd || process.cwd(),
      repository: flags.repository,
      revision: flags.revision,
      lines: flags.lines,
      jsonVersion: flags['json-version'],
    });
  }

  if (cmd === 'commit-alias') {
    if (!flags.from || !flags.to) return { ok: false, error: 'Usage: manage.mjs commit-alias --from <rev> --to <rev> [--repository <dir>]' };
    return aliasCommit(deltaBin, { from: flags.from, to: flags.to, repository: flags.repository, cwd: flags.cwd || process.cwd() });
  }

  /* ---- Auth, Organizations, Integrations, App, Updates & DB Diagnostics ---- */
  if (cmd === 'auth') {
    if (sub === 'status' || !sub) return { ok: true, ...checkAuthStatus(deltaBin) };
    if (sub === 'login') return authLogin(deltaBin, { noBrowser: flags['no-browser'] !== 'false', noWait: flags['no-wait'] !== 'false' });
    if (sub === 'wait') return positional[2] ? authWait(deltaBin, positional[2]) : { ok: false, error: 'Missing login_id' };
    if (sub === 'cancel') return positional[2] ? authCancel(deltaBin, positional[2]) : { ok: false, error: 'Missing login_id' };
    if (sub === 'logout') return authLogout(deltaBin);
    return { ok: false, error: `Unknown auth subcommand: ${sub}` };
  }

  if (cmd === 'org') {
    if (sub === 'list') return listOrganizations(deltaBin);
    if (sub === 'current') return currentOrganization(deltaBin);
    if (sub === 'create') return positional[2] ? createOrganization(deltaBin, positional[2]) : { ok: false, error: 'Missing org name' };
    if (sub === 'switch') return positional[2] ? switchOrganization(deltaBin, positional[2]) : { ok: false, error: 'Missing org id' };
    if (sub === 'invite') {
      const emails = positional.slice(2);
      return emails.length ? inviteToOrganization(deltaBin, emails, flags.org) : { ok: false, error: 'Missing emails' };
    }
    return { ok: false, error: `Unknown org subcommand: ${sub}` };
  }

  if (cmd === 'integration') {
    if (sub === 'register') return registerIntegration(deltaBin, positional[2] || 'claude-code');
    return { ok: false, error: `Unknown integration subcommand: ${sub}` };
  }

  if (cmd === 'open') return openInDelta(deltaBin, positional[1]);
  if (cmd === 'update-check') return checkDeltaUpdate(deltaBin);
  if (cmd === 'update') return installDeltaUpdate(deltaBin);
  if (cmd === 'gpui-state') return getGpuiState(deltaBin);
  if (cmd === 'mcp-search') {
    const query = positional.slice(1).join(' ').trim();
    if (!query) return { ok: false, error: 'Usage: manage.mjs mcp-search <query> [--server <server>]' };
    return searchDeltaMcpTools(deltaBin, query, { server: flags.server });
  }

  if (cmd === 'db') {
    const dbOpt = { database: flags.database };
    if (sub === 'users') return dbUsers(deltaBin, dbOpt);
    if (sub === 'stats') return dbStats(deltaBin, dbOpt);
    if (sub === 'attribute') return dbAttribute(deltaBin, dbOpt);
    if (sub === 'worktree-files') return dbWorktreeFiles(deltaBin, { ...dbOpt, top: flags.top ? Number(flags.top) : 100, digests: asBool(flags.digests) });
    if (sub === 'node') return positional[2] ? dbNode(deltaBin, positional[2], dbOpt) : { ok: false, error: 'Missing node id' };
    if (sub === 'root') return positional[2] ? dbRoot(deltaBin, positional[2], dbOpt) : { ok: false, error: 'Missing root id' };
    return { ok: false, error: `Unknown db subcommand: ${sub}` };
  }

  return { ok: false, error: `Unknown command: ${cmd}` };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const result = runManageCommand(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok === false ? 1 : 0);
}
