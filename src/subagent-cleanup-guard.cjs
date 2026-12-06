'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { saveAtomic } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');

const MAX_TRANSCRIPT_SCAN_BYTES = 8 * 1024 * 1024;
const SUBAGENT_HEAD_SCAN_BYTES = 8 * 1024;
const MAX_PULLBACKS_PER_SET = 1;
const MAX_TRACKED_CONVERSATIONS = 60;
const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const INVOKE_SUBAGENT_RE = /(?:^|[_/.:-])invoke_subagent$/i;
const MANAGE_SUBAGENTS_RE = /(?:^|[_/.:-])manage_subagents$/i;
const SEND_MESSAGE_RE = /(?:^|[_/.:-])send_message$/i;

// Strictly targets ephemeral one-shot reviewer subagents; never matches normal dev workers or browser subagents.
const EPHEMERAL_REVIEW_ROLE_RE = /(?:independent.?diff.?review|diff.?review|plan.?review|arch(?:itecture)?.?review|scheme.?review|code.?review|独立审查|代码审查|方案审|架构审|前置审)/i;
const SENDER_UUID_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f\/-])/i;
const CREATED_SUBAGENT_ID_RE = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const KILL_SUCCESS_RE = /Successfully killed|No active subagent/i;
const TOOL_FAILURE_RE = /(?:^|\n)\s*(?:Error:|Tool call failed|Tool denied|Permission denied|Blocked by|rejected|failed to)/i;

function defaultSubagentCleanupStatePath(policyPath, scope) {
  if (policyPath) return path.join(path.dirname(policyPath), 'subagent-cleanup-state.json');
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  return dataRoot ? path.join(path.resolve(dataRoot), 'subagent-cleanup-state.json') : null;
}

function loadSubagentCleanupState(file) {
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

function persistSubagentCleanupState(file, state, nowMs = Date.now()) {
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

function unwrapMaybeJsonArray(val) {
  if (Array.isArray(val)) return val.map(unwrapMaybeJsonString).filter(Boolean);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(unwrapMaybeJsonString).filter(Boolean);
      } catch {}
    }
    const ids = trimmed.match(UUID_GLOBAL_RE);
    return ids ? [...new Set(ids.map(s => s.toLowerCase()))] : [];
  }
  return [];
}

function isEphemeralReviewRole(role, typeName = '') {
  const cleanType = unwrapMaybeJsonString(typeName).trim().toLowerCase();
  if (cleanType === 'browser') return false;
  const cleanRole = unwrapMaybeJsonString(role).trim();
  if (!cleanRole) return false;
  return EPHEMERAL_REVIEW_ROLE_RE.test(cleanRole);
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

function deriveBrainDir(transcriptPath) {
  if (!transcriptPath) return null;
  try {
    const normalized = path.resolve(transcriptPath);
    const logsDir = path.dirname(normalized);
    const sysGenDir = path.dirname(logsDir);
    if (path.basename(logsDir) === 'logs' && path.basename(sysGenDir) === '.system_generated') {
      return path.dirname(path.dirname(sysGenDir));
    }
  } catch {}
  return null;
}

function readSubagentFirstUserPrompt(brainDir, subId) {
  if (!brainDir || !subId) return '';
  const tf = path.join(brainDir, subId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tf)) return '';
  let fd;
  try {
    fd = fs.openSync(tf, 'r');
    const buf = Buffer.alloc(SUBAGENT_HEAD_SCAN_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n).toString('utf8');
    for (const line of head.split(/\r?\n/)) {
      if (!line || !line.includes('"USER_INPUT"')) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type === 'USER_INPUT' && typeof row.content === 'string') {
          return row.content.trim();
        }
      } catch {}
    }
  } catch {} finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return '';
}

