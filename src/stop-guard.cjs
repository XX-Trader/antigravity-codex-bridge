'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { saveAtomic } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');

const TERMINAL_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'timed_out',
  'needs_input', 'blocked', 'execution_blocked',
  'review_revise', 'review_needs_evidence'
]);

const DEFAULT_MAX_TAIL_BYTES = 64 * 1024;
const DEFAULT_MAX_CONTINUATIONS_PER_TURN = 1;
const MAX_RECENT_CHECKS = 30;

// Explicit pauses, questions, or user-decision requests must NEVER be pulled back.
const USER_WAIT_OR_QUESTION_RE = new RegExp([
  '请(?:你|您)?(?:确认|决定|选择|告知|回复|提供|授权|批准|拍板|指示|说明|补充|反馈|先看|评估|指定)',
  '需要(?:你|您)(?:确认|决定|选择|授权|批准|回复|提供|处理|拍板)',
  '等待(?:你|您|用户)(?:的)?(?:确认|决定|回复|选择|输入|授权|指示|处理)',
  '(?:当前)?已暂停(?:在|于)?[^，。！？?\\n]{0,28}(?:确认|决定|审批|拍板|签核|选择|等待|待(?:你|您|用户|人工|确认|决定|回复|拍板|批准|授权)|等(?:你|您)|人工)|暂不(?:执行|修改|动手|继续)|没有直接(?:修改|改动|执行)|等待人工|交由人工|交人工处理',
  '等(?:你|您)[^，。！？?\\n]{0,24}(?:确认|决定|确定|回复|选择|拍板|定一下|告知|指示|授权|批准)',
  '是否(?:需要|要|继续|允许|同意|采用|按此|改为|直接|先)',
  '你(?:希望|想要|倾向|看|觉得)[^\\n]{0,40}[？?]',
  '(?:选哪|怎么处理|要不要|可不可以|行不行|好不好|可以吗|对吗|行吗)[^\\n]{0,12}[？?]',
  '\\b(?:please confirm|please let me know|which option|would you like|do you want|waiting for your|paused for|before i proceed|let me know how)\\b'
].join('|'), 'i');

// Conditional phrases ("if you confirm, I'll start fixing...") are proposals, not false starts.
const CONDITIONAL_PROMISE_RE = /(?:如果|假如|若(?:你|您)?(?:确认|同意|需要|允许|选择)|一旦|待(?:你|您)?(?:确认|回复|批准|决定)|确认后|同意后|批准后|等你(?:确认|回复)|(?<![为帮给替对向])(?:你|您)[^，。！？?\n]{0,36}(?:确认|同意|批准|拍板|决定|选择|定一下)[^，。！？?\n]{0,24}(?:的话|(?<![然随最以背])后|之后)|(?<![为帮给替对向])(?:你|您)[^，。！？?\n]{1,42}(?:(?<![然随最以背])后|之后|完后|完毕后|的话)[，,\s]*(?:我)?(?:就|再|会|将|立刻|立即|马上|直接)|(?:\bif\s+you\s+(?:confirm|approve|agree|want|prefer)\b|\bonce\s+you\s+(?:confirm|approve)\b))/i;

// Instructions telling the user what they can run ("现在直接运行 npm test 即可验证") are not agent self-promises.
const USER_INSTRUCTION_RE = /(?:(?:你|您)(?:可以|可直接|现在可|只需|只需要|先)|(?:即可|就可以|就能|就行了|就可以了)[^？?\n]{0,12}[。！!]?\s*$|\byou\s+can\s+(?:now\s+)?(?:run|start|execute|test)\b)/i;

// Unambiguous immediate-action start promises emitted without any tool_calls.
const IMMEDIATE_ACTION_ZH_RE = /(?:^|[。！!\n\r；;，,])\s*(?:我)?(?:现在|立刻|立即|马上|这就|随即|接下来(?:我)?(?:将|会)?(?:立刻|立即|马上)?|下面(?:我)?(?:将|会)?(?:立刻|立即|马上)?)\s*(?:就)?(?:开始|着手|去|来|先|直接|立即|马上)?\s*(?:读取|查看|检查|核查|排查|定位|分析|修复|修改|更新|编辑|编写|实现|执行|运行|重跑|跑|验证|测试|补齐|补全|补证|推进|续接|派发|提交|启动|处理|清理|归档|下载|回读|对账|比对|扫描|重构|梳理|拉取|同步)/;

