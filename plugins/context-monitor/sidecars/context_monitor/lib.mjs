import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PLUGIN_ROOT_DIR, DEFAULT_CONTEXT_GUARD, DEFAULT_HANDOFF, DEFAULT_DIFF_REVIEW } from './constants.mjs';
import {
  withFileLockSync,
  withFileLockAsync,
  readJsonCached,
  readGuardStateCached,
  invalidateGuardStateCache,
  invalidateJsonFileCache,
  enqueueStateWrite,
  writeJsonAtomic,
  writeJsonAtomicAsync,
  isValidConversationId,
  resolveAppDataDir
} from './storage.mjs';
import {
  unescapePbtxtString,
  parseAnnotationPbtxt,
  readConversationMeta,
  inspectTranscriptMetrics,
  downsampleSeries,
  loadConversationHistoryAsync,
  classifyContextLevel,
  listRecentConversations
} from './transcript.mjs';
import {
  extractSimpleBreakdownFromMetadata,
  discoverLocalLsEndpoint,
  fetchReadOnlyContextBreakdown,
  getContextBreakdownNonBlocking
} from './ls-breakdown.mjs';

const VALID_MODES = new Set(['off', 'advisory', 'strict']);

function normalizeContextGuard(raw) {
  const cg = { ...DEFAULT_CONTEXT_GUARD };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return cg;
  if (raw.enabled !== undefined) cg.enabled = Boolean(raw.enabled);
  if (typeof raw.mode === 'string' && VALID_MODES.has(raw.mode.trim().toLowerCase())) {
    cg.mode = raw.mode.trim().toLowerCase();
  }
  if (typeof raw.warn_tokens === 'number' && Number.isFinite(raw.warn_tokens) && raw.warn_tokens >= 20000 && raw.warn_tokens <= 2000000) {
    cg.warn_tokens = Math.floor(raw.warn_tokens);
  }
  if (typeof raw.critical_tokens === 'number' && Number.isFinite(raw.critical_tokens) && raw.critical_tokens >= 40000 && raw.critical_tokens <= 3000000) {
    cg.critical_tokens = Math.floor(raw.critical_tokens);
  }
  if (cg.critical_tokens < cg.warn_tokens) cg.critical_tokens = cg.warn_tokens;
  if (typeof raw.warn_tool_rounds === 'number' && Number.isFinite(raw.warn_tool_rounds) && raw.warn_tool_rounds >= 0 && raw.warn_tool_rounds <= 500) {
    cg.warn_tool_rounds = Math.floor(raw.warn_tool_rounds);
  }
  if (raw.checkpoint_triggers_critical !== undefined) {
    cg.checkpoint_triggers_critical = Boolean(raw.checkpoint_triggers_critical);
  }
  if (raw.stop_auto_handoff !== undefined) {
    cg.stop_auto_handoff = Boolean(raw.stop_auto_handoff);
  }
  return cg;
}

function normalizeHandoffConfig(raw) {
  const hc = { ...DEFAULT_HANDOFF };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return hc;
  if (raw.archive_old_conversation !== undefined) hc.archive_old_conversation = Boolean(raw.archive_old_conversation);
  if (raw.block_on_active_tasks !== undefined) hc.block_on_active_tasks = Boolean(raw.block_on_active_tasks);
  if (raw.inherit_model !== undefined) hc.inherit_model = Boolean(raw.inherit_model);
  if (raw.title_suffix_style === 'hash' || raw.title_suffix_style === 'parens') hc.title_suffix_style = raw.title_suffix_style;
  return hc;
}

function normalizeDiffReviewConfig(raw, rawPools) {
  const dr = { ...DEFAULT_DIFF_REVIEW, strong_review_model: null };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const mode = String(raw.mode || '').trim().toLowerCase();
    if (['off', 'advisory', 'auto'].includes(mode)) dr.mode = mode;
    if (typeof raw.min_changed_lines === 'number' && Number.isFinite(raw.min_changed_lines)) dr.min_changed_lines = Math.floor(raw.min_changed_lines);
    if (typeof raw.min_changed_files === 'number' && Number.isFinite(raw.min_changed_files)) dr.min_changed_files = Math.floor(raw.min_changed_files);
    if (typeof raw.complex_min_changed_lines === 'number' && Number.isFinite(raw.complex_min_changed_lines)) dr.complex_min_changed_lines = Math.floor(raw.complex_min_changed_lines);
    if (typeof raw.complex_min_changed_files === 'number' && Number.isFinite(raw.complex_min_changed_files)) dr.complex_min_changed_files = Math.floor(raw.complex_min_changed_files);
    const pref = String(raw.prefer_reviewer || '').trim().toLowerCase();
    if (['auto', 'codex', 'subagent', 'pool'].includes(pref)) dr.prefer_reviewer = pref;
  }
  if (rawPools && typeof rawPools === 'object' && !Array.isArray(rawPools)) {
    for (const cfg of Object.values(rawPools)) {
      const m = String(cfg?.review_model || cfg?.default_model || '').trim();
      if (m) { dr.strong_review_model = m; break; }
    }
  }
  return dr;
}

