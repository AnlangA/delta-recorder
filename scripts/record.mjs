#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  appendThreadRecords,
  checkAuthStatus,
  checkContract,
  createAndAttachWorktree,
  createOrReuseThread,
  findDeltaBinary,
  findGitRoot,
  getThreadStatus,
  listOrganizations,
} from './delta-cli.mjs';
import {
  appendLog,
  loadConfig,
  loadSessionState,
  resolveDataDir,
  saveSessionState,
} from './state.mjs';
import {
  buildAgentMessageUpdate,
  buildAgentThoughtUpdate,
  buildEnvelope,
  buildIdleUpdate,
  buildPlanUpdate,
  buildRunningUpdate,
  buildTitleUpdate,
  buildToolCallResultUpdate,
  buildToolCallStartUpdate,
  buildUserMessageUpdate,
  cleanToolResultContent,
  deriveThreadTitle,
  extractUserRequest,
  hashText,
  readTranscriptStepByIndex,
  readTranscriptSteps,
} from './transcript.mjs';

const PLACEHOLDER_TITLES = new Set(['New conversation', 'Recorded conversation']);
const OMITTED_UI_TOOLS = new Set(['update_focus']);

function resolveTargetOrganization(deltaBin, config, env) {
  const configured = env?.DELTA_ORGANIZATION?.trim() || config.organization || null;
  if (configured) return configured;
  const listed = listOrganizations(deltaBin);
  if (!listed.ok || listed.organizations.length === 0) return null;
  const current = listed.organizations.find((o) => o && o.current);
  return (current || listed.organizations[0])?.id || null;
}

/**
 * Ensure a Delta thread binding exists and its sequence frontier is synchronized.
 */
function ensureBinding(deltaBin, state, config, payload, dataDir, env) {
  if (state.threadId) {
    return true;
  }

  const contract = checkContract(deltaBin);
  if (!contract.ok) {
    state.lastError = `Delta CLI contract check failed: ${contract.error}`;
    appendLog(dataDir, 'WARN', state.lastError);
    saveSessionState(dataDir, state);
    return false;
  }

  const auth = checkAuthStatus(deltaBin);
  if (!auth.signedIn) {
    state.lastError = `Delta CLI not signed in (${auth.status || auth.error || 'unknown'})`;
    appendLog(dataDir, 'INFO', state.lastError);
    saveSessionState(dataDir, state);
    return false;
  }

  const organization = resolveTargetOrganization(deltaBin, config, env);
  const visibility = env?.DELTA_VISIBILITY?.trim() || config.visibility || 'private';
  const initialTitle = deriveThreadTitle(payload.lastUserInput || '');
  const created = createOrReuseThread(deltaBin, {
    source: config.source,
    externalId: state.conversationId,
    title: initialTitle || undefined,
    organization: organization || undefined,
    visibility: organization ? visibility : undefined,
  });
  if (!created.ok) {
    state.lastError = `delta thread create failed: ${created.error}`;
    appendLog(dataDir, 'ERROR', state.lastError);
    saveSessionState(dataDir, state);
    return false;
  }

  state.threadId = created.threadId;
  if (initialTitle && created.created) {
    state.title = initialTitle;
    state.titleSet = true;
  }

  // Query authoritative frontier so resumed or recreated local state never reuses sequence numbers.
  const status = getThreadStatus(deltaBin, {
    threadId: state.threadId,
    source: config.source,
    externalId: state.conversationId,
  });
  if (status.ok) {
    state.nextSequence = Math.max(state.nextSequence, status.nextSequence);
    if (status.url) state.threadUrl = status.url;
    if (status.title && !PLACEHOLDER_TITLES.has(status.title)) {
      state.title = status.title;
      state.titleSet = true;
    }
  }

  state.lastError = null;
  appendLog(
    dataDir,
    'INFO',
    `Bound conversation ${state.conversationId} -> thread ${state.threadId} (org=${organization || 'none'}, visibility=${visibility}, nextSequence=${state.nextSequence})`,
  );
  return true;
}

/**
 * Attach any Git repositories in the session's workspace paths (idempotently).
 */
