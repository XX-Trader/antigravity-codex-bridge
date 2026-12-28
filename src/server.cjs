#!/usr/bin/env node
'use strict';

// Local stdio MCP adapter. Codex remains a separate CLI process and owns execution.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { executionReport, loopState, takeover, captureWorkspaceFingerprint, isLoopFailure } = require('./loop-guard.cjs');
const backgroundTask = require('./background.cjs');
const { startUsage, recordUsage, usageFields } = require('./usage.cjs');
const { buildCodexInstruction, buildCodexExecArgs, isDirectNativeExecutable } = require('./codex-prompt.cjs');
const { AppServerClient, runAppServerAttempt, startSharedRunnerDaemon, sendRunnerIpcRequest, runnerDescriptorPath } = require('./app-server-pool.cjs');
const { ModelPolicyError, selectedModel, modelPolicy, executionRoute, assertAvailable, assertEffortSupported, clampEffortForModels, resolveSprintModel, validateJobModels, unsupportedModel } = require('./model-policy.cjs');
const {
  defaultPolicyPath,
  defaultQuotaCachePath,
  defaultTranscriptIndexPath,
  defaultCodexSessionsDir,
  takeQuotaRefreshClaim,
  loadRoutingPolicy,
  resolveProjectPolicy,
  evaluateCodexPacing,
  recomputeCodexPacing,
  reconcileCodexSprintState,
  resolveSharedQuotaSnapshot,
  scanAgyTranscriptUsage,
  detectCcSwitchAccountsMtimeMs,
  detectAgyKeyringLastWrittenMsAsync,
  probeAgyQuotaAsync,
  evaluateAgyProbeHealth,
  activeCodexTasks,
  decideRoute,
  readQuotaCache,
  readStaleQuotaCache,
  readLatestCodexRolloutRateLimits,
  shouldPreferRolloutOverStale,
  writeQuotaCache
} = require('./routing-policy.cjs');
const { defaultGuardStatePath, readGuardQuotaCooldown, clearGuardQuotaCooldown } = require('./agy-guard.cjs');
const {
  MAX_ACTIVE_PROJECTS,
  MAX_CONFIGURED_PROJECTS,
  normalizePathKey,
  inspectDirectory,
  inspectProjectEntry,
  inspectRegisteredProjects,
  skippedProjectSummary
} = require('./project-registry.cjs');

