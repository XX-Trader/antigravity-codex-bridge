'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CONTEXT_GUARD } = require('./param-catalog.cjs');
const { saveAtomic } = require('./routing-policy.cjs');
const { withGuardLock } = require('./agy-guard.cjs');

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
  if (!file || !fs.existsSync(file)) return { schema: 1, conversations: {}, updated_at: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('invalid');
    return {
      schema: 1,
      conversations: doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations)
        ? doc.conversations
        : {},
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null
    };
  } catch {
    return { schema: 1, conversations: {}, updated_at: null };
  }
}

function persistContextGuardState(file, state, nowMs = Date.now()) {
  if (!file) return;
  const entries = Object.entries(state.conversations || {}).slice(-MAX_CONVERSATION_STATES);
  saveAtomic(file, {
    schema: 1,
    conversations: Object.fromEntries(entries),
    updated_at: new Date(nowMs).toISOString()
  });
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
  const cfg = { ...DEFAULT_CONTEXT_GUARD, ...(projectPolicy?.context_guard || {}) };
  if (cfg.enabled === false || cfg.mode === 'off') {
    return { level: 'green', should_notify: false, notice: null, metrics: { available: false, reason: 'disabled' } };
  }

  const metrics = inspectConversationContext(payload?.transcriptPath || options.transcriptPath, options);
  if (!metrics.available) {
    return { level: 'green', should_notify: false, notice: null, metrics };
  }

  const { level, reasons } = classifyContextLevel(metrics, cfg);
  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, scope);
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
  const cfg = { ...DEFAULT_CONTEXT_GUARD, ...(projectPolicy?.context_guard || {}) };
  if (cfg.enabled === false || cfg.mode !== 'strict') return { blocked: false };

  const name = payload?.toolCall?.name || '';
  if (!WRITE_TOOL_RE.test(name)) return { blocked: false };

  const targetPath = extractWriteTargetPath(payload?.toolCall?.args || {});
  if (targetPath && DOC_EXT_RE.test(targetPath)) return { blocked: false };

  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, scope);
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

  return {
    blocked: true,
    kind: 'context_red',
    reason: `[AGY_CONTEXT_RED] 当前主窗口上下文已达红灯阈值（${detail || '高退化区'}），strict 模式已暂停直接修改源码。请先运行 pwsh -NoProfile -File scripts/Mode.ps1 handoff 换入干净新窗（自动继承模型并归档旧窗），或将编码实施交由 codex_run 执行。`
  };
}

module.exports = {
  defaultContextGuardStatePath,
  loadContextGuardState,
  inspectConversationContext,
  classifyContextLevel,
  evaluateContextGuard,
  checkContextStrictWriteBlock
};