function normalizePromptSnippet(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function matchInvokeMetaForCreatedSubagent(pendingInvokes, subId, brainDir, turnHadFailure) {
  if (!pendingInvokes.length) return null;

  // Case 1: Single pending invoke or all remaining invokes share the exact same ephemeral classification.
  const allSameClass = pendingInvokes.every(inv => inv.is_ephemeral === pendingInvokes[0].is_ephemeral);
  if (pendingInvokes.length === 1 || allSameClass) {
    return pendingInvokes.shift();
  }

  // Case 2: Mixed batch (both ephemeral reviewer and normal worker launched in the same PLANNER_RESPONSE).
  // First try exact disambiguation via the subagent's own first USER_INPUT prompt if its transcript exists.
  const subPrompt = normalizePromptSnippet(readSubagentFirstUserPrompt(brainDir, subId));
  if (subPrompt) {
    const idx = pendingInvokes.findIndex(inv => {
      const p = normalizePromptSnippet(inv.prompt);
      return p.length >= 12 && (subPrompt.includes(p.slice(0, 48)) || p.includes(subPrompt.slice(0, 48)));
    });
    if (idx >= 0) {
      return pendingInvokes.splice(idx, 1)[0];
    }
  }

  // If this turn already saw a failed/denied tool result, positional shift() could mis-assign an
  // ephemeral reviewer role onto a normal long-lived worker -> fail-safe (never misclassify a worker).
  if (turnHadFailure) {
    return {
      role: '',
      type_name: '',
      is_ephemeral: false,
      created_at: null,
      ambiguous: true
    };
  }

  return pendingInvokes.shift();
}

/**
 * Scan transcript.jsonl to find ephemeral one-shot review subagents that have ALREADY sent
 * their report back to the parent conversation (SYSTEM_MESSAGE with sender=<uuid>),
 * have not been asked a follow-up question via send_message, and have not yet been confirmed
 * killed via manage_subagents(Action="kill" | "kill_all").
 */
function scanPendingReviewSubagents(transcriptPath, options = {}) {
  const empty = { available: false, tracked: [], pending: [], running: [], killed: [] };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;
  let text = '';
  try {
    text = readTranscriptTailForScan(transcriptPath, options.maxBytes ?? MAX_TRANSCRIPT_SCAN_BYTES);
  } catch {
    return empty;
  }
  if (!text.trim()) return { available: true, tracked: [], pending: [], running: [], killed: [] };

  const brainDir = options.brainDir || deriveBrainDir(transcriptPath);
  const trackedById = new Map();
  let pendingInvokes = [];
  let pendingKillOps = [];
  let turnHadFailure = false;

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) continue;
    // Fast substring prefilter before JSON.parse to keep scan latency under a few ms.
    if (
      !rawLine.includes('invoke_subagent')
      && !rawLine.includes('manage_subagents')
      && !rawLine.includes('send_message')
      && !rawLine.includes('Created the following subagent')
      && !rawLine.includes('Successfully killed')
      && !rawLine.includes('No active subagent')
      && !rawLine.includes('sender=')
      && !rawLine.includes('"USER_INPUT"')
      && !rawLine.includes('"PLANNER_RESPONSE"')
      && !rawLine.includes('"GENERIC"')
    ) {
      continue;
    }

    let row;
    try { row = JSON.parse(rawLine); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    if (row.type === 'USER_INPUT') {
      pendingInvokes = [];
      pendingKillOps = [];
      turnHadFailure = false;
      continue;
    }

    if (row.type === 'PLANNER_RESPONSE') {
      pendingInvokes = [];
      pendingKillOps = [];
      turnHadFailure = false;
      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      for (const tc of calls) {
        const name = String(tc?.name || '');
        const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
        if (INVOKE_SUBAGENT_RE.test(name)) {
          const role = unwrapMaybeJsonString(args.Role ?? args.role);
          const typeName = unwrapMaybeJsonString(args.TypeName ?? args.typeName ?? args.type_name);
          const prompt = unwrapMaybeJsonString(args.Prompt ?? args.prompt);
          pendingInvokes.push({
            role,
            type_name: typeName,
            prompt,
            is_ephemeral: isEphemeralReviewRole(role, typeName),
            created_at: typeof row.created_at === 'string' ? row.created_at : null
          });
        } else if (SEND_MESSAGE_RE.test(name)) {
          const recipient = unwrapMaybeJsonString(args.Recipient ?? args.recipient).toLowerCase();
          if (recipient && trackedById.has(recipient)) {
            const entry = trackedById.get(recipient);
            if (!entry.killed) {
              entry.replied = false;
              entry.replied_at = null;
            }
          }
        } else if (MANAGE_SUBAGENTS_RE.test(name)) {
          const action = unwrapMaybeJsonString(args.Action ?? args.action).trim().toLowerCase();
          if (action === 'kill_all') {
            pendingKillOps.push({ kind: 'kill_all', ids: [] });
          } else if (action === 'kill') {
            const ids = unwrapMaybeJsonArray(args.ConversationIds ?? args.conversationIds ?? args.conversation_ids)
              .map(id => id.toLowerCase());
            if (ids.length) pendingKillOps.push({ kind: 'kill', ids });
          }
        }
      }
      continue;
    }

    if (row.type === 'GENERIC' && typeof row.content === 'string') {
      const content = row.content;
      if (content.includes('Created the following subagent')) {
        const m = content.match(CREATED_SUBAGENT_ID_RE);
        if (m && m[1]) {
          const subId = m[1].toLowerCase();
          const invokeMeta = matchInvokeMetaForCreatedSubagent(pendingInvokes, subId, brainDir, turnHadFailure);
          if (invokeMeta) {
            trackedById.set(subId, {
              conversation_id: subId,
              role: invokeMeta.role || '',
              type_name: invokeMeta.type_name || '',
              is_ephemeral: Boolean(invokeMeta.is_ephemeral),
              created_at: invokeMeta.created_at || (typeof row.created_at === 'string' ? row.created_at : null),
              replied: false,
              replied_at: null,
              killed: false
            });
          }
        }
      } else if (KILL_SUCCESS_RE.test(content)) {
        const explicitIds = (content.match(UUID_GLOBAL_RE) || []).map(s => s.toLowerCase());
        const op = pendingKillOps.length ? pendingKillOps.shift() : null;
        if (op?.kind === 'kill_all' || /No active subagent/i.test(content)) {
          for (const entry of trackedById.values()) entry.killed = true;
        } else {
          const targetIds = new Set([...(op?.ids || []), ...explicitIds]);
          for (const id of targetIds) {
            if (trackedById.has(id)) trackedById.get(id).killed = true;
          }
        }
      } else if (TOOL_FAILURE_RE.test(content) || row.status === 'ERROR' || row.status === 'FAILED') {
        turnHadFailure = true;
        if (pendingKillOps.length && /manage_subagents|kill/i.test(content)) {
          pendingKillOps.shift();
        }
      }
      continue;
    }

    if (row.type === 'SYSTEM_MESSAGE' && typeof row.content === 'string') {
      const m = row.content.match(SENDER_UUID_RE);
      if (m && m[1]) {
        const senderId = m[1].toLowerCase();
        const entry = trackedById.get(senderId);
        if (entry && !entry.killed) {
          entry.replied = true;
          entry.replied_at = typeof row.created_at === 'string' ? row.created_at : null;
        }
      }
    }
  }

  const tracked = Array.from(trackedById.values());
  const pending = tracked.filter(x => x.is_ephemeral && x.replied && !x.killed);
  const running = tracked.filter(x => x.is_ephemeral && !x.replied && !x.killed);
  const killed = tracked.filter(x => x.is_ephemeral && x.killed);
  return { available: true, tracked, pending, running, killed };
}

