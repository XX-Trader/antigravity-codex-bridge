'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeMode,
  defaultPolicy,
  loadRoutingPolicy,
  saveRoutingPolicy,
  resolveProjectPolicy,
  evaluateCodexPacing,
  evaluateCodexSprintState,
  reconcileCodexSprintState,
  evaluateCodexConcurrencyGate,
  evaluateAgyPacing,
  scanAgyTranscriptUsage,
  runExternalAgyProbe,
  decideRoute,
  evaluateSubagentCall,
  isAgyQuotaError,
  writeQuotaCache
} = require('../src/routing-policy.cjs');
const { bindOrigin, contextHook, postToolHook, hookMatcher, ProjectRouter } = require('../src/router.cjs');
const { Broker, dispatch, save } = require('../src/server.cjs');
const { run: runModeCli } = require('../scripts/mode.cjs');
const { defaultGuardStatePath, loadGuardState, recordToolOutcome, readGuardQuotaCooldown } = require('../src/agy-guard.cjs');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EPOCH_ZERO_ISO = new Date(0).toISOString(); // Upstream sentinel for unactivated window
const anchorNowMs = () => Math.floor(Date.now() / 1000) * 1000;
const relIso = (baseMs, offsetMs = 0) => new Date(baseMs + offsetMs).toISOString();
const relSec = (baseMs, offsetMs = 0) => Math.floor((baseMs + offsetMs) / 1000);

function fixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'routing-'));
  const project = path.join(root, 'proj-general');
  const quantProject = path.join(root, 'proj-quant');
  const data = path.join(root, 'runtime', 'general');
  const quantData = path.join(root, 'runtime', 'quant');
  for (const dir of [project, quantProject, data, quantData]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return { root, project, quantProject, data, quantData, policyPath: path.join(root, 'runtime', 'routing-policy.json') };
}

test('mode normalization accepts auto/hybrid/balanced, agy/AGY/Agy/antigravity and codex', () => {
  for (const v of [undefined, '', 'auto', 'AUTO', 'hybrid', 'balanced']) assert.equal(normalizeMode(v), 'auto');
  for (const v of ['agy', 'AGY', 'Agy', 'antigravity', '  AGY  ']) assert.equal(normalizeMode(v), 'agy');
  assert.equal(normalizeMode('codex'), 'codex');
  assert.equal(normalizeMode('CODEX'), 'codex');
  assert.throws(() => normalizeMode('unknown'), /Unsupported execution mode/);
});

test('Codex 5-day proportional pacing (over 7-day API window) classifies all five bands accurately without faking missing data', () => {
  const now = anchorNowMs();
  const windowMins = 10080; // 7 days = 168h API reset window; default plan_days = 5 days (120h)
  const makeReply = (usedPercent, hoursRemaining, extra = {}) => ({
    ordinaryUsageAllowed: extra.ordinaryUsageAllowed ?? true,
    rateLimits: {
      planType: 'pro',
      primary: { usedPercent, windowDurationMins: windowMins, resetsAt: relSec(now, hoursRemaining * HOUR_MS) },
      credits: { hasCredits: true, unlimited: false, balance: '100' },
      spendControlReached: extra.spendControlReached ?? false,
      rateLimitReachedType: extra.rateLimitReachedType ?? null
    },
    rateLimitResetCredits: { availableCount: 1, credits: [{ expiresAt: relSec(now, 10 * DAY_MS) }] }
  });

  // 108h remaining of 168h => elapsed 60h => 50% of the 5-day (120h) plan window
  const behind = evaluateCodexPacing(makeReply(35, 108), undefined, now);
  assert.equal(behind.available, true);
  assert.equal(behind.plan_days, 5);
  assert.equal(behind.elapsed_percent, 50);
  assert.equal(behind.window_elapsed_percent, 35.71);
  assert.equal(behind.pacing_delta, -15);
  assert.equal(behind.band, 'codex_priority');

  const onPace = evaluateCodexPacing(makeReply(52, 108), undefined, now);
  assert.equal(onPace.band, 'balanced');

  const ahead = evaluateCodexPacing(makeReply(87, 108), undefined, now);
  assert.equal(ahead.pacing_delta, 37);
  assert.equal(ahead.band, 'agy_priority');

  // After day 5 (e.g. 36h remaining => elapsed 132h >= 120h => 5-day target is 100%): 85% used => behind pace => prioritize Codex to finish remaining quota
  const postDay5 = evaluateCodexPacing(makeReply(85, 36), undefined, now);
  assert.equal(postDay5.elapsed_percent, 100);
  assert.equal(postDay5.pacing_delta, -15);
  assert.equal(postDay5.band, 'codex_priority');

  // Explicit 7-day override still works when configured
  const sevenDay = evaluateCodexPacing(makeReply(50, 84), { plan_days: 7 }, now);
  assert.equal(sevenDay.plan_days, 7);
  assert.equal(sevenDay.elapsed_percent, 50);
  assert.equal(sevenDay.pacing_delta, 0);

  const nearCap = evaluateCodexPacing(makeReply(97, 108), undefined, now);
  assert.equal(nearCap.band, 'codex_protected');

  const hardLimited = evaluateCodexPacing(makeReply(60, 108, { ordinaryUsageAllowed: false }), undefined, now);
  assert.equal(hardLimited.band, 'codex_protected');
  assert.equal(hardLimited.hard_limited, true);

  // End-of-window drain: 6h left, 25% remaining => push to Codex to utilize 100%
  const drain = evaluateCodexPacing(makeReply(75, 6), undefined, now);
  assert.equal(drain.band, 'codex_drain');

  // Missing primary window never invents 0% or 100%
  assert.equal(evaluateCodexPacing({}, undefined, now).available, false);
});

test('local AGY transcript scanner aggregates 5h/7d token usage and separates 429 quota errors from 401/403 auth errors', t => {
  const f = fixture(t);
  const brainDir = path.join(f.root, 'brain');
  const logDir = path.join(brainDir, 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const now = anchorNowMs();
  const rows = [
    { created_at: relIso(now, -2 * HOUR_MS), model: 'gemini-flash', input_tokens: 1000, cache_read_tokens: 400, output_tokens: 200 },
    { created_at: relIso(now, -30 * HOUR_MS), model: 'gemini-pro', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 800 },
    { created_at: relIso(now, -5 * MINUTE_MS), model: 'gemini-flash', error: '401 Unauthenticated invalid api key' },
    { created_at: relIso(now, -20 * MINUTE_MS), model: 'gemini-flash', error: 'HTTP 429 RESOURCE_EXHAUSTED quota exceeded' }
  ];
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  assert.equal(isAgyQuotaError('401 Unauthenticated invalid api key'), false);
  assert.equal(isAgyQuotaError('403 PERMISSION_DENIED blocked by policy'), false);
  assert.equal(isAgyQuotaError('HTTP 429 RESOURCE_EXHAUSTED quota exceeded'), true);

  const scanned = scanAgyTranscriptUsage({ brainDir, nowMs: now });
  assert.equal(scanned.available, true);
  assert.equal(scanned.window_5h.total_tokens, 1200);
  assert.equal(scanned.window_7d.total_tokens, 7000);
  assert.equal(scanned.quota_errors_5h, 1);
  assert.equal(scanned.auto_degraded, false, '20-minute-old 429 is outside the 15-minute auto-degrade window');

  fs.appendFileSync(path.join(logDir, 'transcript.jsonl'), JSON.stringify({ created_at: new Date(now - 3 * 60000).toISOString(), error: '429 Too Many Requests rate limit' }) + '\n', 'utf8');
  const degraded = scanAgyTranscriptUsage({ brainDir, nowMs: now });
  assert.equal(degraded.quota_errors_5h, 2);
  assert.equal(degraded.auto_degraded, true);
});

test('decision engine prioritizes Codex below pace, routes AGY when ahead, falls back to Codex when AGY is constrained, and surfaces quant thinking model', () => {
  const now = anchorNowMs();
  const basePolicy = { ...defaultPolicy(), thinking_models: { general: null, quant: 'strong-quant-model' } };
  const quantScope = { project: 'P:/quant', review_category: 'quant' };
  const quantPolicy = resolveProjectPolicy(basePolicy, quantScope);

  // Behind 7d pace => Codex first
  const r1 = decideRoute({
    policy: basePolicy, projectPolicy: quantPolicy, projectScope: quantScope,
    codexPacing: { available: true, band: 'codex_priority', elapsed_percent: 50, used_percent: 30, pacing_delta: -20, hours_until_reset: 84 },
    agyUsage: { available: true, window_5h: { total_tokens: 100 }, quota_errors_5h: 0, auto_degraded: false },
    modelName: 'gemini-flash', nowMs: now
  });
  assert.equal(r1.preferred_engine, 'codex');
  assert.equal(r1.fallback_engine, 'codex');
  assert.equal(r1.thinking_guidance.required_thinking_model, 'strong-quant-model');
  assert.equal(r1.thinking_guidance.matches_required, false);
  assert.match(r1.thinking_guidance.reminder, /strong-quant-model/);

  // Ahead of 7d pace => AGY low-cost subagents, Codex fallback
  const r2 = decideRoute({
    policy: basePolicy, projectPolicy: quantPolicy, projectScope: quantScope,
    codexPacing: { available: true, band: 'agy_priority', elapsed_percent: 50, used_percent: 87, pacing_delta: 37, hours_until_reset: 84 },
    agyUsage: { available: true, window_5h: { total_tokens: 100 }, quota_errors_5h: 0, auto_degraded: false },
    modelName: 'strong-quant-model (XHigh)', nowMs: now
  });
  assert.equal(r2.preferred_engine, 'agy');
  assert.equal(r2.fallback_engine, 'codex');
  assert.equal(r2.thinking_guidance.matches_required, true);

  // Ahead of pace BUT AGY recently hit 429 => Codex fallback takes over immediately
  const r3 = decideRoute({
    policy: basePolicy, projectPolicy: quantPolicy, projectScope: quantScope,
    codexPacing: { available: true, band: 'agy_priority', elapsed_percent: 50, used_percent: 87, pacing_delta: 37, hours_until_reset: 84, hard_limited: false },
    agyUsage: { available: true, window_5h: { total_tokens: 100 }, quota_errors_5h: 2, auto_degraded: true },
    nowMs: now
  });
  assert.equal(r3.preferred_engine, 'codex');
  assert.equal(r3.reason, 'agy_recent_quota_error_codex_fallback');
});

test('subagent low-cost routing overwrites default/unspecified calls while preserving quant strategy thinking', () => {
  const generalPolicy = resolveProjectPolicy(defaultPolicy(), { project: 'P:/gen', review_category: 'general' });
  const quantPolicy = resolveProjectPolicy(defaultPolicy(), { project: 'P:/quant', review_category: 'quant' });

  assert.deepEqual(evaluateSubagentCall({ TypeName: 'research', Role: 'Code Search', Prompt: 'find files' }, generalPolicy).overwrite, { Model: 'flash_lite' });
  assert.deepEqual(evaluateSubagentCall({ TypeName: 'self', Role: 'Implement Fix', Prompt: 'fix bug' }, generalPolicy).overwrite, { Model: 'flash' });
  assert.deepEqual(evaluateSubagentCall({ TypeName: 'self', Model: 'inherit', Role: 'Implement Fix', Prompt: 'fix bug' }, generalPolicy).overwrite, { Model: 'flash' });
  assert.equal(evaluateSubagentCall({ TypeName: 'self', Model: 'pro', Role: 'Complex Debug', Prompt: 'deep debug' }, generalPolicy).overwrite, null);
  assert.deepEqual(evaluateSubagentCall({ TypeName: 'browser', Role: 'Inspect UI', Prompt: 'open page' }, generalPolicy).overwrite, { Model: 'flash' });

  // Quant core strategy thinking and explicit architecture/root-cause review keep inherit without downgrade, while mechanical tasks still use low-cost
  assert.equal(evaluateSubagentCall({ TypeName: 'self', Model: 'inherit', Role: '量化策略研究架构师', Prompt: '设计新的多因子量化策略与归因分析' }, quantPolicy).overwrite, null);
  assert.equal(evaluateSubagentCall({ TypeName: 'research', Model: 'inherit', Role: '架构审查员', Prompt: '严格复核方案边界与根因证据' }, generalPolicy).overwrite, null);
  assert.deepEqual(evaluateSubagentCall({ TypeName: 'self', Model: 'inherit', Role: '日志核查', Prompt: '检查量化脚本运行日志' }, quantPolicy).overwrite, { Model: 'flash' });
});

test('PreToolUse hook enforces codex lock, enables AGY low-cost overwrite + conflict warning in auto mode, and binds codex_quota', t => {
  const f = fixture(t);
  const projects = [
    { project: f.project, data: f.data, review_category: 'general' },
    { project: f.quantProject, data: f.quantData, review_category: 'quant' }
  ];
  assert.ok(new RegExp(hookMatcher).test('codex_quota'));
  assert.ok(new RegExp(hookMatcher).test('run_workflow'));

  // Default auto mode allows AGY tools and overwrites missing subagent Model to low-cost flash / flash_lite
  const sub = bindOrigin({ workspacePaths: [f.project], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Coder', Prompt: 'edit file' } } }, projects, { policyPath: f.policyPath });
  assert.equal(sub.decision, 'allow');
  assert.deepEqual(sub.overwrite, { Model: 'flash' });

  // Active Codex task adds a conflict warning on non-isolated AGY writes
  fs.mkdirSync(path.join(f.data, 'active-tasks'), { recursive: true });
  const jobId = '111111111111111111111111';
  fs.mkdirSync(path.join(f.data, 'jobs', jobId), { recursive: true });
  save(path.join(f.data, 'jobs', jobId, 'job.json'), { job_id: jobId, status: 'running', topic: '活跃测试', worker_pid: process.pid, created_at: new Date().toISOString() });
  save(path.join(f.data, 'active-tasks', `${jobId}.json`), { job_id: jobId, worker_pid: process.pid });
  const warned = bindOrigin({ workspacePaths: [f.project], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Coder', Prompt: 'edit' } } }, projects, { policyPath: f.policyPath });
  assert.equal(warned.decision, 'allow');
  assert.match(warned.reason, /活跃 Codex 任务/);
  assert.match(warned.reason, /Workspace="share"/);

  // Locking one project to codex denies AGY only in that project while keeping the other in auto
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), projects: { [f.project]: { mode: 'codex' } } });
  assert.equal(bindOrigin({ workspacePaths: [f.project], toolCall: { name: 'invoke_subagent', args: {} } }, projects, { policyPath: f.policyPath }).decision, 'deny');
  assert.equal(bindOrigin({ workspacePaths: [f.project], toolCall: { name: 'run_workflow', args: {} } }, projects, { policyPath: f.policyPath }).decision, 'deny');
  assert.equal(bindOrigin({ workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Scan', Prompt: 'read' } } }, projects, { policyPath: f.policyPath }).overwrite.Model, 'flash_lite');

  // codex_quota binds cwd for single workspace and rejects foreign cwd
  const quotaAllowed = bindOrigin({ workspacePaths: [f.project], toolCall: { name: 'codex_quota', args: {} } }, projects, { policyPath: f.policyPath });
  assert.equal(quotaAllowed.decision, 'allow');
  assert.equal(quotaAllowed.overwrite.cwd, fs.realpathSync(f.project));
  assert.equal(bindOrigin({ workspacePaths: [f.project], toolCall: { name: 'codex_quota', args: { cwd: f.quantProject } } }, projects, { policyPath: f.policyPath }).decision, 'deny');
});

test('contextHook injects routing summary once per unchanged PreInvocation and stays silent outside registered projects', t => {
  const f = fixture(t);
  const projects = [{ project: f.quantProject, data: f.quantData, review_category: 'quant' }];
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), thinking_models: { general: null, quant: 'quant-strongest' } });
  const brainDir = path.join(f.root, 'empty-brain');
  fs.mkdirSync(brainDir, { recursive: true });
  const markerFile = path.join(f.root, 'runtime', 'context-hook-state.json');

  assert.deepEqual(contextHook({ hookEventName: 'SessionStart', workspacePaths: [f.project] }, projects, { policyPath: f.policyPath, brainDir, markerFile }), {});

  const first = contextHook({ hookEventName: 'PreInvocation', conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.quantProject], modelName: 'gemini-flash' }, projects, { policyPath: f.policyPath, brainDir, markerFile });
  assert.equal(first.injectSteps.length, 1);
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /双引擎路由状态/);
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /quant-strongest/);

  // Unchanged state on subsequent PreInvocation injects nothing (zero context bloat)
  const second = contextHook({ hookEventName: 'PreInvocation', conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.quantProject], modelName: 'gemini-flash' }, projects, { policyPath: f.policyPath, brainDir, markerFile });
  assert.deepEqual(second, {});

  // Changing policy updates updated_at and triggers a fresh injection
  saveRoutingPolicy(f.policyPath, { ...loadRoutingPolicy(f.policyPath), default_mode: 'agy' });
  const third = contextHook({ hookEventName: 'PreInvocation', conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.quantProject], modelName: 'gemini-flash' }, projects, { policyPath: f.policyPath, brainDir, markerFile });
  assert.equal(third.injectSteps.length, 1);
  assert.match(third.injectSteps[0].systemMessage.systemMessage, /模式=agy/);
});

test('Broker/ProjectRouter codex_quota MCP tool and external AGY probe contract work end to end', async t => {
  const f = fixture(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const futureResetIso = new Date((nowSec + 2 * 3600) * 1000).toISOString();
  const probeScript = path.join(f.root, 'probe.cjs');
  fs.writeFileSync(probeScript, `console.log(JSON.stringify({ remaining_percent: 12, reset_at: ${JSON.stringify(futureResetIso)}, source: "fixture-probe" }));\n`, 'utf8');
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), agy_quota_command: [process.execPath, probeScript] });

  const probe = runExternalAgyProbe([process.execPath, probeScript]);
  assert.equal(probe.available, true);
  assert.equal(probe.remaining_percent, 12);
  assert.equal(runExternalAgyProbe([process.execPath, '-e', 'console.log("{}")']).available, false);

  let metadataCalls = 0;
  const mockMetadata = async (_settings, method) => {
    metadataCalls += 1;
    assert.equal(method, 'account/rateLimits/read');
    return {
      ordinaryUsageAllowed: true,
      rateLimits: { planType: 'pro', primary: { usedPercent: 85, windowDurationMins: 10080, resetsAt: nowSec + 84 * 3600 } }
    };
  };
  const broker = new Broker({ project: f.project, data: f.data, routing_config_file: f.policyPath }, mockMetadata);
  const reply1 = await dispatch(broker, { method: 'tools/call', params: { name: 'codex_quota', arguments: { refresh: true } } });
  assert.equal(reply1.isError, false);
  const body1 = JSON.parse(reply1.content[0].text);
  assert.equal(metadataCalls, 1);
  assert.equal(body1.codex_pacing.used_percent, 85);
  assert.equal(body1.agy_external.remaining_percent, 12);
  assert.equal(body1.preferred_engine, 'codex', 'Low external AGY probe triggers Codex fallback');
  assert.equal(body1.reason, 'agy_5h_limited_codex_fallback');
  assert.equal(body1.agy_5h_limited, true);

  // Second call without refresh hits 60s local cache
  const reply2 = await dispatch(broker, { method: 'tools/call', params: { name: 'codex_quota', arguments: {} } });
  assert.equal(metadataCalls, 1);
  assert.equal(JSON.parse(reply2.content[0].text).cached, true);

  // ProjectRouter exposes multi-project summary
  const router = new ProjectRouter({
    project: f.project,
    projects: [
      { project: f.project, data: f.data, routing_config_file: f.policyPath, review_category: 'general' },
      { project: f.quantProject, data: f.quantData, routing_config_file: f.policyPath, review_category: 'quant' }
    ]
  });
  router.brokers.forEach(b => { b.metadataCall = mockMetadata; });
  const multi = await router.quota({ cwd: f.quantProject });
  assert.equal(multi.projects.length, 2);
});

test('Mode CLI switches global/project modes with AGY aliases, quant thinking model, hints and cooldowns', async t => {
  const f = fixture(t);
  const out1 = JSON.parse(await runModeCli(['set', '--mode', 'AGY', '--policy', f.policyPath]));
  assert.equal(out1.default_mode, 'agy');
  const out2 = JSON.parse(await runModeCli(['set', '--mode', 'codex', '--project', f.project, '--policy', f.policyPath]));
  assert.equal(out2.projects[fs.realpathSync(f.project)].mode, 'codex');
  const out3 = JSON.parse(await runModeCli(['quant-thinking', '--model', 'custom-strong-model', '--policy', f.policyPath]));
  assert.equal(out3.thinking_models.quant, 'custom-strong-model');
  const out4 = JSON.parse(await runModeCli(['agy-hint', '--level', 'low', '--policy', f.policyPath]));
  assert.equal(out4.agy_quota_hint, 'low');
  const out5 = JSON.parse(await runModeCli(['cooldown', '--engine', 'AGY', '--minutes', '30', '--reason', '5h limit', '--policy', f.policyPath]));
  assert.ok(out5.cooldowns.agy.until);
  const out6 = JSON.parse(await runModeCli(['clear-cooldown', '--engine', 'agy', '--policy', f.policyPath]));
  assert.equal(out6.cooldowns.agy, null);
  const out7 = JSON.parse(await runModeCli(['reset-project', '--project', f.project, '--policy', f.policyPath]));
  assert.deepEqual(out7.projects, {});
  const cliNow = anchorNowMs();
  const out8 = JSON.parse(await runModeCli(['agy-quota', '--weekly-used', '32', '--weekly-reset', relIso(cliNow, 72 * HOUR_MS), '--5h-used', '45', '--5h-reset', relIso(cliNow, 3 * HOUR_MS), '--policy', f.policyPath]));
  assert.equal(out8.agy_manual_snapshot.weekly_used_percent, 32);
  assert.equal(out8.agy_manual_snapshot.five_hour_used_percent, 45);
  const out9 = JSON.parse(await runModeCli(['agy-budget', '--tokens-5h', '10000000', '--tokens-7d', '100000000', '--target', '90', '--weekly-protect', '90', '--5h-caution', '70', '--5h-protect', '85', '--policy', f.policyPath]));
  assert.equal(out9.agy_pacing.window_5h_tokens, 10000000);
  assert.equal(out9.agy_pacing.window_7d_tokens, 100000000);
  assert.equal(out9.agy_pacing.target_utilization, 90);
  assert.equal(out9.agy_pacing.weekly_protect_used_percent, 90);
  assert.equal(out9.agy_pacing.window_5h_caution_percent, 70);
  assert.equal(out9.agy_pacing.window_5h_protect_percent, 85);
  const out10 = JSON.parse(await runModeCli(['codex-pacing', '--days', '5', '--target', '100', '--policy', f.policyPath]));
  assert.equal(out10.pacing.plan_days, 5);
  assert.equal(out10.pacing.target_utilization, 100);
  const out11 = JSON.parse(await runModeCli(['agy-models', '--standard', 'fast-exec-model', '--complex', 'complex-model', '--expert', 'expert-model', '--policy', f.policyPath]));
  assert.deepEqual(out11.agy_host_models, { standard: 'fast-exec-model', complex: 'complex-model', expert: 'expert-model' });
  const ctx = contextHook({ hookEventName: 'SessionStart', conversationId: 'conv-agy-models', workspacePaths: [f.project] }, [{ project: f.project, data: f.data, review_category: 'general' }], { policyPath: f.policyPath, markerFile: path.join(f.root, 'm2.json') });
  const msg = ctx.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /send_message/);
  assert.match(msg, /standard\(常规\)→fast-exec-model/);
  const out12 = JSON.parse(await runModeCli(['agy-models', '--clear', '--policy', f.policyPath]));
  assert.deepEqual(out12.agy_host_models, { standard: null, complex: null, expert: null });

  // Independent model pool linear 7-day 90% pacing + hard stop (reserve 10%) + failover to backup thinking chain
  const resetLinear = new Date(Date.now() + 84 * 3600000).toISOString(); // 50% elapsed => 45% linear target of 90% cap
  await runModeCli(['pool', '--name', 'family-x', '--match', 'famx', '--weekly-protect', '90', '--5h-protect', '88', '--weekly-used', '60', '--weekly-reset', resetLinear, '--policy', f.policyPath]);
  const ctxAhead = contextHook(
    { hookEventName: 'SessionStart', conversationId: 'conv-pool-ahead', modelName: 'famx-top-high', workspacePaths: [f.quantProject] },
    [{ project: f.quantProject, data: f.quantData, review_category: 'quant' }],
    { policyPath: f.policyPath, markerFile: path.join(f.root, 'm3a.json') }
  );
  assert.match(ctxAhead.injectSteps[0].systemMessage.systemMessage, /7天线性目标 45% \/ 已用 60%（偏差 \+15%）/);
  assert.match(ctxAhead.injectSteps[0].systemMessage.systemMessage, /状态=超前建议控速/);

  const outPool = JSON.parse(await runModeCli(['pool', '--name', 'family-x', '--match', 'famx', '--weekly-protect', '90', '--5h-protect', '88', '--weekly-used', '90', '--weekly-reset', resetLinear, '--policy', f.policyPath]));
  assert.equal(outPool.pool.weekly_protect_used_percent, 90);
  assert.equal(outPool.pool.manual_snapshot.weekly_used_percent, 90);
  await runModeCli(['quant-thinking', '--model', 'famx-top', '--general', 'famx-mid', '--backups', 'backup-1,backup-last', '--policy', f.policyPath]);
  const ctxPool = contextHook(
    { hookEventName: 'SessionStart', conversationId: 'conv-pool-stop', modelName: 'famx-top-high', workspacePaths: [f.quantProject] },
    [{ project: f.quantProject, data: f.quantData, review_category: 'quant' }],
    { policyPath: f.policyPath, markerFile: path.join(f.root, 'm3.json') }
  );
  const poolMsg = ctxPool.injectSteps[0].systemMessage.systemMessage;
  assert.match(poolMsg, /\[模型池硬停告警\]/);
  assert.match(poolMsg, /backup-1/);
  assert.match(poolMsg, /backup-1 → backup-last/);
  const outPoolCleared = JSON.parse(await runModeCli(['pool', '--name', 'family-x', '--remove', '--policy', f.policyPath]));
  assert.equal(outPoolCleared.removed, 'family-x');

  // Rollout log fallback + stale cache preservation + HTTP 503 exclusion + high-water Codex concurrency throttle
  const { readLatestCodexRolloutRateLimits, isAgyQuotaError } = require('../src/routing-policy.cjs');
  assert.equal(isAgyQuotaError('HTTP 503: No capacity available for model x on the server'), false);
  assert.equal(isAgyQuotaError('HTTP 429 RESOURCE_EXHAUSTED: quota exceeded'), true);

  const utcNow = new Date();
  const sessDir = path.join(
    f.root,
    'codex-sessions',
    String(utcNow.getUTCFullYear()),
    String(utcNow.getUTCMonth() + 1).padStart(2, '0'),
    String(utcNow.getUTCDate()).padStart(2, '0')
  );
  fs.mkdirSync(sessDir, { recursive: true });
  const futureResetSec = Math.floor((Date.now() + 72 * HOUR_MS) / 1000);
  fs.writeFileSync(path.join(sessDir, 'rollout-test.jsonl'), JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: { rate_limits: { plan_type: 'pro', primary: { used_percent: 98, window_minutes: 10080, resets_at: futureResetSec } } }
  }) + '\n', 'utf8');
  const roll = readLatestCodexRolloutRateLimits({ codexSessionsDir: path.join(f.root, 'codex-sessions') });
  assert.equal(roll.rateLimits.primary.used_percent, 98);

  // Broker.quota falls back to rollout log when app-server times out, and never overwrites good cache with unavailable
  const brokerTimeout = new Broker({ project: f.project, data: f.data, routing_config_file: f.policyPath, codex_sessions_dir: path.join(f.root, 'codex-sessions') });
  brokerTimeout.metadataCall = async () => { throw new Error('Local Codex session metadata request timed out'); };
  const qFallback = await brokerTimeout.quota({ refresh: true });
  assert.equal(qFallback.codex_pacing.available, true);
  assert.equal(qFallback.codex_pacing.used_percent, 98);
  assert.equal(qFallback.codex_pacing.source, 'codex_rollout_log');
  assert.equal(qFallback.preferred_engine, 'agy');

  // While agy_quota_hint is 'low' (from earlier in test), AGY is constrained so Codex still acts as fallback even at 98%
  await runModeCli(['set', '--mode', 'auto', '--policy', f.policyPath]);
  const fallbackAllowed = bindOrigin(
    { conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.project], toolCall: { name: 'codex_run', args: { prompt: 'AGY受限时的兜底任务' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, codexSessionsDir: path.join(f.root, 'codex-sessions') }
  );
  assert.equal(fallbackAllowed.decision, 'allow');

  // Once AGY is healthy (normal), PreToolUse throttles new general codex_run at 98% protected while allowing read-only manage_task(status) fast-path
  await runModeCli(['agy-hint', '--level', 'normal', '--policy', f.policyPath]);
  const fastStatus = bindOrigin(
    { conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.project], toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't1' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath }
  );
  assert.equal(fastStatus.decision, 'allow');

  const blockedNew = bindOrigin(
    { conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.project], toolCall: { name: 'codex_run', args: { prompt: '普通改一个小样式' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, codexSessionsDir: path.join(f.root, 'codex-sessions') }
  );
  assert.equal(blockedNew.decision, 'deny');
  assert.match(blockedNew.reason, /CODEX_QUOTA_PROTECTED/);

  // Explicit native_luna pipeline task is still allowed when active tasks < protect_max_concurrent (1)
  const allowedLuna = bindOrigin(
    { conversationId: '11111111-1111-1111-1111-111111111111', workspacePaths: [f.project], toolCall: { name: 'codex_run', args: { prompt: '000938 native_luna_required Stage B 复核' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, codexSessionsDir: path.join(f.root, 'codex-sessions') }
  );
  assert.equal(allowedLuna.decision, 'allow');
});

test('dual 7-day 100% proportional pacing + AGY 5-hour limit guard + Codex fallback', () => {
  const now = anchorNowMs();
  const reset7d = relIso(now, 84 * HOUR_MS); // 50% elapsed of 7d window
  const reset5h = relIso(now, 3 * HOUR_MS);
  const base = defaultPolicy();
  const scope = { project: 'P:/dual', review_category: 'general' };

  // 1. Both calibrated: Codex at 80% (+30% ahead), AGY 7d at 30% (-15% behind 45% target of 90% cap), AGY 5h at 40% (ok) => prefer AGY
  const p1 = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 30, weekly_resets_at: reset7d, five_hour_used_percent: 40, five_hour_resets_at: reset5h }
  }, scope);
  const codexAhead = { available: true, band: 'agy_priority', elapsed_percent: 50, used_percent: 80, pacing_delta: 30, resets_at: reset7d, hours_until_reset: 84, hard_limited: false };
  const r1 = decideRoute({ policy: base, projectPolicy: p1, projectScope: scope, codexPacing: codexAhead, nowMs: now });
  assert.equal(r1.preferred_engine, 'agy');
  assert.equal(r1.reason, 'dual_7d_agy_further_behind_pace');
  assert.equal(r1.agy_pacing.window_7d.target_used_percent, 45);
  assert.equal(r1.agy_pacing.window_7d.pacing_delta, -15);
  assert.equal(r1.agy_pacing.window_7d.buffer_percent, 10);
  assert.equal(r1.agy_pacing.window_5h.status, 'ok');

  // 2. Same 7d deltas, but AGY 5h hits caution (80% >= 75%) => throttle down to balanced to avoid 5h wall
  const p2 = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 30, weekly_resets_at: reset7d, five_hour_used_percent: 80, five_hour_resets_at: reset5h }
  }, scope);
  const r2 = decideRoute({ policy: base, projectPolicy: p2, projectScope: scope, codexPacing: codexAhead, nowMs: now });
  assert.equal(r2.preferred_engine, 'balanced');
  assert.equal(r2.agy_5h_caution, true);
  assert.equal(r2.reason, 'dual_7d_agy_ahead_throttled_by_5h_caution');

  // 3. AGY 5h hits protect (90% >= 88%) => Codex immediately takes over as fallback even though Codex is ahead of 7d pace
  const p3 = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 30, weekly_resets_at: reset7d, five_hour_used_percent: 90, five_hour_resets_at: reset5h }
  }, scope);
  const r3 = decideRoute({ policy: base, projectPolicy: p3, projectScope: scope, codexPacing: codexAhead, nowMs: now });
  assert.equal(r3.preferred_engine, 'codex');
  assert.equal(r3.agy_5h_limited, true);
  assert.equal(r3.reason, 'agy_5h_limited_codex_fallback');

  // 4. Both calibrated: AGY 7d at 70% (+20% ahead), Codex 7d at 40% (-10% behind), AGY 5h ok => prefer Codex
  const p4 = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 70, weekly_resets_at: reset7d, five_hour_used_percent: 20, five_hour_resets_at: reset5h }
  }, scope);
  const codexBehind = { available: true, band: 'codex_priority', elapsed_percent: 50, used_percent: 40, pacing_delta: -10, resets_at: reset7d, hours_until_reset: 84, hard_limited: false };
  const r4 = decideRoute({ policy: base, projectPolicy: p4, projectScope: scope, codexPacing: codexBehind, nowMs: now });
  assert.equal(r4.preferred_engine, 'codex');
  assert.equal(r4.reason, 'dual_7d_codex_further_behind_pace');

  // 5. Parity within 5% margin => balanced
  const p5 = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 52, weekly_resets_at: reset7d, five_hour_used_percent: 30, five_hour_resets_at: reset5h }
  }, scope);
  const codexMid = { available: true, band: 'balanced', elapsed_percent: 50, used_percent: 54, pacing_delta: 4, resets_at: reset7d, hours_until_reset: 84, hard_limited: false };
  const r5 = decideRoute({ policy: base, projectPolicy: p5, projectScope: scope, codexPacing: codexMid, nowMs: now });
  assert.equal(r5.preferred_engine, 'balanced');
  assert.equal(r5.reason, 'dual_7d_on_parity_balanced');

  // 6. Expired manual snapshot is automatically ignored (never fakes stale numbers)
  const pExpired = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 10 * 3600000).toISOString(), weekly_used_percent: 99, weekly_resets_at: new Date(now - 1000).toISOString(), five_hour_used_percent: 99, five_hour_resets_at: new Date(now - 1000).toISOString() }
  }, scope);
  const apExpired = evaluateAgyPacing({ agyUsage: { available: false }, agyExternal: null, projectPolicy: pExpired, codexPacing: codexMid, nowMs: now });
  assert.equal(apExpired.window_7d.available, false);
  assert.equal(apExpired.window_5h.used_percent, null);

  // 7. Local token budget calibrates AGY 5h and 7d automatically from transcript totals
  const pBudget = resolveProjectPolicy({
    ...base,
    agy_pacing: { ...base.agy_pacing, window_5h_tokens: 10000000, window_7d_tokens: 100000000, weekly_resets_at: reset7d }
  }, scope);
  const apBudget = evaluateAgyPacing({
    agyUsage: { available: true, window_5h: { total_tokens: 8900000 }, window_7d: { total_tokens: 40000000 }, quota_errors_5h: 0, auto_degraded: false },
    agyExternal: null, projectPolicy: pBudget, codexPacing: codexAhead, nowMs: now
  });
  assert.equal(apBudget.window_5h.used_percent, 89);
  assert.equal(apBudget.window_5h.status, 'limited');
  assert.equal(apBudget.window_7d.available, true);
  assert.equal(apBudget.window_7d.used_percent, 40);
  assert.equal(apBudget.window_7d.pacing_delta, -5);

  // 8. AGY 90% weekly cap reserves 10% emergency buffer and immediately falls back to Codex
  const pBufferHit = resolveProjectPolicy({
    ...base,
    agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 90, weekly_resets_at: reset7d, five_hour_used_percent: 20, five_hour_resets_at: reset5h }
  }, scope);
  const rBufferHit = decideRoute({ policy: base, projectPolicy: pBufferHit, projectScope: scope, codexPacing: codexAhead, nowMs: now });
  assert.equal(rBufferHit.agy_pacing.window_7d.band, 'agy_protected');
  assert.equal(rBufferHit.agy_pacing.window_7d.usable_remaining_percent, 0);
  assert.equal(rBufferHit.preferred_engine, 'codex');
  assert.equal(rBufferHit.reason, 'agy_7d_protected_codex_fallback');

  // 9. Staged end-of-window drain: >24h locks 90% buffer; <=24h & >6h widens to 95% drain (5% reserve); <=6h unlocks 100%!
  const reset30h = new Date(now + 30 * 3600000).toISOString(); // 30h > 24h => 10% buffer still locked
  const apLocked30h = evaluateAgyPacing({
    agyUsage: { available: false }, agyExternal: null, codexPacing: codexAhead, nowMs: now,
    projectPolicy: resolveProjectPolicy({
      ...base,
      agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 85, weekly_resets_at: reset30h, five_hour_used_percent: 10, five_hour_resets_at: reset5h }
    }, scope)
  });
  assert.equal(apLocked30h.window_7d.buffer_unlocked, false);
  assert.equal(apLocked30h.window_7d.drain_window_active, false);
  assert.equal(apLocked30h.window_7d.protect_used_percent, 90);
  assert.equal(apLocked30h.window_7d.usable_remaining_percent, 5);
  assert.notEqual(apLocked30h.window_7d.band, 'agy_drain');

  // Within 24h~6h drain window (e.g. 15h left <= 24h, > 6h): widens cap to 95% (5% reserve) and enters agy_drain!
  const reset15h = new Date(now + 15 * 3600000).toISOString();
  const apSoftDrain15h = evaluateAgyPacing({
    agyUsage: { available: false }, agyExternal: null, codexPacing: codexAhead, nowMs: now,
    projectPolicy: resolveProjectPolicy({
      ...base,
      agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 85, weekly_resets_at: reset15h, five_hour_used_percent: 10, five_hour_resets_at: reset5h }
    }, scope)
  });
  assert.equal(apSoftDrain15h.window_7d.buffer_unlocked, false);
  assert.equal(apSoftDrain15h.window_7d.drain_window_active, true);
  assert.equal(apSoftDrain15h.window_7d.protect_used_percent, 95);
  assert.equal(apSoftDrain15h.window_7d.buffer_percent, 5);
  assert.equal(apSoftDrain15h.window_7d.usable_remaining_percent, 10);
  assert.equal(apSoftDrain15h.window_7d.band, 'agy_drain');

  // Within 24h~6h drain window, hitting 95% still protects the final 5% main-chat buffer until <=6h!
  const apSoftDrainProtected = evaluateAgyPacing({
    agyUsage: { available: false }, agyExternal: null, codexPacing: codexAhead, nowMs: now,
    projectPolicy: resolveProjectPolicy({
      ...base,
      agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 95, weekly_resets_at: reset15h, five_hour_used_percent: 10, five_hour_resets_at: reset5h }
    }, scope)
  });
  assert.equal(apSoftDrainProtected.window_7d.drain_window_active, true);
  assert.equal(apSoftDrainProtected.window_7d.protect_used_percent, 95);
  assert.equal(apSoftDrainProtected.window_7d.band, 'agy_protected');
  assert.equal(apSoftDrainProtected.limited, true);

  // Within final 6h before weekly reset (e.g. 4h left): 96% used unlocks the final buffer to 100% (usable = 4%)!
  const reset4h = new Date(now + 4 * 3600000).toISOString();
  const apUnlocked = evaluateAgyPacing({
    agyUsage: { available: false }, agyExternal: null, codexPacing: codexAhead, nowMs: now,
    projectPolicy: resolveProjectPolicy({
      ...base,
      agy_manual_snapshot: { recorded_at: new Date(now - 60000).toISOString(), weekly_used_percent: 96, weekly_resets_at: reset4h, five_hour_used_percent: 10, five_hour_resets_at: reset5h }
    }, scope)
  });
  assert.equal(apUnlocked.window_7d.buffer_unlocked, true);
  assert.equal(apUnlocked.window_7d.protect_used_percent, 100);
  assert.equal(apUnlocked.window_7d.buffer_percent, 0);
  assert.equal(apUnlocked.window_7d.usable_remaining_percent, 4);
  assert.equal(apUnlocked.window_7d.band, 'agy_drain');
  assert.equal(apUnlocked.limited, false);
});

