'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { modelPolicy, executionRoute, assertEffortSupported, clampEffortForModels, resolveSprintModel, validateJobModels } = require('../src/model-policy.cjs');
const aliases = { reviewer: 'review-model', worker: 'work-model' };
const env = { CODEX_EXECUTOR_REVIEW_ONLY_MODELS: '["reviewer","review-model"]', CODEX_EXECUTOR_EXECUTION_MODELS: '{"simple":"worker","standard":"worker","complex":"worker","expert":"reviewer"}' };
function settings(extra = {}) { return { ...modelPolicy(env, aliases), model_aliases: aliases, model: 'work-model', review_models: { general: 'review-model' }, ...extra }; }
test('review-only list resolves aliases, deduplicates and validates JSON', () => {
  assert.deepEqual(modelPolicy(env, aliases).review_only_models, ['review-model']);
  assert.deepEqual(modelPolicy({}, aliases).review_only_models, []);
  assert.throws(() => modelPolicy({ CODEX_EXECUTOR_REVIEW_ONLY_MODELS: '{}' }, aliases), /JSON array/);
  assert.throws(() => modelPolicy({ CODEX_EXECUTOR_REVIEW_ONLY_MODELS: '[null]' }, aliases), /model ID/);
});
test('explicit, tier and inherited review-only models cannot execute', () => {
  const policy = settings();
  assert.throws(() => executionRoute({ model: 'reviewer' }, policy), /review-only/);
  assert.throws(() => executionRoute({ execution_tier: 'expert' }, policy), /review-only/);
  const parent = { settings: { model: 'review-model' } };
  assert.throws(() => executionRoute({}, policy, parent), /review-only/);
  assert.throws(() => executionRoute({ model: 'worker' }, policy, parent), /user_followup/);
  assert.equal(executionRoute({ model: 'worker', user_followup: '请改用执行模型' }, policy, parent).model, 'work-model');
});
test('review-only parent model does not become an execution model', () => {
  const parent = { review_only: true, settings: { model: 'review-model' } };
  const route = executionRoute({}, settings(), parent);
  assert.equal(route.model, 'work-model');
  assert.equal(route.source, 'default_tier');
});
test('no execution map still enforces review-only policy', () => {
  const policy = { ...modelPolicy({ CODEX_EXECUTOR_REVIEW_ONLY_MODELS: '["reviewer"]' }, aliases), model_aliases: aliases, model: 'work-model' };
  assert.throws(() => executionRoute({ model: 'reviewer' }, policy), /review-only/);
  assert.throws(() => executionRoute({}, policy, { settings: { model: 'review-model' } }), /review-only/);
  assert.throws(() => validateJobModels({ stage: 'execute', settings: { model: 'review-model' } }, policy), /review-only/);
});
test('persisted jobs are checked at execution, while valid review route is allowed', () => {
  const policy = settings();
  const job = { stage: 'review', review_only: true, settings: { model: 'review-model' }, review_route: { category: 'general', model: 'review-model' } };
  assert.doesNotThrow(() => validateJobModels(job, policy));
  assert.throws(() => validateJobModels({ ...job, stage: 'execute', review_only: false }, policy), /review-only/);
  assert.throws(() => validateJobModels({ ...job, review_route: { category: 'general', model: 'other' } }, policy), /Review model/);
});

