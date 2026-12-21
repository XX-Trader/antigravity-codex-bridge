'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const {
  scanOrphanBackgroundTasks,
  buildOrphanTaskReminder,
  evaluateOrphanTaskStopGate,
  decodeFileUriToPath
} = require('../src/orphan-task-guard.cjs');
const { stopHook, contextHook } = require('../src/router.cjs');

const TEST_BASE = process.env.CODEX_EXECUTOR_TEST_ROOT || os.tmpdir();

function createSessionFixture(t, prefix) {
  fs.mkdirSync(TEST_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TEST_BASE, prefix));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  });
  const logsDir = path.join(root, '.system_generated', 'logs');
  const tasksDir = path.join(root, '.system_generated', 'tasks');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  return {
    root,
    logsDir,
    tasksDir,
    transcriptPath: path.join(logsDir, 'transcript.jsonl')
  };
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function writeTaskLog(filePath, content, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (Number.isFinite(mtimeMs)) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
}

test('task-340 error stall triggers [BRIDGE_ORPHAN_TASK_GUARD] even when fullyIdle=false, caps pullbacks, and clears after manage_task kill', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-task-340-');
  const logFile = path.join(fix.tasksDir, 'task-340.log');
  const convId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const taskId = `${convId}/task-340`;
  const logUri = pathToFileURL(logFile).href;

  assert.equal(decodeFileUriToPath(logUri), path.resolve(logFile));

  const errOutput = "=C:\\logs\\transcript.jsonl: The term '=C:\\logs\\transcript.jsonl' is not recognized as a name of a cmdlet, function, script file, or executable program.";
  writeTaskLog(logFile, `${errOutput}\n`, nowMs - 45_000);

  const rows = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: relIso(-60_000),
      content: '检查一下'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-50_000),
      tool_calls: [{
        name: 'run_command',
        args: {
          CommandLine: '"pwsh -NoProfile -Command \\"$p=...\\""',
          WaitMsBeforeAsync: '5000',
          toolSummary: '"Inspect transcript step types"'
        }
      }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      created_at: relIso(-45_000),
      content: [
        `Created At: ${relIso(-45_000)}`,
        `Tool is running as a background task with task id: ${taskId}`,
        `Task logs are available at: ${logUri}`,
        'Log output:',
        errOutput
      ].join('\n')
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-5_000),
      content: '已完成检查。'
    }
  ];
  writeJsonl(fix.transcriptPath, rows);

  const scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.equal(scan.available, true);
  assert.equal(scan.stalled.length, 1);
  assert.equal(scan.stalled[0].task_id, taskId);
  assert.equal(scan.stalled[0].stall_reason, 'error_stalled');

  const stateFile = path.join(fix.root, 'orphan-task-guard-state.json');
  const payload = {
    conversationId: convId,
    transcriptPath: fix.transcriptPath,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false,
    continuationActive: false
  };

  // Must fire on the first Stop even with fullyIdle=false
  const first = evaluateOrphanTaskStopGate(payload, [], { agy_guard: {} }, { orphanTaskStateFile: stateFile, nowMs });
  assert.equal(first.decision, 'continue');
  assert.match(first.reason, /\[BRIDGE_ORPHAN_TASK_GUARD\]/);
  assert.match(first.reason, /manage_task\(Action="kill"/);
  assert.match(first.reason, /task-340/);

  // Same stalled set must NOT loop on second attempt
  const second = evaluateOrphanTaskStopGate(payload, [], { agy_guard: {} }, { orphanTaskStateFile: stateFile, nowMs: nowMs + 1000 });
  assert.deepEqual(second, {});

  // Killing task-340 clears stalled list
  rows.push(
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(2000),
      tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: taskId } }]
    },
    {
      step_index: 5,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(2500),
      content: `Task "${taskId}" cancelled.`
    }
  );
  writeJsonl(fix.transcriptPath, rows);
  const afterKill = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs: nowMs + 3000 });
  assert.equal(afterKill.stalled.length, 0);
  assert.equal(afterKill.finished.length, 1);

  // A subsequent distinct stalled task gets its own pullback budget
  const log341 = path.join(fix.tasksDir, 'task-341.log');
  const task341 = `${convId}/task-341`;
  writeTaskLog(log341, 'Supply values for the following parameters:\nPath[0]:\n', nowMs - 40_000);
  rows.push(
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-40_000),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'Get-Content', toolSummary: 'Interactive prompt hang' } }]
    },
    {
      step_index: 7,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      created_at: relIso(-40_000),
      content: `Tool is running as a background task with task id: ${task341}\nTask logs are available at: ${pathToFileURL(log341).href}\nLog output:\nPath[0]:`
    }
  );
  writeJsonl(fix.transcriptPath, rows);
  const newTaskGate = evaluateOrphanTaskStopGate(payload, [], { agy_guard: {} }, { orphanTaskStateFile: stateFile, nowMs: nowMs + 4000 });
  assert.equal(newTaskGate.decision, 'continue');
  assert.match(newTaskGate.reason, /task-341/);
});