test('AGY smart loop guard allows distinct errors to self-heal, trips only on 3 identical repeats or 8 no-progress cap, and resets on success or human turn', t => {
  const f = fixture(t);
  const projects = [{ project: f.project, data: f.data, review_category: 'general' }];
  const convId = '33333333-3333-3333-3333-333333333333';
  const guardFile = path.join(f.root, 'runtime', 'agy-guard-state.json');
  const opts = { policyPath: f.policyPath, guardStateFile: guardFile };

  // 1. Three DIFFERENT errors in different places must NOT trip the guard (keeps efficiency high)
  for (const [tool, args, error] of [
    ['run_command', { CommandLine: 'npm test' }, 'ReferenceError: foo is not defined at a.js:12'],
    ['edit_file', { Path: 'src/b.js' }, 'Target not found in src/b.js'],
    ['run_command', { CommandLine: 'npm run lint' }, 'ESLint error: unused variable bar']
  ]) {
    postToolHook({ conversationId: convId, workspacePaths: [f.project], lastUserInput: 'fix bugs', toolCall: { name: tool, args }, error }, projects, opts);
  }
  const afterDistinct = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: 'fix bugs', toolCall: { name: 'edit_file', args: { Path: 'src/c.js' } } }, projects, opts);
  assert.equal(afterDistinct.decision, 'allow', 'Distinct errors must not prematurely halt normal debugging');

  // 2. One successful tool call resets consecutive failure count completely
  postToolHook({ conversationId: convId, workspacePaths: [f.project], lastUserInput: 'fix bugs', toolCall: { name: 'edit_file', args: { Path: 'src/c.js' } } }, projects, opts);
  assert.equal(loadGuardState(guardFile).conversations[convId].consecutive_failures, 0);

  // 3. Three IDENTICAL normalized errors (even with changing timestamps/line numbers) trip the loop guard
  const errBaseMs = anchorNowMs();
  for (const line of [10, 14, 22]) {
    postToolHook({
      conversationId: convId,
      workspacePaths: [f.project],
      lastUserInput: 'fix bugs',
      toolCall: { name: 'run_command', args: { CommandLine: 'pytest tests/test_alpha.py' } },
      error: `${relIso(errBaseMs, line * 1000)} AssertionError: mismatch at test_alpha.py:${line} (120ms)`
    }, projects, opts);
  }
  const tripped = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: 'fix bugs', toolCall: { name: 'edit_file', args: { Path: 'src/a.py' } } }, projects, opts);
  assert.equal(tripped.decision, 'deny');
  assert.match(tripped.reason, /\[AGY_LOOP_GUARD\]/);
  assert.match(tripped.reason, /同一错误已连续重复失败 3 次/);

  // Read-only research subagent remains allowed even while tripped
  const readOnly = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: 'fix bugs', toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Diagnose', Prompt: 'check logs' } } }, projects, opts);
  assert.equal(readOnly.decision, 'allow');

  // 4. New human input automatically unlocks the tripped guard
  const unlocked = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '换个方向排查并重跑', toolCall: { name: 'edit_file', args: { Path: 'src/a.py' } } }, projects, opts);
  assert.equal(unlocked.decision, 'allow');

  // 5. 429 quota error sets AGY cooldown (triggers Codex fallback) without counting as business failure; 401 auth error does neither
  postToolHook({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '换个方向排查并重跑', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self' } }, error: '401 Unauthenticated invalid token' }, projects, opts);
  assert.equal(loadGuardState(guardFile).conversations[convId].consecutive_failures, 0);
  assert.equal(readGuardQuotaCooldown(guardFile), null);

  postToolHook({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '换个方向排查并重跑', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self' } }, error: 'HTTP 429 RESOURCE_EXHAUSTED quota exceeded' }, projects, opts);
  assert.equal(loadGuardState(guardFile).conversations[convId].consecutive_failures, 0);
  assert.ok(readGuardQuotaCooldown(guardFile)?.until);

  // 6. Safety cap at 8 distinct consecutive failures with zero successes still trips no_progress_cap
  for (let i = 1; i <= 8; i++) {
    postToolHook({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '大范围排查', toolCall: { name: 'run_command', args: { CommandLine: `check_${i}` } }, error: `distinct error number ${i}` }, projects, opts);
  }
  const capTripped = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '大范围排查', toolCall: { name: 'run_command', args: { CommandLine: 'next' } } }, projects, opts);
  assert.equal(capTripped.decision, 'deny');
  assert.match(capTripped.reason, /已连续失败 8 次且中间无成功进展/);
});

test('Hybrid review-before-AGY gate blocks writes in strict mode until Codex review_only approval exists, and CLI configures/resets guards', async t => {
  const f = fixture(t);
  const projects = [{ project: f.quantProject, data: f.quantData, review_category: 'quant' }];
  const convId = '44444444-4444-4444-4444-444444444444';
  const guardFile = path.join(f.root, 'runtime', 'agy-guard-state.json');
  const opts = { policyPath: f.policyPath, guardStateFile: guardFile };

  // Default advisory mode allows writes in quant project with a helpful reminder
  const adv = bindOrigin({ conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'edit_file', args: { Path: 'strategy.py' } } }, projects, opts);
  assert.equal(adv.decision, 'allow');
  assert.match(adv.reason, /review_only=true/);

  // Switch this project to strict via Mode CLI
  const gateOut = JSON.parse(await runModeCli(['agy-review-gate', '--level', 'strict', '--project', f.quantProject, '--max-same', '3', '--max-total', '8', '--policy', f.policyPath]));
  assert.equal(gateOut.projects[fs.realpathSync(f.quantProject)].agy_review_gate, 'strict');

  // Without approved Codex review, AGY write & execution subagent are denied while read-only research stays allowed
  const deniedWrite = bindOrigin({ conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'edit_file', args: { Path: 'strategy.py' } } }, projects, opts);
  assert.equal(deniedWrite.decision, 'deny');
  assert.match(deniedWrite.reason, /\[AGY_REVIEW_REQUIRED\]/);
  const allowedResearch = bindOrigin({ conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Inspect', Prompt: 'read code' } } }, projects, opts);
  assert.equal(allowedResearch.decision, 'allow');

  // Seed a recent approved Codex review_only receipt in this project => AGY execution immediately unlocks
  const reviewJobId = '222222222222222222222222';
  fs.mkdirSync(path.join(f.quantData, 'jobs', reviewJobId), { recursive: true });
  save(path.join(f.quantData, 'jobs', reviewJobId, 'job.json'), {
    job_id: reviewJobId,
    conversation_id: convId,
    review_only: true,
    stage: 'review_complete',
    status: 'completed',
    created_at: new Date().toISOString(),
    plan_review: { status: 'approved', reviewed_at: new Date().toISOString(), allowed_scope: ['只修改 strategy.py'], reason: '审核通过' }
  });
  const allowedAfterReview = bindOrigin({ conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Implement', Prompt: '按审核实施' } } }, projects, opts);
  assert.equal(allowedAfterReview.decision, 'allow');
  assert.equal(allowedAfterReview.overwrite.Model, 'flash');
  assert.match(allowedAfterReview.reason, /已关联 Codex 只读审核\(22222222\)/);

  // reset-agy-guard CLI clears saved guard state cleanly
  const resetOut = JSON.parse(await runModeCli(['reset-agy-guard', '--policy', f.policyPath]));
  assert.equal(resetOut.state, 'reset');
});

test('official agy /usage 5-bucket JSON parser, incremental transcript index, cross-window shared cache reuse, and Sidecar background sync', async t => {
  const f = fixture(t);
  const {
    parseAgyProbePayload,
    defaultQuotaCachePath,
    defaultTranscriptIndexPath,
    takeQuotaRefreshClaim
  } = require('../src/routing-policy.cjs');
  const { startQuotaSyncLoop } = require('../src/notifier.cjs');

  // Real clock: the Sidecar section calls Broker.quota() with Date.now(), so bucket reset times must stay in the future.
  const now = Math.floor(Date.now() / 1000) * 1000;
  const reset5h = new Date(now + 3 * 3600000).toISOString();
  const reset7d = new Date(now + 84 * 3600000).toISOString(); // 50% of 7d elapsed

  // 1. Parse official `agy --print /usage --output-format json` 5-bucket structure (same schema as CC Switch subscription_agy.rs)
  const agyCliSample = {
    conversation_id: '',
    status: 'SUCCESS',
    usage: { input_tokens: 0, output_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7, reset_time: reset7d },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: reset5h },
              { id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: reset7d }
            ]
          },
          {
            name: 'Third-Party Models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.08, reset_time: reset7d },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.5, reset_time: reset5h }
            ]
          }
        ]
      }
    }
  };
  const parsedProbe = parseAgyProbePayload(agyCliSample);
  assert.equal(parsedProbe.available, true);
  assert.equal(parsedProbe.source, 'agy_cli_usage');
  assert.equal(parsedProbe.five_hour_used_percent, 15);
  assert.equal(parsedProbe.weekly_used_percent, 30);
  assert.equal(parsedProbe.buckets['3p-weekly'].used_percent, 92);
  assert.equal(parsedProbe.buckets['3p-5h'].used_percent, 50);

  // 3p-weekly = 92% >= 90% protect cap automatically trips independent 3p model pool hard stop and fails over to backup thinking model!
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    thinking_models: { general: null, quant: 'thirdparty-top', backups: ['backup-safe-model'] },
    agy_model_pools: {
      thirdparty: { match: 'thirdparty', weekly_protect_used_percent: 90, window_5h_caution_percent: 75, window_5h_protect_percent: 88, bucket_5h: '3p-5h', bucket_7d: '3p-weekly' }
    }
  });
  const polLoaded = loadRoutingPolicy(f.policyPath);
  const projPol = resolveProjectPolicy(polLoaded, { project: f.quantProject, review_category: 'quant' });
  const routeFromBuckets = decideRoute({
    policy: polLoaded,
    projectPolicy: projPol,
    projectScope: { project: f.quantProject, review_category: 'quant' },
    codexPacing: { available: true, band: 'agy_priority', elapsed_percent: 50, used_percent: 85, pacing_delta: 35, resets_at: reset7d, hours_until_reset: 84 },
    agyUsage: { available: true, window_5h: { total_tokens: 100 }, window_7d: { total_tokens: 100 }, quota_errors_5h: 0, auto_degraded: false },
    agyExternal: parsedProbe,
    modelName: 'thirdparty-top-high',
    nowMs: now
  });
  assert.equal(routeFromBuckets.agy_pacing.window_7d.used_percent, 30);
  assert.equal(routeFromBuckets.agy_pacing.window_7d.source, 'agy_cli_usage');
  assert.equal(routeFromBuckets.agy_model_pools.thirdparty.weekly_used_percent, 92);
  assert.equal(routeFromBuckets.agy_model_pools.thirdparty.source, 'agy_cli_usage');
  assert.equal(routeFromBuckets.agy_model_pools.thirdparty.stopped, true);
  assert.equal(routeFromBuckets.thinking_guidance.required_thinking_model, 'backup-safe-model');
  assert.equal(routeFromBuckets.thinking_guidance.current_model_pool_stopped, true);

  // 2. Incremental transcript index: 2nd scan reads 0 bytes (stat cache hit), append reads ONLY appended line bytes!
  const brainDir = path.join(f.root, 'inc-brain');
  const logDir1 = path.join(brainDir, 'c1', '.system_generated', 'logs');
  const logDir2 = path.join(brainDir, 'c2', '.system_generated', 'logs');
  fs.mkdirSync(logDir1, { recursive: true });
  fs.mkdirSync(logDir2, { recursive: true });
  const tFile1 = path.join(logDir1, 'transcript.jsonl');
  const tFile2 = path.join(logDir2, 'transcript.jsonl');
  fs.writeFileSync(tFile1, JSON.stringify({ created_at: new Date(now - 3600000).toISOString(), model: 'm-std', input_tokens: 2000, output_tokens: 500 }) + '\n', 'utf8');
  fs.writeFileSync(tFile2, JSON.stringify({ created_at: new Date(now - 7200000).toISOString(), model: 'm-std', input_tokens: 3000, output_tokens: 1000 }) + '\n', 'utf8');
  const indexPath = defaultTranscriptIndexPath(f.policyPath);

  const s1 = scanAgyTranscriptUsage({ brainDir, indexPath, nowMs: now });
  assert.equal(s1.window_5h.total_tokens, 6500);
  assert.equal(s1.sync_stats.full_reads, 2);
  assert.equal(s1.sync_stats.cache_hits, 0);

  // Unchanged files => 0 bytes read from disk, 2 cache hits!
  const s2 = scanAgyTranscriptUsage({ brainDir, indexPath, nowMs: now });
  assert.equal(s2.window_5h.total_tokens, 6500);
  assert.equal(s2.sync_stats.cache_hits, 2);
  assert.equal(s2.sync_stats.bytes_read, 0);

  // Append 1 new line to tFile1 => 1 cache hit (tFile2), 1 incremental read (tFile1) reading ONLY appended line!
  const appendedLine = JSON.stringify({ created_at: new Date(now - 60000).toISOString(), model: 'm-std', input_tokens: 400, output_tokens: 100 }) + '\n';
  fs.appendFileSync(tFile1, appendedLine, 'utf8');
  const s3 = scanAgyTranscriptUsage({ brainDir, indexPath, nowMs: now });
  assert.equal(s3.window_5h.total_tokens, 7000);
  assert.equal(s3.sync_stats.cache_hits, 1);
  assert.equal(s3.sync_stats.incremental_reads, 1);
  assert.equal(s3.sync_stats.bytes_read, Buffer.byteLength(appendedLine, 'utf8'));

  // Matches stateless full scan 100%
  const sFull = scanAgyTranscriptUsage({ brainDir, nowMs: now });
  assert.equal(sFull.window_5h.total_tokens, s3.window_5h.total_tokens);
  assert.equal(sFull.window_7d.total_tokens, s3.window_7d.total_tokens);

  // 3. Cross-window resource reuse + Sidecar centralized background sync:
  // Once Sidecar warms quota-cache.json, opening 5 new windows (SessionStart + PreToolUse) does ZERO probes and ZERO transcript scans!
  let probeRuns = 0;
  const mockAgyBin = path.join(f.root, 'mock-agy-cli.cjs');
  const probeCounterFile = path.join(f.root, 'probe-count.txt');
  fs.writeFileSync(mockAgyBin, [
    'const fs = require("node:fs");',
    `const c = fs.existsSync(${JSON.stringify(probeCounterFile)}) ? Number(fs.readFileSync(${JSON.stringify(probeCounterFile)}, "utf8")) : 0;`,
    `fs.writeFileSync(${JSON.stringify(probeCounterFile)}, String(c + 1), "utf8");`,
    // Verify GEMINI_API_KEY was stripped from child env (same rule as CC Switch subscription_agy.rs)
    'if (process.env.GEMINI_API_KEY) { process.exit(2); }',
    `console.log(JSON.stringify(${JSON.stringify(agyCliSample)}));`
  ].join('\n'), 'utf8');
  saveRoutingPolicy(f.policyPath, {
    ...loadRoutingPolicy(f.policyPath),
    agy_quota_command: [process.execPath, mockAgyBin]
  });

  let rpcCalls = 0;
  const sidecarBroker = new Broker(
    { project: f.quantProject, data: f.quantData, routing_config_file: f.policyPath },
    async () => {
      rpcCalls += 1;
      return {
        ordinaryUsageAllowed: true,
        rateLimits: { planType: 'pro', primary: { usedPercent: 88, windowDurationMins: 10080, resetsAt: Math.floor((Date.now() + 84 * 3600000) / 1000) } }
      };
    }
  );
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'should-not-leak-to-official-agy-usage';
  const syncLoop = startQuotaSyncLoop(sidecarBroker, { initialDelayMs: 60000, intervalMs: 120000 });
  try {
    const bg1 = await syncLoop.tick();
    assert.equal(bg1.codex_pacing.used_percent, 88);
    assert.equal(bg1.agy_external.weekly_used_percent, 30);
    probeRuns = Number(fs.readFileSync(probeCounterFile, 'utf8'));
    assert.equal(rpcCalls, 1);
    assert.equal(probeRuns, 1);

    // Second Sidecar background tick 10s later reuses recent Codex (<15m) & AGY (<10m) probes without spawning anything!
    await syncLoop.tick();
    assert.equal(rpcCalls, 1);
    assert.equal(Number(fs.readFileSync(probeCounterFile, 'utf8')), 1);

    // Delete brainDir after Sidecar warmed quota-cache.json to prove opening 5 new windows NEVER touches brainDir or spawns probes!
    const markerFile = path.join(f.root, 'multi-window-markers.json');
    const projects = [
      { project: f.project, data: f.data, review_category: 'general' },
      { project: f.quantProject, data: f.quantData, review_category: 'quant' }
    ];
    for (let w = 1; w <= 5; w++) {
      const convId = `0000000${w}-1111-2222-3333-444444444444`;
      const hookOut = contextHook(
        { hookEventName: 'SessionStart', conversationId: convId, workspacePaths: [w % 2 === 0 ? f.project : f.quantProject], modelName: 'backup-safe-model' },
        projects,
        { policyPath: f.policyPath, brainDir: path.join(f.root, 'non-existent-if-scanned'), markerFile }
      );
      assert.equal(hookOut.injectSteps.length, 1);
      assert.match(hookOut.injectSteps[0].systemMessage.systemMessage, /已用 88%/);
      assert.match(hookOut.injectSteps[0].systemMessage.systemMessage, /AGY 7天目标.*已用 30%/);

      const preOut = bindOrigin(
        { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Impl', Prompt: 'work' } } },
        projects,
        { policyPath: f.policyPath }
      );
      assert.equal(preOut.decision, 'allow');
    }

    // Normal codex_quota() call from any window also hits shared quota-cache.json in 0ms without re-probing
    const winQuota = await sidecarBroker.quota({});
    assert.equal(winQuota.cached, true);
    assert.equal(rpcCalls, 1);
    assert.equal(Number(fs.readFileSync(probeCounterFile, 'utf8')), 1);

    // Single-flight claim prevents concurrent refresh stampede
    const cachePath = defaultQuotaCachePath(f.policyPath, { data: f.quantData });
    const held = takeQuotaRefreshClaim(cachePath, 30000, Date.now());
    assert.equal(typeof held, 'function');
    try {
      const bgSkipped = await sidecarBroker.quota({ background: true });
      assert.equal(bgSkipped.skipped, true);
      assert.equal(rpcCalls, 1);
    } finally {
      held();
    }
  } finally {
    syncLoop.close();
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('6h automatic buffer unlock, 100% exhaustion cross-engine handover, strict gate unlock, symmetric AGY guard, and dual-exhaustion matrix', t => {
  const f = fixture(t);
  const { writeQuotaCache, defaultQuotaCachePath, evaluateCodexPacing } = require('../src/routing-policy.cjs');
  const now = anchorNowMs();
  const cachePath = defaultQuotaCachePath(f.policyPath, { data: f.quantData });
  const projects = [{ project: f.quantProject, data: f.quantData, review_category: 'quant' }];
  const convId = '77777777-7777-7777-7777-777777777777';

  const makeCodex = (usedPct, hoursLeft, balance = '0') => evaluateCodexPacing({
    ordinaryUsageAllowed: usedPct < 100,
    rateLimits: {
      planType: 'pro',
      primary: { usedPercent: usedPct, windowDurationMins: 10080, resetsAt: Math.floor((now + hoursLeft * 3600000) / 1000) },
      credits: { hasCredits: Number(balance) > 0, unlimited: false, balance }
    }
  }, undefined, now);

  // 1. Codex 100% exhausted + AGY healthy:
  //    - Unsticks sticky continuations, native_luna, and review_only=true -> [CODEX_EXHAUSTED_HANDOVER]
  //    - Explicit CODEX_ALLOW_EXTRA_CREDITS override still works when user authorizes credits
  //    - strict review-before-AGY gate automatically unlocks so AGY writes don't deadlock!
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    agy_guard: { ...defaultPolicy().agy_guard, review_gate: 'strict' },
    agy_manual_snapshot: {
      recorded_at: new Date(now - 60000).toISOString(),
      weekly_used_percent: 20,
      weekly_resets_at: new Date(now + 96 * 3600000).toISOString(),
      five_hour_used_percent: 10,
      five_hour_resets_at: new Date(now + 4 * 3600000).toISOString()
    }
  });
  writeQuotaCache(cachePath, {
    codex_pacing: makeCodex(100, 68, '50'),
    agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: null,
    fetched_at: new Date(now).toISOString()
  });

  for (const args of [
    { topic_id: 'aaaaaaaaaaaaaaaaaaaaaaaa', prompt: '原事项续接' },
    { prompt: 'native_luna 批量流水线' },
    { review_only: true, prompt: '只读审核方案' }
  ]) {
    const res = bindOrigin(
      { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'codex_run', args } },
      projects,
      { policyPath: f.policyPath, nowMs: now }
    );
    assert.equal(res.decision, 'deny');
    assert.match(res.reason, /\[CODEX_EXHAUSTED_HANDOVER\]/);
    assert.match(res.reason, /额外 Credits/);
  }
  const explicitCredits = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'codex_run', args: { prompt: '用户批准 CODEX_ALLOW_EXTRA_CREDITS 执行' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(explicitCredits.decision, 'allow');

  // Strict review gate does NOT deadlock AGY write when Codex is 100% exhausted!
  const strictUnlocked = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'edit_file', args: { Path: 'alpha.py' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(strictUnlocked.decision, 'allow');
  assert.match(strictUnlocked.reason, /100% 耗尽.*自动免除/);

  // 2. Symmetric AGY protection (>24h locks 90%, 24h~6h widens to 95% drain, <=6h unlocks 100%) for both main AGY and independent pool:
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    agy_manual_snapshot: {
      recorded_at: new Date(now - 60000).toISOString(),
      weekly_used_percent: 93,
      weekly_resets_at: new Date(now + 30 * 3600000).toISOString(), // 30h > 24h => 90% protect active!
      five_hour_used_percent: 15,
      five_hour_resets_at: new Date(now + 4 * 3600000).toISOString()
    },
    agy_model_pools: {
      extpool: {
        match: 'extpool',
        weekly_protect_used_percent: 90,
        window_5h_caution_percent: 75,
        window_5h_protect_percent: 88,
        manual_snapshot: {
          recorded_at: new Date(now - 60000).toISOString(),
          weekly_used_percent: 93,
          weekly_resets_at: new Date(now + 30 * 3600000).toISOString(),
          five_hour_used_percent: 10,
          five_hour_resets_at: new Date(now + 4 * 3600000).toISOString()
        }
      }
    }
  });
  writeQuotaCache(cachePath, {
    codex_pacing: makeCodex(40, 68),
    agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: null,
    fetched_at: new Date(now).toISOString()
  });

  // At 30h before reset (>24h), AGY 93% >= 90% blocks AGY write & execution subagent so 10% main-chat buffer stays intact, while research stays open
  const blockedAgySub = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Impl', Prompt: 'code' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(blockedAgySub.decision, 'deny');
  assert.match(blockedAgySub.reason, /\[AGY_QUOTA_PROTECTED\]/);
  const allowedAgyResearch = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Read', Prompt: 'scan' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(allowedAgyResearch.decision, 'allow');

  // Advance clock to 16h before weekly reset (now + 14h => 16h <= 24h, > 6h): widens cap to 95% for BOTH main AGY and extpool!
  const nowAt16hLeft = now + 14 * 3600000;
  writeQuotaCache(cachePath, {
    codex_pacing: makeCodex(40, 48),
    agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: null,
    fetched_at: new Date(nowAt16hLeft).toISOString()
  });
  const softDrainAgySub = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Impl', Prompt: 'drain up to 95%' } } },
    projects,
    { policyPath: f.policyPath, nowMs: nowAt16hLeft }
  );
  assert.equal(softDrainAgySub.decision, 'allow');
  const polAt16h = loadRoutingPolicy(f.policyPath);
  const routeAt16h = decideRoute({
    policy: polAt16h,
    projectPolicy: resolveProjectPolicy(polAt16h, projects[0]),
    projectScope: projects[0],
    codexPacing: makeCodex(40, 48),
    nowMs: nowAt16hLeft
  });
  assert.equal(routeAt16h.agy_pacing.window_7d.drain_window_active, true);
  assert.equal(routeAt16h.agy_pacing.window_7d.buffer_unlocked, false);
  assert.equal(routeAt16h.agy_pacing.window_7d.protect_used_percent, 95);
  assert.equal(routeAt16h.agy_pacing.window_7d.band, 'agy_drain');
  assert.equal(routeAt16h.agy_model_pools.extpool.drain_window_active, true);
  assert.equal(routeAt16h.agy_model_pools.extpool.weekly_protect_used_percent, 95);
  assert.equal(routeAt16h.agy_model_pools.extpool.stopped, false);
  assert.equal(routeAt16h.agy_model_pools.extpool.linear_quota_available, true);

  // Advance clock to 4h before weekly reset (now + 26h => 4h <= 6h): unlocks 100% cap for BOTH main AGY and extpool!
  const nowAt4hLeft = now + 26 * 3600000;
  writeQuotaCache(cachePath, {
    codex_pacing: makeCodex(40, 48),
    agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: null,
    fetched_at: new Date(nowAt4hLeft).toISOString()
  });
  const unlockedAgySub = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Impl', Prompt: 'drain remaining 7%' } } },
    projects,
    { policyPath: f.policyPath, nowMs: nowAt4hLeft }
  );
  assert.equal(unlockedAgySub.decision, 'allow');
  const polAt10h = loadRoutingPolicy(f.policyPath);
  const routeAt4h = decideRoute({
    policy: polAt10h,
    projectPolicy: resolveProjectPolicy(polAt10h, projects[0]),
    projectScope: projects[0],
    codexPacing: makeCodex(40, 48),
    nowMs: nowAt4hLeft
  });
  assert.equal(routeAt4h.agy_pacing.window_7d.buffer_unlocked, true);
  assert.equal(routeAt4h.agy_pacing.window_7d.protect_used_percent, 100);
  assert.equal(routeAt4h.agy_pacing.window_7d.band, 'agy_drain');
  assert.equal(routeAt4h.agy_model_pools.extpool.buffer_unlocked, true);
  assert.equal(routeAt4h.agy_model_pools.extpool.weekly_protect_used_percent, 100);
  assert.equal(routeAt4h.agy_model_pools.extpool.stopped, false);

  // 3. Dual-Constrained Matrix:
  //    (a) Codex 100% dead + AGY 93% soft buffer (>12h to reset) => routes to AGY buffer preserving full model quality by default (no forced flash_lite downgrade, no run_workflow block)!
  writeQuotaCache(cachePath, {
    codex_pacing: makeCodex(100, 68),
    agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: null,
    fetched_at: new Date(now).toISOString()
  });
  const routeRation = decideRoute({
    policy: polAt10h,
    projectPolicy: resolveProjectPolicy(polAt10h, projects[0]),
    projectScope: projects[0],
    codexPacing: makeCodex(100, 68),
    nowMs: now
  });
  assert.equal(routeRation.preferred_engine, 'agy');
  assert.equal(routeRation.emergency_rationing, true);
  assert.equal(routeRation.reason, 'codex_exhausted_agy_emergency_rationing');

  const allowedWorkflowDefault = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'run_workflow', args: { Script: 'x' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(allowedWorkflowDefault.decision, 'allow', 'default emergency_downgrade_enabled=false must NOT block run_workflow');
  assert.match(allowedWorkflowDefault.reason || '', /AGY 应急缓冲提醒/);

  const qualityPreservedSub = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'pro', Role: 'Urgent Fix', Prompt: 'fix' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(qualityPreservedSub.decision, 'allow');
  assert.equal(qualityPreservedSub.overwrite?.Model, undefined, 'default emergency_downgrade_enabled=false must NOT downgrade pro to flash_lite');
  assert.match(qualityPreservedSub.reason || '', /保持原模型档位不降质/);

  //    (a2) Opt-in emergency_downgrade_enabled=true still enforces strict rationing (blocks run_workflow, forces flash_lite)
  saveRoutingPolicy(f.policyPath, {
    ...polAt10h,
    agy_pacing: { ...polAt10h.agy_pacing, emergency_downgrade_enabled: true }
  });
  const blockedWorkflowOptIn = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'run_workflow', args: { Script: 'x' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(blockedWorkflowOptIn.decision, 'deny');
  assert.match(blockedWorkflowOptIn.reason, /\[AGY_EMERGENCY_RATIONING\]/);

  const rationSubOptIn = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'pro', Role: 'Urgent Fix', Prompt: 'fix' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(rationSubOptIn.decision, 'allow');
  assert.equal(rationSubOptIn.overwrite.Model, 'flash_lite');
  assert.match(rationSubOptIn.reason, /应急省流模式/);

  //    (b) Both Codex 100% dead + AGY 100% dead => paused + [DUAL_QUOTA_EXHAUSTED] on both sides with earliest reset hours & CC Switch option!
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    agy_manual_snapshot: {
      recorded_at: new Date(now - 60000).toISOString(),
      weekly_used_percent: 100,
      weekly_resets_at: new Date(now + 50 * 3600000).toISOString(),
      five_hour_used_percent: 100,
      five_hour_resets_at: new Date(now + 1.5 * 3600000).toISOString()
    }
  });
  const polDualDead = loadRoutingPolicy(f.policyPath);
  const routeDualDead = decideRoute({
    policy: polDualDead,
    projectPolicy: resolveProjectPolicy(polDualDead, projects[0]),
    projectScope: projects[0],
    codexPacing: makeCodex(100, 68),
    nowMs: now
  });
  assert.equal(routeDualDead.preferred_engine, 'paused');
  assert.equal(routeDualDead.reason, 'both_engines_exhausted_await_user_or_switch');
  assert.equal(routeDualDead.exhaustion_handover.earliest_reset_hours, 1.5);

  const dualDeadCodex = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'codex_run', args: { prompt: 'try codex' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(dualDeadCodex.decision, 'deny');
  assert.match(dualDeadCodex.reason, /\[DUAL_QUOTA_EXHAUSTED\]/);
  assert.match(dualDeadCodex.reason, /1\.5h/);
  assert.match(dualDeadCodex.reason, /CC Switch/);

  const dualDeadAgy = bindOrigin(
    { conversationId: convId, workspacePaths: [f.quantProject], toolCall: { name: 'edit_file', args: { Path: 'a.py' } } },
    projects,
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(dualDeadAgy.decision, 'deny');
  assert.match(dualDeadAgy.reason, /\[DUAL_QUOTA_EXHAUSTED\]/);
});