function maybeAttachWorktrees(deltaBin, state, config, payload, dataDir) {
  if (!config.autoAttachWorktree || !state.threadId) return;
  const candidates = [];
  if (Array.isArray(payload.workspacePaths)) {
    candidates.push(...payload.workspacePaths);
  }
  if (payload.cwd) {
    candidates.push(payload.cwd);
  }

  const seenRoots = new Set(state.attachedRepos.map((p) => path.resolve(p).toLowerCase()));
  for (const dir of candidates) {
    const repoRoot = findGitRoot(dir);
    if (!repoRoot) continue;
    const key = repoRoot.toLowerCase();
    if (seenRoots.has(key)) continue;

    const attached = createAndAttachWorktree(deltaBin, {
      threadId: state.threadId,
      repoRoot,
    });
    if (attached.ok) {
      seenRoots.add(key);
      state.attachedRepos.push(repoRoot);
      appendLog(dataDir, 'INFO', `Attached worktree ${attached.reference} for ${repoRoot}`);
    } else if (!attached.skipped) {
      appendLog(dataDir, 'WARN', `Could not attach worktree for ${repoRoot}: ${attached.error}`);
    }
  }
}

function primaryWorkspaceRoot(payload, state) {
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
    return payload.workspacePaths[0];
  }
  if (payload.cwd) return payload.cwd;
  if (Array.isArray(state.workspacePaths) && state.workspacePaths.length > 0) {
    return state.workspacePaths[0];
  }
  return undefined;
}

/**
 * Queue a schema-1 record into `pending`, advancing `state.nextSequence`.
 */
function enqueue(state, pending, update, { startsTurn = false, turnSequence } = {}) {
  const seq = state.nextSequence;
  state.nextSequence += 1;
  const scopedTurn = startsTurn ? seq : (turnSequence !== undefined ? turnSequence : state.activeTurnSequence);
  if (startsTurn) {
    state.activeTurnSequence = seq;
  }
  pending.push(buildEnvelope(seq, update, scopedTurn || undefined));
  return seq;
}

function ensureActiveTurn(state, pending) {
  if (state.activeTurnSequence === null) {
    enqueue(state, pending, buildRunningUpdate(), { startsTurn: true });
  }
}

function closeActiveTurn(state, pending, terminationReason, errorText) {
  if (state.activeTurnSequence !== null) {
    const turnSeq = state.activeTurnSequence;
    enqueue(state, pending, buildIdleUpdate(terminationReason, errorText), { turnSequence: turnSeq });
    state.activeTurnSequence = null;
  }
}

/**
 * Flush queued records to Delta. If Delta reports a sequence mismatch, refresh frontier once and retry.
 */
function flushPending(deltaBin, state, config, pending, dataDir) {
  if (pending.length === 0 || !state.threadId) return { ok: true, acceptedCount: 0 };

  let res = appendThreadRecords(deltaBin, {
    threadId: state.threadId,
    source: config.source,
    externalId: state.conversationId,
    producerName: config.producerName,
    acknowledge: 'local',
    records: pending,
  });

  if (!res.ok && res.acceptedCount === 0) {
    // Reconcile frontier once in case local state fell behind DeltaDB.
    const status = getThreadStatus(deltaBin, {
      threadId: state.threadId,
      source: config.source,
      externalId: state.conversationId,
    });
    if (status.ok && status.nextSequence !== pending[0].sequence) {
      const deltaOffset = status.nextSequence - pending[0].sequence;
      appendLog(dataDir, 'WARN', `Reconciling sequence frontier by ${deltaOffset} -> ${status.nextSequence}`);
      const rebased = pending.map((rec) => {
        const nextRec = { ...rec, sequence: rec.sequence + deltaOffset };
        if (typeof nextRec.turnSequence === 'number' && nextRec.turnSequence >= pending[0].sequence) {
          nextRec.turnSequence += deltaOffset;
        }
        return nextRec;
      });
      if (state.activeTurnSequence !== null && state.activeTurnSequence >= pending[0].sequence) {
        state.activeTurnSequence += deltaOffset;
      }
      state.nextSequence = status.nextSequence + rebased.length;
      res = appendThreadRecords(deltaBin, {
        threadId: state.threadId,
        source: config.source,
        externalId: state.conversationId,
        producerName: config.producerName,
        acknowledge: 'local',
        records: rebased,
      });
    }
  }

  if (typeof res.nextSequence === 'number' && res.nextSequence > state.nextSequence) {
    state.nextSequence = res.nextSequence;
  }

  if (!res.ok) {
    state.lastError = `delta thread append failed: ${res.error}`;
    appendLog(dataDir, 'ERROR', state.lastError);
    return { ok: false, acceptedCount: res.acceptedCount };
  }

  state.lastError = null;
  return { ok: true, acceptedCount: res.acceptedCount };
}

/**
 * Incrementally convert new Antigravity transcript.jsonl steps into Delta schema-1 records.
 * Optionally stops before `maxStepExclusive` (used by PostToolUse to flush prior thinking/text first).
 */