const terminal = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'needs_input', 'blocked', 'execution_blocked', 'review_revise', 'review_needs_evidence']);
const capacityMessage = 'Selected model is at capacity. Please try a different model';
const isCapacity = message => typeof message === 'string' && message.trim().replace(/\.$/, '') === capacityMessage;
const VERSION = require('../package.json').version;
const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const sandboxModes = ['read-only', 'workspace-write', 'danger-full-access'];
const maxTimeoutSeconds = 2147483647;
const maxTimerMs = 2147483647;
const INDEX_SCHEMA = 1;
const INDEX_WAL_COMPACT_BYTES = 64 * 1024;
const INDEX_RECENT_WINDOW_MS = 60 * 1000;
function jobNeedsRepair(job) {
  if (!job || typeof job !== 'object') return true;
  return !terminal.has(job.status) ||
    (job.status === 'failed' && job.error === 'Worker exited before recording completion' &&
      ((job.execution_block && job.handoff?.kind === 'execution_blocked') || ['review_revise', 'review_needs_evidence', 'needs_input'].includes(job.handoff?.kind)));
}
function jobIndexEntry(job, st = null) {
  return {
    job_id: job.job_id,
    status: job.status || null,
    created_at: job.created_at || '',
    ended_at: job.ended_at || null,
    topic_id: job.topic_id || null,
    thread_id: job.thread_id || null,
    topic: typeof job.topic === 'string' ? job.topic.slice(0, 120) : null,
    prompt_title: taskTitle(job),
    cwd: job.cwd || null,
    sandbox: job.sandbox || null,
    review_only: job.review_only === true,
    parent_job_id: job.parent_job_id || null,
    conversation_id: job.conversation_id || null,
    chat_title: job.chat_title ? { status: job.chat_title.status || null, name: job.chat_title.name || null } : null,
    model: job.settings?.model || null,
    reasoning_effort: job.settings?.reasoning_effort || null,
    service_tier: job.settings?.service_tier || null,
    plan_review_status: job.plan_review?.status || null,
    plan_review_at: job.plan_review?.reviewed_at || null,
    needs_repair: jobNeedsRepair(job),
    mtime_ms: st ? Math.floor(st.mtimeMs) : null,
    size: st ? st.size : null
  };
}
function indexEntryChanged(prev, next) {
  if (!prev || !next) return true;
  return prev.status !== next.status || prev.mtime_ms !== next.mtime_ms || prev.size !== next.size ||
    prev.thread_id !== next.thread_id || prev.topic_id !== next.topic_id || prev.ended_at !== next.ended_at ||
    prev.needs_repair !== next.needs_repair || prev.plan_review_status !== next.plan_review_status ||
    prev.plan_review_at !== next.plan_review_at || (prev.chat_title?.name || null) !== (next.chat_title?.name || null);
}
function appendJobIndexWal(file, value) {
  if (path.basename(file) !== 'job.json' || !value || typeof value !== 'object' || !/^[a-f0-9]{24}$/.test(value.job_id || '')) return;
  const jobDir = path.dirname(file), jobsDir = path.dirname(jobDir);
  if (path.basename(jobsDir) !== 'jobs' || path.basename(jobDir) !== value.job_id) return;
  const dataDir = path.dirname(jobsDir);
  try {
    const st = fs.statSync(file);
    fs.appendFileSync(path.join(dataDir, 'jobs-index.wal.jsonl'), `${JSON.stringify(jobIndexEntry(value, st))}\n`, 'utf8');
  } catch { /* Index WAL is a rebuildable acceleration hint; never fail authoritative job persistence. */ }
}
function reviewRoute(input, settings, parent) {
  const explicit = input.review_category;
  if (explicit !== undefined && !['general', 'quant'].includes(explicit)) throw new Error('review_category must be general or quant');
  const quantContext = value => /量化|回测|因子|选股|投资组合|样本外|\bquant(?:itative)?\b|\bbacktest(?:ing)?\b/i.test(
    [value.user_request, value.user_followup, value.prompt, value.topic, value.request_context?.original_text, ...(value.request_context?.followups || []).map(row => row.text)].filter(Boolean).join('\n')
      .replace(/量化(?:数据|指标|结果|测量|评估|性能|延迟|资源)|性能量化/g, ''));
  // Recheck heuristic ancestry: an old performance-metrics false positive must
  // not permanently classify a non-financial matter as quantitative research.
  const inherited = parent?.review_route?.category === 'quant' && (parent.review_route.source === 'explicit_category' || quantContext(parent));
  const quant = settings.review_category === 'quant' || quantContext(input) || inherited;
  const inheritedExplicit = parent?.review_route?.source === 'explicit_category' ? parent.review_route.category : null;
  const category = explicit || inheritedExplicit || (quant ? 'quant' : 'general');
  return { category, model: settings.review_models?.[category] || settings.review_models?.general || settings.model || null,
    source: explicit || inheritedExplicit ? 'explicit_category' : quant ? 'quant_context' : 'default_category' };
}
function liveReviewSettings(settings, file = settings.review_config_file || path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')) {
  if (!fs.existsSync(file)) return settings;
  const document = read(file), entry = document.mcpServers?.['codex-executor'];
  // Read only this installation's registered role policy. Never import another
  // server's execution model, CLI, permissions or unrelated project configuration.
  if (!entry?.args?.some(arg => typeof arg === 'string' && path.resolve(arg).toLowerCase() === __filename.toLowerCase())) return settings;
  const env = entry.env || {}, projects = JSON.parse(env.CODEX_EXECUTOR_PROJECTS || '[]');
  const project = projects.find(p => { try { return fs.realpathSync(p.project).toLowerCase() === settings.project.toLowerCase(); } catch { return false; } });
  if (!project) return settings;
  const aliases = JSON.parse(env.CODEX_EXECUTOR_MODEL_ALIASES || '{}');
  const category = project.review_category || env.CODEX_EXECUTOR_REVIEW_CATEGORY || settings.review_category || 'general';
  if (!['general', 'quant'].includes(category)) throw new Error('Invalid live review category');
  return { ...settings, ...modelPolicy(env, aliases), review_category: category,
    ...(env.CODEX_EXECUTOR_MODEL_ALIASES ? { model_aliases: aliases } : {}),
    ...(env.CODEX_EXECUTOR_MODEL ? { default_model: selectedModel(env.CODEX_EXECUTOR_MODEL, aliases) } : {}),
    review_models: {
      ...settings.review_models,
      ...(env.CODEX_EXECUTOR_REVIEW_MODEL ? { general: selectedModel(env.CODEX_EXECUTOR_REVIEW_MODEL, aliases) } : {}),
      ...(env.CODEX_EXECUTOR_QUANT_REVIEW_MODEL ? { quant: selectedModel(env.CODEX_EXECUTOR_QUANT_REVIEW_MODEL, aliases) } : {})
    } };
}
function executionSandbox(input, settings) {
  const sandbox = input.sandbox === undefined ? 'danger-full-access' : input.sandbox;
  if (!sandboxModes.includes(sandbox)) throw new Error('sandbox must be read-only, workspace-write or danger-full-access');
  if (sandbox !== 'danger-full-access' && settings.allow_sandbox !== true) {
    throw new Error('本桥接使用宿主机环境，不允许派发方自行切换 sandbox。请省略 sandbox，将只读、不重启等操作边界写进 prompt。只有用户明确要求隔离时，才在本地 MCP 配置中启用 CODEX_EXECUTOR_ALLOW_SANDBOX=1；本次未提交任务。');
  }
  return sandbox;
}
function capacityRetryAt(attempts, now = Date.now()) {
  const hour = 3600000;
  const starts = attempts.map(x => Date.parse(x.started_at)).filter(Number.isFinite).sort((a, b) => a - b);
  const recent = starts.filter(t => t > now - hour);
  return Math.max(now, (starts.at(-1) || now) + hour / 6, recent.length >= 6 ? recent[recent.length - 6] + hour + 1 : now);
}
function capacityDelay(until, dir) {
  return new Promise((resolve, reject) => {
    let watcher, timer, done = false;
    const finish = error => { if (done) return; done = true; watcher?.close(); clearTimeout(timer); error ? reject(error) : resolve(!fs.existsSync(path.join(dir, 'cancel'))); };
    watcher = fs.watch(dir, (_event, name) => { if ((!name || String(name) === 'cancel') && fs.existsSync(path.join(dir, 'cancel'))) finish(); });
    watcher.on('error', finish);
    timer = setTimeout(finish, Math.max(0, until - Date.now()));
    if (fs.existsSync(path.join(dir, 'cancel'))) finish();
  });
}
const stamp = () => new Date().toISOString();
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function requestContext(input, parent, id) {
  for (const key of ['user_request', 'user_followup']) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 60000)) throw new Error(key + ' must contain 1..60000 characters; preserve the text verbatim');
  }
  const previous = parent?.request_context;
  const original = previous?.original_text ?? null;
  if (original !== null && input.user_request !== undefined && input.user_request !== original) throw new Error('Cannot replace user_request for the same matter/session; append the user\'s actual new words in user_followup, not a rewritten goal');
  const text = original ?? input.user_request ?? null;
  const followups = (previous?.followups || []).map(row => ({ ...row }));
  if (input.user_followup !== undefined) followups.push({ job_id: id, text: input.user_followup });
  if ((text?.length || 0) + followups.reduce((n, row) => n + row.text.length, 0) > 120000) throw new Error('User request history exceeds 120000 characters; do not silently truncate or replace it');
  return { source: text === null ? 'not_provided' : 'caller_supplied', original_text: text,
    original_job_id: original !== null ? previous.original_job_id : text === null ? null : id,
    original_sha256: text === null ? null : crypto.createHash('sha256').update(text, 'utf8').digest('hex'), followups };
}
function requestContextSummary(job) {
  const context = job.request_context;
  return { source: context?.source || 'not_provided', original_job_id: context?.original_job_id || null,
    original_sha256: context?.original_sha256 || null, followup_count: context?.followups?.length || 0,
    note: 'Caller-supplied text is preserved separately from the plan; this is not independent proof of human authorship or approval. Read paths.job for exact text.' };
}
function handoffObject(body) {
  const text = body.replace(/^```(?:json)?\s*/, '');
  if (!text.startsWith('{')) return null;
  let depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; }
    else if (ch === '"') quoted = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) { try { return JSON.parse(text.slice(0, i + 1)); } catch { return null; } }
  }
  return null;
}
const HIGH_RISK_SKIP_REVIEW_RE = /策略|因子|回测|选股|择时|仓位|下单|风控|数据库迁移|架构重构|重设计|删除表|清空数据|(?:^|[^a-zA-Z0-9])(?:strateg(?:y|ies)|alpha|factor(?:s)?|backtest(?:er|ing)?|signal(?:s)?|portfolio|rebalanc(?:e|er|ing)|order|trade|migration|schema|architect(?:ure)?|refactor|drop\s+table|truncate)(?:[^a-zA-Z0-9]|$)/i;

function reviewVersion(job) {
  const canonicalRoute = job.sprint_baseline?.execution_route || job.execution_route || null;
  return crypto.createHash('sha256').update(JSON.stringify({ job_id: job.job_id, cwd: job.cwd, sandbox: job.sandbox,
    prompt: job.prompt, original: job.request_context?.original_text ?? null,
    followups: (job.request_context?.followups || []).map(row => row.text),
    review_followup: job.review_followup || null, execution_followup: job.execution_followup || null,
    execution_constraints: job.execution_constraints || [], review_route: job.review_route || null, review_only: job.review_only === true,
    ...(job.skip_review ? { skip_review: true } : {}),
    ...(job.context_review ? { context_review: job.context_review } : {}), ...(canonicalRoute ? { execution_route: canonicalRoute } : {}) }), 'utf8').digest('hex');
}
function contextReview(job, history) {
  if (job.review_only || !job.thread_id) return null;
  const rows = history.filter(row => row.job_id !== job.job_id && terminal.has(row.status) && row.thread_id === job.thread_id &&
    row.topic_id === job.topic_id && row.cwd === job.cwd).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const prior = rows.find(row => row.request_context?.original_text != null && row.plan_review?.source === 'executor_report' && row.plan_review.reviewed_at);
  const answered = new Set(rows.flatMap(row => [row.review_followup?.review_job_id, row.context_review?.feedback_job_id]).filter(Boolean));
  const feedback = rows.find(row => ['review_revise', 'review_needs_evidence'].includes(row.handoff?.kind) && !answered.has(row.job_id));
  return prior ? { job_id: prior.job_id, thread_id: prior.thread_id, plan_sha256: prior.plan_review.plan_sha256,
    prior_status: prior.plan_review.status, reason: prior.plan_review.reason, evidence: prior.plan_review.evidence || [], allowed_scope: prior.plan_review.allowed_scope || [],
    ...(feedback ? { feedback_job_id: feedback.job_id, feedback: feedback.handoff } : {}) } : null;
}
function reviewOutcome(text, job, violation = '') {
  const match = text.trimStart().match(/^\[CODEX_REVIEW_(APPROVED|REVISE|NEEDS_EVIDENCE)\]\s*([\s\S]*)$/);
  const body = match && handoffObject(match[2].trim());
  const strings = value => Array.isArray(value) && value.length > 0 && value.length <= 12 && value.every(v => typeof v === 'string' && v.trim() && v.length <= 2000);
  let error = violation;
  if (!error && (!body || body.plan_sha256 !== job.plan_review.plan_sha256 || body.plan_sha256 !== reviewVersion(job))) error = '审核回执缺失、格式无效或方案版本不匹配；未进入执行。';
  if (!error && match[1] === 'APPROVED' && (job.request_context?.original_text == null || !job.thread_id || !strings(body.evidence) || !strings(body.allowed_scope))) error = '审核通过必须具备用户原文、原生会话、核查依据和明确执行范围；未进入执行。';
  if (!error && match[1] !== 'APPROVED' && (!['technical', 'user'].includes(body.decision_scope) || typeof body.reason !== 'string' || !body.reason.trim())) error = '未通过审核须说明原因和决定归属；未进入执行。';
  if (error) return { status: 'needs_evidence', reason: error, handoff: { kind: 'review_needs_evidence', reason: error, text: error, requires_user_decision: false } };
  const status = { APPROVED: 'approved', REVISE: 'revise_required', NEEDS_EVIDENCE: 'needs_evidence' }[match[1]];
  return { status, source: 'executor_report', reviewed_at: stamp(), reason: String(body.reason || '').slice(0, 4000),
    evidence: strings(body.evidence) ? body.evidence : [], allowed_scope: strings(body.allowed_scope) ? body.allowed_scope : [],
    handoff: status === 'approved' ? null : { ...finalHandoff(text), requires_user_decision: body.decision_scope === 'user' } };
}
function finalHandoff(text = '') {
  const match = text.trimStart().match(/^\[CODEX_(NEEDS_INPUT|BLOCKED|PLAN_REJECTED|EXECUTION_BLOCKED|BACKGROUND_RUNNING|BACKGROUND_WAIT|REVIEW_REVISE|REVIEW_NEEDS_EVIDENCE)\]\s*([\s\S]*)$/);
  if (!match) return null;
  const body = match[2].trim(), structured = handoffObject(body);
  const execution = match[1] === 'EXECUTION_BLOCKED' || (match[1] !== 'PLAN_REJECTED' && structured?.blocker_type === 'execution_policy');
  const kind = execution ? 'execution_blocked' : { NEEDS_INPUT: 'needs_input', BLOCKED: 'blocked', PLAN_REJECTED: 'blocked', EXECUTION_BLOCKED: 'execution_blocked', BACKGROUND_RUNNING: 'background_running', BACKGROUND_WAIT: 'background_wait', REVIEW_REVISE: 'review_revise', REVIEW_NEEDS_EVIDENCE: 'review_needs_evidence' }[match[1]];
  const handoff = { kind, text: body.slice(0, 8000) };
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    if (kind === 'background_wait') handoff.controlled_id = structured.id;
    for (const key of ['question', 'recommendation', 'completed', 'reason', 'original_plan', 'impact', 'blocked_action', 'reported_cause', 'decision_scope', 'suggested_changes']) if (typeof structured[key] === 'string') handoff[key] = structured[key].slice(0, 3000);
    for (const key of ['options', 'known_facts', 'unknowns', 'affected_checks', 'evidence']) if (Array.isArray(structured[key])) handoff[key] = structured[key].filter(v => typeof v === 'string').slice(0, 12).map(v => v.slice(0, 1000));
    if (Array.isArray(structured.completed)) handoff.completed = structured.completed.filter(v => typeof v === 'string').slice(0, 12).map(v => v.slice(0, 1000)).join('\n');
    if (Array.isArray(structured.suggested_changes)) handoff.suggested_changes = structured.suggested_changes.filter(v => typeof v === 'string').slice(0, 12).map(v => v.slice(0, 1000)).join('\n');
  }
  // Explicit refusal is not an implementation error the planner may silently repair.
  // Older plain-text BLOCKED output is conservative; the full result remains on disk.
  if (!execution && (kind === 'blocked' || ['plan', 'user'].includes(structured?.decision_scope))) handoff.requires_user_decision = true;
  return handoff;
}
function changeJob(file, change) {
  let release;
  for (let n = 0; n < 100 && !release; n++) { release = takeFileClaim(file + '.state.claim'); if (!release) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
  if (!release) throw new Error('Job state is busy; no state overwritten');
  try { const current = read(file), next = change(current); if (next !== current) save(file, next); return next; }
  finally { release(); }
}
function executionBlock(handoff, stderr = '', jobId = null) {
  // Only the CLI router's own execution error is machine evidence, never arbitrary
  // command stdout, an agent quote, or a successful command printing these words.
  const denial = stderr.split(/\r?\n/).find(line => /^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_core::tools::router:\s+error=exec_command failed: CreateProcess/.test(line) && line.includes('blocked by policy'));
  if (!denial && handoff?.kind !== 'execution_blocked') return null;
  return { category: 'execution_policy', blocked_job_id: jobId, source: denial ? 'cli_stderr' : 'executor_report',
    blocked_action: handoff?.blocked_action || '执行命令（具体目标见原回执）',
    reason: denial ? 'Rejected: blocked by policy' : handoff.reason || handoff.text,
    cause_status: 'unverified', reported_cause: handoff?.reported_cause || null,
    known_facts: handoff?.known_facts || [], unknowns: handoff?.unknowns || ['具体拒绝规则及审批来源尚未核实'],
    affected_checks: handoff?.affected_checks || [], evidence: handoff?.evidence || [],
    ...(denial ? { raw_excerpt: denial.slice(0, 3000), raw_excerpt_truncated: denial.length > 3000 } : {}),
    auto_retry_allowed: false, preserve_original_plan: true };
}
function save(file, value, { compact = false } = {}) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); appendJobIndexWal(file, value); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 9) {
        try { fs.unlinkSync(tmp); } catch {}
        throw error;
      }
      // Windows scanners/readers can briefly prevent replacement; retry publication, not the task.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}
function readFromOffset(file, offset = 0, maxBytes = 2 * 1024 * 1024) {
  if (!fs.existsSync(file)) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, Math.min(offset, size));
    const total = size - start;
    if (total <= 0) return '';
    const readLen = Math.min(total, maxBytes);
    const readPos = total > maxBytes ? size - readLen : start;
    const buf = Buffer.alloc(readLen);
    const actual = fs.readSync(fd, buf, 0, readLen, readPos);
    return buf.subarray(0, actual).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}
function createOnce(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try { fs.linkSync(tmp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { fs.unlinkSync(tmp); }
}
function takeFileClaim(file) {
  const nonce = crypto.randomUUID(), name = `${process.pid}-${nonce}.json`;
  const prepared = `${file}.${process.pid}.${nonce}.tmp`;
  const removeOwner = owner => {
    try { fs.unlinkSync(path.join(file, owner)); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    try { fs.rmdirSync(file); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    return true;
  };
  fs.mkdirSync(prepared); fs.writeFileSync(path.join(prepared, name), JSON.stringify({ pid: process.pid, nonce }), { flag: 'wx' });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.renameSync(prepared, file); return () => removeOwner(name); }
      catch (error) {
        if (!['EEXIST', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code)) throw error;
        let owners; try { owners = fs.readdirSync(file).filter(n => /^\d+-[a-f0-9-]+\.json$/.test(n)); } catch { return null; }
        if (owners.length !== 1) return null; // Empty means another process is publishing its owner, not an expired lock.
        let previous; try { previous = read(path.join(file, owners[0])); } catch { return null; }
        if (alive(previous.pid)) return null;
        if (!removeOwner(owners[0])) return null;
      }
    }
    return null;
  } finally { if (fs.existsSync(prepared)) { fs.unlinkSync(path.join(prepared, name)); fs.rmdirSync(prepared); } }
}
// Durable events are independent of delivery. Short claims also serialize explicit diagnostics.
function notificationEvents(jobFile) {
  const dir = path.join(path.dirname(jobFile), 'notifications');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^\d{8}\.json$/.test(n)).sort().map(n => ({ ...read(path.join(dir, n)), file: path.join(dir, n) }));
}
function publishNotification(jobFile, job, key, kind, detail = '') {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.conversation_id || '')) return null;
  const dir = path.join(path.dirname(jobFile), 'notifications'); fs.mkdirSync(dir, { recursive: true });
  let release;
  for (let n = 0; n < 100 && !release; n++) { release = takeFileClaim(path.join(dir, '.publish.claim')); if (!release) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
  if (!release) throw new Error('Notification publisher busy; no event overwritten');
  try {
    const events = notificationEvents(jobFile), existing = events.find(e => e.key === key);
    if (existing) return existing;
    const sequence = (events.at(-1)?.sequence || 0) + 1;
    const event = { schema: 2, event_id: `${job.job_id}:${sequence}`, sequence, key, kind, job_id: job.job_id, topic_id: job.topic_id, conversation_id: job.conversation_id, topic: job.topic, status: job.status, chat: chatAccess(job.thread_id), detail: String(detail).slice(0, 700), created_at: stamp(), ...(kind === 'terminal' ? { stage: job.stage || null, plan_review: job.plan_review || null, handoff: job.handoff || null, execution_block: job.execution_block || null, execution_state: job.execution_state || null, verification_state: job.verification_state || 'not_verified', background_commands: job.background_commands || [] } : {}) };
    const file = path.join(dir, String(sequence).padStart(8, '0') + '.json'); createOnce(file, event);
    return { ...event, file };
  } finally { release(); }
}
function notificationServiceContext(dataDir) {
  const hostFile = process.env.CODEX_EXECUTOR_DATA && path.join(process.env.CODEX_EXECUTOR_DATA, 'notification-host.json');
  const host = hostFile && fs.existsSync(hostFile) ? read(hostFile) : null;
  const healthFile = path.join(dataDir, 'notification-health.json');
  const health = fs.existsSync(healthFile) ? read(healthFile) : null;
  const healthWindowMs = Math.max(20000, (health?.interval_ms || 15000) * 3);
  const alertFile = path.join(dataDir, 'notification-alerts.json');
  const alertGroups = fs.existsSync(alertFile) ? Object.values(read(alertFile).groups || {}).filter(g => g.state === 'open') : [];
  const service = { online: hostFile ? !!host && alive(host.pid) && (!health || (!health.closed && Date.now() - Date.parse(health.checked_at) < healthWindowMs)) : null, build_matches: hostFile ? !!host && host.build === process.env.CODEX_EXECUTOR_BUILD : null, health, health_window_ms: healthWindowMs };
  return { alertGroups, service };
}
function notificationSummary(jobFile, sharedContext = null) {
  const dir = path.dirname(jobFile), events = notificationEvents(jobFile);
  const rows = events.map(event => {
    const delivery = event.file.replace(/\.json$/, '.delivery.json');
    return { event_id: event.event_id, sequence: event.sequence, kind: event.kind, ...(fs.existsSync(delivery) ? read(delivery) : { state: 'pending' }) };
  });
  const legacy = path.join(dir, 'delivery.json');
  if (!rows.length && fs.existsSync(legacy)) rows.push(read(legacy));
  const ctx = sharedContext || notificationServiceContext(path.join(path.dirname(path.dirname(jobFile)), '..'));
  const jobId = path.basename(dir);
  const alerts = ctx.alertGroups.filter(g => g.jobs?.includes(jobId));
  return { latest: rows.at(-1) || null, pending: rows.filter(r => ['pending', 'not_sent'].includes(r.state)).length, uncertain: rows.filter(r => ['uncertain', 'sending'].includes(r.state)).length, alerts, service: ctx.service, note: 'accepted means host API accepted, not proof that the chat rendered or business checks passed. not_sent is retryable; uncertain needs receipt reconciliation, never blind replay.' };
}
function commandPhase(command = '') {
  if (/\b(?:cargo\s+clippy|clippy\b)/i.test(command)) return '静态检查';
  if (/\b(?:cargo\s+test|pytest|npm\s+(?:run\s+)?test|node\s+--test)\b/i.test(command)) return '测试';
  if (/\b(?:cargo\s+build|npm\s+run\s+build|cmake\s+--build)\b/i.test(command)) return '构建';
  if (/\bgit\s+(?:-\S+\s+)*commit\b/i.test(command)) return 'Git 提交';
  return null;
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
function samePath(a, b) {
  return process.platform === 'win32'
    ? String(a).toLowerCase() === String(b).toLowerCase()
    : String(a) === String(b);
}
function resolveLinkedWorktree(targetDir) {
  let cur;
  try { cur = fs.realpathSync(targetDir); } catch { return null; }
  while (true) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory()) return null;
      if (st.isFile()) {
        const text = fs.readFileSync(dotGit, 'utf8');
        const m = text.match(/^\s*gitdir:\s*(.+?)\s*$/m);
        if (!m) return null;
        const gitDir = fs.realpathSync(path.resolve(cur, m[1]));
        const backFile = path.join(gitDir, 'gitdir');
        if (!fs.existsSync(backFile)) return null;
        const backTarget = fs.realpathSync(path.resolve(gitDir, fs.readFileSync(backFile, 'utf8').trim()));
        if (!samePath(backTarget, fs.realpathSync(dotGit))) return null;
        const commonFile = path.join(gitDir, 'commondir');
        if (!fs.existsSync(commonFile)) return null;
        const commonGitDir = fs.realpathSync(path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()));
        if (path.basename(commonGitDir).toLowerCase() !== '.git') return null;
        return { worktreeRoot: cur, mainRepoRoot: path.dirname(commonGitDir), gitDir, commonGitDir };
      }
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}
function withinProjectOrWorktree(projectRoot, targetDir) {
  let realProject, realTarget;
  try {
    realProject = fs.realpathSync(projectRoot);
    realTarget = fs.realpathSync(targetDir);
  } catch {
    return false;
  }
  if (inside(realProject, realTarget)) return true;
  const wt = resolveLinkedWorktree(realTarget);
  if (!wt) return false;
  if (samePath(wt.mainRepoRoot, realProject)) return inside(wt.worktreeRoot, realTarget);
  if (inside(wt.mainRepoRoot, realProject)) {
    const relProject = path.relative(wt.mainRepoRoot, realProject);
    return inside(path.join(wt.worktreeRoot, relProject), realTarget);
  }
  return false;
}
function childEnvironment(source = process.env) {
  const env = { ...source, CODEX_EXECUTOR_CHILD: '1' };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== '__COMPAT_LAYER') continue;
    const remaining = env[key].split(/\s+/).filter(flag => flag && !/^RunAsAdmin$/i.test(flag));
    if (remaining.length) env[key] = remaining.join(' ');
    else delete env[key];
  }
  return env;
}
function tail(file, bytes = 16000) {
  if (!fs.existsSync(file)) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const data = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, data, 0, data.length, Math.max(0, size - data.length));
    return data.toString('utf8');
  } finally { fs.closeSync(fd); }
}
function config(env = process.env, options = {}) {
  const entry = env.CODEX_EXECUTOR_ENTRY;
  if (!entry || !path.isAbsolute(entry)) throw new Error('CODEX_EXECUTOR_ENTRY must name the absolute Codex executable or PowerShell entry point');
  if (!fs.existsSync(entry)) throw new Error(`Codex CLI entry does not exist: ${entry}`);
  const reasoning_effort = env.CODEX_EXECUTOR_REASONING_EFFORT || 'medium';
  if (!efforts.has(reasoning_effort)) throw new Error('reasoning_effort must be low, medium, high, xhigh, max or ultra');
  const model_aliases = JSON.parse(env.CODEX_EXECUTOR_MODEL_ALIASES || '{}');
  if (!model_aliases || Array.isArray(model_aliases) || typeof model_aliases !== 'object' || Object.keys(model_aliases).length > 20) throw new Error('model aliases must be a JSON object with at most 20 entries');
  for (const key of Object.keys(model_aliases)) selectedModel(key, model_aliases);
  if (env.CODEX_EXECUTOR_SERVICE_TIER && !['fast', 'default'].includes(env.CODEX_EXECUTOR_SERVICE_TIER)) throw new Error('service tier must be default; fast is disabled');
  const service_tier = 'default'; // Legacy fast requests cannot override the bridge-wide normal-mode gate.
  if (env.CODEX_EXECUTOR_ALLOW_SANDBOX !== undefined && !['0', '1'].includes(env.CODEX_EXECUTOR_ALLOW_SANDBOX)) throw new Error('CODEX_EXECUTOR_ALLOW_SANDBOX must be 0 or 1');
  const baseSettings = { entry, pwsh: env.CODEX_EXECUTOR_PWSH || 'pwsh.exe', model: env.CODEX_EXECUTOR_MODEL ? selectedModel(env.CODEX_EXECUTOR_MODEL, model_aliases) : null, model_aliases, reasoning_effort, service_tier, web_search: 'live', allow_sandbox: env.CODEX_EXECUTOR_ALLOW_SANDBOX === '1' };
  baseSettings.review_category = env.CODEX_EXECUTOR_REVIEW_CATEGORY || 'general';
  baseSettings.review_config_file = env.CODEX_EXECUTOR_REVIEW_CONFIG || null;
  if (env.CODEX_EXECUTOR_ROUTING_CONFIG && !path.isAbsolute(env.CODEX_EXECUTOR_ROUTING_CONFIG)) throw new Error('CODEX_EXECUTOR_ROUTING_CONFIG must be an absolute file path');
  baseSettings.routing_config_file = env.CODEX_EXECUTOR_ROUTING_CONFIG || null;
  if (!['general', 'quant'].includes(baseSettings.review_category)) throw new Error('Invalid review category');
  baseSettings.review_models = Object.fromEntries([['general', env.CODEX_EXECUTOR_REVIEW_MODEL], ['quant', env.CODEX_EXECUTOR_QUANT_REVIEW_MODEL]].filter(([, value]) => value).map(([key, value]) => [key, selectedModel(value, model_aliases)]));
  Object.assign(baseSettings, modelPolicy(env, model_aliases));
  if (baseSettings.execution_models) {
    if (baseSettings.model && baseSettings.model !== baseSettings.execution_models.standard) throw new ModelPolicyError('Configured default model must match the standard execution tier');
    baseSettings.model ||= baseSettings.execution_models.standard;
    if (!baseSettings.review_models.general || !baseSettings.review_models.quant) throw new ModelPolicyError('Configure both general and quant review roles');
  }
  if (env.CODEX_EXECUTOR_PROJECTS !== undefined && env.CODEX_EXECUTOR_PROJECTS !== '') {
    const projects = JSON.parse(env.CODEX_EXECUTOR_PROJECTS);
    if (!Array.isArray(projects) || projects.length > MAX_CONFIGURED_PROJECTS) throw new Error(`Register 0..${MAX_CONFIGURED_PROJECTS} explicit project roots`);
    if (projects.some(p => !p || typeof p.project !== 'string' || typeof p.data !== 'string' || !path.isAbsolute(p.project) || !path.isAbsolute(p.data))) throw new Error('Project/data roots must be explicit absolute paths');
    if (projects.some(p => p.review_category !== undefined && !['general', 'quant'].includes(p.review_category))) throw new Error('Project review_category must be general or quant');
    const { active, skipped } = inspectRegisteredProjects(projects, baseSettings.review_category);
    if (active.length > MAX_ACTIVE_PROJECTS) throw new Error(`Register at most ${MAX_ACTIVE_PROJECTS} active project roots`);
    const activeSettings = active.map(item => ({
      ...baseSettings,
      project: item.project,
      data: item.data,
      review_category: item.review_category
    }));
    const roots = new Set(activeSettings.map(p => normalizePathKey(p.project)));
    const dataRoots = new Set(activeSettings.map(p => normalizePathKey(p.data)));
    if (roots.size !== activeSettings.length || dataRoots.size !== activeSettings.length) throw new Error('Project roots/data must be unique and include the default project');
    if (activeSettings.some(a => path.parse(a.project).root === a.project || activeSettings.some(b => a !== b && inside(a.project, b.project)))) throw new Error('Do not register a drive root or overlapping projects');

    let resolvedProject = activeSettings[0]?.project || null;
    let resolvedData = activeSettings[0]?.data || null;
    if (env.CODEX_EXECUTOR_PROJECT) {
      const defProj = inspectDirectory(env.CODEX_EXECUTOR_PROJECT);
      if (defProj.ok) {
        const matchedDefault = activeSettings.find(p => samePath(p.project, defProj.realpath));
        const inSkipped = skipped.some(s => normalizePathKey(s.project) === normalizePathKey(defProj.realpath) || normalizePathKey(s.configured_project) === normalizePathKey(env.CODEX_EXECUTOR_PROJECT));
        if (matchedDefault) {
          resolvedProject = matchedDefault.project;
          resolvedData = matchedDefault.data;
        } else if (projects.length > 0 && !inSkipped) {
          throw new Error('Project roots/data must be unique and include the default project');
        }
      }
    }
    if (!resolvedData && env.CODEX_EXECUTOR_DATA) {
      const defData = inspectDirectory(env.CODEX_EXECUTOR_DATA);
      if (defData.ok) resolvedData = defData.realpath;
    }
    if (!resolvedData) {
      const existingSkippedData = skipped.find(s => s.data_exists && s.data);
      if (existingSkippedData) resolvedData = existingSkippedData.data;
    }
    return {
      ...baseSettings,
      project: resolvedProject,
      data: resolvedData,
      projects: activeSettings,
      skipped_projects: skipped.map(skippedProjectSummary)
    };
  }
  const singleProjectRaw = env.CODEX_EXECUTOR_PROJECT || process.cwd();
  const root = env.CODEX_EXECUTOR_DATA;
  if (options.tolerateMissingProject === true) {
    const inspected = inspectProjectEntry({ project: singleProjectRaw, data: root || '', review_category: baseSettings.review_category }, baseSettings.review_category);
    if (!inspected.active) {
      const existingData = inspected.data_exists ? inspected.data : (root && inspectDirectory(root).ok ? inspectDirectory(root).realpath : null);
      return {
        ...baseSettings,
        project: null,
        data: existingData,
        projects: [],
        skipped_projects: [skippedProjectSummary(inspected)]
      };
    }
    return { ...baseSettings, project: inspected.project, data: inspected.data, skipped_projects: [] };
  }
  const project = fs.realpathSync(singleProjectRaw);
  if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) throw new Error('CODEX_EXECUTOR_DATA must be an existing absolute runtime directory');
  const data = fs.realpathSync(root);
  return { ...baseSettings, project, data, skipped_projects: [] };
}

function readAliveRunnerDescriptor(dataRoot, entry) {
  if (!dataRoot || !entry) return null;
  const file = runnerDescriptorPath(dataRoot, entry);
  if (!fs.existsSync(file)) return null;
  try {
    const desc = read(file);
    if (!desc || !desc.port || !desc.token || !alive(desc.pid)) return null;
    const expectedBuild = process.env.CODEX_EXECUTOR_BUILD || null;
    if (expectedBuild && desc.build && desc.build !== expectedBuild) return null;
    return desc;
  } catch {
    return null;
  }
}

function shouldUseSharedRunner(settings) {
  const mode = String(process.env.CODEX_EXECUTOR_TRANSPORT || settings?.transport || 'auto').trim().toLowerCase();
  if (mode === 'exec') return false;
  if (mode === 'app-server') return true;
  return isDirectNativeExecutable(settings?.entry);
}

async function nativeMetadata(settings, method, params, options = {}) {
  // Fast path: reuse an already-warm shared runner daemon's codex app-server (0 extra processes),
  // unless caller explicitly opted out (e.g., degraded in-process runner falling back to a fresh spawn).
  const warmDesc = options.skipWarmRunner ? null : readAliveRunnerDescriptor(settings?.data, settings?.entry);
  if (warmDesc) {
    try {
      const reply = await sendRunnerIpcRequest(warmDesc, { op: 'metadata', method, params, timeout_ms: 20000 }, 22000);
      if (reply && reply.ok === true) return reply.result;
      if (reply && reply.error && reply.rpc_code != null) {
        const rpcErr = new Error(reply.error);
        rpcErr.isRpcError = true;
        rpcErr.rpcCode = reply.rpc_code;
        throw rpcErr;
      }
    } catch (error) {
      if (error && error.isRpcError === true) throw error;
    }
  }
  // Local thread metadata only. Spawn native codex.exe directly when available to skip pwsh.exe startup.
  return new Promise((resolve, reject) => {
    const direct = isDirectNativeExecutable(settings.entry) && process.env.CODEX_EXECUTOR_FORCE_PS1 !== '1';
    const spawnCmd = direct ? settings.entry : settings.pwsh;
    const spawnArgs = direct
      ? ['--no-daemon', 'app-server', '--listen', 'stdio://']
      : ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'invoke-codex.ps1'), '-AppServer', '-CodexEntry', settings.entry];
    const child = spawn(spawnCmd, spawnArgs, { cwd: settings.project, windowsHide: true, env: childEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false, received = false, stderr = '', finalError, finalValue, shutdownTimer;
    const killOwned = () => {
      if (process.platform === 'win32' && child.pid) spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill();
    };
    const finish = (error, value) => {
      if (settled || received) return;
      received = true; finalError = error; finalValue = value; clearTimeout(timer);
      child.stdin.end();
      shutdownTimer = setTimeout(killOwned, 2000);
    };
    const timer = setTimeout(() => { killOwned(); finish(new Error('Local Codex session metadata request timed out; no task submitted')); }, 20000);
    const send = value => child.stdin.write(`${JSON.stringify(value)}\n`);
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-2000); });
    child.stdin.on('error', error => { if (!received) finish(error); });
    child.on('error', error => finish(error));
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(shutdownTimer);
      const error = finalError || (!received ? new Error(`Local metadata process exited ${code}: ${stderr}`) : null);
      error ? reject(error) : resolve(finalValue);
    });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      if (received) return;
      let reply; try { reply = JSON.parse(line); } catch { return; }
      if (reply.error) { finish(new Error(reply.error.message)); return; }
      if (reply.id === 0) { send({ method: 'initialized', params: {} }); send({ id: 1, method, params }); }
      if (reply.id === 1) finish(null, reply.result);
    });
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'codex-executor-session-metadata', version: VERSION } } });
  });
}

function taskTitle(job) {
  const topic = typeof job.topic === 'string' ? job.topic.trim() : '';
  const raw = topic && topic !== '未命名事项' ? topic : (job.prompt || '').split(/\r?\n/).find(line => line.trim()) || 'Codex 任务';
  const title = raw.replace(/^\s*#{1,6}\s*/, '').replace(/\s+/g, ' ').trim();
  return Array.from(title).slice(0, 80).join('') || 'Codex 任务';
}
async function syncTaskTitle(job, metadataCall = nativeMetadata) {
  if (!chatAccess(job.thread_id)) return { status: 'pending', name: taskTitle(job) };
  if (job.resumed_session) return { status: 'preserved', name: job.chat_title?.name || null, reason: 'Externally owned session is not renamed' };
  const name = taskTitle(job);
  const reply = await metadataCall(job.settings, 'thread/read', { threadId: job.thread_id, includeTurns: false });
  const thread = reply.thread;
  if (!thread || thread.id !== job.thread_id || !thread.cwd || !withinProjectOrWorktree(job.settings.project, fs.realpathSync(thread.cwd))) throw new Error('Title target is outside this registered project');
  if (thread.name && thread.name !== name && thread.name !== job.chat_title?.name) return { status: 'preserved', name: thread.name, thread_id: job.thread_id, reason: 'Existing user title is preserved' };
  if (thread.name !== name) await metadataCall(job.settings, 'thread/name/set', { threadId: job.thread_id, name });
  return { status: 'set', name, thread_id: job.thread_id };
}

function chatAccess(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return null;
  return {
    session_id: id,
    vscode_uri: `vscode://openai.chatgpt/local/${id}`,
    vscode_insiders_uri: `vscode-insiders://openai.chatgpt/local/${id}`,
    note: 'Open the saved native Codex chat, not a new task. After restarting VS Code, recover this same link with codex_list/codex_result. The extension may hide exec sessions from its history list. Do not send another turn while the bridge task is running.'
  };
}
function latestProgress(file) {
  const lines = tail(file, 24000).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let event; try { event = JSON.parse(lines[i]); } catch { continue; }
    const item = event.item;
    if (!item || !['agent_message', 'command_execution'].includes(item.type)) continue;
    const text = item.text || item.aggregated_output || '';
    return { event_type: event.type, item_type: item.type, ...(item.id ? { item_id: item.id } : {}),
      ...(item.command ? { command: String(item.command).slice(0, 2000), command_truncated: String(item.command).length > 2000 } : {}), text: text.slice(-2000), text_truncated: text.length > 2000,
      ...(item.exit_code !== undefined ? { exit_code: item.exit_code } : {}),
      note: 'Last persisted event, not a live heartbeat or proof that the task succeeded.' };
  }
  return null;
}
function toolResponse(value) {
  const content = [{ type: 'text', text: JSON.stringify(value) }];
  const rows = Array.isArray(value) ? value : Array.isArray(value?.sessions) ? value.sessions : [value];
  if (rows.some(row => row?.notification?.service?.online === false)) content.push({ type: 'text', text: '自动通知服务当前离线，不能承诺完成后自动提醒。任务记录仍可读取；请在宿主中恢复 Sidecar，再核对通知健康状态。不要因此重派原任务。' });
  const seen = new Set();
  for (const row of rows) {
    const chat = row?.chat;
    if (chat && !seen.has(chat.session_id)) {
      seen.add(chat.session_id);
      content.push({ type: 'text', text: `[在 VS Code 的 Codex 聊天窗查看完整任务](${chat.vscode_uri})\n会话 ID：${chat.session_id}` });
    }
  }
  return { content, isError: false };
}

