import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const DEFAULT_CONTEXT_GUARD = Object.freeze({
  enabled: true,
  mode: 'advisory',
  warn_tokens: 180000,
  critical_tokens: 280000,
  warn_tool_rounds: 45,
  checkpoint_triggers_critical: true
});

const VALID_MODES = new Set(['off', 'advisory', 'strict']);
const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidConversationId(id) {
  return typeof id === 'string' && SAFE_CONV_ID_RE.test(id) && !id.includes('..');
}

export function resolveAppDataDir(env = process.env, homeDir = homedir()) {
  const sidecarAppData = env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (typeof sidecarAppData === 'string' && sidecarAppData.trim() && !/[\0,;]/.test(sidecarAppData) && isAbsolute(sidecarAppData.trim())) {
    const resolved = resolve(sidecarAppData.trim());
    if (existsSync(join(resolved, 'brain'))) return resolved;
  }

  const execData = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof execData === 'string' && execData.trim() && !/[\0,;]/.test(execData) && isAbsolute(execData.trim())) {
    const resolved = resolve(execData.trim());
    if (existsSync(join(resolved, 'brain'))) return resolved;
    for (let d = resolved; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return appData;
    }
  }

  const defaultDir = join(homeDir, '.gemini', 'antigravity');
  if (existsSync(join(defaultDir, 'brain'))) return defaultDir;

  const geminiRoot = join(homeDir, '.gemini');
  if (existsSync(geminiRoot)) {
    try {
      for (const entry of readdirSync(geminiRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const cand = join(geminiRoot, entry.name);
        if (existsSync(join(cand, 'brain'))) return cand;
      }
    } catch {}
  }

  return defaultDir;
}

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
  return cg;
}

export function loadContextGuardConfig({ homeDir = homedir(), env = process.env } = {}) {
  const candidatePolicyPaths = [];
  if (typeof env?.CODEX_EXECUTOR_ROUTING_CONFIG === 'string' && env.CODEX_EXECUTOR_ROUTING_CONFIG.trim()) {
    candidatePolicyPaths.push(resolve(env.CODEX_EXECUTOR_ROUTING_CONFIG.trim()));
  }

  let bridgeRoot = null;
  let dataDir = null;
  const mcpPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
  if (existsSync(mcpPath)) {
    try {
      const mcpDoc = JSON.parse(readFileSync(mcpPath, 'utf8'));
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
    } catch {}
  }

  for (const p of candidatePolicyPaths) {
    if (!p || !existsSync(p)) continue;
    try {
      const policyDoc = JSON.parse(readFileSync(p, 'utf8'));
      return {
        config: normalizeContextGuard(policyDoc?.context_guard),
        source: 'routing-policy.json',
        policy_path: p,
        bridge_root: bridgeRoot
      };
    } catch {}
  }

  return {
    config: { ...DEFAULT_CONTEXT_GUARD },
    source: 'default',
    policy_path: null,
    bridge_root: bridgeRoot
  };
}

export function inspectTranscriptMetrics(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) {
    return { available: false, reason: 'transcript_not_found' };
  }
  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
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
  let latestInputTokens = 0;
  let latestCacheReadTokens = 0;
  let latestOutputTokens = 0;
  let sumInput = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  let latestModel = null;
  let firstPlannerModel = null;
  let modelAfterLastUser = null;
  let sawUserInput = false;
  let lastTimestamp = null;
  const series = [];

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    if (typeof row.created_at === 'string') lastTimestamp = row.created_at;
    else if (typeof row.timestamp === 'string') lastTimestamp = row.timestamp;

    if (row.type === 'USER_INPUT') {
      userTurns += 1;
      sawUserInput = true;
      modelAfterLastUser = null;
      continue;
    }

    if (row.type === 'CHECKPOINT') {
      checkpointCount += 1;
      series.push({ step: row.step_index ?? series.length + 1, tokens: latestContextTokens, is_checkpoint: true });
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
      const inp = Number.isSafeInteger(row.input_tokens) && row.input_tokens > 0 ? row.input_tokens : 0;
      const cache = Number.isSafeInteger(row.cache_read_tokens) && row.cache_read_tokens > 0 ? row.cache_read_tokens : 0;
      const out = Number.isSafeInteger(row.output_tokens) && row.output_tokens > 0 ? row.output_tokens : 0;
      sumInput += inp;
      sumCacheRead += cache;
      sumOutput += out;
      if (hasTokenFields) {
        const ctx = inp + cache;
        latestContextTokens = ctx;
        latestInputTokens = inp;
        latestCacheReadTokens = cache;
        latestOutputTokens = out;
        if (ctx > maxContextTokens) maxContextTokens = ctx;
        series.push({ step: row.step_index ?? series.length + 1, tokens: ctx, is_checkpoint: false });
      }
    }
  }

  const toolRounds = toolCallPlanners > 0
    ? toolCallPlanners
    : (genericCount > 0 ? Math.max(plannerResponses - userTurns, Math.ceil(genericCount / 2)) : 0);

  const cacheHitPercent = latestContextTokens > 0
    ? Math.round((latestCacheReadTokens / latestContextTokens) * 1000) / 10
    : 0;

  return {
    available: true,
    transcript_path: transcriptPath,
    latest_context_tokens: latestContextTokens,
    max_context_tokens: maxContextTokens,
    latest_input_tokens: latestInputTokens,
    latest_cache_read_tokens: latestCacheReadTokens,
    latest_output_tokens: latestOutputTokens,
    cache_hit_percent: cacheHitPercent,
    user_turns: userTurns,
    planner_responses: plannerResponses,
    tool_rounds: toolRounds,
    checkpoint_count: checkpointCount,
    primary_model: modelAfterLastUser || firstPlannerModel || latestModel || null,
    latest_model: latestModel,
    sum_input: sumInput,
    sum_cache_read: sumCacheRead,
    sum_output: sumOutput,
    total_billed_tokens: sumInput + sumCacheRead + sumOutput,
    last_timestamp: lastTimestamp,
    series: series.slice(-30)
  };
}

