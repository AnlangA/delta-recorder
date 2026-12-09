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
  threadCaptureStart,
  threadCaptureStop,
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
  buildSummaryEnvelope,
  buildTitleUpdate,
  buildToolCallResultUpdate,
  buildToolCallStartUpdate,
  buildToolDiffContent,
  buildUserMessageUpdate,
  cleanToolResultContent,
  deriveThreadTitle,
  detectSubagentFromSteps,
  displayPath,
  EDIT_TOOL_NAMES,
  extractStepMediaBlocks,
  extractToolTargetPath,
  extractUploadedAttachmentPaths,
  extractUserRequest,
  hashText,
  loadFileContentBlock,
  readAntigravityTitle,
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
export function ensureBinding(deltaBin, state, config, payload, dataDir, env) {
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

  // Detect whether this conversation is a subagent child of an already-recorded parent thread.
  let parentThreadId = null;
  let childName = null;
  const txPath = payload.transcriptPath || state.transcriptPath;
  if (txPath) {
    const { steps: initialSteps } = readTranscriptSteps(txPath, -1);
    const subInfo = detectSubagentFromSteps(initialSteps);
    if (subInfo) {
      state.isSubagent = true;
      state.parentConversationId = subInfo.parentConversationId;
      childName = subInfo.taskTitle;
      const parentState = loadSessionState(dataDir, subInfo.parentConversationId);
      if (parentState?.threadId) {
        parentThreadId = parentState.threadId;
      }
    }
  }

  let created = createOrReuseThread(deltaBin, {
    source: config.source,
    externalId: state.conversationId,
    organization: organization || undefined,
    visibility: organization ? visibility : undefined,
    parentThreadId: parentThreadId || undefined,
    childName: childName || undefined,
    sharedWorktrees: Boolean(parentThreadId),
  });
  if (!created.ok && parentThreadId) {
    appendLog(dataDir, 'WARN', `Child thread create under ${parentThreadId} failed (${created.error}); falling back to standalone thread`);
    parentThreadId = null;
    created = createOrReuseThread(deltaBin, {
      source: config.source,
      externalId: state.conversationId,
      organization: organization || undefined,
      visibility: organization ? visibility : undefined,
    });
  }
  if (!created.ok) {
    state.lastError = `delta thread create failed: ${created.error}`;
    appendLog(dataDir, 'ERROR', state.lastError);
    saveSessionState(dataDir, state);
    return false;
  }

  state.threadId = created.threadId;

  const status = getThreadStatus(deltaBin, {
    threadId: state.threadId,
    source: config.source,
    externalId: state.conversationId,
  });
  if (status.ok) {
    state.nextSequence = Math.max(state.nextSequence, status.nextSequence);
    if (status.url) state.threadUrl = status.url;
    if (status.version) state.lastVersion = status.version;
    if (status.title && !PLACEHOLDER_TITLES.has(status.title)) {
      state.title = status.title;
      state.titleSet = true;
    }
  }

  state.lastError = null;
  appendLog(
    dataDir,
    'INFO',
    `Bound conversation ${state.conversationId} -> thread ${state.threadId} (parent=${parentThreadId || 'none'}, org=${organization || 'none'}, visibility=${visibility}, nextSequence=${state.nextSequence})`,
  );
  return true;
}

/**
 * Attach any Git repositories in the session's workspace paths (idempotently).
 */
function maybeAttachWorktrees(deltaBin, state, config, payload, dataDir) {
  if (!config.autoAttachWorktree || !state.threadId || state.isSubagent) return;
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

function isInternalScratchPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  return norm.includes('/.gemini/antigravity/brain/') ||
    norm.includes('/.gemini/antigravity-cli/brain/') ||
    norm.includes('/.gemini/antigravity-ide/brain/') ||
    norm.includes('/.system_generated/') ||
    norm.includes('/plugin_data/');
}

function trackTouchedFile(state, rawArgs, workspaceRoot) {
  const target = extractToolTargetPath(rawArgs);
  if (!target || isInternalScratchPath(target)) return;
  const rel = displayPath(target, workspaceRoot) || target;
  if (!state.touchedFiles.includes(rel)) {
    state.touchedFiles.push(rel);
    if (state.touchedFiles.length > 32) {
      state.touchedFiles = state.touchedFiles.slice(-32);
    }
  }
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
    return turnSeq;
  }
  return null;
}

/**
 * Flush queued records to Delta. If Delta reports a sequence mismatch, refresh frontier once and retry.
 */