test('scanOrphanBackgroundTasks exempts IsDaemon=true, schedule timers, active progress logs, and large >16KB test logs', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-exempt-');

  const daemonLog = path.join(fix.tasksDir, 'task-daemon.log');
  const activeLog = path.join(fix.tasksDir, 'task-active.log');
  const largeTestLog = path.join(fix.tasksDir, 'task-large.log');

  writeTaskLog(daemonLog, "The term 'x' is not recognized as a name of a cmdlet\n", nowMs - 3 * 3600_000);
  writeTaskLog(activeLog, "The term 'transient' is not recognized as a name of a cmdlet\nprogress...", nowMs - 5_000);
  writeTaskLog(largeTestLog, `${'PASS test line\n'.repeat(1400)}The term 'negativeTest' is not recognized as a name of a cmdlet\n`, nowMs - 60_000);

  writeJsonl(fix.transcriptPath, [
    {
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: relIso(-3 * 3600_000),
      content: '启动服务和长测试'
    },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-2 * 3600_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true, toolSummary: 'Dev server daemon' } },
        { name: 'schedule', args: { DurationSeconds: 600, Prompt: 'check timer' } },
        { name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: false, toolSummary: 'Active test run' } },
        { name: 'run_command', args: { CommandLine: 'node scripts/test.cjs', IsDaemon: false, toolSummary: 'Large test suite output' } }
      ]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      created_at: relIso(-2 * 3600_000),
      content: `Tool is running as a background task with task id: conv/task-daemon\nTask logs are available at: ${pathToFileURL(daemonLog).href}`
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-2 * 3600_000),
      content: `Tool is running as a background task with task id: conv/task-schedule\nTimer scheduled.`
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      created_at: relIso(-120_000),
      content: `Tool is running as a background task with task id: conv/task-active\nTask logs are available at: ${pathToFileURL(activeLog).href}`
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      created_at: relIso(-120_000),
      content: `Tool is running as a background task with task id: conv/task-large\nTask logs are available at: ${pathToFileURL(largeTestLog).href}`
    }
  ]);

  const scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.equal(scan.available, true);
  assert.equal(scan.stalled.length, 0);
  assert.equal(scan.tracked.some(x => x.task_id === 'conv/task-schedule'), false, 'Non-run_command schedule tool must never be tracked');
  assert.equal(scan.active.length, 3);
});

