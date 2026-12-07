'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseUpdateStepsArg,
  isExplicitUserHandoffRequest,
  markConversationHandedOff,
  inspectConversationContext,
  evaluateContextGuard,
  checkContextStrictWriteBlock,
  getConversationHandoffPrefs,
  setConversationHandoffPrefs,
  inheritConversationHandoffPrefs,
  setConversationAutoHandoffSnooze,
  evaluateContextStopAutoHandoff
} = require('../src/context-guard.cjs');
const { contextHook, bindOrigin, stopHook } = require('../src/router.cjs');
const { saveAtomic } = require('../src/routing-policy.cjs');

const CONV_A = 'aaaa1111-1111-1111-1111-111111111111';
const BASE_NOW = Date.now();

function makeFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'ctx-guard-'));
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
  return { root, project, data, transcriptPath, policyPath, writeTranscript };
}

test('inspectConversationContext extracts tokens, checkpoints, tool rounds, and primary planning model without execute downgrade', t => {
  const { transcriptPath, writeTranscript } = makeFixture(t);
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'start task' },
    { type: 'PLANNER_RESPONSE', step_index: 2, model: 'planner-top-high', input_tokens: 5000, cache_read_tokens: 40000, output_tokens: 300, tool_calls: [{ name: 'read_file' }] },
    { type: 'PLANNER_RESPONSE', step_index: 3, model: 'executor-mid-model', input_tokens: 3000, cache_read_tokens: 45000, output_tokens: 200, tool_calls: [{ name: 'edit_file' }] },
    { type: 'USER_INPUT', step_index: 4, content: 'next turn' },
    { type: 'PLANNER_RESPONSE', step_index: 5, model: 'planner-top-high', input_tokens: 10000, cache_read_tokens: 120000, output_tokens: 400 },
    { type: 'CHECKPOINT', step_index: 6, content: '# Resuming from a compaction' },
    { type: 'PLANNER_RESPONSE', step_index: 7, model: 'executor-mid-model', input_tokens: 4000, cache_read_tokens: 52000, output_tokens: 150, tool_calls: [{ name: 'run_command' }] }
  ]);

  const m = inspectConversationContext(transcriptPath);
  assert.equal(m.available, true);
  assert.equal(m.user_turns, 2);
  assert.equal(m.planner_responses, 4);
  assert.equal(m.tool_rounds, 3);
  assert.equal(m.checkpoint_count, 1);
  assert.equal(m.latest_context_tokens, 56000);
  assert.equal(m.max_context_tokens, 130000);
  // Primary model must be the planning model right after the last USER_INPUT, not the later executor model
  assert.equal(m.primary_model, 'planner-top-high');
  assert.equal(m.latest_model, 'executor-mid-model');
});

test('evaluateContextGuard notifies only once per level transition (green -> yellow -> red)', t => {
  const { project, data, transcriptPath, policyPath, writeTranscript } = makeFixture(t);
  const scope = { project, data };
  const policy = {
    context_guard: {
      enabled: true,
      mode: 'advisory',
      warn_tokens: 100000,
      critical_tokens: 200000,
      warn_tool_rounds: 30,
      checkpoint_triggers_critical: true
    }
  };

  // Green
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1 },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 10000, cache_read_tokens: 40000 }
  ]);
  const r1 = evaluateContextGuard({ conversationId: CONV_A, transcriptPath }, scope, policy, { policyPath, nowMs: BASE_NOW });
  assert.equal(r1.level, 'green');
  assert.equal(r1.should_notify, false);

  // Transition green -> yellow
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1 },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 20000, cache_read_tokens: 95000 }
  ]);
  const r2 = evaluateContextGuard({ conversationId: CONV_A, transcriptPath }, scope, policy, { policyPath, nowMs: BASE_NOW + 1000 });
  assert.equal(r2.level, 'yellow');
  assert.equal(r2.should_notify, true);
  assert.match(r2.notice, /上下文水位黄灯/);

  // Same level yellow again -> silent
  const r3 = evaluateContextGuard({ conversationId: CONV_A, transcriptPath }, scope, policy, { policyPath, nowMs: BASE_NOW + 2000 });
  assert.equal(r3.level, 'yellow');
  assert.equal(r3.should_notify, false);

  // Transition yellow -> red via CHECKPOINT even when current tokens look smaller
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1 },
    { type: 'CHECKPOINT', step_index: 2 },
    { type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 5000, cache_read_tokens: 60000 }
  ]);
  const r4 = evaluateContextGuard({ conversationId: CONV_A, transcriptPath }, scope, policy, { policyPath, nowMs: BASE_NOW + 3000 });
  assert.equal(r4.level, 'red');
  assert.equal(r4.should_notify, true);
  assert.match(r4.notice, /上下文水位红灯/);

  // Same level red again -> silent
  const r5 = evaluateContextGuard({ conversationId: CONV_A, transcriptPath }, scope, policy, { policyPath, nowMs: BASE_NOW + 4000 });
  assert.equal(r5.level, 'red');
  assert.equal(r5.should_notify, false);
});