test('unused / 0% unactivated windows, epoch-zero sentinels, cross-pool reset isolation, and cycle-reset / account-switch 100%->0% recovery', async t => {
  const f = fixture(t);
  const {
    parseAgyProbePayload,
    codexIsExhausted,
    evaluateCodexPacing,
    evaluateAgyPacing,
    evaluateAgyModelPools,
    readLatestCodexRolloutRateLimits,
    resolveSharedQuotaSnapshot,
    writeQuotaCache,
    defaultQuotaCachePath
  } = require('../src/routing-policy.cjs');
  const now = anchorNowMs();

  // 1. Official agy /usage with inactive 3p buckets (epoch-zero) AND Codex only 3h away from weekly reset:
  //    3p-weekly MUST NOT borrow Codex's 3h reset timestamp or falsely unlock its 10% buffer!
  const parsed = parseAgyProbePayload({
    status: 'SUCCESS',
    command: { data: { groups: [
      { buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.78, reset_time: relIso(now, 112 * HOUR_MS) },
        { id: 'gemini-5h', remaining_fraction: 0.97, reset_time: relIso(now, 4.5 * HOUR_MS) }
      ] },
      { buckets: [
        { id: '3p-weekly', remaining_fraction: 1, reset_time: EPOCH_ZERO_ISO },
        { id: '3p-5h', remaining_fraction: 1, reset_time: EPOCH_ZERO_ISO }
      ] }
    ] } }
  });
  assert.equal(parsed.buckets['3p-weekly'].resets_at, null);
  assert.equal(parsed.buckets['3p-weekly'].window_active, false);
  assert.equal(parsed.buckets['3p-weekly'].used_percent, 0);

  const policy = resolveProjectPolicy({
    ...defaultPolicy(),
    agy_model_pools: { thirdparty: { match: 'thirdparty', weekly_protect_used_percent: 90, window_5h_protect_percent: 88, bucket_5h: '3p-5h', bucket_7d: '3p-weekly', window_7d_tokens: 1000 } }
  }, { project: 'P:/x', review_category: 'general' });

  const codexNearReset = {
    available: true,
    window_active: true,
    used_percent: 100,
    hard_limited: false,
    band: 'codex_protected',
    resets_at: relIso(now, 3 * HOUR_MS),
    hours_until_reset: 3,
    pacing_delta: 0,
    elapsed_percent: 100
  };
  const route = decideRoute({
    projectPolicy: policy,
    codexPacing: codexNearReset,
    agyUsage: { available: true, window_5h: { total_tokens: 0, by_model: {} }, window_7d: { total_tokens: 900, by_model: { 'thirdparty-x': { total_tokens: 900 } } }, quota_errors_5h: 0, auto_degraded: false },
    agyExternal: parsed,
    nowMs: now
  });
  assert.equal(route.agy_model_pools.thirdparty.source, 'agy_cli_usage');
  assert.equal(route.agy_model_pools.thirdparty.window_active, false);
  assert.equal(route.agy_model_pools.thirdparty.weekly_used_percent, 0);
  assert.equal(route.agy_model_pools.thirdparty.hours_until_reset, null, 'Unactivated 3p pool must never borrow Codex reset time');
  assert.equal(route.agy_model_pools.thirdparty.buffer_unlocked, false, 'Unactivated 3p pool must never falsely unlock 10% buffer');
  assert.equal(route.agy_model_pools.thirdparty.elapsed_percent, 0);
  assert.equal(route.agy_model_pools.thirdparty.target_used_percent, 0);
  assert.equal(route.agy_model_pools.thirdparty.stopped, false);
  assert.equal(codexIsExhausted({ available: true, used_percent: 100 }), true);
  assert.equal(route.codex_exhausted, true);
  assert.equal(route.reason, 'codex_exhausted_handover_agy');

  // 2. Completely unused AGY main pool (`gemini-weekly` & `gemini-5h` at 0% with epoch-zero reset_time):
  //    Must evaluate as `available: true, window_active: false` (never falling into `uncalibrated` and never borrowing Codex's 3h reset)!
  const allUnusedAgy = parseAgyProbePayload({
    status: 'SUCCESS',
    command: { data: { groups: [
      { buckets: [
        { id: 'gemini-weekly', remaining_fraction: 1, reset_time: EPOCH_ZERO_ISO },
        { id: 'gemini-5h', remaining_fraction: 1, reset_time: EPOCH_ZERO_ISO }
      ] }
    ] } }
  });
  const apUnused = evaluateAgyPacing({
    agyUsage: { available: false },
    agyExternal: allUnusedAgy,
    projectPolicy: policy,
    codexPacing: codexNearReset,
    nowMs: now
  });
  assert.equal(apUnused.window_7d.available, true);
  assert.equal(apUnused.window_7d.window_active, false);
  assert.equal(apUnused.window_7d.used_percent, 0);
  assert.equal(apUnused.window_7d.usable_remaining_percent, 90);
  assert.equal(apUnused.window_7d.hours_until_reset, null);
  assert.equal(apUnused.window_7d.buffer_unlocked, false);
  assert.equal(apUnused.window_7d.band, 'agy_priority');
  assert.equal(apUnused.window_5h.window_active, false);
  assert.equal(apUnused.window_5h.used_percent, 0);

  const routeWithUnusedAgy = decideRoute({
    projectPolicy: policy,
    codexPacing: { available: true, window_active: true, band: 'balanced', elapsed_percent: 50, used_percent: 50, pacing_delta: 0, resets_at: relIso(now, 84 * HOUR_MS), hours_until_reset: 84 },
    agyExternal: allUnusedAgy,
    nowMs: now
  });
  assert.doesNotMatch(routeWithUnusedAgy.summary_line, /nullh|undefined/);
  assert.match(routeWithUnusedAgy.summary_line, /待激活 \/ 已用 0%/);

  // 3. Unused Codex states (`resetsAt: null`, `resetsAt: 0`, and past-reset cycle rollover):
  const codexUnusedNull = evaluateCodexPacing({
    ordinaryUsageAllowed: true,
    rateLimits: { planType: 'pro', primary: { usedPercent: 0, windowDurationMins: null, resetsAt: null } }
  }, undefined, now);
  assert.equal(codexUnusedNull.available, true);
  assert.equal(codexUnusedNull.window_active, false);
  assert.equal(codexUnusedNull.used_percent, 0);
  assert.equal(codexUnusedNull.remaining_percent, 100);
  assert.equal(codexUnusedNull.elapsed_percent, 0);
  assert.equal(codexUnusedNull.pacing_delta, 0);
  assert.equal(codexUnusedNull.resets_at, null);
  assert.equal(codexUnusedNull.hours_until_reset, null);
  assert.equal(codexUnusedNull.band, 'codex_priority');
  assert.equal(codexUnusedNull.exhausted, false);

  const codexRolledOver = evaluateCodexPacing({
    ordinaryUsageAllowed: true,
    rateLimits: { planType: 'pro', primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: relSec(now, -5 * MINUTE_MS) } }
  }, undefined, now);
  assert.equal(codexRolledOver.available, true);
  assert.equal(codexRolledOver.window_active, false);
  assert.equal(codexRolledOver.used_percent, 0, 'Past reset timestamp with ordinaryUsageAllowed=true rolls over to 0% unused');
  assert.equal(codexRolledOver.exhausted, false);

  // Missing reset on a 100% exhausted response still preserves exhaustion protection without printing nullh!
  const codexDeadNoReset = evaluateCodexPacing({
    ordinaryUsageAllowed: false,
    rateLimits: { planType: 'pro', primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null } }
  }, undefined, now);
  assert.equal(codexDeadNoReset.available, true);
  assert.equal(codexDeadNoReset.exhausted, true);
  assert.equal(codexDeadNoReset.band, 'codex_protected');
  const deadRoute = decideRoute({ projectPolicy: policy, codexPacing: codexDeadNoReset, agyExternal: allUnusedAgy, nowMs: now });
  assert.doesNotMatch(deadRoute.summary_line, /nullh|null%/);

  // 4. Cycle reset / CC Switch account switch from 100% -> 0% in rollout logs MUST override stale 100% cache!
  const sessDir = path.join(f.root, 'switch-sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'rollout-fresh-account.jsonl'), JSON.stringify({
    timestamp: relIso(now, -10 * 1000),
    type: 'event_msg',
    payload: { rate_limits: { plan_type: 'pro', primary: { used_percent: 0, window_minutes: 10080, resets_at: 0 } } }
  }) + '\n', 'utf8');
  const rollZero = readLatestCodexRolloutRateLimits({ codexSessionsDir: sessDir, nowMs: now });
  assert.ok(rollZero, 'Rollout reader must accept 0% unused pending window');
  assert.equal(rollZero.rateLimits.primary.used_percent, 0);

  const cachePath = defaultQuotaCachePath(f.policyPath, { data: f.data });
  writeQuotaCache(cachePath, {
    codex_pacing: { ...codexNearReset, used_percent: 100, exhausted: true },
    codex_probed_at: relIso(now, -20 * MINUTE_MS),
    agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: allUnusedAgy,
    fetched_at: relIso(now, -20 * MINUTE_MS) // Older than 15m shared window so resolveSharedQuotaSnapshot refreshes from rollout
  });
  const refreshedSnap = resolveSharedQuotaSnapshot({ data: f.data }, policy, {
    policyPath: f.policyPath,
    cachePath,
    codexSessionsDir: sessDir,
    brainDir: f.root,
    nowMs: now
  });
  assert.equal(refreshedSnap.codexPacing.used_percent, 0, 'Newer 0% rollout after account switch or reset must override stale 100% cache');
  assert.equal(refreshedSnap.codexPacing.exhausted, false);

  // 5. Local independent model pool direct invocation (`pool-run`), quota-stop protection, subagent `inherit` preservation, and external CLI misuse block:
  const mockPoolCli = path.join(f.root, 'mock-pool-agy.cjs');
  fs.writeFileSync(mockPoolCli, [
    'if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true" || process.env.AGY_CLI_NONINTERACTIVE_HEADLESS !== "true") { process.exit(3); }',
    'const args = process.argv.slice(2);',
    'const mIdx = args.indexOf("--model");',
    'const modeIdx = args.indexOf("--mode");',
    'const pIdx = args.indexOf("--print");',
    'console.log(JSON.stringify({',
    '  conversation_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",',
    '  status: "SUCCESS",',
    '  response: `LOCAL_POOL_REVIEW_OK:${args[mIdx + 1]}:${args[modeIdx + 1]}:${args[pIdx + 1]}`,',
    '  duration_seconds: 1.2,',
    '  num_turns: 1,',
    '  usage: { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 800, total_tokens: 1050 }',
    '}));'
  ].join('\n'), 'utf8');

  await runModeCli([
    'pool', '--name', 'thirdparty', '--match', 'thirdparty',
    '--review-model', 'thirdparty-opus-high', '--default-model', 'thirdparty-sonnet-high',
    '--weekly-protect', '90', '--5h-protect', '88',
    '--weekly-used', '12', '--weekly-reset', relIso(now, 96 * HOUR_MS),
    '--5h-used', '15', '--5h-reset', relIso(now, 4 * HOUR_MS),
    '--policy', f.policyPath
  ]);

  // (a) Misguided attempt to invoke external `<token>_mcp_server.py` or `<token> -p` is blocked by PreToolUse with exact local `pool-run` command!
  const blockedExtScript = bindOrigin(
    { conversationId: '88888888-8888-8888-8888-888888888888', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'python thirdparty_mcp_server.py --invoke-once' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(blockedExtScript.decision, 'deny');
  assert.match(blockedExtScript.reason, /\[LOCAL_POOL_AVAILABLE\]/);
  assert.match(blockedExtScript.reason, /pool-run --pool thirdparty/);

  const blockedExtCli = bindOrigin(
    { conversationId: '88888888-8888-8888-8888-888888888888', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'thirdparty -p "review this"' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(blockedExtCli.decision, 'deny');
  assert.match(blockedExtCli.reason, /thirdparty-opus-high/);

  // Legitimate `Mode.ps1 pool-run` command is allowed through PreToolUse!
  const allowedPoolRunCmd = bindOrigin(
    { conversationId: '88888888-8888-8888-8888-888888888888', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 pool-run --pool thirdparty --prompt "review"' } } },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(allowedPoolRunCmd.decision, 'allow');

  // (b) When host window is ALREADY on the thirdparty pool model, `invoke_subagent` naming that pool keeps `Model="inherit"` instead of downgrading to `flash_lite`!
  const preservedInherit = bindOrigin(
    {
      conversationId: '88888888-8888-8888-8888-888888888888',
      modelName: 'thirdparty-opus-high',
      workspacePaths: [f.project],
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit', Role: 'thirdparty 架构审查', Prompt: '请用 thirdparty 审核方案' } }
    },
    [{ project: f.project, data: f.data }],
    { policyPath: f.policyPath, nowMs: now }
  );
  assert.equal(preservedInherit.decision, 'allow');
  assert.equal(preservedInherit.overwrite, undefined, 'Must preserve Model=inherit when host is already on the requested pool');

  // (c) `runAgyPoolTaskAsync` executes against local pool in `plan` mode when healthy, and blocks when pool hits 90% cap!
  const { runAgyPoolTaskAsync } = require('../src/routing-policy.cjs');
  const loadedWithPool = resolveProjectPolicy(loadRoutingPolicy(f.policyPath), { project: f.project });
  const okPoolRun = await runAgyPoolTaskAsync({
    poolName: 'thirdparty',
    cwd: f.project,
    prompt: 'check edge cases',
    projectPolicy: loadedWithPool,
    agyBin: [process.execPath, mockPoolCli],
    probeHomeDir: path.join(f.root, 'probe-home'),
    nowMs: now
  });
  assert.equal(okPoolRun.ok, true);
  assert.equal(okPoolRun.model, 'thirdparty-opus-high');
  assert.match(okPoolRun.response, /LOCAL_POOL_REVIEW_OK:thirdparty-opus-high:plan:check edge cases/);
  assert.equal(fs.existsSync(path.join(f.root, 'probe-home', 'antigravity-cli', 'last_check.timestamp')), true);

  await runModeCli([
    'pool', '--name', 'thirdparty', '--weekly-used', '92', '--weekly-reset', relIso(now, 48 * HOUR_MS), '--policy', f.policyPath
  ]);
  const stoppedPolicy = resolveProjectPolicy(loadRoutingPolicy(f.policyPath), { project: f.project });
  const blockedPoolRun = await runAgyPoolTaskAsync({
    poolName: 'thirdparty',
    cwd: f.project,
    prompt: 'should be blocked by 90% buffer cap',
    projectPolicy: stoppedPolicy,
    agyBin: [process.execPath, mockPoolCli],
    probeHomeDir: path.join(f.root, 'probe-home'),
    nowMs: now
  });
  assert.equal(blockedPoolRun.ok, false);
  assert.equal(blockedPoolRun.blocked, true);
  assert.equal(blockedPoolRun.kind, 'pool_quota_protected');

  // Linear quota gate for `plan` (review) mode: 84.99% used with 107.69h (~4.49d) left -> target 32.31%, linear_remaining=0 -> MUST block review!
  await runModeCli([
    'pool', '--name', 'thirdparty', '--weekly-used', '84.99', '--weekly-reset', relIso(now, Math.round(107.69 * HOUR_MS)), '--policy', f.policyPath
  ]);
  const aheadPolicy = resolveProjectPolicy(loadRoutingPolicy(f.policyPath), { project: f.project });
  const aheadPools = evaluateAgyModelPools({ agyUsage: { available: false }, agyExternal: null, projectPolicy: aheadPolicy, nowMs: now });
  assert.equal(aheadPools.thirdparty.stopped, false);
  assert.equal(aheadPools.thirdparty.linear_quota_available, false);
  assert.equal(aheadPools.thirdparty.linear_remaining_percent, 0);
  assert.equal(aheadPools.thirdparty.linear_quota_reason, 'pool_linear_quota_exhausted');
  assert.ok(aheadPools.thirdparty.remaining_days > 4.4 && aheadPools.thirdparty.remaining_days < 4.6);
  const blockedByLinear = await runAgyPoolTaskAsync({
    poolName: 'thirdparty',
    execMode: 'plan',
    cwd: f.project,
    prompt: 'should be blocked when linear quota is 0',
    projectPolicy: aheadPolicy,
    agyBin: [process.execPath, mockPoolCli],
    probeHomeDir: path.join(f.root, 'probe-home'),
    nowMs: now
  });
  assert.equal(blockedByLinear.ok, false);
  assert.equal(blockedByLinear.blocked, true);
  assert.equal(blockedByLinear.kind, 'pool_linear_quota_exhausted');
  assert.match(blockedByLinear.error, /POOL_LINEAR_QUOTA_EXHAUSTED/);

  // Untouched 0% unactivated bucket still has full remaining days & positive 1-day linear quota
  const untouchedPools = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: {
      available: true,
      source: 'agy_cli_usage',
      buckets: { '3p-weekly': { id: '3p-weekly', used_percent: 0, remaining_percent: 100, resets_at: null } }
    },
    projectPolicy: aheadPolicy,
    nowMs: now
  });
  assert.equal(untouchedPools.thirdparty.window_active, false);
  assert.equal(untouchedPools.thirdparty.remaining_days, 7);
  assert.equal(untouchedPools.thirdparty.linear_quota_available, true);
  assert.ok(untouchedPools.thirdparty.linear_remaining_percent > 12);

  // Additional boundary states: freshly activated 0% (elapsed=0), buffer-unlocked last 10s (no snap-back & remaining_days>=0.01),
  // uncalibrated (null), unknown remaining days (window_active=false & used>0), and plan+force / auto execMode bypass
  const freshActivePools = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: {
      available: true,
      source: 'agy_cli_usage',
      buckets: { '3p-weekly': { id: '3p-weekly', used_percent: 0, remaining_percent: 100, resets_at: relIso(now, 168 * HOUR_MS) } }
    },
    projectPolicy: aheadPolicy,
    nowMs: now
  });
  assert.equal(freshActivePools.thirdparty.window_active, true);
  assert.equal(freshActivePools.thirdparty.linear_quota_available, true);
  assert.ok(freshActivePools.thirdparty.linear_remaining_percent > 12);

  const lastTenSecPools = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: {
      available: true,
      source: 'agy_cli_usage',
      buckets: { '3p-weekly': { id: '3p-weekly', used_percent: 93, remaining_percent: 7, resets_at: new Date(now + 10_000).toISOString() } }
    },
    projectPolicy: aheadPolicy,
    nowMs: now
  });
  assert.equal(lastTenSecPools.thirdparty.buffer_unlocked, true, 'Last 10s before reset must NOT snap buffer back to 90%');
  assert.equal(lastTenSecPools.thirdparty.stopped, false);
  assert.equal(lastTenSecPools.thirdparty.remaining_days, 0.01);
  assert.equal(lastTenSecPools.thirdparty.linear_quota_available, true);
  assert.ok(lastTenSecPools.thirdparty.linear_remaining_percent > 6);

  const uncalPolicy = {
    ...aheadPolicy,
    agy_model_pools: { thirdparty: { ...aheadPolicy.agy_model_pools.thirdparty, manual_snapshot: null, window_7d_tokens: null } }
  };
  const uncalPools = evaluateAgyModelPools({ agyUsage: { available: false }, agyExternal: null, projectPolicy: uncalPolicy, nowMs: now });
  assert.equal(uncalPools.thirdparty.linear_quota_available, false);
  assert.equal(uncalPools.thirdparty.linear_quota_reason, 'pool_quota_uncalibrated');

  const unknownDaysPolicy = {
    ...aheadPolicy,
    agy_model_pools: {
      thirdparty: {
        ...aheadPolicy.agy_model_pools.thirdparty,
        manual_snapshot: { weekly_used_percent: 25, weekly_resets_at: null, five_hour_used_percent: 5, five_hour_resets_at: null, recorded_at: relIso(now, -MINUTE_MS) }
      }
    }
  };
  const unknownDaysPools = evaluateAgyModelPools({ agyUsage: { available: false }, agyExternal: null, projectPolicy: unknownDaysPolicy, nowMs: now });
  assert.equal(unknownDaysPools.thirdparty.linear_quota_available, false);
  assert.equal(unknownDaysPools.thirdparty.linear_quota_reason, 'pool_remaining_days_unknown');

  const forcedPlanRun = await runAgyPoolTaskAsync({
    poolName: 'thirdparty',
    execMode: 'plan',
    force: true,
    cwd: f.project,
    prompt: 'explicit force override',
    projectPolicy: aheadPolicy,
    agyBin: [process.execPath, mockPoolCli],
    probeHomeDir: path.join(f.root, 'probe-home'),
    nowMs: now
  });
  assert.equal(forcedPlanRun.ok, true);

  const autoModeRun = await runAgyPoolTaskAsync({
    poolName: 'thirdparty',
    execMode: 'auto',
    cwd: f.project,
    prompt: 'non-review execution allowed when not stopped',
    projectPolicy: aheadPolicy,
    agyBin: [process.execPath, mockPoolCli],
    probeHomeDir: path.join(f.root, 'probe-home'),
    nowMs: now
  });
  assert.equal(autoModeRun.ok, true);

  // (d) Interactive OAuth browser popup suppression + multi-attempt stepped-backoff retry:
  //     1) When retries are disabled, `no-browser-bin/rundll32.cmd` blocks the browser launch and aborts cleanly.
  //     2) Across both `probeAgyQuotaAsync` and `runAgyPoolTaskAsync`, slow OAuth refreshes / transient blips retry multiple times
  //        with stepped backoff until the refreshed token lands in keyring!
  if (process.platform === 'win32') {
    const { probeAgyQuotaAsync } = require('../src/routing-policy.cjs');
    const mockHungOAuthCli = path.join(f.root, 'mock-hung-oauth.cjs');
    fs.writeFileSync(mockHungOAuthCli, [
      'const { spawnSync } = require("node:child_process");',
      'spawnSync("cmd.exe", ["/c", "rundll32", "url.dll,FileProtocolHandler", "https://accounts.google.com/o/oauth2/v2/auth"], { env: process.env, windowsHide: true });',
      'setTimeout(() => {}, 30000);'
    ].join('\n'), 'utf8');
    const suppressed = await probeAgyQuotaAsync(resolveProjectPolicy(defaultPolicy(), { project: f.project }), {
      agyBin: [process.execPath, mockHungOAuthCli],
      probeHomeDir: path.join(f.root, 'oauth-probe-home'),
      interceptGraceMs: 80,
      retryOnSuppressedOAuth: false,
      nowMs: now
    });
    assert.equal(suppressed.available, false);
    assert.equal(suppressed.oauth_browser_suppressed, true);
    assert.equal(suppressed.attempts, 1);

    // Simulate 2 consecutive slow OAuth refresh timeouts (attempts 1 & 2 hit rundll32), succeeding on attempt 3!
    const counterFile = path.join(f.root, 'oauth-retry-counter.txt');
    const mockFlakyOAuthCli = path.join(f.root, 'mock-flaky-oauth.cjs');
    fs.writeFileSync(mockFlakyOAuthCli, [
      'const fs = require("node:fs");',
      'const { spawnSync } = require("node:child_process");',
      `const cFile = ${JSON.stringify(counterFile)};`,
      'const n = (fs.existsSync(cFile) ? Number(fs.readFileSync(cFile, "utf8")) : 0) + 1;',
      'fs.writeFileSync(cFile, String(n), "utf8");',
      'if (n < 3) {',
      '  spawnSync("cmd.exe", ["/c", "rundll32", "url.dll,FileProtocolHandler", "https://accounts.google.com/o/oauth2/v2/auth"], { env: process.env, windowsHide: true });',
      '  setTimeout(() => {}, 30000);',
      '} else if (process.argv.includes("/usage")) {',
      `  console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: 0.9, reset_time: ${JSON.stringify(relIso(now, 72 * HOUR_MS))} }, { id: "gemini-5h", remaining_fraction: 0.85, reset_time: ${JSON.stringify(relIso(now, 3 * HOUR_MS))} }] }] } } }));`,
      '} else {',
      '  console.log(JSON.stringify({ conversation_id: "11111111-2222-3333-4444-555555555555", status: "SUCCESS", response: "RECOVERED_ON_ATTEMPT_" + n, duration_seconds: 0.8, num_turns: 1 }));',
      '}'
    ].join('\n'), 'utf8');

    const recoveredQuota = await probeAgyQuotaAsync(resolveProjectPolicy(defaultPolicy(), { project: f.project }), {
      agyBin: [process.execPath, mockFlakyOAuthCli],
      probeHomeDir: path.join(f.root, 'oauth-probe-home'),
      interceptGraceMs: 60,
      retryDelaysMs: [10, 20, 30],
      nowMs: now
    });
    assert.equal(recoveredQuota.available, true);
    assert.equal(recoveredQuota.attempts, 3, 'probeAgyQuotaAsync must retry past attempt 2 and succeed on attempt 3');
    assert.equal(recoveredQuota.weekly_used_percent, 10);

    fs.unlinkSync(counterFile);
    const recoveredPoolRun = await runAgyPoolTaskAsync({
      poolName: 'thirdparty',
      cwd: f.project,
      prompt: 'verify multi-retry recovery',
      projectPolicy: loadedWithPool,
      agyBin: [process.execPath, mockFlakyOAuthCli],
      probeHomeDir: path.join(f.root, 'oauth-probe-home'),
      interceptGraceMs: 60,
      retryDelaysMs: [10, 20, 30],
      nowMs: now
    });
    assert.equal(recoveredPoolRun.ok, true);
    assert.equal(recoveredPoolRun.attempts, 3, 'runAgyPoolTaskAsync must automatically retry OAuth refresh timeouts without failing on attempt 1');
    assert.equal(recoveredPoolRun.response, 'RECOVERED_ON_ATTEMPT_3');

    // (e) Real account drop (`invalid_grant` / missing keyring credential) vs transient network failure,
    //     non-popup alert deduplication, contextHook alert injection, CC Switch mtime recovery, and `agy-login`:
    const { evaluateAgyProbeHealth, runAgyInteractiveLoginAsync } = require('../src/routing-policy.cjs');
    const { notifyAgyHealthIfNeeded } = require('../src/notifier.cjs');
    const mockRevokedCli = path.join(f.root, 'mock-revoked-oauth.cjs');
    fs.writeFileSync(mockRevokedCli, [
      'const fs = require("node:fs");',
      'const { spawnSync } = require("node:child_process");',
      'const logArg = process.argv.find(a => a.startsWith("--log-file="));',
      'if (logArg) {',
      '  fs.writeFileSync(logArg.slice("--log-file=".length), [',
      '    "printmode.go:410] Print mode: not authenticated, trying silent auth",',
      '    "browser.go:260] oauth2: cannot fetch token: 400 Bad Request Response: {\\"error\\":\\"invalid_grant\\",\\"error_description\\":\\"Token has been expired or revoked.\\"}",',
      '    "printmode.go:416] Print mode: silent auth failed",',
      '    "printmode.go:433] Print mode: triggering interactive OAuth"',
      '  ].join("\\n"), "utf8");',
      '}',
      'spawnSync("cmd.exe", ["/c", "rundll32", "url.dll,FileProtocolHandler", "https://accounts.google.com/o/oauth2/v2/auth"], { env: process.env, windowsHide: true });',
      'setTimeout(() => {}, 30000);'
    ].join('\n'), 'utf8');

    const droppedProbe = await probeAgyQuotaAsync(resolveProjectPolicy(defaultPolicy(), { project: f.project }), {
      agyBin: [process.execPath, mockRevokedCli],
      probeHomeDir: path.join(f.root, 'oauth-probe-home'),
      interceptGraceMs: 50,
      retryDelaysMs: [10, 20, 30],
      nowMs: now
    });
    assert.equal(droppedProbe.available, false);
    assert.equal(droppedProbe.oauth_browser_suppressed, true);
    assert.equal(droppedProbe.failure_kind, 'auth_required', 'Explicit invalid_grant in CLI log must classify as auth_required');
    assert.equal(droppedProbe.attempts, 2, 'Definite auth drop stops after 2 quick checks instead of spinning all 4 slow attempts');

    // Even when a previous quota snapshot existed, a real `auth_required` drop MUST NOT be masked by old cached quota!
    const dropHealth = evaluateAgyProbeHealth({
      probed: droppedProbe,
      prevHealth: { status: 'healthy', consecutive_failures: 0, account_email: 'user@example.com' },
      prevExternal: recoveredQuota,
      prevProbedAt: relIso(now, -5 * MINUTE_MS),
      nowMs: now
    });
    assert.equal(dropHealth.status, 'auth_required');
    assert.equal(dropHealth.alert_needed, true);
    assert.equal(dropHealth.keep_recent_stale, false, 'Must not hide a real auth drop behind stale cached quota');

    // Transient 1st network error keeps recent stale quota without false-alarming; 2nd consecutive error alerts `quota_unreachable`!
    const transient1 = evaluateAgyProbeHealth({
      probed: { available: false, failure_kind: 'probe_error', error: 'context deadline exceeded' },
      prevHealth: { status: 'healthy', consecutive_failures: 0 },
      prevExternal: recoveredQuota,
      prevProbedAt: relIso(now, -5 * MINUTE_MS),
      nowMs: now
    });
    assert.equal(transient1.status, 'transient_retry');
    assert.equal(transient1.alert_needed, false);
    assert.equal(transient1.keep_recent_stale, true);

    const unreachable2 = evaluateAgyProbeHealth({
      probed: { available: false, failure_kind: 'probe_error', error: 'context deadline exceeded' },
      prevHealth: transient1,
      prevExternal: recoveredQuota,
      prevProbedAt: relIso(now, -15 * MINUTE_MS),
      nowMs: now + 10 * MINUTE_MS
    });
    assert.equal(unreachable2.status, 'quota_unreachable');
    assert.equal(unreachable2.alert_needed, true);
    assert.equal(unreachable2.keep_recent_stale, false);

    // Deduplicated desktop tray notification + recovery reset:
    const alerts = [];
    const mockBroker = { jobs: path.join(f.data, 'jobs') };
    fs.mkdirSync(mockBroker.jobs, { recursive: true });
    assert.equal(notifyAgyHealthIfNeeded(mockBroker, { agy_health: dropHealth }, { now: now, desktopNotify: p => alerts.push(p) }), true);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /账号已掉线/);
    assert.equal(notifyAgyHealthIfNeeded(mockBroker, { agy_health: dropHealth }, { now: now + MINUTE_MS, desktopNotify: p => alerts.push(p) }), false, 'Same incident must never spam duplicate desktop notifications');
    assert.equal(alerts.length, 1);

    // `contextHook` injects `[AGY 账号与额度告警]` immediately when `quota-cache.json` records `auth_required`:
    writeQuotaCache(cachePath, {
      codex_pacing: { available: true, window_active: true, band: 'balanced', elapsed_percent: 50, used_percent: 45, pacing_delta: -5, resets_at: relIso(now, 60 * HOUR_MS), hours_until_reset: 60 },
      agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
      agy_external: { available: false, failure_kind: 'auth_required', error: droppedProbe.error },
      agy_health: dropHealth,
      fetched_at: relIso(now, 0)
    });
    const ctxAlert = contextHook(
      { hookEventName: 'PreInvocation', conversationId: '99999999-9999-9999-9999-999999999999', workspacePaths: [f.project] },
      [{ project: f.project, data: f.data }],
      { policyPath: f.policyPath, cachePath, nowMs: now }
    );
    assert.match(ctxAlert.injectSteps[0].systemMessage.systemMessage, /\[AGY 账号与额度告警\]/);
    assert.match(ctxAlert.injectSteps[0].systemMessage.systemMessage, /agy-login/);

    // Explicit `runAgyInteractiveLoginAsync` allows interactive login, extracts account email, and resets alert state so future drops notify again!
    const mockInteractiveLoginCli = path.join(f.root, 'mock-interactive-login.cjs');
    fs.writeFileSync(mockInteractiveLoginCli, [
      'const fs = require("node:fs");',
      'if (process.env.AGY_BROWSER_INTERCEPT_MARKER) { process.exit(9); }',
      'const logArg = process.argv.find(a => a.startsWith("--log-file="));',
      'if (logArg) fs.writeFileSync(logArg.slice("--log-file=".length), "server_oauth.go:221] applyAuthResult: email=recovered@example.com, authMethod=consumer\\n", "utf8");',
      `console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: 0.92, reset_time: ${JSON.stringify(relIso(now, 90 * HOUR_MS))} }, { id: "gemini-5h", remaining_fraction: 0.95, reset_time: ${JSON.stringify(relIso(now, 4 * HOUR_MS))} }] }] } } }));`
    ].join('\n'), 'utf8');
    const loginResult = await runAgyInteractiveLoginAsync({
      agyBin: [process.execPath, mockInteractiveLoginCli],
      probeHomeDir: path.join(f.root, 'oauth-probe-home'),
      nowMs: now + 2 * MINUTE_MS
    });
    assert.equal(loginResult.ok, true);
    assert.equal(loginResult.account_email, 'recovered@example.com');
    const recoveredHealth = evaluateAgyProbeHealth({
      probed: loginResult.agy_external,
      prevHealth: dropHealth,
      nowMs: now + 2 * MINUTE_MS
    });
    assert.equal(recoveredHealth.status, 'healthy');
    assert.equal(recoveredHealth.alert_needed, false);
    notifyAgyHealthIfNeeded(mockBroker, { agy_health: recoveredHealth }, { now: now + 2 * MINUTE_MS, desktopNotify: p => alerts.push(p) });
    const secondDrop = evaluateAgyProbeHealth({ probed: droppedProbe, prevHealth: recoveredHealth, nowMs: now + 30 * MINUTE_MS });
    assert.equal(notifyAgyHealthIfNeeded(mockBroker, { agy_health: secondDrop }, { now: now + 30 * MINUTE_MS, desktopNotify: p => alerts.push(p) }), true, 'New drop after recovery must alert cleanly again');
    assert.equal(alerts.length, 2);

    // (f) CC Switch Antigravity account switch: immediately bypasses cache TTL + 10m probe throttle,
    //     refreshes to the newly switched account's quota, and purges old account's stale 429 cooldown!
    const ccAccountsFile = path.join(f.root, 'mock-cc-agy-accounts.json');
    fs.writeFileSync(ccAccountsFile, '{"version":1}\n', 'utf8');
    fs.utimesSync(ccAccountsFile, new Date(now), new Date(now));
    const activeAcctFile = path.join(f.root, 'active-agy-acct.json');
    fs.writeFileSync(activeAcctFile, JSON.stringify({ email: 'exhausted-a@example.com', rem5h: 0.02, rem7d: 0.08 }), 'utf8');
    const mockSwitchableCli = path.join(f.root, 'mock-switchable-agy.cjs');
    fs.writeFileSync(mockSwitchableCli, [
      'const fs = require("node:fs");',
      `const state = JSON.parse(fs.readFileSync(${JSON.stringify(activeAcctFile)}, "utf8"));`,
      'const logArg = process.argv.find(a => a.startsWith("--log-file="));',
      'if (logArg) fs.writeFileSync(logArg.slice("--log-file=".length), `server_oauth.go:221] applyAuthResult: email=${state.email}, authMethod=consumer\\n`, "utf8");',
      `console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: state.rem7d, reset_time: ${JSON.stringify(relIso(now, 80 * HOUR_MS))} }, { id: "gemini-5h", remaining_fraction: state.rem5h, reset_time: ${JSON.stringify(relIso(now, 4 * HOUR_MS))} }] }] } } }));`
    ].join('\n'), 'utf8');

    const dummyEntry = path.join(f.root, 'fake-codex.cmd');
    fs.writeFileSync(dummyEntry, '@echo off\r\n', 'utf8');
    const switchBroker = new Broker({
      project: f.project,
      data: f.data,
      entry: dummyEntry,
      pwsh: 'pwsh.exe',
      model: 'gpt-test',
      model_aliases: {},
      reasoning_effort: 'medium',
      service_tier: 'default',
      web_search: 'live',
      allow_sandbox: false,
      review_category: 'general',
      review_models: {}
    }, async () => ({
      ordinaryUsageAllowed: true,
      rateLimits: { planType: 'pro', primary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: relSec(now, 72 * HOUR_MS) } }
    }));

    // Step 1: Account A (`exhausted-a@example.com`) is at 98% 5h / 92% 7d AND hit a 429 cooldown:
    const guardPath = defaultGuardStatePath(f.policyPath, { data: f.data });
    recordToolOutcome({
      conversationId: 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',
      toolCall: { name: 'edit_file', args: { Path: 'a.js' } },
      toolResult: { error: '429 RESOURCE_EXHAUSTED: quota exceeded' }
    }, guardPath, now);
    const qAcctA = await switchBroker.quota({
      refresh: true,
      agy_bin: [process.execPath, mockSwitchableCli],
      probe_home_dir: path.join(f.root, 'switch-probe-home'),
      cc_switch_accounts_file: ccAccountsFile,
      keyring_last_written_ms: now,
      nowMs: now + 5000
    });
    assert.equal(qAcctA.agy_health.account_email, 'exhausted-a@example.com');
    assert.equal(qAcctA.agy_pacing.window_5h.used_percent, 98);
    assert.equal(qAcctA.agy_pacing.window_5h.status, 'limited');

    // Step 2: 30 seconds later (well inside 5m cache TTL & 10m probe throttle!), user switches to Account B in CC Switch:
    fs.writeFileSync(activeAcctFile, JSON.stringify({ email: 'fresh-b@example.com', rem5h: 1.0, rem7d: 1.0 }), 'utf8');
    const switchTimeMs = now + 30 * 1000;
    fs.utimesSync(ccAccountsFile, new Date(switchTimeMs), new Date(switchTimeMs));

    const qAcctB = await switchBroker.quota({
      // Note: refresh is NOT set! Must auto-detect CC Switch mtime change, bypass cache, probe Account B, and clear Account A's 429 cooldown!
      agy_bin: [process.execPath, mockSwitchableCli],
      probe_home_dir: path.join(f.root, 'switch-probe-home'),
      cc_switch_accounts_file: ccAccountsFile,
      keyring_last_written_ms: switchTimeMs,
      nowMs: switchTimeMs + 1000
    });
    assert.equal(qAcctB.cached, false, 'CC Switch mtime change must bypass cached quota immediately');
    assert.equal(qAcctB.agy_health.account_email, 'fresh-b@example.com');
    assert.equal(qAcctB.agy_health.account_switched, true);
    assert.equal(qAcctB.agy_pacing.window_5h.used_percent, 0);
    assert.equal(qAcctB.agy_pacing.window_7d.used_percent, 0);
    assert.equal(qAcctB.agy_pacing.window_5h.status, 'ok', 'Old account 429 cooldown must be purged upon switching to fresh Account B');
    assert.equal(readGuardQuotaCooldown(guardPath, switchTimeMs + 1000), null);

    // (g) Linear AGY 7-day overburn >10% (`23%` used vs `10.9%` target => `+12.1%` delta while Codex is at `1%`)
    //     triggers deduplicated usage reminder WITHOUT blocking tools; hard blocking ONLY occurs at 5h>=88% / 7d>=90%!
    const { notifyAgyQuotaUsageIfNeeded } = require('../src/notifier.cjs');
    const overburnExt = parseAgyProbePayload({
      status: 'SUCCESS',
      command: { data: { groups: [{ buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.77, reset_time: relIso(now, 148 * HOUR_MS) },
        { id: 'gemini-5h', remaining_fraction: 0.94, reset_time: relIso(now, 4 * HOUR_MS) }
      ] }] } }
    });
    writeQuotaCache(cachePath, {
      codex_pacing: { available: true, window_active: true, band: 'codex_priority', elapsed_percent: 5.5, used_percent: 1, pacing_delta: -4.5, resets_at: relIso(now, 161 * HOUR_MS), hours_until_reset: 161 },
      agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
      agy_external: overburnExt,
      fetched_at: relIso(now, 0)
    });
    // Linear phase (>10% overburn, <90% cap): allowed without blocking, with non-blocking advisory reminder!
    const allowedWithAdvisory = bindOrigin(
      { conversationId: '69d255d8-1b93-4f96-8c63-6a5496208bb6', workspacePaths: [f.project], toolCall: { name: 'send_message', args: { Recipient: '89724722-8ade-40f7-a776-c8fbfb379b4e', Message: '继续复核下一批 10 只股票' } } },
      [{ project: f.project, data: f.data }],
      { policyPath: f.policyPath, cachePath, nowMs: now }
    );
    assert.equal(allowedWithAdvisory.decision, 'allow', 'Linear >10% overburn must NOT block tools');
    assert.match(allowedWithAdvisory.reason, /\[线性额度提醒\]/);

    // Deduplicated usage alert (`weekly_overburn`) fires immediately once pacing_delta > 10% in tray & chat!
    const overburnRoute = decideRoute({
      projectPolicy: resolveProjectPolicy(defaultPolicy(), { project: f.project }),
      codexPacing: { available: true, window_active: true, band: 'codex_priority', elapsed_percent: 5.5, used_percent: 1, pacing_delta: -4.5, resets_at: relIso(now, 161 * HOUR_MS), hours_until_reset: 161 },
      agyExternal: overburnExt,
      nowMs: now
    });
    assert.equal(overburnRoute.agy_usage_alert?.level, 'weekly_overburn');
    assert.match(overburnRoute.exhaustion_handover?.guidance || '', /解除粘性锁定/);
    const usageNotifs = [];
    assert.equal(notifyAgyQuotaUsageIfNeeded(mockBroker, overburnRoute, { now: now, desktopNotify: p => usageNotifs.push(p) }), true);
    assert.equal(usageNotifs.length, 1);
    assert.equal(notifyAgyQuotaUsageIfNeeded(mockBroker, overburnRoute, { now: now + MINUTE_MS, desktopNotify: p => usageNotifs.push(p) }), false);
    assert.equal(usageNotifs.length, 1);

    const overburnCtx = contextHook(
      { hookEventName: 'PreInvocation', conversationId: '77777777-7777-7777-7777-777777777777', workspacePaths: [f.project] },
      [{ project: f.project, data: f.data }],
      { policyPath: f.policyPath, cachePath, nowMs: now }
    );
    assert.match(overburnCtx.injectSteps[0].systemMessage.systemMessage, /\[AGY 额度高消耗预警\]/);
    assert.match(overburnCtx.injectSteps[0].systemMessage.systemMessage, /仅提醒不拦截/);

    // When AGY hits hard 5h/7d limit (`92%` 5h), even `run_command` Python writers are blocked (while `git status` stays allowed)!
    const hardLimitExt = parseAgyProbePayload({
      status: 'SUCCESS',
      command: { data: { groups: [{ buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.35, reset_time: relIso(now, 148 * HOUR_MS) },
        { id: 'gemini-5h', remaining_fraction: 0.08, reset_time: relIso(now, 2 * HOUR_MS) }
      ] }] } }
    });
    writeQuotaCache(cachePath, {
      codex_pacing: { available: true, window_active: true, band: 'codex_priority', elapsed_percent: 5.5, used_percent: 1, pacing_delta: -4.5, resets_at: relIso(now, 161 * HOUR_MS), hours_until_reset: 161 },
      agy_usage: { available: true, window_5h: { total_tokens: 0 }, window_7d: { total_tokens: 0 }, quota_errors_5h: 0, auto_degraded: false },
      agy_external: hardLimitExt,
      fetched_at: relIso(now, 0)
    });
    const blockedPyWrite = bindOrigin(
      { conversationId: '89724722-8ade-40f7-a776-c8fbfb379b4e', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'python write_batch.py' } } },
      [{ project: f.project, data: f.data }],
      { policyPath: f.policyPath, cachePath, nowMs: now }
    );
    assert.equal(blockedPyWrite.decision, 'deny');
    assert.match(blockedPyWrite.reason, /\[AGY_QUOTA_PROTECTED\]/);
    const allowedGitStatus = bindOrigin(
      { conversationId: '89724722-8ade-40f7-a776-c8fbfb379b4e', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'git status -sb' } } },
      [{ project: f.project, data: f.data }],
      { policyPath: f.policyPath, cachePath, nowMs: now }
    );
    assert.equal(allowedGitStatus.decision, 'allow');

    // (h) Configurable ASCII `agy_probe_home`, automatic `cli-*.log` rotation, and safe `prune-cache` (dry-run & --apply):
    const { defaultAgyProbeHome, rotateAgyProbeLogs, pruneBridgeRuntimeCache } = require('../src/routing-policy.cjs');
    const os = require('node:os');
    const customProbeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-probe-test-'));
    t.after(() => fs.rmSync(customProbeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    await runModeCli(['probe-home', '--path', customProbeHome, '--policy', f.policyPath]);
    const policyWithProbeHome = loadRoutingPolicy(f.policyPath);
    assert.equal(policyWithProbeHome.agy_probe_home, customProbeHome);
    assert.equal(defaultAgyProbeHome({ policy: policyWithProbeHome }), customProbeHome);
    await assert.rejects(() => runModeCli(['probe-home', '--path', path.join(f.root, '中文目录'), '--policy', f.policyPath]), /pure-ASCII/i);

    const logDir = path.join(customProbeHome, 'antigravity-cli', 'log');
    fs.mkdirSync(logDir, { recursive: true });
    for (let i = 1; i <= 14; i++) {
      const lf = path.join(logDir, `cli-20261127_${String(i).padStart(6, '0')}.log`);
      fs.writeFileSync(lf, 'x'.repeat(200), 'utf8');
      const ts = new Date(now - (20 - i) * MINUTE_MS);
      fs.utimesSync(lf, ts, ts);
    }
    const rotDry = rotateAgyProbeLogs(customProbeHome, { maxLogs: 10, nowMs: now, dryRun: true });
    assert.equal(rotDry.pruned, 4);
    assert.equal(fs.readdirSync(logDir).length, 14, 'dryRun must not delete logs');
    const rotReal = rotateAgyProbeLogs(customProbeHome, { maxLogs: 10, nowMs: now, dryRun: false });
    assert.equal(rotReal.pruned, 4);
    assert.equal(fs.readdirSync(logDir).length, 10, 'Rotation keeps exactly the 10 newest CLI logs');

    // Prepare 1 old completed job (10d old) and 1 active/running job (10d old) to verify `pruneBridgeRuntimeCache` safety boundaries!
    const pruneData = path.join(f.root, 'prune-data');
    const oldJobId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const activeJobId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const oldJobDir = path.join(pruneData, 'jobs', oldJobId);
    const activeJobDir = path.join(pruneData, 'jobs', activeJobId);
    fs.mkdirSync(path.join(oldJobDir, 'notifications'), { recursive: true });
    fs.mkdirSync(path.join(activeJobDir, 'notifications'), { recursive: true });
    fs.writeFileSync(path.join(oldJobDir, 'job.json'), JSON.stringify({ job_id: oldJobId, status: 'completed', ended_at: relIso(now, -10 * DAY_MS) }), 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'receipt.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'result.txt'), 'FINAL_RESULT', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'events.jsonl'), 'e'.repeat(4096), 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'attempt-1.result.txt'), 'attempt1', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'notifications', '00000001.json'), '{"kind":"started"}', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'notifications', '00000001.delivery.json'), '{"state":"suppressed"}', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'notifications', '00000002.json'), '{"kind":"terminal"}', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'notifications', '00000002.delivery.json'), '{"state":"accepted"}', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'notifications', '00000003.json'), '{"kind":"terminal"}', 'utf8');
    fs.writeFileSync(path.join(oldJobDir, 'notifications', '00000003.delivery.json'), '{"state":"uncertain"}', 'utf8');

    fs.writeFileSync(path.join(activeJobDir, 'job.json'), JSON.stringify({ job_id: activeJobId, status: 'running', created_at: relIso(now, -10 * DAY_MS) }), 'utf8');
    fs.writeFileSync(path.join(activeJobDir, 'events.jsonl'), 'active-events', 'utf8');

    const preview = pruneBridgeRuntimeCache({ dataRoots: [pruneData], policy: policyWithProbeHome, olderThanDays: 7, nowMs: now, apply: false });
    assert.equal(preview.dry_run, true);
    assert.equal(preview.eligible_jobs, 1);
    assert.equal(preview.skipped_active_or_recent, 1);
    assert.equal(preview.by_category.events_jsonl.files, 1);
    assert.equal(preview.by_category.attempt_results.files, 1);
    assert.equal(preview.by_category.delivered_notifications.files, 2);
    assert.equal(fs.existsSync(path.join(oldJobDir, 'events.jsonl')), true, 'Dry-run preview must not delete anything');

    const applied = pruneBridgeRuntimeCache({ dataRoots: [pruneData], policy: policyWithProbeHome, olderThanDays: 7, nowMs: now, apply: true });
    assert.equal(applied.dry_run, false);
    assert.equal(fs.existsSync(path.join(oldJobDir, 'events.jsonl')), false);
    assert.equal(fs.existsSync(path.join(oldJobDir, 'attempt-1.result.txt')), false);
    assert.equal(fs.existsSync(path.join(oldJobDir, 'notifications', '00000001.delivery.json')), false, 'Settled intermediate notifications are pruned');
    assert.equal(fs.existsSync(path.join(oldJobDir, 'notifications', '00000002.json')), true, 'Settled terminal event MUST be preserved to prevent notifier replay');
    assert.equal(fs.existsSync(path.join(oldJobDir, 'notifications', '00000002.delivery.json')), true, 'Settled terminal delivery receipt MUST be preserved');
    assert.equal(fs.existsSync(path.join(oldJobDir, 'notifications', '00000003.delivery.json')), true, 'Uncertain notifications must NEVER be pruned');
    assert.equal(fs.existsSync(path.join(oldJobDir, 'job.json')), true, 'Core job.json must be preserved');
    assert.equal(fs.existsSync(path.join(oldJobDir, 'receipt.json')), true, 'Core receipt.json must be preserved');
    assert.equal(fs.existsSync(path.join(oldJobDir, 'result.txt')), true, 'Core result.txt must be preserved');
    assert.equal(fs.existsSync(path.join(activeJobDir, 'events.jsonl')), true, 'Active/running jobs must NEVER be pruned');

    // Also verify handoffsOnly pruning cleans expired archive handoffs (>60d) and old review packets (>7d)
    // while NEVER touching unpruned Codex jobs, probe logs, or a separate policy handoff.storage_dir!
    const { resolveHandoffDir, formatLocalDateFolder, formatLocalStamp } = require('../src/handoff.cjs');
    const handoffStorage = path.join(f.root, 'handoff-prune-root');
    const separatePolicyHandoffRoot = path.join(f.root, 'handoff-policy-root');
    const separateDir = resolveHandoffDir({}, { project: f.project, data: pruneData }, f.project, { storageDir: separatePolicyHandoffRoot });
    const separateExpired = path.join(separateDir, 'archive', formatLocalDateFolder(now - 65 * DAY_MS, 'day'), `${formatLocalStamp(now - 65 * DAY_MS)}-seq0-00001111.md`);
    fs.mkdirSync(path.dirname(separateExpired), { recursive: true });
    fs.writeFileSync(separateExpired, 'other storage', 'utf8');
    fs.utimesSync(separateExpired, new Date(now - 65 * DAY_MS), new Date(now - 65 * DAY_MS));
    fs.writeFileSync(path.join(separateDir, 'LATEST.md'), '# separate\n', 'utf8');

    // Create another old completed job (10d old) and an extra probe log to verify handoffsOnly leaves them untouched
    const oldJob2 = path.join(pruneData, 'jobs', 'cccccccccccccccccccccccc');
    fs.mkdirSync(oldJob2, { recursive: true });
    fs.writeFileSync(path.join(oldJob2, 'job.json'), JSON.stringify({ job_id: 'cccccccccccccccccccccccc', status: 'completed', ended_at: relIso(now, -10 * DAY_MS) }), 'utf8');
    fs.writeFileSync(path.join(oldJob2, 'receipt.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(oldJob2, 'events.jsonl'), 'keep-when-handoffs-only', 'utf8');

    const projHandoffDir = resolveHandoffDir({}, { project: f.project, data: pruneData }, f.project, { storageDir: handoffStorage });
    const oldArchMs = now - 65 * DAY_MS;
    const oldRevMs = now - 10 * DAY_MS;
    const recentActMs = now - 2 * DAY_MS;
    const oldArchFile = path.join(projHandoffDir, 'archive', formatLocalDateFolder(oldArchMs, 'day'), `${formatLocalStamp(oldArchMs)}-seq1-aaaa1111.md`);
    const oldRevFile = path.join(projHandoffDir, 'reviews', formatLocalDateFolder(oldRevMs, 'day'), `${formatLocalStamp(oldRevMs)}-review-diff-bbbb2222.md`);
    const recentActFile = path.join(projHandoffDir, 'active', formatLocalDateFolder(recentActMs, 'day'), `${formatLocalStamp(recentActMs)}-seq2-cccc3333.md`);
    const latestDoc = path.join(projHandoffDir, 'LATEST.md');
    for (const [fp, ts] of [[oldArchFile, oldArchMs], [oldRevFile, oldRevMs], [recentActFile, recentActMs], [latestDoc, recentActMs]]) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, 'doc', 'utf8');
      fs.utimesSync(fp, new Date(ts), new Date(ts));
    }
    const policyWithSeparateHandoff = { ...policyWithProbeHome, handoff: { ...(policyWithProbeHome.handoff || {}), storage_dir: separatePolicyHandoffRoot } };
    const hPreview = pruneBridgeRuntimeCache({ dataRoots: [pruneData], handoffStorageDir: handoffStorage, handoffsOnly: true, policy: policyWithSeparateHandoff, nowMs: now, apply: false });
    assert.equal(hPreview.handoffs_only, true);
    assert.equal(hPreview.scanned_jobs, 0, 'handoffsOnly must skip scanning Codex jobs');
    assert.equal(hPreview.handoffs.deleted_archived_handoffs, 1);
    assert.equal(hPreview.handoffs.deleted_review_packets, 1);
    assert.equal(fs.existsSync(oldArchFile), true);
    const hApplied = pruneBridgeRuntimeCache({ dataRoots: [pruneData], handoffStorageDir: handoffStorage, handoffsOnly: true, policy: policyWithSeparateHandoff, nowMs: now, apply: true });
    assert.equal(hApplied.handoffs.deleted_archived_handoffs, 1);
    assert.equal(hApplied.handoffs.deleted_review_packets, 1);
    assert.equal(fs.existsSync(oldArchFile), false);
    assert.equal(fs.existsSync(oldRevFile), false);
    assert.equal(fs.existsSync(recentActFile), true);
    assert.equal(fs.existsSync(latestDoc), true);
    assert.equal(fs.existsSync(path.join(oldJob2, 'events.jsonl')), true, 'handoffsOnly must NEVER prune Codex job files');
    assert.equal(fs.existsSync(separateExpired), true, 'Explicit handoffStorageDir must NOT touch separate policy handoff.storage_dir');
  }
});