test('lifecycle reconciliation distinguishes still-running notifications from terminal events, list, and status', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-reconcile-');

  const log1 = path.join(fix.tasksDir, 't1.log');
  const log2 = path.join(fix.tasksDir, 't2.log');
  const log3 = path.join(fix.tasksDir, 't3.log');
  for (const lf of [log1, log2, log3]) {
    writeTaskLog(lf, 'ParserError: unexpected token\n', nowMs - 120_000);
  }

  const rows = [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-180_000), content: 'run 3 tasks' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-150_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'cmd1', NotificationTimeoutSeconds: 60 } },
        { name: 'run_command', args: { CommandLine: 'cmd2' } },
        { name: 'run_command', args: { CommandLine: 'cmd3' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-120_000), content: `Tool is running as a background task with task id: conv/t1\nTask logs are available at: ${pathToFileURL(log1).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-120_000), content: `Tool is running as a background task with task id: conv/t2\nTask logs are available at: ${pathToFileURL(log2).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-120_000), content: `Tool is running as a background task with task id: conv/t3\nTask logs are available at: ${pathToFileURL(log3).href}` },
    // Still-running timeout notification must NOT mark conv/t1 as finished!
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: relIso(-60_000),
      content: '[Message] sender=conv/t1 content=Task id "conv/t1" is still running after 60s.'
    },
    // Real completion clears conv/t2
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: relIso(-30_000),
      content: '[Message] sender=conv/t2 content=Task id "conv/t2" finished with result:\nCommand exited with code 0.'
    },
    // manage_task(status) DONE clears conv/t3
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-20_000),
      tool_calls: [{ name: 'manage_task', args: { Action: 'status', TaskId: 'conv/t3' } }]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-19_000),
      content: 'Task: conv/t3\nStatus: DONE\nLog output:\nok'
    }
  ];
  writeJsonl(fix.transcriptPath, rows);

  let scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.deepEqual(scan.stalled.map(x => x.task_id), ['conv/t1']);

  // manage_task(list) showing 0 tasks clears conv/t1 too
  rows.push(
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-10_000),
      tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-9_000),
      content: 'No background tasks are currently running.'
    }
  );
  writeJsonl(fix.transcriptPath, rows);
  scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.equal(scan.stalled.length, 0);
  assert.equal(scan.finished.length, 3);
});

test('idle stall thresholds distinguish prior-turn 15m vs same-turn 30m, clamp clock rollback, and reject symlink/outside log paths', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-idle-safety-');

  const logPrior = path.join(fix.tasksDir, 'prior.log');
  const logSame = path.join(fix.tasksDir, 'same.log');
  const logRollback = path.join(fix.tasksDir, 'rollback.log');
  const outsideDir = path.join(fix.root, 'outside');
  const outsideLog = path.join(outsideDir, 'outside.log');

  writeTaskLog(logPrior, 'running silent command...\n', nowMs - 16 * 60_000);
  writeTaskLog(logSame, 'running silent command...\n', nowMs - 20 * 60_000);
  writeTaskLog(logRollback, "The term 'x' is not recognized as a name of a cmdlet\n", nowMs + 120_000);
  writeTaskLog(outsideLog, "The term 'secret' is not recognized as a name of a cmdlet\n", nowMs - 60_000);

  const linkDir = path.join(fix.tasksDir, 'linked-outside');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkCreated = true;
  } catch {}
  const targetOutsideOrSymlink = symlinkCreated ? path.join(linkDir, 'outside.log') : outsideLog;

  const rows = [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-35 * 60_000), content: 'turn 1' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-16 * 60_000),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 999', toolSummary: 'Prior turn sleeper' } }]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-16 * 60_000), content: `Tool is running as a background task with task id: conv/prior\nTask logs are available at: ${pathToFileURL(logPrior).href}` },
    // Turn 2 starts
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-21 * 60_000), content: 'turn 2' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-20 * 60_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'build-step', toolSummary: 'Same turn build' } },
        { name: 'run_command', args: { CommandLine: 'rollback-cmd', toolSummary: 'Clock rollback' } },
        { name: 'run_command', args: { CommandLine: 'escape-cmd', toolSummary: 'Outside log' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-20 * 60_000), content: `Tool is running as a background task with task id: conv/same\nTask logs are available at: ${pathToFileURL(logSame).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-20 * 60_000), content: `Tool is running as a background task with task id: conv/rollback\nTask logs are available at: ${pathToFileURL(logRollback).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-5_000), content: `Tool is running as a background task with task id: conv/outside\nTask logs are available at: ${pathToFileURL(targetOutsideOrSymlink).href}` }
  ];
  writeJsonl(fix.transcriptPath, rows);

  let scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  // Only prior turn (>=15m) triggers now; same turn (20m < 30m) & rollback (mtime>nowMs -> idle 0) & outside (unsafe log rejected, created_ms 5s ago) stay active
  assert.deepEqual(scan.stalled.map(x => [x.task_id, x.stall_reason]), [['conv/prior', 'idle_stalled_prior_turn']]);

  // Advance same turn log past 30m -> triggers idle_stalled_same_turn
  writeTaskLog(logSame, 'running silent command...\n', nowMs - 31 * 60_000);
  scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.deepEqual(
    scan.stalled.map(x => [x.task_id, x.stall_reason]),
    [
      ['conv/prior', 'idle_stalled_prior_turn'],
      ['conv/same', 'idle_stalled_same_turn']
    ]
  );
});

