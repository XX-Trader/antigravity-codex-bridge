'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  isEphemeralReviewRole,
  scanPendingReviewSubagents,
  buildSubagentCleanupReminder,
  evaluateSubagentCleanupStopGate
} = require('../src/subagent-cleanup-guard.cjs');
const { stopHook, contextHook } = require('../src/router.cjs');

const TEST_BASE = process.env.CODEX_EXECUTOR_TEST_ROOT || os.tmpdir();
const BASE_NOW_MS = Date.parse('2026-12-06T06:00:00.000Z');

function makeTempDir(prefix) {
  fs.mkdirSync(TEST_BASE, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_BASE, prefix));
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

test('isEphemeralReviewRole targets one-shot review roles (incl. quoted strings) and exempts normal workers & browser subagents', () => {
  assert.equal(isEphemeralReviewRole('Independent Diff Reviewer', 'research'), true);
  assert.equal(isEphemeralReviewRole('"Independent Diff Reviewer"', '"research"'), true);
  assert.equal(isEphemeralReviewRole("'Plan Reviewer'", "'research'"), true);
  assert.equal(isEphemeralReviewRole('方案审查者', 'research'), true);
  assert.equal(isEphemeralReviewRole('Code Reviewer', 'self'), true);

  // Long-lived workers and browser subagents must NEVER be targeted.
  assert.equal(isEphemeralReviewRole('Backend Worker', 'self'), false);
  assert.equal(isEphemeralReviewRole('Frontend Helper', 'self'), false);
  assert.equal(isEphemeralReviewRole('THS Commodity Probe', 'self'), false);
  assert.equal(isEphemeralReviewRole('Independent Diff Reviewer', 'browser'), false);
  assert.equal(isEphemeralReviewRole("'Independent Diff Reviewer'", "'browser'"), false);
  assert.equal(isEphemeralReviewRole('', 'research'), false);
});