class Broker {
  constructor(settings, metadataCall = nativeMetadata) {
    this.settings = settings;
    this.metadataCall = metadataCall;
    this.jobs = path.join(settings.data, 'jobs');
    fs.mkdirSync(this.jobs, { recursive: true });
    this.lock = path.join(settings.data, 'active-tasks');
    this.legacyLock = path.join(settings.data, 'active.lock');
    this.indexFile = path.join(settings.data, 'jobs-index.json');
    this.indexWalFile = path.join(settings.data, 'jobs-index.wal.jsonl');
    this.indexCompactingWalFile = path.join(settings.data, 'jobs-index.wal.compacting');
    this._indexState = {
      loaded: false,
      snapMtimeMs: null,
      snapSize: null,
      walOffset: 0,
      jobs: new Map()
    };
  }
  jobPath(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid job_id');
    return path.join(this.jobs, id, 'job.json');
  }
  get(id) {
    const file = this.jobPath(id);
    if (!fs.existsSync(file)) throw new Error('Unknown job_id');
    let job = read(file);
    const crashFile = path.join(path.dirname(file), 'worker-error.txt');
    let workerPid = job.worker_pid;
    const lease = path.join(this.lock, `${id}.json`);
    if (!workerPid) try { workerPid = read(lease).worker_pid; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Older loaded clients could overwrite a new terminal status with their generic
    // crash fallback. Recover only this exact corruption with matching saved evidence.
    const overwritten = job.status === 'failed' && job.error === 'Worker exited before recording completion' &&
      ((job.execution_block && job.handoff?.kind === 'execution_blocked') || ['review_revise', 'review_needs_evidence', 'needs_input'].includes(job.handoff?.kind));
    const alreadyOrphaned = job.status === 'orphaned' && (Boolean(job.background_wait) || alive(job.child_pid));
    if (overwritten || (!alreadyOrphaned && !terminal.has(job.status) && (fs.existsSync(crashFile) || (Date.now() - Date.parse(job.created_at) > 15000 && !alive(workerPid))))) {
      return changeJob(file, current => {
      if (current.status === 'failed' && current.error === 'Worker exited before recording completion' &&
          ['review_revise', 'review_needs_evidence', 'needs_input'].includes(current.handoff?.kind)) {
        const status = current.handoff.kind;
        const valid = status === 'needs_input' ? current.handoff.blocker_type === 'human_takeover' :
          current.plan_review?.status === (status === 'review_revise' ? 'revise_required' : 'needs_evidence');
        const event = valid && notificationEvents(file).find(e => e.kind === 'terminal' && e.status === status && e.job_id === id && e.topic_id === current.topic_id && e.conversation_id === current.conversation_id);
        if (event) return { ...current, status, error: current.handoff.reason || current.handoff.question, ended_at: event.created_at,
          state_recovery: { previous_error: current.error, evidence_event_id: event.event_id, recovered_at: stamp() } };
      }
      if (current.status === 'failed' && current.error === 'Worker exited before recording completion' && current.execution_block && current.handoff?.kind === 'execution_blocked') {
        const event = notificationEvents(file).find(e => e.kind === 'terminal' && e.status === 'execution_blocked' && e.job_id === id && e.topic_id === current.topic_id && e.conversation_id === current.conversation_id && e.execution_block?.category === 'execution_policy');
        if (event) return { ...current, status: 'execution_blocked', error: current.execution_block.reason, ended_at: event.created_at,
          state_recovery: { previous_error: current.error, evidence_event_id: event.event_id, recovered_at: stamp() } };
      }
      // Re-read under the same short claim used by worker updates, not the stale
      // pre-liveness snapshot. A real saved terminal result must never be replaced.
      if (terminal.has(current.status)) return current;
      job = current;
      if (!fs.existsSync(crashFile) && (Date.now() - Date.parse(job.created_at) <= 15000 || alive(job.worker_pid || workerPid))) return job;
      // Keep the exact session owned while its child may still run; other matters remain independent.
      if (job.background_wait) {
        const msg = 'Worker exited during owned background wait; preserve registration and session, never replay the command';
        return current.status === 'orphaned' && current.error === msg ? current : { ...job, status: 'orphaned', error: msg };
      }
      if (alive(job.child_pid)) {
        const msg = 'Worker exited but Codex may still run; inspect this owned job before retrying';
        return current.status === 'orphaned' && current.error === msg ? current : { ...job, status: 'orphaned', error: msg };
      }
      const dir = path.dirname(file), result = path.join(dir, 'result.txt');
      const handoff = fs.existsSync(result) ? finalHandoff(fs.readFileSync(result, 'utf8')) : null;
      const stderr = tail(path.join(dir, 'stderr.log'), 8000), execution_block = executionBlock(handoff, stderr, id);
      const worker_error = fs.existsSync(crashFile) ? tail(crashFile, 4000) : 'Worker exited before recording completion';
      if (execution_block || ['needs_input', 'blocked', 'background_running', 'review_revise', 'review_needs_evidence'].includes(handoff?.kind)) {
        const background = handoff?.kind === 'background_running' || job.background_commands?.length > 0;
        job = { ...job, status: execution_block ? 'execution_blocked' : handoff.kind === 'background_running' ? 'failed' : handoff.kind,
          handoff, execution_block, worker_error, error: execution_block?.reason || handoff.reason || handoff.question || handoff.text,
          execution_state: background ? 'background_unconfirmed' : execution_block ? 'policy_blocked' : 'cli_finished', verification_state: execution_block ? 'blocked' : background ? 'pending' : 'not_verified', ended_at: stamp() };
      } else job = { ...job, status: 'failed', worker_error, error: stderr.trim() || worker_error, ended_at: stamp() };
      this.unlock(id);
      return job;
      });
    }
    return job;
  }
  unlock(id) {
    for (const lock of [this.lock, this.legacyLock].filter(Boolean)) {
      try {
        if (fs.statSync(lock).isDirectory()) {
          // A second completion/cancel path must not remove a newly acquired empty lease.
          try { fs.unlinkSync(path.join(lock, `${id}.json`)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
          // The shared registry is persistent: removing an empty directory races a new admission.
          if (lock !== this.lock) try { fs.rmdirSync(lock); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
        } else if (read(lock).job_id === id) {
          // Compatibility with a completed pre-1.1 file lock; unlink cannot remove a new directory lease.
          try { fs.unlinkSync(lock); } catch (error) { if (!['ENOENT', 'EISDIR'].includes(error.code)) throw error; }
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  lockOwner() {
    try {
      if (!fs.statSync(this.lock).isDirectory()) return read(this.lock);
      const owner = fs.readdirSync(this.lock).find(name => /^[a-f0-9]{24}\.json$/.test(name));
      return owner ? { job_id: owner.slice(0, -5) } : null;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  summary(job, sharedNotificationContext = null) {
    return { ...Object.fromEntries(['job_id', 'status', 'cwd', 'sandbox', 'thread_id', 'topic_id', 'topic', 'conversation_id', 'created_at', 'started_at', 'ended_at', 'exit_code', 'error', 'worker_pid', 'child_pid', 'parent_job_id', 'attempt', 'capacity_retry_at', 'execution_used_ms', 'timeout_seconds', 'termination', 'prior_status', 'chat_title', 'notification_error', 'concurrency', 'handoff', 'plan_decision', 'stage', 'plan_review', 'review_followup', 'execution_block', 'execution_followup', 'execution_constraints', 'execution_state', 'verification_state', 'background_commands', 'execution_route', 'configuration_error', 'context_review', 'review_route', 'review_only', 'skip_review', 'codex_sprint', 'loop_guard', 'loop_reset', 'execution_report', 'repair_round_failed', 'workspace_fingerprint'].filter(k => job[k] !== undefined).map(k => [k, job[k]])), request_context: requestContextSummary(job), execution_environment: job.sandbox === 'danger-full-access' ? 'host' : 'sandbox', chat: chatAccess(job.thread_id), notification: job.job_id ? notificationSummary(this.jobPath(job.job_id), sharedNotificationContext) : null, model: job.settings?.model || null, reasoning_effort: job.settings?.reasoning_effort || null, service_tier: job.settings?.service_tier || null, web_search: job.settings?.web_search || null, attempt_total: job.attempts?.length || 0, attempts: (job.attempts || []).slice(-6) };
  }
  start(input, resumption = null) {
    if (process.env.CODEX_EXECUTOR_CHILD === '1') throw new Error('Recursive Codex delegation is disabled');
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 60000) throw new Error('prompt must contain 1..60000 characters');
    if (input.timeout_seconds !== undefined && (!Number.isSafeInteger(input.timeout_seconds) || (input.timeout_seconds !== 0 && input.timeout_seconds < 30) || input.timeout_seconds > maxTimeoutSeconds)) throw new Error('timeout_seconds must be 0 or an integer in 30..2147483647');
    if (input.conversation_id !== undefined && (typeof input.conversation_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.conversation_id))) throw new Error('conversation_id must be an Antigravity UUID, not a Codex session id');
    if (input.topic_id !== undefined && (typeof input.topic_id !== 'string' || !/^[a-f0-9]{24}$/.test(input.topic_id))) throw new Error('Invalid topic_id; use a returned topic_id');
    if (input.topic !== undefined && (typeof input.topic !== 'string' || !input.topic.trim() || input.topic.length > 120)) throw new Error('topic must contain 1..120 characters');
    if (input.wait !== undefined && typeof input.wait !== 'boolean') throw new Error('wait must be boolean');
    if (input.reasoning_effort !== undefined && !efforts.has(input.reasoning_effort)) throw new Error('reasoning_effort must be low, medium, high, xhigh, max or ultra');
    if (input.model !== undefined) selectedModel(input.model, this.settings.model_aliases);
    if (input.review_only !== undefined && typeof input.review_only !== 'boolean') throw new Error('review_only must be boolean');
    if (input.skip_review !== undefined && typeof input.skip_review !== 'boolean') throw new Error('skip_review must be boolean');
    const cwd = fs.realpathSync(input.cwd || this.settings.project);
    if (!fs.statSync(cwd).isDirectory() || !withinProjectOrWorktree(this.settings.project, cwd)) throw new Error('cwd is outside the configured project');
    const sandbox = executionSandbox(input, this.settings);
    let parent;
    if (input.parent_job_id) {
      parent = this.get(input.parent_job_id);
      if (!terminal.has(parent.status) || !parent.thread_id) throw new Error('Parent must be finished and have a Codex thread_id');
      if (parent.cwd !== cwd) throw new Error('A continuation must retain its original cwd');
      if (input.topic_id && parent.topic_id && input.topic_id !== parent.topic_id) throw new Error('topic_id and selected session disagree');
    }
    const topicParentEntry = input.topic_id ? this.listIndex().find(job => job.topic_id === input.topic_id) : null;
    const topicParent = topicParentEntry ? this.get(topicParentEntry.job_id) : null;
    if (input.topic_id && !topicParent) throw new Error('Unknown topic_id; omit it to create a new matter');
    if (input.topic && (parent?.topic || topicParent?.topic) && input.topic.trim() !== (parent?.topic || topicParent?.topic)) throw new Error('A different matter needs a new topic, not an existing topic_id/session_id');
    const currentPolicy = liveReviewSettings(this.settings);
    const review_only = input.review_only ?? parent?.review_only ?? topicParent?.review_only ?? false;
    const routeParent = parent || topicParent;
    const isContinuation = Boolean(routeParent || resumption);
    const policyPath = defaultPolicyPath(currentPolicy);
    const rawRoutingPolicy = (policyPath && fs.existsSync(policyPath))
      ? loadRoutingPolicy(policyPath, { reloadIntervalSeconds: 0 })
      : null;
    let sprintReconciled = null;
    let sprintApplicable = false;
    if (rawRoutingPolicy?.codex_sprint?.enabled) {
      const effProjPolicy = resolveProjectPolicy(rawRoutingPolicy, this.settings);
      const quotaSnap = resolveSharedQuotaSnapshot(this.settings, effProjPolicy, { policyPath });
      sprintReconciled = quotaSnap.codexSprint || reconcileCodexSprintState({ policyPath, policy: effProjPolicy, codexPacing: quotaSnap.codexPacing });
      sprintApplicable = Boolean(sprintReconciled?.active);
    }
    const allowParentSprintReviewOnly = Boolean(
      sprintApplicable
      && sprintReconciled.allow_review_only_model
      && routeParent?.settings?.sprint_allow_review_only_execution
    );
    const allowParentSprintOverride = Boolean(
      sprintApplicable
      && routeParent?.execution_route?.sprint_override
    );
    const baseRoute = executionRoute(input, currentPolicy, routeParent, {
      allowSprintReviewOnly: allowParentSprintReviewOnly,
      allowSprintOverride: allowParentSprintOverride
    });
    let execution_route = baseRoute;
    if (sprintApplicable && isContinuation && routeParent?.execution_route?.sprint_override && execution_route.model === routeParent.settings?.model && !execution_route.sprint_override) {
      execution_route = { ...execution_route, sprint_override: true };
    }
    if (sprintApplicable && !isContinuation && !review_only && !input.model) {
      const candidateModel = resolveSprintModel(currentPolicy, sprintReconciled);
      const candidateIsReviewOnly = Boolean(candidateModel && currentPolicy.review_only_models?.includes(candidateModel));
      const fallbackExecModel = [
        currentPolicy.execution_models?.expert,
        currentPolicy.execution_models?.complex,
        currentPolicy.execution_models?.standard,
        currentPolicy.execution_models?.simple,
        baseRoute.model
      ].find(m => m && !currentPolicy.review_only_models?.includes(m)) || baseRoute.model;
      const resolvedModel = (candidateIsReviewOnly && !sprintReconciled.allow_review_only_model)
        ? fallbackExecModel
        : (candidateModel || baseRoute.model);
      if (resolvedModel && resolvedModel !== baseRoute.model) {
        execution_route = { ...baseRoute, model: resolvedModel, sprint_override: true };
      }
    }
    const sprintAllowReviewOnly = Boolean(
      sprintApplicable
      && sprintReconciled.allow_review_only_model
      && currentPolicy.review_only_models?.includes(execution_route.model)
    );
    const inheritedEffort = sourceJob => (
      sourceJob?.codex_sprint?.active === true && sourceJob?.codex_sprint?.effort_source !== 'explicit'
        ? null
        : sourceJob?.settings?.reasoning_effort || null
    );
    const baselineEffort = input.reasoning_effort
      || inheritedEffort(parent)
      || inheritedEffort(topicParent)
      || this.settings.reasoning_effort
      || 'medium';
    let effectiveEffort = input.reasoning_effort
      || (sprintApplicable ? sprintReconciled.reasoning_effort : null)
      || baselineEffort;
    const parentWasSprint = Boolean(
      isContinuation
      && !input.model
      && !input.execution_tier
      && routeParent
      && (routeParent.execution_route?.sprint_override
        || routeParent.settings?.sprint_allow_review_only_execution
        || currentPolicy.review_only_models?.includes(baseRoute.model))
    );
    const parentRegularRoute = routeParent?.sprint_baseline?.execution_route?.model
      && !currentPolicy.review_only_models?.includes(routeParent.sprint_baseline.execution_route.model)
      ? routeParent.sprint_baseline.execution_route
      : (this.settings.model && !currentPolicy.review_only_models?.includes(this.settings.model)
        ? {
            model: this.settings.model,
            tier: currentPolicy.execution_models
              ? Object.keys(currentPolicy.execution_models).find(k => currentPolicy.execution_models[k] === this.settings.model) || null
              : null,
            source: 'default_tier'
          }
        : null);
    const baselineRoute = (sprintApplicable && parentWasSprint && parentRegularRoute) ? parentRegularRoute : baseRoute;
    const sprintBaseline = {
      execution_route: baselineRoute,
      model: baselineRoute.model,
      default_model: this.settings.model || null,
      reasoning_effort: baselineEffort,
      explicit_model: Boolean(input.model),
      explicit_effort: Boolean(input.reasoning_effort),
      is_continuation: isContinuation
    };
    const effectiveServiceTier = sprintApplicable ? sprintReconciled.effective_service_tier : 'default';
    const taskSettings = {
      ...currentPolicy,
      default_model: this.settings.model || null,
      service_tier: effectiveServiceTier,
      model: execution_route.model,
      reasoning_effort: effectiveEffort,
      ...(sprintAllowReviewOnly ? { sprint_allow_review_only_execution: true } : {})
    };
    const review_route = reviewRoute(input, taskSettings, routeParent);
    if (!review_only && (parent?.review_only || topicParent?.review_only) && (typeof input.user_followup !== 'string' || !input.user_followup.trim())) throw new Error('Moving from review-only to execution requires the actual human instruction in user_followup');
    const skip_review = input.skip_review === true;
    if (skip_review) {
      if (review_only) throw new Error('skip_review cannot be combined with review_only');
      if (input.review_category === 'quant') throw new Error('skip_review cannot be used with explicit review_category="quant"');
      if (parent || topicParent || resumption || input.parent_job_id || input.topic_id || input.session_id || input.review_followup !== undefined || input.plan_decision !== undefined || input.execution_followup !== undefined) {
        throw new Error('skip_review is only allowed for brand-new standalone matters, never continuations or pending reviews/decisions');
      }
      if (input.execution_tier !== 'simple' || execution_route.tier !== 'simple') throw new Error('skip_review is only allowed for execution_tier="simple" low-risk mechanical tasks');
      const riskText = [input.user_request, input.user_followup, input.prompt, input.topic].filter(Boolean).join('\n');
      if (HIGH_RISK_SKIP_REVIEW_RE.test(riskText)) {
        throw new Error('skip_review cannot bypass first-round review for strategy/backtest/trade/migration/architecture tasks');
      }
    }
    const id = crypto.randomBytes(12).toString('hex');
    const dir = path.dirname(this.jobPath(id));
    const topicId = parent?.topic_id || input.topic_id || id, sessionId = parent?.thread_id || topicParent?.thread_id || resumption?.id || null;
    let release;
    for (let n = 0; n < 100 && !release; n++) { release = takeFileClaim(path.join(this.settings.data, 'dispatch.claim')); if (!release) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
    if (!release) throw new Error('Task admission is busy; no task submitted. This is not a running-task limit.');
    try {
      const indexEntries = this.listIndex();
      const duplicate = indexEntries.find(j => !terminal.has(j.status) && (j.topic_id === topicId || (sessionId && j.thread_id === sessionId)));
      if (duplicate) throw new Error(`This matter/session is already running: ${duplicate.job_id}; no duplicate turn submitted`);
      const matterJobs = indexEntries
        .filter(j => j.topic_id === topicId || (sessionId && j.thread_id === sessionId))
        .map(j => this.get(j.job_id));
      const context_review = contextReview({ review_only, thread_id: sessionId, topic_id: topicId, cwd }, matterJobs);
      if (taskSettings.execution_models) {
        if (!review_only) assertAvailable(taskSettings, taskSettings.model);
        if (!context_review && !skip_review) assertAvailable(taskSettings, review_route.model);
        const modelsForEffort = [];
        if (!review_only && taskSettings.model) modelsForEffort.push(taskSettings.model);
        if (!context_review && !skip_review && review_route.model) modelsForEffort.push(review_route.model);
        if (!input.reasoning_effort && (sprintApplicable || !new Set(['low', 'medium', 'high']).has(effectiveEffort)) && modelsForEffort.length) {
          effectiveEffort = clampEffortForModels(taskSettings, modelsForEffort, effectiveEffort);
          taskSettings.reasoning_effort = effectiveEffort;
        }
        if (sprintApplicable || !new Set(['low', 'medium', 'high']).has(taskSettings.reasoning_effort)) {
          for (const m of new Set(modelsForEffort)) {
            assertEffortSupported(taskSettings, m, taskSettings.reasoning_effort);
          }
        }
      }
      const decided = new Set(matterJobs.map(j => j.plan_decision?.refusal_job_id).filter(Boolean));
      const resetAt = matterJobs.filter(j => j.loop_reset).map(j => j.created_at).sort().at(-1);
      const takeovers = matterJobs.filter(j => j.handoff?.blocker_type === 'human_takeover' && !decided.has(j.job_id) && (!resetAt || j.created_at >= resetAt)).sort((a, b) => b.created_at.localeCompare(a.created_at));
      const pending = matterJobs.filter(j => j.handoff?.requires_user_decision && !decided.has(j.job_id) &&
        (j.handoff.blocker_type !== 'human_takeover' || j.job_id === takeovers[0]?.job_id));
      let plan_decision;
      if (input.plan_decision !== undefined) {
        const decision = input.plan_decision;
        if (!decision || typeof decision !== 'object' || Array.isArray(decision) || Object.keys(decision).some(k => k !== 'refusal_job_id') || !/^[a-f0-9]{24}$/.test(decision.refusal_job_id || '')) throw new Error('plan_decision must identify one refusal_job_id');
        if (!pending.some(j => j.job_id === decision.refusal_job_id)) throw new Error('plan_decision does not match an unresolved refusal in this matter/session');
        if (typeof input.user_followup !== 'string' || !input.user_followup.trim()) throw new Error('plan_decision requires the actual human reply verbatim in user_followup; a planner summary is not approval');
        plan_decision = { refusal_job_id: decision.refusal_job_id, reply_job_id: id };
      }
      const unresolved = pending.find(j => j.job_id !== plan_decision?.refusal_job_id);
      if (unresolved) throw new Error(`[CODEX_USER_DECISION_REQUIRED] 执行端已明确拒绝/阻塞方案，必须先向用户反馈原计划、理由、影响和选择，不得静默换方案。refusal_job_id=${unresolved.job_id}; read codex_result once; after the user's reply pass plan_decision.refusal_job_id and verbatim user_followup. No task submitted.`);
      const humanReset = plan_decision && pending.find(j => j.job_id === plan_decision.refusal_job_id)?.handoff?.blocker_type === 'human_takeover';
      const guard = loopState(matterJobs);
      // The worker persists a normal needs_input receipt even when an older loaded
      // client admitted the job. No model is called to enforce this boundary.
      const held = guard.trigger && !humanReset;
      const cutoff = matterJobs.filter(j => j.loop_reset).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.created_at;
      const answeredReviews = new Set(matterJobs.flatMap(j => [j.review_followup?.review_job_id, j.context_review?.feedback_job_id]).filter(Boolean));
      const pendingReviews = held || humanReset ? [] : matterJobs.filter(j => (!cutoff || j.created_at >= cutoff) && ['review_revise', 'review_needs_evidence'].includes(j.handoff?.kind) && !j.handoff.requires_user_decision && !answeredReviews.has(j.job_id));
      let review_followup;
      if (input.review_followup !== undefined && !held && !humanReset) {
        const r = input.review_followup;
        if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some(k => !['review_job_id', 'response'].includes(k)) || !pendingReviews.some(j => j.job_id === r.review_job_id) || typeof r.response !== 'string' || !r.response.trim() || r.response.length > 8000) throw new Error('review_followup must reference an unresolved technical review in this matter/session and explain the revision or added evidence');
        review_followup = structuredClone(r);
      }
      if (!context_review && pendingReviews.some(j => j.job_id !== review_followup?.review_job_id)) throw new Error('[CODEX_REVIEW_FOLLOWUP_REQUIRED] 审核尚未通过。按原事项传入 review_followup.review_job_id 和 response，逐项回应修订/补证要求；缺少可复用的审核上下文或仅审核任务须重新审核。No task submitted.');
      const resolutions = new Set(matterJobs.filter(j => j.execution_followup?.intent === 'resume_after_resolution').flatMap(j => j.execution_followup.blocked_job_ids));
      const pendingExecution = matterJobs.filter(j => j.execution_block && !resolutions.has(j.job_id));
      let execution_followup;
      if (input.execution_followup !== undefined) {
        const followup = input.execution_followup;
        if (!followup || typeof followup !== 'object' || Array.isArray(followup) || Object.keys(followup).some(k => !['blocked_job_ids', 'intent', 'resolution'].includes(k)) || !Array.isArray(followup.blocked_job_ids) || !followup.blocked_job_ids.length || followup.blocked_job_ids.length > 20 || followup.blocked_job_ids.some(v => typeof v !== 'string' || !/^[a-f0-9]{24}$/.test(v)) || new Set(followup.blocked_job_ids).size !== followup.blocked_job_ids.length || !['diagnose', 'continue_unblocked', 'resume_after_resolution'].includes(followup.intent)) throw new Error('Invalid execution_followup; identify blocked_job_ids and a supported intent');
        if (pendingExecution.length !== followup.blocked_job_ids.length || pendingExecution.some(j => !followup.blocked_job_ids.includes(j.job_id))) throw new Error('execution_followup must reference all unresolved execution blocks in this matter/session');
        if (followup.intent === 'resume_after_resolution') {
          const r = followup.resolution;
          if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some(k => !['kind', 'evidence'].includes(k)) || !['formal_approval', 'policy_fix'].includes(r.kind) || typeof r.evidence !== 'string' || !r.evidence.trim() || r.evidence.length > 4000) throw new Error('Resuming a denied action requires recorded formal_approval or policy_fix evidence; a business-plan confirmation is not policy resolution');
        } else if (followup.resolution !== undefined) throw new Error('Diagnostic/unblocked work must not claim to resolve an execution policy denial');
        execution_followup = { ...structuredClone(followup), evidence_status: 'caller_reported_not_a_permission_grant' };
      }
      if (pendingExecution.length && !execution_followup) throw new Error(`[CODEX_EXECUTION_POLICY_UNRESOLVED] 执行策略受阻，不代表原方案不成立。仅可声明 diagnose / continue_unblocked，保留原拒绝且不执行等价动作；恢复原动作须有正常授权或策略修复的证据。blocked_job_ids=${pendingExecution.map(j => j.job_id).join(',')}; no task submitted.`);
      const execution_constraints = execution_followup && execution_followup.intent !== 'resume_after_resolution' ? pendingExecution.map(j => ({ ...j.execution_block, blocked_job_id: j.job_id })) : [];
      const contextHead = [...matterJobs].sort((a, b) =>
        Number(b.request_context?.source === 'caller_supplied') - Number(a.request_context?.source === 'caller_supplied') ||
        (b.request_context?.followups?.length || 0) - (a.request_context?.followups?.length || 0))[0];
      const contextParent = contextHead || parent || topicParent;
      const request_context = requestContext(input, contextParent, id);
      fs.mkdirSync(this.lock, { recursive: true });
      fs.writeFileSync(path.join(this.lock, `${id}.json`), JSON.stringify({ job_id: id }), { flag: 'wx' });
      fs.mkdirSync(dir);
      const job = {
        job_id: id, status: 'queued', created_at: stamp(), cwd, sandbox,
        prompt: input.prompt, request_context, stage: (context_review || skip_review) ? 'execute' : 'review', ...(context_review ? { context_review } : {}), ...(skip_review ? { skip_review: true } : {}), ...(sprintApplicable ? {
          codex_sprint: {
            active: true,
            model: sprintReconciled.model || null,
            resolved_model: execution_route.model,
            reasoning_effort: effectiveEffort,
            effort_source: input.reasoning_effort ? 'explicit' : 'sprint',
            effective_service_tier: effectiveServiceTier,
            slowdown_active: sprintReconciled.slowdown_active,
            slowdown_remaining_percent: sprintReconciled.slowdown_remaining_percent,
            allow_review_only_model: sprintReconciled.allow_review_only_model,
            override_locked_agy: sprintReconciled.override_locked_agy,
            enabled_at: sprintReconciled.enabled_at,
            expires_at: sprintReconciled.expires_at
          }
        } : {}), ...(humanReset ? { loop_reset: { human_reply_job_id: id, refusal_job_id: plan_decision.refusal_job_id } } : {}), ...(review_followup ? { review_followup } : {}), ...(plan_decision ? { plan_decision } : {}), ...(execution_followup ? { execution_followup, execution_constraints } : {}), timeout_seconds: input.timeout_seconds ?? 0,
        settings: taskSettings, execution_route, review_route, review_only, sprint_baseline: sprintBaseline, concurrency: 'unlimited', notification_schema: 2, topic_id: topicId, topic: parent?.topic || topicParent?.topic || input.topic?.trim() || taskTitle({ prompt: input.prompt }),
        ...(input.conversation_id ? { conversation_id: input.conversation_id } : {}),
        ...(parent ? { parent_job_id: parent.job_id, thread_id: parent.thread_id, ...(parent.chat_title ? { chat_title: parent.chat_title } : {}) } : {}),
        ...(!parent && topicParent?.thread_id ? { parent_job_id: topicParent.job_id, thread_id: topicParent.thread_id } : {}),
        ...(resumption ? { resumed_session: true, thread_id: resumption.id } : {})
      };
      job.plan_review = skip_review && !context_review
        ? { status: 'skipped_simple', source: 'simple_fast_path', plan_sha256: reviewVersion(job), allowed_scope: [], evidence: [], reason: 'Simple-tier low-risk mechanical task fast path (first-round review skipped)' }
        : { status: context_review ? 'context' : 'pending', plan_sha256: reviewVersion(job), allowed_scope: [], evidence: [] };
      const jobFile = path.join(dir, 'job.json');
      save(jobFile, job);
      const spawnStandaloneWorker = () => {
        const workerProc = spawn(process.execPath, [__filename, '--worker', jobFile], {
          detached: true, windowsHide: true, stdio: 'ignore', env: process.env
        });
        save(path.join(this.lock, `${id}.json`), { job_id: id, worker_pid: workerProc.pid });
        workerProc.on('error', error => {
          save(jobFile, { ...job, status: 'failed', error: error.message, ended_at: stamp() });
          this.unlock(id);
        });
        workerProc.unref();
      };
      const spawnSharedRunner = () => {
        const runner = spawn(
          process.execPath,
          [__filename, '--runner', this.settings.data, taskSettings.entry, taskSettings.pwsh, this.settings.project, jobFile],
          { detached: true, windowsHide: true, stdio: 'ignore', env: process.env }
        );
        save(path.join(this.lock, `${id}.json`), { job_id: id, worker_pid: runner.pid });
        runner.on('error', () => spawnStandaloneWorker());
        runner.unref();
      };
      if (shouldUseSharedRunner(taskSettings)) {
        const warmDesc = readAliveRunnerDescriptor(this.settings.data, taskSettings.entry);
        if (warmDesc) {
          save(path.join(this.lock, `${id}.json`), { job_id: id, worker_pid: warmDesc.pid });
          const fallbackIfStillQueued = () => {
            try {
              const cur = fs.existsSync(jobFile) ? read(jobFile) : null;
              if (!cur || terminal.has(cur.status)) return;
              if (cur.status !== 'queued' && alive(cur.worker_pid)) return;
              spawnSharedRunner();
            } catch (error) {
              try { fs.writeFileSync(path.join(dir, 'worker-error.txt'), `${error.stack || error.message}\n`, 'utf8'); } catch {}
            }
          };
          sendRunnerIpcRequest(warmDesc, { op: 'run', job_file: jobFile }, 5000).then(resp => {
            if (!resp || resp.ok !== true) fallbackIfStillQueued();
          }, () => fallbackIfStillQueued()).catch(error => {
            try { fs.writeFileSync(path.join(dir, 'worker-error.txt'), `${error.stack || error.message}\n`, 'utf8'); } catch {}
          });
        } else {
          spawnSharedRunner();
        }
      } else {
        spawnStandaloneWorker();
      }
      return { ...this.summary(job), session_id: job.thread_id || null, next: 'Background task accepted; continue normal chat. The native sidecar sends one initial saved-chat link and terminal/decision events. Routine progress and continuation starts stay local and silent. Acknowledge submission in one short line; only a terminal event needs codex_result once, then report verified outcomes or user decisions, not internal continuation rounds. Notification delivery state is distinct from task acceptance; never submit duplicates.' };
    } catch (error) { this.unlock(id); throw error; }
    finally { release(); }
  }
  status(id) { return this.summary(this.get(id)); }
  async syncTitle(id, diagnostics = false) {
    const job = this.get(id);
    if (!terminal.has(job.status)) throw new Error('Title repair is only for finished tasks; a running worker owns its metadata');
    const chat_title = await syncTaskTitle(job, this.metadataCall);
    save(this.jobPath(id), { ...job, chat_title });
    return this.result(id, diagnostics);
  }
  result(id, diagnostics = false) {
    const job = this.get(id);
    const dir = path.dirname(this.jobPath(id));
    const receipt = this.receipt(id);
    return {
      ...this.summary(job), ...receipt,
      ...(diagnostics ? { events_tail: tail(path.join(dir, 'events.jsonl'), 12000), stderr_tail: tail(path.join(dir, 'stderr.log'), 8000) } : {}),
      paths: { job: this.jobPath(id), ...receipt.paths }
    };
  }
  receipt(id) {
    const job = this.get(id), dir = path.dirname(this.jobPath(id));
    const resultFile = path.join(dir, 'result.txt');
    const size = fs.existsSync(resultFile) ? fs.statSync(resultFile).size : 0;
    let usage = job.usage;
    if (!usage && terminal.has(job.status)) {
      for (const line of tail(path.join(dir, 'events.jsonl'), 32000).split('\n').reverse()) {
        try { const event = JSON.parse(line); if (event.type === 'turn.completed' && event.usage) { usage = event.usage; break; } } catch {}
      }
    }
    const receiptFile = path.join(dir, 'receipt.json');
    const usageDetails = { usage_scope: job.usage_scope || 'legacy_unverified', usage_delta: job.usage_delta ?? null, ...(job.usage_accounting ? { usage_accounting: job.usage_accounting } : {}) };
    const progress = latestProgress(path.join(dir, 'events.jsonl'));
    const timeoutDetails = (job.status === 'timed_out' || job.prior_status === 'timed_out') ? { stop_reason: 'execution_time_limit', timeout_seconds: job.timeout_seconds, termination: job.termination || { requested: null, note: '历史记录未保存终止请求状态，无法确认。' }, unconfirmed_commands_note: '列出的命令退出状态未确认；不得将最近进度视为最终结果。' } : {};
    if (terminal.has(job.status) && !fs.existsSync(receiptFile)) createOnce(receiptFile, { ...this.summary(job), ...(job.conversation_id ? { conversation_id: job.conversation_id } : {}), ...(usage ? { usage } : {}), ...usageDetails, ...timeoutDetails, ...((job.status === 'timed_out' || job.prior_status === 'timed_out') ? { progress, background_commands: job.background_commands || [] } : {}), result_bytes: size, result_file: resultFile });
    return {
      job_id: id, status: job.status, sandbox: job.sandbox, execution_environment: job.sandbox === 'danger-full-access' ? 'host' : 'sandbox', cwd: job.cwd, session_id: job.thread_id || null, chat: chatAccess(job.thread_id), chat_title: job.chat_title || null, topic_id: job.topic_id || null, topic: job.topic || null,
      model: job.settings?.model || null, reasoning_effort: job.settings?.reasoning_effort || null, service_tier: job.settings?.service_tier || null, web_search: job.settings?.web_search || null, attempt_total: job.attempts?.length || 0, attempts: (job.attempts || []).slice(-6), ...(job.capacity_retry_at ? { capacity_retry_at: job.capacity_retry_at } : {}),
      ...(job.conversation_id ? { conversation_id: job.conversation_id } : {}),
      exit_code: job.exit_code ?? null, ...(job.error ? { error: job.error } : {}),
      background_wait: job.background_wait || null, background_result: job.background_result || null,
      ...timeoutDetails,
      execution_route: job.execution_route || null, ...(job.codex_sprint ? { codex_sprint: job.codex_sprint } : {}), configuration_error: job.configuration_error || null, context_review: job.context_review || null, review_route: job.review_route || null, review_only: job.review_only === true, ...(job.skip_review ? { skip_review: true } : {}), loop_guard: job.loop_guard || null, workspace_fingerprint: job.workspace_fingerprint || null, execution_report: job.execution_report || null, request_context: requestContextSummary(job), stage: job.stage || null, plan_review: job.plan_review || null, review_followup: job.review_followup || null, handoff: job.handoff || null, plan_decision: job.plan_decision || null, execution_block: job.execution_block || null, execution_followup: job.execution_followup || null, execution_constraints: job.execution_constraints || [], execution_state: job.execution_state || (terminal.has(job.status) ? 'cli_finished' : 'running'), verification_state: job.verification_state || 'not_verified', background_commands: job.background_commands || [],
      final_response: tail(resultFile, 8000), result_truncated: size > 8000,
      progress, notification: notificationSummary(this.jobPath(id)),
      ...(usage ? { usage } : {}),
      ...usageDetails,
      acceptance: 'CLI completion is not business acceptance; review the returned evidence.',
      paths: { receipt: path.join(dir, 'receipt.json'), result: resultFile, events: path.join(dir, 'events.jsonl'), stderr: path.join(dir, 'stderr.log') }
    };
  }
  knownSessions() {
    const sessions = new Map();
    for (const job of this.listIndex()) {
      if (job.thread_id && !sessions.has(job.thread_id)) sessions.set(job.thread_id, { session_id: job.thread_id, chat: chatAccess(job.thread_id), title: job.chat_title?.name || job.prompt_title || taskTitle(job), job_id: job.job_id, topic_id: job.topic_id, topic: job.topic, model: job.model || null, reasoning_effort: job.reasoning_effort || null, service_tier: job.service_tier || null, cwd: job.cwd, sandbox: job.sandbox, status: job.status, updated_at: job.ended_at || job.created_at });
    }
    return [...sessions.values()];
  }
  async sessions(input = {}) {
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('Session page limit must be in 1..20');
    const known = this.knownSessions();
    if (input.include_native === false) return { sessions: known.slice(0, limit), next_cursor: null };
    const reply = await this.metadataCall(this.settings, 'thread/list', { cwd: this.settings.project, limit, sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], useStateDbOnly: true, ...(input.cursor ? { cursor: input.cursor } : {}) });
    const byId = new Map(known.map(item => [item.session_id, item]));
    const merged = new Map((reply.data || []).map(item => [item.id, (byId.has(item.id) ? { ...byId.get(item.id), title: item.name || byId.get(item.id).title } : null) || { session_id: item.id, chat: chatAccess(item.id), cwd: item.cwd, title: (item.name || item.preview || '').slice(0, 100), status: item.status?.type || 'stored', source: 'native_codex' }]));
    for (const item of known) if (!merged.has(item.session_id)) merged.set(item.session_id, item);
    return { sessions: [...merged.values()].slice(0, limit), next_cursor: reply.nextCursor || null };
  }
  async quota(input = {}) {
    const nowMs = input.nowMs ?? Date.now();
    const isRefresh = input.refresh === true;
    const isBackground = input.background === true;
    const policyPath = defaultPolicyPath(this.settings);
    const policy = loadRoutingPolicy(policyPath, {
      nowMs,
      forceReload: isRefresh,
      ...(!isBackground ? { reloadIntervalSeconds: 0 } : {})
    });
    const guardStateFile = defaultGuardStatePath(policyPath, this.settings);
    const guardCooldown = readGuardQuotaCooldown(guardStateFile, nowMs);
    let projectPolicy = { ...resolveProjectPolicy(policy, this.settings), ...(guardCooldown ? { guard_quota_cooldown: guardCooldown } : {}) };
    const cachePath = defaultQuotaCachePath(policyPath, this.settings);
    const indexPath = defaultTranscriptIndexPath(policyPath, this.settings);
    const fastCcMtimeMs = detectCcSwitchAccountsMtimeMs({ ccSwitchAccountsFile: input.cc_switch_accounts_file });
    const rawCached = (!isRefresh && !isBackground) ? readQuotaCache(cachePath, projectPolicy.cache_ttl_seconds, nowMs) : null;
    const ccChangedVsCache = Boolean(
      rawCached
      && fastCcMtimeMs !== null
      && rawCached.agy_health?.cc_switch_mtime_ms !== undefined
      && fastCcMtimeMs !== rawCached.agy_health.cc_switch_mtime_ms
    );
    const codexRefreshMs = (projectPolicy.agy_probe?.codex_probe_refresh_minutes ?? 60) * 60 * 1000;
    const cachedCodexAgeMs = rawCached?.codex_probed_at ? nowMs - Date.parse(rawCached.codex_probed_at) : 0;
    const codexProbeExpiredHourly = Boolean(rawCached?.codex_probed_at && Number.isFinite(cachedCodexAgeMs) && cachedCodexAgeMs >= codexRefreshMs);
    const cached = (ccChangedVsCache || codexProbeExpiredHourly) ? null : rawCached;

    if (cached) {
      const active = activeCodexTasks(this.settings);
      const codexPacing = recomputeCodexPacing(cached.codex_pacing || { available: false }, projectPolicy.pacing, nowMs);
      if (policy?.codex_sprint?.enabled) {
        reconcileCodexSprintState({ policyPath, policy: projectPolicy, codexPacing, nowMs });
        policy.codex_sprint = { ...projectPolicy.codex_sprint };
      }
      const route = decideRoute({
        policy,
        projectPolicy,
        projectScope: this.settings,
        codexPacing,
        agyUsage: cached.agy_usage || { available: false },
        agyExternal: cached.agy_external ?? null,
        agyHealth: cached.agy_health ?? null,
        activeCodexTasks: active,
        nowMs
      });
      return { ...route, project: this.settings.project, policy_path: policyPath, cached: true };
    }

    const release = takeQuotaRefreshClaim(cachePath, 30000, nowMs);
    if (!release) {
      if (isBackground) return { skipped: true, reason: 'refresh_in_flight' };
      if (!isRefresh) {
        await new Promise(r => setTimeout(r, 150));
        const shared = readQuotaCache(cachePath, projectPolicy.cache_ttl_seconds, Date.now()) || readStaleQuotaCache(cachePath, Date.now(), 86400);
        if (shared) {
          const active = activeCodexTasks(this.settings);
          const codexPacing = recomputeCodexPacing(shared.codex_pacing || { available: false }, projectPolicy.pacing, nowMs);
          if (policy?.codex_sprint?.enabled) {
            reconcileCodexSprintState({ policyPath, policy: projectPolicy, codexPacing, nowMs });
            policy.codex_sprint = { ...projectPolicy.codex_sprint };
          }
          const route = decideRoute({
            policy,
            projectPolicy,
            projectScope: this.settings,
            codexPacing,
            agyUsage: shared.agy_usage || { available: false },
            agyExternal: shared.agy_external ?? null,
            agyHealth: shared.agy_health ?? null,
            activeCodexTasks: active,
            nowMs
          });
          return { ...route, project: this.settings.project, policy_path: policyPath, cached: true, deduplicated_in_flight: true };
        }
      }
    }

    let codexPacing = null;
    let codexError = null;
    let agyUsage = null;
    let agyExternal = null;
    let agyHealth = null;
    try {
      const prev = readStaleQuotaCache(cachePath, nowMs, 86400);
      const sessionsDir = defaultCodexSessionsDir(this.settings, { codexSessionsDir: input.codex_sessions_dir });
      let codexProbedAt = prev?.codex_probed_at || null;
      const prevCodexMs = Date.parse(codexProbedAt || prev?.fetched_at || '');

      if (!isRefresh && sessionsDir && this.metadataCall === nativeMetadata) {
        const recentRollout = readLatestCodexRolloutRateLimits({
          codexSessionsDir: sessionsDir,
          maxAgeMs: isBackground ? 15 * 60 * 1000 : Math.max((projectPolicy.cache_ttl_seconds || 300) * 1000, 300 * 1000),
          nowMs
        });
        if (recentRollout) {
          const evalRollout = evaluateCodexPacing(recentRollout, projectPolicy.pacing, nowMs);
          if (shouldPreferRolloutOverStale(evalRollout, recentRollout.tsMs, prev?.codex_pacing, prevCodexMs)) {
            codexPacing = { ...evalRollout, source: 'codex_rollout_log', observed_at: recentRollout.observed_at };
          }
        }
      }

      if (!codexPacing && isBackground && prev?.codex_pacing?.available && Number.isFinite(prevCodexMs) && (nowMs - prevCodexMs < 15 * 60 * 1000)) {
        codexPacing = recomputeCodexPacing(prev.codex_pacing, projectPolicy.pacing, nowMs);
      }

      if (!codexPacing) {
        try {
          const reply = await this.metadataCall(this.settings, 'account/rateLimits/read', {});
          codexPacing = { ...evaluateCodexPacing(reply, projectPolicy.pacing, nowMs), source: 'app_server' };
          codexProbedAt = new Date(nowMs).toISOString();
        } catch (error) {
          codexError = error.message;
          const rolloutFallback = sessionsDir ? readLatestCodexRolloutRateLimits({ codexSessionsDir: sessionsDir, nowMs }) : null;
          const fromRollout = rolloutFallback ? evaluateCodexPacing(rolloutFallback, projectPolicy.pacing, nowMs) : null;
          const stale = prev?.codex_pacing || null;
          if (shouldPreferRolloutOverStale(fromRollout, rolloutFallback?.tsMs, stale, prevCodexMs)) {
            codexPacing = { ...fromRollout, source: 'codex_rollout_log', observed_at: rolloutFallback.observed_at, fallback_after_timeout: true };
          } else if (stale?.available) {
            codexPacing = { ...recomputeCodexPacing(stale, projectPolicy.pacing, nowMs), stale: true, source: 'stale_cache', fallback_after_timeout: true };
          } else {
            codexPacing = { available: false, reason: error.message };
          }
        }
      }

      agyUsage = scanAgyTranscriptUsage({ brainDir: input.brain_dir, indexPath, nowMs });

      let agyProbedAt = prev?.agy_probed_at || null;
      const prevAgyProbeMs = Date.parse(agyProbedAt || '');
      const ccSwitchMtimeMs = fastCcMtimeMs;
      const effectiveProbeHome = input.probe_home_dir || projectPolicy.agy_probe_home || undefined;
      const preKeyringMs = await detectAgyKeyringLastWrittenMsAsync({
        keyringLastWrittenMs: input.keyring_last_written_ms,
        probeHomeDir: effectiveProbeHome
      });
      const ccSwitchChanged = ccSwitchMtimeMs !== null
        && prev?.agy_health?.cc_switch_mtime_ms !== undefined
        && ccSwitchMtimeMs !== prev.agy_health.cc_switch_mtime_ms;
      const keyringChanged = preKeyringMs !== null
        && prev?.agy_health?.keyring_last_written_ms !== undefined
        && prev?.agy_health?.keyring_last_written_ms !== null
        && preKeyringMs !== prev.agy_health.keyring_last_written_ms;
      const authSignalChanged = ccSwitchChanged || keyringChanged;
      const normalProbeMs = (projectPolicy.agy_probe?.probe_interval_minutes ?? 10) * 60 * 1000;
      const authRetryMs = (projectPolicy.agy_probe?.auth_retry_interval_minutes ?? 30) * 60 * 1000;
      const probeIntervalMs = prev?.agy_health?.status === 'auth_required' ? authRetryMs : normalProbeMs;
      const anyBucketExpired = Boolean(
        prev?.agy_external?.buckets
        && Object.values(prev.agy_external.buckets).some(b => {
          const ms = b?.resets_at ? Date.parse(b.resets_at) : NaN;
          return Number.isFinite(ms) && ms > 0 && ms <= nowMs;
        })
      );
      if (!isRefresh && !authSignalChanged && !anyBucketExpired && Number.isFinite(prevAgyProbeMs) && (nowMs - prevAgyProbeMs < probeIntervalMs) && prev?.agy_external !== undefined) {
        agyExternal = prev.agy_external;
        agyHealth = prev.agy_health || null;
      } else {
        const probed = await probeAgyQuotaAsync(projectPolicy, {
          agyBin: input.agy_bin,
          probeHomeDir: effectiveProbeHome,
          retryDelaysMs: input.retry_delays_ms,
          interceptGraceMs: input.intercept_grace_ms,
          cachePath,
          nowMs
        });
        // Re-read keyring timestamp AFTER probe so our own hourly token refresh is recorded cleanly without double-probing next tick.
        const postKeyringMs = (await detectAgyKeyringLastWrittenMsAsync({
          keyringLastWrittenMs: input.keyring_last_written_ms,
          probeHomeDir: effectiveProbeHome
        })) ?? preKeyringMs;
        agyHealth = evaluateAgyProbeHealth({
          probed,
          prevHealth: prev?.agy_health || null,
          prevExternal: prev?.agy_external || null,
          prevProbedAt: prev?.agy_probed_at || prev?.fetched_at || null,
          ccSwitchMtimeMs,
          keyringLastWrittenMs: postKeyringMs,
          nowMs,
          modeScriptPath: path.resolve(__dirname, '..', 'scripts', 'Mode.ps1')
        });
        if (agyHealth.account_switched) {
          clearGuardQuotaCooldown(guardStateFile);
          projectPolicy = resolveProjectPolicy(policy, this.settings);
        }
        if (probed !== null) {
          if (probed.available) {
            agyExternal = probed;
          } else if (agyHealth.keep_recent_stale) {
            agyExternal = { ...prev.agy_external, stale: true, last_probe_error: probed.error || null };
          } else {
            agyExternal = { ...probed, available: false };
          }
          agyProbedAt = new Date(nowMs).toISOString();
        } else {
          agyExternal = null;
        }
      }

      const persistCodex = codexPacing?.available ? codexPacing : (prev?.codex_pacing?.available ? prev.codex_pacing : codexPacing);
      writeQuotaCache(cachePath, {
        codex_pacing: persistCodex,
        agy_usage: agyUsage,
        agy_external: agyExternal,
        agy_health: agyHealth,
        codex_probed_at: codexProbedAt,
        agy_probed_at: agyProbedAt,
        fetched_at: new Date(nowMs).toISOString()
      });
    } finally {
      release?.();
    }

    if (policy?.codex_sprint?.enabled) {
      reconcileCodexSprintState({ policyPath, policy: projectPolicy, codexPacing, nowMs });
      policy.codex_sprint = { ...projectPolicy.codex_sprint };
    }
    const active = activeCodexTasks(this.settings);
    const route = decideRoute({
      policy,
      projectPolicy,
      projectScope: this.settings,
      codexPacing,
      agyUsage,
      agyExternal,
      agyHealth,
      activeCodexTasks: active,
      nowMs
    });
    return {
      ...route,
      project: this.settings.project,
      policy_path: policyPath,
      cached: false,
      ...(codexError ? { codex_query_error: codexError } : {})
    };
  }
  async run(input, signal) {
    executionSandbox(input, this.settings); // Reject before native metadata lookup or task admission.
    let args = { ...input };
    let resumption;
    if (input.topic_id) {
      if (typeof input.topic_id !== 'string' || !/^[a-f0-9]{24}$/.test(input.topic_id)) throw new Error('Invalid topic_id');
      const latest = this.listIndex().find(job => job.topic_id === input.topic_id);
      if (!latest) throw new Error('Unknown topic_id; omit it for a new matter');
      if (!terminal.has(latest.status)) throw new Error(`This matter is still running: ${latest.job_id}; continue normal chat, do not resubmit or poll`);
      if (input.session_id && input.session_id !== latest.thread_id) throw new Error('topic_id and selected session disagree');
      args = { ...args, ...(latest.thread_id ? { session_id: latest.thread_id } : {}), cwd: input.cwd || latest.cwd, sandbox: input.sandbox || 'danger-full-access' };
    }
    input = args;
    if (input.session_id) {
      let session = this.knownSessions().find(item => item.session_id === input.session_id);
      if (!session) {
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.session_id)) throw new Error('Invalid Codex session_id; use codex_sessions');
        const reply = await this.metadataCall(this.settings, 'thread/read', { threadId: input.session_id, includeTurns: false });
        const thread = reply.thread;
        if (!thread || thread.id !== input.session_id || !thread.cwd || !withinProjectOrWorktree(this.settings.project, fs.realpathSync(thread.cwd))) throw new Error('Selected native session is outside the configured project');
        if (thread.status?.type === 'active') throw new Error('Selected native session is active; do not start a concurrent turn');
        resumption = thread;
        session = { cwd: fs.realpathSync(thread.cwd), sandbox: input.sandbox || 'danger-full-access' };
      }
      if (input.cwd && fs.realpathSync(input.cwd) !== session.cwd) throw new Error('Selected session belongs to a different cwd');
      args = { ...input, cwd: session.cwd, sandbox: input.sandbox || 'danger-full-access', ...(session.job_id ? { parent_job_id: session.job_id } : {}) };
    }
    if (signal?.aborted) throw new Error('Request cancelled; no task submitted');
    const job = this.start(args, resumption);
    return input.wait === true ? this.wait(job.job_id, signal) : job;
  }
  wait(id, signal) {
    // Only filesystem events and a single deadline: no model turns or status-tool polling.
    const initial = this.get(id);
    if (terminal.has(initial.status)) return Promise.resolve(this.receipt(id));
    return new Promise((resolve, reject) => {
      let watcher, timer, debounceTimer, settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; watcher?.close(); clearTimeout(timer); clearTimeout(debounceTimer); signal?.removeEventListener('abort', abort);
        error ? reject(error) : resolve(value);
      };
      const abort = () => finish(new Error(`Wait cancelled; task ${id} remains independent. Recover its receipt with codex_wait; do not resubmit.`));
      const check = () => {
        try { if (terminal.has(this.get(id).status)) finish(null, this.receipt(id)); }
        catch (error) { if (error.code !== 'ENOENT') finish(error); }
      };
      try {
        if (signal?.aborted) { abort(); return; }
        signal?.addEventListener('abort', abort, { once: true });
        watcher = fs.watch(path.dirname(this.jobPath(id)), (_event, name) => {
          if (name) {
            if (['job.json', 'receipt.json', 'worker-error.txt'].includes(String(name))) check();
          } else if (!debounceTimer) {
            debounceTimer = setTimeout(() => { debounceTimer = null; check(); }, 50);
          }
        });
        watcher.on('error', error => finish(error));
        if (initial.timeout_seconds > 0) {
          const deadline = Date.now() + Math.max(30000, initial.timeout_seconds * 1000 + 30000 - (Date.now() - Date.parse(initial.created_at)));
          const schedule = () => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return finish(null, { ...this.receipt(id), wait_ended: true, next: 'Do not resubmit or schedule polling. Use codex_wait with this job_id to recover the same task.' });
            timer = setTimeout(schedule, Math.min(maxTimerMs, remaining));
          };
          schedule();
        }
        check(); // Close the read/watch race without a polling loop.
      } catch (error) { finish(error); }
    });
  }
  cancel(id) {
    const job = this.get(id);
    if (terminal.has(job.status)) return this.summary(job);
    if (job.status === 'orphaned') throw new Error('Orphaned child requires manual process-identity inspection; no arbitrary PID termination');
    fs.writeFileSync(path.join(path.dirname(this.jobPath(id)), 'cancel'), stamp(), 'utf8');
    return { job_id: id, status: 'cancel_requested', next: 'Use codex_wait once only if cancellation confirmation is needed; no polling. Cancellation does not undo file edits.' };
  }
  _replayWalFile(walPath, startOffset = 0, targetMap = this._indexState.jobs, onlyIfNewer = false) {
    if (!fs.existsSync(walPath)) return { nextOffset: 0, size: 0 };
    const fd = fs.openSync(walPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const offset = Math.max(0, Math.min(startOffset, size));
      if (size <= offset) return { nextOffset: offset, size };
      const buf = Buffer.alloc(size - offset);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline < 0) return { nextOffset: offset, size };
      const text = slice.subarray(0, lastNewline).toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          if (!entry || typeof entry !== 'object' || !/^[a-f0-9]{24}$/.test(entry.job_id || '')) continue;
          if (onlyIfNewer) {
            const prev = targetMap.get(entry.job_id);
            if (prev && (prev.mtime_ms ?? 0) > (entry.mtime_ms ?? 0)) continue;
          }
          targetMap.set(entry.job_id, entry);
        } catch { /* Ignore partial/corrupted trailing WAL line safely. */ }
      }
      return { nextOffset: offset + lastNewline + 1, size };
    } finally {
      fs.closeSync(fd);
    }
  }
  _loadSnapshot() {
    const state = this._indexState;
    let snapStat = null;
    try { snapStat = fs.statSync(this.indexFile); } catch {}
    if (!snapStat) {
      if (!state.loaded) { state.jobs = new Map(); state.loaded = true; }
      state.snapMtimeMs = null; state.snapSize = null;
      return { snapshotMissing: true };
    }
    const changed = !state.loaded || state.snapMtimeMs !== snapStat.mtimeMs || state.snapSize !== snapStat.size;
    if (!changed) return { snapshotMissing: false };
    try {
      const doc = read(this.indexFile);
      if (!doc || doc.schema !== INDEX_SCHEMA || !doc.jobs || typeof doc.jobs !== 'object' || Array.isArray(doc.jobs)) {
        throw new Error('Invalid index schema');
      }
      state.jobs = new Map(Object.entries(doc.jobs).filter(([id, v]) => /^[a-f0-9]{24}$/.test(id) && v && typeof v === 'object'));
      state.loaded = true;
      state.snapMtimeMs = snapStat.mtimeMs;
      state.snapSize = snapStat.size;
      state.walOffset = 0;
      return { snapshotMissing: false };
    } catch {
      state.jobs = new Map();
      state.loaded = true;
      state.snapMtimeMs = null;
      state.snapSize = null;
      state.walOffset = 0;
      return { snapshotMissing: true };
    }
  }
  _compactIndex(diskIds) {
    let release = null;
    try { release = takeFileClaim(path.join(this.settings.data, 'jobs-index.compact.claim')); } catch { return; }
    if (!release) return;
    try {
      // Rotate live WAL into compacting WAL first so concurrent O(1) appends start a fresh WAL without losing updates.
      if (fs.existsSync(this.indexWalFile) && !fs.existsSync(this.indexCompactingWalFile)) {
        let rotated = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try { fs.renameSync(this.indexWalFile, this.indexCompactingWalFile); rotated = true; break; }
          catch (error) {
            if (error.code === 'ENOENT') { rotated = true; break; }
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 2) break;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
        if (!rotated && fs.existsSync(this.indexWalFile)) return;
      }
      const merged = new Map();
      try {
        const doc = read(this.indexFile);
        if (doc?.schema === INDEX_SCHEMA && doc.jobs && typeof doc.jobs === 'object') {
          for (const [id, entry] of Object.entries(doc.jobs)) if (diskIds.has(id)) merged.set(id, entry);
        }
      } catch {}
      if (fs.existsSync(this.indexCompactingWalFile)) this._replayWalFile(this.indexCompactingWalFile, 0, merged, true);
      for (const [id, entry] of this._indexState.jobs) {
        if (!diskIds.has(id)) continue;
        const prev = merged.get(id);
        if (!prev || (entry.mtime_ms ?? 0) >= (prev.mtime_ms ?? 0)) merged.set(id, entry);
      }
      save(this.indexFile, { schema: INDEX_SCHEMA, updated_at: stamp(), jobs: Object.fromEntries(merged) }, { compact: true });
      try { fs.unlinkSync(this.indexCompactingWalFile); } catch {}
      try {
        const st = fs.statSync(this.indexFile);
        this._indexState.snapMtimeMs = st.mtimeMs;
        this._indexState.snapSize = st.size;
      } catch {}
      this._indexState.jobs = merged;
      this._indexState.walOffset = 0;
    } catch { /* Read-only directory or transient I/O error: keep in-memory index serving cleanly. */ }
    finally { try { release(); } catch {} }
  }
  listIndex({ verifyAll = false } = {}) {
    if (!fs.existsSync(this.jobs)) {
      this._indexState.jobs = new Map();
      this._indexState.loaded = true;
      return [];
    }
    const state = this._indexState;
    const { snapshotMissing } = this._loadSnapshot();
    if (fs.existsSync(this.indexCompactingWalFile)) this._replayWalFile(this.indexCompactingWalFile, 0, state.jobs, true);
    let walSize = 0;
    if (fs.existsSync(this.indexWalFile)) {
      let walStat = null;
      try { walStat = fs.statSync(this.indexWalFile); } catch {}
      if (walStat) {
        if (walStat.size < state.walOffset) {
          this._loadSnapshot();
          state.walOffset = 0;
        }
        const replayed = this._replayWalFile(this.indexWalFile, state.walOffset, state.jobs, false);
        state.walOffset = replayed.nextOffset;
        walSize = replayed.size;
      }
    } else {
      state.walOffset = 0;
    }

    const diskIds = new Set(fs.readdirSync(this.jobs).filter(id => /^[a-f0-9]{24}$/.test(id)));
    let dirty = false;
    for (const id of [...state.jobs.keys()]) {
      if (!diskIds.has(id)) { state.jobs.delete(id); dirty = true; }
    }

    // Active leases always force liveness/crash verification (crucial after sudden reboot/power loss).
    const leaseIds = new Set();
    try {
      if (fs.existsSync(this.lock) && fs.statSync(this.lock).isDirectory()) {
        for (const name of fs.readdirSync(this.lock)) {
          if (/^[a-f0-9]{24}\.json$/.test(name)) leaseIds.add(name.slice(0, -5));
        }
      }
    } catch {}

    const nowMs = Date.now();
    for (const id of diskIds) {
      const existing = state.jobs.get(id);
      const hasLease = leaseIds.has(id);
      const mustInspect = verifyAll || !existing || existing.needs_repair || !terminal.has(existing.status) || hasLease;
      let shouldRead = mustInspect;
      let st = null;
      const file = this.jobPath(id);
      if (!shouldRead && existing.created_at) {
        const createdMs = Date.parse(existing.created_at);
        if (Number.isFinite(createdMs) && Math.abs(nowMs - createdMs) < INDEX_RECENT_WINDOW_MS) {
          try {
            st = fs.statSync(file);
            if (Math.floor(st.mtimeMs) !== existing.mtime_ms || st.size !== existing.size) shouldRead = true;
          } catch (error) {
            if (error.code === 'ENOENT') { state.jobs.delete(id); dirty = true; continue; }
          }
        }
      }
      if (!shouldRead) continue;
      if (!fs.existsSync(file)) {
        if (existing) { state.jobs.delete(id); dirty = true; }
        continue;
      }
      let job;
      try {
        if ((existing && (existing.needs_repair || !terminal.has(existing.status))) || hasLease) {
          job = this.get(id);
        } else {
          job = read(file);
          if (jobNeedsRepair(job)) job = this.get(id);
        }
        st = fs.statSync(file);
      } catch (error) {
        if (error.code === 'ENOENT' || error.message === 'Unknown job_id') {
          if (existing) { state.jobs.delete(id); dirty = true; }
          continue;
        }
        throw error;
      }
      const next = jobIndexEntry(job, st);
      if (indexEntryChanged(existing, next)) dirty = true;
      state.jobs.set(id, next);
    }

    if (snapshotMissing || dirty || walSize >= INDEX_WAL_COMPACT_BYTES) {
      this._compactIndex(diskIds);
    }
    return [...state.jobs.values()].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  }
  rebuildIndex() {
    this._indexState = { loaded: false, snapMtimeMs: null, snapSize: null, walOffset: 0, jobs: new Map() };
    return this.listIndex({ verifyAll: true });
  }
  listRaw() {
    const entries = this.listIndex();
    const jobs = [];
    for (const entry of entries) {
      const file = this.jobPath(entry.job_id);
      try { jobs.push(read(file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return jobs;
  }
  list(limit = 20, _cwd, activeOnly = false) {
    const entries = this.listIndex();
    const filtered = activeOnly ? entries.filter(job => !terminal.has(job.status)) : entries.slice(0, limit);
    const sharedCtx = filtered.length > 1 ? notificationServiceContext(this.settings.data) : null;
    const result = [];
    for (const entry of filtered) {
      try { result.push(this.summary(this.get(entry.job_id), sharedCtx)); }
      catch (error) { if (error.code !== 'ENOENT' && error.message !== 'Unknown job_id') throw error; }
    }
    return result;
  }
}

function recordEvidence(items, attempt, item, current = false) {
  if (!item?.id || !((item.type === 'command_execution' && item.exit_code === 0) || (['mcp_tool_call', 'file_change'].includes(item.type) && item.status === 'completed'))) return;
  const value = { command: item.command || '', output: String(item.aggregated_output || ''), explicit: false };
  items.set(`attempt:${attempt}:${item.id}`, value);
  if (current) items.set(item.id, { ...value, explicit: true });
}
function recordBackgroundEvidence(items, result) {
  if (!result.reason && !result.error && result.exit_code === 0 && typeof result.output_tail === 'string') items.set(`bg:${result.id}`, { output: result.output_tail, explicit: false });
}
function recordObservedChangedFiles(changedFiles, item) {
  if (!changedFiles || item?.type !== 'file_change') return;
  if (typeof item.path === 'string') changedFiles.add(item.path);
  if (typeof item.file_path === 'string') changedFiles.add(item.file_path);
  if (Array.isArray(item.changes)) {
    for (const ch of item.changes) {
      if (typeof ch?.path === 'string') changedFiles.add(ch.path);
    }
  }
}
async function restoreExecutionEvidence(file, items, changedFiles = null) {
  const eventFile = path.join(path.dirname(file), 'events.jsonl');
  if (!fs.existsSync(eventFile)) return;
  let stage = null, attempt = 0;
  const lines = readline.createInterface({ input: fs.createReadStream(eventFile, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'bridge.attempt') { stage = event.stage; attempt = event.attempt; }
    else if (event.type === 'bridge.review.approved') stage = 'execute';
    else if (stage === 'execute' && event.type === 'item.completed') {
      recordEvidence(items, attempt, event.item);
      recordObservedChangedFiles(changedFiles, event.item);
    }
    else if (stage === 'execute' && event.type === 'bridge.background.completed' && !event.reason && !event.error && event.exit_code === 0) {
      try {
        const owned = await backgroundTask.inspect(file, event.id, { verifyProcess: false });
        if (owned.status?.exit_code !== 0 || owned.status.error) continue;
        const fd = fs.openSync(owned.log, 'r');
        try { const size = fs.fstatSync(fd).size, bytes = Buffer.alloc(Math.min(size, 8000)); fs.readSync(fd, bytes, 0, bytes.length, Math.max(0, size - bytes.length)); recordBackgroundEvidence(items, { id: event.id, exit_code: 0, output_tail: bytes.toString('utf8') }); } finally { fs.closeSync(fd); }
      } catch { /* Unverifiable background evidence must not be accepted. */ }
    }
  }
}
async function worker(file, clock = { now: () => Date.now(), wait: capacityDelay }) {
  let job = read(file);
  if (terminal.has(job.status)) return;
  const accounting = startUsage(job);
  const freshThreads = new Set();
  const dir = path.dirname(file), broker = new Broker(job.settings);
  let events = fs.openSync(path.join(dir, 'events.jsonl'), 'a'), stderr = fs.openSync(path.join(dir, 'stderr.log'), 'a');
  let stopReason, finalChanges = null, terminationRequested = false;
  const update = changes => {
    if (finalChanges) { finalChanges = { ...finalChanges, ...changes }; job = { ...job, ...changes }; }
    else job = changeJob(file, current => ({ ...current, ...changes }));
  };
  // Publish one complete terminal state, including counters/report/handoff. A waiter
  // must never observe completed in the gap before a third-failure takeover.
  const finish = changes => { finalChanges = { ...finalChanges, ...changes }; job = { ...job, ...changes }; };
  const notify = (key, kind, detail) => {
    try { publishNotification(file, job, key, kind, detail); }
    catch (error) {
      update({ notification_error: error.message });
      if (stderr !== null) { try { fs.writeSync(stderr, 'notification persistence: ' + error.message + '\n'); } catch {} }
    }
  };
  let naming = null;
  let appServerDegraded = false;
  const metaCall = (s, m, p) => {
    if (clock.metadataCall) return clock.metadataCall(s, m, p);
    if (clock.appServerClient && !appServerDegraded) {
      return clock.appServerClient.request(m, p).catch(error => {
        if (error?.rpcCode === -32601 || !clock.appServerClient.isRunning()) {
          appServerDegraded = true;
          return nativeMetadata(s, m, p, { skipWarmRunner: true });
        }
        throw error;
      });
    }
    return nativeMetadata(s, m, p, { skipWarmRunner: appServerDegraded });
  };
  const updateTitle = () => {
    if (naming || !job.thread_id || job.resumed_session || ['set', 'preserved'].includes(job.chat_title?.status)) return;
    naming = syncTaskTitle(job, metaCall).then(chat_title => update({ chat_title }), error => update({ chat_title: { status: 'failed', name: taskTitle(job), error: error.message } }));
  };
  const configurationFailure = reason => finish({ status: 'blocked', configuration_error: { kind: 'model_configuration', reason }, error: reason, handoff: null, execution_state: 'model_not_started', verification_state: 'not_run', ended_at: stamp() });
  let executionUsed = job.execution_used_ms || 0;
  const evidenceItems = new Map();
  const observedChangedFiles = new Set();
  const collectBackground = async rawId => {
    if (!job.thread_id) throw new Error('Controlled background wait requires the original thread ID');
    const resolved = backgroundTask.resolveControlledId(file, rawId);
    const id = resolved.id;
    if (resolved.recovered) {
      fs.writeSync(events, JSON.stringify({ type: 'bridge.background.id_recovered', raw_id: resolved.raw_id, recovered_id: id, thread_id: job.thread_id, at: stamp() }) + '\n');
    }
    const previousWait = job.background_wait?.id === id ? job.background_wait : null;
    update({ status: 'waiting_background', child_pid: null, execution_state: 'waiting_background', verification_state: 'pending', execution_used_ms: executionUsed, background_wait: previousWait || { id, started_at: stamp() } });
    fs.writeSync(events, JSON.stringify({ type: 'bridge.background.wait', id, thread_id: job.thread_id, at: stamp() }) + '\n');
    const activationStarted = Date.now();
    if (fs.existsSync(path.join(dir, 'cancel')) || (job.timeout_seconds > 0 && executionUsed >= job.timeout_seconds * 1000)) {
      stopReason = fs.existsSync(path.join(dir, 'cancel')) ? 'cancelled' : 'timed_out';
      finish({ status: stopReason, termination: { requested: false, reason: 'Command was not started' }, ended_at: stamp() }); return false;
    }
    const activated = await backgroundTask.activate(file, id);
    executionUsed += Date.now() - activationStarted;
    const result = await backgroundTask.wait(file, id, { activated, timeoutMs: job.timeout_seconds > 0 ? Math.max(0, job.timeout_seconds * 1000 - executionUsed) : null,
      ...(clock.backgroundIntervalMs !== undefined ? { intervalMs: clock.backgroundIntervalMs } : {}),
      onCheck: check => {
        fs.writeSync(events, JSON.stringify({ type: 'bridge.background.check', ...check }) + '\n');
        const snapshot = { ...job.background_wait, last_checked_at: check.at, process_alive: check.process_alive, observation_error: check.observation_error || null };
        snapshot.consecutive_observation_failures = check.observation_error ? (snapshot.consecutive_observation_failures || 0) + 1 : 0;
        const alert = snapshot.consecutive_observation_failures === 2;
        if (alert) { snapshot.monitoring_alert_at = check.at; snapshot.monitoring_alert_sequence = (snapshot.monitoring_alert_sequence || 0) + 1; }
        update({ background_wait: snapshot });
        if (alert) notify(`monitoring-alert-${id}-${snapshot.monitoring_alert_sequence}`, 'monitoring_alert', '后台命令监督暂时异常，原命令保留并继续本地观察；未确认业务进展或完成。' + check.observation_error);
      } });
    executionUsed += result.elapsed_ms;
    const unconfirmed = result.termination?.observation_error || result.termination?.child?.observation_error || result.termination?.unconfirmed_child;
    if (unconfirmed) notify(`monitoring-unconfirmed-${id}`, 'monitoring_alert', '后台命令终止时无法确认进程归属或退出状态，未确认业务进展或完成。' + unconfirmed);
    fs.writeSync(events, JSON.stringify({ type: 'bridge.background.completed', ...result, output_tail: undefined, at: stamp(), thread_id: job.thread_id }) + '\n');
    update({ background_result: result, background_wait: null, execution_used_ms: executionUsed });
    recordBackgroundEvidence(evidenceItems, result);
    if (result.reason) { stopReason = result.reason; finish({ status: stopReason, termination: result.termination, execution_state: stopReason, verification_state: 'pending', ended_at: stamp() }); return false; }
    backgroundTask.release(file, id);
    update({ status: 'running', execution_state: 'background_collected' });
    return true;
  };
  let policySettings;
  try {
    policySettings = liveReviewSettings(job.settings);
    const keepSprintTier = Boolean(job.codex_sprint?.active === true && ['default', 'fast'].includes(job.settings?.service_tier));
    update({ settings: { ...job.settings, service_tier: keepSprintTier ? job.settings.service_tier : 'default', normal_mode_models: policySettings.normal_mode_models, review_only_models: policySettings.review_only_models } });
    const policyPath = defaultPolicyPath(policySettings);
    const baseSettingsForSprint = {
      ...policySettings,
      execution_models: policySettings.execution_models || job.settings?.execution_models,
      models_cache_file: Object.hasOwn(policySettings, 'models_cache_file') ? policySettings.models_cache_file : job.settings?.models_cache_file,
      model_aliases: policySettings.model_aliases || job.settings?.model_aliases,
      review_models: policySettings.review_models || job.settings?.review_models,
      review_only_models: policySettings.review_only_models || job.settings?.review_only_models,
      default_model: policySettings.default_model || job.settings?.default_model || null,
      routing_config_file: policyPath || job.settings?.routing_config_file || policySettings.routing_config_file
    };
    const MAX_SPRINT_REVIEW_INTERRUPTS = 2;
    let sprintReviewInterrupts = 0;
    let suppressNextResumedNotice = false;
    const evaluateLiveSprint = (nowMs = Date.now()) => {
      if (!policyPath || !fs.existsSync(policyPath)) return null;
      try {
        const rawPolicy = loadRoutingPolicy(policyPath, { reloadIntervalSeconds: 0, nowMs });
        if (!rawPolicy?.codex_sprint?.enabled && job.codex_sprint?.active !== true) return null;
        const effProjPolicy = resolveProjectPolicy(rawPolicy, baseSettingsForSprint);
        const quotaSnap = resolveSharedQuotaSnapshot(baseSettingsForSprint, effProjPolicy, { policyPath, nowMs });
        return quotaSnap.codexSprint || reconcileCodexSprintState({ policyPath, policy: effProjPolicy, codexPacing: quotaSnap.codexPacing, nowMs });
      } catch {
        return null;
      }
    };
    const isValidRegularExecModel = m => {
      if (!m || policySettings.review_only_models?.includes(m)) return false;
      if (baseSettingsForSprint.execution_models && !Object.values(baseSettingsForSprint.execution_models).includes(m)) return false;
      if (baseSettingsForSprint.models_cache_file) {
        try { assertAvailable(baseSettingsForSprint, m); } catch { return false; }
      }
      return true;
    };
    const syncJobSprintForNextTurn = (trigger = 'attempt_start', nowMs = Date.now()) => {
      const live = evaluateLiveSprint(nowMs);
      if (!live) return false;
      const wasActive = job.codex_sprint?.active === true;
      const nowActive = live.active === true;
      if (!wasActive && !nowActive) return false;

      const baseline = job.sprint_baseline || {
        execution_route: job.execution_route ? { ...job.execution_route } : null,
        model: job.execution_route?.model || job.settings?.model || null,
        default_model: baseSettingsForSprint.default_model || null,
        reasoning_effort: (job.codex_sprint?.active === true && job.codex_sprint?.effort_source !== 'explicit')
          ? 'medium'
          : (job.settings?.reasoning_effort || 'medium'),
        explicit_model: job.execution_route?.source === 'compatible_model_parameter',
        explicit_effort: job.codex_sprint?.effort_source === 'explicit',
        is_continuation: Boolean(job.parent_job_id || job.resumed_session || job.context_review)
      };
      const nowIso = new Date(nowMs).toISOString();

      // Case 1: ON -> OFF (reset / exhausted / TTL expired / manual off)
      if (wasActive && !nowActive) {
        let targetRoute = baseline?.execution_route ? { ...baseline.execution_route } : { ...(job.execution_route || {}) };
        delete targetRoute.sprint_override;
        if (!job.review_only && !isValidRegularExecModel(targetRoute.model)) {
          const tierOrder = [targetRoute.tier, 'standard', 'complex', 'simple'];
          let fallbackModel = null;
          let fallbackTier = null;
          for (const tKey of tierOrder) {
            const cand = tKey ? baseSettingsForSprint.execution_models?.[tKey] : null;
            if (cand && isValidRegularExecModel(cand)) {
              fallbackModel = cand;
              fallbackTier = tKey;
              break;
            }
          }
          if (!fallbackModel) {
            for (const cand of [baseSettingsForSprint.default_model, baseline?.default_model, baseSettingsForSprint.model]) {
              if (cand && isValidRegularExecModel(cand)) {
                fallbackModel = cand;
                break;
              }
            }
          }
          if (fallbackModel) {
            targetRoute = { model: fallbackModel, tier: fallbackTier, source: 'sprint_downgrade_fallback' };
          }
        }
        const prevModel = job.settings?.model || null;
        const hasExplicitEffort = Boolean(baseline?.explicit_effort || job.codex_sprint?.effort_source === 'explicit');
        const downgradedModelChanged = Boolean(targetRoute.model && prevModel && targetRoute.model !== prevModel);
        let nextEffort = hasExplicitEffort
          ? (baseline?.explicit_effort ? baseline.reasoning_effort : (job.settings?.reasoning_effort || 'medium'))
          : (baseline?.reasoning_effort || 'medium');
        if (!hasExplicitEffort || downgradedModelChanged) {
          const effModels = [];
          if (!job.review_only && targetRoute.model) effModels.push(targetRoute.model);
          if (job.stage === 'review' && job.review_route?.model) effModels.push(job.review_route.model);
          if (effModels.length) {
            try { nextEffort = clampEffortForModels(baseSettingsForSprint, effModels, nextEffort); } catch {}
          }
        }
        const prevTier = job.settings?.service_tier || 'default';
        const prevEffort = job.settings?.reasoning_effort || 'medium';
        const nextSettings = { ...job.settings };
        delete nextSettings.sprint_allow_review_only_execution;
        nextSettings.service_tier = 'default';
        if (targetRoute.model) nextSettings.model = targetRoute.model;
        nextSettings.reasoning_effort = nextEffort;
        const transitionReason = live.disable_reason || live.auto_disabled_reason || 'manual_off';
        update({
          ...(job.sprint_baseline ? {} : { sprint_baseline: baseline }),
          execution_route: targetRoute,
          settings: nextSettings,
          codex_sprint: {
            ...(job.codex_sprint || {}),
            active: false,
            effective_service_tier: 'default',
            slowdown_active: false,
            transitioned_at: nowIso,
            transition_trigger: trigger,
            transition_reason: transitionReason
          }
        });
        fs.writeSync(events, JSON.stringify({
          type: 'bridge.sprint.transition',
          direction: 'downgrade',
          trigger,
          stage: job.stage,
          reason: transitionReason,
          from_model: prevModel,
          to_model: nextSettings.model,
          from_tier: prevTier,
          to_tier: 'default',
          from_effort: prevEffort,
          to_effort: nextEffort,
          at: nowIso
        }) + '\n');
        return true;
      }

      // Case 2: OFF -> ON (sprint opened while job is queued/running)
      if (!wasActive && nowActive) {
        const executeNotStarted = job.stage === 'review' || (job.stage === 'execute' && (job.attempts?.length || 0) === 0);
        const isCont = Boolean(baseline?.is_continuation || job.parent_job_id || job.resumed_session || job.context_review);
        const isExplicitModel = Boolean(baseline?.explicit_model || job.execution_route?.source === 'compatible_model_parameter');
        const canSwitchModel = Boolean(!job.review_only && !isCont && !isExplicitModel && executeNotStarted);
        const hasExplicitEffort = Boolean(baseline?.explicit_effort || job.codex_sprint?.effort_source === 'explicit');
        const explicitEffortTarget = baseline?.explicit_effort ? baseline.reasoning_effort : (job.settings?.reasoning_effort || 'medium');
        let nextRoute = { ...(job.execution_route || {}) };
        if (canSwitchModel) {
          const candidateModel = resolveSprintModel(baseSettingsForSprint, live);
          const candidateIsReviewOnly = Boolean(candidateModel && policySettings.review_only_models?.includes(candidateModel));
          const fallbackExecModel = [
            baseSettingsForSprint.execution_models?.expert,
            baseSettingsForSprint.execution_models?.complex,
            baseSettingsForSprint.execution_models?.standard,
            baseSettingsForSprint.execution_models?.simple,
            nextRoute.model
          ].find(m => m && !policySettings.review_only_models?.includes(m)) || nextRoute.model;
          const resolvedModel = (candidateIsReviewOnly && !live.allow_review_only_model)
            ? fallbackExecModel
            : (candidateModel || nextRoute.model);
          let modelCompatible = Boolean(resolvedModel && resolvedModel !== nextRoute.model);
          if (modelCompatible && baseSettingsForSprint.models_cache_file) {
            try { assertAvailable(baseSettingsForSprint, resolvedModel); } catch { modelCompatible = false; }
            if (modelCompatible && hasExplicitEffort) {
              try { assertEffortSupported(baseSettingsForSprint, resolvedModel, explicitEffortTarget); } catch { modelCompatible = false; }
            }
          }
          if (modelCompatible) {
            nextRoute = { ...nextRoute, model: resolvedModel, sprint_override: true };
          }
        }
        const sprintAllowReviewOnly = Boolean(
          live.allow_review_only_model
          && policySettings.review_only_models?.includes(nextRoute.model)
        );
        let nextEffort = hasExplicitEffort
          ? explicitEffortTarget
          : (live.reasoning_effort || 'max');
        const effModels = [];
        if (!job.review_only && nextRoute.model) effModels.push(nextRoute.model);
        if (job.stage === 'review' && job.review_route?.model) effModels.push(job.review_route.model);
        if (effModels.length) {
          try { nextEffort = clampEffortForModels(baseSettingsForSprint, effModels, nextEffort); } catch {}
        }
        const nextTier = live.effective_service_tier === 'fast' ? 'fast' : 'default';
        const prevModel = job.settings?.model || null;
        const prevTier = job.settings?.service_tier || 'default';
        const prevEffort = job.settings?.reasoning_effort || 'medium';
        const nextSettings = {
          ...job.settings,
          model: nextRoute.model || prevModel,
          reasoning_effort: nextEffort,
          service_tier: nextTier,
          ...(sprintAllowReviewOnly ? { sprint_allow_review_only_execution: true } : {})
        };
        if (!sprintAllowReviewOnly) delete nextSettings.sprint_allow_review_only_execution;
        const upgradedMidJob = Boolean(prevModel !== nextSettings.model || prevTier !== nextTier || prevEffort !== nextEffort);
        update({
          ...(job.sprint_baseline ? {} : { sprint_baseline: baseline }),
          execution_route: nextRoute,
          settings: nextSettings,
          codex_sprint: {
            active: true,
            model: live.model || null,
            resolved_model: nextSettings.model,
            reasoning_effort: nextEffort,
            effort_source: hasExplicitEffort ? 'explicit' : 'sprint',
            effective_service_tier: nextTier,
            slowdown_active: Boolean(live.slowdown_active),
            slowdown_remaining_percent: live.slowdown_remaining_percent,
            allow_review_only_model: live.allow_review_only_model,
            override_locked_agy: live.override_locked_agy,
            enabled_at: live.enabled_at,
            expires_at: live.expires_at,
            upgraded_mid_job: upgradedMidJob,
            transitioned_at: nowIso,
            transition_trigger: trigger
          }
        });
        fs.writeSync(events, JSON.stringify({
          type: 'bridge.sprint.transition',
          direction: 'upgrade',
          trigger,
          stage: job.stage,
          from_model: prevModel,
          to_model: nextSettings.model,
          from_tier: prevTier,
          to_tier: nextTier,
          from_effort: prevEffort,
          to_effort: nextEffort,
          at: nowIso
        }) + '\n');
        return true;
      }

      // Case 3: ON -> ON (slowdown tier adjust across 80% threshold)
      const targetTier = live.effective_service_tier === 'fast' ? 'fast' : 'default';
      const tierChanged = (
        job.settings?.service_tier !== targetTier
        || job.codex_sprint?.effective_service_tier !== targetTier
        || Boolean(job.codex_sprint?.slowdown_active) !== Boolean(live.slowdown_active)
      );
      if (tierChanged) {
        const prevTier = job.settings?.service_tier || 'default';
        update({
          settings: { ...job.settings, service_tier: targetTier },
          codex_sprint: {
            ...job.codex_sprint,
            effective_service_tier: targetTier,
            slowdown_active: Boolean(live.slowdown_active),
            transitioned_at: nowIso,
            transition_trigger: trigger
          }
        });
        fs.writeSync(events, JSON.stringify({
          type: 'bridge.sprint.transition',
          direction: 'tier_adjust',
          trigger,
          stage: job.stage,
          from_tier: prevTier,
          to_tier: targetTier,
          slowdown_active: Boolean(live.slowdown_active),
          at: nowIso
        }) + '\n');
        return true;
      }
      return false;
    };
    if (job.stage === 'review' && !job.review_route) update({ review_route: reviewRoute(job, policySettings) });
    validateJobModels(job, policySettings);
    const history = broker.listIndex()
      .filter(j => j.job_id !== job.job_id && (j.topic_id === job.topic_id || (job.thread_id && j.thread_id === job.thread_id)))
      .map(j => broker.get(j.job_id));
    const resetRef = job.loop_reset?.refusal_job_id || job.plan_decision?.refusal_job_id;
    const humanReset = history.some(j => j.job_id === resetRef && j.handoff?.blocker_type === 'human_takeover') &&
      job.request_context?.followups?.some(f => f.job_id === job.job_id && f.text?.trim());
    if (humanReset) update({ loop_reset: { human_reply_job_id: job.job_id, refusal_job_id: resetRef } });
    const priorGuard = loopState(humanReset ? [...history, job] : history);
    update({ loop_guard: priorGuard });
    if (priorGuard.trigger) {
      const handoff = takeover(priorGuard);
      fs.writeFileSync(path.join(dir, 'result.txt'), '[CODEX_NEEDS_INPUT]\n' + JSON.stringify(handoff), 'utf8');
      finish({ status: 'needs_input', stage: 'human_held', loop_guard: priorGuard, handoff, ended_at: stamp() });
      return;
    }
    // A continuation keeps the real session context rather than buying another
    // independent review turn. Upgrade queued legacy admissions in the worker too.
    const inheritedReview = contextReview(job, history);
    if (inheritedReview && job.stage === 'review' && job.plan_review?.status === 'pending') {
      update({ context_review: inheritedReview, stage: 'execute' });
      update({ plan_review: { status: 'context', plan_sha256: reviewVersion(job), allowed_scope: [], evidence: [] } });
    }
    if (job.stage !== 'execute' && !job.review_route) update({ review_route: reviewRoute(job, liveReviewSettings(job.settings)), stage: 'review' });
    if (!job.plan_review || (job.stage === 'review' && job.plan_review.status === 'pending' && job.plan_review.plan_sha256 !== reviewVersion(job))) update({ stage: 'review', plan_review: { status: 'pending', plan_sha256: reviewVersion(job), allowed_scope: [], evidence: [] } });
    const recovery = job.background_wait;
    if (recovery || (job.stage === 'execute' && job.attempts?.length)) await restoreExecutionEvidence(file, evidenceItems, observedChangedFiles);
    // Reattach an explicitly restarted owned worker to its saved wait. Never
    // launch another model or replay the command before collecting that result.
    update({ status: 'running', started_at: job.started_at || stamp(), worker_pid: process.pid, attempts: recovery ? job.attempts || [] : [] });
    const leaseFile = path.join(broker.lock, `${job.job_id}.json`);
    if (fs.existsSync(leaseFile)) { try { save(leaseFile, { job_id: job.job_id, worker_pid: process.pid }); } catch {} }
    notify('started', 'started', job.context_review ? '已续接原会话，由 Codex 结合上下文核查本轮方案。' : (job.skip_review ? '轻量明确任务（simple）已启用免首轮审核直通，直接进入执行。' : '已开始独立核查方案；审核通过后才进入执行。'));
    if (recovery) {
      executionUsed += Math.max(0, Date.now() - Date.parse(recovery.started_at));
      if (!await collectBackground(recovery.id)) return;
    }
    for (let attempt = recovery ? (job.attempt || 0) + 1 : 1; ; attempt++) {
      if (fs.existsSync(path.join(dir, 'cancel'))) { stopReason = 'cancelled'; break; }
      if (job.timeout_seconds > 0 && executionUsed >= job.timeout_seconds * 1000) { stopReason = 'timed_out'; break; }
      if (syncJobSprintForNextTurn(suppressNextResumedNotice ? 'review_interrupted' : 'attempt_start', clock.now())) validateJobModels(job, policySettings);
      const started = clock.now(), deadline = job.timeout_seconds > 0 ? Date.now() + job.timeout_seconds * 1000 - executionUsed : null;
      const reviewing = job.stage === 'review';
      const attemptModel = reviewing ? job.review_route?.model || job.settings.model : job.settings.model;
      validateJobModels(job, policySettings);
      if (!reviewing) {
        const validContext = job.context_review && job.plan_review.status === 'context' && JSON.stringify(job.context_review) === JSON.stringify(inheritedReview);
        const fastPathRiskText = [job.request_context?.original_text, ...(job.request_context?.followups || []).map(r => r.text), job.prompt, job.topic].filter(Boolean).join('\n');
        const validSimpleFastPath = job.skip_review === true
          && !job.review_only
          && !job.parent_job_id
          && !job.resumed_session
          && !job.review_followup
          && !job.plan_decision
          && !job.execution_followup
          && job.execution_route?.tier === 'simple'
          && job.plan_review?.status === 'skipped_simple'
          && job.plan_review?.source === 'simple_fast_path'
          && !HIGH_RISK_SKIP_REVIEW_RE.test(fastPathRiskText);
        if (!(job.context_review ? validContext : (validSimpleFastPath || job.plan_review.status === 'approved')) || job.plan_review.plan_sha256 !== reviewVersion(job)) throw new Error('Review or saved session context does not match this execution input; execution was not started');
      }
      update({ attempt, status: 'running', capacity_retry_at: null });
      if (attempt > 1 && !suppressNextResumedNotice) notify(`resumed-${attempt}`, 'resumed', `原模型、原会话续跑，第 ${attempt} 次启动。`);
      suppressNextResumedNotice = false;
      let lastSprintPollWallMs = Date.now();
      const sprintPollIntervalMs = Math.max(10, Number(clock.sprintPollIntervalMs ?? 1000));
      const checkReviewSprintTransition = () => {
        if (!reviewing || !policyPath || sprintReviewInterrupts >= MAX_SPRINT_REVIEW_INTERRUPTS) return null;
        const wallNow = Date.now();
        if ((wallNow - lastSprintPollWallMs) < sprintPollIntervalMs) return null;
        lastSprintPollWallMs = wallNow;
        const live = evaluateLiveSprint(clock.now());
        if (!live) return null;
        const wasActive = job.codex_sprint?.active === true;
        const nowActive = live.active === true;
        return wasActive !== nowActive ? 'sprint_transition' : null;
      };
      fs.rmSync(path.join(dir, 'result.txt'), { force: true });
      fs.writeSync(events, JSON.stringify({ type: 'bridge.attempt', stage: job.stage, attempt, model: attemptModel }) + '\n');
      let child, timer, killSent = false, turnCompleted = false, turnFailed = false, lastError = '', businessStarted = false, observed = false, reviewWrite = false, usage;
      const openCommands = new Map();
      for (const [id, value] of evidenceItems) if (value.explicit === true) evidenceItems.delete(id);
      const stop = reason => {
        if (killSent || !child || child.exitCode !== null) return;
        stopReason = reason; killSent = true; terminationRequested = true;
        if (process.platform === 'win32') {
          const killer = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
          fs.writeSync(stderr, '\nowned-child cancellation: exit=' + killer.status + '\n' + (killer.stdout || '') + (killer.stderr || ''));
        } else { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      };
      let outcome;
      const stderrOffset = fs.fstatSync(stderr).size;
      if (!reviewing) fs.mkdirSync(path.join(dir, 'background'), { recursive: true });
      const handleAttemptEvent = (event, writeRaw = false) => {
        if (writeRaw) fs.writeSync(events, JSON.stringify(event) + '\n');
        if (event.type === 'thread.started' && event.thread_id) { if (!job.thread_id) freshThreads.add(event.thread_id); update({ thread_id: event.thread_id }); updateTitle(); notify('session', 'session_ready', '原生 Codex 会话已建立，可打开已保存的执行过程。'); }
        if (event.type === 'turn.completed') { turnCompleted = true; turnFailed = false; usage = event.usage; if (lastError) { update({ recovered_error: lastError }); lastError = ''; } }
        if (event.type === 'turn.failed' || event.type === 'error') { turnFailed = true; lastError = event.error?.message || event.message || ''; }
        if (['item.started', 'item.completed'].includes(event.type) && ['command_execution', 'file_change'].includes(event.item?.type)) businessStarted = true;
        if (event.type === 'item.completed' && ((event.item?.type === 'command_execution' && event.item.exit_code === 0) || (event.item?.type === 'mcp_tool_call' && event.item.status === 'completed'))) observed = true;
        if (!reviewing && event.type === 'item.completed') recordEvidence(evidenceItems, attempt, event.item, true);
        if (reviewing && event.item?.type === 'file_change') { reviewWrite = true; return { stop: 'review_needs_evidence' }; }
        if (event.item?.type === 'command_execution' && event.item.id) {
          if (event.type === 'item.started') openCommands.set(event.item.id, { item_id: event.item.id, command: String(event.item.command || '').slice(0, 2000), state: 'exit_unconfirmed' });
          if (event.type === 'item.completed') openCommands.delete(event.item.id);
        }
        if (event.item?.type === 'file_change' && event.type === 'item.completed') {
          if (!reviewing) recordObservedChangedFiles(observedChangedFiles, event.item);
          notify(`files-${attempt}`, 'files_changed', '已写入首批文件变更，仍需后续验证。');
        }
        const phase = event.item?.type === 'command_execution' && commandPhase(event.item.command);
        if (phase && event.type === 'item.started') notify(`${phase}-${attempt}-start`, 'phase_started', `正在执行${phase}。`);
        if (phase && event.type === 'item.completed') notify(`${phase}-${attempt}-${event.item.id}`, 'phase_finished', `${phase}命令结束，退出码 ${event.item.exit_code ?? 'unknown'}；不代表整个任务验收完成。`);
        return null;
      };
      let usedAppServer = false;
      if (clock.appServerClient && !appServerDegraded) {
        try {
          const appRes = await runAppServerAttempt(clock.appServerClient, job, file, {
            deadline,
            ...(clock.appServerPollIntervalMs !== undefined ? { pollIntervalMs: clock.appServerPollIntervalMs } : {}),
            shouldStop: () => (fs.existsSync(path.join(dir, 'cancel')) ? 'cancelled' : checkReviewSprintTransition()),
            onStderr: text => { try { fs.writeSync(stderr, text); } catch {} },
            onEvent: ev => {
              if (clock.appServerClient.pid && job.child_pid !== clock.appServerClient.pid) {
                update({ child_pid: clock.appServerClient.pid });
              }
              return handleAttemptEvent(ev, true);
            }
          });
          usedAppServer = true;
          outcome = { code: appRes.code, signal: appRes.signal };
          if (appRes.stopReason) stopReason = appRes.stopReason;
          if (appRes.terminationRequested) terminationRequested = true;
          if (appRes.turnCompleted) turnCompleted = true;
          if (appRes.turnFailed) turnFailed = true;
          if (appRes.lastError) lastError = appRes.lastError;
          if (appRes.usage) usage = appRes.usage;
        } catch (error) {
          if (error && error.appServerFallbackEligible === true && !businessStarted && !turnCompleted) {
            appServerDegraded = true;
            fs.writeSync(stderr, `[app-server fallback to exec] ${error.message}\n`);
          } else {
            throw error;
          }
        }
      }
      if (!usedAppServer) {
        try {
          const directExec = isDirectNativeExecutable(job.settings.entry) && process.env.CODEX_EXECUTOR_FORCE_PS1 !== '1';
          const execEnv = { ...childEnvironment(), CODEX_EXECUTOR_BACKGROUND_JOB: file, CODEX_EXECUTOR_BACKGROUND_NODE: process.execPath };
          if (directExec) {
            const { args: cliArgs } = buildCodexExecArgs(job, file);
            const instruction = buildCodexInstruction(job, file, { sharedAppServer: false });
            child = spawn(job.settings.entry, cliArgs, {
              cwd: job.cwd, windowsHide: true, detached: process.platform !== 'win32', env: execEnv, stdio: ['pipe', 'pipe', 'pipe']
            });
            child.stdin.on('error', () => {});
            child.stdin.end(instruction, 'utf8');
          } else {
            child = spawn(job.settings.pwsh, ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'invoke-codex.ps1'), '-RequestPath', file], {
              cwd: job.cwd, windowsHide: true, detached: process.platform !== 'win32', env: execEnv, stdio: ['ignore', 'pipe', 'pipe']
            });
          }
          update({ child_pid: child.pid }); child.stderr.on('data', data => fs.writeSync(stderr, data));
          const lines = readline.createInterface({ input: child.stdout });
          lines.on('line', line => {
            fs.writeSync(events, line + '\n');
            try {
              const event = JSON.parse(line);
              const action = handleAttemptEvent(event, false);
              if (action?.stop) stop(action.stop);
            } catch { /* Keep unknown output verbatim; never classify a quoted tool result as a capacity failure. */ }
          });
          timer = setInterval(() => {
            if (fs.existsSync(path.join(dir, 'cancel'))) stop('cancelled');
            else if (deadline !== null && Date.now() >= deadline) stop('timed_out');
            else {
              const sprintStop = checkReviewSprintTransition();
              if (sprintStop) stop(sprintStop);
            }
          }, 500);
          outcome = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
        } finally { clearInterval(timer); }
      }
      const output = path.join(dir, (reviewing ? 'review-' : '') + 'attempt-' + attempt + '.result.txt');
      if (stopReason === 'sprint_transition') {
        if (reviewWrite) {
          stopReason = 'review_needs_evidence';
        } else if (outcome.code === 0 && turnCompleted && !turnFailed && fs.existsSync(output)) {
          stopReason = null;
          terminationRequested = false;
        } else {
          if (usage) {
            recordUsage(accounting, job.thread_id, usage, freshThreads.has(job.thread_id));
            update({ ...usageFields(accounting) });
          }
          executionUsed += Math.max(0, clock.now() - started);
          if (naming) await naming;
          sprintReviewInterrupts += 1;
          stopReason = null;
          terminationRequested = false;
          suppressNextResumedNotice = true;
          fs.writeSync(events, JSON.stringify({
            type: 'bridge.sprint.review_interrupted',
            attempt,
            model: attemptModel,
            at: stamp()
          }) + '\n');
          continue;
        }
      }
      const successful = !stopReason && outcome.code === 0 && turnCompleted && !turnFailed && fs.existsSync(output);
      const attemptStderr = readFromOffset(path.join(dir, 'stderr.log'), stderrOffset);
      const capacity = !successful && !stopReason && !executionBlock(null, attemptStderr) && isCapacity(lastError);
       if (usage) recordUsage(accounting, job.thread_id, usage, freshThreads.has(job.thread_id));
       update({ ...(usage ? usageFields(accounting) : {}), attempts: [...job.attempts, { attempt, stage: job.stage, thread_id: job.thread_id || null, started_at: new Date(started).toISOString(), model: attemptModel, exit_code: outcome.code, capacity, ...(usage ? { usage } : {}), ...(lastError ? { error: lastError } : {}) }] });
      if (fs.existsSync(output)) fs.copyFileSync(output, path.join(dir, 'result.txt'));
      if (!capacity || businessStarted) executionUsed += Math.max(0, clock.now() - started);
      if (!successful && !stopReason && !businessStarted && !observed && unsupportedModel(lastError)) {
        configurationFailure(lastError);
        break;
      }
      // Exact capacity message only: no lifetime retry cap, <=6 launches in a rolling hour.
      // Same model/thread; capacity-only downtime is excluded from the execution budget.
      if (naming) await naming;
      // One post-exit retry closes the startup/persistence race; never rerun the task for a title.
      if (job.chat_title?.status === 'failed' && !stopReason) { naming = null; updateTitle(); if (naming) await naming; }
      if (capacity && (!businessStarted || job.thread_id)) {
        const retryAt = capacityRetryAt([...(job.plan_review?.attempts || []), ...job.attempts], clock.now());
        update({ status: 'waiting_capacity', capacity_retry_at: new Date(retryAt).toISOString(), execution_used_ms: executionUsed });
        notify(`capacity-${attempt}`, 'waiting_capacity', `等待原模型容量；最早续跑时间 ${job.capacity_retry_at}。不会自动换模型。`);
        if (!await clock.wait(retryAt, dir)) { stopReason = 'cancelled'; break; }
        continue;
      }
      // The handoff marker is at the beginning, not in the UI's truncated tail.
      const finalFile = path.join(dir, 'result.txt');
      const final = fs.existsSync(finalFile) ? fs.readFileSync(finalFile, 'utf8') : '';
      // A nonzero CLI exit must not hide an explicit refusal already written to the result.
      let handoff = finalHandoff(final);
      const execution_block = executionBlock(handoff, attemptStderr, job.job_id);
      const background = [...openCommands.values()].slice(0, 20), pendingBackground = background.length > 0 || handoff?.kind === 'background_running';
      if (!reviewing && successful && !execution_block && handoff?.kind === 'background_wait') {
        if (!await collectBackground(handoff.controlled_id)) break;
        continue;
      }
      if (reviewing && !execution_block && !['needs_input', 'blocked', 'background_running'].includes(handoff?.kind) && (!stopReason || reviewWrite)) {
        const review = reviewOutcome(final, job, reviewWrite ? '审核阶段出现文件变更事件，已暂停；须先核对影响，未进入执行。' : pendingBackground ? '审核命令退出尚未确认，未进入执行；先核对原命令，不能重跑。' : !successful ? '审核轮次未正常结束；未进入执行。' : !observed ? '审核没有成功的独立工具核查记录；未进入执行。' : '');
        handoff = review.handoff;
        update({ plan_review: { ...job.plan_review, ...review, handoff: undefined, attempts: job.attempts }, execution_used_ms: executionUsed });
        if (review.status === 'approved') {
          if (job.review_only) {
            finish({ status: 'completed', stage: 'review_complete', execution_state: 'review_only', verification_state: 'reviewed_not_executed', child_pid: null, execution_used_ms: executionUsed, exit_code: outcome.code, ended_at: stamp() });
            break;
          }
          update({ stage: 'execute', attempts: [], attempt: 0, child_pid: null });
          fs.writeSync(events, JSON.stringify({ type: 'bridge.review.approved', plan_sha256: job.plan_review.plan_sha256, thread_id: job.thread_id }) + '\n');
          const recent = job.plan_review.attempts.filter(row => Date.parse(row.started_at) > clock.now() - 3600000);
          if (recent.length >= 6) {
            const retryAt = capacityRetryAt(job.plan_review.attempts, clock.now());
            update({ status: 'waiting_capacity', capacity_retry_at: new Date(retryAt).toISOString() });
            if (!await clock.wait(retryAt, dir)) { stopReason = 'cancelled'; break; }
          }
          attempt = 0;
          continue;
        }
      }
      if (['review_revise', 'review_needs_evidence'].includes(handoff?.kind)) update({ plan_review: { ...job.plan_review, status: handoff.kind === 'review_revise' ? 'revise_required' : 'needs_evidence', reason: handoff.reason || handoff.text }, stage: 'review_held' });
      finish({ ...(stopReason === 'timed_out' ? { termination: { requested: terminationRequested, note: terminationRequested ? '已请求终止所属进程树，不能证明全部进程已退出。' : '执行时限已耗尽；本次没有活动子进程可请求终止。' } } : {}), status: stopReason || (execution_block ? 'execution_blocked' : null) || (['needs_input', 'blocked', 'review_revise', 'review_needs_evidence'].includes(handoff?.kind) ? handoff.kind : null) || (successful ? 'completed' : 'failed'), handoff, execution_block, execution_state: pendingBackground ? 'background_unconfirmed' : execution_block ? 'policy_blocked' : handoff?.kind?.startsWith('review_') ? 'review_held' : 'cli_finished', verification_state: execution_block ? 'blocked' : pendingBackground ? 'pending' : 'not_verified', background_commands: background, execution_used_ms: executionUsed, exit_code: outcome.code, ended_at: stamp(), retrying_capacity: false,
        ...(!successful && !stopReason ? { error: lastError || 'Codex did not emit a successful turn.completed event' } : {}) });
      if (!reviewing && !execution_block && !pendingBackground && !['cancelled', 'timed_out'].includes(stopReason) && !handoff && (successful || final.includes('\n[CODEX_EXECUTION_REPORT]'))) {
        const report = executionReport(final, evidenceItems);
        update({ execution_report: report, verification_state: successful && report.outcome === 'accepted' ? 'accepted_with_evidence' : 'not_verified' });
      }
      break;
    }
    if (stopReason && !terminal.has(job.status)) finish({ status: stopReason, ...(stopReason === 'timed_out' ? { termination: { requested: false, note: '执行时限已耗尽；本次没有活动子进程可请求终止。' } } : {}), capacity_retry_at: null, ended_at: stamp() });
  } catch (error) {
    if (error.code === 'MODEL_CONFIGURATION') configurationFailure(error.message);
    else finish({ status: 'failed', error: error.stack, ended_at: stamp() });
    fs.writeSync(stderr, error.stack + '\n');
  }
  finally {
    try {
      if (terminal.has(job.status) && !job.configuration_error && job.handoff?.blocker_type !== 'human_takeover') {
        if (['review_revise', 'failed', 'timed_out'].includes(job.status) && !job.execution_block) update({ repair_round_failed: true });
        if (isLoopFailure(job) && !job.workspace_fingerprint) {
          const fp = captureWorkspaceFingerprint(job.cwd, [...observedChangedFiles]);
          if (fp) update({ workspace_fingerprint: fp });
        }
        const history = broker.listIndex()
          .filter(j => j.job_id !== job.job_id && (j.topic_id === job.topic_id || (job.thread_id && j.thread_id === job.thread_id)))
          .map(j => broker.get(j.job_id));
        const guard = loopState([...history, job]); update({ loop_guard: guard });
        if (guard.trigger && !job.execution_block && !job.background_commands?.length && job.status !== 'cancelled' && !job.handoff?.requires_user_decision) {
          const finalFile = path.join(dir, 'result.txt'), original = fs.existsSync(finalFile) ? fs.readFileSync(finalFile, 'utf8') : job.error || '';
          const human = takeover(guard);
          fs.writeFileSync(finalFile, '[CODEX_NEEDS_INPUT]\n' + JSON.stringify(human) + '\n\n原始执行结果：\n' + original, 'utf8');
          finish({ status: 'needs_input', prior_status: job.status, handoff: human, prior_handoff: job.handoff, stage: 'human_held' });
        }
      }
      if (naming) await naming;
      if (finalChanges) {
        // Running persisted state still excludes a duplicate while releasing the lease;
        // the first observable terminal receipt must already have released it.
        broker.unlock(job.job_id);
        job = changeJob(file, current => ({ ...current, ...finalChanges }));
      }
      if (events !== null) { try { fs.closeSync(events); } catch {} events = null; }
      if (terminal.has(job.status)) {
        broker.receipt(job.job_id);
        notify('terminal', 'terminal', (job.status === 'timed_out' || job.prior_status === 'timed_out') ? `执行达到配置时限 ${job.timeout_seconds} 秒而停止；进程树终止已请求与否及命令退出状态请查回执，最近进度不是最终结果。` : job.error || '执行轮次已结束，请核对原结果与业务验收条件。');
        if (job.conversation_id) createOnce(path.join(dir, 'notice.json'), { job_id: job.job_id, topic_id: job.topic_id, conversation_id: job.conversation_id, status: job.status, created_at: stamp() });
      }
    } finally {
      if (events !== null) { try { fs.closeSync(events); } catch {} events = null; }
      if (stderr !== null) { try { fs.closeSync(stderr); } catch {} stderr = null; }
      broker.unlock(job.job_id);
    }
  }
}

const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const idSchema = { type: 'string', description: 'The exact job_id returned by codex_run or a prior bridge job' };
const requestFields = {
  execution_tier: { type: 'string', enum: ['simple', 'standard', 'complex', 'expert'], description: 'Execution difficulty tier: simple small changes/queries, standard well-defined implementation, complex cross-module diagnosis/exploration, expert exceptionally difficult problems requiring the highest configured capability. The local policy maps tiers to approved execution models. Omit on continuation to retain its model.' },
  review_category: { type: 'string', enum: ['general', 'quant'], description: 'Review domain, independent of the execution model. Inferred from project/task context when omitted.' },
  review_only: { type: 'boolean', description: 'True for plan-review-only requests: approval ends the job without execution. Continuations retain this mode; moving to implementation requires an actual human instruction in user_followup.' },
  skip_review: { type: 'boolean', description: 'Optional fast path strictly for execution_tier="simple" low-risk mechanical tasks (small edits, file cleanup, single-step verified script runs). Skips the first-round independent review turn to save latency and tokens. Rejected for non-simple tiers, review_only, or strategy/backtest/trade/migration/architecture tasks.' },
  user_request: { type: 'string', minLength: 1, maxLength: 60000, description: 'Verbatim human request, separate from prompt (the planner summary/implementation advice). Supply on new matters. Immutable once captured; omit or repeat exactly on continuation. Never invent missing original text.' },
  user_followup: { type: 'string', minLength: 1, maxLength: 60000, description: 'Verbatim new human clarification/decision, appended to the saved request history. Not a replacement summary or evidence of approval by itself.' },
  review_followup: { ...object({ review_job_id: idSchema, response: { type: 'string', minLength: 1, maxLength: 8000 } }, ['review_job_id', 'response']), description: 'Respond to an unresolved technical review in the same matter: explain revisions or added evidence. This never approves the plan; Codex reviews the new version before execution. Human scope/authorization changes still require plan_decision and the actual user reply.' },
  plan_decision: { ...object({ refusal_job_id: idSchema }, ['refusal_job_id']), description: 'Only after showing an explicit executor refusal or automatic-loop takeover to the user: identify that refusal job and include the actual human answer verbatim in user_followup. A planner claim or recommendation is not approval.' },
  execution_followup: { ...object({ blocked_job_ids: { type: 'array', items: idSchema, minItems: 1, maxItems: 20, uniqueItems: true }, intent: { type: 'string', enum: ['diagnose', 'continue_unblocked', 'resume_after_resolution'] }, resolution: object({ kind: { type: 'string', enum: ['formal_approval', 'policy_fix'] }, evidence: { type: 'string', minLength: 1, maxLength: 4000 } }, ['kind', 'evidence']) }, ['blocked_job_ids', 'intent']), description: 'Execution-policy denial is not plan rejection. Diagnose read-only or continue only unaffected work without retrying equivalent denied actions. Resume only with evidence of normal authorization/policy repair; this record itself grants no permissions.' }
};
const tools = [
  { name: 'codex_run', description: 'Codex first independently reviews the verbatim user request and planner proposal against current evidence. Only an approved version automatically executes in the same native session; technical revisions/evidence gaps return for review_followup, user scope/authorization changes require a human decision. Start one matter in the host current-user environment and return immediately by default, leaving Antigravity free for normal chat. Read-only diagnostics are prompt constraints, not a sandbox choice. Antigravity plans/reviews only: commands, edits, tests and execution belong to Codex. If subagents are needed, request Codex-native subagents in the prompt, never Antigravity native subagents. Choose execution_tier=simple|standard|complex|expert under the configured role policy. Omit it on continuation to keep its model. The model parameter is legacy compatibility and cannot bypass role or availability validation. Reasoning defaults to Medium. Reuse topic_id only for the same matter; another subject needs a new topic. Independent matters may run concurrently in the same worktree without a numeric task cap. Ask the user worktree versus waiting for tightly coupled/overlapping work. No auto-upgrade or model-based timers/polling. wait=true only if the user explicitly wants to wait.', inputSchema: object({ ...requestFields, prompt: { type: 'string' }, topic: { type: 'string', maxLength: 120, description: 'Concrete execution task shown as the native Codex chat title, not a generic executor identity or the whole Antigravity conversation' }, topic_id: { type: 'string', description: 'Returned matter ID for same-topic continuation; omit for a different matter' }, model: { type: 'string', description: 'Legacy compatibility: only an execution-role model or alias allowed by the configured tier map. Prefer execution_tier. Review-only models cannot select execution. Omit on continuation to retain its prior model.' }, reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'Default medium; do not increase automatically unless codex_sprint is active' }, wait: { type: 'boolean', default: false, description: 'False returns background acknowledgment. True waits for completion and can occupy this chat turn.' }, cwd: { type: 'string' }, sandbox: { type: 'string', enum: sandboxModes, default: 'danger-full-access', description: 'Available only after local CODEX_EXECUTOR_ALLOW_SANDBOX=1 opt-in for user-requested isolation. Omit for host execution; read-only task constraints belong in prompt.' }, timeout_seconds: { type: 'integer', minimum: 0, maximum: maxTimeoutSeconds, default: 0, description: '0 means unlimited (default); otherwise an integer of at least 30 seconds.' }, session_id: { type: 'string', description: 'Exact Codex session ID, separate from Antigravity conversation_id; do not reuse it for an unrelated matter' }, conversation_id: { type: 'string', description: 'Optional actual originating Antigravity UUID. One chat may have many topic IDs; never invent an ID.' } }, ['prompt']) },
  { name: 'codex_wait', description: 'Wait for an already submitted job and collect its receipt once. Used after interruption, never submit the task again or schedule polling. Closing this wait does not cancel Codex.', inputSchema: object({ job_id: idSchema }, ['job_id']) },
  { name: 'codex_sessions', description: 'Read a small page of current-project local Codex session IDs and brief titles and clickable native chat links, including exec/app-server tasks, without calling a model or reading full conversations. Select an exact session_id for codex_run; this does not switch, submit or run anything.', inputSchema: object({ cwd: { type: 'string', description: 'Explicit registered project root; required for multi-folder Antigravity projects' }, include_native: { type: 'boolean', default: true }, cursor: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 } }) },
  { name: 'codex_start', description: 'Delegate a concrete task to the real local Codex CLI in the host current-user environment. Returns immediately with job_id. Codex performs commands, edits and tests; do not submit duplicate jobs. Local saved Codex login is reused.', inputSchema: object({ ...requestFields, prompt: { type: 'string', description: 'Goal, evidence/context, scope, constraints, acceptance checks and authorization boundaries' }, cwd: { type: 'string', description: 'Absolute working directory within the configured project; defaults to project root' }, sandbox: { type: 'string', enum: sandboxModes, default: 'danger-full-access' }, timeout_seconds: { type: 'integer', minimum: 0, maximum: maxTimeoutSeconds, default: 0, description: '0 means unlimited (default); otherwise an integer of at least 30 seconds.' } }, ['prompt']) },
  { name: 'codex_continue', description: 'Continue the exact Codex session of a finished job. Retains original cwd; the next turn uses the host environment by default; isolation requires local configuration opt-in. Never resumes an arbitrary most-recent thread.', inputSchema: object({ ...requestFields, job_id: idSchema, prompt: { type: 'string' }, sandbox: { type: 'string', enum: sandboxModes, description: 'User-requested isolation only after local CODEX_EXECUTOR_ALLOW_SANDBOX=1 opt-in; omission uses the host environment' } }, ['job_id', 'prompt']) },
  { name: 'codex_status', description: 'Read persisted process state without waiting. completed means the CLI turn ended normally, not that acceptance checks passed; inspect codex_result evidence. A running job is not complete.', inputSchema: object({ job_id: idSchema }, ['job_id']) },
  { name: 'codex_result', description: 'Collect the original compact receipt once on a CODEX_EVENT or explicit result request. Return the native Codex chat link to the user for full saved history in VS Code, also after restart. Default codex_run returns only a background acknowledgment. No polling or duplicate reads; diagnostics=true is only for original log tails.', inputSchema: object({ job_id: idSchema, diagnostics: { type: 'boolean', default: false }, sync_title: { type: 'boolean', default: false, description: 'Explicitly repair the task title of a finished bridge-owned session. Preserves user-defined titles and never executes the task again.' } }, ['job_id']) },
  { name: 'codex_cancel', description: 'Ask the owned worker to terminate only its Codex child process tree. Does not roll back any edits. Wait for a terminal status before continuing the same matter/session; independent jobs are unaffected.', inputSchema: object({ job_id: idSchema }, ['job_id']) },
  { name: 'codex_list', description: 'Recover recent jobs, or all active jobs with active_only=true, and native Codex chat links after restart. The history display length is not a running-task cap. Show the returned clickable link to the user so they can view the saved full task in VS Code. Never rerun a job just to view it.', inputSchema: object({ cwd: { type: 'string', description: 'Current project root, to avoid listing unrelated projects' }, active_only: { type: 'boolean', default: false, description: 'List all active tasks without the default recent-history display limit; this is not an execution cap.' } }) },
  { name: 'codex_quota', description: 'Read live Codex 7-day proportional quota pacing (via native account/rateLimits/read), local Antigravity (AGY) 5h/7d transcript usage and recent quota-error status, active Codex tasks, and the current auto/agy/codex routing recommendation. Read-only; never runs a model or submits a task.', inputSchema: object({ cwd: { type: 'string', description: 'Optional registered project root for project-scoped policy and active-task inspection' }, refresh: { type: 'boolean', default: false, description: 'True to bypass the local short cache and query live Codex rate limits immediately' } }) }
];

function dispatch(broker, request, signal) {
  const { method, params = {} } = request;
  if (method === 'initialize') return { protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(params.protocolVersion) ? params.protocolVersion : '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'codex-executor', version: VERSION }, instructions: `New matters first enter an independent Codex review. Later proposals in the same matter and native session resume directly; Codex checks them using its saved context without another mandatory independent review turn. Only review_only=true keeps a separate read-only review on continuation. Saved context is not approval of a new proposal. Review models are routed by general versus quant context independently of execution models. For an explicit plan-review-only request set review_only=true; approval finishes the review without implementation. Send the verbatim user_request and all human followups separately from the planner proposal/evidence in prompt. Review checks real code/logs/tool output; missing originals, evidence or scope cannot pass. The bridge records the task input version, evidence and allowed_scope. Planner implementation details are suggestions, not human constraints: during read-only review Codex may record an evidence-based correction and its allowed implementation boundary; execution may correct technical details within the human-authorized and reviewed boundary. Only unresolved technical blockers, missing evidence that cannot be obtained, or changes to human boundaries return for discussion. Review-only, human decisions and policy denials remain binding. For review-only requests or missing saved review context, technical review_revise/review_needs_evidence returns require review_followup identifying the exact review and explaining revisions. Ordinary continuations with real review context may send the revised proposal directly; Codex checks it in the existing session. Changes to human goals, explicit constraints, acceptance or authorization still require the actual human reply through plan_decision. New contradictory execution evidence suspends affected operations; discuss the revision and continue in the same session for Codex to check. Review approval is not business acceptance or a grant of permissions. Execution environment: ${broker.settings.allow_sandbox === true ? 'Local configuration permits user-requested isolation; omit sandbox for host execution.' : 'Host current-user environment only. Do not pass sandbox; do not infer isolation from read-only diagnostics. Sandbox requests are rejected before execution.'} Read-only, no-restart and no-file-change constraints belong in prompt and remain binding. Debug the environment where the problem actually occurs; sandbox invisibility is not evidence that host targets are absent. Execution boundary: Default execution mode is auto (Codex-first, 7-day 100% proportional pacing, Codex fallback, with Antigravity/AGY low-cost multi-subagents enabled when allowed by the local routing policy). When a project is locked to codex mode, Antigravity only plans, delegates and reviews and all execution/subagents remain Codex-owned. Call codex_quota to check live Codex pacing, local AGY usage and routing guidance. Codex-native spawn_agent is allowed, recursive calls through this MCP are not. Registered roots: ${(broker.settings?.projects || [broker.settings]).filter(p => p && p.project).map(p => p.project).join(' ; ') || '(none)'}. Trusted-project executions default to danger-full-access and live web search. Sandbox selection requires local configuration opt-in and an explicit user isolation request. A finished session resumes in the host environment by default; never hot-change or resubmit a running task. Bind cwd to the current Antigravity project; never assume a different registered directory. Use codex_run once with a short topic. Under the configured role policy choose execution_tier=simple|standard|complex|expert instead of inventing a model ID; omit it on continuation to retain the execution model. Review roles are independent. Configured review_only_models may only review under the read-only CLI sandbox and must never be selected for execution. A review-only parent does not set the executor for later implementation. All models always use normal/default service tier with Fast disabled. Unsupported or out-of-role models are configuration errors, not business failures; never silently substitute another model. Default Medium and background acknowledgment; continue normal conversation without a waiting tool. Each unrelated matter gets its own topic/Codex session; reuse topic_id only for the same matter. A project-only identity hook binds the originating chat; a native sidecar pushes durable lifecycle events to that exact chat, each with event_id and sequence. Routine lifecycle/progress/recovery events stay local and silent; do not reply to legacy progress events. Show the initial saved chat link once, with no tool call. User notifications use at most three lines: local event time, project/matter/status; concrete verified result or action needed; one detail link. Hide internal IDs and protocol boilerplate. Never infer all checks passed from one command exit. Keep complete user-choice questions/options even when longer than three lines; never truncate choices. Only terminal events require codex_result once to review evidence or intervene within authorization. Continue an authorized unfinished matter silently; notify only a final reviewed outcome, unresolved blocker or user decision, not each internal turn. Notification transport alarms protect terminal/decision results; recovery remains local. execution_alert permits one inspect-only receipt read, never a redispatch. monitoring_alert and background_status require prompt user-facing status feedback without tools, redispatch or waiting for the whole task to finish; supervision degradation preserves the original command, process liveness does not establish business progress, and neither event authorizes another model turn. Forward needs_input handoff questions/options to the user without auto-selecting; resume the exact topic/session once after their answer. background_unconfirmed means CLI ended but command exit/verification is pending. notification_check stays local and silent, with no chat reply, tools or business execution. User notices must describe concrete completed work, remaining work or an actual question, never routing IDs, event codes or a receipt acknowledgment. Do not use repository folder names as user-facing task descriptions. parallel_check is an explicitly user-authorized native acceptance request: actually submit the independent read-only sample tasks it describes; the sample count is not a concurrency cap. Expose notification pending/not_sent/uncertain and service health; API acceptance is not rendered-chat or business acceptance. When a user asks to view a task, show its returned chat.vscode_uri as a clickable Markdown link; codex_list recovers these links after restart. Do not claim exec tasks automatically appear in the extension history list. Opening history does not authorize a new turn. Exact capacity errors resume the same model/thread, at most six starts per rolling hour with no lifetime cap; scripts wait, not models. Independent matters in the same worktree run without a numeric concurrency cap. Only duplicate simultaneous turns for the same topic/session are excluded. Before dispatch, assess file/API dependencies; if tightly coupled, ask the user whether to use separate worktrees or wait for the prerequisite, never create worktrees silently. Coordinate shared Git index, branch changes and final integration serially; switching branches in one shared directory is not isolation. Use codex_list(active_only=true) on explicit progress requests to see all active tasks, not periodic polling. No auto-upgrades, model-based schedule/timer/status polling or unrelated-chat messages. Fifteen-second local outbox reconciliation does not call a model or send heartbeats. Stop automatic repair after three stalled failed rounds (same normalized failure cause or no verifiable workspace code change), six total failed rounds since the last verified progress even across distinct defects and code changes, or three consecutive execution rounds without verified progress. Verified progress or acceptance resets all counts. A human_takeover handoff requires explaining why it failed and the most suitable remedy, then the actual human reply through plan_decision plus user_followup. Approval, exit zero and changing plans never reset the count.` };
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: tools.map(tool => {
    const properties = { ...tool.inputSchema.properties };
    if (broker.settings.execution_models && properties.execution_tier) properties.execution_tier = { ...properties.execution_tier,
      enum: Object.keys(broker.settings.execution_models).filter(tier => !broker.settings.review_only_models?.includes(broker.settings.execution_models[tier])) };
    if (broker.settings.execution_models && properties.model) {
      const models = Object.values(broker.settings.execution_models).filter(model => !broker.settings.review_only_models?.includes(model));
      properties.model = { ...properties.model, enum: [...new Set([...models, ...Object.entries(broker.settings.model_aliases).filter(([, model]) => models.includes(model)).map(([alias]) => alias)])] };
    }
    if (broker.settings.allow_sandbox !== true) delete properties.sandbox;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  }) };
  if (method !== 'tools/call') throw Object.assign(new Error(`Unknown method: ${method}`), { code: -32601 });
  try {
    const args = params.arguments || {};
    const response = toolResponse;
    const failure = error => ({ content: [{ type: 'text', text: error.message }], isError: true });
    if (params.name === 'codex_run') return broker.run(args, signal).then(response, failure);
    if (params.name === 'codex_wait') return broker.wait(args.job_id, signal).then(response, failure);
    if (params.name === 'codex_result' && args.sync_title === true) return broker.syncTitle(args.job_id, args.diagnostics === true).then(response, failure);
    if (params.name === 'codex_sessions') return broker.sessions(args).then(response, failure);
    if (params.name === 'codex_quota') return broker.quota(args).then(response, failure);
    let value;
    switch (params.name) {
      case 'codex_start': value = broker.start(args); break;
      case 'codex_continue': {
        const parent = broker.get(args.job_id);
        value = broker.start({ prompt: args.prompt, execution_tier: args.execution_tier, review_category: args.review_category, review_only: args.review_only, user_request: args.user_request, user_followup: args.user_followup, review_followup: args.review_followup, plan_decision: args.plan_decision, execution_followup: args.execution_followup, cwd: parent.cwd, sandbox: args.sandbox, parent_job_id: args.job_id }); break;
      }
      case 'codex_status': value = broker.status(args.job_id); break;
      case 'codex_result': value = broker.result(args.job_id, args.diagnostics === true); break;
      case 'codex_cancel': value = broker.cancel(args.job_id); break;
      case 'codex_list': value = broker.list(20, args.cwd, args.active_only === true); break;
      default: throw new Error(`Unknown tool: ${params.name}`);
    }
    return toolResponse(value);
  } catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
}

function serve(settings = config(process.env, { tolerateMissingProject: true })) {
  if (settings.skipped_projects?.length) {
    process.stderr.write(`Shielded missing/unavailable registered projects: ${settings.skipped_projects.map(p => `${p.project} (${p.reason || p.status})`).join(', ')}\n`);
  }
  const broker = Array.isArray(settings.projects) ? new (require('./router.cjs').ProjectRouter)(settings) : new Broker(settings);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const requests = new Map();
  const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  lines.on('line', async line => {
    let request;
    try { request = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (!request || typeof request.method !== 'string') { send({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }); return; }
    if (!Object.hasOwn(request, 'id')) {
      if (request.method === 'notifications/cancelled') requests.get(request.params?.requestId)?.abort();
      return;
    }
    const controller = new AbortController(); requests.set(request.id, controller);
    try { const result = await dispatch(broker, request, controller.signal); if (!controller.signal.aborted) send({ jsonrpc: '2.0', id: request.id, result }); }
    catch (error) { send({ jsonrpc: '2.0', id: request.id, error: { code: error.code || -32603, message: error.message } }); }
    finally { requests.delete(request.id); }
  });
  lines.on('close', () => { setImmediate(() => { for (const controller of requests.values()) controller.abort(); }); });
}

async function runSharedRunnerCli(dataRoot, entry, pwsh, projectRoot, seedJobFile = null) {
  const descriptorFile = runnerDescriptorPath(dataRoot, entry);
  const claimFile = `${descriptorFile}.claim`;
  const sleepMs = ms => new Promise(r => setTimeout(r, ms));
  let release = null;
  for (let i = 0; i < 120; i++) {
    release = takeFileClaim(claimFile, 30000);
    if (release) break;
    const warm = readAliveRunnerDescriptor(dataRoot, entry);
    if (warm && seedJobFile) {
      try {
        const resp = await sendRunnerIpcRequest(warm, { op: 'run', job_file: seedJobFile }, 4000);
        if (resp && resp.ok === true) return;
      } catch {}
    }
    await sleepMs(50);
  }
  if (!release) {
    const existing = readAliveRunnerDescriptor(dataRoot, entry);
    if (existing && seedJobFile) {
      try {
        const resp = await sendRunnerIpcRequest(existing, { op: 'run', job_file: seedJobFile }, 5000);
        if (resp && resp.ok === true) return;
      } catch {}
    }
    if (seedJobFile) {
      await worker(seedJobFile);
      return;
    }
    throw new Error('Could not acquire shared runner claim within timeout');
  }
  try {
    const existing = readAliveRunnerDescriptor(dataRoot, entry);
    if (existing) {
      try {
        const pong = await sendRunnerIpcRequest(existing, { op: 'ping' }, 2500);
        if (pong && pong.ok === true) {
          if (seedJobFile) {
            const resp = await sendRunnerIpcRequest(existing, { op: 'run', job_file: seedJobFile }, 5000);
            if (resp && resp.ok === true) return;
          } else {
            return;
          }
        }
      } catch {}
    }
    const idleRaw = Number(process.env.CODEX_EXECUTOR_RUNNER_IDLE_MS);
    const idleExitMs = Number.isFinite(idleRaw) && idleRaw >= 1000 ? idleRaw : undefined;
    const daemon = startSharedRunnerDaemon({
      dataRoot,
      entry,
      pwsh,
      cwd: projectRoot,
      env: childEnvironment(),
      build: process.env.CODEX_EXECUTOR_BUILD || null,
      version: VERSION,
      ...(idleExitMs !== undefined ? { idleExitMs } : {}),
      runJob: (jobFile, client) => worker(jobFile, { now: () => Date.now(), wait: capacityDelay, appServerClient: client })
    });
    await daemon.ready;
    if (release) { release(); release = null; }
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => { daemon.close(); process.exit(0); });
    }
    if (seedJobFile) daemon.enqueueLocal(seedJobFile);
  } finally {
    if (release) release();
  }
}