test('router stopHook and contextHook detect orphan background tasks across registered and bridge-self workspaces and honor orphan_task_guard.enabled=false', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-router-');
  const projectDir = path.join(fix.root, 'repo');
  const dataDir = path.join(fix.root, 'data');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const policyPath = path.join(dataDir, 'routing-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ mode: 'agy', diff_review: { mode: 'off' }, context_guard: { enabled: false } }), 'utf8');

  const logFile = path.join(fix.tasksDir, 'task-999.log');
  writeTaskLog(logFile, 'ParserError: MissingClosing', nowMs - 45_000);

  const convId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const taskId = `${convId}/task-999`;
  writeJsonl(fix.transcriptPath, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-60_000), content: 'inspect' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-50_000),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'broken', toolSummary: 'Broken pwsh command' } }]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      created_at: relIso(-45_000),
      content: `Tool is running as a background task with task id: ${taskId}\nTask logs are available at: ${pathToFileURL(logFile).href}`
    },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-5_000),
      content: '已处理完毕。'
    }
  ]);

  const projects = [{ project: projectDir, data: dataDir }];
  const payload = {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    workspacePaths: [projectDir],
    transcriptPath: fix.transcriptPath,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false
  };
  const markerFile = path.join(dataDir, 'context-hook-state.json');

  // PreInvocation reminder surfaces stalled task once and deduplicates on identical fingerprint
  const ctxRes1 = contextHook(payload, projects, { policyPath, markerFile, nowMs });
  const sysMsg = ctxRes1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(sysMsg, /孤儿后台命令清理提醒/);
  assert.match(sysMsg, /task-999/);
  const ctxRes2 = contextHook(payload, projects, { policyPath, markerFile, nowMs: nowMs + 1000 });
  assert.deepEqual(ctxRes2, {});

  // Stop hook on registered workspace pulls back to clean task-999
  const stopRes = stopHook(payload, projects, {
    policyPath,
    orphanTaskStateFile: path.join(dataDir, 'orphan-task-state-reg.json'),
    nowMs
  });
  assert.equal(stopRes.decision, 'continue');
  assert.match(stopRes.reason, /\[BRIDGE_ORPHAN_TASK_GUARD\]/);
  assert.match(stopRes.reason, /task-999/);

  // Stop hook on excluded/bridge-self workspace ALSO pulls back to clean task-999
  const bridgeSelfRes = stopHook(
    { ...payload, conversationId: 'cccccccc-3333-4333-8333-333333333333', workspacePaths: [path.resolve(__dirname, '..')] },
    projects,
    {
      policyPath,
      orphanTaskStateFile: path.join(dataDir, 'orphan-task-state-self.json'),
      nowMs
    }
  );
  assert.equal(bridgeSelfRes.decision, 'continue');
  assert.match(bridgeSelfRes.reason, /\[BRIDGE_ORPHAN_TASK_GUARD\]/);

  // Disabled via routing-policy.json keeps both contextHook and stopHook silent
  const disabledPolicyPath = path.join(dataDir, 'routing-policy-disabled.json');
  fs.writeFileSync(disabledPolicyPath, JSON.stringify({
    mode: 'agy',
    diff_review: { mode: 'off' },
    context_guard: { enabled: false },
    orphan_task_guard: { enabled: false }
  }), 'utf8');
  const ctxDisabled = contextHook(
    { ...payload, conversationId: 'dddddddd-4444-4444-8444-444444444444' },
    projects,
    { policyPath: disabledPolicyPath, markerFile: path.join(dataDir, 'context-hook-state-dis.json'), nowMs }
  );
  assert.doesNotMatch(ctxDisabled?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /孤儿后台命令清理提醒/);
  const stopDisabled = stopHook(
    { ...payload, conversationId: 'dddddddd-4444-4444-8444-444444444444' },
    projects,
    { policyPath: disabledPolicyPath, orphanTaskStateFile: path.join(dataDir, 'orphan-task-state-dis.json'), nowMs }
  );
  assert.deepEqual(stopDisabled, {});
});