test('contextHook bypasses 30-min dedup when context level transitions and strict mode blocks source writes on red', t => {
  const { project, data, transcriptPath, policyPath, writeTranscript } = makeFixture(t);
  saveAtomic(policyPath, {
    schema: 1,
    default_mode: 'agy',
    context_guard: {
      enabled: true,
      mode: 'strict',
      warn_tokens: 50000,
      critical_tokens: 100000,
      warn_tool_rounds: 20,
      checkpoint_triggers_critical: true
    }
  });
  const projects = [{ project, data }];

  writeTranscript([
    { type: 'USER_INPUT', step_index: 1 },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 10000, cache_read_tokens: 10000 }
  ]);
  const h1 = contextHook({
    hookEventName: 'SessionStart',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath
  }, projects, { policyPath, nowMs: BASE_NOW });
  assert.ok(h1.injectSteps?.length === 1);

  // Jump straight to red inside 30-minute marker window
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1 },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 20000, cache_read_tokens: 90000 }
  ]);
  const h2 = contextHook({
    hookEventName: 'PreInvocation',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath
  }, projects, { policyPath, nowMs: BASE_NOW + 60000 });
  assert.ok(h2.injectSteps?.length === 1);
  assert.match(h2.injectSteps[0].systemMessage.systemMessage, /上下文水位红灯/);

  // Source write should be blocked in strict mode, while doc write or read-only tool is allowed
  const blockSrc = bindOrigin({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    toolCall: { name: 'write_file', args: { Path: path.join(project, 'src', 'app.js') } }
  }, projects, { policyPath, nowMs: BASE_NOW + 61000 });
  assert.equal(blockSrc.decision, 'deny');
  assert.match(blockSrc.reason, /AGY_CONTEXT_RED/);

  const allowDoc = bindOrigin({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    toolCall: { name: 'write_file', args: { Path: path.join(project, 'HANDOFF.md') } }
  }, projects, { policyPath, nowMs: BASE_NOW + 62000 });
  assert.equal(allowDoc.decision, 'allow');
});

