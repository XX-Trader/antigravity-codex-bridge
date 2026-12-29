'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detectPrematureActionPromise, detectFalseInProgressClaim, evaluateStopGuard } = require('../src/stop-guard.cjs');
const { stopHook } = require('../src/router.cjs');
const { eventMessage } = require('../src/notifier.cjs');
const { saveAtomic } = require('../src/routing-policy.cjs');

const CONV_A = '11111111-1111-1111-1111-111111111111';
const CONV_B = '22222222-2222-2222-2222-222222222222';
const BASE_NOW = Date.parse('2026-06-01T10:00:00Z');

function makeFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'stop-guard-'));
  const project = path.join(root, 'project');
  const data = path.join(root, 'runtime');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const transcriptPath = path.join(root, 'transcript.jsonl');
  const policyPath = path.join(data, 'routing-policy.json');
  const writeTranscript = rows => {
    fs.writeFileSync(transcriptPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  };
  const writeActiveCodexJob = (jobId, convId, status = 'running') => {
    const activeDir = path.join(data, 'active-tasks');
    const jobDir = path.join(data, 'jobs', jobId);
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(jobDir, { recursive: true });
    const createdAt = new Date(BASE_NOW - 5000).toISOString();
    fs.writeFileSync(path.join(activeDir, `${jobId}.json`), JSON.stringify({
      job_id: jobId,
      conversation_id: convId,
      worker_pid: process.pid
    }), 'utf8');
    fs.writeFileSync(path.join(jobDir, 'job.json'), JSON.stringify({
      job_id: jobId,
      status,
      conversation_id: convId,
      worker_pid: process.pid,
      created_at: createdAt
    }), 'utf8');
  };
  return { root, project, data, transcriptPath, policyPath, writeTranscript, writeActiveCodexJob };
}

test('detectPrematureActionPromise catches real empty-handed start promises and ignores normal stops', () => {
  const realIncident = [
    '2. 已入库 5,151 股高价值三件套归档与只读清理预检（审核结果：方案需修订，已暂停）',
    '核实已完成部分：确认 mysql-5151.txt 共 5,151 只。',
    '下一步动作（立即执行）',
    '修复上述两处代码缺陷并跑通全部单测。',
    '现在开始读取相关源码与 28 只零命中清单并实施修复。'
  ].join('\n');
  assert.equal(detectPrematureActionPromise(realIncident).matched, true);
  assert.equal(detectPrematureActionPromise('已完成核查，接下来我将立即修复这两处缺陷。').matched, true);
  assert.equal(detectPrematureActionPromise("I've reviewed the error. Now I'll immediately inspect the failing module and patch it.").matched, true);

  // Normal endings that must NEVER trigger.
  const normalReplies = [
    '修改已完成，`npm test` 全部通过（142/142）。',
    '配置文件位于 `src/router.cjs`，当前默认模式是 `auto`。',
    '方案如下：先修这两处缺陷并补单测。请确认是否按此执行？',
    '当前已暂停，等待你的决定：1. 直接修改；2. 先只读核查。',
    '如果你确认这个方案，我接下来立刻开始修复。',
    '配置已就绪，现在直接运行 `npm test` 即可验证。',
    '你可以现在开始测试了。',
    '这里是一个示例文案：\n```text\n现在开始读取相关源码并实施修复。\n```\n以上只是文档说明。',
    '两项改动均已核实，需要你确认接下来优先处理哪一项。'
  ];
  for (const text of normalReplies) {
    assert.equal(detectPrematureActionPromise(text).matched, false, `unexpected match for: ${text}`);
  }
});