test('apply_to_unregistered_projects enables flexible local AGY guard across unregistered projects while always exempting bridge self and keeping codex_run registered-only', async t => {
  const f = fixture(t);
  const now = Date.now();
  const relIso = (ms, deltaMs) => new Date(ms + deltaMs).toISOString();
  const unregisteredProject = path.join(f.root, 'other-business-app');
  const fakeBridgeRoot = path.join(f.root, 'bridge-self-repo');
  fs.mkdirSync(unregisteredProject, { recursive: true });
  fs.mkdirSync(fakeBridgeRoot, { recursive: true });

  const projects = [{ project: f.project, data: f.data, review_category: 'general' }];
  const markerFile = path.join(f.root, 'runtime', 'unregistered-ctx-state.json');
  const guardStateFile = path.join(f.root, 'runtime', 'unregistered-guard.json');
  const cachePath = path.join(path.dirname(f.policyPath), 'quota-cache.json');

  // Enable via Mode CLI (`global-guard --enabled true`) and verify persistence
  const toggleOut = JSON.parse(await runModeCli(['global-guard', '--enabled', 'true', '--policy', f.policyPath]));
  assert.equal(toggleOut.apply_to_unregistered_projects, true);

  // Configure Claude pool + high AGY 5h usage to verify unregistered projects stay non-blocking on AGY quota
  const pol = loadRoutingPolicy(f.policyPath);
  saveRoutingPolicy(f.policyPath, {
    ...pol,
    default_mode: 'codex', // Even if global mode is codex, unregistered project allows direct local AGY!
    agy_guard: { ...pol.agy_guard, review_gate: 'strict', max_same_error_failures: 3 },
    agy_model_pools: {
      claude: {
        match: 'claude',
        default_model: 'claude-sonnet-5-5-high',
        review_model: 'claude-opus-5-5-high',
        weekly_protect_used_percent: 90,
        buffer_unlock_window_hours: 6,
        window_5h_caution_percent: 75,
        window_5h_protect_percent: 88
      }
    }
  });
  writeQuotaCache(cachePath, {
    fetched_at: relIso(now, -30_000),
    codex_pacing: { available: true, used_percent: 10, remaining_percent: 90, window_active: true, resets_at: relIso(now, 5 * 86400_000) },
    agy_external: {
      available: true,
      source: 'agy_cli_usage',
      five_hour_used_percent: 92,
      five_hour_resets_at: relIso(now, 2 * 3600_000),
      weekly_used_percent: 40,
      weekly_resets_at: relIso(now, 4 * 86400_000),
      pools: {
        claude: { weekly_used_percent: 15, weekly_resets_at: relIso(now, 5 * 86400_000), five_hour_used_percent: 0 }
      }
    }
  });

  const opts = { policyPath: f.policyPath, markerFile, guardStateFile, bridgeRoot: fakeBridgeRoot, nowMs: now, agyQuotaCachePath: cachePath };

  // 1. Bridge repo itself MUST always be completely exempt
  assert.deepEqual(contextHook({ hookEventName: 'SessionStart', conversationId: 'aaaa1111-1111-1111-1111-111111111111', workspacePaths: [fakeBridgeRoot] }, projects, opts), {});
  const selfExec = bindOrigin({ conversationId: 'aaaa1111-1111-1111-1111-111111111111', workspacePaths: [fakeBridgeRoot], toolCall: { name: 'edit_file', args: { Path: 'src/server.cjs' } } }, projects, opts);
  assert.equal(selfExec.decision, 'allow');
  assert.equal(selfExec.reason, undefined);

  // 2. Unregistered project receives context injection describing flexible direct local AGY execution + Claude pool
  const ctx = contextHook({ hookEventName: 'PreInvocation', conversationId: 'bbbb2222-2222-2222-2222-222222222222', workspacePaths: [unregisteredProject] }, projects, opts);
  assert.equal(ctx.injectSteps.length, 1);
  assert.match(ctx.injectSteps[0].systemMessage.systemMessage, /本机 Antigravity 直接执行/);
  assert.match(ctx.injectSteps[0].systemMessage.systemMessage, /claude池/);

  // 3. Unregistered project allows direct local edit_file even when AGY 5h=92% & global default_mode=codex & review_gate=strict (advisory only, never deadlocks!)
  const localEdit = bindOrigin({ conversationId: 'bbbb2222-2222-2222-2222-222222222222', workspacePaths: [unregisteredProject], toolCall: { name: 'edit_file', args: { Path: 'app.py' } } }, projects, opts);
  assert.equal(localEdit.decision, 'allow');
  assert.match(localEdit.reason || '', /AGY 额度提醒/);

  // 4. External unauthenticated Claude CLI is still blocked on unregistered project
  const extBlock = bindOrigin({ conversationId: 'bbbb2222-2222-2222-2222-222222222222', workspacePaths: [unregisteredProject], toolCall: { name: 'run_command', args: { CommandLine: 'claude -p "review this"' } } }, projects, opts);
  assert.equal(extBlock.decision, 'deny');

  // 5. Smart loop guard works via postToolHook + bindOrigin on unregistered project
  const convLoop = 'cccc3333-3333-3333-3333-333333333333';
  for (let i = 0; i < 3; i++) {
    postToolHook({
      conversationId: convLoop,
      workspacePaths: [unregisteredProject],
      lastUserInput: 'fix build',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm run build' } },
      error: 'SyntaxError: unexpected token at line 42'
    }, projects, opts);
  }
  const loopTripped = bindOrigin({ conversationId: convLoop, workspacePaths: [unregisteredProject], lastUserInput: 'fix build', toolCall: { name: 'edit_file', args: { Path: 'index.js' } } }, projects, opts);
  assert.equal(loopTripped.decision, 'deny');
  assert.match(loopTripped.reason || '', /AGY_LOOP_GUARD/);

  // 6. codex_run remains registered-project-only (security boundary preserved)
  const codexDenied = bindOrigin({ conversationId: 'bbbb2222-2222-2222-2222-222222222222', workspacePaths: [unregisteredProject], toolCall: { name: 'codex_run', args: { prompt: 'do work' } } }, projects, opts);
  assert.equal(codexDenied.decision, 'deny');
  assert.match(codexDenied.reason || '', /没有已登记的 Codex 执行根/);
});