test('scanPendingReviewSubagents tracks exact lifecycle and requires confirmed kill success', () => {
  const dir = makeTempDir('subagent-cleanup-scan-');
  const tf = path.join(dir, 'transcript.jsonl');
  const revId = '11111111-1111-4111-8111-111111111111';
  const workerId = '22222222-2222-4222-8222-222222222222';
  const planRevId = '33333333-3333-4333-8333-333333333333';

  // 1. Subagent launched, NOT YET replied -> must NOT be in pending
  const rows = [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:00:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: '"Independent Diff Reviewer"', TypeName: '"research"', Model: '"inherit"' } },
        { name: 'invoke_subagent', args: { Role: '"Backend Worker"', TypeName: '"self"', Model: '"flash"' } }
      ]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:00:02Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${revId}"\n}`
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:00:03Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${workerId}"\n}`
    }
  ];
  writeJsonl(tf, rows);
  let scan = scanPendingReviewSubagents(tf);
  assert.equal(scan.available, true);
  assert.equal(scan.pending.length, 0);
  assert.equal(scan.running.length, 1);
  assert.equal(scan.running[0].conversation_id, revId);

  // 2. Both reply via SYSTEM_MESSAGE -> ONLY revId becomes pending; workerId stays exempt
  rows.push(
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:01:00Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T05:01:00Z sender=${revId} priority=MESSAGE_PRIORITY_HIGH content=NO_DEFECTS_FOUND\n</SYSTEM_MESSAGE>`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:01:05Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T05:01:05Z sender=${workerId} priority=MESSAGE_PRIORITY_HIGH content=Done\n</SYSTEM_MESSAGE>`
    }
  );
  writeJsonl(tf, rows);
  scan = scanPendingReviewSubagents(tf);
  assert.deepEqual(scan.pending.map(p => p.conversation_id), [revId]);

  // 3. Parent sends a follow-up send_message to revId -> back to running (do not interrupt!)
  rows.push({
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-06T05:01:30Z',
    tool_calls: [{ name: 'send_message', args: { Recipient: `"${revId}"`, Message: '"再看一眼边界"' } }]
  });
  writeJsonl(tf, rows);
  scan = scanPendingReviewSubagents(tf);
  assert.equal(scan.pending.length, 0);
  assert.equal(scan.running.length, 1);

  // 4. revId replies again AND a Plan Reviewer is launched & replies -> both pending
  rows.push(
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:02:00Z',
      content: `[Message] timestamp=2026-12-06T05:02:00Z sender=${revId} priority=MESSAGE_PRIORITY_HIGH content=OK`
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:02:10Z',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Plan Reviewer', TypeName: 'research', Model: 'inherit' } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:02:12Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${planRevId}"\n}`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:03:00Z',
      content: `[Message] timestamp=2026-12-06T05:03:00Z sender=${planRevId} priority=MESSAGE_PRIORITY_HIGH content=Approved`
    }
  );
  writeJsonl(tf, rows);
  scan = scanPendingReviewSubagents(tf);
  assert.deepEqual(scan.pending.map(p => p.conversation_id).sort(), [revId, planRevId].sort());

  // 5. A denied/failed manage_subagents(kill) must NOT optimistically mark revId as killed
  rows.push(
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:03:10Z',
      tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: JSON.stringify([revId]) } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:03:11Z',
      status: 'ERROR',
      content: 'Error: manage_subagents kill failed due to transient lock'
    }
  );
  writeJsonl(tf, rows);
  scan = scanPendingReviewSubagents(tf);
  assert.deepEqual(scan.pending.map(p => p.conversation_id).sort(), [revId, planRevId].sort());

  // 6. Confirmed kill of revId -> only planRevId remains pending
  rows.push(
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:03:20Z',
      tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: JSON.stringify([revId]) } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:03:21Z',
      content: 'Successfully killed 1 subagent(s) and their descendants.\nKilled roles: Independent Diff Reviewer'
    }
  );
  writeJsonl(tf, rows);
  scan = scanPendingReviewSubagents(tf);
  assert.deepEqual(scan.pending.map(p => p.conversation_id), [planRevId]);

  // 7. Confirmed kill_all -> zero pending
  rows.push(
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:03:30Z',
      tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill_all' } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:03:31Z',
      content: 'Successfully killed 1 subagent(s) and their descendants.'
    }
  );
  writeJsonl(tf, rows);
  scan = scanPendingReviewSubagents(tf);
  assert.equal(scan.pending.length, 0);
  assert.equal(scan.killed.length, 2);
});

test('mixed parallel invoke_subagent never misassigns reviewer role to normal worker on partial failure or out-of-order replies', () => {
  const dir = makeTempDir('subagent-cleanup-mixed-');
  const brainDir = path.join(dir, 'brain');
  const parentConvId = '99999999-9999-4999-8999-999999999999';
  const tf = path.join(brainDir, parentConvId, '.system_generated', 'logs', 'transcript.jsonl');
  const workerId = '66666666-6666-4666-8666-666666666666';
  const revId = '77777777-7777-4777-8777-777777777777';

  // Case A: Plan Reviewer denied, Backend Worker succeeds -> worker must NOT inherit is_ephemeral=true
  writeJsonl(tf, [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:00:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Plan Reviewer', TypeName: 'research', Prompt: 'Audit the architecture plan carefully for risks.' } },
        { name: 'invoke_subagent', args: { Role: 'Backend Worker', TypeName: 'self', Prompt: 'Implement the database migration script in src/db.cjs.' } }
      ]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:00:01Z',
      status: 'ERROR',
      content: 'Tool denied: quota limit reached'
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:00:02Z',
      content: `Created the following subagent:\n{"conversationId": "${workerId}"}`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:01:00Z',
      content: `[Message] timestamp=2026-12-06T05:01:00Z sender=${workerId} priority=MESSAGE_PRIORITY_HIGH content=Done`
    }
  ]);
  const scanA = scanPendingReviewSubagents(tf);
  assert.equal(scanA.pending.length, 0);

  // Case B: Out-of-order creation disambiguated via subagent transcripts' first USER_INPUT
  writeJsonl(path.join(brainDir, workerId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', content: 'Implement the database migration script in src/db.cjs.' }
  ]);
  writeJsonl(path.join(brainDir, revId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', content: 'Audit the architecture plan carefully for risks.' }
  ]);
  writeJsonl(tf, [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:05:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Plan Reviewer', TypeName: 'research', Prompt: 'Audit the architecture plan carefully for risks.' } },
        { name: 'invoke_subagent', args: { Role: 'Backend Worker', TypeName: 'self', Prompt: 'Implement the database migration script in src/db.cjs.' } }
      ]
    },
    // Worker's Created message arrives FIRST (out of order!)
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:05:01Z',
      content: `Created the following subagent:\n{"conversationId": "${workerId}"}`
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:05:02Z',
      content: `Created the following subagent:\n{"conversationId": "${revId}"}`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:06:00Z',
      content: `[Message] timestamp=2026-12-06T05:06:00Z sender=${workerId} priority=MESSAGE_PRIORITY_HIGH content=Done`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:06:05Z',
      content: `[Message] timestamp=2026-12-06T05:06:05Z sender=${revId} priority=MESSAGE_PRIORITY_HIGH content=NO_DEFECTS_FOUND`
    }
  ]);
  const scanB = scanPendingReviewSubagents(tf);
  assert.deepEqual(scanB.pending.map(p => p.conversation_id), [revId]);
});