test('codex_run skip_review fast path is strictly restricted to simple low-risk tasks and rejected for complex/high-risk/review_only', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { Broker } = require('../src/server.cjs');
  const base = process.env.CODEX_EXECUTOR_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'skip-rev-'));
  const project = path.join(root, 'proj');
  const data = path.join(root, 'data');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const dummyEntry = path.join(root, 'noop.cmd');
  fs.writeFileSync(dummyEntry, '@echo off\r\nexit /b 0\r\n', 'utf8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const broker = new Broker({
    ...settings(),
    project,
    data,
    entry: dummyEntry,
    pwsh: 'pwsh.exe',
    reasoning_effort: 'medium',
    service_tier: 'default',
    web_search: 'live',
    allow_sandbox: false,
    review_category: 'general'
  });

  // Must reject non-boolean, review_only, non-simple tiers, and strategy/migration/architecture prompts BEFORE admission
  assert.throws(() => broker.start({ prompt: 'cleanup tmp', execution_tier: 'simple', skip_review: 'yes' }), /skip_review must be boolean/);
  assert.throws(() => broker.start({ prompt: 'review plan', execution_tier: 'simple', review_only: true, skip_review: true }), /cannot be combined with review_only/);
  assert.throws(() => broker.start({ prompt: 'implement module', execution_tier: 'complex', skip_review: true }), /only allowed for execution_tier="simple"/);
  assert.throws(() => broker.start({ prompt: 'standard task', execution_tier: 'standard', skip_review: true }), /only allowed for execution_tier="simple"/);
  assert.throws(() => broker.start({ prompt: '调整动量策略回测参数', execution_tier: 'simple', skip_review: true }), /cannot bypass first-round review/);
  assert.throws(() => broker.start({ prompt: 'run schema migration', execution_tier: 'simple', skip_review: true }), /cannot bypass first-round review/);
  assert.throws(() => broker.start({ prompt: 'edit momentum_strategy.py', execution_tier: 'simple', skip_review: true }), /cannot bypass first-round review/);
  assert.throws(() => broker.start({ prompt: 'edit db_migration.sql', execution_tier: 'simple', skip_review: true }), /cannot bypass first-round review/);
  assert.throws(() => broker.start({ prompt: 'cleanup tmp', execution_tier: 'simple', review_category: 'quant', skip_review: true }), /review_category="quant"/);
  assert.throws(() => broker.start({ prompt: 'cleanup tmp', execution_tier: 'simple', skip_review: true, review_followup: { review_job_id: 'aaaaaaaaaaaaaaaaaaaaaaaa', response: 'fixed' } }), /only allowed for brand-new standalone matters/);
  assert.throws(() => broker.start({ prompt: 'cleanup tmp', execution_tier: 'simple', skip_review: true, plan_decision: { refusal_job_id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } }), /only allowed for brand-new standalone matters/);

  // Positive path: valid simple-tier low-risk mechanical task admits directly in stage='execute' with skipped_simple
  const admitted = broker.start({
    prompt: '删除项目 .tmp 下的过期临时日志',
    user_request: '帮我清理一下过期的临时日志',
    execution_tier: 'simple',
    skip_review: true
  });
  assert.equal(admitted.stage, 'execute');
  assert.equal(admitted.skip_review, true);
  assert.equal(admitted.plan_review?.status, 'skipped_simple');
  assert.equal(admitted.plan_review?.source, 'simple_fast_path');
  try { broker.cancel(admitted.job_id); } catch {}
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const cur = broker.status(admitted.job_id);
    if (['completed', 'failed', 'cancelled', 'timed_out', 'needs_input'].includes(cur.status)) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
});

