'use strict';
const fs = require('node:fs');
const path = require('node:path');
const requiredTiers = ['simple', 'standard', 'complex'];
const tiers = [...requiredTiers, 'expert'];
class ModelPolicyError extends Error {
  constructor(message) { super('[CODEX_MODEL_CONFIGURATION] ' + message); this.code = 'MODEL_CONFIGURATION'; }
}
function selectedModel(value, aliases = {}) {
  const valid = model => typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model);
  if (!valid(value)) throw new Error('model must be a model ID or configured alias');
  const resolved = Object.hasOwn(aliases, value) ? aliases[value] : value;
  if (!valid(resolved)) throw new Error('Configured model alias must resolve to a model ID');
  return resolved;
}
function modelPolicy(env, aliases) {
  let normal = [];
  if (env.CODEX_EXECUTOR_NORMAL_MODE_MODELS) {
    try { normal = JSON.parse(env.CODEX_EXECUTOR_NORMAL_MODE_MODELS); } catch { throw new ModelPolicyError('Normal-mode models must be a JSON array'); }
    if (!Array.isArray(normal) || normal.length > 20) throw new ModelPolicyError('Normal-mode models must be a JSON array of at most 20 models');
    normal = [...new Set(normal.map(value => selectedModel(value, aliases)))];
  }
  let reviewOnly = [];
  if (env.CODEX_EXECUTOR_REVIEW_ONLY_MODELS) {
    try { reviewOnly = JSON.parse(env.CODEX_EXECUTOR_REVIEW_ONLY_MODELS); } catch { throw new ModelPolicyError('Review-only models must be a JSON array'); }
    if (!Array.isArray(reviewOnly) || reviewOnly.length > 20) throw new ModelPolicyError('Review-only models must be a JSON array of at most 20 models');
    reviewOnly = [...new Set(reviewOnly.map(value => selectedModel(value, aliases)))];
  }
  const modePolicy = { normal_mode_models: normal, review_only_models: reviewOnly };
  if (!env.CODEX_EXECUTOR_EXECUTION_MODELS) return modePolicy;
  let map;
  try { map = JSON.parse(env.CODEX_EXECUTOR_EXECUTION_MODELS); } catch { throw new ModelPolicyError('Execution models must be a JSON tier map'); }
  if (!map || Array.isArray(map) || typeof map !== 'object' || requiredTiers.some(k => !Object.hasOwn(map, k)) || Object.keys(map).some(k => !tiers.includes(k))) throw new ModelPolicyError('Configure simple, standard and complex execution tiers, with optional expert only');
  const execution_models = Object.fromEntries(tiers.filter(k => Object.hasOwn(map, k)).map(k => [k, selectedModel(map[k], aliases)]));
  if (env.CODEX_EXECUTOR_MODELS_CACHE && !path.isAbsolute(env.CODEX_EXECUTOR_MODELS_CACHE)) throw new ModelPolicyError('Local account model cache path must be absolute');
  return { ...modePolicy, execution_models, models_cache_file: env.CODEX_EXECUTOR_MODELS_CACHE || null };
}
function assertAvailable(settings, model) {
  if (!settings.models_cache_file) return;
  let cache;
  try { cache = JSON.parse(fs.readFileSync(settings.models_cache_file, 'utf8')); }
  catch { throw new ModelPolicyError('Cannot read the configured local account model cache; no model started'); }
  if (!Array.isArray(cache.models) || !cache.models.some(row => row.slug === model)) throw new ModelPolicyError(`Model ${model} is absent from the local account model cache; refresh account availability, do not substitute another model`);
}
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
function assertExecution(settings, model, options = {}) {
  const allowSprintReviewOnly = options.allowSprintReviewOnly === true;
  const allowSprintOverride = options.allowSprintOverride === true;
  if (settings.review_only_models?.includes(model)) {
    if (!allowSprintReviewOnly) {
      throw new ModelPolicyError(`Model ${model} is restricted to review-only and cannot execute`);
    }
    return;
  }
  if (!allowSprintOverride && settings.execution_models && !Object.values(settings.execution_models).includes(model)) throw new ModelPolicyError(`Execution model ${model} is outside the configured execution tiers; use execution_tier=simple|standard|complex|expert`);
}
function clampEffortForModels(settings, models, requestedEffort) {
  if (!settings?.models_cache_file || !requestedEffort) return requestedEffort;
  let cache;
  try { cache = JSON.parse(fs.readFileSync(settings.models_cache_file, 'utf8')); }
  catch { throw new ModelPolicyError('Cannot read the configured local account model cache; no model started'); }
  const uniqueModels = [...new Set((Array.isArray(models) ? models : [models]).filter(Boolean))];
  if (!uniqueModels.length) return requestedEffort;
  let intersected = null;
  for (const model of uniqueModels) {
    const row = Array.isArray(cache.models) ? cache.models.find(item => item.slug === model) : null;
    if (!row || !Array.isArray(row.supported_reasoning_levels) || row.supported_reasoning_levels.length === 0) continue;
    const supported = new Set(row.supported_reasoning_levels.map(item => typeof item === 'string' ? item : item?.effort).filter(Boolean));
    if (supported.size === 0) continue;
    intersected = intersected === null ? supported : new Set([...intersected].filter(e => supported.has(e)));
  }
  if (intersected === null) return requestedEffort;
  if (intersected.has(requestedEffort)) return requestedEffort;
  const reqIdx = EFFORT_ORDER.indexOf(requestedEffort);
  if (reqIdx >= 0) {
    for (let i = reqIdx - 1; i >= 0; i -= 1) {
      if (intersected.has(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
    }
  }
  for (const candidate of EFFORT_ORDER) {
    if (intersected.has(candidate)) return candidate;
  }
  return requestedEffort;
}
function assertEffortSupported(settings, model, effort) {
  if (!settings?.models_cache_file || !model || !effort) return;
  let cache;
  try { cache = JSON.parse(fs.readFileSync(settings.models_cache_file, 'utf8')); }
  catch { throw new ModelPolicyError('Cannot read the configured local account model cache; no model started'); }
  const row = Array.isArray(cache.models) ? cache.models.find(item => item.slug === model) : null;
  if (!row) throw new ModelPolicyError(`Model ${model} is absent from the local account model cache; refresh account availability, do not substitute another model`);
  if (Array.isArray(row.supported_reasoning_levels) && row.supported_reasoning_levels.length > 0) {
    const supported = row.supported_reasoning_levels.map(item => typeof item === 'string' ? item : item?.effort).filter(Boolean);
    if (supported.length > 0 && !supported.includes(effort)) {
      throw new ModelPolicyError(`Reasoning effort "${effort}" is unsupported by model ${model} (supported: ${supported.join(', ')})`);
    }
  }
}
function resolveSprintModel(settings, sprintCfg = {}) {
  if (sprintCfg?.model) return selectedModel(sprintCfg.model, settings?.model_aliases || {});
  return settings?.review_models?.quant
    || settings?.review_models?.general
    || settings?.execution_models?.expert
    || settings?.execution_models?.complex
    || settings?.model
    || null;
}
function executionRoute(input, settings, parent, options = {}) {
  if (input.execution_tier !== undefined && !tiers.includes(input.execution_tier)) throw new ModelPolicyError('execution_tier must be simple, standard, complex or expert');
  const map = settings.execution_models;
  if (input.execution_tier && !map) throw new ModelPolicyError('No execution tier map is configured');
  if (input.execution_tier && !Object.hasOwn(map, input.execution_tier)) throw new ModelPolicyError(`Execution tier ${input.execution_tier} is not configured; do not substitute another tier`);
  const explicit = input.model !== undefined ? selectedModel(input.model, settings.model_aliases) : null;
  if (input.execution_tier && explicit && map[input.execution_tier] !== explicit) throw new ModelPolicyError('model conflicts with execution_tier');
  const parentModel = parent?.review_only ? null : parent?.settings?.model;
  const model = (input.execution_tier && map[input.execution_tier]) || explicit || parentModel || (map ? map.standard : settings.model);
  assertExecution(settings, model, {
    allowSprintReviewOnly: options.allowSprintReviewOnly === true && !explicit && !input.execution_tier && model === parentModel,
    allowSprintOverride: options.allowSprintOverride === true && !explicit && !input.execution_tier && model === parentModel
  });
  if (parentModel && model !== parentModel && !input.user_followup?.trim()) throw new ModelPolicyError('Changing the model of an existing matter requires the actual human instruction in user_followup; otherwise omit the tier and keep its model');
  return { model: model || null, tier: map ? tiers.find(k => map[k] === model) : null,
    source: input.execution_tier ? 'task_tier' : explicit ? 'compatible_model_parameter' : parentModel ? 'session_inherited' : 'default_tier' };
}
function validateJobModels(job, settings) {
  const allowSprintReviewOnly = Boolean(
    job?.codex_sprint?.active === true
    && job?.settings?.sprint_allow_review_only_execution === true
  );
  const allowSprintOverride = Boolean(
    job?.codex_sprint?.active === true
    && job?.execution_route?.sprint_override === true
  );
  if (job.settings?.sprint_allow_review_only_execution && job.codex_sprint?.active !== true) {
    throw new ModelPolicyError('Sprint review-only execution override requires active codex_sprint metadata');
  }
  if (job.execution_route?.sprint_override && job.codex_sprint?.active !== true) {
    throw new ModelPolicyError('Sprint execution route override requires active codex_sprint metadata');
  }
  if (job.codex_sprint?.active !== true && job.sprint_baseline?.execution_route?.model && job.execution_route?.model !== job.sprint_baseline.execution_route.model) {
    let validDowngradeFallback = false;
    if (job.codex_sprint?.active === false && job.execution_route?.source === 'sprint_downgrade_fallback') {
      try {
        assertExecution(settings, job.sprint_baseline.execution_route.model);
        assertAvailable(settings, job.sprint_baseline.execution_route.model);
      } catch {
        validDowngradeFallback = true;
      }
    }
    if (!validDowngradeFallback) {
      throw new ModelPolicyError('Execution model diverges from saved sprint baseline outside active sprint');
    }
  }
  if (job.stage !== 'review') assertExecution(settings, job.settings.model, { allowSprintReviewOnly, allowSprintOverride });
  if (settings.execution_models && job.execution_route && job.execution_route.model !== job.settings.model) throw new ModelPolicyError('Saved execution model disagrees with its route');
  if (job.stage === 'review') {
    const category = job.review_route?.category;
    const expected = settings.review_models?.[category] || (!settings.execution_models ? settings.review_models?.general || settings.model : null);
    if ((settings.execution_models && !expected) || (job.review_route?.model || null) !== (expected || null)) throw new ModelPolicyError('Review model does not match the configured general/quant role');
    assertAvailable(settings, expected);
  } else if (!job.review_only) assertAvailable(settings, job.settings.model);
}
function unsupportedModel(error) {
  // CLI service errors only, before any tool execution; never match command stdout.
  let body;
  const at = typeof error === 'string' ? error.indexOf('{') : -1;
  try { body = JSON.parse(error.slice(at)); } catch { return false; }
  const detail = body.error || body;
  return detail.code === 'model_not_found' && /model.*not supported|model.*not found/i.test(detail.message || '');
}
module.exports = { ModelPolicyError, selectedModel, modelPolicy, executionRoute, assertAvailable, assertEffortSupported, clampEffortForModels, resolveSprintModel, validateJobModels, unsupportedModel };