export function classifyContextLevel(metrics, cfg = DEFAULT_CONTEXT_GUARD) {
  if (!metrics || !metrics.available) return { level: 'green', reasons: [] };
  if (cfg.enabled === false || cfg.mode === 'off') return { level: 'green', reasons: ['水位守卫已关闭'] };

  const reasons = [];
  const isRedByTokens = metrics.latest_context_tokens >= cfg.critical_tokens;
  const isRedByCheckpoint = Boolean(cfg.checkpoint_triggers_critical && metrics.checkpoint_count >= 1);
  if (isRedByTokens) reasons.push(`单轮上下文已达 ${metrics.latest_context_tokens.toLocaleString('en-US')} >= 红灯 ${cfg.critical_tokens.toLocaleString('en-US')}`);
  if (isRedByCheckpoint) reasons.push(`已触发原生 CHECKPOINT 压缩 ${metrics.checkpoint_count} 次`);
  if (isRedByTokens || isRedByCheckpoint) return { level: 'red', reasons };

  const isYellowByTokens = metrics.latest_context_tokens >= cfg.warn_tokens;
  const isYellowByRounds = cfg.warn_tool_rounds > 0 && metrics.tool_rounds >= cfg.warn_tool_rounds;
  if (isYellowByTokens) reasons.push(`单轮上下文已达 ${metrics.latest_context_tokens.toLocaleString('en-US')} >= 黄灯 ${cfg.warn_tokens.toLocaleString('en-US')}`);
  if (isYellowByRounds) reasons.push(`工具往返已达 ${metrics.tool_rounds} >= ${cfg.warn_tool_rounds} 轮`);
  if (isYellowByTokens || isYellowByRounds) return { level: 'yellow', reasons };

  return { level: 'green', reasons: ['上下文保持轻量，处于高准确率区间'] };
}

export function listRecentConversations(appDataDir, limit = 6) {
  const brainDir = join(appDataDir, 'brain');
  if (!existsSync(brainDir)) return [];
  const items = [];
  try {
    for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidConversationId(entry.name)) continue;
      const tp = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(tp)) continue;
      try {
        const st = statSync(tp);
        items.push({ id: entry.name, mtimeMs: st.mtimeMs });
      } catch {}
    }
  } catch {}
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, limit).map(it => ({
    id: it.id,
    updated_at: new Date(it.mtimeMs).toISOString()
  }));
}

export function buildContextSnapshot({
  conversationId,
  appDataDir,
  config = DEFAULT_CONTEXT_GUARD,
  configSource = 'default',
  policyPath = null,
  bridgeRoot = null,
  nowMs = Date.now()
}) {
  const recent = listRecentConversations(appDataDir, 6);
  const validId = isValidConversationId(conversationId);
  const effectiveId = validId ? conversationId : (recent[0]?.id || '');

  const transcriptPath = effectiveId
    ? join(appDataDir, 'brain', effectiveId, '.system_generated', 'logs', 'transcript.jsonl')
    : null;
  const metrics = inspectTranscriptMetrics(transcriptPath);
  const classified = classifyContextLevel(metrics, config);

  const modeScript = bridgeRoot
    ? join(bridgeRoot, 'scripts', 'Mode.ps1').replace(/\\/g, '/')
    : 'scripts/Mode.ps1';

  return {
    available: metrics.available,
    conversation_id: effectiveId || null,
    requested_conversation_id: conversationId || null,
    fallback_used: Boolean(!validId && effectiveId),
    level: classified.level,
    reasons: classified.reasons,
    config,
    config_source: configSource,
    policy_path: policyPath,
    metrics,
    recent_conversations: recent,
    commands: {
      handoff: `pwsh -NoProfile -File "${modeScript}" handoff --content-file "<handoff.md>"`,
      recall: `pwsh -NoProfile -File "${modeScript}" recall --query "<关键词>" --deep`
    },
    generated_at: new Date(nowMs).toISOString()
  };
}