module.exports = { recordEvidence, recordBackgroundEvidence, restoreExecutionEvidence, contextReview, liveReviewSettings, reviewRoute, reviewVersion, reviewOutcome, executionSandbox, finalHandoff, executionBlock, taskTitle, syncTaskTitle, latestProgress, chatAccess, toolResponse, nativeMetadata, worker, shouldUseSharedRunner, runSharedRunnerCli, capacityRetryAt, isCapacity, capacityMessage, Broker, config, dispatch, tools, inside, resolveLinkedWorktree, withinProjectOrWorktree, read, save, readFromOffset, terminal, childEnvironment, notificationEvents, publishNotification, notificationSummary, commandPhase, alive, takeFileClaim };
if (require.main === module) {
  if (process.argv[2] === '--worker') worker(process.argv[3]).catch(error => {
    try { fs.writeFileSync(path.join(path.dirname(process.argv[3]), 'worker-error.txt'), `${error.stack}\n`, 'utf8'); } catch {}
    process.stderr.write(`${error.stack}\n`); process.exitCode = 1;
  });
  else if (process.argv[2] === '--runner') runSharedRunnerCli(process.argv[3], process.argv[4], process.argv[5], process.argv[6], process.argv[7] || null).catch(error => {
    if (process.argv[7]) {
      try { fs.writeFileSync(path.join(path.dirname(process.argv[7]), 'worker-error.txt'), `${error.stack}\n`, 'utf8'); } catch {}
    }
    process.stderr.write(`${error.stack}\n`); process.exitCode = 1;
  });
  else { try { serve(); } catch (error) { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; } }
}