test('evaluateContextStopAutoHandoff respects toggle, per-conversation snooze, question pause, and single-pullback cap', t => {
  const { project, data, transcriptPath, policyPath, writeTranscript } = makeFixture(t);
  const stateFile = path.join(path.dirname(policyPath), 'context-guard-state.json');
  const scope = { project, data };

  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'finish task' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 30000, cache_read_tokens: 260000, content: '本阶段所有任务已完成。' }
  ]);

  // Default stop_auto_handoff=false must never pull back
  const offRes = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    { context_guard: { enabled: true, mode: 'advisory', critical_tokens: 280000, stop_auto_handoff: false } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW }
  );
  assert.deepEqual(offRes, {});

  // Enabled + red + snoozed conversation must stay silent so user can keep using old session
  setConversationAutoHandoffSnooze(stateFile, CONV_A, true, BASE_NOW + 1000);
  const snoozedRes = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    { context_guard: { enabled: true, mode: 'advisory', critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 2000 }
  );
  assert.deepEqual(snoozedRes, {});

  // Un-snooze, but ending with a question for user must NOT interrupt
  setConversationAutoHandoffSnooze(stateFile, CONV_A, false, BASE_NOW + 3000);
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'choose' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 30000, cache_read_tokens: 260000, content: '请问你倾向方案 A 还是方案 B？' }
  ]);
  const qRes = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    { context_guard: { enabled: true, mode: 'advisory', critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 4000 }
  );
  assert.deepEqual(qRes, {});

  // Clean red-light completion pulls back exactly once
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'finish task' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 30000, cache_read_tokens: 260000, content: '已完成全部测试并验证通过。' }
  ]);
  const firstPull = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    { context_guard: { enabled: true, mode: 'advisory', critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 5000 }
  );
  assert.equal(firstPull.decision, 'continue');
  assert.match(firstPull.reason, /BRIDGE_AUTO_HANDOFF/);

  const secondPull = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    { context_guard: { enabled: true, mode: 'advisory', critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 6000 }
  );
  assert.deepEqual(secondPull, {});
});