test('advanceResetAnchor is O(1) across huge epochs, detectAgyKeyringLastWrittenMsAsync works, and agy-guard skips unnecessary job scans + reclaims stale locks', async t => {
  const {
    DEFAULT_AGY_KEYRING_TIMEOUT_MS,
    advanceResetAnchor,
    detectAgyKeyringLastWrittenMs,
    detectAgyKeyringLastWrittenMsAsync,
    resolveInterceptGraceMs
  } = require('../src/routing-policy.cjs');
  const { withGuardLock, checkAgyExecutionGate, recordToolOutcome, loadGuardState } = require('../src/agy-guard.cjs');

  // 0. Slow silent OAuth refresh grace window (>=8s gets 25s silent write-back grace; <8s fast auth drop stays 600ms)
  assert.equal(resolveInterceptGraceMs(500), 600);
  assert.equal(resolveInterceptGraceMs(7999), 600);
  assert.equal(resolveInterceptGraceMs(8000), 25000);
  assert.equal(resolveInterceptGraceMs(10500), 25000);
  assert.equal(resolveInterceptGraceMs(10500, 80), 80);

  // 1. O(1) advanceResetAnchor boundary & epoch=0 safety
  const win5h = 5 * 3600 * 1000;
  const nowMs = Date.now();
  const t0 = Date.now();
  const nextFromZero = advanceResetAnchor(0, win5h, nowMs);
  assert.ok(Date.now() - t0 < 50, 'advanceResetAnchor must not loop linearly from epoch 0');
  assert.ok(nextFromZero > nowMs && nextFromZero <= nowMs + win5h);
  assert.equal(advanceResetAnchor(1000, 500, 1000), 1500);
  assert.equal(advanceResetAnchor(1000, 500, 1499), 1500);
  assert.equal(advanceResetAnchor(1000, 500, 1500), 2000);
  assert.equal(advanceResetAnchor(2000, 500, 1500), 2000);
  assert.equal(advanceResetAnchor(NaN, 500, 1500), null);

  // 2. Sync & async keyring helpers use 30s default timeout, honor overrides, and obey test-root guard
  assert.equal(DEFAULT_AGY_KEYRING_TIMEOUT_MS, 30000);
  assert.equal(detectAgyKeyringLastWrittenMs({ keyringLastWrittenMs: 123456789, timeoutMs: 15000 }), 123456789);
  assert.equal(detectAgyKeyringLastWrittenMs({ timeoutMs: 15000 }), null);
  assert.equal(await detectAgyKeyringLastWrittenMsAsync({ keyringLastWrittenMs: 123456789, timeoutMs: 15000 }), 123456789);
  assert.equal(await detectAgyKeyringLastWrittenMsAsync({ timeoutMs: 15000 }), null);

  // 3. agy-guard skips jobs/ directory scan in advisory mode for general projects
  const f = fixture(t);
  const badJobsDir = path.join(f.data, 'jobs');
  fs.mkdirSync(badJobsDir, { recursive: true });
  const origReaddir = fs.readdirSync;
  let jobsScanned = 0;
  fs.readdirSync = (...args) => {
    if (String(args[0]) === badJobsDir) jobsScanned++;
    return origReaddir(...args);
  };
  try {
    const generalGate = checkAgyExecutionGate(
      { conversationId: 'dddd4444-4444-4444-4444-444444444444', toolCall: { name: 'edit_file', args: { Path: 'a.js' } } },
      { project: f.project, data: f.data },
      { review_category: 'general', agy_guard: { review_gate: 'advisory', review_valid_hours: 12, max_same_error_failures: 3, max_consecutive_failures: 8 } },
      { guardStateFile: path.join(f.data, 'guard.json'), nowMs }
    );
    assert.equal(generalGate.blocked, false);
    assert.equal(jobsScanned, 0, 'general project in advisory mode must not scan jobs/');

    const quantGate = checkAgyExecutionGate(
      { conversationId: 'dddd4444-4444-4444-4444-444444444444', toolCall: { name: 'edit_file', args: { Path: 'a.py' } } },
      { project: f.project, data: f.data },
      { review_category: 'quant', agy_guard: { review_gate: 'advisory', review_valid_hours: 12, max_same_error_failures: 3, max_consecutive_failures: 8 } },
      { guardStateFile: path.join(f.data, 'guard.json'), nowMs }
    );
    assert.equal(quantGate.blocked, false);
    assert.equal(jobsScanned, 1, 'quant project in advisory mode still checks recent review');
  } finally {
    fs.readdirSync = origReaddir;
  }

  // 4. withGuardLock reclaims dead-PID stale lock and persists state cleanly
  const stateFile = path.join(f.data, 'locked-guard.json');
  const lockFile = `${stateFile}.lock`;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, at: Date.now() }), 'utf8');
  const rec = recordToolOutcome(
    { conversationId: 'eeee5555-5555-5555-5555-555555555555', lastUserInput: 'run tests', toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, error: 'boom' },
    { project: f.project, data: f.data },
    { agy_guard: { max_same_error_failures: 3, max_consecutive_failures: 8 } },
    { guardStateFile: stateFile, nowMs }
  );
  assert.equal(rec.recorded, true);
  assert.equal(fs.existsSync(lockFile), false, 'lock file cleaned up after recordToolOutcome');
  assert.equal(loadGuardState(stateFile).conversations['eeee5555-5555-5555-5555-555555555555'].consecutive_failures, 1);

  const lockVal = withGuardLock(stateFile, () => 'inside');
  assert.equal(lockVal, 'inside');
  assert.equal(fs.existsSync(lockFile), false);
});

test('normalized parameter catalog, config/bridge-params.default.json alignment, and Mode.ps1 params CLI work end to end', async t => {
  const { buildDefaultTemplate, PARAM_CATALOG } = require('../src/routing-policy.cjs');
  const f = fixture(t);

  // 1. Repo default parameter file stays 100% aligned with param-catalog.cjs
  const repoDefault = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'bridge-params.default.json'), 'utf8'));
  assert.deepEqual(repoDefault, buildDefaultTemplate());
  assert.equal(repoDefault.policy_reload_interval_seconds, 1200);
  assert.equal(repoDefault.pacing.enforce_codex_priority, 'advisory');
  assert.equal(repoDefault.pacing.drain_window_hours, 24);
  assert.equal(repoDefault.pacing.drain_min_remaining_percent, 1);
  assert.equal(repoDefault.agy_pacing.drain_window_hours, 24);
  assert.equal(repoDefault.agy_pacing.drain_protect_used_percent, 95);
  assert.equal(repoDefault.agy_pacing.buffer_unlock_window_hours, 6);
  assert.equal(repoDefault.agy_pacing.drain_min_remaining_percent, 1);
  assert.equal(repoDefault.agy_pacing.emergency_downgrade_enabled, false);
  assert.equal(repoDefault.agy_probe.slow_oauth_grace_ms, 25000);

  // 2. Mode.ps1 params list / get / set / reset / export
  const listed = JSON.parse(await runModeCli(['params', 'list', '--group', 'agy_probe', '--policy', f.policyPath]));
  assert.equal(listed.count, PARAM_CATALOG.filter(p => p.group === 'agy_probe').length);
  assert.ok(listed.params.some(p => p.key === 'agy_probe.slow_oauth_grace_ms' && p.value === 25000));

  const setOut = JSON.parse(await runModeCli(['params', 'set', '--key', 'agy_probe.slow_oauth_grace_ms', '--value', '30000', '--policy', f.policyPath]));
  assert.equal(setOut.value, 30000);
  const got = JSON.parse(await runModeCli(['params', 'get', '--key', 'agy_probe.slow_oauth_grace_ms', '--policy', f.policyPath]));
  assert.equal(got.value, 30000);
  assert.equal(got.modified, true);

  // Reject out-of-range and unknown parameter keys
  await assert.rejects(() => runModeCli(['params', 'set', '--key', 'agy_probe.slow_oauth_grace_ms', '--value', '999999', '--policy', f.policyPath]), /<= 90000/);
  await assert.rejects(() => runModeCli(['params', 'set', '--key', 'unknown.key', '--value', '1', '--policy', f.policyPath]), /Unknown parameter/);

  // Array parameter parsing via comma-separated input
  const arrSet = JSON.parse(await runModeCli(['params', 'set', '--key', 'agy_probe.retry_delays_ms', '--value', '1000,2000', '--policy', f.policyPath]));
  assert.deepEqual(arrSet.value, [1000, 2000]);

  // Reset single key and export template
  const resetOne = JSON.parse(await runModeCli(['params', 'reset', '--key', 'agy_probe.slow_oauth_grace_ms', '--policy', f.policyPath]));
  assert.equal(resetOne.value, 25000);
  const outTemplate = path.join(f.root, 'exported-params.json');
  const exp = JSON.parse(await runModeCli(['params', 'export', '--out', outTemplate, '--policy', f.policyPath]));
  assert.equal(exp.state, 'exported');
  assert.deepEqual(JSON.parse(fs.readFileSync(outTemplate, 'utf8')), buildDefaultTemplate());
});

test('loadRoutingPolicy caches in memory for 20 minutes without IO and skips readFileSync when file is unchanged', t => {
  const { clearRoutingPolicyCache } = require('../src/routing-policy.cjs');
  const f = fixture(t);
  clearRoutingPolicyCache(f.policyPath);

  const t0 = Date.now();
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 5 } }, { nowMs: t0 });
  clearRoutingPolicyCache(f.policyPath);

  let statCalls = 0;
  let readCalls = 0;
  const countingFs = {
    statSync: (...args) => { statCalls += 1; return fs.statSync(...args); },
    readFileSync: (...args) => { readCalls += 1; return fs.readFileSync(...args); }
  };

  // 1. Cold load: 1 stat + 1 read
  const p1 = loadRoutingPolicy(f.policyPath, { nowMs: t0, fs: countingFs });
  assert.equal(p1.source, 'file');
  assert.equal(p1.pacing.plan_days, 5);
  assert.equal(p1.policy_reload_interval_seconds, 1200);
  assert.equal(statCalls, 1);
  assert.equal(readCalls, 1);

  // Mutating returned object must NOT pollute the in-process cache
  p1.pacing.plan_days = 99;

  // 2. Within 20-minute interval (19m59s later): ZERO statSync and ZERO readFileSync
  const p2 = loadRoutingPolicy(f.policyPath, { nowMs: t0 + (1200 - 1) * 1000, fs: countingFs });
  assert.equal(p2.pacing.plan_days, 5);
  assert.equal(statCalls, 1);
  assert.equal(readCalls, 1);

  // 3. After 20 minutes with unchanged file: 1 lightweight statSync, still ZERO extra readFileSync
  const p3 = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 1200 * 1000, fs: countingFs });
  assert.equal(p3.pacing.plan_days, 5);
  assert.equal(statCalls, 2);
  assert.equal(readCalls, 1);

  // 4. Subsequent call within the new 20-minute window: ZERO statSync / ZERO readFileSync again
  const p4 = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 1800 * 1000, fs: countingFs });
  assert.equal(p4.pacing.plan_days, 5);
  assert.equal(statCalls, 2);
  assert.equal(readCalls, 1);

  // 5. External edit on disk: still ignored during throttle window, then picked up once 20m elapses
  const externalRaw = JSON.parse(fs.readFileSync(f.policyPath, 'utf8'));
  externalRaw.pacing.plan_days = 1;
  externalRaw.updated_at = new Date(t0 + 1900 * 1000).toISOString();
  fs.writeFileSync(f.policyPath, JSON.stringify(externalRaw, null, 2) + '\n', 'utf8');
  const bumpedSec = Math.floor((t0 + 2500 * 1000) / 1000);
  fs.utimesSync(f.policyPath, bumpedSec, bumpedSec);

  const pBeforeWindow = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 2399 * 1000, fs: countingFs });
  assert.equal(pBeforeWindow.pacing.plan_days, 5);
  assert.equal(statCalls, 2);
  assert.equal(readCalls, 1);

  const pAfterWindow = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 2400 * 1000, fs: countingFs });
  assert.equal(pAfterWindow.pacing.plan_days, 1);
  assert.equal(statCalls, 3);
  assert.equal(readCalls, 2);

  // 6. forceReload bypasses the 20-minute throttle immediately
  externalRaw.pacing.plan_days = 3;
  fs.writeFileSync(f.policyPath, JSON.stringify(externalRaw, null, 2) + '\n', 'utf8');
  const pForced = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 2405 * 1000, forceReload: true, fs: countingFs });
  assert.equal(pForced.pacing.plan_days, 3);
  assert.equal(statCalls, 4);
  assert.equal(readCalls, 3);

  // 7. Same-process saveRoutingPolicy immediately updates cache so next load takes 0 IO
  saveRoutingPolicy(f.policyPath, { ...pForced, pacing: { ...pForced.pacing, plan_days: 2 } }, { nowMs: t0 + 2500 * 1000 });
  const pAfterSave = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 2501 * 1000, fs: countingFs });
  assert.equal(pAfterSave.pacing.plan_days, 2);
  assert.equal(statCalls, 4);
  assert.equal(readCalls, 3);

  // 8. Deleted file falls back to default once check interval elapses
  fs.unlinkSync(f.policyPath);
  const pDeleted = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 3800 * 1000, fs: countingFs });
  assert.equal(pDeleted.source, 'default');
  assert.equal(pDeleted.pacing.plan_days, 5);
  assert.equal(statCalls, 5);
  assert.equal(readCalls, 3);

  // 9. ENOENT -> file created is picked up immediately under reloadIntervalSeconds: 0
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), default_mode: 'agy', pacing: { ...defaultPolicy().pacing, plan_days: 4 } }, { nowMs: t0 + 3900 * 1000 });
  clearRoutingPolicyCache(f.policyPath);
  fs.unlinkSync(f.policyPath);
  const pMissing = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 3950 * 1000, reloadIntervalSeconds: 0 });
  assert.equal(pMissing.source, 'default');
  const createdRaw = { ...defaultPolicy(), default_mode: 'agy', pacing: { ...defaultPolicy().pacing, plan_days: 4 } };
  fs.writeFileSync(f.policyPath, JSON.stringify(createdRaw, null, 2) + '\n', 'utf8');
  const pAppeared = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 3951 * 1000, reloadIntervalSeconds: 0 });
  assert.equal(pAppeared.source, 'file');
  assert.equal(pAppeared.default_mode, 'agy');
  assert.equal(pAppeared.pacing.plan_days, 4);

  // 10. Corrupt JSON -> fallback_after_error -> repaired JSON self-heals immediately under reloadIntervalSeconds: 0
  fs.writeFileSync(f.policyPath, '{corrupt-json', 'utf8');
  const bumpedErr = Math.floor((t0 + 4000 * 1000) / 1000);
  fs.utimesSync(f.policyPath, bumpedErr, bumpedErr);
  const pCorrupt = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 4001 * 1000, reloadIntervalSeconds: 0 });
  assert.equal(pCorrupt.source, 'fallback_after_error');
  assert.ok(pCorrupt.load_error);
  fs.writeFileSync(f.policyPath, JSON.stringify({ ...defaultPolicy(), default_mode: 'codex' }, null, 2) + '\n', 'utf8');
  const bumpedHeal = Math.floor((t0 + 4010 * 1000) / 1000);
  fs.utimesSync(f.policyPath, bumpedHeal, bumpedHeal);
  const pHealed = loadRoutingPolicy(f.policyPath, { nowMs: t0 + 4011 * 1000, reloadIntervalSeconds: 0 });
  assert.equal(pHealed.source, 'file');
  assert.equal(pHealed.default_mode, 'codex');

  // 11. Same mtimeMs + size but different ctimeMs or ino triggers reload under reloadIntervalSeconds: 0
  let fakeStat = { mtimeMs: 1000, size: 100, ctimeMs: 1000, ino: 10 };
  let fakeBody = JSON.stringify({ ...defaultPolicy(), default_mode: 'auto' });
  const fakeStatFs = {
    statSync: () => ({ ...fakeStat }),
    readFileSync: () => fakeBody
  };
  const fakePath = path.join(f.root, 'fake-stat-policy.json');
  clearRoutingPolicyCache(fakePath);
  assert.equal(loadRoutingPolicy(fakePath, { nowMs: t0, fs: fakeStatFs, reloadIntervalSeconds: 0 }).default_mode, 'auto');
  fakeStat = { mtimeMs: 1000, size: 100, ctimeMs: 2000, ino: 11 };
  fakeBody = JSON.stringify({ ...defaultPolicy(), default_mode: 'agy' });
  assert.equal(loadRoutingPolicy(fakePath, { nowMs: t0 + 100, fs: fakeStatFs, reloadIntervalSeconds: 0 }).default_mode, 'agy');
});

test('Broker.quota keeps 1200s throttle in background mode and reloads immediately in interactive mode', async t => {
  const { clearRoutingPolicyCache } = require('../src/routing-policy.cjs');
  const f = fixture(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const futureResetIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();
  const probeScript = path.join(f.root, 'probe-bg-vs-fg.cjs');
  fs.writeFileSync(probeScript, `console.log(JSON.stringify({ remaining_percent: 80, reset_at: ${JSON.stringify(futureResetIso)}, source: "fixture-probe" }));\n`, 'utf8');
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), default_mode: 'auto', policy_reload_interval_seconds: 1200, agy_quota_command: [process.execPath, probeScript] }, { nowMs });
  clearRoutingPolicyCache(f.policyPath);

  const mockMetadata = async () => ({
    ordinaryUsageAllowed: true,
    rateLimits: { planType: 'pro', primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: nowSec + 120 * 3600 } }
  });
  const broker = new Broker({ project: f.project, data: f.data, routing_config_file: f.policyPath }, mockMetadata);
  const baseInput = {
    brain_dir: path.join(f.root, 'empty-brain'),
    codex_sessions_dir: path.join(f.root, 'empty-codex'),
    cc_switch_accounts_file: path.join(f.root, 'missing-cc.json'),
    keyring_last_written_ms: null
  };

  // Seed in-process POLICY_CACHE and quota cache
  const initial = await broker.quota({ ...baseInput, refresh: true, nowMs });
  assert.equal(initial.mode, 'auto');

  // External disk write switching default_mode to 'agy' without clearing POLICY_CACHE
  const ext = JSON.parse(fs.readFileSync(f.policyPath, 'utf8'));
  ext.default_mode = 'agy';
  fs.writeFileSync(f.policyPath, JSON.stringify(ext, null, 2) + '\n', 'utf8');
  const bumped = nowSec + 20;
  fs.utimesSync(f.policyPath, bumped, bumped);

  // Background poll within 1200s window stays throttled (sees 'auto')
  const bg = await broker.quota({ ...baseInput, background: true, nowMs: nowMs + 5000 });
  assert.equal(bg.mode, 'auto');

  // Interactive call validates statSync immediately (sees 'agy')
  const fg = await broker.quota({ ...baseInput, background: false, nowMs: nowMs + 6000 });
  assert.equal(fg.mode, 'agy');
});