const CLOSING_ACTION_ZH_RE = /(?:^|[。！!\n\r；;])\s*(?:我将|我会|我先|先去|先来|直接开始|马上开始|立刻开始|立即开始)\s*(?:读取|查看|检查|核查|排查|定位|修复|修改|执行|运行|测试|补证|续接|派发|处理|核对|验证|实施|推进)[^？?\n]{0,80}[。！!]?\s*$/;

const IMMEDIATE_ACTION_EN_RE = /(?:^|[.!\n\r;])\s*(?:(?:now[,\s]+)?(?:i(?:'ll| will| am going to|'m going to)|let me)|now)\s+(?:immediately\s+|now\s+)?(?:start|begin|starting|beginning|read|reading|inspect|inspecting|check|checking|verify|verifying|fix|fixing|edit|editing|update|updating|implement|implementing|run|running|execute|executing|resume|resuming|dispatch|dispatching|investigate|investigating)\b[^?\n]{0,100}[.!]?\s*$/i;

// Long-running services (backend/dev servers, daemons, tunnels) may be intentionally detached and left running.
const LONG_RUNNING_SERVICE_RE = /(?:(?:后端|前端|本地|开发|预览|Web|HTTP|API|MCP|RPC|Vite|Next|Webpack|Uvicorn|FastAPI|Flask|Django|Express|Node|Nginx|Redis|MySQL|Docker|SSH|代理|隧道|网关)\s*(?:服务|服务器|守护进程|后端|前端|监听|隧道)|(?:dev\s*server|backend\s*server|local\s*server|web\s*server|http\s*server|preview\s*server|daemon|watcher|uvicorn|fastapi|vite|localhost:\d+|127\.0\.0\.1:\d+|0\.0\.0\.0:\d+|监听端口|端口\s*\d{2,5}))/i;

const LONG_RUNNING_SERVICE_CONTEXT_RE = /(?:启动|运行|监听|访问|预览|就绪|localhost:\d+|127\.0\.0\.1:\d+|0\.0\.0\.0:\d+|端口\s*\d{2,5})/i;

const FINITE_WORK_NOUN_RE = /(?:单元测试|单测|全量重跑|重跑|跑批|回测|门禁|复审|审校|审查|规划模式|enter_plan_mode|校验|比对|扫描|修复|核对|同步|清洗|迁移|构建|编译|打包|部署|采集|拉取|导出|导库|导入)/i;

const FALSE_BACKGROUND_ZH_RE = /(?:现在|目前|当前)?(?:已在|正在)后台(?:同步|串行|并行|继续)?(?:运行|执行|跑|重跑|跑批|启动|拉起|处理|推进)|(?:当前|目前)?后台(?:任务|跑批|进程)?正在(?:顺序|同步|串行|并行|继续)?(?:运行|执行|跑|重跑|推进|处理)|(?:现已|当前已|已经)(?:在后台)?(?:重新)?启动[^。！？?\n]{0,45}(?:跑批|重跑|单元测试|单测|回测|流水线|复审|审校)[^。！？?\n]{0,45}(?:等待|完成后|跑完后|收尾后)|正在等待[^。！？?\n]{0,45}(?:完成|结束|收尾|回传|返回|结果|复审|审校)/;

const FALSE_IN_PROGRESS_ZH_RE = /(?:^|[。！!\n\r；;])\s*(?:[-*•]\s*)?(?:下一步\s*[：:]\s*)?(?:目前|当前|现在)?正在(?:进入规划模式|调用\s*enter_plan_mode|进入\s*`?enter_plan_mode`?|执行[^。！？?\n]{0,35}(?:校验|比对|扫描|测试|重跑|跑批|修复|核对))/i;

const FALSE_BACKGROUND_EN_RE = /(?:(?:now|currently)\s+running\s+(?:in\s+the\s+background|tests|the\s+rerun|the\s+batch)|waiting\s+for\s+(?:the\s+)?(?:[a-z]+\s+){0,2}(?:background|rerun|tests?|review|batch)(?:\s+(?:task|job|run|review|tests?))?\s+to\s+(?:finish|complete))/i;