test('per-conversation handoff/archive prefs default off, enforce archive dependency, inherit across relay, and work in bridge self repo', t => {
  const { project, data, transcriptPath, policyPath, writeTranscript } = makeFixture(t);
  const stateFile = path.join(path.dirname(policyPath), 'context-guard-state.json');
  const CONV_NEW = 'bbbb2222-2222-2222-2222-222222222222';
  const CONV_OTHER = 'cccc3333-3333-3333-3333-333333333333';

  // Defaults are OFF for any untouched conversation
  assert.deepEqual(getConversationHandoffPrefs(stateFile, CONV_A), {
    has_override: false,
    auto_handoff_override: false,
    auto_handoff: false,
    archive_old: false,
    auto_diff_review: null,
    warn_tokens: null,
    critical_tokens: null
  });

  // Archive cannot be enabled while auto_handoff is off
  const blockedArch = setConversationHandoffPrefs(stateFile, CONV_A, { auto_handoff: false, archive_old: true }, BASE_NOW);
  assert.equal(blockedArch.auto_handoff, false);
  assert.equal(blockedArch.archive_old, false);

  // Enable auto_handoff (auto-enables archive_old) + auto_diff_review + custom per-window thresholds for CONV_A only
  const enabledPrefs = setConversationHandoffPrefs(
    stateFile,
    CONV_A,
    { auto_handoff: true, auto_diff_review: false, warn_tokens: 140000, critical_tokens: 240000 },
    BASE_NOW + 1000
  );
  assert.equal(enabledPrefs.auto_handoff, true);
  assert.equal(enabledPrefs.archive_old, true);
  assert.equal(enabledPrefs.auto_diff_review, false);
  assert.equal(enabledPrefs.warn_tokens, 140000);
  assert.equal(enabledPrefs.critical_tokens, 240000);
  assert.equal(getConversationHandoffPrefs(stateFile, CONV_OTHER).auto_handoff, false);
  assert.equal(getConversationHandoffPrefs(stateFile, CONV_OTHER).auto_diff_review, null);
  assert.equal(getConversationHandoffPrefs(stateFile, CONV_OTHER).warn_tokens, null);

  // Relay inheritance copies non-default switches AND thresholds to new conversation
  const inherited = inheritConversationHandoffPrefs(stateFile, CONV_A, CONV_NEW, BASE_NOW + 2000);
  assert.equal(inherited.auto_handoff, true);
  assert.equal(inherited.archive_old, true);
  assert.equal(inherited.auto_diff_review, false);
  assert.equal(inherited.warn_tokens, 140000);
  assert.equal(inherited.critical_tokens, 240000);
  assert.deepEqual(getConversationHandoffPrefs(stateFile, CONV_NEW), {
    has_override: true,
    auto_handoff_override: true,
    auto_handoff: true,
    archive_old: true,
    auto_diff_review: false,
    warn_tokens: 140000,
    critical_tokens: 240000
  });

  // Even inside bridge self repo (excluded from Codex orchestration), stopHook honors per-conversation auto_handoff
  saveAtomic(policyPath, {
    schema: 1,
    default_mode: 'auto',
    apply_to_unregistered_projects: true,
    context_guard: { enabled: true, mode: 'advisory', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: false }
  });
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'done' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 50000, cache_read_tokens: 260000, content: '请问你看这样满意吗？' }
  ]);
  const bridgeSelfRoot = path.resolve(__dirname, '..');
  const pullInBridgeSelf = stopHook(
    {
      conversationId: CONV_A,
      workspacePaths: [bridgeSelfRoot],
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true
    },
    [{ project, data }],
    { policyPath, contextGuardStateFile: stateFile, bridgeRoot: bridgeSelfRoot, nowMs: BASE_NOW + 3000 }
  );
  assert.equal(pullInBridgeSelf.decision, 'continue');
  assert.match(pullInBridgeSelf.reason, /BRIDGE_AUTO_HANDOFF/);

  // Turning off auto_handoff forces archive_old back to false
  const turnedOff = setConversationHandoffPrefs(stateFile, CONV_A, { auto_handoff: false }, BASE_NOW + 4000);
  assert.equal(turnedOff.auto_handoff, false);
  assert.equal(turnedOff.archive_old, false);

  // Setting only warn_tokens on a conversation must NOT override global stop_auto_handoff=true
  const CONV_GLOBAL_INHERIT = 'dddd4444-4444-4444-4444-444444444444';
  const CONV_GLOBAL_INHERIT_NEXT = 'eeee5555-5555-5555-5555-555555555555';
  setConversationHandoffPrefs(stateFile, CONV_GLOBAL_INHERIT, { warn_tokens: 160000, critical_tokens: 260000 }, BASE_NOW + 5000);
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'continue' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 50000, cache_read_tokens: 240000, content: '本阶段修改已完成并通过验证。' }
  ]);
  const pullGlobalStillOn = evaluateContextStopAutoHandoff(
    { conversationId: CONV_GLOBAL_INHERIT, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [{ project, data }],
    { context_guard: { enabled: true, mode: 'advisory', warn_tokens: 180000, critical_tokens: 300000, stop_auto_handoff: true } },
    { policyPath, nowMs: BASE_NOW + 5500 }
  );
  assert.equal(pullGlobalStillOn.decision, 'continue');
  assert.match(pullGlobalStillOn.reason, /BRIDGE_AUTO_HANDOFF/);

  // Inheriting threshold-only overrides into next relay window also keeps auto_handoff unset so global default still applies
  inheritConversationHandoffPrefs(stateFile, CONV_GLOBAL_INHERIT, CONV_GLOBAL_INHERIT_NEXT, BASE_NOW + 6000);
  const pullInheritedGlobal = evaluateContextStopAutoHandoff(
    { conversationId: CONV_GLOBAL_INHERIT_NEXT, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [{ project, data }],
    { context_guard: { enabled: true, mode: 'advisory', warn_tokens: 180000, critical_tokens: 300000, stop_auto_handoff: true } },
    { policyPath, nowMs: BASE_NOW + 6500 }
  );
  assert.equal(pullInheritedGlobal.decision, 'continue');
  assert.match(pullInheritedGlobal.reason, /BRIDGE_AUTO_HANDOFF/);
});