test('stopHook pulls back premature NO_TOOL_CALL stop once per turn and never loops', t => {
  const f = makeFixture(t);
  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '[CODEX_EVENT aaaaaaaaaaaaaaaaaaaaaaaa] 状态=review_revise' },
    { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'codex_result' }] },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '审核发现两处缺陷。\n现在开始读取相关源码并实施修复。' }
  ]);
  const projects = [{ project: f.project, data: f.data }];
  const payload = {
    conversationId: CONV_A,
    workspacePaths: [f.project],
    transcriptPath: f.transcriptPath,
    lastUserInput: '[CODEX_EVENT aaaaaaaaaaaaaaaaaaaaaaaa] 状态=review_revise',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  };

  // First stop triggers automatic pullback.
  const first = stopHook(payload, projects, { policyPath: f.policyPath, nowMs: BASE_NOW });
  assert.equal(first.decision, 'continue');
  assert.match(first.reason, /\[BRIDGE_STOP_GUARD\]/);

  // Host continuationActive=true immediately allows stop.
  const hostGuarded = stopHook({ ...payload, continuationActive: true }, projects, { policyPath: f.policyPath, nowMs: BASE_NOW + 1000 });
  assert.deepEqual(hostGuarded, {});

  // Even without continuationActive, local per-turn cap prevents any second pullback on the same turn.
  const localCapped = stopHook(payload, projects, { policyPath: f.policyPath, nowMs: BASE_NOW + 2000 });
  assert.deepEqual(localCapped, {});

  // A new user turn resets cleanly.
  f.writeTranscript([
    { step_index: 3, type: 'USER_INPUT', content: '继续处理下一个缺陷' },
    { step_index: 4, type: 'PLANNER_RESPONSE', content: '马上开始核查第二个缺陷并修复。' }
  ]);
  const nextTurn = stopHook({ ...payload, lastUserInput: '继续处理下一个缺陷' }, projects, { policyPath: f.policyPath, nowMs: BASE_NOW + 3000 });
  assert.equal(nextTurn.decision, 'continue');
});

test('stopHook never interferes with active background tasks, active Codex jobs, errors, or loop guard', t => {
  const f = makeFixture(t);
  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '执行归档' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: '现在开始读取相关源码并实施修复。' }
  ]);
  const projects = [{ project: f.project, data: f.data }];
  const basePayload = {
    conversationId: CONV_A,
    workspacePaths: [f.project],
    transcriptPath: f.transcriptPath,
    lastUserInput: '执行归档',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  };

  // Non-NO_TOOL_CALL termination reasons never trigger.
  for (const reason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS', 'TERMINAL_STEP_TYPE']) {
    assert.deepEqual(stopHook({ ...basePayload, terminationReason: reason }, projects, { policyPath: f.policyPath, nowMs: BASE_NOW }), {});
  }

  // Non-empty error never triggers.
  assert.deepEqual(stopHook({ ...basePayload, error: 'network timeout' }, projects, { policyPath: f.policyPath, nowMs: BASE_NOW }), {});

  // Active AGY background tasks (fullyIdle=false) never trigger.
  assert.deepEqual(stopHook({ ...basePayload, fullyIdle: false }, projects, { policyPath: f.policyPath, nowMs: BASE_NOW }), {});

  // Active Codex job in ANOTHER conversation does NOT mask a false start in CONV_A.
  f.writeActiveCodexJob('bbbbbbbbbbbbbbbbbbbbbbbb', CONV_B, 'running');
  const otherConv = evaluateStopGuard(basePayload, projects, { agy_guard: {} }, { policyPath: f.policyPath, stopGuardStateFile: path.join(f.data, 'stop-other.json'), nowMs: BASE_NOW });
  assert.equal(otherConv.decision, 'continue');

  // Active Codex job in THIS conversation (CONV_A) bypasses pullback immediately.
  f.writeActiveCodexJob('aaaaaaaaaaaaaaaaaaaaaaaa', CONV_A, 'running');
  const sameConv = evaluateStopGuard(basePayload, projects, { agy_guard: {} }, { policyPath: f.policyPath, stopGuardStateFile: path.join(f.data, 'stop-same.json'), nowMs: BASE_NOW });
  assert.deepEqual(sameConv, {});

  // Clean up active job and verify tripped AGY loop guard also bypasses pullback.
  fs.rmSync(path.join(f.data, 'active-tasks'), { recursive: true, force: true });
  const guardFile = path.join(f.data, 'agy-guard-state.json');
  saveAtomic(guardFile, {
    schema: 1,
    conversations: { [CONV_A]: { tripped: true, trip_reason: 'same_error_loop' } }
  });
  const tripped = evaluateStopGuard(basePayload, projects, { agy_guard: {} }, { policyPath: f.policyPath, guardStateFile: guardFile, stopGuardStateFile: path.join(f.data, 'stop-tripped.json'), nowMs: BASE_NOW });
  assert.deepEqual(tripped, {});

  // Explicitly disabling stop_guard_enabled via policy bypasses pullback.
  const disabled = evaluateStopGuard(basePayload, projects, { agy_guard: { stop_guard_enabled: false } }, { policyPath: f.policyPath, stopGuardStateFile: path.join(f.data, 'stop-disabled.json'), nowMs: BASE_NOW });
  assert.deepEqual(disabled, {});
});