test('cached codex_pacing recomputes purely in memory when pacing.plan_days changes without re-probing', async t => {
  const { recomputeCodexPacing, resolveSharedQuotaSnapshot } = require('../src/routing-policy.cjs');
  const f = fixture(t);
  const now = Date.now();
  const HOUR_MS = 3600000;

  // 7-day window (168h), 156h remaining => 12h elapsed. Used = 15%.
  // Under plan_days=5 (120h): target = 10%, delta = +5% => balanced.
  // Under plan_days=1 (24h):  target = 50%, delta = -35% => codex_priority.
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 5 } }, { nowMs: now });

  let metadataCalls = 0;
  const mockMetadata = async (_settings, method) => {
    assert.equal(method, 'account/rateLimits/read');
    metadataCalls += 1;
    return {
      ordinaryUsageAllowed: true,
      rateLimits: {
        planType: 'pro',
        primary: {
          usedPercent: 15,
          windowDurationMins: 10080,
          resetsAt: (now + 156 * HOUR_MS) / 1000
        }
      }
    };
  };

  const broker = new Broker({ project: f.project, data: f.data, routing_config_file: f.policyPath }, mockMetadata);
  const q5 = await broker.quota({ nowMs: now, agy_bin: path.join(f.root, 'missing-agy.exe') });
  assert.equal(metadataCalls, 1);
  assert.equal(q5.codex_pacing.plan_days, 5);
  assert.equal(q5.codex_pacing.target_used_percent, 10);
  assert.equal(q5.codex_pacing.pacing_delta, 5);
  assert.equal(q5.codex_pacing.band, 'balanced');

  // Switch plan_days to 1 while quota-cache.json is still fresh; Broker.quota & resolveSharedQuotaSnapshot must recompute in memory with 0 new probes
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 1 } }, { nowMs: now + 1000 });
  const q1 = await broker.quota({ nowMs: now + 1000, agy_bin: path.join(f.root, 'missing-agy.exe') });
  assert.equal(metadataCalls, 1, 'cached quota must not trigger a new app-server probe');
  assert.equal(q1.cached, true);
  assert.equal(q1.codex_pacing.plan_days, 1);
  assert.equal(q1.codex_pacing.target_used_percent, 50);
  assert.equal(q1.codex_pacing.pacing_delta, -35);
  assert.equal(q1.codex_pacing.band, 'codex_priority');
  assert.equal(q1.codex_pacing.source, 'app_server');

  const pol1 = resolveProjectPolicy(loadRoutingPolicy(f.policyPath, { nowMs: now + 2000 }), { project: f.project });
  const snap = resolveSharedQuotaSnapshot({ project: f.project, data: f.data }, pol1, { policyPath: f.policyPath, nowMs: now + 2000 });
  assert.equal(snap.reused_shared_cache, true);
  assert.equal(snap.codexPacing.plan_days, 1);
  assert.equal(snap.codexPacing.band, 'codex_priority');

  // Fractional plan_days (0.5 day = 12h): 12h elapsed => target = 100%, delta = -85%
  const halfSet = JSON.parse(await runModeCli(['params', 'set', '--key', 'pacing.plan_days', '--value', '0.5', '--policy', f.policyPath]));
  assert.equal(halfSet.value, 0.5);
  await assert.rejects(() => runModeCli(['params', 'set', '--key', 'pacing.plan_days', '--value', '0.05', '--policy', f.policyPath]), />= 0\.1/);
  const qHalf = await broker.quota({ nowMs: now + 3000, agy_bin: path.join(f.root, 'missing-agy.exe') });
  assert.equal(metadataCalls, 1);
  assert.equal(qHalf.codex_pacing.plan_days, 0.5);
  assert.equal(qHalf.codex_pacing.target_used_percent, 100);
  assert.equal(qHalf.codex_pacing.pacing_delta, -85);
  assert.equal(qHalf.codex_pacing.band, 'codex_priority');

  // Edge cases: unactivated 0% window and passed reset rollover
  const unactivated = recomputeCodexPacing({
    available: true,
    window_active: false,
    used_percent: 0,
    window_minutes: 10080,
    resets_at: null,
    hard_limited: false,
    source: 'app_server'
  }, { plan_days: 1 }, now);
  assert.equal(unactivated.window_active, false);
  assert.equal(unactivated.used_percent, 0);
  assert.equal(unactivated.plan_days, 1);

  const rolledOver = recomputeCodexPacing({
    available: true,
    window_active: true,
    used_percent: 88,
    window_minutes: 10080,
    resets_at: new Date(now - 60000).toISOString(),
    hard_limited: false,
    ordinary_usage_allowed: true,
    source: 'app_server'
  }, { plan_days: 1 }, now);
  assert.equal(rolledOver.window_active, false);
  assert.equal(rolledOver.used_percent, 0);
  assert.equal(rolledOver.plan_days, 1);
});