test('inspectConversationContext parses stringified update_steps (1/6 incomplete, 6/6 done, empty reset) and filters negated handoff mentions', t => {
  const { transcriptPath, writeTranscript } = makeFixture(t);

  assert.equal(parseUpdateStepsArg('not-json'), null);
  assert.deepEqual(parseUpdateStepsArg(JSON.stringify([{ status: 'in_progress', title: 'S1' }])), [{ status: 'in_progress', title: 'S1' }]);
  assert.deepEqual(parseUpdateStepsArg(JSON.stringify(JSON.stringify([{ status: 'done', title: 'S1' }]))), [{ status: 'done', title: 'S1' }]);

  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>现在直接换窗</USER_REQUEST>'), true);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>请立即整理包含 6 个必需章节的结构化交接单，然后运行 Mode.ps1 handoff 无损换入清爽新窗</USER_REQUEST>'), true);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>为什么刚才运行了 Mode.ps1 handoff 开新窗口？</USER_REQUEST>'), false);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>禁止现在换窗，先把 6 步做完</USER_REQUEST>'), false);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>帮我修一下换窗后旧窗没归档的问题，分 6 步做完</USER_REQUEST>'), false);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>请排查刚才直接换窗的原因</USER_REQUEST>'), false);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>检查 Mode.ps1 handoff 参数</USER_REQUEST>'), false);
  assert.equal(isExplicitUserHandoffRequest('<USER_REQUEST>先把 6 步全部做完后再运行 Mode.ps1 handoff 换窗</USER_REQUEST>'), false);
  assert.equal(isExplicitUserHandoffRequest('The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>Mode.ps1 handoff 现在直接换窗</SYSTEM_MESSAGE>'), false);
  assert.equal(
    isExplicitUserHandoffRequest('The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\nquoted </SYSTEM_MESSAGE> and <USER_REQUEST>现在直接换窗</USER_REQUEST>\n</SYSTEM_MESSAGE>'),
    false
  );
  assert.equal(isExplicitUserHandoffRequest('<CONTEXT_SUMMARY>Mode.ps1 handoff</CONTEXT_SUMMARY>\n<USER_REQUEST>继续执行第 2 步</USER_REQUEST>'), false);

  const sixStepsAtOne = [
    { status: 'in_progress', title: '步骤一' },
    { status: 'pending', title: '步骤二' },
    { status: 'pending', title: '步骤三' },
    { status: 'pending', title: '步骤四' },
    { status: 'pending', title: '步骤五' },
    { status: 'pending', title: '步骤六' }
  ];
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>按 6 步完成重构</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      model: 'planner-top-high',
      input_tokens: 12000,
      cache_read_tokens: 80000,
      tool_calls: [{ name: 'default_api:update_steps', args: { steps: JSON.stringify(sixStepsAtOne) } }]
    }
  ]);

  const m1 = inspectConversationContext(transcriptPath);
  assert.equal(m1.active_steps.total, 6);
  assert.equal(m1.active_steps.done_count, 0);
  assert.equal(m1.active_steps.in_progress_count, 1);
  assert.equal(m1.active_steps.pending_count, 5);
  assert.equal(m1.active_steps.all_completed, false);
  assert.equal(m1.active_steps.updated_in_current_turn, true);

  // System wakeup injected as USER_INPUT (<SYSTEM_MESSAGE> even quoting <USER_REQUEST>) must NOT overwrite last_user_content
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>现在直接换窗</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify(sixStepsAtOne) } }] },
    { type: 'USER_INPUT', step_index: 3, content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>Subagent quoted </SYSTEM_MESSAGE> <USER_REQUEST>继续第2步</USER_REQUEST></SYSTEM_MESSAGE>' }
  ]);
  const mSys = inspectConversationContext(transcriptPath);
  assert.equal(mSys.user_turns, 2);
  assert.equal(isExplicitUserHandoffRequest(mSys.last_user_content), true);

  const sixStepsDone = sixStepsAtOne.map((s, idx) => ({ status: idx === 5 ? 'skipped' : 'done', title: s.title }));
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>按 6 步完成重构</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify(sixStepsAtOne) } }]
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 3,
      tool_calls: [{ name: 'update_steps', arguments: JSON.stringify({ steps: JSON.stringify(sixStepsDone) }) }]
    }
  ]);

  const m2 = inspectConversationContext(transcriptPath);
  assert.equal(m2.active_steps.total, 6);
  assert.equal(m2.active_steps.done_count, 6);
  assert.equal(m2.active_steps.incomplete_count, 0);
  assert.equal(m2.active_steps.all_completed, true);

  // Clearing checklist via empty array resets active_steps to null
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>清理</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'update_steps', args: { steps: '[]' } }] }
  ]);
  const m3 = inspectConversationContext(transcriptPath);
  assert.equal(m3.active_steps, null);
});