test('evaluateSubagentCleanupStopGate enforces single pullback, handles NaN/missing stateFile fail-open, and clears after kill', () => {
  const dir = makeTempDir('subagent-cleanup-gate-');
  const tf = path.join(dir, 'transcript.jsonl');
  const stateFile = path.join(dir, 'subagent-cleanup-state.json');
  const revId = '44444444-4444-4444-8444-444444444444';
  const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const rows = [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:10:00Z',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Independent Diff Reviewer', TypeName: 'research', Model: 'inherit' } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:10:01Z',
      content: `Created the following subagent:\n{"conversationId": "${revId}"}`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:11:00Z',
      content: `[Message] timestamp=2026-12-06T05:11:00Z sender=${revId} priority=MESSAGE_PRIORITY_HIGH content=NO_DEFECTS_FOUND`
    }
  ];
  writeJsonl(tf, rows);

  const payload = {
    conversationId: convId,
    transcriptPath: tf,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  };

  // Missing stateFile -> must fail-open (never risk unbounded pullback loop)
  assert.deepEqual(evaluateSubagentCleanupStopGate(payload, [], {}, { nowMs: BASE_NOW_MS }), {});

  // Invalid non-numeric max_pullbacks_per_set must fall back to 1 (never NaN infinite loop)
  const first = evaluateSubagentCleanupStopGate(
    payload,
    [],
    { subagent_cleanup: { enabled: true, max_pullbacks_per_set: 'not-a-number' } },
    { subagentCleanupStateFile: stateFile, nowMs: BASE_NOW_MS }
  );
  assert.equal(first.decision, 'continue');
  assert.match(first.reason, /BRIDGE_SUBAGENT_CLEANUP_GUARD/);
  assert.match(first.reason, new RegExp(revId));

  // Second Stop with the same unkilled ID set: capped at 1 pullback
  const second = evaluateSubagentCleanupStopGate(
    payload,
    [],
    { subagent_cleanup: { enabled: true, max_pullbacks_per_set: 'not-a-number' } },
    { subagentCleanupStateFile: stateFile, nowMs: BASE_NOW_MS + 5000 }
  );
  assert.deepEqual(second, {});

  // Reminder builder respects enabled=false
  assert.equal(buildSubagentCleanupReminder(tf, { projectPolicy: { subagent_cleanup: { enabled: false } } }).needed, false);
  const rem = buildSubagentCleanupReminder(tf);
  assert.equal(rem.needed, true);
  assert.match(rem.notice, new RegExp(revId));

  // After confirmed kill, both Stop gate and reminder are quiet
  rows.push(
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:12:00Z',
      tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [revId] } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:12:01Z',
      content: 'Successfully killed 1 subagent(s) and their descendants.'
    }
  );
  writeJsonl(tf, rows);
  assert.equal(buildSubagentCleanupReminder(tf).needed, false);
  assert.deepEqual(
    evaluateSubagentCleanupStopGate(payload, [], {}, { subagentCleanupStateFile: stateFile, nowMs: BASE_NOW_MS + 10000 }),
    {}
  );
});