export function syncTranscriptSteps(state, config, payload, pending, { maxStepExclusive = Infinity } = {}) {
  const transcriptPath = payload.transcriptPath || state.transcriptPath;
  if (!transcriptPath) return;

  const { steps } = readTranscriptSteps(transcriptPath, state.lastTranscriptStep);
  if (steps.length === 0) return;

  const workspaceRoot = primaryWorkspaceRoot(payload, state);

  // Track planner tool calls emitted from transcript so following GENERIC steps pair with them.
  const transcriptToolQueue = [];

  for (const step of steps) {
    const idx = step.step_index;
    if (idx >= maxStepExclusive) break;

    if (step.type === 'USER_INPUT') {
      const clean = extractUserRequest(step.content || '');
      const promptHash = hashText(clean);
      const alreadyRecorded = state.recordedUserSteps.includes(idx) ||
        (state.lastUserPromptHash && state.lastUserPromptHash === promptHash);

      if (clean && !alreadyRecorded) {
        closeActiveTurn(state, pending);
        ensureActiveTurn(state, pending);
        if (!state.titleSet) {
          const title = deriveThreadTitle(clean);
          if (title) {
            enqueue(state, pending, buildTitleUpdate(title), { turnSequence: null });
            state.title = title;
            state.titleSet = true;
          }
        }
        enqueue(state, pending, buildUserMessageUpdate(`ag:${state.conversationId}:user:${idx}`, clean));
        state.recordedUserSteps.push(idx);
      } else if (alreadyRecorded && !state.recordedUserSteps.includes(idx)) {
        state.recordedUserSteps.push(idx);
      }
      state.lastUserPromptHash = null;
      state.lastTranscriptStep = idx;
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      ensureActiveTurn(state, pending);

      if (config.recordThinking && typeof step.thinking === 'string' && step.thinking.trim()) {
        enqueue(
          state,
          pending,
          buildAgentThoughtUpdate(`ag:${state.conversationId}:thought:${idx}`, step.thinking.trim()),
        );
      }

      if (typeof step.content === 'string' && step.content.trim()) {
        enqueue(
          state,
          pending,
          buildAgentMessageUpdate(`ag:${state.conversationId}:msg:${idx}`, step.content.trim()),
        );
      }

      if (Array.isArray(step.tool_calls)) {
        step.tool_calls.forEach((tc, tcOffset) => {
          const expectedResultStep = idx + 1 + tcOffset;
          const recorded = state.recordedToolCalls[String(expectedResultStep)];
          if (recorded) {
            // Already recorded (or omitted) via PostToolUse; remember mapping if output wasn't ready yet.
            if (!recorded.omitted && recorded.toolCallId) {
              transcriptToolQueue.push({
                stepIdx: expectedResultStep,
                toolCallId: recorded.toolCallId,
                name: tc.name,
                alreadyStarted: true,
              });
            }
            return;
          }

          if (OMITTED_UI_TOOLS.has(tc.name)) {
            state.recordedToolCalls[String(expectedResultStep)] = {
              toolCallId: null,
              name: tc.name,
              omitted: true,
              hasOutput: true,
            };
            return;
          }

          if (tc.name === 'update_steps') {
            const plan = buildPlanUpdate(tc.args);
            if (plan) {
              enqueue(state, pending, plan);
              state.recordedToolCalls[String(expectedResultStep)] = {
                toolCallId: null,
                name: tc.name,
                omitted: true,
                hasOutput: true,
              };
              return;
            }
          }

          const toolCallId = `ag:${state.conversationId}:tool:${expectedResultStep}`;
          enqueue(
            state,
            pending,
            buildToolCallStartUpdate({
              toolCallId,
              name: tc.name,
              rawArgs: tc.args,
              workspaceRoot,
            }),
          );
          state.recordedToolCalls[String(expectedResultStep)] = {
            toolCallId,
            name: tc.name,
            hasOutput: false,
          };
          transcriptToolQueue.push({
            stepIdx: expectedResultStep,
            toolCallId,
            name: tc.name,
            alreadyStarted: false,
          });
        });
      }

      state.lastTranscriptStep = idx;
      continue;
    }

    if (step.type === 'GENERIC' && step.source === 'MODEL') {
      const recorded = state.recordedToolCalls[String(idx)];
      if (recorded?.omitted) {
        state.lastTranscriptStep = idx;
        continue;
      }
      const queued = transcriptToolQueue.find((q) => q.stepIdx === idx);
      const toolCallId = recorded?.toolCallId || queued?.toolCallId;

      if (toolCallId && (!recorded || !recorded.hasOutput)) {
        ensureActiveTurn(state, pending);
        const outputText = config.recordToolOutput ? cleanToolResultContent(step.content || '') : '';
        enqueue(
          state,
          pending,
          buildToolCallResultUpdate({
            toolCallId,
            outputText,
            errorText: step.error || null,
          }),
        );
        state.recordedToolCalls[String(idx)] = {
          toolCallId,
          name: recorded?.name || queued?.name || 'Tool',
          hasOutput: true,
        };
      }
      state.lastTranscriptStep = idx;
      continue;
    }

    if (step.type === 'ERROR_MESSAGE' && step.error) {
      ensureActiveTurn(state, pending);
      enqueue(state, pending, {
        sessionUpdate: 'notice',
        severity: 'error',
        title: 'Antigravity error',
        description: String(step.error).slice(0, 1000),
      });
      state.lastTranscriptStep = idx;
      continue;
    }

    // SYSTEM_MESSAGE or other internal steps advance cursor without polluting Delta transcript.
    state.lastTranscriptStep = idx;
  }
}

