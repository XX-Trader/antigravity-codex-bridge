'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CONTEXT_GUARD } = require('./param-catalog.cjs');
const { saveAtomic } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');
const { hasActiveCodexTaskForConversation, readLastTurnFromTranscript, isWaitingForUserOrQuestion } = require('./stop-guard.cjs');

const WRITE_TOOL_RE = /(?:^|[_/.:-])(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const UPDATE_STEPS_TOOL_RE = /(?:^|[_/.:-])update_steps$/i;
const TERMINAL_STEP_STATUSES = new Set(['done', 'skipped', 'failed', 'completed', 'cancelled']);
const EXPLICIT_USER_HANDOFF_RE = /(?:(?:请|立即|马上|现在|直接)\s*(?:运行|执行)\s*(?:pwsh[^\n]{0,60})?Mode\.ps1["'\s]+handoff\b|(?:现在|立即|马上)\s*(?:直接|手动)?\s*(?:帮我|给我)?\s*(?:换窗|切换窗口|开(?:个)?新窗(?:口)?|接力换窗)|(?:帮我|请)\s*(?:现在|立即|马上|直接|手动)\s*(?:换窗|切换窗口|开(?:个)?新窗(?:口)?|接力换窗))/i;
const NON_IMMEDIATE_OR_NEGATED_HANDOFF_RE = /(?:(?:不要|别|禁止|严禁|不准|不得|不能|不考虑|不应该|不该|为什么|为何|怎么会|为何会)[^\n，。！？;；]{0,24}(?:Mode\.ps1["'\s]+handoff|\bhandoff\b|换窗|切换窗口|开(?:个)?新窗|接力换窗)|(?:修|修复|排查|核查|检查|分析|定位|测试|验证|讨论|研究|优化|重构|修改)[^\n，。！？;；]{0,20}(?:Mode\.ps1["'\s]+handoff|\bhandoff\b|换窗|切换窗口|开(?:个)?新窗|接力换窗)|(?:做完|完成|结束|收口|跑完|通过)(?:之)?后[^\n，。！？;；]{0,16}(?:再|才|方)?[^\n，。！？;；]{0,16}(?:Mode\.ps1["'\s]+handoff|\bhandoff\b|换窗|切换窗口|开(?:个)?新窗|接力换窗))/i;
const DOC_EXT_RE = /\.(?:md|markdown|txt|rst)$/i;
const LEVEL_RANK = Object.freeze({ green: 0, yellow: 1, red: 2 });
const MAX_CONVERSATION_STATES = 40;

function parseUpdateStepsArg(rawSteps) {
  if (Array.isArray(rawSteps)) return rawSteps;
  if (typeof rawSteps !== 'string') return null;
  let cur = rawSteps.trim();
  if (!cur) return null;
  for (let depth = 0; depth < 2; depth += 1) {
    try {
      const parsed = JSON.parse(cur);
      if (Array.isArray(parsed)) return parsed;
      if (typeof parsed === 'string' && parsed.trim()) {
        cur = parsed.trim();
        continue;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

function summarizeStepsSnapshot(stepsArray, updatedInCurrentTurn = false) {
  if (!Array.isArray(stepsArray) || stepsArray.length === 0) return null;
  let total = 0;
  let doneCount = 0;
  let inProgressCount = 0;
  let pendingCount = 0;
  const incompleteTitles = [];

  for (const item of stepsArray) {
    if (!item || typeof item !== 'object') continue;
    total += 1;
    const status = String(item.status || '').trim().toLowerCase();
    const title = String(item.title || '').trim();
    if (TERMINAL_STEP_STATUSES.has(status)) {
      doneCount += 1;
    } else {
      if (status === 'in_progress') inProgressCount += 1;
      else pendingCount += 1;
      if (title && incompleteTitles.length < 4) incompleteTitles.push(title);
    }
  }

  if (total === 0) return null;
  const incompleteCount = total - doneCount;
  return {
    total,
    done_count: doneCount,
    in_progress_count: inProgressCount,
    pending_count: pendingCount,
    incomplete_count: incompleteCount,
    all_completed: incompleteCount === 0,
    updated_in_current_turn: Boolean(updatedInCurrentTurn),
    incomplete_titles: incompleteTitles
  };
}

function extractStepsFromToolCall(tc) {
  let container = tc?.args ?? tc?.arguments;
  if (typeof container === 'string' && container.trim()) {
    try { container = JSON.parse(container); } catch { container = null; }
  }
  if (!container || typeof container !== 'object') return null;
  return parseUpdateStepsArg(container.steps);
}

function stripSystemInjectedBlocks(rawContent) {
  let text = String(rawContent || '');
  if (!text.trim()) return '';
  text = text.split(/The following is a <SYSTEM_MESSAGE> not actually sent by the user/i)[0];
  if (/^\s*<SYSTEM_MESSAGE>/i.test(text)) {
    text = text.replace(/^\s*<SYSTEM_MESSAGE>[\s\S]*<\/SYSTEM_MESSAGE>/i, '');
  }
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '');
  return text;
}

function isSystemInjectedUserInput(rawContent) {
  const raw = String(rawContent || '');
  if (!raw.trim() || !/<SYSTEM_MESSAGE>/i.test(raw)) return false;
  const stripped = stripSystemInjectedBlocks(raw).trim();
  return !stripped || !/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/i.test(stripped);
}

function isExplicitUserHandoffRequest(rawUserContent) {
  const raw = String(rawUserContent || '');
  if (!raw.trim() || isSystemInjectedUserInput(raw)) return false;
  const cleaned = stripSystemInjectedBlocks(raw)
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  const tagMatches = [...cleaned.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (/<SYSTEM_MESSAGE>/i.test(raw) && tagMatches.length === 0) return false;
  const body = (tagMatches.length ? tagMatches[tagMatches.length - 1][1] : cleaned).trim();
  if (!body) return false;
  if (/整理包含\s*6\s*个必需章节的结构化交接单[\s\S]*无损换入清爽新窗/.test(body)) return true;
  if (NON_IMMEDIATE_OR_NEGATED_HANDOFF_RE.test(body)) return false;
  return EXPLICIT_USER_HANDOFF_RE.test(body);
}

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

function isConversationAutoHandoffEnabled(cfg, stateFile, convId) {
  const convPref = stateFile && convId
    ? getConversationHandoffPrefs(stateFile, convId)
    : { has_override: false, auto_handoff_override: false, auto_handoff: false };
  if (convPref.auto_handoff_override) {
    return Boolean(convPref.auto_handoff);
  }
  if (cfg?.stop_auto_handoff !== true) {
    return false;
  }
  if (stateFile && convId && isConversationAutoHandoffSnoozed(stateFile, convId)) {
    return false;
  }
  return true;
}

function markConversationHandedOff(stateFile, fromConvId, info = {}, nowMs = Date.now()) {
  if (!stateFile || !fromConvId) return false;
  withGuardLock(stateFile, () => {
    const state = loadContextGuardState(stateFile);
    const prev = state.conversations?.[fromConvId] || {};
    state.conversations[fromConvId] = {
      ...prev,
      handed_off_to: info.toConversationId || prev.handed_off_to || null,
      handed_off_at: new Date(nowMs).toISOString(),
      should_archive_old: info.shouldArchiveOld !== false,
      old_archived: Boolean(info.oldArchived),
      stop_auto_handoff_count: Math.max(1, prev.stop_auto_handoff_count || 0),
      updated_at: new Date(nowMs).toISOString()
    };
    persistContextGuardState(stateFile, state, nowMs);
  });
  return true;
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
  let lastUserContent = '';
  let latestStepsArray = null;
  let stepsUpdatedSinceLastUser = false;

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    if (row.type === 'USER_INPUT') {
      userTurns += 1;
      sawUserInput = true;
      modelAfterLastUser = null;
      if (row.source !== 'SYSTEM' && !isSystemInjectedUserInput(row.content)) {
        stepsUpdatedSinceLastUser = false;
        if (typeof row.content === 'string') lastUserContent = row.content;
      }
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
        for (const tc of row.tool_calls) {
          if (UPDATE_STEPS_TOOL_RE.test(String(tc?.name || ''))) {
            const parsedSteps = extractStepsFromToolCall(tc);
            if (parsedSteps !== null) {
              latestStepsArray = parsedSteps;
              stepsUpdatedSinceLastUser = true;
            }
          }
        }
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
    latest_model: latestModel,
    active_steps: summarizeStepsSnapshot(latestStepsArray, stepsUpdatedSinceLastUser),
    last_user_content: lastUserContent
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

function formatContextNotice(level, metrics, reasons, options = {}) {
  const tokStr = `${Math.round((metrics?.latest_context_tokens || 0) / 1000)}k`;
  const peakStr = `${Math.round((metrics?.max_context_tokens || 0) / 1000)}k`;
  const reasonStr = reasons.join('，');
  const autoHandoffEnabled = Boolean(options.autoHandoffEnabled);
  const convId = String(options.convId || '').trim();
  const convFlag = convId ? ` --conversation "${convId}"` : '';
  const steps = metrics?.active_steps;
  const hasIncompleteSteps = Boolean(steps && !steps.all_completed);
  const modeScript = String(options.modeScript || path.resolve(__dirname, '..', 'scripts', 'Mode.ps1')).replace(/\\/g, '/');

  if (!autoHandoffEnabled) {
    if (level === 'red') {
      return `[上下文水位红灯] 当前会话上下文已达红灯水位（${reasonStr}，峰值 ${peakStr} tokens；当前自动换窗已关闭）。请将后续文件检索、代码修改与测试长循环下沉给子代理执行以控制主窗上下文增长；未经用户明确要求，禁止自行运行 Mode.ps1 handoff 开新窗口。`;
    }
    return `[上下文水位黄灯] 当前窗口上下文已偏重（${reasonStr}，当前约 ${tokStr} tokens；当前自动换窗已关闭）。建议将后续文件检索与长循环任务下沉给子代理执行，保持主窗口精简。`;
  }

  if (hasIncompleteSteps) {
    const prog = `${steps.done_count}/${steps.total}`;
    if (level === 'red') {
      return `[上下文水位红灯] 当前会话已达红灯水位（${reasonStr}，峰值 ${peakStr} tokens），但当前步骤清单尚未全部完成（已完成 ${prog} 步）。严禁在步骤中途开新窗口！请将剩余步骤的具体检索、实现与验证下沉给子代理在本窗全部做完（${steps.total}/${steps.total}）后，再运行 pwsh -NoProfile -File "${modeScript}" handoff${convFlag} 换入干净新窗并自动归档旧窗。`;
    }
    return `[上下文水位黄灯] 当前窗口上下文已偏重（${reasonStr}，当前约 ${tokStr} tokens），当前步骤进度 ${prog}。请将后续步骤的检索与执行下沉给子代理，必须等全部步骤（${steps.total}/${steps.total}）做完后再考虑换窗接力。`;
  }

  if (level === 'red') {
    return `[上下文水位红灯] 当前会话已进入高退化区（${reasonStr}，峰值 ${peakStr} tokens；本窗已开启自动换窗）。请先确保当前任务完整收口（禁止在多步计划未全部完成时中途切窗；若刚完成重要代码改动请先走零历史独立审查），随后运行 pwsh -NoProfile -File "${modeScript}" handoff${convFlag} 换入干净新窗（将继承主模型并自动归档旧窗）。`;
  }
  return `[上下文水位黄灯] 当前窗口上下文已偏重（${reasonStr}，当前约 ${tokStr} tokens）。建议后续文件检索与长循环下沉给子代理执行；若有分步计划须待全部步骤做完后，再在自然收口点运行 Mode.ps1 handoff${convFlag} 换入干净新窗（旧窗自动归档）。`;
}

function evaluateContextGuard(payload, scope, projectPolicy, options = {}) {
  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, scope);
  const cfg = resolveEffectiveContextConfig(projectPolicy?.context_guard, stateFile, convId);
  const autoHandoffEnabled = isConversationAutoHandoffEnabled(cfg, stateFile, convId);
  if (cfg.enabled === false || cfg.mode === 'off') {
    return { level: 'green', auto_handoff_enabled: autoHandoffEnabled, should_notify: false, notice: null, metrics: { available: false, reason: 'disabled' } };
  }

  const metrics = inspectConversationContext(payload?.transcriptPath || options.transcriptPath, options);
  if (!metrics.available) {
    return { level: 'green', auto_handoff_enabled: autoHandoffEnabled, should_notify: false, notice: null, metrics };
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

  const notice = shouldNotify
    ? formatContextNotice(level, metrics, reasons, { autoHandoffEnabled, convId })
    : null;
  return { level, reasons, auto_handoff_enabled: autoHandoffEnabled, should_notify: shouldNotify, notice, metrics };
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
  const metrics = transcriptPath ? inspectConversationContext(transcriptPath, options) : null;
  if (level !== 'red' && metrics?.available) {
    const classified = classifyContextLevel(metrics, cfg);
    if (classified.level === 'red') {
      level = 'red';
      detail = classified.reasons.join('，');
    }
  }

  if (level !== 'red') return { blocked: false };

  const autoHandoffEnabled = isConversationAutoHandoffEnabled(cfg, stateFile, convId);
  const steps = metrics?.active_steps;
  const hasIncompleteSteps = Boolean(steps && !steps.all_completed);
  const modeScript = path.resolve(__dirname, '..', 'scripts', 'Mode.ps1').replace(/\\/g, '/');

  if (!autoHandoffEnabled || hasIncompleteSteps) {
    const stepHint = hasIncompleteSteps
      ? `当前步骤清单尚未全部完成（${steps.done_count}/${steps.total}），禁止在步骤中途开新窗口；`
      : '当前自动换窗已关闭；';
    return {
      blocked: true,
      kind: 'context_red',
      reason: `[AGY_CONTEXT_RED] 当前主窗口上下文已达红灯阈值（${detail || '高退化区'}），strict 模式已暂停主窗口直接修改源码。${stepHint}请将源码修改与测试任务下沉给子代理（invoke_subagent）完成。`
    };
  }

  const convFlag = convId ? ` --conversation "${convId}"` : '';
  return {
    blocked: true,
    kind: 'context_red',
    reason: `[AGY_CONTEXT_RED] 当前主窗口上下文已达红灯阈值（${detail || '高退化区'}），strict 模式已暂停主窗口直接修改源码。请将源码修改下沉给子代理（invoke_subagent）完成，或在当前全部步骤完成后运行 pwsh -NoProfile -File "${modeScript}" handoff${convFlag} 换入干净新窗（自动继承模型并归档旧窗）。`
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
  const autoEnabled = isConversationAutoHandoffEnabled(cfg, stateFile, convId);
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

  const transcriptPath = payload?.transcriptPath || options.transcriptPath;
  const metrics = inspectConversationContext(transcriptPath, options);
  if (!metrics.available) return {};

  // Strict step completeness gate: never auto-handoff while update_steps still has pending/in_progress steps.
  if (metrics.active_steps && !metrics.active_steps.all_completed) {
    return {};
  }

  const { level, reasons } = classifyContextLevel(metrics, cfg);
  if (level !== 'red') return {};

  // When only globally enabled (not explicitly opted-in for this conversation), avoid interrupting direct user questions.
  if (!hasExplicitAutoOverride) {
    const turn = readLastTurnFromTranscript(transcriptPath, options.maxTailBytes);
    if (turn?.content && isWaitingForUserOrQuestion(turn.content)) {
      return {};
    }
  }

  // Pull back at most once per conversation in a red-light cycle (and never if already handed off).
  if (stateFile && convId) {
    let allowed = true;
    withGuardLock(stateFile, () => {
      const state = loadContextGuardState(stateFile);
      const prev = state.conversations[convId] || {};
      if (prev.handed_off_to || (prev.stop_auto_handoff_count || 0) >= 1) {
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
  const convFlag = convId ? ` --conversation "${convId}"` : '';
  return {
    decision: 'continue',
    reason: `[BRIDGE_AUTO_HANDOFF] 本窗口已开启红灯自动换窗，当前步骤均已完成且上下文已达红灯（${reasonText}）${archiveNote}。请立即将当前进展整理为包含 6 个必需章节的结构化交接单（原样保留上一棒仍有效的用户硬约束与踩坑记录，并用文字还原关键截图要点），然后运行 pwsh -NoProfile -File "${modeScript}" handoff${convFlag} --content-file "<交接单路径>" 自动开启清爽新窗并归档旧窗。`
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
  isConversationAutoHandoffEnabled,
  markConversationHandedOff,
  parseUpdateStepsArg,
  summarizeStepsSnapshot,
  isExplicitUserHandoffRequest,
  inspectConversationContext,
  classifyContextLevel,
  formatContextNotice,
  evaluateContextGuard,
  checkContextStrictWriteBlock,
  evaluateContextStopAutoHandoff
};
