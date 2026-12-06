'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CONTEXT_GUARD } = require('./param-catalog.cjs');
const { saveAtomic } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');
const { hasActiveCodexTaskForConversation, readLastTurnFromTranscript, isWaitingForUserOrQuestion } = require('./stop-guard.cjs');

const WRITE_TOOL_RE = /(?:^|[_/.:-])(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const DOC_EXT_RE = /\.(?:md|markdown|txt|rst)$/i;
const LEVEL_RANK = Object.freeze({ green: 0, yellow: 1, red: 2 });
const MAX_CONVERSATION_STATES = 40;

function defaultContextGuardStatePath(policyPath, scope) {
  if (policyPath) return path.join(path.dirname(policyPath), 'context-guard-state.json');
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  return dataRoot ? path.join(path.resolve(dataRoot), 'context-guard-state.json') : null;
}

function loadContextGuardState(file) {
  if (!file || !fs.existsSync(file)) return { schema: 1, conversations: {}, snoozed_conversations: {}, conversation_prefs: {}, updated_at: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('invalid');
    return {
      schema: 1,
      conversations: doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations)
        ? doc.conversations
        : {},
      snoozed_conversations: doc.snoozed_conversations && typeof doc.snoozed_conversations === 'object' && !Array.isArray(doc.snoozed_conversations)
        ? doc.snoozed_conversations
        : {},
      conversation_prefs: doc.conversation_prefs && typeof doc.conversation_prefs === 'object' && !Array.isArray(doc.conversation_prefs)
        ? doc.conversation_prefs
        : {},
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null
    };
  } catch {
    return { schema: 1, conversations: {}, snoozed_conversations: {}, conversation_prefs: {}, updated_at: null };
  }
}

function persistContextGuardState(file, state, nowMs = Date.now()) {
  if (!file) return;
  const entries = Object.entries(state.conversations || {}).slice(-MAX_CONVERSATION_STATES);
  const snoozedEntries = Object.entries(state.snoozed_conversations || {}).slice(-MAX_CONVERSATION_STATES);
  const prefEntries = Object.entries(state.conversation_prefs || {}).slice(-MAX_CONVERSATION_STATES);
  saveAtomic(file, {
    schema: 1,
    conversations: Object.fromEntries(entries),
    snoozed_conversations: Object.fromEntries(snoozedEntries),
    conversation_prefs: Object.fromEntries(prefEntries),
    updated_at: new Date(nowMs).toISOString()
  });
}