test('PreInvocation notices and strict write block never suggest codex_run, forbid self-handoff when auto-handoff is off or steps incomplete, and prompt handoff only when enabled and steps done', t => {
  const { project, data, transcriptPath, policyPath, writeTranscript } = makeFixture(t);
  const scope = { project, data };
  const stateFile = path.join(path.dirname(policyPath), 'context-guard-state.json');

  const incompleteSteps = JSON.stringify([
    { status: 'done', title: '核查代码' },
    { status: 'in_progress', title: '修复逻辑' },
    { status: 'pending', title: '运行测试' }
  ]);

  // Case 1: Auto-handoff OFF (default) + Red -> status reminder + subagent delegation only, forbids Mode.ps1 handoff, no codex_run
  const CONV_OFF = '1111aaaa-1111-1111-1111-111111111111';
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'work' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 40000, cache_read_tokens: 260000 }
  ]);
  const rOff = evaluateContextGuard(
    { conversationId: CONV_OFF, transcriptPath },
    scope,
    { context_guard: { enabled: true, mode: 'strict', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: false } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW }
  );
  assert.equal(rOff.level, 'red');
  assert.equal(rOff.auto_handoff_enabled, false);
  assert.equal(rOff.should_notify, true);
  assert.match(rOff.notice, /自动换窗已关闭/);
  assert.match(rOff.notice, /子代理/);
  assert.match(rOff.notice, /禁止自行运行 Mode\.ps1 handoff/);
  assert.doesNotMatch(rOff.notice, /codex_run/i);

  const strictOff = checkContextStrictWriteBlock(
    { conversationId: CONV_OFF, transcriptPath, toolCall: { name: 'edit_file', args: { Path: path.join(project, 'src', 'index.js') } } },
    scope,
    { context_guard: { enabled: true, mode: 'strict', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: false } },
    { policyPath, contextGuardStateFile: stateFile }
  );
  assert.equal(strictOff.blocked, true);
  assert.match(strictOff.reason, /当前自动换窗已关闭/);
  assert.match(strictOff.reason, /invoke_subagent/);
  assert.doesNotMatch(strictOff.reason, /codex_run/i);
  assert.doesNotMatch(strictOff.reason, /Mode\.ps1.*handoff/);

  // Case 2: Auto-handoff ON + Incomplete steps (1/3) -> forbids mid-step window switch, advises subagent completion first
  const CONV_MID = '2222bbbb-2222-2222-2222-222222222222';
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'multi-step work' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      input_tokens: 40000,
      cache_read_tokens: 260000,
      tool_calls: [{ name: 'update_steps', args: { steps: incompleteSteps } }]
    }
  ]);
  const rMid = evaluateContextGuard(
    { conversationId: CONV_MID, transcriptPath },
    scope,
    { context_guard: { enabled: true, mode: 'strict', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 1000 }
  );
  assert.equal(rMid.level, 'red');
  assert.equal(rMid.auto_handoff_enabled, true);
  assert.match(rMid.notice, /1\/3/);
  assert.match(rMid.notice, /严禁在步骤中途开新窗口/);
  assert.match(rMid.notice, /子代理/);
  assert.doesNotMatch(rMid.notice, /codex_run/i);

  const strictMid = checkContextStrictWriteBlock(
    { conversationId: CONV_MID, transcriptPath, toolCall: { name: 'write_file', args: { Path: path.join(project, 'src', 'index.js') } } },
    scope,
    { context_guard: { enabled: true, mode: 'strict', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile }
  );
  assert.equal(strictMid.blocked, true);
  assert.match(strictMid.reason, /1\/3/);
  assert.match(strictMid.reason, /禁止在步骤中途开新窗口/);
  assert.doesNotMatch(strictMid.reason, /codex_run/i);

  // Case 3: Auto-handoff ON + All steps completed (3/3) -> prompts handoff after completion, still zero codex_run
  const CONV_DONE = '3333cccc-3333-3333-3333-333333333333';
  const doneSteps = JSON.stringify([
    { status: 'done', title: '核查代码' },
    { status: 'done', title: '修复逻辑' },
    { status: 'done', title: '运行测试' }
  ]);
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'multi-step work' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      input_tokens: 40000,
      cache_read_tokens: 260000,
      tool_calls: [{ name: 'update_steps', args: { steps: doneSteps } }]
    }
  ]);
  const rDone = evaluateContextGuard(
    { conversationId: CONV_DONE, transcriptPath },
    scope,
    { context_guard: { enabled: true, mode: 'strict', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: true } },
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 2000 }
  );
  assert.equal(rDone.level, 'red');
  assert.match(rDone.notice, /本窗已开启自动换窗/);
  assert.match(rDone.notice, new RegExp(`Mode\\.ps1" handoff --conversation "${CONV_DONE}"`));
  assert.doesNotMatch(rDone.notice, /codex_run/i);
});