const ALREADY_COMPLETED_TAIL_RE = /(?:^|[。！!\n\r；;，,])\s*(?:目前|现在|现)?(?:已全部完成|均已完成|全部通过|已修复并全部通过|已结束|已停止)[。！!]?\s*$/;

function defaultStopGuardStatePath(policyPath, scope) {
  if (policyPath) return path.join(path.dirname(policyPath), 'stop-guard-state.json');
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  return dataRoot ? path.join(path.resolve(dataRoot), 'stop-guard-state.json') : null;
}

function loadStopGuardState(file) {
  if (!file || !fs.existsSync(file)) return { schema: 1, conversations: {}, recent_checks: [], updated_at: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('invalid');
    return {
      schema: 1,
      conversations: doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations) ? doc.conversations : {},
      recent_checks: Array.isArray(doc.recent_checks) ? doc.recent_checks.slice(-MAX_RECENT_CHECKS) : [],
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null
    };
  } catch {
    return { schema: 1, conversations: {}, recent_checks: [], updated_at: null };
  }
}

function persistStopGuardState(file, state, nowMs = Date.now()) {
  if (!file) return;
  const entries = Object.entries(state.conversations || {}).slice(-40);
  const checks = Array.isArray(state.recent_checks) ? state.recent_checks.slice(-MAX_RECENT_CHECKS) : [];
  saveAtomic(file, {
    schema: 1,
    conversations: Object.fromEntries(entries),
    recent_checks: checks,
    updated_at: new Date(nowMs).toISOString()
  });
}

function recordStopCheck(stateFile, record, nowMs = Date.now()) {
  if (!stateFile) return;
  try {
    withGuardLock(stateFile, () => {
      const state = loadStopGuardState(stateFile);
      state.recent_checks = [...(state.recent_checks || []), { at: new Date(nowMs).toISOString(), ...record }].slice(-MAX_RECENT_CHECKS);
      persistStopGuardState(stateFile, state, nowMs);
    });
  } catch {}
}

function hashText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  return crypto.createHash('sha256').update(text.trim(), 'utf8').digest('hex').slice(0, 16);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function hasActiveCodexTaskForConversation(scopes, conversationId, nowMs = Date.now()) {
  if (!conversationId || !Array.isArray(scopes) || !scopes.length) return false;
  for (const scope of scopes) {
    const dataRoot = typeof scope === 'string' ? scope : scope?.data;
    if (!dataRoot) continue;
    const lockDir = path.join(dataRoot, 'active-tasks');
    if (!fs.existsSync(lockDir)) continue;
    let names = [];
    try { names = fs.readdirSync(lockDir); } catch { continue; }
    for (const name of names) {
      if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      try {
        const lease = JSON.parse(fs.readFileSync(path.join(lockDir, name), 'utf8'));
        const jobFile = path.join(dataRoot, 'jobs', id, 'job.json');
        const job = fs.existsSync(jobFile) ? JSON.parse(fs.readFileSync(jobFile, 'utf8')) : null;
        if (job && TERMINAL_STATUSES.has(job.status)) continue;
        const ownerConv = job?.conversation_id || lease?.conversation_id || null;
        if (ownerConv !== conversationId) continue;
        const pid = job?.worker_pid || lease?.worker_pid;
        const createdMs = job?.created_at ? Date.parse(job.created_at) : NaN;
        if (job?.status === 'orphaned') continue;
        if (pid && !processAlive(pid) && Number.isFinite(createdMs) && nowMs - createdMs > 15000) continue;
        return true;
      } catch {}
    }
  }
  return false;
}