function buildPendingSetKey(pendingList) {
  return (pendingList || [])
    .map(item => item.conversation_id)
    .filter(Boolean)
    .sort()
    .join(',');
}

function buildSubagentCleanupReminder(transcriptPath, options = {}) {
  if (options?.projectPolicy?.subagent_cleanup?.enabled === false) {
    return { needed: false, pending: [], key: '', notice: null };
  }
  const scan = options.scanResult || scanPendingReviewSubagents(transcriptPath, options);
  if (!scan?.available || !scan.pending.length) {
    return { needed: false, pending: [], key: '', notice: null };
  }
  const ids = scan.pending.map(p => p.conversation_id);
  const labels = scan.pending.map(p => `${p.role || 'Reviewer'}(${p.conversation_id.slice(0, 8)})`).join('、');
  return {
    needed: true,
    pending: scan.pending,
    key: buildPendingSetKey(scan.pending),
    notice: `[一次性审核子代理清理提醒] 检测到已回报结论但尚未清理的一次性审核子代理：${labels}。请尽快调用 \`manage_subagents(Action="kill", ConversationIds=${JSON.stringify(ids)})\` 清理（仅清理一次性审核子代理，保留长期复用的模块编码子代理与 browser 子代理）。`
  };
}

function evaluateSubagentCleanupStopGate(payload, scopes, projectPolicy, options = {}) {
  try {
    if (projectPolicy?.subagent_cleanup?.enabled === false) return {};

    const terminationReason = String(payload?.terminationReason || '');
    if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return {};
    if (typeof payload?.error === 'string' && payload.error.trim()) return {};
    if (payload?.continuationActive === true) return {};
    if (payload?.fullyIdle === false) return {};

    const convId = payload?.conversationId || '';
    if (!convId) return {};

    const primaryScope = scopes?.[0] || null;
    const agyGuardFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, primaryScope);
    if (agyGuardFile) {
      try {
        const agyState = loadGuardState(agyGuardFile);
        if (agyState.conversations?.[convId]?.tripped) return {};
      } catch {}
    }

    const scan = options.scanResult || scanPendingReviewSubagents(payload?.transcriptPath, options);
    if (!scan?.available || !scan.pending.length) return {};

    const pendingKey = buildPendingSetKey(scan.pending);
    if (!pendingKey) return {};

    // Fail-open when no state file is available so we can never risk an unbounded pullback loop.
    const stateFile = options.subagentCleanupStateFile || defaultSubagentCleanupStatePath(options.policyPath, primaryScope);
    if (!stateFile) return {};

    const nowMs = options.nowMs ?? Date.now();
    const rawMax = Number(projectPolicy?.subagent_cleanup?.max_pullbacks_per_set);
    const maxPullbacks = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : MAX_PULLBACKS_PER_SET;

    let allowed = false;
    try {
      allowed = withGuardLock(stateFile, () => {
        const state = loadSubagentCleanupState(stateFile);
        const cur = state.conversations?.[convId] || { pullback_counts: {} };
        const count = cur.pullback_counts?.[pendingKey] || 0;
        if (count >= maxPullbacks) return false;
        cur.pullback_counts = { ...(cur.pullback_counts || {}), [pendingKey]: count + 1 };
        cur.last_pullback_at = new Date(nowMs).toISOString();
        // Refresh insertion order for LRU eviction in persistSubagentCleanupState.
        delete state.conversations[convId];
        state.conversations[convId] = cur;
        persistSubagentCleanupState(stateFile, state, nowMs);
        return true;
      });
    } catch {
      return {};
    }
    if (!allowed) return {};

    const ids = scan.pending.map(p => p.conversation_id);
    const labels = scan.pending.map(p => `${p.role || 'Reviewer'}(${p.conversation_id.slice(0, 8)})`).join('、');
    return {
      decision: 'continue',
      reason: `[BRIDGE_SUBAGENT_CLEANUP_GUARD] 检测到以下已完成回报的一次性审核子代理尚未清理：${labels}。请立即调用 \`manage_subagents(Action="kill", ConversationIds=${JSON.stringify(ids)})\` 将其清理后直接结束本轮回复（仅执行该清理动作，不要改动文件或重跑命令；长期复用的模块编码子代理与 browser 子代理请继续保留）。`
    };
  } catch {
    return {};
  }
}

module.exports = {
  EPHEMERAL_REVIEW_ROLE_RE,
  defaultSubagentCleanupStatePath,
  loadSubagentCleanupState,
  isEphemeralReviewRole,
  scanPendingReviewSubagents,
  buildSubagentCleanupReminder,
  evaluateSubagentCleanupStopGate
};