test('router stopHook and contextHook enforce cleanup and honor routing-policy subagent_cleanup.enabled=false', () => {
  const dir = makeTempDir('subagent-cleanup-router-');
  const projectDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const policyPath = path.join(dataDir, 'routing-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ mode: 'agy', diff_review: { mode: 'off' }, context_guard: { enabled: false } }), 'utf8');

  const tf = path.join(dir, 'transcript.jsonl');
  const revId = '55555555-5555-4555-8555-555555555555';
  const convId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  writeJsonl(tf, [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:20:00Z',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Independent Diff Reviewer', TypeName: 'research', Model: 'inherit' } }]
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-06T05:20:01Z',
      content: `Created the following subagent:\n{"conversationId": "${revId}"}`
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-06T05:21:00Z',
      content: `[Message] timestamp=2026-12-06T05:21:00Z sender=${revId} priority=MESSAGE_PRIORITY_HIGH content=OK`
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T05:21:10Z',
      content: '已完成审查并整理结论。'
    }
  ]);

  const projects = [{ project: projectDir, data: dataDir }];
  const payload = {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    workspacePaths: [projectDir],
    transcriptPath: tf,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  };

  // PreInvocation reminder surfaces the unkilled reviewer
  const ctxRes = contextHook(payload, projects, {
    policyPath,
    markerFile: path.join(dataDir, 'context-hook-state.json'),
    nowMs: BASE_NOW_MS
  });
  const sysMsg = ctxRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(sysMsg, /一次性审核子代理清理提醒/);
  assert.match(sysMsg, new RegExp(revId));

  // Stop hook on registered workspace pulls back to kill revId
  const stopRes = stopHook(payload, projects, {
    policyPath,
    subagentCleanupStateFile: path.join(dataDir, 'subagent-cleanup-state.json'),
    nowMs: BASE_NOW_MS
  });
  assert.equal(stopRes.decision, 'continue');
  assert.match(stopRes.reason, /BRIDGE_SUBAGENT_CLEANUP_GUARD/);
  assert.match(stopRes.reason, new RegExp(revId));

  // Stop hook on excluded/bridge-self workspace ALSO pulls back to kill revId
  const bridgeSelfRes = stopHook(
    { ...payload, conversationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', workspacePaths: [path.resolve(__dirname, '..')] },
    projects,
    {
      policyPath,
      subagentCleanupStateFile: path.join(dataDir, 'subagent-cleanup-state-self.json'),
      nowMs: BASE_NOW_MS
    }
  );
  assert.equal(bridgeSelfRes.decision, 'continue');
  assert.match(bridgeSelfRes.reason, /BRIDGE_SUBAGENT_CLEANUP_GUARD/);

  // When routing-policy.json disables subagent_cleanup, both contextHook and stopHook stay silent
  const disabledPolicyPath = path.join(dataDir, 'routing-policy-disabled.json');
  fs.writeFileSync(disabledPolicyPath, JSON.stringify({
    mode: 'agy',
    diff_review: { mode: 'off' },
    context_guard: { enabled: false },
    subagent_cleanup: { enabled: false }
  }), 'utf8');
  const ctxDisabled = contextHook(
    { ...payload, conversationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    projects,
    { policyPath: disabledPolicyPath, markerFile: path.join(dataDir, 'context-hook-state-dis.json'), nowMs: BASE_NOW_MS }
  );
  const disMsg = ctxDisabled?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(disMsg, /一次性审核子代理清理提醒/);
  const stopDisabled = stopHook(
    { ...payload, conversationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    projects,
    { policyPath: disabledPolicyPath, subagentCleanupStateFile: path.join(dataDir, 'subagent-cleanup-state-dis.json'), nowMs: BASE_NOW_MS }
  );
  assert.deepEqual(stopDisabled, {});
});