function readTailText(filePath, maxBytes = DEFAULT_MAX_TAIL_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.size) return '';
    const size = Math.min(stat.size, maxBytes);
    const start = stat.size - size;
    const buf = Buffer.alloc(size);
    const bytesRead = fs.readSync(fd, buf, 0, size, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function readLastTurnFromTranscript(transcriptPath, maxTailBytes = DEFAULT_MAX_TAIL_BYTES) {
  let text = '';
  try { text = readTailText(transcriptPath, maxTailBytes); } catch { return null; }
  if (!text.trim()) return null;
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  if (!rows.length) return null;

  let lastUserIdx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.type === 'USER_INPUT') { lastUserIdx = i; break; }
  }
  const turnRows = lastUserIdx >= 0 ? rows.slice(lastUserIdx + 1) : rows;
  const lastUser = lastUserIdx >= 0 ? rows[lastUserIdx] : null;

  let lastPlanner = null;
  for (let i = turnRows.length - 1; i >= 0; i--) {
    if (turnRows[i]?.type === 'PLANNER_RESPONSE') { lastPlanner = turnRows[i]; break; }
  }
  if (!lastPlanner) return null;

  let lastWakeupStep = null;
  for (let i = turnRows.length - 1; i >= 0; i--) {
    const r = turnRows[i];
    if (r?.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
      if (r.content.includes('Stop hook blocked termination')) continue;
      if (r.content.includes('[Message] timestamp=') && r.content.includes('sender=')) {
        lastWakeupStep = Number.isInteger(r.step_index) ? r.step_index : null;
        break;
      }
    }
  }

  return {
    lastUser,
    lastPlanner,
    lastWakeupStep,
    hasToolCalls: Array.isArray(lastPlanner.tool_calls) && lastPlanner.tool_calls.length > 0,
    content: typeof lastPlanner.content === 'string' ? lastPlanner.content : ''
  };
}

function stripFencedCodeBlocks(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, '\n');
}