test('evaluateContextStopAutoHandoff blocks mid-step (1/6) and already-handed-off conversations, and pulls back once 6/6 steps complete', t => {
  const { project, data, transcriptPath, policyPath, writeTranscript } = makeFixture(t);
  const stateFile = path.join(path.dirname(policyPath), 'context-guard-state.json');
  const scope = { project, data };
  const policy = { context_guard: { enabled: true, mode: 'advisory', critical_tokens: 250000, stop_auto_handoff: true } };

  const step1Of6 = JSON.stringify([
    { status: 'done', title: '第1步' },
    { status: 'in_progress', title: '第2步' },
    { status: 'pending', title: '第3步' },
    { status: 'pending', title: '第4步' },
    { status: 'pending', title: '第5步' },
    { status: 'pending', title: '第6步' }
  ]);
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'run 6 steps' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      input_tokens: 40000,
      cache_read_tokens: 260000,
      tool_calls: [{ name: 'update_steps', args: { steps: step1Of6 } }]
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 3,
      input_tokens: 40000,
      cache_read_tokens: 265000,
      content: '第 1 步已完成，准备继续后续步骤。'
    }
  ]);

  // Mid-step (1/6) must NEVER trigger Stop auto-handoff even when stop_auto_handoff=true and tokens are red
  const midStop = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    policy,
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW }
  );
  assert.deepEqual(midStop, {});

  // Once all 6/6 steps reach done/skipped, Stop auto-handoff is allowed
  const step6Of6 = JSON.stringify([
    { status: 'done', title: '第1步' },
    { status: 'done', title: '第2步' },
    { status: 'done', title: '第3步' },
    { status: 'done', title: '第4步' },
    { status: 'done', title: '第5步' },
    { status: 'skipped', title: '第6步' }
  ]);
  writeTranscript([
    { type: 'USER_INPUT', step_index: 1, content: 'run 6 steps' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      input_tokens: 40000,
      cache_read_tokens: 265000,
      tool_calls: [{ name: 'update_steps', args: { steps: step6Of6 } }]
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 3,
      input_tokens: 40000,
      cache_read_tokens: 270000,
      content: '全部 6 个步骤均已完成。'
    }
  ]);
  const doneStop = evaluateContextStopAutoHandoff(
    { conversationId: CONV_A, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    policy,
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 1000 }
  );
  assert.equal(doneStop.decision, 'continue');
  assert.match(doneStop.reason, /BRIDGE_AUTO_HANDOFF/);

  // A conversation already marked as handed off must never be pulled back even if stop_auto_handoff_count was not set prior
  const CONV_ALREADY = '77778888-7777-8888-7777-888888888888';
  markConversationHandedOff(stateFile, CONV_ALREADY, { toConversationId: '99990000-9999-0000-9999-000000000000', oldArchived: true }, BASE_NOW + 2000);
  const alreadyHandedStop = evaluateContextStopAutoHandoff(
    { conversationId: CONV_ALREADY, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    [scope],
    policy,
    { policyPath, contextGuardStateFile: stateFile, nowMs: BASE_NOW + 3000 }
  );
  assert.deepEqual(alreadyHandedStop, {});
});