function getConversationHandoffPrefs(stateFile, convId) {
  if (!stateFile || !convId) {
    return { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  const state = loadContextGuardState(stateFile);
  const pref = state.conversation_prefs?.[convId];
  if (!pref || typeof pref !== 'object') {
    return { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  const hasAutoOverride = typeof pref.auto_handoff === 'boolean';
  const autoHandoff = hasAutoOverride ? pref.auto_handoff : false;
  const archiveOld = autoHandoff;
  const autoDiffReview = typeof pref.auto_diff_review === 'boolean' ? pref.auto_diff_review : null;
  const warnTokens = Number.isSafeInteger(pref.warn_tokens) && pref.warn_tokens >= 20000 ? pref.warn_tokens : null;
  const critTokens = Number.isSafeInteger(pref.critical_tokens) && pref.critical_tokens >= 40000 ? pref.critical_tokens : null;
  return {
    has_override: true,
    auto_handoff_override: hasAutoOverride,
    auto_handoff: autoHandoff,
    archive_old: archiveOld,
    auto_diff_review: autoDiffReview,
    warn_tokens: warnTokens,
    critical_tokens: critTokens
  };
}

function resolveEffectiveContextConfig(baseCfg, stateFile, convId) {
  const cfg = { ...DEFAULT_CONTEXT_GUARD, ...(baseCfg || {}) };
  if (!stateFile || !convId) return cfg;
  const pref = getConversationHandoffPrefs(stateFile, convId);
  if (!pref.has_override) return cfg;
  if (pref.warn_tokens !== null) cfg.warn_tokens = pref.warn_tokens;
  if (pref.critical_tokens !== null) cfg.critical_tokens = pref.critical_tokens;
  if (cfg.critical_tokens < cfg.warn_tokens + 20000) {
    cfg.critical_tokens = cfg.warn_tokens + 20000;
  }
  return cfg;
}

function setConversationHandoffPrefs(stateFile, convId, prefs = {}, nowMs = Date.now()) {
  if (!stateFile || !convId) {
    return { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  let out = { has_override: true, auto_handoff_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  withGuardLock(stateFile, () => {
    const state = loadContextGuardState(stateFile);
    const prev = state.conversation_prefs?.[convId] || {};
    let nextAuto = typeof prev.auto_handoff === 'boolean' ? prev.auto_handoff : null;
    if (prefs.auto_handoff !== undefined) {
      nextAuto = prefs.auto_handoff === null ? null : Boolean(prefs.auto_handoff);
    }
    const nextArchive = nextAuto === null ? null : nextAuto;
    let nextAutoDiffReview = typeof prev.auto_diff_review === 'boolean' ? prev.auto_diff_review : null;
    if (prefs.auto_diff_review !== undefined) {
      nextAutoDiffReview = prefs.auto_diff_review === null ? null : Boolean(prefs.auto_diff_review);
    }
    let nextWarn = Number.isSafeInteger(prev.warn_tokens) ? prev.warn_tokens : null;
    let nextCrit = Number.isSafeInteger(prev.critical_tokens) ? prev.critical_tokens : null;
    if (prefs.warn_tokens !== undefined) {
      if (prefs.warn_tokens === null) nextWarn = null;
      else {
        const w = Math.round(Number(prefs.warn_tokens) / 1000) * 1000;
        if (Number.isFinite(w) && w >= 40000 && w <= 1500000) nextWarn = w;
      }
    }
    if (prefs.critical_tokens !== undefined) {
      if (prefs.critical_tokens === null) nextCrit = null;
      else {
        const c = Math.round(Number(prefs.critical_tokens) / 1000) * 1000;
        if (Number.isFinite(c) && c >= 60000 && c <= 2000000) nextCrit = c;
      }
    }
    if (nextWarn !== null && nextCrit !== null && nextCrit < nextWarn + 20000) {
      nextCrit = Math.min(2000000, nextWarn + 20000);
    }
    state.conversation_prefs[convId] = {
      ...(nextAuto !== null ? { auto_handoff: nextAuto, archive_old: nextArchive } : {}),
      ...(nextAutoDiffReview !== null ? { auto_diff_review: nextAutoDiffReview } : {}),
      ...(nextWarn !== null ? { warn_tokens: nextWarn } : {}),
      ...(nextCrit !== null ? { critical_tokens: nextCrit } : {}),
      updated_at: new Date(nowMs).toISOString()
    };
    if (nextAuto === true) {
      delete state.snoozed_conversations[convId];
      if (state.conversations[convId]) {
        state.conversations[convId].stop_auto_handoff_count = 0;
      }
    }
    persistContextGuardState(stateFile, state, nowMs);
    out = {
      has_override: true,
      auto_handoff_override: nextAuto !== null,
      auto_handoff: Boolean(nextAuto),
      archive_old: Boolean(nextArchive),
      auto_diff_review: nextAutoDiffReview,
      warn_tokens: nextWarn,
      critical_tokens: nextCrit
    };
  });
  return out;
}

function inheritConversationHandoffPrefs(stateFile, fromConvId, toConvId, nowMs = Date.now()) {
  if (!stateFile || !fromConvId || !toConvId || fromConvId === toConvId) return null;
  const src = getConversationHandoffPrefs(stateFile, fromConvId);
  if (!src.has_override) return null;
  const hasExplicitAuto = Boolean(src.auto_handoff_override);
  const hasNonDefault = Boolean(hasExplicitAuto || src.auto_diff_review !== null || src.warn_tokens !== null || src.critical_tokens !== null);
  if (!hasNonDefault) return null;
  return setConversationHandoffPrefs(stateFile, toConvId, {
    ...(hasExplicitAuto ? { auto_handoff: src.auto_handoff, archive_old: src.auto_handoff } : {}),
    ...(src.auto_diff_review !== null ? { auto_diff_review: src.auto_diff_review } : {}),
    ...(src.warn_tokens !== null ? { warn_tokens: src.warn_tokens } : {}),
    ...(src.critical_tokens !== null ? { critical_tokens: src.critical_tokens } : {})
  }, nowMs);
}

function setConversationAutoHandoffSnooze(stateFile, convId, snoozed, nowMs = Date.now()) {
  if (!stateFile || !convId) return false;
  withGuardLock(stateFile, () => {
    const state = loadContextGuardState(stateFile);
    if (snoozed) {
      state.snoozed_conversations[convId] = {
        snoozed: true,
        updated_at: new Date(nowMs).toISOString()
      };
    } else {
      delete state.snoozed_conversations[convId];
    }
    persistContextGuardState(stateFile, state, nowMs);
  });
  return Boolean(snoozed);
}

function isConversationAutoHandoffSnoozed(stateFile, convId) {
  if (!stateFile || !convId) return false;
  const state = loadContextGuardState(stateFile);
  return Boolean(state.snoozed_conversations?.[convId]?.snoozed);
}

function inspectConversationContext(transcriptPath, options = {}) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fs.existsSync(transcriptPath)) {
    return { available: false, reason: 'transcript_not_found' };
  }
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch (error) {
    return { available: false, reason: error.message || 'transcript_read_error' };
  }

  const lines = raw.split(/\r?\n/);
  let userTurns = 0;
  let plannerResponses = 0;
  let toolCallPlanners = 0;
  let genericCount = 0;
  let checkpointCount = 0;
  let latestContextTokens = 0;
  let maxContextTokens = 0;
  let latestModel = null;
  let firstPlannerModel = null;
  let modelAfterLastUser = null;
  let sawUserInput = false;

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    if (row.type === 'USER_INPUT') {
      userTurns += 1;
      sawUserInput = true;
      modelAfterLastUser = null;
      continue;
    }

    if (row.type === 'CHECKPOINT') {
      checkpointCount += 1;
      continue;
    }

    if (row.type === 'GENERIC') {
      genericCount += 1;
      continue;
    }

    if (row.type === 'PLANNER_RESPONSE') {
      plannerResponses += 1;
      const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null;
      if (model) {
        if (!firstPlannerModel) firstPlannerModel = model;
        if (sawUserInput && !modelAfterLastUser) modelAfterLastUser = model;
        latestModel = model;
      }
      if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
        toolCallPlanners += 1;
      }
      const hasTokenFields = Number.isSafeInteger(row.input_tokens) || Number.isSafeInteger(row.cache_read_tokens);
      if (hasTokenFields) {
        const inp = Number.isSafeInteger(row.input_tokens) && row.input_tokens > 0 ? row.input_tokens : 0;
        const cache = Number.isSafeInteger(row.cache_read_tokens) && row.cache_read_tokens > 0 ? row.cache_read_tokens : 0;
        const ctx = inp + cache;
        latestContextTokens = ctx;
        if (ctx > maxContextTokens) maxContextTokens = ctx;
      }
    }
  }

  const toolRounds = toolCallPlanners > 0
    ? toolCallPlanners
    : (genericCount > 0 ? Math.max(plannerResponses - userTurns, Math.ceil(genericCount / 2)) : 0);

  return {
    available: true,
    transcript_path: transcriptPath,
    latest_context_tokens: latestContextTokens,
    max_context_tokens: maxContextTokens,
    user_turns: userTurns,
    planner_responses: plannerResponses,
    tool_rounds: toolRounds,
    checkpoint_count: checkpointCount,
    primary_model: modelAfterLastUser || firstPlannerModel || latestModel || null,
    latest_model: latestModel
  };
}

function classifyContextLevel(metrics, cfg) {
  if (!metrics || !metrics.available) return { level: 'green', reasons: [] };
  const reasons = [];
  const isRedByTokens = metrics.latest_context_tokens >= cfg.critical_tokens;
  const isRedByCheckpoint = Boolean(cfg.checkpoint_triggers_critical && metrics.checkpoint_count >= 1);
  if (isRedByTokens) reasons.push(`单轮上下文 ${metrics.latest_context_tokens.toLocaleString('en-US')} >= ${cfg.critical_tokens.toLocaleString('en-US')} tokens`);
  if (isRedByCheckpoint) reasons.push(`已触发原生 CHECKPOINT 压缩 ${metrics.checkpoint_count} 次`);
  if (isRedByTokens || isRedByCheckpoint) return { level: 'red', reasons };

  const isYellowByTokens = metrics.latest_context_tokens >= cfg.warn_tokens;
  const isYellowByRounds = cfg.warn_tool_rounds > 0 && metrics.tool_rounds >= cfg.warn_tool_rounds;
  if (isYellowByTokens) reasons.push(`单轮上下文 ${metrics.latest_context_tokens.toLocaleString('en-US')} >= ${cfg.warn_tokens.toLocaleString('en-US')} tokens`);
  if (isYellowByRounds) reasons.push(`工具往返 ${metrics.tool_rounds} >= ${cfg.warn_tool_rounds} 轮`);
  if (isYellowByTokens || isYellowByRounds) return { level: 'yellow', reasons };

  return { level: 'green', reasons: [] };
}

function formatContextNotice(level, metrics, reasons) {
  const tokStr = `${Math.round((metrics.latest_context_tokens || 0) / 1000)}k`;
  const reasonStr = reasons.join('，');
  if (level === 'red') {
    return `[上下文水位红灯] 当前会话已进入高退化区（${reasonStr}，峰值 ${Math.round((metrics.max_context_tokens || 0) / 1000)}k tokens）。请尽快完成当前最小收口并执行换窗接力：运行 pwsh -NoProfile -File scripts/Mode.ps1 handoff（将继承主模型并自动归档旧窗）；若刚完成重要代码改动，请先走零历史独立审查。`;
  }
  return `[上下文水位黄灯] 当前窗口上下文已偏重（${reasonStr}，当前约 ${tokStr} tokens）。建议后续文件检索与长循环下沉给子代理或 codex_run，并在当前子任务自然收口后运行 Mode.ps1 handoff 换入干净新窗。`;
}

function evaluateContextGuard(payload, scope, projectPolicy, options = {}) {
  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, scope);
  const cfg = resolveEffectiveContextConfig(projectPolicy?.context_guard, stateFile, convId);
  if (cfg.enabled === false || cfg.mode === 'off') {
    return { level: 'green', should_notify: false, notice: null, metrics: { available: false, reason: 'disabled' } };
  }

  const metrics = inspectConversationContext(payload?.transcriptPath || options.transcriptPath, options);
  if (!metrics.available) {
    return { level: 'green', should_notify: false, notice: null, metrics };
  }

  const { level, reasons } = classifyContextLevel(metrics, cfg);
  const nowMs = options.nowMs ?? Date.now();

  let shouldNotify = false;
  if (stateFile && convId) {
    withGuardLock(stateFile, () => {
      const state = loadContextGuardState(stateFile);
      const prev = state.conversations[convId] || null;
      const prevNotifiedRank = LEVEL_RANK[prev?.last_notified_level || 'green'] ?? 0;
      const curRank = LEVEL_RANK[level] ?? 0;
      shouldNotify = curRank > prevNotifiedRank && curRank > 0;
      state.conversations[convId] = {
        ...(prev || {}),
        level,
        last_notified_level: shouldNotify ? level : (prev?.last_notified_level || 'green'),
        latest_context_tokens: metrics.latest_context_tokens,
        max_context_tokens: metrics.max_context_tokens,
        tool_rounds: metrics.tool_rounds,
        checkpoint_count: metrics.checkpoint_count,
        primary_model: metrics.primary_model,
        updated_at: new Date(nowMs).toISOString()
      };
      persistContextGuardState(stateFile, state, nowMs);
    });
  } else {
    shouldNotify = LEVEL_RANK[level] > 0;
  }

  const notice = shouldNotify ? formatContextNotice(level, metrics, reasons) : null;
  return { level, reasons, should_notify: shouldNotify, notice, metrics };
}

function extractWriteTargetPath(args = {}) {
  return String(args.Path || args.path || args.TargetFile || args.target_file || args.FilePath || args.filePath || '').trim();
}

function checkContextStrictWriteBlock(payload, scope, projectPolicy, options = {}) {
  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, scope);
  const cfg = resolveEffectiveContextConfig(projectPolicy?.context_guard, stateFile, convId);
  if (cfg.enabled === false || cfg.mode !== 'strict') return { blocked: false };

  const name = payload?.toolCall?.name || '';
  if (!WRITE_TOOL_RE.test(name)) return { blocked: false };

  const targetPath = extractWriteTargetPath(payload?.toolCall?.args || {});
  if (targetPath && DOC_EXT_RE.test(targetPath)) return { blocked: false };

  let level = 'green';
  let detail = '';

  if (stateFile && convId) {
    const state = loadContextGuardState(stateFile);
    const entry = state.conversations?.[convId];
    if (entry?.level) {
      level = entry.level;
      detail = `${Math.round((entry.latest_context_tokens || 0) / 1000)}k tokens / CHECKPOINT=${entry.checkpoint_count || 0}`;
    }
  }

  const transcriptPath = payload?.transcriptPath || options.transcriptPath;
  if (level !== 'red' && transcriptPath) {
    const metrics = inspectConversationContext(transcriptPath, options);
    const classified = classifyContextLevel(metrics, cfg);
    if (classified.level === 'red') {
      level = 'red';
      detail = classified.reasons.join('，');
    }
  }

  if (level !== 'red') return { blocked: false };

  const modeScript = path.resolve(__dirname, '..', 'scripts', 'Mode.ps1').replace(/\\/g, '/');
  return {
    blocked: true,
    kind: 'context_red',
    reason: `[AGY_CONTEXT_RED] 当前主窗口上下文已达红灯阈值（${detail || '高退化区'}），strict 模式已暂停直接修改源码。请先运行 pwsh -NoProfile -File "${modeScript}" handoff 换入干净新窗（自动继承模型并归档旧窗），或将编码实施交由 codex_run 执行。`
  };
}

function evaluateContextStopAutoHandoff(payload, scopes, projectPolicy, options = {}) {
  const convId = payload?.conversationId || options.conversationId || '';
  const nowMs = options.nowMs ?? Date.now();
  const scopeList = Array.isArray(scopes) ? scopes : (scopes ? [scopes] : []);
  const primaryScope = scopeList[0] || null;
  const stateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, primaryScope);
  const cfg = resolveEffectiveContextConfig(projectPolicy?.context_guard, stateFile, convId);
  if (cfg.enabled === false || cfg.mode === 'off') {
    return {};
  }

  // Per-conversation setting takes precedence; falls back to global stop_auto_handoff unless explicitly overridden.
  const convPref = stateFile && convId
    ? getConversationHandoffPrefs(stateFile, convId)
    : { has_override: false, auto_handoff_override: false, auto_handoff: false, archive_old: false };
  const hasExplicitAutoOverride = Boolean(convPref.auto_handoff_override);
  const autoEnabled = hasExplicitAutoOverride ? convPref.auto_handoff : (cfg.stop_auto_handoff === true);
  if (!autoEnabled) {
    return {};
  }

  const terminationReason = String(payload?.terminationReason || '');
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return {};
  if (typeof payload?.error === 'string' && payload.error.trim()) return {};
  if (payload?.continuationActive === true) return {};
  if (payload?.fullyIdle === false) return {};

  // Never override an active AGY loop guard halt.
  const agyGuardFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, primaryScope);
  if (agyGuardFile && convId) {
    const agyState = loadGuardState(agyGuardFile);
    if (agyState.conversations?.[convId]?.tripped) return {};
  }

  // Never trigger auto-handoff while this conversation has active Codex background work.
  if (convId && hasActiveCodexTaskForConversation(scopeList, convId, nowMs)) {
    return {};
  }

  // Respect legacy per-conversation snooze when using global stop_auto_handoff=true without explicit per-conv auto_handoff pref.
  if (!hasExplicitAutoOverride && stateFile && convId && isConversationAutoHandoffSnoozed(stateFile, convId)) {
    return {};
  }

  const transcriptPath = payload?.transcriptPath || options.transcriptPath;
  const metrics = inspectConversationContext(transcriptPath, options);
  if (!metrics.available) return {};

  const { level, reasons } = classifyContextLevel(metrics, cfg);
  if (level !== 'red') return {};

  // When only globally enabled (not explicitly opted-in for this conversation), avoid interrupting direct user questions.
  if (!hasExplicitAutoOverride) {
    const turn = readLastTurnFromTranscript(transcriptPath, options.maxTailBytes);
    if (turn?.content && isWaitingForUserOrQuestion(turn.content)) {
      return {};
    }
  }

  // Pull back at most once per conversation in a red-light cycle to avoid loops.
  if (stateFile && convId) {
    let allowed = true;
    withGuardLock(stateFile, () => {
      const state = loadContextGuardState(stateFile);
      const prev = state.conversations[convId] || {};
      if ((prev.stop_auto_handoff_count || 0) >= 1) {
        allowed = false;
        return;
      }
      state.conversations[convId] = {
        ...prev,
        level,
        latest_context_tokens: metrics.latest_context_tokens,
        max_context_tokens: metrics.max_context_tokens,
        stop_auto_handoff_count: (prev.stop_auto_handoff_count || 0) + 1,
        stop_auto_handoff_at: new Date(nowMs).toISOString(),
        updated_at: new Date(nowMs).toISOString()
      };
      persistContextGuardState(stateFile, state, nowMs);
    });
    if (!allowed) return {};
  }

  const reasonText = reasons.join('，') || `${Math.round((metrics.latest_context_tokens || 0) / 1000)}k tokens`;
  const archiveNote = '（换窗后将自动归档隐藏旧窗）';
  const modeScript = path.resolve(__dirname, '..', 'scripts', 'Mode.ps1').replace(/\\/g, '/');
  return {
    decision: 'continue',
    reason: `[BRIDGE_AUTO_HANDOFF] 本窗口已开启红灯自动换窗，且当前上下文已达红灯（${reasonText}）${archiveNote}。请立即将当前进展整理为包含 6 个必需章节的结构化交接单（原样保留上一棒仍有效的用户硬约束与踩坑记录，并用文字还原关键截图要点），然后运行 pwsh -NoProfile -File "${modeScript}" handoff --content-file "<交接单路径>" 自动开启清爽新窗。`
  };
}

module.exports = {
  defaultContextGuardStatePath,
  loadContextGuardState,
  getConversationHandoffPrefs,
  resolveEffectiveContextConfig,
  setConversationHandoffPrefs,
  inheritConversationHandoffPrefs,
  setConversationAutoHandoffSnooze,
  isConversationAutoHandoffSnoozed,
  inspectConversationContext,
  classifyContextLevel,
  evaluateContextGuard,
  checkContextStrictWriteBlock,
  evaluateContextStopAutoHandoff
};
