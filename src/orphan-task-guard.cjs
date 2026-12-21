'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { saveAtomic } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');

const DEFAULT_ORPHAN_TASK_GUARD = {
  enabled: true,
  error_stall_seconds: 30,
  idle_stall_seconds: 900,
  max_pullbacks_per_set: 1
};

const MAX_TRANSCRIPT_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_TRACKED_CONVERSATIONS = 60;
const MAX_LOG_PROBE_BYTES = 4096;
const ERROR_STALL_MAX_LOG_BYTES = 16 * 1024;

const RUN_COMMAND_TOOL_RE = /(?:^|[_/.:-])run_command$/i;
const MANAGE_TASK_TOOL_RE = /(?:^|[_/.:-])manage_task$/i;
const BG_TASK_START_MARKER = 'Tool is running as a background task with task id:';
const BG_TASK_START_RE = /^Tool is running as a background task with task id:[ \t]+([^\s\r\n]+)[ \t]*$/im;
const TASK_LOG_URI_RE = /^Task logs are available at:[ \t]+(file:\/\/\/[^\r\n]+)$/im;
const CREATED_AT_LINE_RE = /^Created At:\s*([^\r\n]+)/im;
const LOG_OUTPUT_SPLIT_RE = /\r?\nLog output:[ \t]*\r?\n/i;

const SENDER_TASK_RE = /\bsender=([^\s\]]+)/i;
const TASK_FINISHED_ID_RE = /Task id\s+"([^"]+)"\s+(?:finished with result|was cancel(?:ed|led) with result)/i;
const STILL_RUNNING_HEADER_RE = /\bstill\s+running\b/i;
const SYSTEM_TERMINAL_RE = /(?:finished with result:|was cancel(?:ed|led) with result:|(?:^|\b)(?:has\s+)?(?:finished|exited|terminated|cancelled|canceled|killed|completed)\b)/i;

const TOOL_FAILURE_RE = /(?:^|\r?\n)\s*(?:Encountered error|Error:|Tool call failed|Tool call denied|Permission denied|Blocked by|rejected|failed to)/i;
const KILL_CONFIRM_ID_RE = /Task\s+"([^"]+)"\s+(?:cancelled|canceled|killed|terminated)/i;
const LIST_EMPTY_RE = /(?:You have 0 background task\(s\) currently running|No background tasks are currently running)/i;
const STATUS_TERMINAL_RE = /^Status:\s*(DONE|COMPLETED|FINISHED|FAILED|ERROR|KILLED|CANCELLED|CANCELED|EXITED|STOPPED)\b/im;

const STALLED_ERROR_OR_PROMPT_RE = new RegExp([
  'is not recognized as a name of a cmdlet',
  "The term '[^'\\r\\n]+' is not recognized",
  'CommandNotFoundException',
  'ParserError:',
  'MissingExpressionAfterToken',
  'MissingClosing',
  'Unexpected token',
  'Supply values for the following parameters:',
  'cmdlet\\s+.+\\s+at command pipeline position \\d+',
  '(?:^|\\r?\\n)\\s*Path\\[0\\]:\\s*(?:\\r?\\n|$)',
  'Press any key to continue|按任意键继续',
  "(?:Username|Password)\\s+for\\s+'https?:|Enter passphrase for key"
].join('|'), 'i');

function defaultOrphanTaskStatePath(policyPath, scope) {
  if (policyPath) return path.join(path.dirname(policyPath), 'orphan-task-guard-state.json');
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  return dataRoot ? path.join(path.resolve(dataRoot), 'orphan-task-guard-state.json') : null;
}

function loadOrphanTaskState(file) {
  if (!file || !fs.existsSync(file)) return { schema: 1, conversations: {}, updated_at: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('invalid');
    return {
      schema: 1,
      conversations: doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations) ? doc.conversations : {},
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null
    };
  } catch {
    return { schema: 1, conversations: {}, updated_at: null };
  }
}

function persistOrphanTaskState(file, state, nowMs = Date.now()) {
  if (!file) return;
  const entries = Object.entries(state.conversations || {}).slice(-MAX_TRACKED_CONVERSATIONS);
  saveAtomic(file, {
    schema: 1,
    conversations: Object.fromEntries(entries),
    updated_at: new Date(nowMs).toISOString()
  });
}