test('non-GENERIC sibling tool steps align accurately while incomplete misaligned batches fail safe', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-non-generic-');

  const log1 = path.join(fix.tasksDir, 't1.log');
  const log2 = path.join(fix.tasksDir, 't2.log');
  const logMissed1 = path.join(fix.tasksDir, 'missed1.log');
  const logMissed2 = path.join(fix.tasksDir, 'missed2.log');
  for (const lf of [log1, log2, logMissed1, logMissed2]) {
    writeTaskLog(lf, 'ParserError: unexpected token\n', nowMs - 60_000);
  }

  // Case 1: VIEW_FILE step at index 0 is NOT skipped by rawLine prefilter -> conv/t1 maps to IsDaemon=false (stalled) and conv/t2 maps to IsDaemon=true (exempt)
  writeJsonl(fix.transcriptPath, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-120_000), content: 'run parallel' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-90_000),
      tool_calls: [
        { name: 'read_file', args: { Path: 'a.js' } },
        { name: 'run_command', args: { IsDaemon: false, CommandLine: 'broken', toolSummary: 'Foreground broken' } },
        { name: 'run_command', args: { IsDaemon: true, CommandLine: 'npm run dev', toolSummary: 'Daemon server' } }
      ]
    },
    { type: 'VIEW_FILE', source: 'MODEL', status: 'DONE', created_at: relIso(-89_000), content: 'ok' },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-88_000), content: `Tool is running as a background task with task id: conv/t1\nTask logs are available at: ${pathToFileURL(log1).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-87_000), content: `Tool is running as a background task with task id: conv/t2\nTask logs are available at: ${pathToFileURL(log2).href}` },
    // Case 2: Incomplete misaligned batch (3 tool_calls, missing VIEW_FILE step -> only 2 GENERIC rows) must fail-safe skip so daemon step never shifts onto IsDaemon=false!
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-80_000), content: 'run incomplete parallel' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-70_000),
      tool_calls: [
        { name: 'read_file', args: { Path: 'b.js' } },
        { name: 'run_command', args: { IsDaemon: false, CommandLine: 'broken2', toolSummary: 'Missing first' } },
        { name: 'run_command', args: { IsDaemon: true, CommandLine: 'npm run dev2', toolSummary: 'Shifted daemon' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-68_000), content: `Tool is running as a background task with task id: conv/missed1\nTask logs are available at: ${pathToFileURL(logMissed1).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-67_000), content: `Tool is running as a background task with task id: conv/missed2\nTask logs are available at: ${pathToFileURL(logMissed2).href}` }
  ]);

  const scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.deepEqual(scan.stalled.map(x => x.task_id), ['conv/t1']);
  assert.equal(scan.tracked.some(x => x.task_id === 'conv/t2' && x.is_daemon === true), true);
  assert.equal(scan.tracked.some(x => x.task_id === 'conv/missed2'), false);
});

