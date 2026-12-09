import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findDeltaBinary } from '../scripts/delta-cli.mjs';
import { runManageCommand } from '../scripts/manage.mjs';
import { handleJsonRpcMessage, TOOLS } from '../scripts/mcp-server.mjs';
import { handleHookEvent } from '../scripts/record.mjs';
import { loadSessionState } from '../scripts/state.mjs';
import {
  buildPlanUpdate,
  buildSummaryEnvelope,
  buildToolDiffContent,
  cleanToolResultContent,
  deriveThreadTitle,
  detectSubagentFromSteps,
  extractUploadedAttachmentPaths,
  extractUploadedImagePaths,
  extractUserRequest,
  loadFileContentBlock,
  loadImageContentBlock,
  normalizeToolArgs,
  parseAnnotationTitle,
  readAntigravityTitle,
  readTranscriptSteps,
  toolInfo,
  truncateUtf8,
} from '../scripts/transcript.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'delta-recorder-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Create a cross-platform mock delta CLI wrapper (.cmd on Windows, sh on POSIX)
 * backed by a small Node script that persists threads & appended records to a JSON file.
 */
function createMockDeltaCli(tmpDir, { signedIn = true, failNextAppend = false } = {}) {
  const storeFile = path.join(tmpDir, 'mock-delta-store.json');
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      signedIn,
      failNextAppend,
      threads: {},
      appends: [],
      worktrees: [],
    }),
    'utf8',
  );

  const mockJs = path.join(tmpDir, 'mock-delta.mjs');
  fs.writeFileSync(
    mockJs,
    `import fs from 'node:fs';
const storePath = ${JSON.stringify(storeFile)};
const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
const args = process.argv.slice(2).filter((a) => a !== '--json');

function save() { fs.writeFileSync(storePath, JSON.stringify(store, null, 2), 'utf8'); }
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

if (args[0] === '--version') {
  console.log('delta 0.31.3-mock');
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'contract') {
  console.log(JSON.stringify({ operation: 'contract', min: 8, max: 13 }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (store.signedIn) {
    console.log(JSON.stringify({ status: 'signed_in', account: { account_id: 'user_mock', login: 'tester' } }));
  } else {
    console.log(JSON.stringify({ status: 'signed_out' }));
  }
  process.exit(0);
}
if (args[0] === 'org' && args[1] === 'list') {
  console.log(JSON.stringify({ operation: 'listed', organizations: [{ id: 'org_mock', name: 'Test Org', current: true }] }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'create') {
  if (flag('--source') && flag('--title')) {
    console.error("error: the argument '--source <SOURCE>' cannot be used with '--title <TITLE>'");
    process.exit(2);
  }
  const ext = flag('--external-id') || 'unknown';
  const parent = flag('--parent');
  const childName = flag('--name');
  const title = childName || flag('--title') || 'Recorded conversation';
  const org = flag('--organization') || (parent ? store.threads[parent]?.organization : null);
  const visibility = flag('--visibility') || 'private';
  let thread = Object.values(store.threads).find((t) => t.externalId === ext);
  let created = false;
  if (!thread) {
    const id = 'thread_' + (Object.keys(store.threads).length + 1);
    thread = { id, externalId: ext, parent, title, organization: org, visibility, nextSequence: 1, records: [], url: null };
    store.threads[id] = thread;
    created = true;
    save();
  }
  console.log(JSON.stringify({ operation: 'created', thread_id: thread.id, created }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'status') {
  const tid = args[2];
  const thread = store.threads[tid];
  if (!thread) {
    console.error(JSON.stringify({ error: 'thread not found' }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    operation: 'status',
    thread_id: thread.id,
    title: thread.title,
    url: thread.url,
    visibility: thread.url ? 'organization' : 'private',
    producer: { source: flag('--source'), external_id: flag('--external-id'), next_sequence: thread.nextSequence },
  }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'append') {
  const tid = args[2];
  const thread = store.threads[tid];
  if (!thread) {
    console.error(JSON.stringify({ error: 'thread not found' }));
    process.exit(1);
  }
  if (!thread.organization) {
    console.error(JSON.stringify({ error: 'share this thread or record an upload intent before appending records' }));
    process.exit(1);
  }
  if (store.failNextAppend) {
    store.failNextAppend = false;
    save();
    console.error(JSON.stringify({ error: 'simulated sequence conflict' }));
    process.exit(1);
  }
  const stdin = fs.readFileSync(0, 'utf8').trim();
  const lines = stdin ? stdin.split(/\\r?\\n/) : [];
  for (const line of lines) {
    const rec = JSON.parse(line);
    if (rec.sequence !== thread.nextSequence) {
      console.error(JSON.stringify({ error: 'sequence mismatch: expected ' + thread.nextSequence + ' got ' + rec.sequence }));
      process.exit(1);
    }
    thread.records.push(rec);
    if (rec.update?.sessionUpdate === 'session_info_update' && rec.update.title) {
      thread.title = rec.update.title;
    }
    thread.nextSequence += 1;
    store.appends.push({ threadId: tid, record: rec });
    console.log(JSON.stringify({
      operation: 'appended',
      thread_id: tid,
      sequence: rec.sequence,
      next_sequence: thread.nextSequence,
      duplicate: false,
      disposition: 'recorded',
      turn_sequence: rec.turnSequence ?? null,
      version: 'mock.1',
    }));
  }
  save();
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'share') {
  if (flag('--visibility') !== 'organization') {
    console.error("error: required '--visibility organization'");
    process.exit(2);
  }
  const tid = args[args.length - 1];
  const thread = store.threads[tid];
  if (!thread) process.exit(1);
  thread.url = 'https://delta.dev/join/share_' + tid;
  save();
  console.log(JSON.stringify({ operation: 'shared', thread_id: tid, share_id: 'share_' + tid, url: thread.url }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'list') {
  console.log(JSON.stringify(Object.values(store.threads).map((t) => ({ id: t.id, name: t.title }))));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'list') {
  console.log(JSON.stringify({ worktrees: store.worktrees }));
  process.exit(0);
}
if (args[0] === 'note' && args[1] === 'kinds') {
  console.log(JSON.stringify({ kinds: ['todo', 'review'] }));
  process.exit(0);
}
if (args[0] === 'org' && args[1] === 'current') {
  console.log(JSON.stringify({ id: 'org_mock', name: 'Test Org' }));
  process.exit(0);
}
if (args[0] === 'blame' && args.some((a) => a.startsWith('--json-schema'))) {
  console.log(JSON.stringify({ '$schema': 'https://json-schema.org/draft/2020-12/schema', title: 'DeltaBlameV2' }));
  process.exit(0);
}
if (args[0] === 'db' && args[1] === 'users') {
  console.log(JSON.stringify({ users: [{ id: 'user_mock', current: true }] }));
  process.exit(0);
}
if (args[0] === 'gpui-state') {
  console.log(JSON.stringify({ windows: 1, platform: process.platform }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'watch') {
  console.log(JSON.stringify({ event: 'ready', thread_id: args[args.length - 1] }));
  console.log(JSON.stringify({ event: 'heartbeat', seq: 1 }));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'create') {
  const ref = 'wt_' + (store.worktrees.length + 1);
  store.worktrees.push({ ref, repo: args[2] });
  save();
  console.log(JSON.stringify({ operation: 'created', worktree_id: ref, reference: ref }));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'attach') {
  console.log(JSON.stringify({ operation: 'attached', reference: args[args.length - 1], thread_id: flag('--thread') }));
  process.exit(0);
}
console.error(JSON.stringify({ error: 'unsupported mock command: ' + args.join(' ') }));
process.exit(1);
`,
    'utf8',
  );

  let wrapper;
  if (process.platform === 'win32') {
    wrapper = path.join(tmpDir, 'mock-delta.cmd');
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`, 'utf8');
  } else {
    wrapper = path.join(tmpDir, 'mock-delta');
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, 'utf8');
    fs.chmodSync(wrapper, 0o755);
  }

  return {
    bin: wrapper,
    readStore: () => JSON.parse(fs.readFileSync(storeFile, 'utf8')),
  };
}

test('extractUserRequest strips XML wrappers, metadata, and leading UUIDs cleanly', () => {
  const wrapped = '<USER_REQUEST>\nFix the build error\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: now\n</ADDITIONAL_METADATA>';
  assert.equal(extractUserRequest(wrapped), 'Fix the build error');
  assert.equal(extractUserRequest('Plain prompt'), 'Plain prompt');
  assert.equal(deriveThreadTitle('###   Add   Delta Recorder plugin   support\nDetails here'), 'Add Delta Recorder plugin support Details here');
  assert.equal(
    deriveThreadTitle('df2a88fd-2181-4956-9831-b023c4b94b09 按照这个思路创建插件'),
    '按照这个思路创建插件',
  );
});

test('parseAnnotationTitle decodes English, UTF-8 Chinese, escaped quotes, and octal escapes', () => {
  assert.equal(
    parseAnnotationTitle('title:"Create Antigravity Plugin and Publish" last_user_view_time:{seconds:1}'),
    'Create Antigravity Plugin and Publish',
  );
  assert.equal(
    parseAnnotationTitle('title:"SMP协议是什么" archived:false'),
    'SMP协议是什么',
  );
  assert.equal(
    parseAnnotationTitle('title:"Fix \\"quoted\\" \\344\\270\\255\\346\\226\\207"'),
    'Fix "quoted" 中文',
  );
});

test('uploaded images are extracted, encoded inline, and never duplicate previous text prompt', () => {
  const tmp = makeTempDir('delta-img-');
  try {
    const appDataDir = path.join(tmp, 'antigravity');
    const annotationsDir = path.join(appDataDir, 'annotations');
    const convId = '11111111-2222-3333-4444-555555555555';
    const brainDir = path.join(appDataDir, 'brain', convId);
    const logsDir = path.join(brainDir, '.system_generated', 'logs');
    fs.mkdirSync(annotationsDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    // 1x1 transparent PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    const imgPath = path.join(brainDir, 'shot.png');
    fs.writeFileSync(imgPath, pngBytes);

    const rawImgUser = `<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-09.\n\nThe user has uploaded 1 image(s):\n- ${imgPath}\nYou can embed this image in an artifact.\n</ADDITIONAL_METADATA>`;
    assert.deepEqual(extractUploadedImagePaths(rawImgUser), [imgPath]);
    const block = loadImageContentBlock(imgPath);
    assert.equal(block.type, 'image');
    assert.equal(block.mimeType, 'image/png');
    assert.equal(block.data, pngBytes.toString('base64'));

    const dataDir = path.join(tmp, 'data');
    const mock = createMockDeltaCli(tmp);
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
    const env = { ...process.env, DELTA_RECORDER_DATA_DIR: dataDir, DELTA_BIN: mock.bin };

    // Turn 1: user sends text before annotation title exists
    const tx = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nCheck thread title\n</USER_REQUEST>' },
    ];
    fs.writeFileSync(transcriptPath, `${tx.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    handleHookEvent(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, lastUserInput: 'Check thread title', transcriptPath, artifactDirectoryPath: brainDir },
      { env },
    );

    // Antigravity now writes real title into annotations/<id>.pbtxt
    fs.writeFileSync(path.join(annotationsDir, `${convId}.pbtxt`), 'title:"Real Antigravity Title" last_user_view_time:{seconds:1}', 'utf8');
    assert.equal(readAntigravityTitle(convId, { transcriptPath, artifactDirectoryPath: brainDir }), 'Real Antigravity Title');

    // Turn 2: user uploads an image with empty text while Antigravity keeps lastUserInput as previous text!
    tx.push({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: rawImgUser });
    fs.writeFileSync(transcriptPath, `${tx.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    handleHookEvent(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, lastUserInput: 'Check thread title', transcriptPath, artifactDirectoryPath: brainDir },
      { env },
    );
    handleHookEvent(
      { hookEventName: 'Stop', conversationId: convId, terminationReason: 'NO_TOOL_CALL', transcriptPath, artifactDirectoryPath: brainDir },
      { env },
    );

    const thread = mock.readStore().threads.thread_1;
    assert.equal(thread.title, 'Real Antigravity Title');
    const userMsgs = thread.records.filter((r) => r.update?.sessionUpdate === 'user_message');
    assert.equal(userMsgs.length, 2, 'Should record text turn + image turn without duplicating text');
    assert.equal(userMsgs[0].update.content[0].text, 'Check thread title');
    assert.equal(userMsgs[1].update.content[0].type, 'image');
    assert.equal(userMsgs[1].update.content[0].mimeType, 'image/png');

    // Subagent conversation nests under parent thread_1
    const subId = '99999999-8888-7777-6666-555555555555';
    const subTx = path.join(tmp, 'sub_transcript.jsonl');
    const subStep0 = {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-09 sender=${convId} priority=HIGH content=Inspect form fields\n</SYSTEM_MESSAGE>`,
    };
    assert.equal(detectSubagentFromSteps([subStep0]).parentConversationId, convId);
    fs.writeFileSync(subTx, `${JSON.stringify(subStep0)}\n`, 'utf8');
    const subRes = handleHookEvent(
      { hookEventName: 'SessionStart', conversationId: subId, transcriptPath: subTx },
      { env },
    );
    assert.equal(subRes.status, 'ok');
    const subThread = mock.readStore().threads[subRes.threadId];
    assert.equal(subThread.parent, 'thread_1');
    assert.equal(subThread.title, 'Subagent: Inspect form fields');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('normalizeToolArgs unwraps double-encoded transcript strings and toolInfo formats titles', () => {
  const normalized = normalizeToolArgs({
    Path: '"e:\\\\workspace\\\\DeltaPlug\\\\plugin.json"',
    StartLine: '1',
    EndLine: '20',
  });
  assert.equal(normalized.Path, 'e:\\workspace\\DeltaPlug\\plugin.json');

  const info = toolInfo('read_file', normalized, 'e:\\workspace\\DeltaPlug');
  assert.equal(info.kind, 'read');
  assert.equal(info.title, 'Read plugin.json (1-20)');

  const plan = buildPlanUpdate({
    steps: [
      { title: 'Build manifest', status: 'done' },
      { title: 'Run tests', status: 'in_progress' },
      { title: 'Publish repo', status: 'pending' },
    ],
  });
  assert.equal(plan.sessionUpdate, 'plan_update');
  assert.deepEqual(
    plan.plan.entries.map((e) => e.status),
    ['completed', 'in_progress', 'pending'],
  );
});

test('truncateUtf8 preserves valid UTF-8 and cleanToolResultContent strips timestamps', () => {
  const longEmoji = '🚀'.repeat(200);
  const cut = truncateUtf8(longEmoji, 120);
  assert.ok(Buffer.byteLength(cut, 'utf8') <= 120);
  assert.ok(cut.includes('[truncated by delta-recorder]'));

  const cleaned = cleanToolResultContent('Created At: 2026-12-09T15:00:00+08:00\nCompleted At: 2026-12-09T15:00:01+08:00\nHello result');
  assert.equal(cleaned, 'Hello result');
});

test('findDeltaBinary ignores Windows .lnk shortcuts and respects DELTA_BIN', () => {
  const tmp = makeTempDir('delta-find-');
  try {
    const fakeLnk = path.join(tmp, 'delta.lnk');
    fs.writeFileSync(fakeLnk, 'shortcut', 'utf8');
    const foundOnlyLnk = findDeltaBinary({ PATH: tmp, LOCALAPPDATA: tmp }, 'win32', tmp);
    assert.equal(foundOnlyLnk, null);

    const fakeExe = path.join(tmp, 'delta.exe');
    fs.writeFileSync(fakeExe, 'MZ', 'utf8');
    const foundExe = findDeltaBinary({ DELTA_BIN: fakeExe, PATH: '' }, 'win32', tmp);
    assert.equal(foundExe, fakeExe);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('full lifecycle hooks record incrementally without duplicates and handle sequence recovery', () => {
  const tmp = makeTempDir('delta-lifecycle-');
  try {
    const dataDir = path.join(tmp, 'data');
    const mock = createMockDeltaCli(tmp);
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const convId = 'conv-test-001';
    const env = {
      ...process.env,
      DELTA_RECORDER_DATA_DIR: dataDir,
      DELTA_BIN: mock.bin,
    };

    // 1. SessionStart (even when lastUserInput is already populated, must not pass --title with --source)
    const r1 = handleHookEvent(
      {
        hookEventName: 'SessionStart',
        conversationId: convId,
        lastUserInput: '<USER_REQUEST>\nBuild a Delta plugin\n</USER_REQUEST>',
        workspacePaths: [tmp],
        transcriptPath,
        cwd: tmp,
      },
      { env },
    );
    assert.equal(r1.status, 'ok');
    assert.equal(r1.threadId, 'thread_1');

    // 2. PreInvocation (invocationNum: 0)
    const r2 = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: convId,
        lastUserInput: '<USER_REQUEST>\nBuild a Delta plugin\n</USER_REQUEST>',
        transcriptPath,
        cwd: tmp,
      },
      { env },
    );
    assert.equal(r2.status, 'ok');
    assert.equal(r2.appended, 3); // state_update(running) + session_info_update(title) + user_message

    // 3. Subsequent PreInvocation (invocationNum: 1) should be fast noop
    const r2b = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 1,
        conversationId: convId,
        transcriptPath,
      },
      { env },
    );
    assert.equal(r2b.status, 'noop');

    // Write transcript steps up to step 2 (USER_INPUT, PLANNER_RESPONSE, GENERIC tool result)
    const lines = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nBuild a Delta plugin\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        thinking: 'Checking plugin manifest.',
        tool_calls: [{ name: 'read_file', args: { Path: '"plugin.json"' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        content: 'Created At: 2026-12-09\nCompleted At: 2026-12-09\n{"name":"delta-recorder"}',
      },
    ];
    fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

    // 4. PostToolUse for step 2
    const r3 = handleHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: convId,
        stepIdx: 2,
        toolCall: { id: 'toolu_01', name: 'read_file', args: { Path: path.join(tmp, 'plugin.json') } },
        transcriptPath,
        workspacePaths: [tmp],
        cwd: tmp,
      },
      { env },
    );
    assert.equal(r3.status, 'ok');

    // Append final assistant reply to transcript
    lines.push({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      thinking: 'All done.',
      content: 'The Delta plugin is ready!',
    });
    fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

    // 5. Stop hook
    const r4 = handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        terminationReason: 'NO_TOOL_CALL',
        transcriptPath,
        cwd: tmp,
      },
      { env },
    );
    assert.equal(r4.status, 'ok');

    // Inspect recorded Delta thread
    const store = mock.readStore();
    const thread = store.threads.thread_1;
    assert.equal(thread.title, 'Build a Delta plugin');
    const updateRecords = thread.records.filter((r) => r.update);
    const types = updateRecords.map((r) => r.update.sessionUpdate);
    // Verify no duplicate user_message or duplicate tool_call IDs!
    assert.equal(types.filter((t) => t === 'user_message').length, 1);
    assert.equal(types.filter((t) => t === 'agent_message').length, 1);
    assert.equal(types.filter((t) => t === 'agent_thought').length, 2);
    const toolIds = new Set(
      updateRecords
        .filter((r) => r.update.sessionUpdate === 'tool_call_update')
        .map((r) => r.update.toolCallId),
    );
    assert.equal(toolIds.size, 1, 'Start and completion updates must share a single toolCallId');
    assert.equal(types[0], 'state_update');
    assert.equal(updateRecords[0].update.state, 'running');
    assert.equal(types[types.length - 1], 'state_update');
    assert.equal(updateRecords[updateRecords.length - 1].update.state, 'idle');
    // Verify Stop also emitted a turn/thread search summary record!
    const summaryRecords = thread.records.filter((r) => r.summary);
    assert.equal(summaryRecords.length, 1);
    assert.equal(summaryRecords[0].summary.sourceVersion, 'mock.1');

    // Verify strictly monotonic sequences starting at 1
    thread.records.forEach((rec, i) => {
      assert.equal(rec.sequence, i + 1);
      assert.equal(rec.schemaVersion, 1);
    });

    // Test manage.mjs status & share
    const status = runManageCommand(['status', '--conversation', convId], env);
    assert.equal(status.ok, true);
    assert.equal(status.activeSession.threadId, 'thread_1');
    assert.equal(status.cli.auth.signedIn, true);

    const shared = runManageCommand(['share', '--conversation', convId], env);
    assert.equal(shared.ok, true);
    assert.equal(shared.data.url, 'https://delta.dev/join/share_thread_1');

    // Test pause & resume
    const paused = runManageCommand(['pause'], env);
    assert.equal(paused.paused, true);
    const skipped = handleHookEvent({ hookEventName: 'Stop', conversationId: convId }, { env });
    assert.equal(skipped.status, 'skipped');
    const resumed = runManageCommand(['resume'], env);
    assert.equal(resumed.paused, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ACP recursion guard and CLI subprocess fail-open safety', () => {
  const tmp = makeTempDir('delta-guard-');
  try {
    const dataDir = path.join(tmp, 'data');

    // Guard when DELTA_CURRENT_THREAD_ID is set
    const guarded = handleHookEvent(
      { hookEventName: 'SessionStart', conversationId: 'conv-acp' },
      { env: { ...process.env, DELTA_RECORDER_DATA_DIR: dataDir, DELTA_CURRENT_THREAD_ID: 'thread_parent' } },
    );
    assert.equal(guarded.status, 'skipped');

    // Subprocess invocation via stdin with missing delta CLI MUST still output {} and exit 0
    const childEnv = { ...process.env };
    const filteredPath = (childEnv.PATH || childEnv.Path || '')
      .split(path.delimiter)
      .filter((dir) => dir && !fs.existsSync(path.join(dir, process.platform === 'win32' ? 'delta.exe' : 'delta')))
      .join(path.delimiter);
    for (const k of Object.keys(childEnv)) {
      if (k.toLowerCase() === 'path') delete childEnv[k];
    }
    childEnv.PATH = filteredPath;
    delete childEnv.DELTA_BIN;
    childEnv.LOCALAPPDATA = tmp;
    childEnv.HOME = tmp;
    childEnv.USERPROFILE = tmp;
    childEnv.DELTA_RECORDER_DATA_DIR = dataDir;
    const stdout = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'record.mjs'), 'SessionStart'], {
      input: JSON.stringify({ conversationId: 'conv-missing-delta', hookEventName: 'SessionStart' }),
      encoding: 'utf8',
      env: childEnv,
    });
    assert.deepEqual(JSON.parse(stdout.trim()), {});
    const saved = loadSessionState(dataDir, 'conv-missing-delta');
    assert.match(saved.lastError || '', /not found/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readTranscriptSteps handles incremental cursor reads cleanly', () => {
  const tmp = makeTempDir('delta-tx-');
  try {
    const p = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(
      p,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' })}\n` +
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello' })}\n` +
      '{"incomplete_json":\n',
      'utf8',
    );
    const res1 = readTranscriptSteps(p, -1);
    assert.equal(res1.steps.length, 2);
    assert.equal(res1.maxStepIndex, 1);

    const res2 = readTranscriptSteps(p, 0);
    assert.equal(res2.steps.length, 1);
    assert.equal(res2.steps[0].step_index, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadFileContentBlock supports CSV, PDF, XLSX, audio, and oversized resource_link', () => {
  const tmp = makeTempDir('delta-files-');
  try {
    const csv = path.join(tmp, 'metrics.csv');
    fs.writeFileSync(csv, 'col1,col2\n1,2\n', 'utf8');
    const csvBlock = loadFileContentBlock(csv);
    assert.equal(csvBlock.type, 'resource');
    assert.equal(csvBlock.resource.mimeType, 'text/csv');
    assert.equal(csvBlock.resource.text, 'col1,col2\n1,2\n');

    const pdf = path.join(tmp, 'spec.pdf');
    fs.writeFileSync(pdf, Buffer.from('%PDF-1.4\n%%EOF'));
    const pdfBlock = loadFileContentBlock(pdf);
    assert.equal(pdfBlock.type, 'resource');
    assert.equal(pdfBlock.resource.mimeType, 'application/pdf');
    assert.equal(Buffer.from(pdfBlock.resource.blob, 'base64').toString('utf8'), '%PDF-1.4\n%%EOF');

    const xlsx = path.join(tmp, 'budget.xlsx');
    fs.writeFileSync(xlsx, Buffer.from('PK\x03\x04sheet'));
    const xlsxBlock = loadFileContentBlock(xlsx);
    assert.equal(xlsxBlock.type, 'resource');
    assert.equal(xlsxBlock.resource.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

    const mp3 = path.join(tmp, 'clip.mp3');
    fs.writeFileSync(mp3, Buffer.from('ID3fake'));
    const mp3Block = loadFileContentBlock(mp3);
    assert.equal(mp3Block.type, 'audio');
    assert.equal(mp3Block.mimeType, 'audio/mpeg');

    // Oversized binary falls back to resource_link
    const bigLink = loadFileContentBlock(pdf, { maxBlobBytes: 4 });
    assert.equal(bigLink.type, 'resource_link');
    assert.equal(bigLink.name, 'spec.pdf');

    // General file upload extraction
    const meta = `<ADDITIONAL_METADATA>\nThe user has uploaded 2 file(s):\n- ${csv}\n- ${pdf}\n</ADDITIONAL_METADATA>`;
    assert.deepEqual(extractUploadedAttachmentPaths(meta), [csv, pdf]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildToolDiffContent synthesizes git_patch diffs and buildSummaryEnvelope formats search metadata', () => {
  const diff = buildToolDiffContent(
    'edit_file',
    { Path: 'E:\\workspace\\DeltaPlug\\src\\app.js', Target: 'const x = 1;', Replacement: 'const x = 2;' },
    'E:\\workspace\\DeltaPlug',
  );
  assert.equal(diff.length, 1);
  assert.equal(diff[0].type, 'diff');
  assert.equal(diff[0].patch.format, 'git_patch');
  assert.match(diff[0].patch.text, /-const x = 1;/);
  assert.match(diff[0].patch.text, /\+const x = 2;/);

  const summary = buildSummaryEnvelope(8, 1, {
    title: 'Fix Delta Diff Recording',
    userText: 'Add inline diff support',
    agentText: 'Implemented git_patch generation',
    touchedFiles: ['scripts/transcript.mjs'],
    sourceVersion: 'actor.10',
  });
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.turnSequence, 1);
  assert.equal(summary.summary.threadSummary.generatedTitle, 'Fix Delta Diff Recording');
  assert.ok(summary.summary.threadSummary.keywords.includes('transcript.mjs'));
});

test('MCP stdio server handles JSON-RPC initialize, tools/list, tools/call, compact status, db, live watch, and stdio framing', async () => {
  const tmp = makeTempDir('delta-mcp-');
  try {
    const dataDir = path.join(tmp, 'data');
    const mock = createMockDeltaCli(tmp);
    const env = { ...process.env, DELTA_RECORDER_DATA_DIR: dataDir, DELTA_BIN: mock.bin };

    // 1. Direct async JSON-RPC handler checks
    const init = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, env);
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'delta-recorder');

    assert.equal(await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, env), null);

    const list = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, env);
    assert.equal(list.result.tools.length, TOOLS.length);
    assert.equal(list.result.tools.length, 16);
    assert.ok(list.result.tools.some((t) => t.name === 'delta_attach_file'));
    assert.ok(list.result.tools.some((t) => t.name === 'delta_worktree'));
    assert.ok(list.result.tools.some((t) => t.name === 'delta_live'));
    assert.ok(list.result.tools.some((t) => t.name === 'delta_db'));
    assert.ok(list.result.tools.some((t) => t.name === 'delta_note'));
    assert.ok(list.result.tools.some((t) => t.name === 'delta_blame'));

    // Call delta_account org_current & gpui_state, delta_note kinds, delta_blame schema, delta_db users, delta_live watch_thread
    const orgRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delta_account', arguments: { action: 'org_current' } } }, env);
    assert.equal(orgRes.result.isError, false);
    assert.equal(JSON.parse(orgRes.result.content[0].text).data.id, 'org_mock');

    const gpuiRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'delta_account', arguments: { action: 'gpui_state' } } }, env);
    assert.equal(gpuiRes.result.isError, false);
    assert.equal(JSON.parse(gpuiRes.result.content[0].text).data.windows, 1);

    const schemaRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'delta_blame', arguments: { action: 'schema', jsonVersion: 'v2' } } }, env);
    assert.equal(schemaRes.result.isError, false);
    assert.equal(JSON.parse(schemaRes.result.content[0].text).data.title, 'DeltaBlameV2');

    const dbRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 33, method: 'tools/call', params: { name: 'delta_db', arguments: { action: 'users' } } }, env);
    assert.equal(dbRes.result.isError, false);
    assert.equal(JSON.parse(dbRes.result.content[0].text).data.users[0].id, 'user_mock');

    const watchRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 34, method: 'tools/call', params: { name: 'delta_live', arguments: { action: 'watch_thread', threadId: 'thread_1', maxEvents: 2, timeoutMs: 3000 } } }, env);
    assert.equal(watchRes.result.isError, false);
    const watchData = JSON.parse(watchRes.result.content[0].text);
    assert.equal(watchData.eventCount, 2);
    assert.equal(watchData.events[0].event, 'ready');

    const runnerStatusRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 35, method: 'tools/call', params: { name: 'delta_live', arguments: { action: 'runner_status' } } }, env);
    assert.equal(JSON.parse(runnerStatusRes.result.content[0].text).running, false);

    const noteRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delta_note', arguments: { action: 'kinds' } } }, env);
    assert.equal(noteRes.result.isError, false);
    assert.deepEqual(JSON.parse(noteRes.result.content[0].text).data.kinds, ['todo', 'review']);

    // Attach a CSV file via MCP delta_attach_file
    const csvPath = path.join(tmp, 'report.csv');
    fs.writeFileSync(csvPath, 'a,b\n1,2\n', 'utf8');
    const attRes = await handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'delta_attach_file', arguments: { conversationId: 'conv-mcp-1', filePath: csvPath, caption: 'CSV report', renameTitle: 'MCP Attached Report' } },
    }, env);
    assert.equal(attRes.result.isError, false);
    const attParsed = JSON.parse(attRes.result.content[0].text);
    assert.equal(attParsed.ok, true);
    assert.deepEqual(attParsed.attachedTypes, ['resource']);

    // Compact delta_status returns counts rather than raw recordedToolCalls map
    const compactStatus = await handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'delta_status', arguments: { conversationId: 'conv-mcp-1' } },
    }, env);
    const compactParsed = JSON.parse(compactStatus.result.content[0].text);
    assert.equal(compactParsed.activeSession.recordedToolCalls, undefined);
    assert.equal(typeof compactParsed.activeSession.recordedToolCallCount, 'number');

    // 2. Real subprocess stdio transport test (newline-delimited JSON)
    const ndjsonIn = [
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'delta_status', arguments: {} } }),
    ].join('\n') + '\n';

    const stdout = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs')], {
      input: ndjsonIn,
      encoding: 'utf8',
      env,
    });
    const responses = stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(responses.length, 3);
    assert.equal(responses[0].id, 10);
    assert.equal(responses[1].id, 11);
    assert.equal(responses[2].id, 12);
    assert.equal(JSON.parse(responses[2].result.content[0].text).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