export function loadContextGuardConfig({ homeDir = homedir(), env = process.env } = {}) {
  const candidatePolicyPaths = [];
  if (typeof env?.CODEX_EXECUTOR_ROUTING_CONFIG === 'string' && env.CODEX_EXECUTOR_ROUTING_CONFIG.trim()) {
    candidatePolicyPaths.push(resolve(env.CODEX_EXECUTOR_ROUTING_CONFIG.trim()));
  }

  let bridgeRoot = null;
  let dataDir = null;
  const mcpPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
  const mcpDoc = readJsonCached(mcpPath);
  if (mcpDoc && typeof mcpDoc === 'object') {
    const executor = mcpDoc?.mcpServers?.['codex-executor'];
    const execEnv = executor?.env || {};
    if (Array.isArray(executor?.args) && typeof executor.args[0] === 'string') {
      bridgeRoot = resolve(dirname(executor.args[0]), '..');
    }
    if (typeof execEnv.CODEX_EXECUTOR_ROUTING_CONFIG === 'string' && execEnv.CODEX_EXECUTOR_ROUTING_CONFIG.trim()) {
      candidatePolicyPaths.push(resolve(execEnv.CODEX_EXECUTOR_ROUTING_CONFIG.trim()));
    }
    if (typeof execEnv.CODEX_EXECUTOR_DATA === 'string' && execEnv.CODEX_EXECUTOR_DATA.trim()) {
      dataDir = resolve(execEnv.CODEX_EXECUTOR_DATA.trim());
      candidatePolicyPaths.push(join(dirname(dataDir), 'routing-policy.json'));
      candidatePolicyPaths.push(join(dataDir, 'routing-policy.json'));
    }
  }

  for (const p of candidatePolicyPaths) {
    if (!p) continue;
    const policyDoc = readJsonCached(p);
    if (!policyDoc || typeof policyDoc !== 'object') continue;
    return {
      config: normalizeContextGuard(policyDoc?.context_guard),
      handoff: normalizeHandoffConfig(policyDoc?.handoff),
      diff_review: normalizeDiffReviewConfig(policyDoc?.diff_review, policyDoc?.agy_model_pools),
      source: 'routing-policy.json',
      policy_path: p,
      state_path: join(dirname(p), 'context-guard-state.json'),
      bridge_root: bridgeRoot
    };
  }

  const fallbackPolicyPath = candidatePolicyPaths[0] || (dataDir ? join(dirname(dataDir), 'routing-policy.json') : null);
  return {
    config: { ...DEFAULT_CONTEXT_GUARD },
    handoff: { ...DEFAULT_HANDOFF },
    diff_review: { ...DEFAULT_DIFF_REVIEW, strong_review_model: null },
    source: 'default',
    policy_path: fallbackPolicyPath,
    state_path: fallbackPolicyPath ? join(dirname(fallbackPolicyPath), 'context-guard-state.json') : null,
    bridge_root: bridgeRoot
  };
}

export function readConversationSnoozeState(statePath, convId) {
  if (!statePath || !convId) return false;
  const doc = readGuardStateCached(statePath);
  return Boolean(doc?.snoozed_conversations?.[convId]?.snoozed);
}

