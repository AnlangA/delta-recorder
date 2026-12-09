#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  blameFile,
  checkAuthStatus,
  checkContract,
  findDeltaBinary,
  getDeltaVersion,
  getThreadStatus,
  inviteToThread,
  listOrganizations,
  listThreads,
  searchThreads,
  shareThread,
  showThread,
  unshareThread,
} from './delta-cli.mjs';
import { handleHookEvent } from './record.mjs';
import {
  listSessionStates,
  loadConfig,
  loadSessionState,
  readRecentLogs,
  resolveDataDir,
  saveConfig,
  saveSessionState,
} from './state.mjs';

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
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function resolveTargetSession(dataDir, flags) {
  if (flags.conversation) {
    return loadSessionState(dataDir, flags.conversation);
  }
  const sessions = listSessionStates(dataDir);
  return sessions.length > 0 ? sessions[0] : null;
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

export function runManageCommand(argv, env = process.env) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] || 'status';
  const dataDir = resolveDataDir({ env, artifactDirectoryPath: flags['artifact-dir'] });
  const deltaBin = findDeltaBinary(env);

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

  if (cmd === 'status') {
    const config = loadConfig(dataDir);
    const sessions = listSessionStates(dataDir);
    const active = flags.conversation ? loadSessionState(dataDir, flags.conversation) : (sessions[0] || null);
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
      activeSession: active,
      liveThread,
      liveThreadError,
      totalRecordedSessions: sessions.length,
      recentLogs: readRecentLogs(dataDir, 15),
    };
  }

  if (!deltaBin) {
    return { ok: false, error: 'Delta CLI not found. Install Delta from https://delta.dev and sign in with `delta auth login`.' };
  }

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

  if (cmd === 'share' || cmd === 'unshare' || cmd === 'invite') {
    let threadId = flags.thread || null;
    if (!threadId) {
      const session = resolveTargetSession(dataDir, flags);
      threadId = session?.threadId || null;
    }
    if (!threadId) {
      return { ok: false, error: 'No recorded Delta thread found for this session. Pass --thread <id> or --conversation <id>.' };
    }
    if (cmd === 'share') {
      const res = shareThread(deltaBin, threadId);
      if (res.ok && res.data?.url && flags.conversation) {
        const session = loadSessionState(dataDir, flags.conversation);
        session.threadUrl = res.data.url;
        saveSessionState(dataDir, session);
      }
      return res;
    }
    if (cmd === 'unshare') {
      return unshareThread(deltaBin, threadId);
    }
    const emails = positional.slice(1);
    if (emails.length === 0) {
      return { ok: false, error: 'Usage: manage.mjs invite <email...> [--conversation <id> | --thread <id>]' };
    }
    return inviteToThread(deltaBin, threadId, emails);
  }

  if (cmd === 'threads') {
    const limit = flags.limit ? Number(flags.limit) : 20;
    return listThreads(deltaBin, limit);
  }

  if (cmd === 'search') {
    const query = positional.slice(1).join(' ').trim();
    if (!query) return { ok: false, error: 'Usage: manage.mjs search <query>' };
    return searchThreads(deltaBin, query);
  }

  if (cmd === 'show') {
    const threadId = positional[1] || resolveTargetSession(dataDir, flags)?.threadId;
    if (!threadId) return { ok: false, error: 'Usage: manage.mjs show <thread-id> [--format summarize|prose|full|messages]' };
    const format = typeof flags.format === 'string' ? flags.format : 'summarize';
    return showThread(deltaBin, threadId, format);
  }

  if (cmd === 'blame') {
    const filePath = positional[1];
    if (!filePath) return { ok: false, error: 'Usage: manage.mjs blame <file-path> [--cwd <dir>]' };
    return blameFile(deltaBin, filePath, flags.cwd || process.cwd());
  }

  return { ok: false, error: `Unknown command: ${cmd}` };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const result = runManageCommand(process.argv.slice(2));
  printJson(result);
  process.exit(result.ok === false ? 1 : 0);
}