/**
 * Core hook dispatcher. Exported so unit and integration tests can call it directly.
 */
export function handleHookEvent(payload, { env = process.env, fallbackEventName, deltaBinOverride } = {}) {
  if (!payload || typeof payload !== 'object') {
    return { status: 'ignored', reason: 'empty payload' };
  }

  // Prevent double-recording when Antigravity runs as an ACP child managed by Delta itself.
  if (env.DELTA_CURRENT_THREAD_ID && env.DELTA_RECORDER_FORCE !== '1') {
    return { status: 'skipped', reason: 'already running inside Delta ACP thread' };
  }

  if (env.DELTA_RECORDER_DISABLED === '1' || env.DELTA_RECORDER_DISABLED === 'true') {
    return { status: 'skipped', reason: 'disabled via environment variable' };
  }

  const eventName = payload.hookEventName || fallbackEventName || '';
  const conversationId = payload.conversationId;
  if (!conversationId) {
    return { status: 'ignored', reason: 'missing conversationId' };
  }

  const dataDir = resolveDataDir({ env, artifactDirectoryPath: payload.artifactDirectoryPath });
  const config = loadConfig(dataDir);
  if (config.paused) {
    return { status: 'skipped', reason: 'globally paused' };
  }

  // Fast exit on subsequent model invocations inside the same turn.
  if (eventName === 'PreInvocation' && typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return { status: 'noop', reason: 'subsequent invocation in active turn' };
  }

  const state = loadSessionState(dataDir, conversationId);
  if (state.paused) {
    return { status: 'skipped', reason: 'session paused' };
  }

  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
    state.workspacePaths = payload.workspacePaths;
  }
  if (payload.transcriptPath) {
    state.transcriptPath = payload.transcriptPath;
  }

  const deltaBin = deltaBinOverride || findDeltaBinary(env);
  if (!deltaBin) {
    state.lastError = 'Delta CLI not found in PATH or standard installation directories';
    appendLog(dataDir, 'WARN', state.lastError);
    saveSessionState(dataDir, state);
    return { status: 'skipped', reason: state.lastError };
  }

  if (!ensureBinding(deltaBin, state, config, payload, dataDir, env)) {
    return { status: 'error', reason: state.lastError };
  }

  maybeAttachWorktrees(deltaBin, state, config, payload, dataDir);

  // Snapshot progress cursors before building records so failed appends can retry cleanly.
  const rollback = structuredClone({
    nextSequence: state.nextSequence,
    activeTurnSequence: state.activeTurnSequence,
    titleSet: state.titleSet,
    title: state.title,
    lastTranscriptStep: state.lastTranscriptStep,
    recordedToolCalls: state.recordedToolCalls,
    recordedUserSteps: state.recordedUserSteps,
    lastUserPromptHash: state.lastUserPromptHash,
  });

  const pending = [];

  if (eventName === 'SessionStart') {
    // Backfill if transcript already has content (e.g., resumed session).
    syncTranscriptSteps(state, config, payload, pending);
  } else if (eventName === 'PreInvocation') {
    // Sync any completed steps from prior turns before opening the new turn.
    syncTranscriptSteps(state, config, payload, pending);
    closeActiveTurn(state, pending);
    ensureActiveTurn(state, pending);

    const userText = extractUserRequest(payload.lastUserInput || '');
    if (userText) {
      if (!state.titleSet) {
        const title = deriveThreadTitle(userText);
        if (title) {
          enqueue(state, pending, buildTitleUpdate(title), { turnSequence: null });
          state.title = title;
          state.titleSet = true;
        }
      }
      const turnId = state.activeTurnSequence || state.nextSequence;
      enqueue(state, pending, buildUserMessageUpdate(`ag:${conversationId}:user:turn:${turnId}`, userText));
      state.lastUserPromptHash = hashText(userText);
    }
  } else if (eventName === 'PostToolUse') {
    const stepIdx = typeof payload.stepIdx === 'number' ? payload.stepIdx : null;
    if (stepIdx !== null) {
      // Flush planner thinking / assistant prose written prior to this tool step.
      syncTranscriptSteps(state, config, payload, pending, { maxStepExclusive: stepIdx });
    }
    ensureActiveTurn(state, pending);

    const tc = payload.toolCall || {};
    const toolName = tc.name || 'Tool';
    const existing = stepIdx !== null ? state.recordedToolCalls[String(stepIdx)] : null;

    if (existing?.omitted || OMITTED_UI_TOOLS.has(toolName)) {
      if (stepIdx !== null) {
        state.recordedToolCalls[String(stepIdx)] = {
          toolCallId: null,
          name: toolName,
          omitted: true,
          hasOutput: true,
        };
        if (stepIdx > state.lastTranscriptStep) state.lastTranscriptStep = stepIdx;
      }
    } else if (toolName === 'update_steps') {
      const plan = buildPlanUpdate(tc.args);
      if (plan) {
        enqueue(state, pending, plan);
        if (stepIdx !== null) {
          state.recordedToolCalls[String(stepIdx)] = {
            toolCallId: null,
            name: toolName,
            omitted: true,
            hasOutput: true,
          };
          if (stepIdx > state.lastTranscriptStep) state.lastTranscriptStep = stepIdx;
        }
      }
    } else {
      const workspaceRoot = primaryWorkspaceRoot(payload, state);
      const toolCallId = existing?.toolCallId || tc.id ||
        (stepIdx !== null ? `ag:${conversationId}:tool:${stepIdx}` : `ag:${conversationId}:tool:${state.nextSequence}`);

      // Only emit the initial in_progress tool_call_update if PLANNER_RESPONSE didn't already emit it.
      if (!existing) {
        enqueue(
          state,
          pending,
          buildToolCallStartUpdate({
            toolCallId,
            name: toolName,
            rawArgs: tc.args,
            workspaceRoot,
          }),
        );
      }

      let outputText = '';
      let hasOutput = Boolean(payload.error);
      if (!payload.error && config.recordToolOutput && stepIdx !== null && state.transcriptPath) {
        const stepRow = readTranscriptStepByIndex(state.transcriptPath, stepIdx);
        if (stepRow && typeof stepRow.content === 'string') {
          outputText = cleanToolResultContent(stepRow.content);
          hasOutput = true;
        }
      }

      enqueue(
        state,
        pending,
        buildToolCallResultUpdate({
          toolCallId,
          outputText,
          errorText: payload.error || null,
        }),
      );

      if (stepIdx !== null) {
        state.recordedToolCalls[String(stepIdx)] = {
          toolCallId,
          name: toolName,
          hasOutput,
        };
        if (hasOutput && stepIdx > state.lastTranscriptStep) {
          state.lastTranscriptStep = stepIdx;
        }
      }
    }
  } else if (eventName === 'Stop') {
    syncTranscriptSteps(state, config, payload, pending);
    closeActiveTurn(state, pending, payload.terminationReason, payload.error);
  } else {
    // Unknown event: still sync any available transcript delta safely.
    syncTranscriptSteps(state, config, payload, pending);
  }

  const flushed = flushPending(deltaBin, state, config, pending, dataDir);
  if (!flushed.ok && flushed.acceptedCount === 0) {
    Object.assign(state, rollback);
  }
  saveSessionState(dataDir, state);

  return {
    status: flushed.ok ? 'ok' : 'error',
    threadId: state.threadId,
    appended: flushed.acceptedCount,
    nextSequence: state.nextSequence,
    error: state.lastError,
  };
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const fallbackEventName = process.argv[2] || '';
  try {
    const raw = readStdinSync().trim();
    if (raw) {
      const payload = JSON.parse(raw);
      handleHookEvent(payload, { fallbackEventName });
    }
  } catch (err) {
    try {
      const dataDir = resolveDataDir();
      appendLog(dataDir, 'ERROR', `Unhandled hook error (${fallbackEventName}): ${err?.stack || err}`);
    } catch {
      // Ignore secondary logging failure.
    }
  } finally {
    // Always fail open with valid empty JSON so Antigravity is never blocked.
    process.stdout.write('{}\n');
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main();
}
