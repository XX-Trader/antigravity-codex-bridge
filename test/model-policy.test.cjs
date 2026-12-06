'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { modelPolicy, executionRoute, validateJobModels } = require('../src/model-policy.cjs');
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