test('codex_sprint model resolution, effort support validation, and review-only sprint override boundaries', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const base = process.env.CODEX_EXECUTOR_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'mp-sprint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const cacheFile = path.join(root, 'models_cache.json');
  fs.writeFileSync(cacheFile, JSON.stringify({
    models: [
      { slug: 'review-model', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'max' }] },
      { slug: 'work-model', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] }
    ]
  }), 'utf8');

  const pol = settings({ models_cache_file: cacheFile, review_models: { general: 'review-model', quant: 'review-model' } });
  assert.equal(resolveSprintModel(pol, {}), 'review-model');
  assert.equal(resolveSprintModel(pol, { model: 'worker' }), 'work-model');
  assert.equal(resolveSprintModel({ execution_models: { simple: 'work-model', standard: 'work-model', complex: 'work-model' } }, {}), 'work-model');

  assert.doesNotThrow(() => assertEffortSupported(pol, 'review-model', 'max'));
  assert.throws(() => assertEffortSupported(pol, 'work-model', 'max'), /unsupported by model work-model/);

  // Active sprint + explicit sprint override allows review-only model in execute stage
  const validSprintJob = {
    stage: 'execute',
    review_only: false,
    codex_sprint: { active: true },
    execution_route: { tier: 'standard', model: 'review-model', sprint_override: true },
    settings: { ...pol, model: 'review-model', sprint_allow_review_only_execution: true }
  };
  assert.doesNotThrow(() => validateJobModels(validSprintJob, pol));

  // Forged override without active codex_sprint metadata MUST throw
  assert.throws(
    () => validateJobModels({ ...validSprintJob, codex_sprint: { active: false } }, pol),
    /requires active codex_sprint metadata/
  );
  assert.throws(
    () => validateJobModels({
      stage: 'execute',
      review_only: false,
      settings: { ...pol, model: 'review-model' },
      execution_route: { tier: 'standard', model: 'review-model' }
    }, pol),
    /review-only/
  );

  // Sprint continuation on review_only_model succeeds only when allowSprintReviewOnly is true
  const sprintParent = { review_only: false, settings: { model: 'review-model', sprint_allow_review_only_execution: true } };
  assert.throws(() => executionRoute({}, pol, sprintParent), /review-only/);
  assert.equal(executionRoute({}, pol, sprintParent, { allowSprintReviewOnly: true }).model, 'review-model');

  // clampEffortForModels clamps heterogeneous model sets down to the highest mutually supported effort
  assert.equal(clampEffortForModels(pol, ['work-model', 'review-model'], 'max'), 'high');
  assert.equal(clampEffortForModels(pol, ['review-model'], 'max'), 'max');

  // Explicit custom sprint model (neither in execution_models nor in review_only_models) succeeds only with active sprint_override
  fs.writeFileSync(cacheFile, JSON.stringify({
    models: [
      { slug: 'review-model', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'max' }] },
      { slug: 'work-model', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] },
      { slug: 'custom-sprint', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'max' }] }
    ]
  }), 'utf8');
  const customSprintJob = {
    stage: 'execute',
    review_only: false,
    codex_sprint: { active: true },
    execution_route: { tier: null, model: 'custom-sprint', sprint_override: true },
    settings: { ...pol, model: 'custom-sprint' }
  };
  assert.doesNotThrow(() => validateJobModels(customSprintJob, pol));
  assert.throws(
    () => validateJobModels({ ...customSprintJob, codex_sprint: { active: false } }, pol),
    /requires active codex_sprint metadata/
  );
  // sprint_override alone must NEVER bypass review_only_models without sprint_allow_review_only_execution
  assert.throws(
    () => validateJobModels({
      stage: 'execute',
      review_only: false,
      codex_sprint: { active: true },
      execution_route: { tier: null, model: 'review-model', sprint_override: true },
      settings: { ...pol, model: 'review-model' }
    }, pol),
    /restricted to review-only/
  );

  // When allow_review_only_model=false and execution_models.expert is in review_only_models, Broker.start fallback skips review_only_models
  const { Broker, save } = require('../src/server.cjs');
  const { defaultPolicy, saveRoutingPolicy, writeQuotaCache } = require('../src/routing-policy.cjs');
  const projDir = path.join(root, 'proj');
  const dataDir = path.join(root, 'runtime', 'proj');
  const policyPath = path.join(root, 'runtime', 'routing-policy.json');
  const quotaCachePath = path.join(root, 'runtime', 'quota-cache.json');
  const dummyEntry = path.join(root, 'noop.cmd');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(dummyEntry, '@echo off\r\nexit /b 0\r\n', 'utf8');
  const now = Date.now();
  const basePol = defaultPolicy();
  saveRoutingPolicy(policyPath, {
    ...basePol,
    codex_sprint: {
      ...basePol.codex_sprint,
      enabled: true,
      allow_review_only_model: false,
      enabled_at: new Date(now).toISOString(),
      expires_at: new Date(now + 24 * 3600000).toISOString(),
      baseline_resets_at: new Date(now + 48 * 3600000).toISOString(),
      opened_used_percent: 25,
      peak_used_percent: 25
    }
  }, { nowMs: now });
  writeQuotaCache(quotaCachePath, {
    codex_pacing: {
      available: true,
      window_active: true,
      used_percent: 25,
      remaining_percent: 75,
      resets_at: new Date(now + 48 * 3600000).toISOString(),
      hours_until_reset: 48,
      hard_limited: false,
      exhausted: false,
      band: 'balanced'
    },
    agy_usage: { available: true, window_5h: { total_tokens: 1000 }, window_7d: { total_tokens: 5000 } },
    fetched_at: new Date(now).toISOString()
  });
  const sprintBroker = new Broker({
    ...pol,
    project: projDir,
    data: dataDir,
    entry: dummyEntry,
    pwsh: 'pwsh.exe',
    reasoning_effort: 'medium',
    service_tier: 'default',
    web_search: 'live',
    allow_sandbox: false,
    review_category: 'general',
    routing_config_file: policyPath
  });
  const admittedFallback = sprintBroker.start({
    prompt: '验证 allow_review_only_model=false 回退非审核模型',
    user_request: '验证回退工作模型',
    execution_tier: 'standard'
  });
  const admittedSaved = sprintBroker.get(admittedFallback.job_id);
  assert.deepEqual(
    {
      model: admittedSaved.sprint_baseline?.model,
      reasoning_effort: admittedSaved.sprint_baseline?.reasoning_effort,
      explicit_model: admittedSaved.sprint_baseline?.explicit_model,
      explicit_effort: admittedSaved.sprint_baseline?.explicit_effort,
      is_continuation: admittedSaved.sprint_baseline?.is_continuation
    },
    {
      model: 'work-model',
      reasoning_effort: 'medium',
      explicit_model: false,
      explicit_effort: false,
      is_continuation: false
    }
  );
  assert.equal(admittedSaved.sprint_baseline?.execution_route?.model, 'work-model');
  assert.equal(admittedFallback.model, 'work-model');
  assert.equal(admittedFallback.reasoning_effort, 'high');
  try { sprintBroker.cancel(admittedFallback.job_id); } catch {}
  const dl = Date.now() + 8000;
  while (Date.now() < dl) {
    const cur = sprintBroker.status(admittedFallback.job_id);
    if (['completed', 'failed', 'cancelled', 'timed_out', 'needs_input'].includes(cur.status)) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }

  const baselinePolicy = settings();
  assert.throws(
    () => validateJobModels({
      stage: 'execute',
      codex_sprint: { active: false },
      sprint_baseline: { execution_route: { model: 'work-model', tier: 'standard', source: 'task_tier' } },
      execution_route: { model: 'other-work-model', tier: 'standard', source: 'task_tier' },
      settings: { ...baselinePolicy, model: 'other-work-model' }
    }, baselinePolicy),
    /diverges from saved sprint baseline/
  );
  assert.doesNotThrow(() => validateJobModels({
    stage: 'execute',
    codex_sprint: { active: false },
    sprint_baseline: { execution_route: { model: 'review-model', tier: 'standard', source: 'task_tier' } },
    execution_route: { model: 'work-model', tier: 'standard', source: 'sprint_downgrade_fallback' },
    settings: { ...baselinePolicy, model: 'work-model' }
  }, baselinePolicy));
  assert.throws(
    () => validateJobModels({
      stage: 'execute',
      codex_sprint: { active: false },
      sprint_baseline: { execution_route: { model: 'review-model', tier: 'standard', source: 'task_tier' } },
      execution_route: { model: 'review-model', tier: 'standard', source: 'sprint_downgrade_fallback' },
      settings: { ...baselinePolicy, model: 'review-model' }
    }, baselinePolicy),
    /restricted to review-only/
  );
  // P1 #4: Non-sprint job or still-valid baseline cannot abuse source='sprint_downgrade_fallback' to bypass baseline
  assert.throws(
    () => validateJobModels({
      stage: 'execute',
      sprint_baseline: { execution_route: { model: 'work-model', tier: 'simple', source: 'task_tier' } },
      execution_route: { model: 'other-work-model', tier: 'simple', source: 'sprint_downgrade_fallback' },
      settings: { ...baselinePolicy, model: 'other-work-model' }
    }, baselinePolicy),
    /diverges from saved sprint baseline/
  );
  assert.throws(
    () => validateJobModels({
      stage: 'execute',
      codex_sprint: { active: false },
      sprint_baseline: { execution_route: { model: 'work-model', tier: 'standard', source: 'task_tier' } },
      execution_route: { model: 'work-model-2', tier: 'standard', source: 'sprint_downgrade_fallback' },
      settings: { ...baselinePolicy, model: 'work-model-2' }
    }, baselinePolicy),
    /diverges from saved sprint baseline/
  );

  // P1 #5: Continuation started during active sprint keeps original regular sprint_baseline instead of overwriting with review-model
  saveRoutingPolicy(policyPath, {
    ...basePol,
    codex_sprint: {
      ...basePol.codex_sprint,
      enabled: true,
      allow_review_only_model: true,
      enabled_at: new Date(now).toISOString(),
      expires_at: new Date(now + 24 * 3600000).toISOString(),
      baseline_resets_at: new Date(now + 48 * 3600000).toISOString(),
      opened_used_percent: 25,
      peak_used_percent: 25
    }
  }, { nowMs: now });
  const firstSprint = sprintBroker.start({
    prompt: '父冲刺任务验证基线保留',
    user_request: '验证冲刺续接基线不被审核模型污染',
    execution_tier: 'complex'
  });
  const firstSaved = sprintBroker.get(firstSprint.job_id);
  assert.equal(firstSaved.settings.model, 'review-model');
  assert.equal(firstSaved.sprint_baseline?.execution_route?.model, 'work-model');
  try { sprintBroker.cancel(firstSprint.job_id); } catch {}
  const dlFirst = Date.now() + 8000;
  while (Date.now() < dlFirst) {
    const cur = sprintBroker.status(firstSprint.job_id);
    if (['completed', 'failed', 'cancelled', 'timed_out', 'needs_input'].includes(cur.status)) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  save(sprintBroker.jobPath(firstSprint.job_id), {
    ...sprintBroker.get(firstSprint.job_id),
    status: 'completed',
    thread_id: '12345678-1234-4111-8111-123456789001'
  });
  sprintBroker.unlock(firstSprint.job_id);
  const contSprint = sprintBroker.start({
    prompt: '继续冲刺子任务',
    topic_id: firstSprint.topic_id
  });
  const contSaved = sprintBroker.get(contSprint.job_id);
  assert.equal(contSaved.settings.model, 'review-model');
  assert.equal(contSaved.sprint_baseline?.execution_route?.model, 'work-model');
  assert.equal(contSaved.sprint_baseline?.default_model, 'work-model');
  try { sprintBroker.cancel(contSprint.job_id); } catch {}
  const dlCont = Date.now() + 8000;
  while (Date.now() < dlCont) {
    const cur = sprintBroker.status(contSprint.job_id);
    if (['completed', 'failed', 'cancelled', 'timed_out', 'needs_input'].includes(cur.status)) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
});