test('SYSTEM_MESSAGE body still-running text and manage_task status log body Error/Status lines do not corrupt lifecycle', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-header-isolation-');

  const logStillBody = path.join(fix.tasksDir, 'still-body.log');
  const logFailed = path.join(fix.tasksDir, 'failed.log');
  const logRunning = path.join(fix.tasksDir, 'running.log');
  writeTaskLog(logStillBody, 'ParserError: after exit\n', nowMs - 60_000);
  writeTaskLog(logFailed, 'Error: ENOENT: no such file\n', nowMs - 60_000);
  writeTaskLog(logRunning, 'Substep Status: DONE\nPath[0]:\n', nowMs - 60_000);

  writeJsonl(fix.transcriptPath, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-120_000), content: 'launch tasks' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-100_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'check-svc', toolSummary: 'Still running in output' } },
        { name: 'run_command', args: { CommandLine: 'fail-cmd', toolSummary: 'Failed status header' } },
        { name: 'run_command', args: { CommandLine: 'run-cmd', toolSummary: 'Running with DONE in log' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-95_000), content: `Tool is running as a background task with task id: conv/t-still-body\nTask logs are available at: ${pathToFileURL(logStillBody).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-95_000), content: `Tool is running as a background task with task id: conv/t-failed\nTask logs are available at: ${pathToFileURL(logFailed).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-95_000), content: `Tool is running as a background task with task id: conv/t-running\nTask logs are available at: ${pathToFileURL(logRunning).href}` },
    // P1 #2: Terminal SYSTEM_MESSAGE whose command output body contains "still running" MUST still mark finished!
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: relIso(-50_000),
      content: '[Message] sender=conv/t-still-body content=Task id "conv/t-still-body" finished with result:\nCommand exited with code 0.\nLog output:\nChecked service: still running on port 3000'
    },
    // P2 #1: manage_task(status) with FAILED header and Error: in Log output must mark finished; RUNNING header with Status: DONE in Log output must stay RUNNING (stalled)!
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-40_000),
      tool_calls: [
        { name: 'manage_task', args: { Action: 'status', TaskId: 'conv/t-failed' } },
        { name: 'manage_task', args: { Action: 'status', TaskId: 'conv/t-running' } }
      ]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-39_000),
      content: 'Task: conv/t-failed\nStatus: FAILED\nLog output:\nError: ENOENT: no such file'
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-39_000),
      content: 'Task: conv/t-running\nStatus: RUNNING\nLog output:\nSubstep Status: DONE\nPath[0]:'
    }
  ]);

  const scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.deepEqual(scan.stalled.map(x => [x.task_id, x.stall_reason]), [['conv/t-running', 'error_stalled']]);
  assert.deepEqual(scan.finished.map(x => x.task_id).sort(), ['conv/t-failed', 'conv/t-still-body']);
});

