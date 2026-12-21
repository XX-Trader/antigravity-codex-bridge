'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { saveAtomic, isAgyQuotaError } = require('./routing-policy.cjs');
const { isExternalClaudeWriteCommand } = require('./external-claude.cjs');

const WRITE_TOOL_RE = /(?:^|[_/.:-])(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const DOC_ONLY_EXT_RE = /\.(?:md|markdown|txt|rst)$/i;
const PLAN_REVIEW_ROLE_RE = /(?:plan.?review|arch(?:itecture)?.?review|scheme.?review|diff.?review|independent.?review|方案审|架构审|前置审|独立审查|代码审查)/i;
const EXEC_TOOL_RE = /(?:^|[_/.:-])(?:run_command|invoke_subagent|run_workflow|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const AUTH_OR_POLICY_ERR_RE = /\b(?:401|403)\b|unauthenticated|invalid.*(?:api[_ -]?key|token|credential)|permission_denied|blocked by policy|\[AGY_LOOP_GUARD\]|\[AGY_REVIEW_REQUIRED\]/i;

function defaultGuardStatePath(policyPath, scope) {
  if (policyPath) return path.join(path.dirname(policyPath), 'agy-guard-state.json');
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  return dataRoot ? path.join(path.resolve(dataRoot), 'agy-guard-state.json') : null;
}

function loadGuardState(file) {
  if (!file || !fs.existsSync(file)) return { schema: 1, conversations: {}, agy_quota_cooldown_until: null, agy_quota_cooldown_reason: null, updated_at: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('invalid');
    return {
      schema: 1,
      conversations: doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations) ? doc.conversations : {},
      agy_quota_cooldown_until: typeof doc.agy_quota_cooldown_until === 'string' ? doc.agy_quota_cooldown_until : null,
      agy_quota_cooldown_reason: typeof doc.agy_quota_cooldown_reason === 'string' ? doc.agy_quota_cooldown_reason : null,
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null
    };
  } catch {
    return { schema: 1, conversations: {}, agy_quota_cooldown_until: null, agy_quota_cooldown_reason: null, updated_at: null };
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function withGuardLock(stateFile, fn, timeoutMs = 300) {
  if (!stateFile) return fn();
  const lockFile = `${stateFile}.lock`;
  const dir = path.dirname(stateFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); }
      finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') break;
      try {
        const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const stale = (info?.pid && !processAlive(info.pid)) || (Number.isFinite(info?.at) && Date.now() - info.at > 5000);
        if (stale) { try { fs.unlinkSync(lockFile); } catch {} continue; }
      } catch {
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > 5000) { try { fs.unlinkSync(lockFile); } catch {} continue; }
        } catch { continue; }
      }
      if (Date.now() >= deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) { try { fs.unlinkSync(lockFile); } catch {} }
  }
}

function persistGuardState(file, state) {
  if (!file) return;
  const entries = Object.entries(state.conversations || {}).slice(-40);
  saveAtomic(file, {
    schema: 1,
    conversations: Object.fromEntries(entries),
    agy_quota_cooldown_until: state.agy_quota_cooldown_until || null,
    agy_quota_cooldown_reason: state.agy_quota_cooldown_reason || null,
    updated_at: new Date().toISOString()
  });
}

function hashInput(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  return crypto.createHash('sha256').update(text.trim(), 'utf8').digest('hex').slice(0, 16);
}