test('notifier --stop-hook CLI works end-to-end and fails open on malformed input', t => {
  const f = makeFixture(t);
  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '修缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: '现在开始读取相关源码并实施修复。' }
  ]);
  const mcpPath = path.join(f.root, 'mcp_config.json');
  fs.writeFileSync(mcpPath, JSON.stringify({
    mcpServers: {
      'codex-executor': {
        command: process.execPath,
        env: {
          CODEX_EXECUTOR_PROJECT: f.project,
          CODEX_EXECUTOR_DATA: f.data,
          CODEX_EXECUTOR_ENTRY: process.execPath,
          CODEX_EXECUTOR_PROJECTS: JSON.stringify([{ project: f.project, data: f.data }])
        }
      }
    }
  }), 'utf8');

  const notifier = path.resolve(__dirname, '../src/notifier.cjs');
  const payload = {
    conversationId: CONV_A,
    workspacePaths: [f.project],
    transcriptPath: f.transcriptPath,
    lastUserInput: '修缺陷',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  };
  const r1 = spawnSync(process.execPath, [notifier, '--stop-hook', '--config', mcpPath], { input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).decision, 'continue');

  // Malformed JSON fails open with {}.
  const r2 = spawnSync(process.execPath, [notifier, '--stop-hook', '--config', mcpPath], { input: '{not-json', encoding: 'utf8', windowsHide: true });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(r2.stdout), {});
});

test('review_revise notification explicitly instructs same-turn tool calls to avoid silent stalls', () => {
  const handoff = { kind: 'review_revise', reason: '发现选页缺陷', evidence: ['company_concept_archive.py'], suggested_changes: '补齐 required_pages', requires_user_decision: false };
  const job = {
    job_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    status: 'review_revise',
    conversation_id: CONV_A,
    topic_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    topic: '归档审核',
    created_at: new Date(BASE_NOW).toISOString(),
    handoff,
    plan_review: { status: 'revise_required' }
  };
  const message = eventMessage(job, { schema: 2, kind: 'terminal', status: 'review_revise', handoff, created_at: new Date(BASE_NOW).toISOString() });
  assert.match(message, /先反馈，再排查/);
  assert.match(message, /同一轮.*同步发起工具调用|同一轮响应内同步发出实际工具调用/);
});

test('stopHook records bounded diagnostic recent_checks ring buffer in stop-guard-state.json', t => {
  const { loadStopGuardState } = require('../src/stop-guard.cjs');
  const f = makeFixture(t);
  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '查一下状态' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: '已完成核查，无异常。' }
  ]);
  const projects = [{ project: f.project, data: f.data }];
  const stateFile = path.join(f.data, 'stop-guard-diag.json');
  for (let i = 0; i < 35; i++) {
    const res = stopHook({
      conversationId: CONV_A,
      workspacePaths: [f.project],
      transcriptPath: f.transcriptPath,
      lastUserInput: `turn-${i}`,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false
    }, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW + i * 1000 });
    assert.deepEqual(res, {});
  }
  const st = loadStopGuardState(stateFile);
  assert.equal(st.recent_checks.length, 30);
  assert.equal(st.recent_checks.at(-1).decision, 'allow');
  assert.equal(st.recent_checks.at(-1).reason, 'no_action_promise');
  assert.equal(st.recent_checks.at(-1).has_transcript, true);
  assert.equal(st.recent_checks.at(-1).has_content, true);
});