test('sync run_command output containing start text never fabricates or resurrects tasks, and manage_task status is never swallowed by Log output start phrases', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-p1-isolation-');

  const logOld = path.join(fix.tasksDir, 'old-killed.log');
  const logDiff = path.join(fix.tasksDir, 't-diff.log');
  writeTaskLog(logOld, 'ok\n', nowMs - 60_000);
  writeTaskLog(logDiff, 'Tool is running as a background task with task id: conv/sample\n', nowMs - 60_000);

  writeJsonl(fix.transcriptPath, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-180_000), content: 'start & clean' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-170_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'old-cmd', toolSummary: 'Old task' } },
        { name: 'run_command', args: { CommandLine: 'diff-cmd', toolSummary: 'Diff task' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-165_000), content: `Tool is running as a background task with task id: conv/old-killed\nTask logs are available at: ${pathToFileURL(logOld).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-165_000), content: `Tool is running as a background task with task id: conv/t-diff\nTask logs are available at: ${pathToFileURL(logDiff).href}` },
    // Kill conv/old-killed
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-120_000),
      tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: 'conv/old-killed' } }]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: relIso(-119_000), content: 'Task "conv/old-killed" cancelled.' },
    // P1 #1: Sync run_command (DONE and omitted status) printing literal background-task text, ParserError, and killed task start line
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-90_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'git diff', toolSummary: 'Sync diff DONE' } },
        { name: 'run_command', args: { CommandLine: 'rg logs', toolSummary: 'Sync grep omitted status' } }
      ]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-89_000),
      content: [
        `Created At: ${relIso(-89_000)}`,
        `Completed At: ${relIso(-88_000)}`,
        'Command exited with code 0.',
        'Command output:',
        "+const BG_TASK_START_MARKER = 'Tool is running as a background task with task id:';",
        "+  'ParserError:',"
      ].join('\n')
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      created_at: relIso(-85_000),
      content: [
        `Created At: ${relIso(-85_000)}`,
        `Completed At: ${relIso(-84_000)}`,
        'Command exited with code 0.',
        'Log output:',
        "+const BG_TASK_START_MARKER = 'Tool is running as a background task with task id:';",
        "+  'ParserError:',",
        'Tool is running as a background task with task id: conv/old-killed'
      ].join('\n')
    },
    // P1 #2: manage_task(status) whose Log output contains background-task start phrase MUST still mark conv/t-diff finished
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-40_000),
      tool_calls: [{ name: 'manage_task', args: { Action: 'status', TaskId: 'conv/t-diff' } }]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-39_000),
      content: [
        'Task: conv/t-diff',
        'Status: DONE',
        'Log output:',
        'Tool is running as a background task with task id: conv/sample'
      ].join('\n')
    }
  ]);

  const scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.equal(scan.stalled.length, 0);
  assert.equal(scan.active.length, 0);
  assert.equal(scan.tracked.some(x => x.task_id === 'conv/sample' || x.task_id === "';"), false);
  assert.equal(scan.finished.find(x => x.task_id === 'conv/old-killed')?.killed, true);
  assert.equal(scan.finished.find(x => x.task_id === 'conv/t-diff')?.finished, true);
});

test('Log output trailing whitespace or inline text isolates headers, and prototype stalledKeys stay bounded to 1 pullback', t => {
  const nowMs = Date.now();
  const relIso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  const fix = createSessionFixture(t, 'orphan-p2-hardening-');

  const logWs = path.join(fix.tasksDir, 't-ws.log');
  const logInline = path.join(fix.tasksDir, 't-inline.log');
  writeTaskLog(logWs, 'Error: ENOENT\n', nowMs - 60_000);
  writeTaskLog(logInline, 'inline\nStatus: DONE\nPath[0]:\n', nowMs - 60_000);

  writeJsonl(fix.transcriptPath, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: relIso(-120_000), content: 'check status edge cases' },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-100_000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'ws-cmd', toolSummary: 'WS command' } },
        { name: 'run_command', args: { CommandLine: 'inline-cmd', toolSummary: 'Inline command' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-95_000), content: `Tool is running as a background task with task id: conv/t-ws\nTask logs are available at: ${pathToFileURL(logWs).href}` },
    { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', created_at: relIso(-95_000), content: `Tool is running as a background task with task id: conv/t-inline\nTask logs are available at: ${pathToFileURL(logInline).href}` },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: relIso(-40_000),
      tool_calls: [
        { name: 'manage_task', args: { Action: 'status', TaskId: 'conv/t-ws' } },
        { name: 'manage_task', args: { Action: 'status', TaskId: 'conv/t-inline' } }
      ]
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-39_000),
      content: 'Task: conv/t-ws\nStatus: FAILED\nLog output:   \nError: ENOENT'
    },
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: relIso(-39_000),
      content: 'Task: conv/t-inline\nStatus: RUNNING\nLog output: inline\nStatus: DONE\nPath[0]:'
    }
  ]);

  const scan = scanOrphanBackgroundTasks(fix.transcriptPath, { nowMs });
  assert.deepEqual(scan.finished.map(x => x.task_id), ['conv/t-ws']);
  assert.deepEqual(scan.stalled.map(x => [x.task_id, x.stall_reason]), [['conv/t-inline', 'error_stalled']]);

  // P2 #1: Object.prototype property names as stalledKey ("constructor" / "toString") must still enforce max_pullbacks_per_set = 1
  const stateFile = path.join(fix.root, 'orphan-proto-state.json');
  const convId = 'eeeeeeee-5555-4555-8555-555555555555';
  for (const protoKey of ['constructor', 'toString']) {
    const scanResult = {
      available: true,
      tracked: [],
      stalled: [{ task_id: protoKey, tool_summary: `Proto ${protoKey}`, stall_reason: 'error_stalled', idle_ms: 45_000 }],
      active: [],
      finished: []
    };
    const payload = {
      conversationId: convId,
      transcriptPath: fix.transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: false,
      continuationActive: false
    };
    const first = evaluateOrphanTaskStopGate(payload, [], { agy_guard: {} }, { orphanTaskStateFile: stateFile, scanResult, nowMs });
    assert.equal(first.decision, 'continue', `First pullback expected for ${protoKey}`);
    const second = evaluateOrphanTaskStopGate(payload, [], { agy_guard: {} }, { orphanTaskStateFile: stateFile, scanResult, nowMs: nowMs + 1000 });
    assert.deepEqual(second, {}, `Second pullback must be blocked for prototype key ${protoKey}`);
  }
});
