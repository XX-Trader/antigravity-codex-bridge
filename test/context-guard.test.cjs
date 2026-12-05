'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  inspectConversationContext,
  evaluateContextGuard,
  checkContextStrictWriteBlock
} = require('../src/context-guard.cjs');
const { contextHook, bindOrigin } = require('../src/router.cjs');
const { saveAtomic } = require('../src/routing-policy.cjs');

const CONV_A = 'aaaa1111-1111-1111-1111-111111111111';
const BASE_NOW = 1780308000000;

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