function unwrapMaybeJsonString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'string') return String(val);
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  } else if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseBoolArg(val) {
  if (val === true) return true;
  if (val === false || val === null || val === undefined) return false;
  const str = unwrapMaybeJsonString(val).trim().toLowerCase();
  return str === 'true';
}

function decodeFileUriToPath(uri) {
  if (typeof uri !== 'string' || !/^file:\/\//i.test(uri.trim())) return null;
  const trimmed = uri.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'file:') return null;
    let p = decodeURIComponent(parsed.pathname || '');
    if (process.platform === 'win32') {
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      if (parsed.host && parsed.host.toLowerCase() !== 'localhost') {
        p = `//${parsed.host}${p}`;
      }
      p = p.replace(/\//g, path.sep);
    }
    return path.resolve(p);
  } catch {
    return null;
  }
}

function deriveTasksDir(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return null;
  try {
    const resolved = path.resolve(transcriptPath);
    const logsDir = path.dirname(resolved);
    const sysGenDir = path.dirname(logsDir);
    if (path.basename(logsDir).toLowerCase() === 'logs' && path.basename(sysGenDir).toLowerCase() === '.system_generated') {
      return path.resolve(sysGenDir, 'tasks');
    }
  } catch {}
  return null;
}

function isInsideDir(parentDir, childPath) {
  const normParent = process.platform === 'win32' ? parentDir.toLowerCase() : parentDir;
  const normChild = process.platform === 'win32' ? childPath.toLowerCase() : childPath;
  const rel = path.relative(normParent, normChild);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function probeSafeTaskLog(logPath, tasksDir) {
  if (!logPath || !tasksDir) return null;
  try {
    const resolvedTasksDir = path.resolve(tasksDir);
    const resolvedLog = path.resolve(logPath);
    if (!isInsideDir(resolvedTasksDir, resolvedLog)) return null;

    const tasksStat = fs.lstatSync(resolvedTasksDir);
    if (tasksStat.isSymbolicLink() || !tasksStat.isDirectory()) return null;

    // Ensure no intermediate component inside tasksDir is a symlink.
    const relParts = path.relative(resolvedTasksDir, resolvedLog).split(path.sep).filter(Boolean);
    let walk = resolvedTasksDir;
    for (let i = 0; i < relParts.length; i++) {
      walk = path.join(walk, relParts[i]);
      const st = fs.lstatSync(walk);
      if (st.isSymbolicLink()) return null;
      if (i < relParts.length - 1 && !st.isDirectory()) return null;
    }

    const realTasksDir = fs.realpathSync(resolvedTasksDir);
    const realLog = fs.realpathSync(resolvedLog);
    if (!isInsideDir(realTasksDir, realLog)) return null;

    const st = fs.lstatSync(realLog);
    if (st.isSymbolicLink() || !st.isFile()) return null;

    const size = st.size;
    const mtimeMs = st.mtimeMs;
    if (size === 0) return { size: 0, mtimeMs, text: '' };

    const fd = fs.openSync(realLog, 'r');
    try {
      let text = '';
      if (size <= MAX_LOG_PROBE_BYTES * 2) {
        const buf = Buffer.alloc(size);
        const bytesRead = fs.readSync(fd, buf, 0, size, 0);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } else {
        const headBuf = Buffer.alloc(MAX_LOG_PROBE_BYTES);
        const tailBuf = Buffer.alloc(MAX_LOG_PROBE_BYTES);
        const headRead = fs.readSync(fd, headBuf, 0, MAX_LOG_PROBE_BYTES, 0);
        const tailRead = fs.readSync(fd, tailBuf, 0, MAX_LOG_PROBE_BYTES, size - MAX_LOG_PROBE_BYTES);
        text = `${headBuf.subarray(0, headRead).toString('utf8')}\n...\n${tailBuf.subarray(0, tailRead).toString('utf8')}`;
      }
      return { size, mtimeMs, text };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function readTranscriptTailForScan(transcriptPath, maxBytes = MAX_TRANSCRIPT_SCAN_BYTES) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  const fd = fs.openSync(transcriptPath, 'r');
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

function parseEntryCreatedMs(row, content) {
  const rowMs = typeof row?.created_at === 'string' ? Date.parse(row.created_at) : NaN;
  if (Number.isFinite(rowMs)) return rowMs;
  if (typeof content === 'string') {
    const m = content.match(CREATED_AT_LINE_RE);
    if (m && m[1]) {
      const parsed = Date.parse(m[1].trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return NaN;
}

function extractInitialLogOutput(content) {
  if (typeof content !== 'string') return '';
  const m = content.match(LOG_OUTPUT_SPLIT_RE);
  if (!m) return '';
  return content.slice(m.index + m[0].length);
}

function extractSystemMessageHeader(content) {
  if (typeof content !== 'string') return '';
  const splitIdx = content.search(/\r?\n(?:Command output|Log output):/i);
  return splitIdx >= 0 ? content.slice(0, splitIdx) : content.slice(0, 400);
}

function extractToolResultHeader(content) {
  if (typeof content !== 'string') return '';
  const splitIdx = content.search(/\r?\n(?:Command output|Log output):/i);
  return splitIdx >= 0 ? content.slice(0, splitIdx) : content;
}

function parseManageTaskListLiveIds(content) {
  if (typeof content !== 'string') return null;
  if (LIST_EMPTY_RE.test(content)) return new Set();
  const match = content.match(/\[[\s\S]*\]/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return null;
    if (!parsed.every(item => item && typeof item === 'object' && ('taskId' in item || 'task_id' in item))) {
      return null;
    }
    const ids = new Set();
    for (const item of parsed) {
      const tid = String(item.taskId ?? item.task_id ?? '').trim();
      if (tid) ids.add(tid);
    }
    return ids;
  } catch {
    return null;
  }
}

function resolveGuardThresholds(policyOrGuard) {
  const cfg = policyOrGuard?.orphan_task_guard || policyOrGuard || {};
  const errSec = Number(cfg.error_stall_seconds);
  const idleSec = Number(cfg.idle_stall_seconds);
  const maxPull = Number(cfg.max_pullbacks_per_set);
  return {
    enabled: cfg.enabled !== false,
    error_stall_ms: (Number.isFinite(errSec) && errSec >= 5 && errSec <= 600 ? Math.floor(errSec) : DEFAULT_ORPHAN_TASK_GUARD.error_stall_seconds) * 1000,
    idle_stall_ms: (Number.isFinite(idleSec) && idleSec >= 60 && idleSec <= 86400 ? Math.floor(idleSec) : DEFAULT_ORPHAN_TASK_GUARD.idle_stall_seconds) * 1000,
    max_pullbacks_per_set: Number.isFinite(maxPull) && maxPull >= 1 && maxPull <= 5 ? Math.floor(maxPull) : DEFAULT_ORPHAN_TASK_GUARD.max_pullbacks_per_set
  };
}

/**
 * Scan transcript.jsonl to track background run_command tasks and identify stalled / orphaned tasks.
 * Never classifies IsDaemon=true tasks, non-run_command tools (e.g. schedule), or actively progressing tasks as stalled.
 */
function scanOrphanBackgroundTasks(transcriptPath, options = {}) {
  const empty = { available: false, tracked: [], stalled: [], active: [], finished: [] };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;
  let text = '';
  try {
    text = readTranscriptTailForScan(transcriptPath, options.maxBytes ?? MAX_TRANSCRIPT_SCAN_BYTES);
  } catch {
    return empty;
  }
  if (!text || !text.includes(BG_TASK_START_MARKER)) {
    return { available: true, tracked: [], stalled: [], active: [], finished: [] };
  }

  const nowMs = options.nowMs ?? Date.now();
  const thresholds = resolveGuardThresholds(options.projectPolicy || options.policy || options);
  const tasksDir = options.tasksDir || deriveTasksDir(transcriptPath);
  const trackedById = new Map();
  const completedSystemTaskIds = new Set();

  let userTurnIndex = 0;
  let currentBatchCalls = [];
  let batchTurnIndex = 0;
  let batchSteps = [];

  const flushBatch = () => {
    if (!currentBatchCalls.length) {
      batchSteps = [];
      return;
    }
    // Fail-safe: skip misaligned/incomplete parallel batches rather than misattributing IsDaemon or schedule calls.
    if (batchSteps.length !== currentBatchCalls.length) {
      currentBatchCalls = [];
      batchSteps = [];
      return;
    }
    for (let k = 0; k < currentBatchCalls.length; k++) {
      const matchedCall = currentBatchCalls[k];
      const row = batchSteps[k];
      if (!matchedCall || !row || row.type !== 'GENERIC') continue;
      const content = typeof row.content === 'string' ? row.content : '';
      const callName = String(matchedCall?.name || '');

      if (RUN_COMMAND_TOOL_RE.test(callName)) {
        if (row.status && row.status !== 'RUNNING') continue;
        const metaHeader = extractToolResultHeader(content);
        if (/^(?:Completed At:|Command exited with code\b)/im.test(metaHeader)) continue;
        const startMatch = metaHeader.match(BG_TASK_START_RE);
        const taskId = startMatch?.[1]?.trim();
        if (!taskId || trackedById.has(taskId)) continue;
        const args = matchedCall.args && typeof matchedCall.args === 'object' ? matchedCall.args : {};
        const uriMatch = metaHeader.match(TASK_LOG_URI_RE);
        trackedById.set(taskId, {
          task_id: taskId,
          turn_index: batchTurnIndex,
          is_daemon: parseBoolArg(args.IsDaemon ?? args.isDaemon ?? args.is_daemon),
          tool_summary: unwrapMaybeJsonString(args.toolSummary ?? args.tool_summary),
          command_line: unwrapMaybeJsonString(args.CommandLine ?? args.commandLine ?? args.command_line).slice(0, 200),
          created_ms: parseEntryCreatedMs(row, content),
          log_path: uriMatch?.[1] ? decodeFileUriToPath(uriMatch[1]) : null,
          initial_output: extractInitialLogOutput(content),
          finished: completedSystemTaskIds.has(taskId),
          killed: false,
          stall_reason: null,
          idle_ms: 0
        });
      } else if (MANAGE_TASK_TOOL_RE.test(callName)) {
        if (row.status && row.status !== 'DONE') continue;
        const metaHeader = extractToolResultHeader(content);
        if (TOOL_FAILURE_RE.test(metaHeader)) continue;

        const args = matchedCall.args && typeof matchedCall.args === 'object' ? matchedCall.args : {};
        const action = unwrapMaybeJsonString(args.Action ?? args.action).trim().toLowerCase();
        const targetId = unwrapMaybeJsonString(args.TaskId ?? args.taskId ?? args.task_id).trim();

        if (action === 'kill') {
          const killMatch = metaHeader.match(KILL_CONFIRM_ID_RE);
          for (const id of [targetId, killMatch?.[1]?.trim()]) {
            if (id && trackedById.has(id)) {
              trackedById.get(id).killed = true;
            }
          }
        } else if (action === 'list') {
          const liveIds = parseManageTaskListLiveIds(content);
          if (liveIds) {
            for (const [tid, entry] of trackedById.entries()) {
              if (!liveIds.has(tid)) entry.finished = true;
            }
          }
        } else if (action === 'status') {
          const statusIdMatch = metaHeader.match(/^Task:\s*([^\s\r\n]+)/im);
          const tid = targetId || (statusIdMatch?.[1] ? statusIdMatch[1].trim() : '');
          if (tid && trackedById.has(tid) && STATUS_TERMINAL_RE.test(metaHeader)) {
            trackedById.get(tid).finished = true;
          }
        }
      }
    }
    currentBatchCalls = [];
    batchSteps = [];
  };

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) continue;
    // Never skip non-GENERIC tool steps while collecting steps for an active PLANNER_RESPONSE batch.
    if (
      !currentBatchCalls.length
      && !rawLine.includes('"USER_INPUT"')
      && !rawLine.includes('"PLANNER_RESPONSE"')
      && !rawLine.includes('"SYSTEM_MESSAGE"')
      && !rawLine.includes('"GENERIC"')
      && !rawLine.includes('background task')
    ) {
      continue;
    }

    let row;
    try { row = JSON.parse(rawLine); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    if (row.type === 'USER_INPUT') {
      flushBatch();
      userTurnIndex += 1;
      continue;
    }

    if (row.type === 'PLANNER_RESPONSE') {
      flushBatch();
      currentBatchCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      batchTurnIndex = userTurnIndex;
      batchSteps = [];
      continue;
    }

    if (row.type === 'SYSTEM_MESSAGE') {
      const content = typeof row.content === 'string' ? row.content : '';
      if (content) {
        const header = extractSystemMessageHeader(content);
        const taskIdMatch = header.match(TASK_FINISHED_ID_RE);
        if (taskIdMatch || (!STILL_RUNNING_HEADER_RE.test(header) && SYSTEM_TERMINAL_RE.test(header))) {
          const senderMatch = header.match(SENDER_TASK_RE);
          for (const candidate of [senderMatch?.[1], taskIdMatch?.[1]]) {
            const tid = typeof candidate === 'string' ? candidate.trim() : '';
            if (tid) {
              completedSystemTaskIds.add(tid);
              if (trackedById.has(tid)) trackedById.get(tid).finished = true;
            }
          }
        }
      }
      continue;
    }

    if (row.type === 'CHECKPOINT') continue;
    if (row.source && row.source !== 'MODEL') continue;

    if (currentBatchCalls.length) {
      batchSteps.push(row);
    }
  }
  flushBatch();

  const tracked = [];
  const stalled = [];
  const active = [];
  const finished = [];

  for (const entry of trackedById.values()) {
    if (entry.finished || entry.killed) {
      tracked.push(entry);
      finished.push(entry);
      continue;
    }
    if (entry.is_daemon) {
      tracked.push(entry);
      active.push(entry);
      continue;
    }

    const logProbe = entry.log_path ? probeSafeTaskLog(entry.log_path, tasksDir) : null;
    const logSize = logProbe ? logProbe.size : null;
    const logMtimeMs = logProbe ? logProbe.mtimeMs : NaN;
    const outputForCheck = logProbe ? logProbe.text : entry.initial_output;
    const referenceMs = Number.isFinite(logMtimeMs) ? logMtimeMs : entry.created_ms;

    if (Number.isFinite(referenceMs)) {
      const idleMs = referenceMs > nowMs ? 0 : (nowMs - referenceMs);
      entry.idle_ms = idleMs;
      if ((logSize === null || logSize <= ERROR_STALL_MAX_LOG_BYTES) && STALLED_ERROR_OR_PROMPT_RE.test(outputForCheck || '') && idleMs >= thresholds.error_stall_ms) {
        entry.stall_reason = 'error_stalled';
      } else if (entry.turn_index < userTurnIndex && idleMs >= thresholds.idle_stall_ms) {
        entry.stall_reason = 'idle_stalled_prior_turn';
      } else if (idleMs >= thresholds.idle_stall_ms * 2) {
        entry.stall_reason = 'idle_stalled_same_turn';
      }
    }

    tracked.push(entry);
    if (entry.stall_reason) stalled.push(entry);
    else active.push(entry);
  }

  return { available: true, tracked, stalled, active, finished };
}

function buildStalledSetKey(stalledList) {
  return (stalledList || [])
    .map(item => item.task_id)
    .filter(Boolean)
    .sort()
    .join(',');
}

function formatStallLabel(entry) {
  const shortId = entry.task_id.includes('/') ? entry.task_id.split('/').pop() : entry.task_id;
  const label = entry.tool_summary || shortId;
  const idleMin = Math.round((entry.idle_ms || 0) / 60000);
  const idleSec = Math.round((entry.idle_ms || 0) / 1000);
  const waitText = idleMin >= 1 ? `${idleMin} 分钟` : `${idleSec} 秒`;
  const kindText = entry.stall_reason === 'error_stalled'
    ? '命令已报错/等待交互输入且无新日志'
    : '已长期静默无新输出';
  return `${label}(${entry.task_id}，${kindText} ${waitText})`;
}

function buildOrphanTaskReminder(transcriptPath, options = {}) {
  const policy = options?.projectPolicy || options?.policy;
  if (policy?.orphan_task_guard?.enabled === false) {
    return { needed: false, stalled: [], key: '', notice: null };
  }
  const scan = options.scanResult || scanOrphanBackgroundTasks(transcriptPath, { ...options, projectPolicy: policy });
  if (!scan?.available || !scan.stalled.length) {
    return { needed: false, stalled: [], key: '', notice: null };
  }
  const labels = scan.stalled.map(formatStallLabel).join('、');
  const killCalls = scan.stalled.map(t => `manage_task(Action="kill", TaskId=${JSON.stringify(t.task_id)})`).join('；');
  return {
    needed: true,
    stalled: scan.stalled,
    key: buildStalledSetKey(scan.stalled),
    notice: `[孤儿后台命令清理提醒] 检测到疑似卡死/孤儿的非守护后台命令：${labels}。如不再需要等待，请立即调用 ${killCalls} 清理，避免会话长期空挂。`
  };
}

function evaluateOrphanTaskStopGate(payload, scopes, projectPolicy, options = {}) {
  try {
    if (projectPolicy?.orphan_task_guard?.enabled === false) return {};

    const terminationReason = String(payload?.terminationReason || '');
    if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return {};
    if (typeof payload?.error === 'string' && payload.error.trim()) return {};
    if (payload?.continuationActive === true) return {};

    const convId = payload?.conversationId || '';
    if (!convId) return {};

    const primaryScope = scopes?.[0] || null;
    const agyGuardFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, primaryScope);
    if (agyGuardFile) {
      try {
        const agyState = loadGuardState(agyGuardFile);
        const agyConvs = agyState.conversations && typeof agyState.conversations === 'object' ? agyState.conversations : {};
        if (Object.prototype.hasOwnProperty.call(agyConvs, convId) && agyConvs[convId]?.tripped) return {};
      } catch {}
    }

    const nowMs = options.nowMs ?? Date.now();
    const scan = options.scanResult || scanOrphanBackgroundTasks(payload?.transcriptPath, {
      ...options,
      projectPolicy,
      nowMs
    });
    if (!scan?.available || !scan.stalled.length) return {};

    const stalledKey = buildStalledSetKey(scan.stalled);
    if (!stalledKey) return {};

    // Fail-open when no state file is available so we can never risk an unbounded pullback loop.
    const stateFile = options.orphanTaskStateFile || defaultOrphanTaskStatePath(options.policyPath, primaryScope);
    if (!stateFile) return {};

    const thresholds = resolveGuardThresholds(projectPolicy);
    const maxPullbacks = thresholds.max_pullbacks_per_set;

    let allowed = false;
    try {
      allowed = withGuardLock(stateFile, () => {
        const state = loadOrphanTaskState(stateFile);
        const convs = state.conversations && typeof state.conversations === 'object' ? state.conversations : {};
        const cur = Object.prototype.hasOwnProperty.call(convs, convId) && convs[convId] && typeof convs[convId] === 'object'
          ? convs[convId]
          : { pullback_counts: {} };
        const rawCounts = cur.pullback_counts && typeof cur.pullback_counts === 'object' && !Array.isArray(cur.pullback_counts)
          ? cur.pullback_counts
          : {};
        const rawCount = Object.prototype.hasOwnProperty.call(rawCounts, stalledKey) ? Number(rawCounts[stalledKey]) : 0;
        const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
        if (count >= maxPullbacks) return false;
        const nextCounts = { ...rawCounts };
        Object.defineProperty(nextCounts, stalledKey, { value: count + 1, enumerable: true, writable: true, configurable: true });
        cur.pullback_counts = nextCounts;
        cur.last_pullback_at = new Date(nowMs).toISOString();
        if (Object.prototype.hasOwnProperty.call(convs, convId)) delete convs[convId];
        convs[convId] = cur;
        state.conversations = convs;
        persistOrphanTaskState(stateFile, state, nowMs);
        return true;
      });
    } catch {
      return {};
    }
    if (!allowed) return {};

    const labels = scan.stalled.map(formatStallLabel).join('、');
    const killCalls = scan.stalled.map(t => `manage_task(Action="kill", TaskId=${JSON.stringify(t.task_id)})`).join('；');
    return {
      decision: 'continue',
      reason: `[BRIDGE_ORPHAN_TASK_GUARD] 检测到本会话存在疑似卡死或孤儿的非守护后台命令尚未清理：${labels}。请立即调用 ${killCalls} 核实/清理（若确属正在稳定输出的长期计算任务可检查日志后说明继续保留）后再结束本轮回复。`
    };
  } catch {
    return {};
  }
}

module.exports = {
  DEFAULT_ORPHAN_TASK_GUARD,
  STALLED_ERROR_OR_PROMPT_RE,
  defaultOrphanTaskStatePath,
  loadOrphanTaskState,
  decodeFileUriToPath,
  scanOrphanBackgroundTasks,
  buildOrphanTaskReminder,
  evaluateOrphanTaskStopGate
};