test('auto mode enforces Codex priority writes while preserving read-only, explicit AGY override, and linked Git worktree codex_run', t => {
  const f = fixture(t);
  const { withinProjectOrWorktree } = require('../src/server.cjs');
  const now = Date.parse('2026-06-10T12:00:00Z');
  const cachePath = path.join(f.data, 'quota-cache.json');
  const projects = [{ project: f.project, data: f.data, review_category: 'quant' }];
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  // Seed Codex behind pace (11% used vs 78% target => codex_priority) while AGY is low (10% 5h / 22% 7d)
  writeQuotaCache(cachePath, {
    codex_pacing: {
      available: true,
      window_active: true,
      plan_days: 0.5,
      used_percent: 11,
      remaining_percent: 89,
      elapsed_percent: 78,
      target_used_percent: 78,
      pacing_delta: -67,
      band: 'codex_priority',
      hard_limited: false,
      resets_at: new Date(now + 158 * 3600000).toISOString(),
      hours_until_reset: 158,
      window_minutes: 10080
    },
    agy_usage: { available: true, window_5h: { total_tokens: 100000 }, window_7d: { total_tokens: 200000 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: {
      available: true,
      five_hour_used_percent: 10,
      five_hour_resets_at: new Date(now + 2 * 3600000).toISOString(),
      weekly_used_percent: 22,
      weekly_resets_at: new Date(now + 108 * 3600000).toISOString(),
      buckets: {
        'gemini-5h': { id: 'gemini-5h', window: '5h', window_active: true, used_percent: 10, remaining_percent: 90, resets_at: new Date(now + 2 * 3600000).toISOString() },
        'gemini-weekly': { id: 'gemini-weekly', window: 'weekly', window_active: true, used_percent: 22, remaining_percent: 78, resets_at: new Date(now + 108 * 3600000).toISOString() }
      }
    },
    fetched_at: new Date(now).toISOString()
  });
  // 0. Default auto mode (advisory) allows AGY execution with non-blocking guidance note
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 0.5 } });
  const opts = { policyPath: f.policyPath, cachePath, nowMs: now };
  const advisoryEdit = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(advisoryEdit.decision, 'allow');
  assert.match(advisoryEdit.reason, /\[优先 Codex 引导\]/);
  const advisorySub = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '写代码', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Coder', Prompt: 'edit' } } }, projects, opts);
  assert.equal(advisorySub.decision, 'allow');
  assert.match(advisorySub.reason, /\[优先 Codex 引导\]/);

  // 1. Explicit enforce_codex_priority=writes redirects AGY file edit / coding subagent / run_workflow to codex_run
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 0.5, enforce_codex_priority: 'writes' } });

  const deniedEdit = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(deniedEdit.decision, 'deny');
  assert.match(deniedEdit.reason, /\[CODEX_PRIORITY_ROUTE\]/);

  const deniedSub = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '写代码', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Coder', Prompt: 'edit' } } }, projects, opts);
  assert.equal(deniedSub.decision, 'deny');
  assert.match(deniedSub.reason, /\[CODEX_PRIORITY_ROUTE\]/);

  // 2. Read-only research subagent, run_command (in writes mode), and explicit user AGY request stay allowed
  const allowedResearch = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '排查一下', toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Scan', Prompt: 'read' } } }, projects, opts);
  assert.equal(allowedResearch.decision, 'allow');

  const allowedCmd = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '查一下状态', toolCall: { name: 'run_command', args: { CommandLine: 'python check.py' } } }, projects, opts);
  assert.equal(allowedCmd.decision, 'allow');

  const explicitAgy = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '直接用 AGY 帮我改一下这个文件', toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(explicitAgy.decision, 'allow');

  const positiveCases = [
    '切到 AGY',
    '切换到 AGY',
    '用 AGY 改',
    'AGY 直接改吧',
    'Mode.ps1 set --mode agy',
    '为什么刚才切到 AGY 被拦？直接用 AGY 改',
    '不要走 Codex，直接用 AGY 改',
    '不要切回 Codex，改用 AGY',
    '不要直接切回 Codex',
    '刚才走 Codex 失败了，直接用 AGY 改',
    '直接用 AGY 修复这个 bug',
    'A1: 先在 AGY 里修完，后续再切回 Codex',
    'A1: 先在 AGY 里修完（完成后自动切回 Codex）',
    'A1: (Recommended) 授权临时切到 AGY 模式（Mode.ps1 set agy）直接完成 Wave 4b 修改、全量验证并统一部署 Wave 4 + 4b（完成后自动切回 auto）',
    '先用 AGY 改完再切回 Codex',
    'A1: 先在 AGY 里修完再切回 Codex',
    '在 Codex 配额不足时直接用 AGY 改',
    'Earlier I tried to use codex. Now switch to agy.',
    '直接用本地改',
    '交给自己直接改完',
    '不必等了直接执行 Mode.ps1 set --mode agy',
    "don't directly use codex",
    '由 AGY 改',
    '走 AGY',
    '留在 AGY',
    '先在 AGY 里修完（完成后，再切回 Codex）',
    '先用 AGY 改完，再切回 Codex',
    '先用 AGY 改完这个文件，再切回 Codex',
    '直接用 AGY 改，不要用自己写的正则',
    '不用 Codex',
    '如果 Codex 挂了直接用 AGY 改',
    '应该用 AGY 改',
    '没有任何问题直接用 AGY 改',
    '没有切到 AGY，帮我直接切到 AGY',
    '直接用 AGY 改，不要用 AGY 缓存',
    '先用 AGY 改，完成后，再切回 Codex',
    '先用 AGY 改完这个文件再切回 Codex',
    '先用 AGY 修完这个 bug 再切回 Codex',
    '切到 AGY，好吗？',
    '在 Codex 配额不足时用 AGY 改'
  ];
  for (const phrase of positiveCases) {
    const res = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: phrase, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
    assert.equal(res.decision, 'allow', `Expected explicit AGY phrase to allow: ${phrase}`);
  }
  const negativeCases = [
    '排查一下 AGY 配额显示不准的问题',
    '用本地缓存跑单测',
    '用 Codex 修一下 AGY 的缓存 bug',
    '不要用 AGY，交给 Codex 改',
    '别走 AGY',
    '不要切到 AGY',
    '不让 AGY 改',
    '别改用 AGY',
    '不改用 AGY',
    '别先用 AGY',
    '不要再用 AGY',
    '不要改用 AGY',
    '不要在 AGY 里改',
    '不要留在 AGY',
    '不要转到 AGY',
    '不想用 AGY',
    '不能用 AGY',
    '不要用本地改',
    '不要直接切到 AGY',
    '别再切到 AGY',
    '不要直接交给 AGY',
    '不要把任务交给 AGY',
    '不要 AGY 直接改',
    '禁止 AGY 直接执行',
    '不要用 Mode.ps1 set --mode agy',
    '不要用 scripts/Mode.ps1 set --mode agy',
    "don't run Mode.ps1 set --mode agy",
    "don't directly use agy",
    'must not use agy',
    'do not want to use agy',
    'remember not to use agy',
    'avoid agy',
    '不要自动切到 AGY',
    '系统会自动切到 AGY',
    '改用自己写的解析器',
    '直接用自己做的模板',
    '改用自己写好的脚本',
    '刚刚按你的选择执行了 Mode.ps1 set --mode agy（已写入 routing-policy.json），但随后 edit_file 仍被拦截',
    '先用 Codex 改完再切回 AGY',
    'Earlier I tried to use agy. Now switch to codex.',
    'Why did switch to agy fail?',
    'Earlier I tried to use agy and it failed',
    "don't use agy, use codex",
    'do not switch to agy',
    'should not use agy',
    'cannot use agy',
    '修一下 AGY 执行失败的 bug',
    '排查 AGY 写文件被拦的问题',
    '优化 AGY 处理慢',
    '排查为什么会自动切到 AGY',
    '为什么 Mode.ps1 set --mode agy 没生效',
    '排查 Mode.ps1 set --mode agy 不生效',
    '切到 antigravity-codex-bridge 分支',
    '用 antigravity-codex-bridge 的脚本',
    '改用本地缓存',
    '只用本地数据',
    '切换到本地分支',
    '让本地测试通过',
    '禁用 AGY',
    '停用 AGY',
    '弃用 AGY',
    '取消 AGY',
    '不建议用 AGY',
    '不需要用 AGY',
    '不应该用 AGY',
    '没必要用 AGY',
    '不用 AGY',
    '把路由 AGY 的逻辑改一下',
    '保留 AGY 缓冲配置',
    '调用 AGY 接口超时，加个重试',
    '清理一切 AGY 缓存',
    'avoid running Mode.ps1 set --mode agy',
    'stop using Mode.ps1 set --mode agy',
    '这个配置不在 Codex 里，改一下',
    '根因不在 Codex 侧，修一下',
    '怎么不用 Codex？',
    '取消 Codex 任务',
    '先用 Codex 改完（完成后，再切回 AGY）',
    '先用 Codex 改完，再切回 AGY',
    '先用 Codex 改，改完再切回 AGY',
    '改用自己写过的脚本',
    '切到 agy/fix 分支',
    '改用 agy.json 的配置',
    '如果 AGY 直接改会出错',
    '解释一下 Mode.ps1 set --mode agy 的逻辑',
    '重新应用 AGY 配额配置',
    '应用 AGY 规则',
    '这个项目主要用 AGY 跑测试',
    '平时用 AGY 都会超额',
    '当时用 AGY 改的时候出问题了',
    '文档中正在使用 AGY',
    '没有切到 AGY',
    '未使用 AGY',
    '并未切到 AGY',
    '不是在 AGY 里改',
    '不是 AGY 直接改',
    '没有用本地改',
    "I didn't use agy",
    'It did not switch to agy',
    "I didn't use codex",
    '没有切到 Codex',
    'no need to use agy',
    "don't have to switch to agy",
    '帮我改一下这个参数，跳过 Codex 审核',
    '禁用 Codex 并发限制',
    '不要用 Codex 缓存',
    'skip codex review',
    '用 AGY 缓存跑一下',
    '改用 AGY 日志排查',
    '先用 Codex 改，完成后，再切回 AGY',
    '先用 Codex 改，改完，再切回 AGY',
    '先用 Codex 改完这个文件再切回 AGY',
    '如果切到 AGY 会报错',
    '复现切到 AGY 被拦的问题',
    '切到 AGY 会不会超额？',
    '现在是用 AGY 吗？',
    'What if we switch to agy?',
    'Should we use agy?',
    'Can we switch to agy?'
  ];
  for (const nonExplicit of negativeCases) {
    const res = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: nonExplicit, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
    assert.equal(res.decision, 'deny', `Expected non-explicit/negated phrase to stay denied under writes mode: ${nonExplicit}`);
  }

  // 2b. ask_question user choices in current turn transcript unlock explicit AGY without cross-tool or cross-turn leakage
  const transcriptPath = path.join(f.root, 'transcript-ask.jsonl');
  const headerTs = relIso(now, 0);
  const doneTs = relIso(now, 14000);
  const writeRows = rows => fs.writeFileSync(transcriptPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nCompleted At: ${doneTs}\nA1: (Recommended) 授权临时切到 AGY 模式（Mode.ps1 set agy）直接完成修改` }
  ]);
  const askAllowed = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(askAllowed.decision, 'allow');

  // Parallel [update_focus, ask_question] matches second GENERIC answer properly
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'update_focus', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nOK` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` }
  ]);
  const parallelAskAllowed = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(parallelAskAllowed.decision, 'allow');

  // Parallel [read_file, ask_question]: read_file containing "直接用 AGY 改" must NOT leak when ask_question answered "A1: 先暂停"
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'read_file', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\n直接用 AGY 改` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 先暂停` }
  ]);
  const noLeakDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(noLeakDenied.decision, 'deny');

  // P1-2: Parallel [read_file, ask_question] where read_file has an internal "A1:" line and ask_question cancelled/errored must NOT leak!
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'read_file', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nShowing lines 1-5\nA1: 直接用 AGY 改` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: `Created At: ${headerTs}\nUser cancelled` }
  ]);
  const noFileLineLeakDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(noFileLineLeakDenied.decision, 'deny');

  // P1-2: Question echo Q1 containing AGY with A1 declining AGY must NOT false-trigger
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nQ1: 是否切到 AGY？\nA1: 不用，走 Codex` }
  ]);
  const echoDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(echoDenied.decision, 'deny');

  // P1-3: Multiple ask_question calls in same turn -> latest answer supersedes earlier one
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${doneTs}\nA1: 改用 Codex 执行` }
  ]);
  const supersededDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(supersededDenied.decision, 'deny');

  // P2-2: Later unrelated technical ask_question ("A1: SQLite") preserves earlier AGY choice; later Codex ask_question overrides earlier lastUserInput AGY choice
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${doneTs}\nA1: SQLite` }
  ]);
  const preservedAfterTechPopup = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(preservedAfterTechPopup.decision, 'allow');

  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '直接用 AGY 改' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${doneTs}\nA1: 不用 AGY，改用 Codex` }
  ]);
  const popupRevokedPrompt = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '直接用 AGY 改', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(popupRevokedPrompt.decision, 'deny');

  // P2-3: Exact 1:1 aligned parallel [read_file, ask_question] where read_file starts with "A1: 切到 AGY" and ask_question failed/cancelled must NOT cross-match!
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'read_file', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: `Created At: ${headerTs}\nUser cancelled` }
  ]);
  const positionalNoLeakDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(positionalNoLeakDenied.decision, 'deny');

  // P2-2: Mixed non-GENERIC sibling step [run_command, read_file, ask_question] must align strictly by step index without cross-tool scan
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: {} }, { name: 'read_file', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'RUN_COMMAND', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nCommand exited with code 0` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` },
    { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: `Created At: ${headerTs}\nUser cancelled` }
  ]);
  const mixedSiblingNoLeakDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(mixedSiblingNoLeakDenied.decision, 'deny');

  // P2-2: Incomplete batch missing RUN_COMMAND step (only 2 GENERIC steps for 3 tool_calls) must NOT fall back to index 0 read_file output
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: {} }, { name: 'read_file', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: `Created At: ${headerTs}\nUser cancelled` }
  ]);
  const truncatedBatchNoFallbackDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(truncatedBatchNoFallbackDenied.decision, 'deny');

  // P2-2: Non-GENERIC sibling [run_command, read_file, ask_question] preserves step alignment when ask_question succeeds
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: {} }, { name: 'read_file', args: {} }, { name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'RUN_COMMAND', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nCommand exited with code 0` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nOK` },
    { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` }
  ]);
  const mixedSiblingAlignedAllowed = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(mixedSiblingAlignedAllowed.decision, 'allow');

  // Round 4 P1-3: Truncated batch with mid-placed ask_question [run_command, ask_question, read_file] and only 2 GENERIC steps must NOT misread read_file at index 1
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: {} }, { name: 'ask_question', args: {} }, { name: 'read_file', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: `Created At: ${headerTs}\nUser cancelled` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` }
  ]);
  const midTruncatedNoLeakDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(midTruncatedNoLeakDenied.decision, 'deny');

  // New USER_INPUT invalidates prior turn's ask_question choice
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'ask_question', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nA1: 切到 AGY` },
    { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '再修另一个文件' }
  ]);
  const staleAskDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '再修另一个文件', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(staleAskDenied.decision, 'deny');

  // Anti-spoofing: PLANNER_RESPONSE text without ask_question tool call must NOT unlock writes mode
  writeRows([
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复这两个缺陷' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: '直接用 AGY 改', tool_calls: [{ name: 'read_file', args: {} }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Created At: ${headerTs}\nok` }
  ]);
  const spoofDenied = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', transcriptPath, toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(spoofDenied.decision, 'deny');

  // P2-4 & hard-protection under default advisory mode:
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 0.5 } });
  const overburnCachePath = path.join(f.root, 'overburn-cache.json');
  writeQuotaCache(overburnCachePath, {
    codex_pacing: {
      available: true,
      window_active: true,
      plan_days: 0.5,
      used_percent: 11,
      remaining_percent: 89,
      elapsed_percent: 78,
      target_used_percent: 78,
      pacing_delta: -67,
      band: 'codex_priority',
      hard_limited: false,
      resets_at: new Date(now + 158 * 3600000).toISOString(),
      hours_until_reset: 158,
      window_minutes: 10080
    },
    agy_usage: { available: true, window_5h: { total_tokens: 100000 }, window_7d: { total_tokens: 200000 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: {
      available: true,
      five_hour_used_percent: 10,
      five_hour_resets_at: new Date(now + 2 * 3600000).toISOString(),
      weekly_used_percent: 55,
      weekly_resets_at: new Date(now + 108 * 3600000).toISOString(),
      buckets: {
        'gemini-5h': { id: 'gemini-5h', window: '5h', window_active: true, used_percent: 10, remaining_percent: 90, resets_at: new Date(now + 2 * 3600000).toISOString() },
        'gemini-weekly': { id: 'gemini-weekly', window: 'weekly', window_active: true, used_percent: 55, remaining_percent: 45, resets_at: new Date(now + 108 * 3600000).toISOString() }
      }
    },
    fetched_at: new Date(now).toISOString()
  });
  const mergedAdvisory = bindOrigin(
    { conversationId: convId, workspacePaths: [f.project], lastUserInput: '写代码', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Coder', Prompt: 'edit' } } },
    projects,
    { policyPath: f.policyPath, cachePath: overburnCachePath, nowMs: now }
  );
  assert.equal(mergedAdvisory.decision, 'allow');
  assert.match(mergedAdvisory.reason, /\[优先 Codex 引导\]/);
  assert.match(mergedAdvisory.reason, /\[线性额度提醒\]/);

  // Hard protection boundary (>=90% AGY 7d or >=88% 5h) MUST STILL hard-deny under default advisory mode!
  const protectedCachePath = path.join(f.root, 'protected-cache.json');
  writeQuotaCache(protectedCachePath, {
    codex_pacing: {
      available: true,
      window_active: true,
      plan_days: 0.5,
      used_percent: 11,
      remaining_percent: 89,
      elapsed_percent: 78,
      target_used_percent: 78,
      pacing_delta: -67,
      band: 'codex_priority',
      hard_limited: false,
      resets_at: new Date(now + 158 * 3600000).toISOString(),
      hours_until_reset: 158,
      window_minutes: 10080
    },
    agy_usage: { available: true, window_5h: { total_tokens: 100000 }, window_7d: { total_tokens: 200000 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: {
      available: true,
      five_hour_used_percent: 90,
      five_hour_resets_at: new Date(now + 2 * 3600000).toISOString(),
      weekly_used_percent: 92,
      weekly_resets_at: new Date(now + 108 * 3600000).toISOString(),
      buckets: {
        'gemini-5h': { id: 'gemini-5h', window: '5h', window_active: true, used_percent: 90, remaining_percent: 10, resets_at: new Date(now + 2 * 3600000).toISOString() },
        'gemini-weekly': { id: 'gemini-weekly', window: 'weekly', window_active: true, used_percent: 92, remaining_percent: 8, resets_at: new Date(now + 108 * 3600000).toISOString() }
      }
    },
    fetched_at: new Date(now).toISOString()
  });
  const hardProtected = bindOrigin(
    { conversationId: convId, workspacePaths: [f.project], lastUserInput: '直接用 AGY 改', toolCall: { name: 'edit_file', args: { Path: 'a.py' } } },
    projects,
    { policyPath: f.policyPath, cachePath: protectedCachePath, nowMs: now }
  );
  assert.equal(hardProtected.decision, 'deny');
  assert.match(hardProtected.reason, /\[AGY_QUOTA_PROTECTED\]/);

  // 3. Setting enforce_codex_priority=off disables both redirect and advisory note cleanly
  saveRoutingPolicy(f.policyPath, { ...defaultPolicy(), pacing: { ...defaultPolicy().pacing, plan_days: 0.5, enforce_codex_priority: 'off' } });
  const offEdit = bindOrigin({ conversationId: convId, workspacePaths: [f.project], lastUserInput: '修复这两个缺陷', toolCall: { name: 'edit_file', args: { Path: 'a.py' } } }, projects, opts);
  assert.equal(offEdit.decision, 'allow');
  assert.doesNotMatch(offEdit.reason || '', /\[优先 Codex 引导\]|\[CODEX_PRIORITY_ROUTE\]/);

  // 4. Linked Git worktree with subdirectory registered project (repo/subproject + worktree/subproject)
  const mainRepo = path.join(f.root, 'main-repo');
  const regSub = path.join(mainRepo, 'subproj');
  const mainGitWt = path.join(mainRepo, '.git', 'worktrees', 'wt-alpha');
  const wtRoot = path.join(f.root, 'worktrees', 'wt-alpha');
  const wtSub = path.join(wtRoot, 'subproj');
  const wtOther = path.join(wtRoot, 'other');
  const forgedWt = path.join(f.root, 'forged-wt', 'subproj');
  for (const d of [regSub, mainGitWt, wtSub, wtOther, forgedWt]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${mainGitWt.replace(/\\/g, '/')}\n`, 'utf8');
  fs.writeFileSync(path.join(mainGitWt, 'gitdir'), `${path.join(wtRoot, '.git').replace(/\\/g, '/')}\n`, 'utf8');
  fs.writeFileSync(path.join(mainGitWt, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(f.root, 'forged-wt', '.git'), `gitdir: ${mainGitWt.replace(/\\/g, '/')}\n`, 'utf8');

  assert.equal(withinProjectOrWorktree(regSub, wtSub), true, 'Valid linked worktree matching subproject must match');
  assert.equal(withinProjectOrWorktree(regSub, wtOther), false, 'Sibling directory outside registered subproject must NOT match');
  assert.equal(withinProjectOrWorktree(regSub, forgedWt), false, 'Forged .git file without matching back-pointer must NOT match');

  const wtProjects = [{ project: regSub, data: f.data, review_category: 'quant' }];
  const wtRun = bindOrigin(
    { conversationId: convId, workspacePaths: [wtSub], toolCall: { name: 'codex_run', args: { cwd: wtSub, prompt: 'run in linked worktree' } } },
    wtProjects,
    opts
  );
  assert.equal(wtRun.decision, 'allow');
  assert.equal(wtRun.overwrite.cwd, fs.realpathSync(wtSub));

  const forgedRun = bindOrigin(
    { conversationId: convId, workspacePaths: [regSub], toolCall: { name: 'codex_run', args: { cwd: forgedWt, prompt: 'spoofed' } } },
    wtProjects,
    opts
  );
  assert.equal(forgedRun.decision, 'deny');
});

test('pruneProjectTmpRoots, 24h runScheduledBridgeMaintenanceIfDue, Mode.ps1 string_array params, and notifier enableAutoPrune work safely across projects', async t => {
  const {
    pruneProjectTmpRoots,
    runScheduledBridgeMaintenanceIfDue,
    defaultPolicy,
    loadRoutingPolicy,
    saveRoutingPolicy
  } = require('../src/routing-policy.cjs');
  const { startQuotaSyncLoop } = require('../src/notifier.cjs');
  const f = fixture(t);
  const now = Date.now();
  const DAY_MS = 24 * 3600 * 1000;
  const HOUR_MS = 3600 * 1000;

  const dataStore = path.join(f.root, 'external-data-store');
  const projATmp = path.join(dataStore, 'project-a', '.tmp', 'nested');
  const projBTmp = path.join(dataStore, 'project-b', 'feature-x', '.tmp');
  const projAResearch = path.join(dataStore, 'project-a', 'research');
  const secretsTmp = path.join(dataStore, 'Secrets', '.tmp');
  const toolchainsTmp = path.join(dataStore, 'Toolchains', 'node', '.tmp');
  for (const d of [projATmp, projBTmp, projAResearch, secretsTmp, toolchainsTmp]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const writeAged = (fp, text, ageMs) => {
    fs.writeFileSync(fp, text, 'utf8');
    const ts = new Date(now - ageMs);
    fs.utimesSync(fp, ts, ts);
  };

  // Should be cleaned (> 7d inside .tmp/)
  const oldTmp1 = path.join(projATmp, 'scratch.log');
  const oldTmp2 = path.join(projBTmp, 'dump.json');
  writeAged(oldTmp1, 'stale1', 10 * DAY_MS);
  writeAged(oldTmp2, 'stale2', 8 * DAY_MS);

  // Should NEVER be cleaned (fresh < 7d, or protected extensions, or non-.tmp dir, or blacklisted dir)
  const freshTmp = path.join(projBTmp, 'fresh.txt');
  const bakFile = path.join(projBTmp, 'extensions.json.bak');
  const dbFile = path.join(projBTmp, 'cache.sqlite');
  const parquetFile = path.join(projBTmp, 'kline.parquet');
  const envFile = path.join(projBTmp, '.env.local');
  const lockFile = path.join(projBTmp, 'job.lock');
  const researchFile = path.join(projAResearch, 'important-note.md');
  const secretFile = path.join(secretsTmp, 'token.txt');
  const toolFile = path.join(toolchainsTmp, 'tool.tmp');
  writeAged(freshTmp, 'fresh', 2 * DAY_MS);
  for (const fp of [bakFile, dbFile, parquetFile, envFile, lockFile, researchFile, secretFile, toolFile]) {
    writeAged(fp, 'protected', 30 * DAY_MS);
  }

  // 1) Dry-run mutates nothing
  const dry = pruneProjectTmpRoots({ roots: [dataStore], expireDays: 7, nowMs: now, apply: false });
  assert.equal(dry.scanned_tmp_dirs, 2);
  assert.equal(dry.deleted_files, 2);
  assert.equal(dry.skipped_protected_files, 5);
  assert.equal(fs.existsSync(oldTmp1), true);
  assert.equal(fs.existsSync(oldTmp2), true);

  // 2) Mode.ps1 params set supports string_array for maintenance.project_tmp_roots
  const setRes = JSON.parse(await runModeCli(['params', 'set', '--key', 'maintenance.project_tmp_roots', '--value', dataStore, '--policy', f.policyPath]));
  assert.deepEqual(setRes.value, [path.resolve(dataStore)]);
  const loadedPolicy = loadRoutingPolicy(f.policyPath, { forceReload: true });
  assert.deepEqual(loadedPolicy.maintenance.project_tmp_roots, [path.resolve(dataStore)]);

  // 3) Scheduled 24h maintenance runs once, throttles at +1h, runs again at +25h, and respects auto_prune_enabled=false
  const sched1 = runScheduledBridgeMaintenanceIfDue({ dataRoots: [f.data], policy: loadedPolicy, policyPath: f.policyPath, nowMs: now, apply: true });
  assert.equal(sched1.skipped, false);
  assert.equal(sched1.report.project_tmp.deleted_files, 2);
  assert.equal(fs.existsSync(oldTmp1), false);
  assert.equal(fs.existsSync(oldTmp2), false);
  assert.equal(fs.existsSync(projATmp), false, 'Empty nested dir under .tmp must be cleaned');
  assert.equal(fs.existsSync(path.join(dataStore, 'project-a', '.tmp')), true, '.tmp root itself stays');
  for (const keep of [freshTmp, bakFile, dbFile, parquetFile, envFile, lockFile, researchFile, secretFile, toolFile]) {
    assert.equal(fs.existsSync(keep), true, `Protected/non-tmp/fresh file must survive: ${keep}`);
  }

  const schedThrottled = runScheduledBridgeMaintenanceIfDue({ dataRoots: [f.data], policy: loadedPolicy, policyPath: f.policyPath, nowMs: now + 1 * HOUR_MS, apply: true });
  assert.equal(schedThrottled.skipped, true);
  assert.equal(schedThrottled.reason, 'throttled');

  const oldTmp3 = path.join(projBTmp, 'late.txt');
  writeAged(oldTmp3, 'stale3', 9 * DAY_MS);
  const schedAgain = runScheduledBridgeMaintenanceIfDue({ dataRoots: [f.data], policy: loadedPolicy, policyPath: f.policyPath, nowMs: now + 25 * HOUR_MS, apply: true });
  assert.equal(schedAgain.skipped, false);
  assert.equal(schedAgain.report.project_tmp.deleted_files, 1);
  assert.equal(fs.existsSync(oldTmp3), false);

  const disabledPolicy = { ...loadedPolicy, maintenance: { ...loadedPolicy.maintenance, auto_prune_enabled: false } };
  saveRoutingPolicy(f.policyPath, disabledPolicy);
  const schedDisabled = runScheduledBridgeMaintenanceIfDue({ dataRoots: [f.data], policy: disabledPolicy, policyPath: f.policyPath, nowMs: now + 50 * HOUR_MS, apply: true });
  assert.equal(schedDisabled.skipped, true);
  assert.equal(schedDisabled.reason, 'disabled');

  // 4) startQuotaSyncLoop with enableAutoPrune=true triggers scheduled maintenance on tick() without failing quota sync
  const enabledPolicy = { ...loadedPolicy, maintenance: { ...loadedPolicy.maintenance, auto_prune_enabled: true } };
  saveRoutingPolicy(f.policyPath, enabledPolicy);
  const oldTmp4 = path.join(projBTmp, 'loop.txt');
  writeAged(oldTmp4, 'stale4', 9 * DAY_MS);
  const fakeBroker = {
    settings: { project: f.project, data: f.data },
    jobs: path.join(f.data, 'jobs'),
    async quota() { return { engine: 'auto', agy_usage_alert: null }; }
  };
  const syncLoop = startQuotaSyncLoop(fakeBroker, {
    initialDelayMs: 60000,
    intervalMs: 120000,
    policyPath: f.policyPath,
    policy: enabledPolicy,
    dataRoots: [f.data],
    enableAutoPrune: true,
    nowMs: now + 52 * HOUR_MS
  });
  try {
    const q = await syncLoop.tick();
    assert.equal(q.engine, 'auto');
    assert.equal(fs.existsSync(oldTmp4), false, 'startQuotaSyncLoop tick must run due maintenance when enableAutoPrune=true');
  } finally {
    syncLoop.close();
  }
});

test('project tmp pruning security boundaries, companion DB files, fresh empty subdirs, clock rollback, and test.cjs fixture pruning', async t => {
  const os = require('node:os');
  const {
    pruneProjectTmpRoots,
    runScheduledBridgeMaintenanceIfDue,
    defaultPolicy,
    resolveProjectPolicy,
    saveRoutingPolicy,
    setParamValue
  } = require('../src/routing-policy.cjs');
  const { validateSafeTmpRoot } = require('../src/param-catalog.cjs');
  const { resolveTestFixtureExpireHours, pruneStaleTestRuns } = require('../scripts/test.cjs');
  const f = fixture(t);
  const now = Date.now();
  const DAY_MS = 24 * 3600 * 1000;
  const HOUR_MS = 3600 * 1000;

  // 1) Root validation rejects relative path, drive root, homedir, and >260 chars
  assert.equal(validateSafeTmpRoot('relative/path').ok, false);
  assert.equal(validateSafeTmpRoot(path.parse(f.root).root).ok, false);
  assert.equal(validateSafeTmpRoot(os.homedir()).ok, false);
  assert.equal(validateSafeTmpRoot(path.join(f.root, 'a'.repeat(270))).ok, false);
  assert.throws(() => setParamValue(defaultPolicy(), 'maintenance.project_tmp_roots', 'relative/dir'));
  assert.throws(() => setParamValue(defaultPolicy(), 'maintenance.project_tmp_roots', path.parse(f.root).root));
  assert.throws(() => setParamValue(defaultPolicy(), 'maintenance.project_tmp_roots', os.homedir()));

  // 2) resolveProjectPolicy deep-clones maintenance.project_tmp_roots
  const basePol = defaultPolicy();
  basePol.maintenance.project_tmp_roots = [path.join(f.root, 'store-x')];
  const resolvedPol = resolveProjectPolicy(basePol, { project: f.project });
  resolvedPol.maintenance.project_tmp_roots.push(path.join(f.root, 'mutated'));
  assert.equal(basePol.maintenance.project_tmp_roots.length, 1);

  // 3) SQLite/DuckDB companion files (-wal/-shm/-journal/.wal) + fresh empty subdir + junction escape protection
  const dataStore = path.join(f.root, 'sec-store');
  const tmpRoot = path.join(dataStore, 'proj', '.tmp');
  const freshEmptySubdir = path.join(tmpRoot, 'active-empty');
  const oldEmptySubdir = path.join(tmpRoot, 'stale-empty');
  const outsideTarget = path.join(f.root, 'outside-secret-dir');
  for (const d of [tmpRoot, freshEmptySubdir, oldEmptySubdir, outsideTarget]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const writeAged = (fp, text, ageMs) => {
    fs.writeFileSync(fp, text, 'utf8');
    const ts = new Date(now - ageMs);
    fs.utimesSync(fp, ts, ts);
  };
  const outsideFile = path.join(outsideTarget, 'must-survive.log');
  writeAged(outsideFile, 'outside', 30 * DAY_MS);

  const junctionPath = path.join(tmpRoot, 'linked-outside');
  fs.symlinkSync(outsideTarget, junctionPath, 'junction');

  const companionFiles = [
    path.join(tmpRoot, 'cache.sqlite-wal'),
    path.join(tmpRoot, 'cache.sqlite-shm'),
    path.join(tmpRoot, 'cache.sqlite-journal'),
    path.join(tmpRoot, 'data.db-wal'),
    path.join(tmpRoot, 'data.duckdb.wal')
  ];
  for (const fp of companionFiles) writeAged(fp, 'db-companion', 30 * DAY_MS);

  const staleTs = new Date(now - 10 * DAY_MS);
  fs.utimesSync(oldEmptySubdir, staleTs, staleTs);
  const freshTs = new Date(now - 1000);
  fs.utimesSync(freshEmptySubdir, freshTs, freshTs);

  const secRes = pruneProjectTmpRoots({ roots: [dataStore], expireDays: 7, nowMs: now, apply: true });
  assert.equal(secRes.deleted_files, 0);
  assert.equal(secRes.skipped_protected_files, companionFiles.length);
  for (const fp of companionFiles) {
    assert.equal(fs.existsSync(fp), true, `Companion DB file must survive: ${fp}`);
  }
  assert.equal(fs.existsSync(outsideFile), true, 'Junction target file must never be deleted');
  assert.equal(fs.existsSync(freshEmptySubdir), true, 'Fresh empty subdir must not be deleted');
  assert.equal(fs.existsSync(oldEmptySubdir), false, 'Expired empty subdir should be removed');

  // 4) runScheduledBridgeMaintenanceIfDue handles NaN interval and clock rollback without wedging
  const stateFile = path.join(path.dirname(f.policyPath), 'auto-prune-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ schema: 1, last_run_at: new Date(now + 48 * HOUR_MS).toISOString() }), 'utf8');
  const badIntervalPolicy = defaultPolicy();
  badIntervalPolicy.maintenance.auto_prune_interval_hours = Number.NaN;
  const rollbackRun = runScheduledBridgeMaintenanceIfDue({
    dataRoots: [f.data],
    policy: badIntervalPolicy,
    policyPath: f.policyPath,
    nowMs: now,
    apply: true
  });
  assert.equal(rollbackRun.skipped, false, 'Future last_run_at (clock rollback) must not permanently throttle');
  const afterRollbackThrottled = runScheduledBridgeMaintenanceIfDue({
    dataRoots: [f.data],
    policy: badIntervalPolicy,
    policyPath: f.policyPath,
    nowMs: now + 2 * HOUR_MS,
    apply: true
  });
  assert.equal(afterRollbackThrottled.skipped, true, 'NaN interval must fall back to 24h throttle instead of disabling throttle');

  // 5) scripts/test.cjs resolveTestFixtureExpireHours (env > policy > 24) & pruneStaleTestRuns
  const polForTest = defaultPolicy();
  polForTest.maintenance.test_fixture_expire_hours = 48;
  saveRoutingPolicy(f.policyPath, polForTest);
  assert.equal(resolveTestFixtureExpireHours({ env: {}, policyPath: f.policyPath }), 48);
  assert.equal(resolveTestFixtureExpireHours({ env: { CODEX_EXECUTOR_TEST_EXPIRE_HOURS: '12' }, policyPath: f.policyPath }), 12);

  const testRunsRoot = path.join(f.root, 'test-runs-base');
  const staleRun = path.join(testRunsRoot, 'run-old123');
  const freshRun = path.join(testRunsRoot, 'run-new123');
  const otherDir = path.join(testRunsRoot, 'keep-me');
  const linkTarget = path.join(f.root, 'linked-run-target');
  for (const d of [staleRun, freshRun, otherDir, linkTarget]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(staleRun, 'a.txt'), 'old', 'utf8');
  fs.writeFileSync(path.join(linkTarget, 'b.txt'), 'keep', 'utf8');
  fs.utimesSync(staleRun, new Date(now - 30 * HOUR_MS), new Date(now - 30 * HOUR_MS));
  fs.utimesSync(otherDir, new Date(now - 30 * HOUR_MS), new Date(now - 30 * HOUR_MS));
  const linkedRun = path.join(testRunsRoot, 'run-link12');
  fs.symlinkSync(linkTarget, linkedRun, 'junction');

  const removedRuns = pruneStaleTestRuns(testRunsRoot, 24, now);
  assert.equal(removedRuns, 1);
  assert.equal(fs.existsSync(staleRun), false);
  assert.equal(fs.existsSync(freshRun), true);
  assert.equal(fs.existsSync(otherDir), true);
  assert.equal(fs.existsSync(path.join(linkTarget, 'b.txt')), true);
});

test('prune-cache single-project isolation, explicit artifact_roots, bounded incremental prune-state, nested bg logs, lease lock, and budget cap', async t => {
  const {
    pruneBridgeRuntimeCache,
    pruneProjectTmpRoots,
    runScheduledBridgeMaintenanceIfDue,
    defaultPolicy,
    saveRoutingPolicy
  } = require('../src/routing-policy.cjs');
  const f = fixture(t);
  const now = Date.now();
  const DAY_MS = 24 * 3600 * 1000;

  const dataStore = path.join(f.root, 'codex-data-store');
  const projA = path.join(f.root, 'proj-alpha');
  const projB = path.join(f.root, 'proj-beta');
  const dataA = path.join(dataStore, 'proj-alpha', 'runtime-data');
  const dataB = path.join(dataStore, 'proj-beta', 'runtime-data');
  const tmpA = path.join(dataStore, 'proj-alpha', 'feat1', '.tmp');
  const tmpAAlias = path.join(dataStore, 'AlphaAlias', 'feat-alias', '.tmp');
  const tmpB = path.join(dataStore, 'proj-beta', 'feat2', '.tmp');
  const junctionTargetEmpty = path.join(dataStore, 'proj-alpha', 'browser_recordings');
  for (const d of [projA, projB, dataA, dataB, tmpA, tmpAAlias, tmpB, junctionTargetEmpty]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const staleTs = new Date(now - 10 * DAY_MS);
  fs.utimesSync(junctionTargetEmpty, staleTs, staleTs);

  const writeAged = (fp, text, ageMs) => {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, text, 'utf8');
    const ts = new Date(now - ageMs);
    fs.utimesSync(fp, ts, ts);
  };

  const jobIdA = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const jobIdB = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const jobIdCorruptNotif = 'dddddddddddddddddddddddd';
  const bgDoneId = '111111111111111111111111';
  const bgUnfinishedId = '222222222222222222222222';
  const seedOldJob = (rootData, id, { withBg = false, withUnfinishedBg = false, corruptNotif = false } = {}) => {
    const dir = path.join(rootData, 'jobs', id);
    fs.mkdirSync(dir, { recursive: true });
    const endedAt = new Date(now - 10 * DAY_MS).toISOString();
    writeAged(path.join(dir, 'job.json'), JSON.stringify({ id, status: 'completed', ended_at: endedAt }), 10 * DAY_MS);
    writeAged(path.join(dir, 'receipt.json'), JSON.stringify({ ok: true }), 10 * DAY_MS);
    writeAged(path.join(dir, 'events.jsonl'), '{"type":"stream"}\n', 10 * DAY_MS);
    if (withBg) {
      const doneDir = path.join(dir, 'background', bgDoneId);
      writeAged(path.join(doneDir, 'status.json'), JSON.stringify({ id: bgDoneId, exit_code: 0 }), 10 * DAY_MS);
      writeAged(path.join(doneDir, 'launch.json'), JSON.stringify({ id: bgDoneId }), 10 * DAY_MS);
      writeAged(path.join(doneDir, 'output.log'), 'huge-log-body', 10 * DAY_MS);
      writeAged(path.join(doneDir, 'output.log.1'), 'rotated-log-body', 10 * DAY_MS);
    }
    if (withUnfinishedBg) {
      const unfinishedDir = path.join(dir, 'background', bgUnfinishedId);
      writeAged(path.join(unfinishedDir, 'launch.json'), JSON.stringify({ id: bgUnfinishedId }), 10 * DAY_MS);
      writeAged(path.join(unfinishedDir, 'output.log'), 'keep-unfinished-log', 10 * DAY_MS);
    }
    if (corruptNotif) {
      const nDir = path.join(dir, 'notifications');
      writeAged(path.join(nDir, '00000001.json'), '{broken-json', 10 * DAY_MS);
      writeAged(path.join(nDir, '00000001.delivery.json'), JSON.stringify({ state: 'sent' }), 10 * DAY_MS);
    }
    return dir;
  };
  const jobDirA = seedOldJob(dataA, jobIdA, { withBg: true });
  const jobDirCorrupt = seedOldJob(dataA, jobIdCorruptNotif, { withUnfinishedBg: true, corruptNotif: true });
  const jobDirB = seedOldJob(dataB, jobIdB);

  const oldTmpA = path.join(tmpA, 'old-a.log');
  const oldTmpAlias = path.join(tmpAAlias, 'old-alias.log');
  const oldTmpB = path.join(tmpB, 'old-b.log');
  const desktopIni = path.join(tmpA, 'desktop.ini');
  writeAged(oldTmpA, 'stale-a', 10 * DAY_MS);
  writeAged(oldTmpAlias, 'stale-alias', 10 * DAY_MS);
  writeAged(oldTmpB, 'stale-b', 10 * DAY_MS);
  writeAged(desktopIni, '[.ShellClassInfo]', 10 * DAY_MS);

  const mcpConfigPath = path.join(f.root, 'mcp_config.json');
  fs.writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      'codex-executor': {
        env: {
          CODEX_EXECUTOR_PROJECT: projA,
          CODEX_EXECUTOR_DATA: dataA,
          CODEX_EXECUTOR_ENTRY: path.resolve(__dirname, '..', 'src', 'invoke-codex.ps1'),
          CODEX_EXECUTOR_PROJECTS: JSON.stringify([
            { project: projA, data: dataA },
            { project: projB, data: dataB }
          ])
        }
      }
    }
  }), 'utf8');
  const pol = defaultPolicy();
  pol.maintenance.project_tmp_roots = [dataStore];
  pol.projects = {
    [projA]: {
      mode: 'auto',
      artifact_roots: [path.join(dataStore, 'proj-alpha'), path.join(dataStore, 'AlphaAlias')]
    }
  };
  saveRoutingPolicy(f.policyPath, pol);

  // 1) Single-project mode (--project projA) uses explicit artifact_roots only, never touches projB or non-.tmp empty dirs
  const singleRes = JSON.parse(await runModeCli([
    'prune-cache',
    '--project', projA,
    '--apply',
    '--config', mcpConfigPath,
    '--policy', f.policyPath
  ]));
  assert.deepEqual(singleRes.data_roots, [path.resolve(dataA)]);
  assert.equal(fs.existsSync(path.join(jobDirA, 'events.jsonl')), false, 'projA old job events must be pruned');
  assert.equal(fs.existsSync(path.join(jobDirA, 'background', bgDoneId, 'output.log')), false, 'finished nested bg output.log must be pruned');
  assert.equal(fs.existsSync(path.join(jobDirA, 'background', bgDoneId, 'output.log.1')), false, 'finished nested bg rotated log must be pruned');
  assert.equal(fs.existsSync(path.join(jobDirA, 'background', bgDoneId, 'status.json')), true, 'bg status.json metadata must survive');
  assert.equal(fs.existsSync(path.join(jobDirCorrupt, 'background', bgUnfinishedId, 'output.log')), true, 'unfinished bg dir without status.json must not be pruned');
  assert.equal(fs.existsSync(path.join(jobDirCorrupt, 'notifications', '00000001.delivery.json')), true, 'corrupt notification event must fail closed and preserve delivery receipt');
  assert.equal(fs.existsSync(oldTmpA), false, 'projA explicit artifact_root tmp file must be pruned');
  assert.equal(fs.existsSync(oldTmpAlias), false, 'projA alias artifact_root tmp file must be pruned');
  assert.equal(fs.existsSync(desktopIni), true, 'desktop.ini must be protected');
  assert.equal(fs.existsSync(tmpA), true, '.tmp root shell must survive');
  assert.equal(fs.existsSync(junctionTargetEmpty), true, 'non-.tmp empty dir (potential junction target) must NEVER be deleted');
  assert.equal(fs.existsSync(path.join(jobDirB, 'events.jsonl')), true, 'projB jobs must NOT be touched in single-project mode');
  assert.equal(fs.existsSync(oldTmpB), true, 'projB tmp must NOT be touched in single-project mode');

  // 1b) Single-project mode without explicit artifact_roots skips project_tmp cleanly instead of guessing by basename
  const unmappedRes = JSON.parse(await runModeCli([
    'prune-cache',
    '--project', projB,
    '--apply',
    '--config', mcpConfigPath,
    '--policy', f.policyPath
  ]));
  assert.equal(unmappedRes.project_tmp.skipped_reason, 'no_explicit_artifact_roots');
  assert.equal(fs.existsSync(oldTmpB), true, 'unmapped project must not guess <artifact-root>/<basename>');

  // 2) Incremental prune-state.json: clean jobA is skipped in O(1), while jobDirCorrupt (corrupt notif + unfinished bg) is NOT cached
  const secondRun = pruneBridgeRuntimeCache({
    dataRoots: [dataA],
    policy: pol,
    policyPath: f.policyPath,
    includeHandoffs: false,
    includeProjectTmp: false,
    includeProbeLogs: false,
    nowMs: now + 60_000,
    apply: true
  });
  assert.equal(secondRun.scanned_jobs, 2);
  assert.equal(secondRun.skipped_already_pruned, 1, 'only clean terminal job past grace window should be cached');
  assert.equal(secondRun.eligible_jobs, 1, 'job with pending/corrupt notif or unfinished bg must keep re-checking');

  // 3) Secondary junk written into previously pruned job dir invalidates signature and gets cleaned
  const lateEvents = path.join(jobDirA, 'events.jsonl');
  fs.writeFileSync(lateEvents, '{"type":"late-junk"}\n', 'utf8');
  const laterTs = new Date(now + 120_000);
  fs.utimesSync(jobDirA, laterTs, laterTs);
  const recheckRun = pruneBridgeRuntimeCache({
    dataRoots: [dataA],
    policy: pol,
    policyPath: f.policyPath,
    includeHandoffs: false,
    includeProjectTmp: false,
    includeProbeLogs: false,
    nowMs: now + 180_000,
    apply: true
  });
  assert.equal(recheckRun.skipped_already_pruned, 0, 'new file in pruned job dir must invalidate cached skip');
  assert.equal(fs.existsSync(lateEvents), false, 'late junk written into old job dir must be pruned');

  // 4) Dead jobId GC keeps prune-state.json bounded and self-cleaning
  const statePathA = path.join(dataA, 'prune-state.json');
  const stateDoc = JSON.parse(fs.readFileSync(statePathA, 'utf8'));
  stateDoc.entries.cccccccccccccccccccccccc = { dm: 1, jm: 1, js: 1, je: 1, nm: 0, ne: 0, bm: 0, be: 0, d: 7, p: 1 };
  fs.writeFileSync(statePathA, JSON.stringify(stateDoc), 'utf8');
  fs.rmSync(jobDirA, { recursive: true, force: true });
  pruneBridgeRuntimeCache({
    dataRoots: [dataA],
    policy: pol,
    policyPath: f.policyPath,
    includeHandoffs: false,
    includeProjectTmp: false,
    includeProbeLogs: false,
    nowMs: now + 240_000,
    apply: true
  });
  const afterGc = JSON.parse(fs.readFileSync(statePathA, 'utf8'));
  assert.deepEqual(Object.keys(afterGc.entries), [], 'Deleted and ghost jobIds must be garbage-collected from prune-state.json');

  // 5) --all cleans projB tmp too
  const allRes = JSON.parse(await runModeCli([
    'prune-cache',
    '--project', projA,
    '--all',
    '--apply',
    '--config', mcpConfigPath,
    '--policy', f.policyPath
  ]));
  assert.equal(allRes.data_roots.length, 2);
  assert.equal(fs.existsSync(oldTmpB), false, '--all must prune projB tmp too');

  // 6) Lease lock blocks live concurrent run and reclaims dead-PID stale lock
  const maintLockPath = path.join(path.dirname(f.policyPath), 'maintenance.lock.json');
  fs.writeFileSync(maintLockPath, JSON.stringify({
    pid: process.pid,
    owner: 'other-live-holder',
    scope: 'scheduled-maintenance',
    started_at: new Date(now).toISOString(),
    lease_ms: 900000
  }), 'utf8');
  const lockedRun = runScheduledBridgeMaintenanceIfDue({ dataRoots: [dataA], policy: pol, policyPath: f.policyPath, nowMs: now + 1000, apply: true });
  assert.equal(lockedRun.skipped, true);
  assert.equal(lockedRun.reason, 'locked');

  fs.writeFileSync(maintLockPath, JSON.stringify({
    pid: 99999999,
    owner: 'dead-holder',
    scope: 'scheduled-maintenance',
    started_at: new Date(now).toISOString(),
    lease_ms: 900000
  }), 'utf8');
  const reclaimedRun = runScheduledBridgeMaintenanceIfDue({ dataRoots: [dataA], policy: pol, policyPath: f.policyPath, nowMs: now + 2000, apply: true });
  assert.equal(reclaimedRun.skipped, false, 'dead PID lock must be reclaimed safely');
  assert.equal(fs.existsSync(maintLockPath), false, 'lock file must be released after completion');

  // 7) Budget cap stops scan cleanly when maxEntries is reached
  const budgetDir = path.join(f.root, 'budget-store', 'proj', '.tmp');
  for (let i = 0; i < 6; i++) writeAged(path.join(budgetDir, `f-${i}.log`), 'x', 10 * DAY_MS);
  const capped = pruneProjectTmpRoots({ roots: [path.join(f.root, 'budget-store')], expireDays: 7, maxEntries: 3, nowMs: now, apply: false });
  assert.equal(capped.budget_exhausted, true);
  assert.equal(capped.scanned_entries, 3);
});

test('24h end-of-window drain unlocks Codex to 100%, stages AGY & Claude pools (24h->95%, 6h->100%), resolves dual-drain urgency, and suppresses contradictory alerts', t => {
  const {
    evaluateAgyModelPools,
    compareEndOfWindowDrainUrgency,
    evaluateCodexConcurrencyGate,
    evaluateAgyQuotaGate
  } = require('../src/routing-policy.cjs');
  const now = anchorNowMs();
  const base = defaultPolicy();
  const scope = { project: 'P:\\drain-test', data: 'P:\\drain-data', review_category: 'quant' };
  const makeCodexReply = (usedPercent, hoursLeft, extra = {}) => ({
    ordinaryUsageAllowed: extra.ordinaryUsageAllowed ?? true,
    rateLimits: {
      planType: 'pro',
      primary: {
        usedPercent,
        windowDurationMins: 10080,
        resetsAt: Math.floor((now + hoursLeft * 3600000) / 1000)
      }
    }
  });
  const makeAgyExt = ({ w7Used, w7Hours, w5Used = 10, w5Hours = 3, poolUsed = 20, poolHours = 120 }) => ({
    available: true,
    source: 'agy_cli_usage',
    five_hour_used_percent: w5Used,
    five_hour_resets_at: new Date(now + w5Hours * 3600000).toISOString(),
    weekly_used_percent: w7Used,
    weekly_resets_at: w7Hours === null ? null : new Date(now + w7Hours * 3600000).toISOString(),
    buckets: {
      'gemini-5h': { id: 'gemini-5h', used_percent: w5Used, remaining_percent: 100 - w5Used, resets_at: new Date(now + w5Hours * 3600000).toISOString() },
      'gemini-weekly': { id: 'gemini-weekly', used_percent: w7Used, remaining_percent: 100 - w7Used, resets_at: w7Hours === null ? null : new Date(now + w7Hours * 3600000).toISOString() },
      '3p-5h': { id: '3p-5h', used_percent: 5, remaining_percent: 95, resets_at: new Date(now + 4 * 3600000).toISOString() },
      '3p-weekly': { id: '3p-weekly', used_percent: poolUsed, remaining_percent: 100 - poolUsed, resets_at: poolHours === null ? null : new Date(now + poolHours * 3600000).toISOString() }
    }
  });
  const policyWithClaude = resolveProjectPolicy({
    ...base,
    agy_model_pools: {
      claude: {
        match: 'claude',
        weekly_protect_used_percent: 90,
        window_5h_caution_percent: 75,
        window_5h_protect_percent: 88,
        bucket_5h: '3p-5h',
        bucket_7d: '3p-weekly',
        default_model: 'pool-std',
        review_model: 'pool-rev'
      }
    }
  }, scope);

  // 1) Codex <= 24h unlocks to 100% (even at 97%), bypasses ahead/high concurrency throttles, and steers AGY writes to Codex
  const codexReg97 = evaluateCodexPacing(makeCodexReply(97, 36), policyWithClaude.pacing, now);
  assert.equal(codexReg97.drain_window_active, false);
  assert.equal(codexReg97.effective_protect_used_percent, 97);
  assert.equal(codexReg97.band, 'codex_protected');

  const codexDrain97 = evaluateCodexPacing(makeCodexReply(97, 18), policyWithClaude.pacing, now);
  assert.equal(codexDrain97.drain_window_active, true);
  assert.equal(codexDrain97.effective_protect_used_percent, 100);
  assert.equal(codexDrain97.band, 'codex_drain');
  assert.equal(codexDrain97.exhausted, false);

  const codexDrain100 = evaluateCodexPacing(makeCodexReply(100, 18), policyWithClaude.pacing, now);
  assert.equal(codexDrain100.band, 'codex_protected');
  assert.equal(codexDrain100.exhausted, true);

  // Last 10s before Codex reset must not snap back due to hour rounding
  const codexLast10s = evaluateCodexPacing({
    ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: Math.floor((now + 10_000) / 1000) } }
  }, policyWithClaude.pacing, now);
  assert.equal(codexLast10s.drain_window_active, true);
  assert.equal(codexLast10s.band, 'codex_drain');

  const concGateDrain = evaluateCodexConcurrencyGate({
    args: { prompt: 'finish work' },
    projectPolicy: policyWithClaude,
    codexPacing: codexDrain97,
    agyPacing: { limited: false, exhausted: false },
    totalActiveCodexTasks: 5
  });
  assert.equal(concGateDrain.blocked, false, 'Codex in 24h drain should not be throttled by ahead/high concurrency caps');

  const agyFreshExt = makeAgyExt({ w7Used: 20, w7Hours: 120 });
  const agyFreshPacing = evaluateAgyPacing({ agyUsage: { available: false }, agyExternal: agyFreshExt, projectPolicy: policyWithClaude, codexPacing: codexDrain97, nowMs: now });
  const steerToCodexDrain = evaluateAgyQuotaGate({
    toolName: 'write_file',
    args: { Path: 'a.js' },
    lastUserInput: 'implement feature',
    projectPolicy: policyWithClaude,
    codexPacing: codexDrain97,
    agyPacing: agyFreshPacing,
    nowMs: now
  });
  assert.equal(steerToCodexDrain.blocked, false);
  assert.equal(steerToCodexDrain.kind, 'codex_priority_advisory');
  assert.match(steerToCodexDrain.note, /到期清仓/);

  const steerToCodexDrainHard = evaluateAgyQuotaGate({
    toolName: 'write_file',
    args: { Path: 'a.js' },
    lastUserInput: 'implement feature',
    projectPolicy: { ...policyWithClaude, pacing: { ...policyWithClaude.pacing, enforce_codex_priority: 'writes' } },
    codexPacing: codexDrain97,
    agyPacing: agyFreshPacing,
    nowMs: now
  });
  assert.equal(steerToCodexDrainHard.blocked, true);
  assert.equal(steerToCodexDrainHard.kind, 'codex_priority_route');
  assert.match(steerToCodexDrainHard.reason, /到期清仓/);

  // 2) Live AGY scenario: 83.1% used, 14.94h to reset vs fresh Codex (0% used, 165.71h to reset)
  const codexFresh = evaluateCodexPacing(makeCodexReply(0, 165.71), policyWithClaude.pacing, now);
  const agyExpiringExt = makeAgyExt({ w7Used: 83.1, w7Hours: 14.94, w5Used: 7.24, poolUsed: 88, poolHours: 18 });
  const routeAgyDrain = decideRoute({
    projectPolicy: policyWithClaude,
    projectScope: scope,
    codexPacing: codexFresh,
    agyExternal: agyExpiringExt,
    nowMs: now
  });
  assert.equal(routeAgyDrain.preferred_engine, 'agy');
  assert.equal(routeAgyDrain.reason, 'agy_end_of_window_drain');
  assert.equal(routeAgyDrain.agy_pacing.window_7d.drain_window_active, true);
  assert.equal(routeAgyDrain.agy_pacing.window_7d.buffer_unlocked, false);
  assert.equal(routeAgyDrain.agy_pacing.window_7d.protect_used_percent, 95);
  assert.equal(routeAgyDrain.agy_pacing.window_7d.buffer_percent, 5);
  assert.equal(routeAgyDrain.agy_pacing.window_7d.usable_remaining_percent, 11.9);
  assert.equal(routeAgyDrain.agy_pacing.window_7d.band, 'agy_drain');
  assert.equal(routeAgyDrain.agy_usage_alert, null, 'AGY drain must NOT fire contradictory weekly_75_high/weekly_overburn alerts');
  assert.match(routeAgyDrain.summary_line, /优先 AGY 到期清仓/);
  assert.match(routeAgyDrain.summary_line, /≤24h清仓放宽至95%/);

  // Even if AGY pacing_delta > 10% during drain, linear advisory must stay silent
  const agyGateDuringDrain = evaluateAgyQuotaGate({
    toolName: 'invoke_subagent',
    args: { TypeName: 'self', Role: 'Impl', Prompt: 'work' },
    projectPolicy: policyWithClaude,
    codexPacing: codexFresh,
    agyPacing: {
      ...routeAgyDrain.agy_pacing,
      window_7d: { ...routeAgyDrain.agy_pacing.window_7d, pacing_delta: 14 }
    },
    route: routeAgyDrain,
    nowMs: now
  });
  assert.equal(agyGateDuringDrain.blocked, false);
  assert.equal(agyGateDuringDrain.note, undefined);

  // AGY 5h caution still throttles agy_drain to protect the 5h bucket
  const agy5hCautionExt = makeAgyExt({ w7Used: 83.1, w7Hours: 14.94, w5Used: 78 });
  const routeAgy5hCaution = decideRoute({
    projectPolicy: policyWithClaude,
    projectScope: scope,
    codexPacing: codexFresh,
    agyExternal: agy5hCautionExt,
    nowMs: now
  });
  assert.notEqual(routeAgy5hCaution.reason, 'agy_end_of_window_drain');
  assert.equal(routeAgy5hCaution.agy_usage_alert?.level, '5h_75_caution');

  // 3) Claude independent pool mirrors AGY: 24h->95% (linear_quota_available=true even when > elapsedRatio*95%), 95% hard_stop, <=6h->100%
  const claude18h = routeAgyDrain.agy_model_pools.claude;
  assert.equal(claude18h.drain_window_active, true);
  assert.equal(claude18h.buffer_unlocked, false);
  assert.equal(claude18h.weekly_protect_used_percent, 95);
  assert.equal(claude18h.buffer_percent, 5);
  assert.equal(claude18h.usable_remaining_percent, 7);
  assert.equal(claude18h.band, 'drain_window');
  assert.equal(claude18h.stopped, false);
  assert.equal(claude18h.linear_quota_available, true, '24h drain pool must not deadlock on linear target math');
  assert.equal(claude18h.linear_remaining_percent, 7);

  const claude18hAt95 = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: makeAgyExt({ w7Used: 50, w7Hours: 100, poolUsed: 95, poolHours: 18 }),
    projectPolicy: policyWithClaude,
    nowMs: now
  }).claude;
  assert.equal(claude18hAt95.stopped, true);
  assert.equal(claude18hAt95.band, 'hard_stop');
  assert.equal(claude18hAt95.linear_quota_available, false);

  const claude4hAt96 = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: makeAgyExt({ w7Used: 50, w7Hours: 100, poolUsed: 96, poolHours: 4 }),
    projectPolicy: policyWithClaude,
    nowMs: now
  }).claude;
  assert.equal(claude4hAt96.buffer_unlocked, true);
  assert.equal(claude4hAt96.weekly_protect_used_percent, 100);
  assert.equal(claude4hAt96.buffer_percent, 0);
  assert.equal(claude4hAt96.stopped, false);
  assert.equal(claude4hAt96.band, 'buffer_unlocked_drain');
  assert.equal(claude4hAt96.linear_quota_available, true);
  assert.equal(claude4hAt96.linear_remaining_percent, 4);

  const claude30hAt88 = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: makeAgyExt({ w7Used: 50, w7Hours: 100, poolUsed: 88, poolHours: 30 }),
    projectPolicy: policyWithClaude,
    nowMs: now
  }).claude;
  assert.equal(claude30hAt88.drain_window_active, false);
  assert.equal(claude30hAt88.buffer_unlocked, false);
  assert.equal(claude30hAt88.weekly_protect_used_percent, 90);
  assert.equal(claude30hAt88.linear_quota_available, false, '>24h pool keeps strict linear pacing cap');

  // Unactivated 0% pool must never falsely enter 24h drain or 6h unlock
  const claudeUnactivated = evaluateAgyModelPools({
    agyUsage: { available: false },
    agyExternal: makeAgyExt({ w7Used: 83.1, w7Hours: 14.94, poolUsed: 0, poolHours: null }),
    projectPolicy: policyWithClaude,
    nowMs: now
  }).claude;
  assert.equal(claudeUnactivated.window_active, false);
  assert.equal(claudeUnactivated.drain_window_active, false);
  assert.equal(claudeUnactivated.buffer_unlocked, false);
  assert.equal(claudeUnactivated.weekly_protect_used_percent, 90);

  // 4) Dual-drain urgency comparison: <=6h beats >6h; within same tier, higher %/h drain rate wins
  const codex20hRem15 = evaluateCodexPacing(makeCodexReply(85, 20), policyWithClaude.pacing, now);
  const agy3hRem10Ext = makeAgyExt({ w7Used: 90, w7Hours: 3 });
  const dualAgyFinal = decideRoute({
    projectPolicy: policyWithClaude,
    projectScope: scope,
    codexPacing: codex20hRem15,
    agyExternal: agy3hRem10Ext,
    nowMs: now
  });
  assert.equal(dualAgyFinal.preferred_engine, 'agy');
  assert.equal(dualAgyFinal.reason, 'agy_end_of_window_drain');

  const codex4hRem12 = evaluateCodexPacing(makeCodexReply(88, 4), policyWithClaude.pacing, now);
  const agy18hRem15Ext = makeAgyExt({ w7Used: 80, w7Hours: 18 });
  const dualCodexFinal = decideRoute({
    projectPolicy: policyWithClaude,
    projectScope: scope,
    codexPacing: codex4hRem12,
    agyExternal: agy18hRem15Ext,
    nowMs: now
  });
  assert.equal(dualCodexFinal.preferred_engine, 'codex');
  assert.equal(dualCodexFinal.reason, 'codex_end_of_window_drain');

  const rateWinsAgy = compareEndOfWindowDrainUrgency(
    { hours_until_reset: 20, remaining_percent: 10 }, // 0.5%/h
    { window_7d: { hours_until_reset: 12, usable_remaining_percent: 20, buffer_unlock_window_hours: 6 } } // 1.67%/h
  );
  assert.equal(rateWinsAgy.winner, 'agy');

  const rateWinsCodex = compareEndOfWindowDrainUrgency(
    { hours_until_reset: 15, remaining_percent: 45 }, // 3%/h
    { window_7d: { hours_until_reset: 12, usable_remaining_percent: 6, buffer_unlock_window_hours: 6 } } // 0.5%/h
  );
  assert.equal(rateWinsCodex.winner, 'codex');

  // AGY drain still activates even when Codex pacing_delta is null
  const codexNullDelta = { available: true, used_percent: 30, remaining_percent: 70, pacing_delta: null, band: 'balanced' };
  const routeNullCodexDelta = decideRoute({
    projectPolicy: policyWithClaude,
    projectScope: scope,
    codexPacing: codexNullDelta,
    agyExternal: agyExpiringExt,
    nowMs: now
  });
  assert.equal(routeNullCodexDelta.preferred_engine, 'agy');
  assert.equal(routeNullCodexDelta.reason, 'agy_end_of_window_drain');
});

test('codex_sprint state machine handles fast/slowdown tiers, 4-way auto-disable, concurrency gates, locked agy override, and Mode.ps1 CLI', async t => {
  const f = fixture(t);
  const now = anchorNowMs();
  const baseResetIso = relIso(now, 48 * HOUR_MS);
  const expiresIso = relIso(now, 24 * HOUR_MS);
  const makePacing = (usedPct, overrides = {}) => ({
    available: true,
    window_active: true,
    used_percent: usedPct,
    remaining_percent: Math.round((100 - usedPct) * 100) / 100,
    resets_at: baseResetIso,
    hours_until_reset: 48,
    hard_limited: false,
    exhausted: usedPct >= 100,
    band: usedPct >= 97 ? 'codex_protected' : (usedPct >= 92 ? 'agy_priority' : 'balanced'),
    has_extra_credits: true,
    credits: { has_credits: true, unlimited: false, balance: '500.0' },
    ...overrides
  });

  const activeSprintCfg = {
    enabled: true,
    model: null,
    reasoning_effort: 'max',
    speed_tier: 'fast',
    slowdown_remaining_percent: 20,
    usage_drop_reset_percent: 10,
    allow_review_only_model: true,
    override_locked_agy: false,
    ttl_hours: 24,
    enabled_at: relIso(now, -HOUR_MS),
    expires_at: expiresIso,
    baseline_resets_at: baseResetIso,
    opened_used_percent: 15,
    peak_used_percent: 45
  };

  // 1) 0%..79% => fast active, no slowdown
  const sFast = evaluateCodexSprintState({ codexSprint: activeSprintCfg, codexPacing: makePacing(79), nowMs: now });
  assert.equal(sFast.active, true);
  assert.equal(sFast.slowdown_active, false);
  assert.equal(sFast.effective_service_tier, 'fast');
  assert.equal(sFast.next_peak_used_percent, 79);
  assert.equal(sFast.needs_snapshot_update, true);

  // 2) 80%..99% (remaining <= 20%) => slowdown to default speed while keeping sprint active & max effort
  const sSlow80 = evaluateCodexSprintState({ codexSprint: activeSprintCfg, codexPacing: makePacing(80), nowMs: now });
  assert.equal(sSlow80.active, true);
  assert.equal(sSlow80.slowdown_active, true);
  assert.equal(sSlow80.effective_service_tier, 'default');
  assert.equal(sSlow80.reasoning_effort, 'max');

  const sSlow98 = evaluateCodexSprintState({ codexSprint: activeSprintCfg, codexPacing: makePacing(98), nowMs: now });
  assert.equal(sSlow98.active, true);
  assert.equal(sSlow98.slowdown_active, true);
  assert.equal(sSlow98.effective_service_tier, 'default');

  // 3) Concurrency gate bypasses 85%/92%/97% throttles during active sprint, still hard-blocks at 100%
  const polWithSprint = {
    ...defaultPolicy(),
    codex_sprint: activeSprintCfg
  };
  const sprintProjPolicy = resolveProjectPolicy(polWithSprint, { project: f.project });
  const gateAt98 = evaluateCodexConcurrencyGate({
    args: { prompt: '正常继续冲刺任务' },
    projectPolicy: sprintProjPolicy,
    codexPacing: makePacing(98),
    agyPacing: { exhausted: false },
    totalActiveCodexTasks: 10,
    nowMs: now
  });
  assert.equal(gateAt98.blocked, false);

  const gateAt100 = evaluateCodexConcurrencyGate({
    args: { prompt: '禁止偷烧 credits' },
    projectPolicy: sprintProjPolicy,
    codexPacing: makePacing(100),
    agyPacing: { exhausted: false },
    totalActiveCodexTasks: 0,
    nowMs: now
  });
  assert.equal(gateAt100.blocked, true);
  assert.equal(gateAt100.kind, 'codex_exhausted_handover');

  // 4) Reconcile 4-way auto-disable persistence
  const persistDisableCase = (label, sprintPatch, pacing, checkNow, expectedReason) => {
    const p = {
      ...defaultPolicy(),
      codex_sprint: { ...activeSprintCfg, ...sprintPatch }
    };
    saveRoutingPolicy(f.policyPath, p, { nowMs: now });
    const loaded = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: checkNow });
    const res = reconcileCodexSprintState({ policyPath: f.policyPath, policy: loaded, codexPacing: pacing, nowMs: checkNow });
    assert.equal(res.active, false, `${label}: active should be false`);
    assert.equal(res.enabled, false, `${label}: enabled should persist false`);
    assert.equal(res.auto_disabled_reason, expectedReason, `${label}: expected ${expectedReason}`);
    const reread = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: checkNow });
    assert.equal(reread.codex_sprint.enabled, false, `${label}: disk enabled must be false`);
    assert.equal(reread.codex_sprint.auto_disabled_reason, expectedReason, `${label}: disk reason`);
  };

  persistDisableCase('100% quota_exhausted', {}, makePacing(100), now, 'quota_exhausted');
  persistDisableCase('TTL expired', {}, makePacing(50), now + 25 * HOUR_MS, 'ttl_expired');
  persistDisableCase('cycle_reset past baseline_resets_at', { expires_at: relIso(now, 72 * HOUR_MS), ttl_hours: 72 }, makePacing(30), now + 49 * HOUR_MS, 'cycle_reset');
  persistDisableCase('cycle_reset shifted future resets_at', {}, makePacing(10, { resets_at: relIso(now, 168 * HOUR_MS) }), now, 'cycle_reset');
  persistDisableCase('usage_drop_reset external reset to 0%', { peak_used_percent: 45 }, makePacing(0), now, 'usage_drop_reset');
  persistDisableCase('usage_drop_reset drop >= 10%', { peak_used_percent: 45 }, makePacing(5), now, 'usage_drop_reset');

  // Monotonic peak update persists without disabling
  saveRoutingPolicy(f.policyPath, polWithSprint, { nowMs: now });
  const peakTarget = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: now });
  const peakRes = reconcileCodexSprintState({ policyPath: f.policyPath, policy: peakTarget, codexPacing: makePacing(68), nowMs: now });
  assert.equal(peakRes.active, true);
  assert.equal(peakRes.persisted_update, true);
  assert.equal(loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: now }).codex_sprint.peak_used_percent, 68);

  // 5) override_locked_agy: false preserves project agy lock, true temporarily routes to codex
  const lockedAgyPolicy = {
    ...defaultPolicy(),
    projects: { [f.project]: { mode: 'agy' } },
    codex_sprint: { ...activeSprintCfg, override_locked_agy: false }
  };
  const routeKeepAgy = decideRoute({
    policy: lockedAgyPolicy,
    projectPolicy: resolveProjectPolicy(lockedAgyPolicy, { project: f.project }),
    projectScope: { project: f.project },
    codexPacing: makePacing(50),
    nowMs: now
  });
  assert.equal(routeKeepAgy.preferred_engine, 'agy');
  assert.equal(routeKeepAgy.codex_sprint.active, true);

  const lockedOverridePolicy = {
    ...lockedAgyPolicy,
    codex_sprint: { ...activeSprintCfg, override_locked_agy: true }
  };
  const routeOverrideAgy = decideRoute({
    policy: lockedOverridePolicy,
    projectPolicy: resolveProjectPolicy(lockedOverridePolicy, { project: f.project }),
    projectScope: { project: f.project },
    codexPacing: makePacing(50),
    nowMs: now
  });
  assert.equal(routeOverrideAgy.preferred_engine, 'codex');
  assert.equal(routeOverrideAgy.reason, 'codex_sprint_active');
  assert.match(routeOverrideAgy.summary_line, /冲刺=ON\(max\/Fast/);

  // Slowdown route summary check
  const routeSlow = decideRoute({
    policy: polWithSprint,
    projectPolicy: resolveProjectPolicy(polWithSprint, { project: f.project }),
    projectScope: { project: f.project },
    codexPacing: makePacing(85),
    nowMs: now
  });
  assert.equal(routeSlow.preferred_engine, 'codex');
  assert.equal(routeSlow.codex_sprint.slowdown_active, true);
  assert.equal(routeSlow.codex_sprint.effective_service_tier, 'default');
  assert.match(routeSlow.summary_line, /Normal\(剩≤20%\)/);

  // 6) Mode.ps1 codex-sprint CLI --on / --off / status / params
  const quotaCachePath = path.join(path.dirname(f.policyPath), 'quota-cache.json');
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(22),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  saveRoutingPolicy(f.policyPath, defaultPolicy(), { nowMs: now });

  const cliOn = JSON.parse(await runModeCli(['codex-sprint', '--on', '--hours', '12', '--include-agy', '--policy', f.policyPath]));
  assert.equal(cliOn.state, 'enabled');
  assert.equal(cliOn.codex_sprint.enabled, true);
  assert.equal(cliOn.codex_sprint.ttl_hours, 12);
  assert.equal(cliOn.codex_sprint.override_locked_agy, true);
  assert.equal(cliOn.codex_sprint.opened_used_percent, 22);
  assert.equal(cliOn.status.effective_service_tier, 'fast');

  const cliOff = JSON.parse(await runModeCli(['codex-sprint', '--off', '--policy', f.policyPath]));
  assert.equal(cliOff.state, 'disabled');
  assert.equal(cliOff.codex_sprint.enabled, false);
  assert.equal(cliOff.codex_sprint.auto_disabled_reason, 'manual_off');

  // Exhausted quota must reject --on
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(100),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  await assert.rejects(() => runModeCli(['codex-sprint', '--on', '--policy', f.policyPath]), /\[CODEX_SPRINT_REJECTED\]/);

  // 7) [P0] Locked agy + --include-agy reaching 100% exhaustion MUST trigger hard block in both evaluateCodexConcurrencyGate and bindOrigin
  const agyInclude100Pre = resolveProjectPolicy({
    ...defaultPolicy(),
    projects: { [f.project]: { mode: 'agy' } },
    codex_sprint: { ...activeSprintCfg, override_locked_agy: true }
  }, { project: f.project });
  const gateInclude100Pre = evaluateCodexConcurrencyGate({
    args: { prompt: '禁绕过100%硬熔断' },
    projectPolicy: agyInclude100Pre,
    codexPacing: makePacing(100),
    agyPacing: { exhausted: false },
    totalActiveCodexTasks: 0,
    nowMs: now
  });
  assert.equal(gateInclude100Pre.blocked, true);
  assert.equal(gateInclude100Pre.kind, 'codex_exhausted_handover');

  const sprintIncludeLockedPolicy = {
    ...defaultPolicy(),
    projects: { [f.project]: { mode: 'agy' } },
    codex_sprint: { ...activeSprintCfg, override_locked_agy: true }
  };
  saveRoutingPolicy(f.policyPath, sprintIncludeLockedPolicy, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(100),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const bindInclude100 = bindOrigin({
    toolCall: { name: 'codex_run', args: { prompt: '触发100%熔断拦截' } },
    conversationId: '33333333-3333-3333-3333-333333333333',
    workspacePaths: [f.project]
  }, [{ project: f.project, data: f.data }], { nowMs: now });
  assert.equal(bindInclude100.decision, 'deny');
  assert.match(bindInclude100.reason, /CODEX_EXHAUSTED_HANDOVER/);

  // Re-calling bindOrigin or evaluateCodexConcurrencyGate right after quota_exhausted persistence (still 100% exhausted) still hard-blocks, then stops blocking once cycle resets
  const bindInclude100Second = bindOrigin({
    toolCall: { name: 'codex_run', args: { prompt: '第二次仍然拦截' } },
    conversationId: '33333333-3333-3333-3333-333333333333',
    workspacePaths: [f.project]
  }, [{ project: f.project, data: f.data }], { nowMs: now });
  assert.equal(bindInclude100Second.decision, 'deny');
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(10),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const bindAfterReset = bindOrigin({
    toolCall: { name: 'codex_run', args: { prompt: '重置后恢复locked agy显式调用' } },
    conversationId: '33333333-3333-3333-3333-333333333333',
    workspacePaths: [f.project]
  }, [{ project: f.project, data: f.data }], { nowMs: now });
  assert.equal(bindAfterReset.decision, 'allow');

  // 8) [P1] --hours on an expired sprint must NOT revive it; read-only status on expired sprint returns state: 'auto_updated'
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(22),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const expiredSprintPolicy = {
    ...defaultPolicy(),
    codex_sprint: {
      ...activeSprintCfg,
      enabled: true,
      enabled_at: relIso(now, -30 * HOUR_MS),
      expires_at: relIso(now, -2 * HOUR_MS)
    }
  };
  saveRoutingPolicy(f.policyPath, expiredSprintPolicy, { nowMs: now });
  const cliHoursOnExpired = JSON.parse(await runModeCli(['codex-sprint', '--hours', '12', '--policy', f.policyPath]));
  assert.equal(cliHoursOnExpired.state, 'auto_updated');
  assert.equal(cliHoursOnExpired.codex_sprint.enabled, false);
  assert.equal(cliHoursOnExpired.codex_sprint.auto_disabled_reason, 'ttl_expired');
  assert.equal(cliHoursOnExpired.codex_sprint.ttl_hours, 12);

  saveRoutingPolicy(f.policyPath, expiredSprintPolicy, { nowMs: now });
  const cliReadExpired = JSON.parse(await runModeCli(['codex-sprint', '--policy', f.policyPath]));
  assert.equal(cliReadExpired.state, 'auto_updated');
  assert.equal(cliReadExpired.codex_sprint.enabled, false);
  assert.equal(cliReadExpired.codex_sprint.auto_disabled_reason, 'ttl_expired');

  // 9) [P1] params set codex_sprint.enabled=true resets stale anchors, enforces 100% guard, and reconcile backfills missing TTL
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    codex_sprint: {
      ...activeSprintCfg,
      enabled: false,
      expires_at: relIso(now, -5 * HOUR_MS),
      peak_used_percent: 88,
      opened_used_percent: 50,
      auto_disabled_at: relIso(now, -5 * HOUR_MS),
      auto_disabled_reason: 'ttl_expired'
    }
  }, { nowMs: now });
  const paramsOn = JSON.parse(await runModeCli(['params', 'set', '--key', 'codex_sprint.enabled', '--value', 'true', '--policy', f.policyPath]));
  assert.equal(paramsOn.value, true);
  const loadedAfterParamsOn = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: now });
  assert.ok(loadedAfterParamsOn.codex_sprint.expires_at && Date.parse(loadedAfterParamsOn.codex_sprint.expires_at) > now);
  assert.equal(loadedAfterParamsOn.codex_sprint.peak_used_percent, 22);
  assert.equal(loadedAfterParamsOn.codex_sprint.auto_disabled_reason, null);

  saveRoutingPolicy(f.policyPath, defaultPolicy(), { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(100),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  await assert.rejects(() => runModeCli(['params', 'set', '--key', 'codex_sprint.enabled', '--value', 'true', '--policy', f.policyPath]), /\[CODEX_SPRINT_REJECTED\]/);

  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    codex_sprint: { ...activeSprintCfg, enabled: true, enabled_at: null, expires_at: null }
  }, { nowMs: now });
  const loadedNoTtl = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: now });
  const backfilledTtl = reconcileCodexSprintState({ policyPath: f.policyPath, policy: loadedNoTtl, codexPacing: makePacing(50), nowMs: now });
  assert.equal(backfilledTtl.active, true);
  assert.equal(backfilledTtl.persisted_update, true);
  assert.ok(backfilledTtl.expires_at && Date.parse(backfilledTtl.expires_at) > now);

  // 10) [P2] Transient unavailable quota preserves slowdown state; earlier resets_at triggers cycle_reset; explicit default speed avoids false slowdown copy
  const transientSlow = evaluateCodexSprintState({
    codexSprint: { ...activeSprintCfg, peak_used_percent: 85 },
    codexPacing: { available: false },
    nowMs: now
  });
  assert.equal(transientSlow.active, true);
  assert.equal(transientSlow.slowdown_active, true);
  assert.equal(transientSlow.effective_service_tier, 'default');

  const earlyReset = evaluateCodexSprintState({
    codexSprint: activeSprintCfg,
    codexPacing: makePacing(50, { resets_at: relIso(now, 40 * HOUR_MS) }),
    nowMs: now
  });
  assert.equal(earlyReset.active, false);
  assert.equal(earlyReset.should_disable, true);
  assert.equal(earlyReset.disable_reason, 'cycle_reset');

  const explicitDefaultPol = {
    ...defaultPolicy(),
    codex_sprint: { ...activeSprintCfg, speed_tier: 'default' }
  };
  const routeExplicitDefault = decideRoute({
    policy: explicitDefaultPol,
    projectPolicy: resolveProjectPolicy(explicitDefaultPol, { project: f.project }),
    projectScope: { project: f.project },
    codexPacing: makePacing(50),
    nowMs: now
  });
  assert.equal(routeExplicitDefault.codex_sprint.slowdown_active, false);
  assert.equal(routeExplicitDefault.codex_sprint.effective_service_tier, 'default');
  assert.doesNotMatch(routeExplicitDefault.summary_line, /剩≤|降速/);
  assert.match(routeExplicitDefault.summary_line, /Normal常速/);
  saveRoutingPolicy(f.policyPath, explicitDefaultPol, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(50),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const ctxHookRes = contextHook({
    workspacePaths: [f.project],
    conversationId: '44444444-4444-4444-4444-444444444444'
  }, [{ project: f.project, data: f.data }], { nowMs: now });
  const ctxText = ctxHookRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(ctxText, /Normal常速/);
  assert.doesNotMatch(ctxText, /已自动降速/);

  // 11) [P2] Simultaneous TTL expiry + 100% quota exhaustion must report quota_exhausted and hard-block mode:agy + override_locked_agy
  const ttlPlus100Cfg = {
    ...activeSprintCfg,
    override_locked_agy: true,
    enabled_at: relIso(now, -30 * HOUR_MS),
    expires_at: relIso(now, -2 * HOUR_MS)
  };
  const ttlPlus100Eval = evaluateCodexSprintState({
    codexSprint: ttlPlus100Cfg,
    codexPacing: makePacing(100),
    nowMs: now
  });
  assert.equal(ttlPlus100Eval.should_disable, true);
  assert.equal(ttlPlus100Eval.disable_reason, 'quota_exhausted');

  const ttlPlus100Proj = resolveProjectPolicy({
    ...defaultPolicy(),
    projects: { [f.project]: { mode: 'agy' } },
    codex_sprint: ttlPlus100Cfg
  }, { project: f.project });
  const gateTtlPlus100 = evaluateCodexConcurrencyGate({
    args: { prompt: '同时过期与耗尽也必须硬熔断' },
    projectPolicy: ttlPlus100Proj,
    codexPacing: makePacing(100),
    agyPacing: { exhausted: false },
    totalActiveCodexTasks: 0,
    nowMs: now
  });
  assert.equal(gateTtlPlus100.blocked, true);
  assert.equal(gateTtlPlus100.kind, 'codex_exhausted_handover');

  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    projects: { [f.project]: { mode: 'agy' } },
    codex_sprint: ttlPlus100Cfg
  }, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(100),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const bindTtlPlus100 = bindOrigin({
    toolCall: { name: 'codex_run', args: { prompt: 'TTL过期且100%耗尽下禁止放行' } },
    conversationId: '55555555-5555-5555-5555-555555555555',
    workspacePaths: [f.project]
  }, [{ project: f.project, data: f.data }], { nowMs: now });
  assert.equal(bindTtlPlus100.decision, 'deny');
  assert.match(bindTtlPlus100.reason, /CODEX_EXHAUSTED_HANDOVER/);

  // 12) [P2] params set codex_sprint.enabled=true on stale un-reconciled expired enabled=true refreshes TTL/anchors and rejects at 100%
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    codex_sprint: {
      ...activeSprintCfg,
      enabled: true,
      enabled_at: relIso(now, -30 * HOUR_MS),
      expires_at: relIso(now, -2 * HOUR_MS),
      peak_used_percent: 88,
      opened_used_percent: 50
    }
  }, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(22),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const paramsRefreshRes = JSON.parse(await runModeCli(['params', 'set', '--key', 'codex_sprint.enabled', '--value', 'true', '--policy', f.policyPath]));
  assert.equal(paramsRefreshRes.value, true);
  const refreshedPolicy = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: now });
  assert.ok(refreshedPolicy.codex_sprint.expires_at && Date.parse(refreshedPolicy.codex_sprint.expires_at) > now);
  assert.equal(refreshedPolicy.codex_sprint.peak_used_percent, 22);

  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    codex_sprint: {
      ...activeSprintCfg,
      enabled: true,
      enabled_at: relIso(now, -30 * HOUR_MS),
      expires_at: relIso(now, -2 * HOUR_MS)
    }
  }, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(100),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  await assert.rejects(() => runModeCli(['params', 'set', '--key', 'codex_sprint.enabled', '--value', 'true', '--policy', f.policyPath]), /\[CODEX_SPRINT_REJECTED\]/);

  // 13) [P2] params set codex_sprint.enabled=true while already active preserves snapshot updates (peak_used_percent & backfilled TTL)
  saveRoutingPolicy(f.policyPath, {
    ...defaultPolicy(),
    codex_sprint: {
      ...activeSprintCfg,
      enabled: true,
      enabled_at: null,
      expires_at: null,
      peak_used_percent: 25,
      opened_used_percent: 25
    }
  }, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: makePacing(65),
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const paramsKeepSnapshotRes = JSON.parse(await runModeCli(['params', 'set', '--key', 'codex_sprint.enabled', '--value', 'true', '--policy', f.policyPath]));
  assert.equal(paramsKeepSnapshotRes.value, true);
  const keptPolicy = loadRoutingPolicy(f.policyPath, { forceReload: true, nowMs: now });
  assert.equal(keptPolicy.codex_sprint.peak_used_percent, 65);
  assert.ok(keptPolicy.codex_sprint.expires_at && Date.parse(keptPolicy.codex_sprint.expires_at) > now);
});