// Normalize transient noise (timestamps, hex IDs, line/ms numbers) so genuine
// same-place loops match while distinct bugs in different places never trip early.
function failureSignature(toolName, args, errorText) {
  const target = String(args?.Path || args?.path || args?.TargetFile || args?.Role || '').trim().toLowerCase();
  const cmdHead = typeof args?.CommandLine === 'string' ? args.CommandLine.trim().slice(0, 80).toLowerCase() : '';
  const cleanedErr = String(errorText || '')
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/g, '<ts>')
    .replace(/\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|bytes?)\b/g, '<dur>')
    .replace(/:\d+(?::\d+)?\b/g, ':<line>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  const raw = `${String(toolName || '').toLowerCase()}|${target || cmdHead}|${cleanedErr}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

function isReadOnlySubagentCall(toolName, args) {
  if (!/(?:^|[_/.:-])invoke_subagent$/i.test(toolName || '')) return false;
  return String(args?.TypeName || args?.typeName || args?.type_name || '').trim().toLowerCase() === 'research';
}

function isPlanReviewSubagentCall(toolName, args) {
  if (!/(?:^|[_/.:-])invoke_subagent$/i.test(toolName || '')) return false;
  const model = String(args?.Model || args?.model || '').trim().toLowerCase();
  const role = String(args?.Role || args?.role || '').trim();
  return model === 'inherit' && PLAN_REVIEW_ROLE_RE.test(role);
}

function isDocOnlyWriteArgs(args) {
  const target = String(args?.Path || args?.path || args?.TargetFile || args?.target_file || args?.FilePath || args?.filePath || '').trim();
  return Boolean(target && DOC_ONLY_EXT_RE.test(target));
}

function isConversationReviewDisabled(policyPath, scope, convId, explicitStateFile = null) {
  if (!convId) return false;
  const stateFile = explicitStateFile || (policyPath
    ? path.join(path.dirname(policyPath), 'context-guard-state.json')
    : (typeof scope === 'string' ? path.join(path.resolve(scope), 'context-guard-state.json') : (scope?.data ? path.join(path.resolve(scope.data), 'context-guard-state.json') : null)));
  if (!stateFile || !fs.existsSync(stateFile)) return false;
  try {
    const doc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const pref = doc?.conversation_prefs?.[convId];
    return Boolean(pref && pref.auto_diff_review === false);
  } catch {
    return false;
  }
}

function isHostModelStrongForPlanReview(modelName, projectPolicy = {}) {
  const raw = String(modelName || '').trim().toLowerCase();
  if (!raw) return false;
  const expert = String(projectPolicy?.agy_host_models?.expert || '').trim().toLowerCase();
  const quantThinking = String(projectPolicy?.thinking_model || projectPolicy?.thinking_models?.quant || '').trim().toLowerCase();
  if ((expert && raw.includes(expert)) || (quantThinking && raw.includes(quantThinking))) return true;
  const standard = String(projectPolicy?.agy_host_models?.standard || '').trim().toLowerCase();
  if (standard && raw.includes(standard)) return false;
  if (/(?:flash|lite|mini|nano|haiku)/i.test(raw)) return false;
  // If expert is explicitly configured and host model does not match it, only allow strong complex/opus/carbon models
  return /(?:carbon|opus|neon|xhigh|max)/i.test(raw);
}

function findRecentAgyPlanReview(stateFile, convId, validHours = 12, nowMs = Date.now()) {
  if (!stateFile || !convId || validHours <= 0) return null;
  const state = loadGuardState(stateFile);
  const rev = state.conversations?.[convId]?.last_agy_plan_review;
  if (!rev || typeof rev !== 'object' || !rev.at) return null;
  const atMs = Date.parse(rev.at);
  if (!Number.isFinite(atMs) || atMs < nowMs - validHours * 3600 * 1000) return null;
  return rev;
}

function findRecentCodexReview(scope, validHours = 12, conversationId = null, nowMs = Date.now()) {
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  if (!dataRoot || validHours <= 0) return null;
  const jobsDir = path.join(dataRoot, 'jobs');
  if (!fs.existsSync(jobsDir)) return null;
  const cutoffMs = nowMs - validHours * 3600 * 1000;
  let dirs = null;

  // Fast incremental path: when Broker's persistent jobs-index.json exists, avoid statSync across hundreds of job dirs.
  const indexFile = path.join(dataRoot, 'jobs-index.json');
  if (fs.existsSync(indexFile)) {
    try {
      const doc = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      if (doc?.schema === 1 && doc.jobs && typeof doc.jobs === 'object') {
        const merged = new Map(Object.entries(doc.jobs));
        for (const walName of ['jobs-index.wal.compacting', 'jobs-index.wal.jsonl']) {
          const walFile = path.join(dataRoot, walName);
          if (!fs.existsSync(walFile)) continue;
          for (const line of fs.readFileSync(walFile, 'utf8').split(/\r?\n/)) {
            if (!line) continue;
            try {
              const entry = JSON.parse(line);
              if (entry?.job_id) merged.set(entry.job_id, entry);
            } catch {}
          }
        }
        dirs = [...merged.values()]
          .filter(e => e?.plan_review_status === 'approved')
          .map(e => {
            const ts = Date.parse(e.plan_review_at || e.ended_at || e.created_at || '');
            const mtimeMs = Number.isFinite(ts) ? ts : (e.mtime_ms || 0);
            return mtimeMs >= cutoffMs ? { id: e.job_id, jobFile: path.join(jobsDir, e.job_id, 'job.json'), mtimeMs } : null;
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 30);
        const walPath = path.join(dataRoot, 'jobs-index.wal.jsonl');
        const indexMtime = Math.max(
          fs.statSync(indexFile).mtimeMs,
          fs.existsSync(walPath) ? fs.statSync(walPath).mtimeMs : 0
        );
        const jobsDirMtime = fs.statSync(jobsDir).mtimeMs;
        if (dirs.length > 0 || jobsDirMtime <= indexMtime + 50) {
          // Index + WAL is up-to-date (or already found a valid approved review).
        } else {
          dirs = null;
        }
      }
    } catch { dirs = null; }
  }

  if (!dirs) {
    try {
      dirs = fs.readdirSync(jobsDir, { withFileTypes: true })
        .filter(d => d.isDirectory() && /^[a-f0-9]{24}$/.test(d.name))
        .map(d => {
          const jobFile = path.join(jobsDir, d.name, 'job.json');
          try {
            const st = fs.statSync(jobFile);
            return st.isFile() && st.mtimeMs >= cutoffMs ? { id: d.name, jobFile, mtimeMs: st.mtimeMs } : null;
          } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 30);
    } catch { return null; }
  }

  let bestOther = null;
  for (const item of dirs) {
    let job;
    try { job = JSON.parse(fs.readFileSync(item.jobFile, 'utf8')); } catch { continue; }
    if (job?.plan_review?.status !== 'approved') continue;
    const reviewedAtMs = Date.parse(job.plan_review.reviewed_at || job.ended_at || job.created_at);
    if (!Number.isFinite(reviewedAtMs) || reviewedAtMs < cutoffMs) continue;
    const record = {
      job_id: job.job_id || item.id,
      review_only: job.review_only === true,
      stage: job.stage || null,
      reviewed_at: new Date(reviewedAtMs).toISOString(),
      conversation_id: job.conversation_id || null,
      allowed_scope: Array.isArray(job.plan_review.allowed_scope) ? job.plan_review.allowed_scope.slice(0, 6) : [],
      reason: String(job.plan_review.reason || '').slice(0, 240)
    };
    if (conversationId && job.conversation_id === conversationId) return record;
    if (!bestOther && (job.review_only === true || job.stage === 'review_complete')) bestOther = record;
    else if (!bestOther) bestOther = record;
  }
  return bestOther;
}

function recordToolOutcome(payload, scope, projectPolicy, options = {}) {
  const name = payload?.toolCall?.name || '';
  const args = payload?.toolCall?.args || {};
  const isPlanReviewSub = isPlanReviewSubagentCall(name, args);
  if (!EXEC_TOOL_RE.test(name) || (isReadOnlySubagentCall(name, args) && !isPlanReviewSub)) return { recorded: false };

  const nowMs = options.nowMs ?? Date.now();
  const stateFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, scope);
  if (!stateFile) return { recorded: false };
  const guardCfg = projectPolicy?.agy_guard || {};
  const maxSameFailures = guardCfg.max_same_error_failures ?? 3;
  const maxTotalFailures = guardCfg.max_consecutive_failures ?? 8;
  const cooldownMins = guardCfg.quota_error_cooldown_minutes ?? 15;
  const convId = payload?.conversationId || 'default';
  const inputHash = hashInput(payload?.lastUserInput);
  const errorText = typeof payload?.error === 'string' ? payload.error.trim() : '';

  return withGuardLock(stateFile, () => {
    const state = loadGuardState(stateFile);
    let entry = state.conversations[convId] || {
      consecutive_failures: 0,
      same_error_streak: 0,
      last_error_sig: null,
      tripped: false,
      trip_reason: null,
      last_user_input_hash: inputHash,
      recent_failures: []
    };

    // A new human turn resets prior loop-guard counters cleanly while preserving valid 12h plan review receipts.
    if (inputHash && entry.last_user_input_hash && inputHash !== entry.last_user_input_hash) {
      entry = {
        consecutive_failures: 0,
        same_error_streak: 0,
        last_error_sig: null,
        tripped: false,
        trip_reason: null,
        last_user_input_hash: inputHash,
        recent_failures: [],
        ...(entry.last_agy_plan_review ? { last_agy_plan_review: entry.last_agy_plan_review } : {})
      };
    } else if (inputHash) {
      entry.last_user_input_hash = inputHash;
    }

    if (!errorText) {
      entry.consecutive_failures = 0;
      entry.same_error_streak = 0;
      entry.last_error_sig = null;
      entry.tripped = false;
      entry.trip_reason = null;
      entry.last_success_tool = name;
      entry.last_success_at = new Date(nowMs).toISOString();
      if (isPlanReviewSubagentCall(name, args) && isHostModelStrongForPlanReview(payload?.modelName || options.modelName || '', projectPolicy)) {
        entry.last_agy_plan_review = {
          at: new Date(nowMs).toISOString(),
          model: payload?.modelName || options.modelName || 'inherit-top-gemini',
          role: String(args?.Role || args?.role || 'Plan Reviewer').slice(0, 80)
        };
      }
      state.conversations[convId] = entry;
      persistGuardState(stateFile, state);
      return { recorded: true, outcome: 'success_reset', entry };
    }

    if (isAgyQuotaError(errorText)) {
      const until = new Date(nowMs + cooldownMins * 60000).toISOString();
      state.agy_quota_cooldown_until = until;
      state.agy_quota_cooldown_reason = errorText.slice(0, 240);
      state.conversations[convId] = entry;
      persistGuardState(stateFile, state);
      return { recorded: true, outcome: 'quota_cooldown', until, entry };
    }

    if (AUTH_OR_POLICY_ERR_RE.test(errorText)) {
      entry.last_non_business_error = { tool: name, error: errorText.slice(0, 240), at: new Date(nowMs).toISOString() };
      state.conversations[convId] = entry;
      persistGuardState(stateFile, state);
      return { recorded: true, outcome: 'auth_or_policy_ignored', entry };
    }

    const sig = failureSignature(name, args, errorText);
    entry.consecutive_failures = (entry.consecutive_failures || 0) + 1;
    entry.same_error_streak = entry.last_error_sig === sig ? (entry.same_error_streak || 0) + 1 : 1;
    entry.last_error_sig = sig;
    entry.recent_failures = [...(entry.recent_failures || []), { tool: name, sig, error: errorText.slice(0, 240), at: new Date(nowMs).toISOString() }].slice(-5);

    const sameTripped = maxSameFailures > 0 && entry.same_error_streak >= maxSameFailures;
    const totalTripped = maxTotalFailures > 0 && entry.consecutive_failures >= maxTotalFailures;
    entry.tripped = sameTripped || totalTripped;
    entry.trip_reason = sameTripped ? 'same_error_loop' : totalTripped ? 'no_progress_cap' : null;

    state.conversations[convId] = entry;
    persistGuardState(stateFile, state);
    return { recorded: true, outcome: entry.tripped ? 'tripped' : 'failure_counted', entry };
  });
}

function checkAgyExecutionGate(payload, scope, projectPolicy, options = {}) {
  const name = payload?.toolCall?.name || '';
  const args = payload?.toolCall?.args || {};
  if (!EXEC_TOOL_RE.test(name) || isReadOnlySubagentCall(name, args)) {
    return { blocked: false };
  }

  const nowMs = options.nowMs ?? Date.now();
  const stateFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, scope);
  const guardCfg = projectPolicy?.agy_guard || { max_same_error_failures: 3, max_consecutive_failures: 8, review_gate: 'advisory', review_valid_hours: 12 };
  const guardEnabled = (guardCfg.max_same_error_failures ?? 3) > 0 || (guardCfg.max_consecutive_failures ?? 8) > 0;
  const convId = payload?.conversationId || 'default';
  const inputHash = hashInput(payload?.lastUserInput);

  // 1. Smart Loop Guard: trips on 3 identical same-error retries OR 8 consecutive failures without any success.
  // Different errors while making normal debugging progress are NOT interrupted at 3.
  if (stateFile && guardEnabled) {
    const state = loadGuardState(stateFile);
    const entry = state.conversations[convId];
    if (entry?.tripped) {
      if (inputHash && entry.last_user_input_hash && inputHash !== entry.last_user_input_hash) {
        withGuardLock(stateFile, () => {
          const latestState = loadGuardState(stateFile);
          const latestEntry = latestState.conversations[convId];
          if (!latestEntry) return;
          latestEntry.consecutive_failures = 0;
          latestEntry.same_error_streak = 0;
          latestEntry.last_error_sig = null;
          latestEntry.tripped = false;
          latestEntry.trip_reason = null;
          latestEntry.last_user_input_hash = inputHash;
          latestEntry.reset_by = 'new_user_input';
          latestState.conversations[convId] = latestEntry;
          persistGuardState(stateFile, latestState);
        });
      } else {
        const latest = entry.recent_failures?.at(-1);
        const excerpt = latest ? `${latest.tool}: ${latest.error}` : '连续工具执行失败';
        const detail = entry.trip_reason === 'same_error_loop'
          ? `同一错误已连续重复失败 ${entry.same_error_streak} 次`
          : `已连续失败 ${entry.consecutive_failures} 次且中间无成功进展`;
        return {
          blocked: true,
          kind: 'loop_guard',
          reason: `[AGY_LOOP_GUARD] 当前会话 AGY 执行${detail}（最近：${excerpt}），已自动熔断暂停写入/执行，避免原地空转消耗额度。请先只读排查根因，向用户说明“失败原因、已核实证据与最合适方案”；待用户回复新指令后自动解锁（也可交 Codex 兜底，或运行 scripts/Mode.ps1 reset-agy-guard 手动解锁）。`
        };
      }
    }
  }

  // 2. Hybrid Review-Before-AGY Gate (off | advisory | strict):
  //    Priority 1: Codex review_only (astra); Priority 2 (when Codex unavailable): top Gemini (expert/inherit Plan Reviewer).
  //    Honors per-conversation bottom-bar "审核" switch when explicitly toggled OFF.
  const gateLevel = guardCfg.review_gate || 'advisory';
  const convReviewOff = isConversationReviewDisabled(options.policyPath, scope, payload?.conversationId || null, options.contextGuardStateFile);
  const isSelfPlanReview = isPlanReviewSubagentCall(name, args);
  const isDocWrite = WRITE_TOOL_RE.test(name) && isDocOnlyWriteArgs(args);
  const requiresWriteReview = !isSelfPlanReview && !isDocWrite && (WRITE_TOOL_RE.test(name) || /(?:^|[_/.:-])(?:invoke_subagent|run_workflow)$/i.test(name) || isExternalClaudeWriteCommand(name, args, projectPolicy));
  const reviewLookupNeeded = !convReviewOff && (gateLevel === 'strict' || (gateLevel === 'advisory' && projectPolicy?.review_category === 'quant'));
  if (reviewLookupNeeded && requiresWriteReview) {
    const validHours = guardCfg.review_valid_hours ?? 12;
    const review = findRecentCodexReview(scope, validHours, payload?.conversationId || null, nowMs);
    if (!review) {
      const expertName = String(projectPolicy?.agy_host_models?.expert || '').trim();
      const expertLabel = expertName ? `本机顶配 Gemini（${expertName}）` : '本机顶配 Gemini';
      const agyPlanRev = findRecentAgyPlanReview(stateFile, convId, validHours, nowMs);
      if (agyPlanRev) {
        return {
          blocked: false,
          advisory: `已关联 Gemini 顶配前置方案审核（${agyPlanRev.model} · ${agyPlanRev.role}）。`
        };
      }
      if (options.codexExhausted === true) {
        if (gateLevel === 'strict' || projectPolicy?.review_category === 'quant') {
          return {
            blocked: false,
            advisory: `提示：当前 Codex（astra）周额度已 100% 耗尽，先审后做硬拦截已自动免除以防死锁；开始修改前请其次使用${expertLabel}新建 invoke_subagent(Model="inherit", Role="Plan Reviewer") 完成独立方案审核后再动手。`
          };
        }
        return { blocked: false };
      }
      if (gateLevel === 'strict') {
        return {
          blocked: true,
          kind: 'review_required',
          reason: `[AGY_REVIEW_REQUIRED] 当前项目启用了“动手前方案审核”硬门禁（strict）：最近 ${validHours} 小时内未找到已通过的前置方案审核回执。为保证方案正确性，开始写代码前请优先调用 codex_run(review_only=true) 让 astra 独立只读审核方案（若 Codex 不可用，其次使用${expertLabel}新建 invoke_subagent(Model="inherit", Role="Plan Reviewer") 审核方案），审核通过后再开始实施（只读 read_file / research / Plan Reviewer 审核子代理及纯文档写入不受阻；底栏关闭「审核」开关可对本窗临时放行）。`
        };
      }
      if (gateLevel === 'advisory' && projectPolicy?.review_category === 'quant') {
        return {
          blocked: false,
          advisory: `提示：当前量化项目近期尚无前置方案审核记录；动手修改核心策略/数据/PIT 前，请优先调用 codex_run(review_only=true) 让 astra 审核方案（其次使用${expertLabel}独立审核）。`
        };
      }
    } else {
      return { blocked: false, review };
    }
  }

  return { blocked: false };
}

function resetAgyGuard(stateFile, conversationId = null) {
  return withGuardLock(stateFile, () => {
    const state = loadGuardState(stateFile);
    if (conversationId) {
      delete state.conversations[conversationId];
    } else {
      state.conversations = {};
      state.agy_quota_cooldown_until = null;
      state.agy_quota_cooldown_reason = null;
    }
    persistGuardState(stateFile, state);
    return state;
  });
}

function readGuardQuotaCooldown(stateFile, nowMs = Date.now()) {
  if (!stateFile) return null;
  const state = loadGuardState(stateFile);
  if (!state.agy_quota_cooldown_until) return null;
  const ms = Date.parse(state.agy_quota_cooldown_until);
  if (!Number.isFinite(ms) || ms <= nowMs) return null;
  return {
    until: state.agy_quota_cooldown_until,
    reason: state.agy_quota_cooldown_reason || 'PostToolUse 429 cooldown',
    updated_at: state.updated_at || null
  };
}

function clearGuardQuotaCooldown(stateFile) {
  if (!stateFile || !fs.existsSync(stateFile)) return;
  withGuardLock(stateFile, () => {
    const state = loadGuardState(stateFile);
    if (!state.agy_quota_cooldown_until) return;
    state.agy_quota_cooldown_until = null;
    state.agy_quota_cooldown_reason = null;
    persistGuardState(stateFile, state);
  });
}

module.exports = {
  defaultGuardStatePath,
  loadGuardState,
  withGuardLock,
  failureSignature,
  findRecentCodexReview,
  recordToolOutcome,
  checkAgyExecutionGate,
  resetAgyGuard,
  readGuardQuotaCooldown,
  clearGuardQuotaCooldown
};