export function readConversationHandoffPrefs(statePath, convId) {
  if (!statePath || !convId) {
    return { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  const doc = readGuardStateCached(statePath);
  const pref = doc?.conversation_prefs?.[convId];
  if (!pref || typeof pref !== 'object') {
    return { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  const hasAutoOverride = typeof pref.auto_handoff === 'boolean';
  const autoHandoff = hasAutoOverride ? pref.auto_handoff : false;
  const autoDiffReview = typeof pref.auto_diff_review === 'boolean' ? pref.auto_diff_review : null;
  const warnTokens = Number.isSafeInteger(pref.warn_tokens) && pref.warn_tokens >= 20000 ? pref.warn_tokens : null;
  const critTokens = Number.isSafeInteger(pref.critical_tokens) && pref.critical_tokens >= 40000 ? pref.critical_tokens : null;
  return {
    has_override: true,
    auto_handoff_override: hasAutoOverride,
    auto_handoff: autoHandoff,
    archive_old: autoHandoff,
    auto_diff_review: autoDiffReview,
    warn_tokens: warnTokens,
    critical_tokens: critTokens
  };
}

function buildGlobalDefaults(cg, diffReview) {
  return {
    auto_handoff: Boolean(cg?.stop_auto_handoff === true),
    auto_diff_review: (diffReview?.mode || 'auto') === 'auto',
    warn_tokens: cg?.warn_tokens ?? DEFAULT_CONTEXT_GUARD.warn_tokens,
    critical_tokens: cg?.critical_tokens ?? DEFAULT_CONTEXT_GUARD.critical_tokens
  };
}

function mergeConversationThresholds(baseCfg, convPrefs) {
  const eff = { ...baseCfg };
  if (convPrefs?.warn_tokens !== null && convPrefs?.warn_tokens !== undefined) {
    eff.warn_tokens = Math.min(1980000, Math.max(40000, convPrefs.warn_tokens));
  }
  if (convPrefs?.critical_tokens !== null && convPrefs?.critical_tokens !== undefined) {
    eff.critical_tokens = Math.min(2000000, Math.max(60000, convPrefs.critical_tokens));
  }
  eff.warn_tokens = Math.min(1980000, Math.max(40000, eff.warn_tokens || DEFAULT_CONTEXT_GUARD.warn_tokens));
  eff.critical_tokens = Math.min(2000000, Math.max(eff.critical_tokens || DEFAULT_CONTEXT_GUARD.critical_tokens, eff.warn_tokens + 20000));
  return eff;
}

function updateGuardStateFile(statePath, mutator, nowMs = Date.now()) {
  if (!statePath) return;
  withFileLockSync(statePath, () => {
    let doc = { schema: 1, conversations: {}, snoozed_conversations: {}, conversation_prefs: {}, updated_at: null };
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          doc = {
            schema: 1,
            conversations: parsed.conversations && typeof parsed.conversations === 'object' ? { ...parsed.conversations } : {},
            snoozed_conversations: parsed.snoozed_conversations && typeof parsed.snoozed_conversations === 'object' ? { ...parsed.snoozed_conversations } : {},
            conversation_prefs: parsed.conversation_prefs && typeof parsed.conversation_prefs === 'object' ? { ...parsed.conversation_prefs } : {},
            updated_at: parsed.updated_at || null
          };
        }
      } catch {}
    }
    mutator(doc);
    doc.updated_at = new Date(nowMs).toISOString();
    writeJsonAtomic(statePath, doc);
    invalidateGuardStateCache(statePath);
  });
}

function applyConvPrefMutation(doc, targetConvId, patch, baseCg, nowMs) {
  if (!targetConvId || !isValidConversationId(targetConvId)) return;
  const hasPrefFields =
    patch.auto_handoff !== undefined ||
    patch.archive_old !== undefined ||
    patch.auto_diff_review !== undefined ||
    patch.warn_tokens !== undefined ||
    patch.critical_tokens !== undefined;
  if (hasPrefFields) {
    const prev = doc.conversation_prefs[targetConvId] || {};
    let nextAuto = typeof prev.auto_handoff === 'boolean' ? prev.auto_handoff : null;
    if (patch.auto_handoff !== undefined) {
      nextAuto = patch.auto_handoff === null ? null : Boolean(patch.auto_handoff);
    }
    const nextArchive = nextAuto === null ? null : nextAuto;
    let nextAutoDiffReview = typeof prev.auto_diff_review === 'boolean' ? prev.auto_diff_review : null;
    if (patch.auto_diff_review !== undefined) {
      nextAutoDiffReview = patch.auto_diff_review === null ? null : Boolean(patch.auto_diff_review);
    }
    let nextWarn = Number.isSafeInteger(prev.warn_tokens) && prev.warn_tokens >= 20000 ? prev.warn_tokens : null;
    let nextCrit = Number.isSafeInteger(prev.critical_tokens) && prev.critical_tokens >= 40000 ? prev.critical_tokens : null;
    const baseWarn = baseCg?.warn_tokens || DEFAULT_CONTEXT_GUARD.warn_tokens;
    const baseCrit = baseCg?.critical_tokens || DEFAULT_CONTEXT_GUARD.critical_tokens;

    if (patch.warn_tokens !== undefined) {
      const w = Math.round(Number(patch.warn_tokens) / 1000) * 1000;
      if (Number.isFinite(w) && w >= 40000 && w <= 1980000) {
        nextWarn = w;
        const effC = nextCrit ?? baseCrit;
        if (effC < nextWarn + 20000) nextCrit = Math.min(2000000, nextWarn + 20000);
      }
    }
    if (patch.critical_tokens !== undefined) {
      const c = Math.round(Number(patch.critical_tokens) / 1000) * 1000;
      if (Number.isFinite(c) && c >= 60000 && c <= 2000000) {
        const effW = nextWarn ?? baseWarn;
        nextCrit = Math.min(2000000, Math.max(c, effW + 20000));
      }
    }

    doc.conversation_prefs[targetConvId] = {
      ...(nextAuto !== null ? { auto_handoff: nextAuto, archive_old: nextArchive } : {}),
      ...(nextAutoDiffReview !== null ? { auto_diff_review: nextAutoDiffReview } : {}),
      ...(nextWarn !== null ? { warn_tokens: nextWarn } : {}),
      ...(nextCrit !== null ? { critical_tokens: nextCrit } : {}),
      updated_at: new Date(nowMs).toISOString()
    };
    if (nextAuto === true) {
      delete doc.snoozed_conversations[targetConvId];
      if (doc.conversations[targetConvId]) {
        doc.conversations[targetConvId].stop_auto_handoff_count = 0;
      }
    }
  }
  if (patch.snooze_auto_handoff !== undefined) {
    if (patch.snooze_auto_handoff) {
      doc.snoozed_conversations[targetConvId] = { snoozed: true, updated_at: new Date(nowMs).toISOString() };
    } else {
      delete doc.snoozed_conversations[targetConvId];
      if (doc.conversations[targetConvId]) {
        doc.conversations[targetConvId].stop_auto_handoff_count = 0;
      }
    }
  }
  if (patch.stop_auto_handoff === true && doc.conversations[targetConvId]) {
    doc.conversations[targetConvId].stop_auto_handoff_count = 0;
  }
}

export function updateContextSettings(patch = {}, { homeDir = homedir(), env = process.env, nowMs = Date.now() } = {}) {
  const loaded = loadContextGuardConfig({ homeDir, env });
  const policyPath = loaded.policy_path;
  if (!policyPath) {
    return { ok: false, error: '未定位到 routing-policy.json，请先完成桥接配置。' };
  }

  const targetConvId = String(patch.conversation_id || patch.snooze_conversation_id || '').trim();
  if (targetConvId && !isValidConversationId(targetConvId)) {
    return { ok: false, error: 'invalid_conversation_id' };
  }
  const isPerConvScoped = Boolean(targetConvId && isValidConversationId(targetConvId));
  if (patch.scope === 'conversation' && !isPerConvScoped) {
    return { ok: false, error: '当前尚未创建会话，请先发送第一条消息后再调整本窗参数。' };
  }
  const isStrictConvScope = patch.scope === 'conversation';
  const writeGlobalThresholds = !isStrictConvScope && (!isPerConvScoped || patch.scope === 'global');
  const applyPerConvState = isPerConvScoped && patch.scope !== 'global';
  const mightMutatePolicy = !isStrictConvScope && Boolean(
    (writeGlobalThresholds && (
      patch.warn_tokens !== undefined ||
      patch.critical_tokens !== undefined ||
      patch.auto_handoff !== undefined ||
      patch.auto_diff_review !== undefined
    )) ||
    patch.stop_auto_handoff !== undefined ||
    patch.diff_review_mode !== undefined ||
    (patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) ||
    patch.archive_old_conversation !== undefined
  );

  let policyDoc = {};
  let curCg = { ...DEFAULT_CONTEXT_GUARD };
  let curHandoff = { ...DEFAULT_HANDOFF };
  let curDiffReview = { ...DEFAULT_DIFF_REVIEW, strong_review_model: null };

  const applyPolicyReadWrite = () => {
    if (existsSync(policyPath)) {
      try {
        policyDoc = JSON.parse(readFileSync(policyPath, 'utf8')) || {};
      } catch {
        policyDoc = {};
      }
    }
    curCg = normalizeContextGuard(policyDoc.context_guard);
    curHandoff = normalizeHandoffConfig(policyDoc.handoff);
    curDiffReview = normalizeDiffReviewConfig(policyDoc.diff_review, policyDoc.agy_model_pools);
    let policyChanged = false;
    let diffReviewChanged = false;

    if (writeGlobalThresholds && patch.warn_tokens !== undefined) {
      const n = Math.round(Number(patch.warn_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 40000 && n <= 1980000) {
        curCg.warn_tokens = n;
        if (curCg.critical_tokens < curCg.warn_tokens + 20000) {
          curCg.critical_tokens = Math.min(2000000, curCg.warn_tokens + 20000);
        }
        policyChanged = true;
      }
    }
    if (writeGlobalThresholds && patch.critical_tokens !== undefined) {
      const n = Math.round(Number(patch.critical_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 60000 && n <= 2000000) {
        curCg.critical_tokens = Math.min(2000000, Math.max(n, curCg.warn_tokens + 20000));
        policyChanged = true;
      }
    }
    if (!isStrictConvScope && (patch.stop_auto_handoff !== undefined || (writeGlobalThresholds && patch.auto_handoff !== undefined))) {
      const val = patch.stop_auto_handoff !== undefined ? patch.stop_auto_handoff : patch.auto_handoff;
      curCg.stop_auto_handoff = Boolean(val);
      policyChanged = true;
    }
    if (!isStrictConvScope && (patch.diff_review_mode !== undefined || (writeGlobalThresholds && patch.auto_diff_review !== undefined))) {
      let nextDrMode = null;
      if (typeof patch.diff_review_mode === 'string') {
        const m = patch.diff_review_mode.trim().toLowerCase();
        if (['off', 'advisory', 'auto'].includes(m)) nextDrMode = m;
      } else if (patch.auto_diff_review !== undefined) {
        nextDrMode = Boolean(patch.auto_diff_review) ? 'auto' : 'off';
      }
      if (nextDrMode) {
        curDiffReview.mode = nextDrMode;
        policyDoc.diff_review = { ...(policyDoc.diff_review && typeof policyDoc.diff_review === 'object' ? policyDoc.diff_review : {}), mode: nextDrMode };
        diffReviewChanged = true;
        policyChanged = true;
      }
    }
    if (!isStrictConvScope && patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) {
      curCg.mode = patch.mode.trim().toLowerCase();
      policyChanged = true;
    }
    if (!isStrictConvScope && patch.archive_old_conversation !== undefined) {
      curHandoff.archive_old_conversation = Boolean(patch.archive_old_conversation);
      policyChanged = true;
    }

    if (policyChanged) {
      policyDoc.context_guard = { ...(policyDoc.context_guard || {}), ...curCg };
      policyDoc.handoff = { ...(policyDoc.handoff || {}), ...curHandoff };
      if (diffReviewChanged) {
        curDiffReview = normalizeDiffReviewConfig(policyDoc.diff_review, policyDoc.agy_model_pools);
      }
      writeJsonAtomic(policyPath, policyDoc);
      invalidateJsonFileCache(policyPath);
    }
  };

  if (mightMutatePolicy) withFileLockSync(policyPath, applyPolicyReadWrite);
  else applyPolicyReadWrite();

  const hasStatePatch = Boolean(
    loaded.state_path &&
    (
      (applyPerConvState && (
        patch.auto_handoff !== undefined ||
        patch.archive_old !== undefined ||
        patch.auto_diff_review !== undefined ||
        patch.warn_tokens !== undefined ||
        patch.critical_tokens !== undefined ||
        patch.snooze_auto_handoff !== undefined
      )) ||
      (applyPerConvState && patch.stop_auto_handoff === true)
    )
  );
  if (hasStatePatch) {
    updateGuardStateFile(loaded.state_path, doc => {
      applyConvPrefMutation(doc, targetConvId, patch, curCg, nowMs);
    }, nowMs);
  }

  const savedPrefs = isPerConvScoped
    ? readConversationHandoffPrefs(loaded.state_path, targetConvId)
    : { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  const effectiveAutoHandoff = savedPrefs.auto_handoff_override
    ? Boolean(savedPrefs.auto_handoff)
    : Boolean(curCg.stop_auto_handoff === true);
  const effectiveAutoDiffReview = typeof savedPrefs.auto_diff_review === 'boolean'
    ? savedPrefs.auto_diff_review
    : ((curDiffReview.mode || 'auto') === 'auto');

  return {
    ok: true,
    scope: writeGlobalThresholds ? 'global' : 'conversation',
    policy_path: policyPath,
    config: mergeConversationThresholds(curCg, savedPrefs),
    global_defaults: buildGlobalDefaults(curCg, curDiffReview),
    handoff: curHandoff,
    diff_review: curDiffReview,
    effective_auto_handoff: effectiveAutoHandoff,
    effective_auto_diff_review: effectiveAutoDiffReview,
    conversation_prefs: savedPrefs,
    snoozed: isPerConvScoped ? readConversationSnoozeState(loaded.state_path, targetConvId) : false
  };
}

export async function updateContextSettingsAsync(patch = {}, { homeDir = homedir(), env = process.env, nowMs = Date.now() } = {}) {
  const loaded = loadContextGuardConfig({ homeDir, env });
  const policyPath = loaded.policy_path;
  if (!policyPath) {
    return { ok: false, error: '未定位到 routing-policy.json，请先完成桥接配置。' };
  }

  const targetConvId = String(patch.conversation_id || patch.snooze_conversation_id || '').trim();
  if (targetConvId && !isValidConversationId(targetConvId)) {
    return { ok: false, error: 'invalid_conversation_id' };
  }
  const isPerConvScoped = Boolean(targetConvId && isValidConversationId(targetConvId));
  if (patch.scope === 'conversation' && !isPerConvScoped) {
    return { ok: false, error: '当前尚未创建会话，请先发送第一条消息后再调整本窗参数。' };
  }
  const isStrictConvScope = patch.scope === 'conversation';
  const writeGlobalThresholds = !isStrictConvScope && (!isPerConvScoped || patch.scope === 'global');
  const applyPerConvState = isPerConvScoped && patch.scope !== 'global';
  const mightMutatePolicy = !isStrictConvScope && Boolean(
    (writeGlobalThresholds && (
      patch.warn_tokens !== undefined ||
      patch.critical_tokens !== undefined ||
      patch.auto_handoff !== undefined ||
      patch.auto_diff_review !== undefined
    )) ||
    patch.stop_auto_handoff !== undefined ||
    patch.diff_review_mode !== undefined ||
    (patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) ||
    patch.archive_old_conversation !== undefined
  );

  let policyDoc = {};
  let curCg = { ...DEFAULT_CONTEXT_GUARD };
  let curHandoff = { ...DEFAULT_HANDOFF };
  let curDiffReview = { ...DEFAULT_DIFF_REVIEW, strong_review_model: null };

  const applyPolicyReadWriteAsync = async () => {
    if (existsSync(policyPath)) {
      try {
        policyDoc = JSON.parse(await readFile(policyPath, 'utf8')) || {};
      } catch {
        policyDoc = {};
      }
    }
    curCg = normalizeContextGuard(policyDoc.context_guard);
    curHandoff = normalizeHandoffConfig(policyDoc.handoff);
    curDiffReview = normalizeDiffReviewConfig(policyDoc.diff_review, policyDoc.agy_model_pools);
    let policyChanged = false;
    let diffReviewChanged = false;

    if (writeGlobalThresholds && patch.warn_tokens !== undefined) {
      const n = Math.round(Number(patch.warn_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 40000 && n <= 1980000) {
        curCg.warn_tokens = n;
        if (curCg.critical_tokens < curCg.warn_tokens + 20000) {
          curCg.critical_tokens = Math.min(2000000, curCg.warn_tokens + 20000);
        }
        policyChanged = true;
      }
    }
    if (writeGlobalThresholds && patch.critical_tokens !== undefined) {
      const n = Math.round(Number(patch.critical_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 60000 && n <= 2000000) {
        curCg.critical_tokens = Math.min(2000000, Math.max(n, curCg.warn_tokens + 20000));
        policyChanged = true;
      }
    }
    if (!isStrictConvScope && (patch.stop_auto_handoff !== undefined || (writeGlobalThresholds && patch.auto_handoff !== undefined))) {
      const val = patch.stop_auto_handoff !== undefined ? patch.stop_auto_handoff : patch.auto_handoff;
      curCg.stop_auto_handoff = Boolean(val);
      policyChanged = true;
    }
    if (!isStrictConvScope && (patch.diff_review_mode !== undefined || (writeGlobalThresholds && patch.auto_diff_review !== undefined))) {
      let nextDrMode = null;
      if (typeof patch.diff_review_mode === 'string') {
        const m = patch.diff_review_mode.trim().toLowerCase();
        if (['off', 'advisory', 'auto'].includes(m)) nextDrMode = m;
      } else if (patch.auto_diff_review !== undefined) {
        nextDrMode = Boolean(patch.auto_diff_review) ? 'auto' : 'off';
      }
      if (nextDrMode) {
        curDiffReview.mode = nextDrMode;
        policyDoc.diff_review = { ...(policyDoc.diff_review && typeof policyDoc.diff_review === 'object' ? policyDoc.diff_review : {}), mode: nextDrMode };
        diffReviewChanged = true;
        policyChanged = true;
      }
    }
    if (!isStrictConvScope && patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) {
      curCg.mode = patch.mode.trim().toLowerCase();
      policyChanged = true;
    }
    if (!isStrictConvScope && patch.archive_old_conversation !== undefined) {
      curHandoff.archive_old_conversation = Boolean(patch.archive_old_conversation);
      policyChanged = true;
    }

    if (policyChanged) {
      policyDoc.context_guard = { ...(policyDoc.context_guard || {}), ...curCg };
      policyDoc.handoff = { ...(policyDoc.handoff || {}), ...curHandoff };
      if (diffReviewChanged) {
        curDiffReview = normalizeDiffReviewConfig(policyDoc.diff_review, policyDoc.agy_model_pools);
      }
      await writeJsonAtomicAsync(policyPath, policyDoc);
      invalidateJsonFileCache(policyPath);
    }
  };

  if (mightMutatePolicy) {
    await enqueueStateWrite(policyPath, () => withFileLockAsync(policyPath, applyPolicyReadWriteAsync));
  } else {
    await applyPolicyReadWriteAsync();
  }

  let nextSnoozed = false;
  let nextPrefs = { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  const hasStatePatch = Boolean(
    loaded.state_path &&
    (
      (applyPerConvState && (
        patch.auto_handoff !== undefined ||
        patch.archive_old !== undefined ||
        patch.auto_diff_review !== undefined ||
        patch.warn_tokens !== undefined ||
        patch.critical_tokens !== undefined ||
        patch.snooze_auto_handoff !== undefined
      )) ||
      (applyPerConvState && patch.stop_auto_handoff === true)
    )
  );
  if (hasStatePatch) {
    await enqueueStateWrite(loaded.state_path, () => withFileLockAsync(loaded.state_path, async () => {
      let doc = { schema: 1, conversations: {}, snoozed_conversations: {}, conversation_prefs: {}, updated_at: null };
      if (existsSync(loaded.state_path)) {
        try {
          const parsed = JSON.parse(await readFile(loaded.state_path, 'utf8'));
          if (parsed && typeof parsed === 'object') {
            doc = {
              schema: 1,
              conversations: parsed.conversations && typeof parsed.conversations === 'object' ? { ...parsed.conversations } : {},
              snoozed_conversations: parsed.snoozed_conversations && typeof parsed.snoozed_conversations === 'object' ? { ...parsed.snoozed_conversations } : {},
              conversation_prefs: parsed.conversation_prefs && typeof parsed.conversation_prefs === 'object' ? { ...parsed.conversation_prefs } : {},
              updated_at: parsed.updated_at || null
            };
          }
        } catch {}
      }
      applyConvPrefMutation(doc, targetConvId, patch, curCg, nowMs);
      doc.updated_at = new Date(nowMs).toISOString();
      nextSnoozed = Boolean(isPerConvScoped && doc.snoozed_conversations[targetConvId]?.snoozed);
      const savedPref = isPerConvScoped ? doc.conversation_prefs[targetConvId] : null;
      if (savedPref) {
        const hasAutoOverride = typeof savedPref.auto_handoff === 'boolean';
        const autoHandoff = hasAutoOverride ? savedPref.auto_handoff : false;
        nextPrefs = {
          has_override: true,
          auto_handoff_override: hasAutoOverride,
          auto_handoff: autoHandoff,
          archive_old: autoHandoff,
          auto_diff_review: typeof savedPref.auto_diff_review === 'boolean' ? savedPref.auto_diff_review : null,
          warn_tokens: Number.isSafeInteger(savedPref.warn_tokens) && savedPref.warn_tokens >= 20000 ? savedPref.warn_tokens : null,
          critical_tokens: Number.isSafeInteger(savedPref.critical_tokens) && savedPref.critical_tokens >= 40000 ? savedPref.critical_tokens : null
        };
      }
      await writeJsonAtomicAsync(loaded.state_path, doc);
      invalidateGuardStateCache(loaded.state_path);
    }));
  } else if (isPerConvScoped) {
    nextSnoozed = readConversationSnoozeState(loaded.state_path, targetConvId);
    nextPrefs = readConversationHandoffPrefs(loaded.state_path, targetConvId);
  }

  const effectiveAutoHandoff = nextPrefs.auto_handoff_override
    ? Boolean(nextPrefs.auto_handoff)
    : Boolean(curCg.stop_auto_handoff === true);
  const effectiveAutoDiffReview = typeof nextPrefs.auto_diff_review === 'boolean'
    ? nextPrefs.auto_diff_review
    : ((curDiffReview.mode || 'auto') === 'auto');

  return {
    ok: true,
    scope: writeGlobalThresholds ? 'global' : 'conversation',
    policy_path: policyPath,
    config: mergeConversationThresholds(curCg, nextPrefs),
    global_defaults: buildGlobalDefaults(curCg, curDiffReview),
    handoff: curHandoff,
    diff_review: curDiffReview,
    effective_auto_handoff: effectiveAutoHandoff,
    effective_auto_diff_review: effectiveAutoDiffReview,
    conversation_prefs: nextPrefs,
    snoozed: nextSnoozed
  };
}

export function buildHandoffPromptText(modeScript, conversationId = '') {
  const convFlag = conversationId ? ` --conversation "${conversationId}"` : '';
  return `当前会话上下文已偏重，请立即整理包含 6 个必需章节的结构化交接单（要求：① 原样继承上一棒仍有效的用户硬约束与踩坑记录，不得省略；② 若本窗包含关键截图或界面位置决策，用文字还原清楚；③ 若本任务建有独立 worktree 或 .tmp 临时文件，请在交接单中保留待清理清单以便最终收口合并后安全清理），然后运行 pwsh -NoProfile -File "${modeScript}" handoff${convFlag} --content-file "<交接单路径>" --archive-old 无损换入清爽新窗并自动归档旧窗。`;
}

export function buildManualReviewPromptText(modeScript) {
  return `请立即对当前工作区未提交的源码改动执行零历史独立强模型审查：先运行 pwsh -NoProfile -File "${modeScript}" review-diff 生成干净审查包，再按改动类型与实时额度余量交由最强独立审查模型挑刺复核（普通项目及量化非策略代码优先在 Gemini 强模型与 Codex review_only 之间择优，严禁动用 Claude 池；仅量化策略编写核心代码可动用 Claude 强模型池），禁止当前写代码窗口直接自审。`;
}

export function buildContextSnapshot({
  conversationId,
  strict = false,
  includeRecent = true,
  appDataDir,
  config = DEFAULT_CONTEXT_GUARD,
  handoff = DEFAULT_HANDOFF,
  diffReview = { ...DEFAULT_DIFF_REVIEW, strong_review_model: null },
  configSource = 'default',
  policyPath = null,
  statePath = null,
  bridgeRoot = null,
  breakdown = null,
  nowMs = Date.now()
}) {
  const validId = isValidConversationId(conversationId);
  const needRecent = Boolean(includeRecent) || (!strict && !validId);
  const recent = needRecent ? listRecentConversations(appDataDir, 12) : [];
  const effectiveId = validId ? conversationId : (strict ? '' : (recent[0]?.id || ''));
  const isNewConversation = Boolean(strict && !validId);

  const transcriptPath = effectiveId
    ? join(appDataDir, 'brain', effectiveId, '.system_generated', 'logs', 'transcript.jsonl')
    : null;
  const metrics = effectiveId
    ? inspectTranscriptMetrics(transcriptPath)
    : {
        available: false,
        reason: isNewConversation ? 'new_conversation' : 'no_conversation',
        latest_context_tokens: 0,
        max_context_tokens: 0,
        latest_input_tokens: 0,
        latest_cache_read_tokens: 0,
        latest_output_tokens: 0,
        cache_hit_percent: 0,
        user_turns: 0,
        planner_responses: 0,
        tool_rounds: 0,
        checkpoint_count: 0,
        primary_model: null,
        latest_model: null,
        total_billed_tokens: 0,
        series_total: 0,
        series: []
      };
  const snoozed = effectiveId ? readConversationSnoozeState(statePath, effectiveId) : false;
  const convPrefs = effectiveId
    ? readConversationHandoffPrefs(statePath, effectiveId)
    : { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  const effectiveAutoHandoff = convPrefs.auto_handoff_override
    ? Boolean(convPrefs.auto_handoff)
    : Boolean(config?.stop_auto_handoff === true);
  const effectiveDiffReviewEnabled = typeof convPrefs.auto_diff_review === 'boolean'
    ? convPrefs.auto_diff_review
    : (diffReview?.mode === 'auto');
  const effectiveConfig = mergeConversationThresholds(config, convPrefs);
  const globalDefaults = buildGlobalDefaults(config, diffReview);

  const classified = isNewConversation
    ? { level: 'green', reasons: ['新会话尚未开始，上下文 0 tokens'] }
    : (effectiveId && !metrics.available
      ? { level: 'green', reasons: ['新会话尚无模型响应，上下文 0 tokens'] }
      : classifyContextLevel(metrics, effectiveConfig));
  const activeMeta = effectiveId
    ? readConversationMeta(appDataDir, effectiveId, transcriptPath)
    : { title: isNewConversation ? '新对话' : '未选定会话', archived: false, title_source: 'none' };

  const modeScript = bridgeRoot
    ? join(bridgeRoot, 'scripts', 'Mode.ps1').replace(/\\/g, '/')
    : 'scripts/Mode.ps1';

  return {
    available: metrics.available,
    is_new_conversation: isNewConversation,
    conversation_id: effectiveId || null,
    conversation_title: activeMeta.title || null,
    conversation_archived: Boolean(activeMeta.archived),
    requested_conversation_id: conversationId || null,
    fallback_used: Boolean(!validId && effectiveId),
    level: classified.level,
    reasons: classified.reasons,
    config: effectiveConfig,
    global_defaults: globalDefaults,
    handoff,
    diff_review: diffReview,
    effective_auto_handoff: effectiveAutoHandoff,
    effective_auto_diff_review: effectiveDiffReviewEnabled,
    conversation_prefs: convPrefs,
    snoozed_auto_handoff: snoozed,
    config_source: configSource,
    policy_path: policyPath,
    metrics,
    breakdown: breakdown || null,
    recent_conversations: recent,
    commands: {
      handoff: `pwsh -NoProfile -File "${modeScript}" handoff${effectiveId ? ` --conversation "${effectiveId}"` : ''} --content-file "<handoff.md>"`,
      recall: `pwsh -NoProfile -File "${modeScript}" recall --query "<关键词>" --deep`,
      review: `pwsh -NoProfile -File "${modeScript}" review-diff`,
      handoff_prompt: buildHandoffPromptText(modeScript, effectiveId || ''),
      review_prompt: buildManualReviewPromptText(modeScript)
    },
    generated_at: new Date(nowMs).toISOString()
  };
}


export {
  PLUGIN_ROOT_DIR,
  DEFAULT_CONTEXT_GUARD,
  DEFAULT_HANDOFF,
  DEFAULT_DIFF_REVIEW,
  isValidConversationId,
  resolveAppDataDir,
  unescapePbtxtString,
  parseAnnotationPbtxt,
  readConversationMeta,
  inspectTranscriptMetrics,
  downsampleSeries,
  loadConversationHistoryAsync,
  classifyContextLevel,
  listRecentConversations,
  extractSimpleBreakdownFromMetadata,
  discoverLocalLsEndpoint,
  fetchReadOnlyContextBreakdown,
  getContextBreakdownNonBlocking
};