export function flushPending(deltaBin, state, config, pending, dataDir) {
  if (pending.length === 0 || !state.threadId) return { ok: true, acceptedCount: 0, lastVersion: state.lastVersion };

  let res = appendThreadRecords(deltaBin, {
    threadId: state.threadId,
    source: config.source,
    externalId: state.conversationId,
    producerName: config.producerName,
    acknowledge: 'local',
    records: pending,
  });

  if (!res.ok && res.acceptedCount === 0) {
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
  if (res.lastVersion) {
    state.lastVersion = res.lastVersion;
  }

  if (!res.ok) {
    state.lastError = `delta thread append failed: ${res.error}`;
    appendLog(dataDir, 'ERROR', state.lastError);
    return { ok: false, acceptedCount: res.acceptedCount, lastVersion: state.lastVersion };
  }

  state.lastError = null;
  return { ok: true, acceptedCount: res.acceptedCount, lastVersion: state.lastVersion };
}

/**
 * Synchronize Antigravity's real conversation title (from `annotations/<id>.pbtxt`) into Delta.
 * Automatically upgrades a temporary prompt-derived title as soon as Antigravity generates or renames it.
 */
function syncAntigravityTitle(state, payload, pending, env) {
  const realTitle = readAntigravityTitle(state.conversationId, {
    transcriptPath: payload.transcriptPath || state.transcriptPath,
    artifactDirectoryPath: payload.artifactDirectoryPath,
    env,
  });
  if (realTitle && realTitle !== state.title) {
    enqueue(state, pending, buildTitleUpdate(realTitle), { turnSequence: null });
    state.title = realTitle;
    state.titleSet = true;
    state.titleSource = 'annotation';
    return true;
  }
  return false;
}

function setFallbackTitleIfUnset(state, pending, candidateText, source = 'prompt') {
  if (state.titleSet && state.title && !PLACEHOLDER_TITLES.has(state.title)) return;
  const title = source === 'subagent'
    ? candidateText
    : deriveThreadTitle(candidateText);
  if (!title) return;
  enqueue(state, pending, buildTitleUpdate(title), { turnSequence: null });
  state.title = title;
  state.titleSet = true;
  state.titleSource = source;
}

/**
 * Incrementally convert new Antigravity transcript.jsonl steps into Delta schema-1 records.
 * Supports all uploaded media/files, inline edit diffs, tool output media, plans, thoughts, and subagents.
 */
export function syncTranscriptSteps(state, config, payload, pending, { maxStepExclusive = Infinity } = {}) {
  const transcriptPath = payload.transcriptPath || state.transcriptPath;
  if (!transcriptPath) return { recordedUserInputs: 0 };

  const { steps } = readTranscriptSteps(transcriptPath, state.lastTranscriptStep);
  if (steps.length === 0) return { recordedUserInputs: 0 };

  const workspaceRoot = primaryWorkspaceRoot(payload, state);
  let recordedUserInputs = 0;

  // Track planner tool calls emitted from transcript so following GENERIC steps pair with them.
  const transcriptToolQueue = [];

  for (const step of steps) {
    const idx = step.step_index;
    if (idx >= maxStepExclusive) break;

    if (step.type === 'USER_INPUT') {
      const clean = extractUserRequest(step.content || '');
      const attachmentPaths = (config.recordImages !== false || config.recordFiles !== false)
        ? extractUploadedAttachmentPaths(step.content || '')
        : [];
      const attachmentBlocks = attachmentPaths
        .map((p) => loadFileContentBlock(p, {
          allowImages: config.recordImages !== false,
          allowFiles: config.recordFiles !== false,
        }))
        .filter(Boolean);
      const fingerprint = hashText(`${clean}\n${attachmentPaths.join('\n')}`);
      const alreadyRecorded = state.recordedUserSteps.includes(idx) ||
        (attachmentBlocks.length === 0 && state.lastUserPromptHash && state.lastUserPromptHash === hashText(clean));

      if ((clean || attachmentBlocks.length > 0) && !alreadyRecorded) {
        closeActiveTurn(state, pending);
        ensureActiveTurn(state, pending);
        if (clean) {
          state.lastTurnUserText = clean;
          setFallbackTitleIfUnset(state, pending, clean, 'prompt');
        } else if (attachmentBlocks.length > 0) {
          const firstName = attachmentPaths[0] ? path.basename(attachmentPaths[0]) : 'attachment';
          state.lastTurnUserText = `Uploaded ${firstName}`;
          setFallbackTitleIfUnset(state, pending, `Uploaded ${firstName}`, 'prompt');
        }
        const update = buildUserMessageUpdate(`ag:${state.conversationId}:user:${idx}`, clean, attachmentBlocks);
        if (update) {
          enqueue(state, pending, update);
          recordedUserInputs += 1;
        }
        state.recordedUserSteps.push(idx);
        state.lastRecordedUserHash = fingerprint;
      } else if (alreadyRecorded && !state.recordedUserSteps.includes(idx)) {
        state.recordedUserSteps.push(idx);
        recordedUserInputs += 1;
      }
      state.lastUserPromptHash = null;
      state.lastTranscriptStep = idx;
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE' && idx === 0) {
      const subInfo = detectSubagentFromSteps([step]);
      if (subInfo) {
        state.isSubagent = true;
        state.parentConversationId = subInfo.parentConversationId;
        closeActiveTurn(state, pending);
        ensureActiveTurn(state, pending);
        setFallbackTitleIfUnset(state, pending, subInfo.taskTitle, 'subagent');
        if (subInfo.taskText) {
          state.lastTurnUserText = subInfo.taskText.slice(0, 500);
          const update = buildUserMessageUpdate(`ag:${state.conversationId}:subagent:0`, subInfo.taskText);
          if (update) {
            enqueue(state, pending, update);
            recordedUserInputs += 1;
          }
        }
      }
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
        const reply = step.content.trim();
        state.lastTurnAgentText = reply.slice(0, 600);
        enqueue(
          state,
          pending,
          buildAgentMessageUpdate(`ag:${state.conversationId}:msg:${idx}`, reply),
        );
      }

      if (Array.isArray(step.tool_calls)) {
        step.tool_calls.forEach((tc, tcOffset) => {
          const expectedResultStep = idx + 1 + tcOffset;
          const recorded = state.recordedToolCalls[String(expectedResultStep)];
          if (recorded) {
            if (!recorded.omitted && recorded.toolCallId) {
              transcriptToolQueue.push({
                stepIdx: expectedResultStep,
                toolCallId: recorded.toolCallId,
                name: tc.name,
                args: tc.args,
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

          if (EDIT_TOOL_NAMES.has(tc.name)) {
            trackTouchedFile(state, tc.args, workspaceRoot);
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
            args: tc.args,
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
      const toolName = recorded?.name || queued?.name || 'Tool';

      if (toolCallId && (!recorded || !recorded.hasOutput)) {
        ensureActiveTurn(state, pending);
        const outputText = config.recordToolOutput ? cleanToolResultContent(step.content || '') : '';
        const diffContent = (config.recordDiffs !== false && queued?.args)
          ? buildToolDiffContent(toolName, queued.args, workspaceRoot)
          : [];
        const mediaBlocks = config.recordToolMedia !== false
          ? extractStepMediaBlocks(step, { allowImages: config.recordImages !== false, allowFiles: config.recordFiles !== false })
          : [];
        enqueue(
          state,
          pending,
          buildToolCallResultUpdate({
            toolCallId,
            outputText,
            errorText: step.error || null,
            diffContent,
            mediaBlocks,
          }),
        );
        state.recordedToolCalls[String(idx)] = {
          toolCallId,
          name: toolName,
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

    state.lastTranscriptStep = idx;
  }

  return { recordedUserInputs };
}

/**
 * Core hook dispatcher. Exported so unit, integration, and MCP commands can call it directly.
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

  const rollback = structuredClone({
    nextSequence: state.nextSequence,
    activeTurnSequence: state.activeTurnSequence,
    titleSet: state.titleSet,
    title: state.title,
    titleSource: state.titleSource,
    lastTranscriptStep: state.lastTranscriptStep,
    recordedToolCalls: state.recordedToolCalls,
    recordedUserSteps: state.recordedUserSteps,
    lastUserPromptHash: state.lastUserPromptHash,
    lastRecordedUserHash: state.lastRecordedUserHash,
  });

  const pending = [];
  let closedTurnSequence = null;

  if (eventName === 'SessionStart') {
    syncAntigravityTitle(state, payload, pending, env);
    syncTranscriptSteps(state, config, payload, pending);
  } else if (eventName === 'PreInvocation') {
    const { recordedUserInputs } = syncTranscriptSteps(state, config, payload, pending);
    syncAntigravityTitle(state, payload, pending, env);

    if (recordedUserInputs === 0) {
      const userText = extractUserRequest(payload.lastUserInput || '');
      const promptHash = userText ? hashText(userText) : null;
      const textOnlyHash = userText ? hashText(`${userText}\n`) : null;
      const isDuplicate = !userText ||
        promptHash === state.lastUserPromptHash ||
        textOnlyHash === state.lastRecordedUserHash;

      if (!isDuplicate) {
        closeActiveTurn(state, pending);
        ensureActiveTurn(state, pending);
        state.lastTurnUserText = userText;
        setFallbackTitleIfUnset(state, pending, userText, 'prompt');
        const turnId = state.activeTurnSequence || state.nextSequence;
        const update = buildUserMessageUpdate(`ag:${conversationId}:user:turn:${turnId}`, userText);
        if (update) {
          enqueue(state, pending, update);
          state.lastUserPromptHash = promptHash;
          state.lastRecordedUserHash = textOnlyHash;
        }
      } else {
        ensureActiveTurn(state, pending);
      }
    }
  } else if (eventName === 'PostToolUse') {
    if (state.titleSource !== 'annotation') {
      syncAntigravityTitle(state, payload, pending, env);
    }
    const stepIdx = typeof payload.stepIdx === 'number' ? payload.stepIdx : null;
    if (stepIdx !== null) {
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

      if (EDIT_TOOL_NAMES.has(toolName)) {
        trackTouchedFile(state, tc.args, workspaceRoot);
      }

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
      let mediaBlocks = [];
      let hasOutput = Boolean(payload.error);
      let stepStartedAtMs = null;
      if (!payload.error && stepIdx !== null && state.transcriptPath) {
        const stepRow = readTranscriptStepByIndex(state.transcriptPath, stepIdx);
        if (stepRow) {
          if (typeof stepRow.created_at === 'string') {
            const parsedTs = Date.parse(stepRow.created_at);
            if (Number.isFinite(parsedTs)) stepStartedAtMs = parsedTs;
          }
          if (config.recordToolOutput && typeof stepRow.content === 'string') {
            outputText = cleanToolResultContent(stepRow.content);
            hasOutput = true;
          }
          if (config.recordToolMedia !== false) {
            mediaBlocks = extractStepMediaBlocks(stepRow, {
              allowImages: config.recordImages !== false,
              allowFiles: config.recordFiles !== false,
            });
            if (mediaBlocks.length > 0) hasOutput = true;
          }
        }
      }

      if (!payload.error && config.captureEdits === true && EDIT_TOOL_NAMES.has(toolName) && state.threadId) {
        const endedAtMs = Date.now();
        const startedAtMs = stepStartedAtMs && stepStartedAtMs <= endedAtMs ? stepStartedAtMs : (endedAtMs - 1000);
        threadCaptureStart(deltaBin, {
          threadId: state.threadId,
          source: config.source,
          externalId: state.conversationId,
          toolCallId,
          startedAtMs,
          timeoutMs: 2000,
        });
        threadCaptureStop(deltaBin, {
          threadId: state.threadId,
          source: config.source,
          externalId: state.conversationId,
          toolCallId,
          endedAtMs,
          timeoutMs: 2000,
        });
      }

      const diffContent = (!payload.error && config.recordDiffs !== false)
        ? buildToolDiffContent(toolName, tc.args, workspaceRoot)
        : [];
      if (diffContent.length > 0) hasOutput = true;

      enqueue(
        state,
        pending,
        buildToolCallResultUpdate({
          toolCallId,
          outputText,
          errorText: payload.error || null,
          diffContent,
          mediaBlocks,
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
    syncAntigravityTitle(state, payload, pending, env);
    closedTurnSequence = closeActiveTurn(state, pending, payload.terminationReason, payload.error);
  } else {
    syncTranscriptSteps(state, config, payload, pending);
    syncAntigravityTitle(state, payload, pending, env);
  }

  const flushed = flushPending(deltaBin, state, config, pending, dataDir);
  if (!flushed.ok && flushed.acceptedCount === 0) {
    Object.assign(state, rollback);
  } else if (
    flushed.ok &&
    eventName === 'Stop' &&
    config.recordSummaries !== false &&
    closedTurnSequence !== null &&
    state.lastVersion
  ) {
    // Emit a lightweight turn & thread search summary using the authoritative receipt version.
    const seq = state.nextSequence;
    const summaryRecord = buildSummaryEnvelope(seq, closedTurnSequence, {
      title: state.title,
      userText: state.lastTurnUserText,
      agentText: state.lastTurnAgentText,
      touchedFiles: state.touchedFiles,
      sourceVersion: state.lastVersion,
    });
    if (summaryRecord) {
      state.nextSequence += 1;
      const sumRes = flushPending(deltaBin, state, config, [summaryRecord], dataDir);
      if (!sumRes.ok && sumRes.acceptedCount === 0) {
        // Non-fatal: revert sequence if Delta build doesn't accept summaries.
        state.nextSequence = seq;
        state.lastError = null;
      }
    }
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
    process.stdout.write('{}\n');
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main();
}