function normalizeTail(text) {
  return stripFencedCodeBlocks(text)
    .replace(/\r\n/g, '\n')
    .replace(/[*_`~]/g, '')
    .trim();
}

function isWaitingForUserOrQuestion(rawContent) {
  const cleaned = normalizeTail(rawContent);
  if (!cleaned) return false;
  const lines = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const lastLine = lines[lines.length - 1];
  if (/[？?]\s*$/.test(lastLine)) return true;
  const closingWindow = lines.slice(-2).join('\n').slice(-220);
  if (USER_WAIT_OR_QUESTION_RE.test(closingWindow)) return true;
  if (CONDITIONAL_PROMISE_RE.test(closingWindow)) return true;
  return false;
}

function detectPrematureActionPromise(rawContent) {
  const cleaned = normalizeTail(rawContent);
  if (!cleaned) return { matched: false, reason: 'empty' };

  const lines = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return { matched: false, reason: 'empty' };

  const lastLine = lines[lines.length - 1];
  // A direct question at the end is always waiting for the user.
  if (/[？?]\s*$/.test(lastLine)) {
    return { matched: false, reason: 'ends_with_question' };
  }

  const tailLines = lines.slice(-3).join('\n');
  // Evaluate user-wait / question cues on the concluding lines so earlier status headers
  // (e.g. "审核结果：方案需修订，已暂停") do not mask a concluding false-start promise.
  const closingLines = lines.slice(-2).join('\n');
  const closingWindow = closingLines.slice(-220);

  if (USER_WAIT_OR_QUESTION_RE.test(closingWindow)) {
    return { matched: false, reason: 'waiting_for_user' };
  }

  if (CONDITIONAL_PROMISE_RE.test(closingWindow)) {
    return { matched: false, reason: 'conditional_proposal' };
  }

  if (USER_INSTRUCTION_RE.test(closingWindow)) {
    return { matched: false, reason: 'user_instruction' };
  }

  for (const [label, regex] of [
    ['immediate_action_zh', IMMEDIATE_ACTION_ZH_RE],
    ['closing_action_zh', CLOSING_ACTION_ZH_RE],
    ['immediate_action_en', IMMEDIATE_ACTION_EN_RE]
  ]) {
    const match = closingWindow.match(regex);
    if (match) {
      return {
        matched: true,
        pattern: label,
        excerpt: closingWindow.slice(-120).trim()
      };
    }
  }

  // Also check explicit "下一步动作（立即执行）" when the tail did not pause/ask user and no tools ran.
  if (/下一步(?:动作|计划|操作)?\s*[（(]\s*(?:立即执行|马上执行|自动继续)\s*[）)]/.test(tailLines) && !CONDITIONAL_PROMISE_RE.test(tailLines)) {
    return {
      matched: true,
      pattern: 'explicit_next_action_now',
      excerpt: tailLines.slice(-120).trim()
    };
  }

  return { matched: false, reason: 'no_action_promise' };
}

function detectFalseInProgressClaim(rawContent) {
  const cleaned = normalizeTail(rawContent);
  if (!cleaned) return { matched: false, reason: 'empty' };

  const lines = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return { matched: false, reason: 'empty' };

  const lastLine = lines[lines.length - 1];
  if (/[？?]\s*$/.test(lastLine)) {
    return { matched: false, reason: 'ends_with_question' };
  }

  const closingWindow = lines.slice(-2).join('\n').slice(-260);
  if (USER_WAIT_OR_QUESTION_RE.test(closingWindow)) {
    return { matched: false, reason: 'waiting_for_user' };
  }
  if (CONDITIONAL_PROMISE_RE.test(closingWindow)) {
    return { matched: false, reason: 'conditional_proposal' };
  }
  if (LONG_RUNNING_SERVICE_RE.test(closingWindow) && LONG_RUNNING_SERVICE_CONTEXT_RE.test(closingWindow) && !FINITE_WORK_NOUN_RE.test(closingWindow)) {
    return { matched: false, reason: 'long_running_service_exempt' };
  }
  if (USER_INSTRUCTION_RE.test(closingWindow)) {
    return { matched: false, reason: 'user_instruction' };
  }
  if (ALREADY_COMPLETED_TAIL_RE.test(closingWindow)) {
    return { matched: false, reason: 'already_completed' };
  }

  for (const [label, regex] of [
    ['false_background_zh', FALSE_BACKGROUND_ZH_RE],
    ['false_in_progress_zh', FALSE_IN_PROGRESS_ZH_RE],
    ['false_background_en', FALSE_BACKGROUND_EN_RE]
  ]) {
    const match = closingWindow.match(regex);
    if (match) {
      return {
        matched: true,
        kind: 'false_background',
        pattern: label,
        excerpt: closingWindow.slice(-140).trim()
      };
    }
  }

  return { matched: false, reason: 'no_false_background' };
}

function evaluateStopGuard(payload, scopes, projectPolicy, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const convId = payload?.conversationId || '';
  const stateFile = options.stopGuardStateFile || defaultStopGuardStatePath(options.policyPath, scopes?.[0]);
  const terminationReason = String(payload?.terminationReason || '');
  const baseDiag = {
    conv: convId ? convId.slice(0, 8) : null,
    termination: terminationReason || null,
    fully_idle: payload?.fullyIdle ?? null,
    continuation_active: payload?.continuationActive === true
  };
  const allowWith = (reason, extra = {}) => {
    recordStopCheck(stateFile, { ...baseDiag, ...extra, decision: 'allow', reason }, nowMs);
    return {};
  };

  if (projectPolicy?.agy_guard?.stop_guard_enabled === false) return allowWith('disabled');
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return allowWith('non_no_tool_call');
  if (typeof payload?.error === 'string' && payload.error.trim()) return allowWith('has_error');
  if (payload?.continuationActive === true) return allowWith('continuation_active');
  if (payload?.fullyIdle === false) return allowWith('not_fully_idle');

  // Never override an active AGY loop guard halt.
  const agyGuardFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, scopes?.[0]);
  if (agyGuardFile && convId) {
    const agyState = loadGuardState(agyGuardFile);
    if (agyState.conversations?.[convId]?.tripped) return allowWith('agy_loop_guard_tripped');
  }

  // Never interrupt when this conversation already has an active Codex background task.
  if (convId && hasActiveCodexTaskForConversation(scopes, convId, nowMs)) {
    return allowWith('active_codex_task', { active_codex: true });
  }

  const hasTranscript = Boolean(payload?.transcriptPath && fs.existsSync(payload.transcriptPath));
  const turn = readLastTurnFromTranscript(payload?.transcriptPath, options.maxTailBytes);
  if (!turn || turn.hasToolCalls || !turn.content) {
    return allowWith(
      !turn ? 'no_planner_turn' : turn.hasToolCalls ? 'last_planner_has_tool_calls' : 'empty_content',
      { has_transcript: hasTranscript, has_tool_calls: Boolean(turn?.hasToolCalls), has_content: Boolean(turn?.content) }
    );
  }

  const promiseDetected = detectPrematureActionPromise(turn.content);
  let detected = promiseDetected;
  let allowReason = promiseDetected.reason || 'no_action_promise';
  if (!detected.matched && payload?.fullyIdle === true) {
    const falseBgDetected = detectFalseInProgressClaim(turn.content);
    if (falseBgDetected.matched) {
      detected = falseBgDetected;
    } else if (['long_running_service_exempt', 'already_completed'].includes(falseBgDetected.reason)) {
      allowReason = falseBgDetected.reason;
    }
  }
  if (!detected.matched) {
    return allowWith(allowReason, {
      has_transcript: hasTranscript,
      has_tool_calls: false,
      has_content: true
    });
  }

  // Local per-turn continuation cap (in addition to host continuationActive) prevents any loop.
  const maxContinuations = options.maxContinuationsPerTurn ?? DEFAULT_MAX_CONTINUATIONS_PER_TURN;
  const baseTurnSource = typeof payload?.lastUserInput === 'string' && payload.lastUserInput.trim()
    ? payload.lastUserInput
    : (turn.lastUser ? `${turn.lastUser.step_index ?? ''}|${turn.lastUser.content ?? ''}` : `step:${turn.lastPlanner?.step_index ?? ''}`);
  const turnSource = Number.isInteger(turn.lastWakeupStep) ? `${baseTurnSource}|wakeup:${turn.lastWakeupStep}` : baseTurnSource;
  const turnKey = hashText(turnSource) || 'default';
  const plannerStep = Number.isInteger(turn.lastPlanner?.step_index) ? turn.lastPlanner.step_index : null;

  if (stateFile && convId) {
    const allowed = withGuardLock(stateFile, () => {
      const state = loadStopGuardState(stateFile);
      const prev = state.conversations[convId];
      const sameTurn = prev && prev.turn_key === turnKey;
      const count = sameTurn ? (prev.continuations || 0) : 0;
      if (count >= maxContinuations) {
        state.recent_checks = [...(state.recent_checks || []), {
          at: new Date(nowMs).toISOString(),
          ...baseDiag,
          has_transcript: hasTranscript,
          has_tool_calls: false,
          has_content: true,
          decision: 'allow',
          reason: 'turn_cap_reached'
        }].slice(-MAX_RECENT_CHECKS);
        persistStopGuardState(stateFile, state, nowMs);
        return false;
      }
      state.conversations[convId] = {
        turn_key: turnKey,
        continuations: count + 1,
        last_step_index: plannerStep,
        last_pattern: detected.pattern,
        last_excerpt: detected.excerpt,
        last_continued_at: new Date(nowMs).toISOString()
      };
      state.recent_checks = [...(state.recent_checks || []), {
        at: new Date(nowMs).toISOString(),
        ...baseDiag,
        has_transcript: hasTranscript,
        has_tool_calls: false,
        has_content: true,
        decision: 'continue',
        reason: detected.pattern
      }].slice(-MAX_RECENT_CHECKS);
      persistStopGuardState(stateFile, state, nowMs);
      return true;
    });
    if (!allowed) return {};
  }

  if (detected.kind === 'false_background') {
    return {
      decision: 'continue',
      reason: '[BRIDGE_STOP_GUARD] 检测到你上一条回复宣称任务已在后台运行或正在推进，但宿主实测当前完全空闲（fullyIdle=true）且本会话无任何活跃后台命令或 Codex 任务（疑似漏发启动命令或未调用工具）。请立即调用 manage_task(Action="list") 核实：若后台确实为空且下一步无需用户确认，请立刻补发缺失的工具调用/启动命令；若任务已真正完成或需要用户决策，请如实更正并明确说明，不要宣称后台正在运行。'
    };
  }

  return {
    decision: 'continue',
    reason: '[BRIDGE_STOP_GUARD] 检测到你上一条回复末尾声明将立即执行后续动作，但本轮未发起任何工具调用且当前无活跃后台或 Codex 任务，直接结束会导致会话静默空等。若下一步无需用户确认，请立即发起实际工具调用推进；若确实需要用户决定，请明确列出阻塞问题与选项并说明“当前已暂停，等待你的决定”，不要以“现在开始执行……”结尾。'
  };
}

module.exports = {
  defaultStopGuardStatePath,
  loadStopGuardState,
  hasActiveCodexTaskForConversation,
  readLastTurnFromTranscript,
  isWaitingForUserOrQuestion,
  detectPrematureActionPromise,
  detectFalseInProgressClaim,
  evaluateStopGuard
};