test('detectPrematureActionPromise ignores historical conditional user-wait false positives', () => {
  const historicalFalsePositives = [
    '- 先用少量只读二分探测找出 2019-01-28 之后从哪天起不再返回 1020，然后从恢复日起续采到 2026-12-15。\n你确认按这个顺序继续跑的话，我立刻启动后台低优先级续采。',
    '- 我已在任务清单中登记为待回读参考件；你在本地点击下载保存或贴给我新路径后，我立即回读剖析并细化展示层组件方案。',
    '验完立刻接下一阶段任务。\n当前已暂停在方案确认节点，等您定一下走 A 还是 B，我立刻推进。'
  ];
  for (const text of historicalFalsePositives) {
    assert.equal(detectPrematureActionPromise(text).matched, false, `unexpected promise match: ${text}`);
    assert.equal(detectFalseInProgressClaim(text).matched, false, `unexpected false-bg match: ${text}`);
  }
});

test('detectFalseInProgressClaim catches real idle hallucinations, exempts detached servers, and stopHook resets per wakeup', t => {
  // Real incident L2937 & L648 must be caught.
  const l2937 = '已核实完成修复。\n现在已在后台同步运行单元测试与两项全量回归重跑，完成后自动校验门禁并续接原审核会话复审。';
  const l648 = '- **受阻操作已暂停**：保持当前任务停在待审。\n- **下一步**：正在进入规划模式（`enter_plan_mode`），按上述 P0/P1/P2 审计意见制定完整修订方案，随后先跑合成反例与小切片快检，再全量重算并重交独立复核。';
  assert.equal(detectFalseInProgressClaim(l2937).matched, true);
  assert.equal(detectFalseInProgressClaim(l648).matched, true);
  assert.equal(detectFalseInProgressClaim("The batch rerun is now running in the background; I'll report back when done.").matched, true);

  // Detached long-running servers / dev servers MUST be exempt.
  const serverReplies = [
    '后端开发服务器已在后台启动（localhost:8000），你可以直接访问预览。',
    '后端 API 服务已在端口 8000 启动，监听正常。',
    '本地 Web 服务器（127.0.0.1:5173）正在后台运行，请打开浏览器查看。'
  ];
  for (const text of serverReplies) {
    assert.equal(detectFalseInProgressClaim(text).matched, false, `unexpected server match: ${text}`);
    assert.equal(detectFalseInProgressClaim(text).reason, 'long_running_service_exempt');
  }

  // Already-completed replies must never match.
  assert.equal(detectFalseInProgressClaim('全部单元测试与重跑已全部完成，门禁全部通过。').matched, false);

  const f = makeFixture(t);
  const projects = [{ project: f.project, data: f.data }];
  const stateFile = path.join(f.data, 'stop-guard-false-bg.json');

  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '直接都开始跑吧' },
    { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file' }] },
    { step_index: 2, type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=2026-06-01T09:50:00Z sender=bg/task-1 finished' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: l2937 }
  ]);

  const basePayload = {
    conversationId: CONV_A,
    workspacePaths: [f.project],
    transcriptPath: f.transcriptPath,
    lastUserInput: '直接都开始跑吧',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  };

  // fullyIdle=false or undefined must NOT trigger false-background check.
  assert.deepEqual(stopHook({ ...basePayload, fullyIdle: false }, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW }), {});
  assert.deepEqual(stopHook({ ...basePayload, fullyIdle: undefined }, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW }), {});

  // fullyIdle=true with no active Codex job triggers pullback instructing manage_task(Action="list").
  const pulled1 = stopHook(basePayload, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW });
  assert.equal(pulled1.decision, 'continue');
  assert.match(pulled1.reason, /manage_task\(Action="list"\)/);

  // Same wakeup stays capped at 1 pullback.
  const capped = stopHook(basePayload, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW + 1000 });
  assert.deepEqual(capped, {});

  // Active Codex job in this conversation suppresses false-background pullback.
  f.writeActiveCodexJob('cccccccccccccccccccccccc', CONV_A, 'running');
  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '直接都开始跑吧' },
    { step_index: 10, type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=2026-06-01T09:55:00Z sender=bg/task-2 finished' },
    { step_index: 11, type: 'PLANNER_RESPONSE', content: l2937 }
  ]);
  const withCodex = stopHook(basePayload, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW + 2000 });
  assert.deepEqual(withCodex, {});

  // Once Codex finishes, a new wakeup step gets a fresh single pullback budget.
  fs.rmSync(path.join(f.data, 'active-tasks'), { recursive: true, force: true });
  const pulled2 = stopHook(basePayload, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW + 3000 });
  assert.equal(pulled2.decision, 'continue');
  assert.match(pulled2.reason, /manage_task\(Action="list"\)/);

  // Stop hook injected messages do NOT count as a new wakeup.
  f.writeTranscript([
    { step_index: 0, type: 'USER_INPUT', content: '直接都开始跑吧' },
    { step_index: 10, type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=2026-06-01T09:55:00Z sender=bg/task-2 finished' },
    { step_index: 11, type: 'PLANNER_RESPONSE', content: l2937 },
    { step_index: 12, type: 'SYSTEM_MESSAGE', content: 'Stop hook blocked termination: [Message] timestamp=2026-06-01T09:56:00Z' },
    { step_index: 13, type: 'PLANNER_RESPONSE', content: l2937 }
  ]);
  const hookMsgCapped = stopHook(basePayload, projects, { policyPath: f.policyPath, stopGuardStateFile: stateFile, nowMs: BASE_NOW + 4000 });
  assert.deepEqual(hookMsgCapped, {});

  // P1-2: "为你/给你...后，我立刻..." must NOT be masked as conditional_proposal.
  assert.equal(detectPrematureActionPromise('已为你修复完后，我立刻执行全量重跑。').matched, true);
  assert.equal(detectPrematureActionPromise('给你同步好后，我马上启动核查。').matched, true);

  // P1-3: finite batch/migration/validation tasks mentioning API/MySQL must NOT be exempted as servers.
  assert.equal(detectFalseInProgressClaim('现在正在后台执行 API 接口校验与修复。').matched, true);
  assert.equal(detectFalseInProgressClaim('现在已在后台运行 MySQL 数据迁移，完成后自动汇报。').matched, true);

  // P2-2 & P2-3: tight pause span, completed final clause, prefixed in-progress, and multi-word EN waiting.
  assert.equal(detectPrematureActionPromise('已暂停旧进程，下一步我继续确认日志。').matched, false);
  assert.equal(detectFalseInProgressClaim('已暂停旧进程，下一步我继续确认日志。').matched, false);
  assert.equal(detectFalseInProgressClaim('之前已经在后台重新启动单元测试，完成后发现报错，现已修复并全部通过。').matched, false);
  assert.equal(detectFalseInProgressClaim('之前已经在后台重新启动单元测试，完成后发现报错，现已修复并全部通过。').reason, 'already_completed');
  assert.equal(detectFalseInProgressClaim('下一步：当前正在执行校验。').matched, true);
  assert.equal(detectFalseInProgressClaim('Waiting for the background review to finish.').matched, true);
  assert.equal(detectFalseInProgressClaim('Waiting for the unit tests to finish.').matched, true);
});
