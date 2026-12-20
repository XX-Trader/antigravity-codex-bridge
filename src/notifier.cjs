'use strict';
// Native sidecar: filesystem hints + local durable-outbox reconciliation. No model polling.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Broker, config, terminal, read, save, alive, notificationEvents, publishNotification, latestProgress, chatAccess, commandPhase, takeFileClaim: takeClaim } = require('./server.cjs');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
function normalizeHookProjects(project) {
  if (typeof project === 'string') {
    try { return [{ project: fs.realpathSync(project) }]; }
    catch { return []; }
  }
  if (!Array.isArray(project)) return [];
  return project.filter(p => {
    if (!p || typeof p.project !== 'string') return false;
    try { return fs.statSync(p.project).isDirectory(); }
    catch { return false; }
  });
}
function originHook(payload, project, options) {
  return require('./router.cjs').bindOrigin(payload, normalizeHookProjects(project), options);
}
function contextHook(payload, project, options) {
  return require('./router.cjs').contextHook(payload, normalizeHookProjects(project), options);
}
function postToolHook(payload, project, options) {
  return require('./router.cjs').postToolHook(payload, normalizeHookProjects(project), options);
}
function stopHook(payload, project, options) {
  return require('./router.cjs').stopHook(payload, normalizeHookProjects(project), options);
}

const DEFAULT_AGENTAPI_TIMEOUT_MS = 75000;
const DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS = 10000;
const RECEIPT_WINDOW_PAD_MS = 48 * 3600 * 1000;
const MISSING_JOB_GRACE_MS = 60000;

function resolveAgentApiTimeoutMs(options = {}) {
  const raw = options?.timeoutMs ?? process.env.CODEX_EXECUTOR_AGENTAPI_TIMEOUT_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= 300000) return Math.floor(parsed);
  return DEFAULT_AGENTAPI_TIMEOUT_MS;
}

function agentCall(executable, args, options = {}) {
  const timeoutMs = resolveAgentApiTimeoutMs(options);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['agentapi', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(options.cwd ? { cwd: options.cwd } : {}) });
    let stdout = '', stderr = '', settled = false;
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(result); };
    // Reject at the deadline even if an inherited pipe delays the child's close event.
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error(`agentapi ${args[0] || 'call'} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', data => { stdout = (stdout + data).slice(-2000); });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-2000); });
    child.once('error', error => finish(error));
    child.once('close', code => finish(null, { stdout, stderr, exit_code: code }));
  });
}

function resolveExactLsHttpCredentials(options = {}) {
  const env = options.env || process.env;
  const lsAddress = String(options.lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '').trim().replace(/\/+$/, '');
  if (!lsAddress || lsAddress === 'test.invalid') return null;
  const explicitCsrf = options.csrfToken !== undefined ? String(options.csrfToken).trim() : '';
  if (options.lsAddress !== undefined && explicitCsrf) {
    return { lsAddress, csrfToken: explicitCsrf, source: 'explicit' };
  }
  const envCsrf = String(options.csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (envCsrf) return { lsAddress, csrfToken: envCsrf, source: 'env' };
  const portMatch = lsAddress.match(/:(\d+)$/);
  const targetPort = portMatch ? Number(portMatch[1]) : 0;
  if (!targetPort) return null;
  const isNodeTestRuntime = Boolean(env?.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT || process.execArgv?.includes('--test'));
  if (!options.appDataDir && isNodeTestRuntime) return null;
  const appDataDir = options.appDataDir || String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim() || path.join(os.homedir(), '.gemini', 'antigravity');
  const daemonDir = path.join(appDataDir, 'daemon');
  const directHub = path.join(daemonDir, `hub_${targetPort}.json`);
  const scannedHubs = (() => {
    try {
      return fs.readdirSync(daemonDir)
        .filter(f => /^hub_.*\.json$/i.test(f))
        .map(f => path.join(daemonDir, f));
    } catch { return []; }
  })();
  const candidates = [];
  if (fs.existsSync(directHub)) candidates.push(directHub);
  for (const f of scannedHubs) {
    if (!candidates.includes(f)) candidates.push(f);
  }
  for (const file of candidates) {
    try {
      const doc = read(file);
      const httpPort = Number(doc?.httpPort || doc?.port) || 0;
      const pid = Number(doc?.pid) || 0;
      const tok = String(doc?.csrfToken || doc?.csrf_token || '').trim();
      if (httpPort === targetPort && tok && alive(pid)) {
        return { lsAddress, csrfToken: tok, source: 'daemon_hub' };
      }
    } catch {}
  }
  return null;
}

async function httpPreflightConversation(recipient, options = {}) {
  const creds = resolveExactLsHttpCredentials(options);
  if (!creds) return { ok: false, fallback: true, reason: 'missing_credentials' };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, fallback: true, reason: 'fetch_unavailable' };
  const rawAddr = String(creds.lsAddress || '').trim().replace(/\/+$/, '');
  const baseUrl = /^https?:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`;
  const httpTimeoutMs = Math.max(1000, Number(options.httpTimeoutMs) || DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    if (controller) {
      timer = setTimeout(() => { try { controller.abort(); } catch {} }, httpTimeoutMs);
      timer.unref?.();
    }
    const res = await fetchImpl(`${baseUrl}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': creds.csrfToken
      },
      body: JSON.stringify({ conversationId: recipient }),
      ...(controller ? { signal: controller.signal } : {})
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (res.ok) {
      const conv = (json?.conversation && typeof json.conversation === 'object') ? json.conversation : json;
      if (conv?.id === recipient) return { ok: true, mode: 'http' };
      return { ok: false, fallback: true, reason: 'unexpected_response_shape' };
    }
    if (json?.code === 'not_found') {
      return { ok: false, fallback: false, error: new Error(`Host HTTP preflight not_found (${res.status}): ${text.slice(0, 200)}`) };
    }
    return { ok: false, fallback: true, reason: json?.code ? `connect_${json.code}` : `http_${res.status}` };
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { ok: false, fallback: false, error: new Error(`Host HTTP preflight timed out after ${httpTimeoutMs}ms`) };
    }
    const code = error?.cause?.code || error?.code || '';
    if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH'].includes(code)) {
      return { ok: false, fallback: false, error: new Error(`Host HTTP preflight unreachable (${code}): ${error.message}`) };
    }
    return { ok: false, fallback: true, reason: error?.message || 'http_error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function nativeSend(executable, recipient, message, call = agentCall, options = {}) {
  // A failed preflight is definitely before sending; a failed send is not.
  let preflightDone = false;
  const useCustomPreflight = typeof options.preflight === 'function';
  const tryHttpPreflight = useCustomPreflight || (call === agentCall && options.preflight !== false);
  if (tryHttpPreflight) {
    const pre = useCustomPreflight
      ? await options.preflight(recipient)
      : await httpPreflightConversation(recipient, options);
    if (pre?.ok) {
      preflightDone = true;
    } else if (pre && pre.fallback === false) {
      const err = pre.error instanceof Error ? pre.error : new Error(String(pre.error || 'Host preflight failed'));
      err.not_sent = true;
      throw err;
    }
  }
  if (!preflightDone) {
    let check;
    try { check = await call(executable, ['get-conversation-metadata', recipient], options); }
    catch (error) { error.not_sent = true; throw error; }
    if (check.exit_code !== 0) throw Object.assign(new Error(`Host preflight exit=${check.exit_code}: ${check.stderr || check.stdout}`), { not_sent: true });
  }
  const result = await call(executable, ['send-message', recipient, message], options);
  if (result.exit_code === 0) return result;
  throw new Error(`agentapi exit=${result.exit_code}: ${result.stderr || result.stdout}`);
}
const SETTLED_DELIVERY_STATES = new Set(['sent', 'accepted', 'superseded', 'suppressed']);

function parseEventFilenameDayMs(name) {
  const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:\.\d+)?(?:[_-].*)?\.json$/i.exec(name);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Date.UTC(year, month - 1, day);
}

function receiptWindowForEvent(event, meta = null) {
  const eventMs = Date.parse(event?.created_at || '');
  if (!Number.isFinite(eventMs)) return { minDayMs: -Infinity, maxDayMs: Infinity };
  const deliveryMs = Date.parse(meta?.deliveryCreatedAt || '');
  const anchorMin = Number.isFinite(deliveryMs) ? Math.min(eventMs, deliveryMs) : eventMs;
  const minDayMs = anchorMin - RECEIPT_WINDOW_PAD_MS;
  if (meta?.uncertain && Number.isFinite(deliveryMs)) {
    const anchorMax = Math.max(eventMs, deliveryMs);
    return { minDayMs, maxDayMs: anchorMax + RECEIPT_WINDOW_PAD_MS };
  }
  return { minDayMs, maxDayMs: Infinity };
}

function parseReceiptRecord(file) {
  try {
    const receipt = read(file), message = receipt.payload?.sendMessage;
    if (!message || typeof message.content !== 'string') return { parsed: true, valid: false };
    const jobMatch = message.content.match(/\[CODEX_EVENT ([a-f0-9]{24})\]/);
    if (!jobMatch) return { parsed: true, valid: false };
    const eventMatch = message.content.match(/\bevent_id=([^\s]+)\s/);
    return {
      parsed: true,
      valid: !receipt.error,
      recipientId: message.recipientId || null,
      jobId: jobMatch[1],
      eventId: eventMatch ? eventMatch[1] : null
    };
  } catch {
    return { parsed: false, valid: false };
  }
}

function createReceiptCache() {
  return {
    dir: null,
    dirMtimeMs: null,
    entryCount: null,
    hasUnparsed: false,
    initialized: false,
    knownNames: new Set(),
    pendingNonDated: new Set(),
    pendingByDay: new Map(),
    unparsedNames: new Set(),
    files: new Map(),
    byKey: new Set(),
    byLegacyKey: new Set()
  };
}

function recordedReceipt(directory, event, cache = null, meta = null) {
  if (!directory || !fs.existsSync(directory)) return false;
  const window = receiptWindowForEvent(event, meta);
  if (!cache) {
    const names = fs.readdirSync(directory).filter(n => n.endsWith('.json')).sort().reverse();
    for (const name of names) {
      const dayMs = parseEventFilenameDayMs(name);
      if (dayMs !== null && (dayMs < window.minDayMs || dayMs > window.maxDayMs)) continue;
      try {
        const receipt = read(path.join(directory, name)), message = receipt.payload?.sendMessage;
        if (!receipt.error && message?.recipientId === event.conversation_id && message.content?.includes(`[CODEX_EVENT ${event.job_id}]`) && (event.schema !== 2 || message.content.includes(`event_id=${event.event_id} `))) return true;
      } catch { /* Ignore unrelated/partially written host records. */ }
    }
    return false;
  }
  if (cache.dir !== directory) {
    cache.dir = directory;
    cache.dirMtimeMs = null;
    cache.entryCount = null;
    cache.hasUnparsed = false;
    cache.initialized = false;
    cache.knownNames.clear();
    cache.pendingNonDated.clear();
    cache.pendingByDay.clear();
    cache.unparsedNames.clear();
    cache.files.clear();
    cache.byKey.clear();
    cache.byLegacyKey.clear();
  }
  const indexParsedRecord = (name, rec) => {
    cache.files.set(name, rec);
    cache.unparsedNames.delete(name);
    if (rec.valid && rec.recipientId && rec.jobId) {
      cache.byLegacyKey.add(`${rec.recipientId}|${rec.jobId}`);
      if (rec.eventId) cache.byKey.add(`${rec.recipientId}|${rec.jobId}|${rec.eventId}`);
    }
  };
  const parseAndStore = name => {
    if (cache.files.has(name)) return;
    const rec = parseReceiptRecord(path.join(directory, name));
    // Only cache successfully parsed host receipts; partially written files retry on next check.
    if (!rec.parsed) {
      cache.unparsedNames.add(name);
      return;
    }
    indexParsedRecord(name, rec);
  };
  const addPending = name => {
    const dayMs = parseEventFilenameDayMs(name);
    if (dayMs === null) {
      cache.pendingNonDated.add(name);
      return;
    }
    let bucket = cache.pendingByDay.get(dayMs);
    if (!bucket) { bucket = new Set(); cache.pendingByDay.set(dayMs, bucket); }
    bucket.add(name);
  };
  const removePending = name => {
    cache.pendingNonDated.delete(name);
    const dayMs = parseEventFilenameDayMs(name);
    if (dayMs !== null) {
      const bucket = cache.pendingByDay.get(dayMs);
      if (bucket) {
        bucket.delete(name);
        if (bucket.size === 0) cache.pendingByDay.delete(dayMs);
      }
    }
  };

  let dirMtimeMs = null;
  try { dirMtimeMs = fs.statSync(directory).mtimeMs; } catch { return false; }
  if (cache.dirMtimeMs !== dirMtimeMs) {
    const names = fs.readdirSync(directory).filter(n => n.endsWith('.json'));
    const present = new Set(names);
    let pruned = false;
    for (const existing of Array.from(cache.knownNames)) {
      if (!present.has(existing)) {
        cache.knownNames.delete(existing);
        cache.unparsedNames.delete(existing);
        removePending(existing);
        if (cache.files.delete(existing)) pruned = true;
      }
    }
    const newlyAdded = [];
    for (const name of names) {
      if (cache.knownNames.has(name)) continue;
      cache.knownNames.add(name);
      if (!cache.initialized) {
        addPending(name);
      } else {
        // Brand-new receipts arriving after initialization are always indexed immediately (even for manual replays of older events).
        newlyAdded.push(name);
      }
    }
    if (pruned) {
      cache.byKey.clear(); cache.byLegacyKey.clear();
      for (const rec of cache.files.values()) {
        if (rec.valid && rec.recipientId && rec.jobId) {
          cache.byLegacyKey.add(`${rec.recipientId}|${rec.jobId}`);
          if (rec.eventId) cache.byKey.add(`${rec.recipientId}|${rec.jobId}|${rec.eventId}`);
        }
      }
    }
    for (const name of newlyAdded) parseAndStore(name);
    cache.initialized = true;
    cache.dirMtimeMs = dirMtimeMs;
    cache.entryCount = names.length;
  }

  // Retry any previously partially written files before checking match.
  if (cache.unparsedNames.size > 0) {
    for (const name of Array.from(cache.unparsedNames)) {
      parseAndStore(name);
    }
  }
  const hasMatch = () => (event.schema === 2
    ? cache.byKey.has(`${event.conversation_id}|${event.job_id}|${event.event_id}`)
    : cache.byLegacyKey.has(`${event.conversation_id}|${event.job_id}`));
  if (hasMatch()) {
    cache.hasUnparsed = cache.unparsedNames.size > 0;
    return true;
  }

  // Always index non-timestamped files (e.g. legacy or test fixture receipt names).
  if (cache.pendingNonDated.size > 0) {
    for (const name of Array.from(cache.pendingNonDated)) {
      cache.pendingNonDated.delete(name);
      parseAndStore(name);
    }
    if (hasMatch()) {
      cache.hasUnparsed = cache.unparsedNames.size > 0;
      return true;
    }
  }
  // Lazily index only timestamped day buckets overlapping this event's +/-48h window.
  if (cache.pendingByDay.size > 0) {
    const matchedDays = [];
    for (const dayMs of cache.pendingByDay.keys()) {
      if (dayMs >= window.minDayMs && dayMs <= window.maxDayMs) matchedDays.push(dayMs);
    }
    matchedDays.sort((a, b) => b - a);
    for (const dayMs of matchedDays) {
      const bucket = cache.pendingByDay.get(dayMs);
      cache.pendingByDay.delete(dayMs);
      if (!bucket) continue;
      for (const name of bucket) parseAndStore(name);
      if (hasMatch()) {
        cache.hasUnparsed = cache.unparsedNames.size > 0;
        return true;
      }
    }
  }
  cache.hasUnparsed = cache.unparsedNames.size > 0;
  return hasMatch();
}

function buildEventsStateToken(directory, cache = null) {
  if (!directory) return null;
  let dirMtimeMs;
  try { dirMtimeMs = fs.statSync(directory).mtimeMs; } catch { return null; }
  if (!cache || !cache.unparsedNames || cache.unparsedNames.size === 0) {
    return String(dirMtimeMs);
  }
  const parts = [String(dirMtimeMs)];
  for (const name of Array.from(cache.unparsedNames).sort()) {
    try {
      const st = fs.statSync(path.join(directory, name));
      parts.push(`${name}:${Math.round(st.mtimeMs * 1000)}:${st.size}`);
    } catch {
      parts.push(`${name}:missing`);
    }
  }
  return parts.join('|');
}

function createJobIndex(broker) {
  const entries = new Map();
  let lastScanMs = 0;
  let hydratedFromSnapshot = false;
  const loadOne = id => {
    try {
      const next = read(broker.jobPath(id));
      entries.set(id, {
        topic_id: next.topic_id || null,
        conversation_id: next.conversation_id || null,
        created_at: next.created_at || '',
        refusal_job_id: next.plan_decision?.refusal_job_id || null,
        resume_blocked_ids: next.execution_followup?.intent === 'resume_after_resolution' && Array.isArray(next.execution_followup.blocked_job_ids)
          ? next.execution_followup.blocked_job_ids : null,
        detailed: true
      });
    } catch { entries.delete(id); }
  };
  const hydrateFromBrokerIndex = () => {
    if (hydratedFromSnapshot) return;
    hydratedFromSnapshot = true;
    const indexFile = broker?.indexFile;
    if (!indexFile || !fs.existsSync(indexFile)) return;
    try {
      const snap = read(indexFile);
      const jobsObj = snap?.jobs && typeof snap.jobs === 'object' ? snap.jobs : null;
      if (!jobsObj) return;
      for (const [id, item] of Object.entries(jobsObj)) {
        if (!/^[a-f0-9]{24}$/.test(id) || entries.has(id) || !item || typeof item !== 'object') continue;
        entries.set(id, {
          status: item.status || null,
          topic_id: item.topic_id || null,
          conversation_id: item.conversation_id || null,
          created_at: item.created_at || '',
          refusal_job_id: null,
          resume_blocked_ids: null,
          detailed: false
        });
      }
      const replayWal = walFile => {
        if (!walFile || !fs.existsSync(walFile)) return;
        for (const line of fs.readFileSync(walFile, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const rec = JSON.parse(line);
            const id = rec?.job_id || rec?.id;
            if (!id || !/^[a-f0-9]{24}$/.test(id)) continue;
            if (rec.op === 'delete') { entries.delete(id); continue; }
            const item = rec.entry || rec;
            if (item && typeof item === 'object') {
              const cur = entries.get(id);
              if (!cur || !cur.detailed) {
                entries.set(id, {
                  status: item.status || null,
                  topic_id: item.topic_id || null,
                  conversation_id: item.conversation_id || null,
                  created_at: item.created_at || '',
                  refusal_job_id: null,
                  resume_blocked_ids: null,
                  detailed: false
                });
              }
            }
          } catch {}
        }
      };
      replayWal(broker?.indexCompactingWalFile);
      replayWal(broker?.indexWalFile);
    } catch {}
  };
  const ensureDetailed = id => {
    const cur = entries.get(id);
    if (!cur || !cur.detailed) loadOne(id);
    return entries.get(id) || null;
  };
  const sync = (force = false) => {
    const now = Date.now();
    if (!force && lastScanMs && now - lastScanMs < 1500) return entries;
    lastScanMs = now;
    hydrateFromBrokerIndex();
    let names;
    try { names = fs.readdirSync(broker.jobs).filter(n => /^[a-f0-9]{24}$/.test(n)); } catch { return entries; }
    const present = new Set(names);
    for (const id of entries.keys()) if (!present.has(id)) entries.delete(id);
    for (const id of names) if (!entries.has(id)) loadOne(id);
    return entries;
  };
  const invalidate = id => { if (id) entries.delete(id); lastScanMs = 0; };
  return { entries, sync, invalidate, loadOne, ensureDetailed, hydrateSnapshot: hydrateFromBrokerIndex };
}
const checks = new Set(['notification_check', 'parallel_check', 'subagent_check']);
const important = new Set(['terminal', 'execution_alert', 'notification_alert', 'monitoring_alert']);
function notificationPolicy(job, event, now = Date.now()) {
  if (['notification_check', 'silence_alert', 'background_status'].includes(event.kind)) return 'silent';
  if (checks.has(event.kind) || important.has(event.kind) || !event.schema) return 'send';
  // A continuation already has a saved chat link. Never replay old startup banners.
  if (event.kind === 'session_ready' && !job.parent_job_id && !job.resumed_session && job.topic_id === job.job_id && now - Date.parse(event.created_at) <= 120000) return 'send';
  return 'silent';
}
function notificationHeading(job, event, label, now = Date.now()) {
  const date = new Date(event.created_at || job.ended_at || job.created_at);
  const zone = job.settings?.notification_timezone;
  const parts = value => Object.fromEntries(new Intl.DateTimeFormat('zh-CN', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(value).map(p => [p.type, p.value]));
  const at = parts(date), today = parts(new Date(now));
  const day = at.year === today.year && at.month === today.month && at.day === today.day ? '' : `${at.month}-${at.day} `;
  const topic = Array.from((job.topic || '').replace(/\s+/g, ' '));
  const matter = topic.length ? ` · ${topic.slice(0, 24).join('')}${topic.length > 24 ? '…' : ''}` : '';
  const delayed = now - date.getTime() >= 120000 ? '（延迟送达）' : '';
  return `${day}${at.hour}:${at.minute}${matter} · ${label}${delayed}`;
}
function noticeResult(text = '') {
  return text.split('\n[CODEX_EXECUTION_REPORT]')[0].replace(/```[\s\S]*?```/g, '')
    .replace(/\b(?:job_id|topic_id|session_id|event_id)\s*[:=：]\s*[`"']?[a-f\d:-]+[`"']?/gi, '')
    .replace(/\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/gi, '')
    .replace(/^\s*#{1,6}\s+/gm, '').replace(/`/g, '')
    .split(/\n\s*\n/).map(s => s.trim()).filter(Boolean).slice(0, 2).join('\n').slice(0, 1200).trim();
}
function eventMessage(job, event) {
  const link = event.chat || chatAccess(job.thread_id);
  const metadata = `[CODEX_EVENT ${job.job_id}] event_id=${event.event_id || job.job_id + ':legacy'} sequence=${event.sequence || 0} 事件=${event.kind || 'terminal'} 状态=${event.status}`;
  const compact = '正常完成通知默认最多三行：时间与事项；具体完成内容、尚缺什么；一个详情链接。失败、受阻、暂停或需要用户选择不受三行限制：必须说明具体操作、原始错误短摘、已完成/未完成、当前是否暂停、下一步及是否需要用户处理；问题和选项完整保留。不能只写状态或只留链接，也不默认倾倒整块JSON。禁止展示 job_id/topic_id/session_id/event_id、sequence、事件名、仓库目录名和控制指令；这些只供内部路由。';
  const view = link ? `[查看任务](${link.vscode_uri})` : '';
  const draft = (label, content) => `<用户通知草稿>\n${notificationHeading(job, event, label)}\n${content}\n${view}\n</用户通知草稿>`;
  const internal = text => `<内部控制信息，禁止展示>\n${metadata}\n${text}\n</内部控制信息>`;
  if (event.kind === 'terminal' && job.configuration_error?.kind === 'model_configuration') return `${internal('领取一次 codex_result，说明选定模型不符合角色配置或账户不可用，本轮业务未启动；不计业务失败，不自动换模型或重派。修正派发档位/本机配置后，保留原用户决定和权限门禁再续接。')}\n${draft('模型配置错误', job.configuration_error.reason)}\n${compact}`;
  if (event.kind === 'terminal' && job.review_only && job.stage === 'review_complete') return `${internal('仅调用一次 codex_result 领取审核意见，报告结论、证据、风险和建议；本次只审核，不能派发实施。实施必须等待用户实际指令。')}\n${draft('方案审核完成', '只读审核已通过，本次未进入实施。请查看审核依据、风险与建议。')}\n${compact}`;
  if (event.kind === 'notification_check') return internal('本地通知检查，不回复、不展示编号、不调用工具、不派发或续跑业务。');
  if (event.kind === 'session_ready') return `${internal('首次任务会话建立，不调用任何工具；不调用 codex_run、不轮询。')}\n${draft('已启动', '已开始处理这项工作，详细过程可打开原任务查看。')}\n${compact}`;
  if (['notification_alert', 'notification_recovered'].includes(event.kind)) return `${internal(event.detail + '\n不重派、不盲目重发。')}\n${draft('结果通知异常', '任务结果通知未能确认送达，已有结果仍保存在原任务中，请查看详情。')}\n${compact}`;
  if (['monitoring_alert', 'background_status'].includes(event.kind)) return `${internal(event.detail + '\n这是原任务的托管状态，不是新的派发请求。先简短反馈这一状态；不等待排障或下一轮完成才说明。进程存活不等于业务有进展，观测不可用不等于进程已退出。不调用 codex_run、不取消或重启原命令、不用模型轮询。')}\n${draft(event.kind === 'monitoring_alert' ? '后台状态观测暂不可用' : '后台仍在托管', event.detail)}\n${compact}`;
  if (event.kind === 'execution_alert') return `${internal(event.detail + '\n请领取一次原回执核查所属进程；不重派、不盲目终止PID。')}\n${draft('需要核查', '执行器已退出，后台命令是否结束尚未确认，需要核对原命令和日志。')}\n${compact}`;
  const resume = event.detail?.match(/(?:^|\s)CHECK_ID=([a-f0-9]{24}:\d+)/)?.[1];
  const checkId = resume?.startsWith(job.job_id + ':') ? resume : event.event_id;
  const action = event.kind === 'subagent_check' ? `这是用户明确授权的 Codex 原生子agent 验收。当前执行根=${JSON.stringify(job.cwd)}，MCP服务名见事件说明。仅调用一次 codex_run，wait=false，新 topic“Codex原生子agent只读验收”，不带旧 topic_id/session_id，也不要手填 conversation_id，让本机 hook 绑定真实会话。prompt 必须包含 SUBAGENT_CHECK=${checkId}；要求这个 Codex 执行者实际调用自己的原生 spawn_agent 创建1名只读子agent，让子agent用 PowerShell7 读取 README.md 前60行并输出 CODEX_NATIVE_SUBAGENT_OK，父agent 等待其真实结果，汇总原生子agent ID、来源和返回内容。父agent不能自己读文件冒充委派，不经本MCP递归，不新开CLI冒充子agent；如果原生能力不可用就如实返回 needs_input。所有命令和文件核查都由 Codex/其原生子agent执行；你不能调用 Antigravity invoke_subagent、define_subagent、run_command 或写文件工具代做。只读、不提交、不切分支、不安装或重启、不读凭证；不升级模型。受理后展示job_id，终态再领取结果与查看链接。`
    : event.kind === 'parallel_check' ? `这是用户明确授权的同工作树并发验收，请现在执行，不只是确认收到。当前执行根=${JSON.stringify(job.cwd)}。请连续调用3次 codex_run，三次都 wait=false、使用该 cwd，不带旧 topic_id/session_id；分别做独立只读核查：1项目说明与协作约定；2测试入口与建议的定向测试；3源码模块边界与可独立拆分点。每个任务的 topic 用具体核查名称，prompt 必须包含 PARALLEL_CHECK=${event.event_id} 和各自编号。三者均须实际用 PowerShell7 读取相关文件、输出自己的编号，最后在同一命令短暂等待20秒用于观察重叠，不改文件、不运行重型构建、不提交、不切分支、不安装或重启、不读取凭证。三者互不依赖，可以直接同工作树并发，不需要 worktree；3只是本次验收样本数，不是并发上限。不要自动改模型，沿用本机默认与Medium。提交第一个后继续提交剩余两个，不因进度事件中断，不逐个调用 codex_wait。全部受理后列出3个job_id，收到终态再分别领取结果和展示聊天链接。不得重派已有编号或扩大成业务开发。`
    : event.kind === 'terminal' || !event.schema
    ? `请只调用一次 codex_result(job_id=${job.job_id}) 领取原结果并验收；不要重复派发。`
    : '兼容旧连接的过程事件：静默处理，不回复、不调用工具。';
  const handoff = event.handoff || job.handoff;
  const execution = event.kind === 'terminal' && (event.execution_block || job.execution_block);
  const restrictedWork = event.kind === 'terminal' && job.execution_constraints?.length;
  const refusal = event.kind === 'terminal' && handoff?.requires_user_decision;
  const review = event.kind === 'terminal' && !refusal && ['review_revise', 'review_needs_evidence'].includes(handoff?.kind);
  const reviewControl = review ? `\n【方案需修订或补证，受影响操作未继续】先反馈具体原因、证据和未完成范围。能在原用户授权内自行纠正的技术问题由 Codex 直接修正并验证；确实缺少无法补齐的证据或没有可行修正时，才在原事项讨论：把缺失证据或待澄清点写入 prompt，续接原 topic/session，由 Codex 结合上下文自行核查；可带 review_followup.review_job_id=${job.job_id} 和 response 逐项回应。若下一步无需用户拍板（如只读补证、技术修复或续接 Codex），必须在输出反馈的同一轮响应里同步发起工具调用，严禁只发“现在开始执行……”的纯文本就结束本轮。仅审核模式或没有真实审核上下文时仍独立审核；不得把你的同意当成方案通过。能自行查明的事实先补证，不能编造用户原文。改变用户目标、约束、验收或授权时才交用户决定；已有用户决定门禁仍保留。执行中的新证据推翻假设时暂停受影响操作，修订后沿原会话自行核查，已完成工作不重做。` : '';
  const choice = event.kind === 'terminal' && !refusal && !execution && ['needs_input', 'blocked'].includes(event.status)
    ? `\n【需要判断/用户选择】${handoff?.question || handoff?.text || '请领取原回执查看具体问题。'}${handoff?.options?.length ? '\n选项：' + handoff.options.map((v, i) => `${i + 1}. ${v}`).join('\n') : ''}${handoff?.recommendation ? '\nCodex建议（不是用户授权）：' + handoff.recommendation : ''}\n只有已有明确授权能解决时才能继续；涉及用户偏好、范围、权限或不可逆选择须向用户原样展示问题/选项，等待回答。不得默认选推荐项。用户回答后用原 topic_id/session_id 续接一次，不重开事项。` : '';
  const background = event.kind === 'terminal' && (event.execution_state || job.execution_state) === 'background_unconfirmed'
    ? `\n【后台执行尚未确认结束】Codex对话轮次已结束，但后台命令的退出结果未确认，测试/业务验收仍待完成。${JSON.stringify(event.background_commands || job.background_commands || [])} ${handoff?.kind === 'background_running' ? handoff.text : ''}请先判断等待、核查原命令还是需要用户决定；不能把CLI退出0当成测试通过，不重跑仍可能活动的命令。` : '';
  const refusalControl = refusal ? `\n【方案被执行端拒绝，必须反馈用户】分别说明原计划、Codex拒绝理由、影响及你的建议；默认不用代码、文件名或底层日志解释，原回执保留为详情。不得掩盖拒绝、替用户批准、静默改方案或报告已解决。${handoff.blocker_type === 'human_takeover' ? '自动循环已达上限：必须先回答现在失败的原因是什么、如何解决最合适；区分已核实根因与假设，给出证据、剩余验收和建议，再展示完整问题与选项。不得自行清零或续跑。' : ''}先等待用户决定，再用原 topic_id/session_id、plan_decision.refusal_job_id=${job.job_id} 和逐字 user_followup 续接。桥接器只记录调用方转交的答复，不独立认证用户身份或批准。` : '';
  const problem = event.kind === 'terminal' && (execution || refusal || review || ['failed', 'timed_out', 'cancelled', 'needs_input', 'blocked'].includes(event.status));
  const feedbackFirst = problem ? '\n【先反馈，再排查】领取一次原回执后，在本次回复中向用户说明具体问题、原始错误短摘、已完成与受影响部分、受阻动作是否暂停及下一步；若下一步无需用户决定（如只读补证、技术修复或继续不受阻工作），必须在同一轮响应内同步发出实际工具调用，禁止只输出“现在开始……”的纯文本就结束回合；仅当确实需要用户拍板时才以纯文本结束并明示“当前已暂停，等待你的决定”。不能为了继续调查、等待另一任务或压缩摘要而不反馈。原因未核实就明说，accepted不是用户已看到的证据；不自动重发结果不明的通知。普通可自行修复的过程错误、网络重连和本地15秒补查不逐次通知。' : '';
  const executionControl = execution ? `\n【执行策略受阻，不是方案被否定】原方案和已完成结果保留，不要求用户重选已确认方案。已知事实与未知原因分开；来源=${execution.source}，原因核实状态=${execution.cause_status}，原始拒绝=${execution.reason}，已知=${JSON.stringify(execution.known_facts)}，未知=${JSON.stringify(execution.unknowns)}。只领取一次原回执，不凭完整访问或错误文字推断根因；不自动重试、换壳/拆命令/改入口/改权限规则规避。可明确声明 execution_followup，引用全部未解决 blocked_job_ids，以 diagnose 做只读核查或 continue_unblocked 仅做不依赖受阻动作的工作；这些不能清除原拒绝。恢复原动作必须先完成正常授权或策略修复，resume_after_resolution 仅记录其证据，不是权限授予；平台仍拒绝就继续保留受阻。向用户只说明什么受阻、已知/未知、影响哪些验收，详情展开，不用技术选项反复打扰。` : '';
  const label = handoff?.blocker_type === 'human_takeover' ? '自动循环已暂停，等待人工决定' : execution ? '执行策略受阻' : refusal ? '方案被执行端拒绝' : review ? (handoff.kind === 'review_revise' ? '方案需要修订' : '审核证据不足') : restrictedWork ? '本轮结束，原操作仍受阻' : ['needs_input', 'blocked'].includes(event.status) ? '需要判断' : ['failed', 'timed_out', 'cancelled'].includes(event.status) ? '执行未完成' : '执行结果';
  const content = execution
    ? `受阻操作：${execution.blocked_action}\n原始错误：${String(execution.reason || '未提供原始错误，需核对回执').slice(0, 3000)}\n${handoff?.completed ? '已完成：' + handoff.completed + '\n' : ''}${execution.affected_checks?.length ? '未完成/受影响：' + execution.affected_checks.join('；') : '相关运行验收尚未完成。'}\n当前：受阻动作未恢复${background ? '；其他后台命令是否结束仍待确认' : ''}。原方案保留，不代表方案不成立。\n下一步：核对正常授权或策略修复途径，不自动重试；无需重新确认原业务方案。具体规则尚未核实${execution.unknowns?.length ? '：' + execution.unknowns.join('；') : '。'}${refusal ? '\n另有方案选择：' + (handoff.reason || handoff.question || handoff.text) + (handoff.options?.length ? '\n' + handoff.options.join('\n') : '') : ''}`
    : refusal
    ? `${handoff.original_plan ? '原计划：' + handoff.original_plan + '\n' : ''}执行端反馈：${handoff.reason || handoff.text}\n${handoff.impact ? '影响：' + handoff.impact + '\n' : ''}${handoff.question || '需要你决定是否修改方案；目前尚未解决。'}${handoff.options?.length ? '\n' + handoff.options.map((v, i) => `${i + 1}. ${v}`).join('\n') : ''}`
    : review
      ? `审核意见：${handoff.reason || handoff.text}\n${handoff.evidence?.length ? '核查依据：' + handoff.evidence.join('；') + '\n' : ''}${handoff.suggested_changes ? '待修订/补证：' + handoff.suggested_changes + '\n' : ''}当前：受影响操作已暂停，尚未完成最终验收。下一步：在原会话补证或修订，由 Codex 结合上下文核查后处理。`
    : ['failed', 'timed_out', 'cancelled'].includes(event.status)
      ? `具体问题：${String(job.error || event.detail || '未提供原始错误，需要核对日志').slice(0, 3000)}\n${handoff?.completed ? '已完成：' + handoff.completed + '\n' : ''}当前：本轮已结束，最终验收未通过或未完成${background ? '；后台命令退出未确认' : ''}。\n下一步：保留已完成结果，核对原回执和失败日志后处理；只有需要改变目标或授权时才请你决定。`
    : restrictedWork
      ? `本轮仅处理诊断或不受阻工作；原操作未恢复，相关验收仍未完成。\n${noticeResult(event.result_text || job.error || event.detail)}`
    : ['needs_input', 'blocked'].includes(event.status)
    ? `${handoff?.completed ? '已完成：' + handoff.completed + '\n' : ''}${handoff?.question || handoff?.text || '需要核对原结果中的具体阻塞原因。'}${handoff?.options?.length ? '\n' + handoff.options.map((v, i) => `${i + 1}. ${v}`).join('\n') : ''}`
    : (event.execution_state || job.execution_state) === 'background_unconfirmed'
      ? `${handoff?.completed ? '已完成：' + handoff.completed + '\n' : ''}后台命令是否结束尚未确认，最终测试或运行验收还没有结论。`
    : noticeResult(event.result_text || job.error || event.detail) || '尚未取得具体结果说明，需要核对原任务回执。';
  return `${internal(`${checks.has(event.kind) ? '这是用户授权的验收派发。' : '这是后台事件，不是新的用户任务。'}${action}${choice}${refusalControl}${reviewControl}${executionControl}${background}${feedbackFirst}`)}\n${draft(label, content)}\n${compact}草稿摘自原结果，必须先领取回执并核验，再改写成具体完成内容与未完成项；禁止原样回复“已收到 event_id”或只报状态。单条命令退出0不能扩写成全部测试通过或业务完成。非阻塞的正常内部工作静默续接；失败、受阻或需要用户处理时先反馈具体问题，不能等诊断或下一轮完成才说。`;
}
function claimHost(data, generation) {
  const file = path.join(data, 'notification-host.json'), release = takeClaim(file + '.claim');
  if (!release) throw new Error('Notification host ownership is being changed');
  try {
    const previous = fs.existsSync(file) ? read(file) : null;
    if (previous?.generation === generation && alive(previous.pid)) throw Object.assign(new Error('A notifier already owns this host generation'), { duplicate: true });
    const host = { pid: process.pid, instance: crypto.randomUUID(), generation, started_at: new Date().toISOString(), build: process.env.CODEX_EXECUTOR_BUILD || null };
    save(file, host);
    return { host, owns: () => { try { return read(file).instance === host.instance; } catch { return false; } } };
  } finally { release(); }
}
async function deliverEvent(job, event, deliveryFile, send, options) {
  if (event.job_id !== job.job_id || !uuid(event.conversation_id) || event.conversation_id !== job.conversation_id || event.topic_id !== job.topic_id) throw new Error('Notice identity mismatch');
  const fastPrev = fs.existsSync(deliveryFile) ? (() => { try { return read(deliveryFile); } catch { return null; } })() : null;
  if (SETTLED_DELIVERY_STATES.has(fastPrev?.state)) return false;
  if (fastPrev?.state === 'uncertain' && fastPrev.action_required) {
    if (!(await options.reconcile?.(event, { deliveryCreatedAt: fastPrev.created_at || null, uncertain: true }))) return false;
  }
  const release = takeClaim(deliveryFile + '.claim'); if (!release) return false;
  try {
    const previous = fs.existsSync(deliveryFile) ? read(deliveryFile) : null;
    if (SETTLED_DELIVERY_STATES.has(previous?.state)) return false;
    if (['sending', 'uncertain'].includes(previous?.state)) {
      if (await options.reconcile?.(event, { deliveryCreatedAt: previous.created_at || null, uncertain: previous.state === 'uncertain' })) { save(deliveryFile, { ...previous, state: 'accepted', reconciled_at: new Date().toISOString() }); return false; }
      const action = 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.';
      if (previous.state !== 'uncertain' || previous.action_required !== action) {
        save(deliveryFile, { ...previous, state: 'uncertain', action_required: action });
      }
      return false;
    }
    if (notificationPolicy(job, event, options.now ?? Date.now()) === 'silent') {
      save(deliveryFile, { ...previous, state: 'suppressed', event_id: event.event_id, reason: 'Routine event retained locally; no host/model wakeup.' }); return false;
    }
    if (options.owns && !options.owns()) return false;
    const generation = options.generation || null;
    const attempts = previous?.generation === generation ? previous.attempts || 0 : 0;
    if (previous?.state === 'not_sent' && attempts >= 4) return false;
    if (previous?.state === 'not_sent' && previous.generation === generation && Date.parse(previous.next_attempt_at) > Date.now()) return false;
    const state = { event_id: event.event_id || job.job_id + ':legacy', job_id: job.job_id, conversation_id: job.conversation_id, sequence: event.sequence || 0, state: 'sending', sender_pid: process.pid, generation, attempts: attempts + 1, created_at: new Date().toISOString() };
    save(deliveryFile, state);
    try {
      let message;
      try {
        const resultFile = path.join(path.dirname(deliveryFile), event.schema === 2 ? '..' : '.', 'result.txt');
        const payload = (event.kind === 'terminal' || !event.schema) && fs.existsSync(resultFile) ? { ...event, result_text: fs.readFileSync(resultFile, 'utf8').slice(0, 6000) } : event;
        message = eventMessage(job, payload);
      } catch (error) { error.not_sent = true; throw error; }
      const result = await send(job.conversation_id, message);
      save(deliveryFile, { ...state, state: 'accepted', result }); return true;
    } catch (error) {
      if (await options.reconcile?.(event, { deliveryCreatedAt: state.created_at, uncertain: false })) { save(deliveryFile, { ...state, state: 'accepted', reconciled_at: new Date().toISOString(), warning: error.message }); return true; }
      const delays = options.retryDelays || [2000, 10000, 30000];
      const next = error.not_sent === true && attempts < delays.length ? new Date(Date.now() + delays[attempts]).toISOString() : null;
      save(deliveryFile, { ...state, state: error.not_sent === true ? 'not_sent' : 'uncertain', error: error.message, next_attempt_at: next });
      error.retry_at = next; throw error;
    }
  } finally { release(); }
}
async function deliver(broker, id, send, options = {}) {
  const job = broker.get(id), dir = path.dirname(broker.jobPath(id)); let events = notificationEvents(broker.jobPath(id));
  // Fast exit before scanning sibling jobs when every event (or legacy notice) is already settled.
  if (events.length) {
    const hasPending = events.some(e => {
      const f = e.file.replace(/\.json$/, '.delivery.json');
      if (!fs.existsSync(f)) return true;
      try { return !SETTLED_DELIVERY_STATES.has(read(f).state); } catch { return true; }
    });
    if (!hasPending) return false;
  } else {
    if (job.notification_schema === 2) return false;
    const noticeFile = path.join(dir, 'notice.json');
    if (!fs.existsSync(noticeFile)) return false;
    const legacyDelivery = path.join(dir, 'delivery.json');
    if (fs.existsSync(legacyDelivery)) {
      try { if (SETTLED_DELIVERY_STATES.has(read(legacyDelivery).state)) return false; } catch {}
    }
  }
  let newer = false, decisionRecorded = false, executionResolved = false;
  if (options.jobIndex) {
    const index = options.jobIndex.sync();
    const needDecisionDetail = Boolean(job.handoff?.requires_user_decision || job.execution_block);
    for (const [otherId, rawMeta] of index) {
      if (rawMeta.topic_id !== job.topic_id) continue;
      const meta = (needDecisionDetail && rawMeta.detailed === false && typeof options.jobIndex.ensureDetailed === 'function')
        ? (options.jobIndex.ensureDetailed(otherId) || rawMeta)
        : rawMeta;
      if (!newer && otherId !== id && meta.conversation_id === job.conversation_id && meta.created_at > job.created_at) newer = true;
      if (job.handoff?.requires_user_decision && !decisionRecorded && meta.refusal_job_id === id) decisionRecorded = true;
      if (job.execution_block && !executionResolved && meta.resume_blocked_ids?.includes(id)) executionResolved = true;
      if (newer && (!job.handoff?.requires_user_decision || decisionRecorded) && (!job.execution_block || executionResolved)) break;
    }
  } else {
    const siblingIds = fs.readdirSync(broker.jobs).filter(n => /^[a-f0-9]{24}$/.test(n));
    for (const n of siblingIds) {
      let next;
      try { next = read(broker.jobPath(n)); } catch { continue; }
      if (next.topic_id !== job.topic_id) continue;
      if (!newer && n !== id && next.conversation_id === job.conversation_id && next.created_at > job.created_at) newer = true;
      if (job.handoff?.requires_user_decision && !decisionRecorded && next.plan_decision?.refusal_job_id === id) decisionRecorded = true;
      if (job.execution_block && !executionResolved && next.execution_followup?.intent === 'resume_after_resolution' && next.execution_followup.blocked_job_ids?.includes(id)) executionResolved = true;
      if (newer && (!job.handoff?.requires_user_decision || decisionRecorded) && (!job.execution_block || executionResolved)) break;
    }
  }
  if (newer && (!job.handoff?.requires_user_decision || decisionRecorded) && (!job.execution_block || executionResolved)) {
    for (const event of events.filter(e => !['notification_check', 'parallel_check', 'subagent_check'].includes(e.kind))) {
      const file = event.file.replace(/\.json$/, '.delivery.json');
      if (!fs.existsSync(file) || read(file).state === 'not_sent') save(file, { state: 'superseded', event_id: event.event_id, reason: 'A newer job continued this matter.' });
    }
    events = events.filter(e => {
      if (['notification_check', 'parallel_check', 'subagent_check'].includes(e.kind)) return true;
      const file = e.file.replace(/\.json$/, '.delivery.json');
      return e.kind === 'silence_alert' && fs.existsSync(file) && ['sending', 'uncertain'].includes(read(file).state);
    });
    if (!events.length) return false; // Explicit diagnostics may use an old job; stale business notices may not.
  }
  if (!events.length) {
    if (job.notification_schema === 2) return false;
    const file = path.join(dir, 'notice.json'); if (!fs.existsSync(file)) return false;
    const notice = read(file);
    if (!terminal.has(job.status) || notice.status !== job.status) throw new Error('Notice identity mismatch');
    return deliverEvent(job, notice, path.join(dir, 'delivery.json'), send, options);
  }
  let sent = false;
  const last = events.at(-1);
  for (const event of events) {
    const file = event.file.replace(/\.json$/, '.delivery.json');
    if (event.kind === 'notification_alert') {
      const ledgerFile = path.join(path.dirname(broker.jobs), 'notification-alerts.json');
      const group = fs.existsSync(ledgerFile) && Object.values(read(ledgerFile).groups).find(g => g.alert_event === event.file);
      const outstanding = group && group.jobs.some(jobId => notificationEvents(broker.jobPath(jobId)).some(e => {
        if (!['terminal', 'execution_alert'].includes(e.kind)) return false;
        const delivery = e.file.replace(/\.json$/, '.delivery.json');
        return !fs.existsSync(delivery) || !['accepted', 'sent', 'superseded', 'suppressed'].includes(read(delivery).state);
      }));
      if (group && !outstanding) {
        // The original result may have been delivered earlier in this very drain.
        const release = takeClaim(file + '.claim');
        if (release) try {
          const prior = fs.existsSync(file) ? read(file) : null;
          if (!prior || prior.state === 'not_sent') save(file, { state: 'superseded', event_id: event.event_id, reason: 'Original results delivered before this alarm; no stale wakeup.' });
        } finally { release(); }
        // Unknown sends still require positive receipt reconciliation, never suppression/replay.
        sent = await deliverEvent(job, event, file, send, options) || sent;
        continue;
      }
    }
    // A quick task can finish before the debounce; show one final receipt, not stale running alerts.
    if (event !== last && !['notification_check', 'parallel_check', 'subagent_check'].includes(event.kind) && (last.kind === 'terminal' || (event.kind === 'started' && last.kind === 'session_ready')) && (!fs.existsSync(file) || read(file).state === 'not_sent')) { save(file, { state: 'superseded', event_id: event.event_id, superseded_by: last.event_id }); continue; }
    sent = await deliverEvent(job, event, file, send, options) || sent;
  }
  return sent;
}
function auditNotifications(broker, ids, options = {}) {
  const now = options.now ?? Date.now(), threshold = options.alertAfterMs ?? 60000;
  const file = path.join(path.dirname(broker.jobs), 'notification-alerts.json');
  const release = takeClaim(`${file}.claim`);
  if (!release) return fs.existsSync(file) ? read(file) : { schema: 1, groups: {} };
  try {
    const ledger = fs.existsSync(file) ? read(file) : { schema: 1, groups: {} }, issues = new Map(), touched = new Set();
    for (const id of ids) {
      let job; try { job = broker.get(id); } catch { continue; }
      for (const event of notificationEvents(broker.jobPath(id))) {
        // Alarms protect results and decisions, never routine progress or an alarm itself.
        if (!['terminal', 'execution_alert'].includes(event.kind)) continue;
        const dfile = event.file.replace(/\.json$/, '.delivery.json'), d = fs.existsSync(dfile) ? read(dfile) : { state: 'pending' };
        const age = now - Date.parse(event.created_at);
        const reason = d.state === 'uncertain' || (d.state === 'sending' && now - Date.parse(d.created_at) >= 90000) ? 'outcome_unknown' : d.state === 'not_sent' && d.attempts >= 4 ? 'retry_exhausted' : ['pending', 'not_sent'].includes(d.state) && age >= threshold ? 'delivery_overdue' : null;
        if (!reason) continue;
        const key = `${job.conversation_id}:notification_delivery`;
        if (!issues.has(key)) issues.set(key, { reason: 'notification_delivery', reasons: new Set(), jobs: new Set(), job, events: [] });
        const issue = issues.get(key); issue.jobs.add(id); issue.reasons.add(reason); issue.events.push(`${event.event_id}(state=${d.state},等待${Math.max(0, Math.floor(age / 1000))}秒,尝试${d.attempts || 0}次)`);
      }
    }
    let changed = false;
    for (const [key, issue] of issues) {
      touched.add(key); const previous = ledger.groups[key];
      if (previous?.state === 'open') {
        const jobs = [...new Set([...previous.jobs, ...issue.jobs])].sort();
        if (JSON.stringify(jobs) !== JSON.stringify(previous.jobs)) { previous.jobs = jobs; changed = true; }
        const reasons = [...new Set([...(previous.reasons || []), ...issue.reasons])].sort();
        if (JSON.stringify(reasons) !== JSON.stringify(previous.reasons)) { previous.reasons = reasons; changed = true; }
        continue; // One alert per root cause and originating chat, not per timer/job.
      }
      const episode = (previous?.episode || 0) + 1, digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
      const labels = { delivery_overdue: '待投递超过60秒', retry_exhausted: '发送前失败且重试耗尽', outcome_unknown: '发送结果不确定' };
      const event = publishNotification(broker.jobPath(issue.job.job_id), issue.job, `alert-${digest}-${episode}`, 'notification_alert', `通知异常：${[...issue.reasons].map(r => labels[r]).join('、')}；影响${issue.jobs.size}个任务 ${[...issue.jobs].slice(0, 3).join(', ')}；事件 ${issue.events.slice(0, 3).join(', ')}。原任务及已有结果已保留；不要重派任务。`);
      ledger.groups[key] = { state: 'open', reason: issue.reason, reasons: [...issue.reasons].sort(), episode, opened_at: new Date(now).toISOString(), jobs: [...issue.jobs].sort(), alert_job_id: issue.job.job_id, alert_event: event.file };
      changed = true;
    }
    for (const [key, group] of Object.entries(ledger.groups)) {
      if (group.state !== 'open' || touched.has(key)) continue;
      // Only resolve groups whose complete affected set was inspected this pass.
      if (!group.jobs.every(id => ids.has(id))) continue;
      const dfile = group.alert_event.replace(/\.json$/, '.delivery.json'), delivery = fs.existsSync(dfile) ? read(dfile) : { state: 'pending' };
      if (['sending', 'uncertain'].includes(delivery.state)) continue; // Unknown alert receipt also needs reconciliation.
      group.state = 'resolved'; group.resolved_at = new Date(now).toISOString(); changed = true;
      // The delayed original result is the recovery notification; keep health recovery local.
      if (!['sent', 'accepted', 'superseded', 'suppressed'].includes(delivery.state)) {
        save(dfile, { ...delivery, state: 'superseded', reason: 'Recovered before this alert was sent; no extra model wakeup.' });
      }
    }
    if (changed) save(file, ledger);
    if (typeof options.onAudited === 'function') options.onAudited(ids);
    return ledger;
  } finally {
    release();
  }
}
function isJobSettledForWatch(broker, id, options = {}) {
  const jobPath = broker.jobPath(id);
  const dir = path.dirname(jobPath);
  if (!fs.existsSync(jobPath)) {
    try {
      const st = fs.statSync(dir);
      const now = options.now ?? Date.now();
      return (now - st.mtimeMs) >= MISSING_JOB_GRACE_MS;
    } catch {
      return true;
    }
  }
  let job;
  try { job = broker.get(id); } catch { return false; }
  // Non-terminal jobs (queued/running/waiting_capacity/waiting_background) are NEVER retired regardless of elapsed duration (>24h/72h+).
  if (!job || !terminal.has(job.status)) return false;
  const rows = notificationEvents(jobPath);
  if (job.status === 'orphaned' && job.conversation_id && !rows.some(e => e.kind === 'execution_alert')) {
    return false;
  }
  if (job.notification_schema === 2) {
    if (rows.length === 0) {
      return fs.existsSync(path.join(dir, 'notice.json')) || !job.conversation_id;
    }
    if (!rows.some(e => e.kind === 'terminal') && job.status !== 'orphaned') return false;
    return rows.every(e => {
      const f = e.file.replace(/\.json$/, '.delivery.json');
      if (!fs.existsSync(f)) return false;
      try { return SETTLED_DELIVERY_STATES.has(read(f).state); } catch { return false; }
    });
  }
  if (rows.length === 0) {
    const noticeFile = path.join(dir, 'notice.json');
    if (!fs.existsSync(noticeFile)) return true;
    const legacyDelivery = path.join(dir, 'delivery.json');
    if (!fs.existsSync(legacyDelivery)) return false;
    try { return SETTLED_DELIVERY_STATES.has(read(legacyDelivery).state); } catch { return false; }
  }
  if (rows.some(e => ['recovered', 'progress'].includes(e.kind)) && !rows.some(e => e.kind === 'terminal')) {
    return false;
  }
  return rows.every(e => {
    const f = e.file.replace(/\.json$/, '.delivery.json');
    if (!fs.existsSync(f)) return false;
    try { return SETTLED_DELIVERY_STATES.has(read(f).state); } catch { return false; }
  });
}

function readJobAuditStateKey(broker, id) {
  let job;
  try { job = broker.get(id); } catch { return null; }
  if (!job) return null;
  const jobPath = broker.jobPath(id);
  const rows = notificationEvents(jobPath);
  const parts = [String(job.status || '')];
  for (const e of rows) {
    const f = e.file.replace(/\.json$/, '.delivery.json');
    if (!fs.existsSync(f)) {
      parts.push(`${e.event_id}:pending:0:0`);
      continue;
    }
    try {
      const d = read(f);
      parts.push(`${e.event_id}:${d.state || 'pending'}:${d.attempts || 0}:${d.action_required ? 1 : 0}:${d.generation || ''}`);
    } catch {
      parts.push(`${e.event_id}:unreadable:0:0`);
    }
  }
  return parts.join('|');
}

function classifyJobQuiescence(broker, id, generation = null) {
  let job;
  try { job = broker.get(id); } catch { return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null }; }
  if (!job || !terminal.has(job.status)) return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
  const jobPath = broker.jobPath(id);
  const notifDir = path.join(path.dirname(jobPath), 'notifications');
  try {
    if (fs.existsSync(notifDir) && fs.readdirSync(notifDir).some(n => n.endsWith('.claim'))) {
      return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
    }
  } catch {
    return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
  }
  const rows = notificationEvents(jobPath);
  if (job.status === 'orphaned' && job.conversation_id && !rows.some(e => e.kind === 'execution_alert')) {
    return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
  }
  if (rows.length === 0) return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
  if (job.notification_schema === 2 && !rows.some(e => e.kind === 'terminal') && job.status !== 'orphaned') {
    return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
  }
  let hasNotSent = false;
  let holdsOpenAlert = false;
  const parts = [String(job.status || '')];
  for (const e of rows) {
    const f = e.file.replace(/\.json$/, '.delivery.json');
    if (!fs.existsSync(f)) return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
    try {
      const d = read(f);
      parts.push(`${e.event_id}:${d.state || 'pending'}:${d.attempts || 0}:${d.action_required ? 1 : 0}:${d.generation || ''}`);
      if (SETTLED_DELIVERY_STATES.has(d.state)) continue;
      if (d.state === 'uncertain' && Boolean(d.action_required)) {
        if (['terminal', 'execution_alert', 'notification_alert'].includes(e.kind)) holdsOpenAlert = true;
        continue;
      }
      if (d.state === 'not_sent' && (d.generation || null) === (generation || null) && (d.attempts || 0) >= 4) {
        hasNotSent = true;
        if (['terminal', 'execution_alert'].includes(e.kind)) holdsOpenAlert = true;
        continue;
      }
      return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
    } catch {
      return { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
    }
  }
  return { quiescent: true, hasNotSent, holdsOpenAlert, stateKey: parts.join('|') };
}

function isJobQuiescentForWatch(broker, id, generation = null) {
  return classifyJobQuiescence(broker, id, generation).quiescent;
}

const SETTLED_WATCH_CACHE_SCHEMA = 1;

function readSettledSignature(broker, id) {
  const jobFile = broker.jobPath(id);
  const jobDir = path.dirname(jobFile);
  const notifDir = path.join(jobDir, 'notifications');
  try {
    const ds = fs.statSync(jobDir);
    const de = fs.readdirSync(jobDir).length;
    const js = fs.statSync(jobFile);
    let nm = 0;
    let ne = 0;
    try {
      const ns = fs.statSync(notifDir);
      const nextNm = Math.round(ns.mtimeMs * 1000);
      const nextNe = fs.readdirSync(notifDir).length;
      nm = nextNm;
      ne = nextNe;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
      nm = 0;
      ne = 0;
    }
    return {
      jm: Math.round(js.mtimeMs * 1000),
      js: js.size,
      nm,
      ne,
      dm: Math.round(ds.mtimeMs * 1000),
      de
    };
  } catch {
    return null;
  }
}

function settledSignatureMatches(cached, current) {
  return Boolean(
    cached && current
    && cached.jm === current.jm
    && cached.js === current.js
    && cached.nm === current.nm
    && cached.ne === current.ne
    && cached.dm === current.dm
    && cached.de === current.de
  );
}

function loadSettledWatchCache(file) {
  const map = new Map();
  if (!file || !fs.existsSync(file)) return map;
  try {
    const doc = read(file);
    if (doc?.schema !== SETTLED_WATCH_CACHE_SCHEMA || !doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries)) {
      return map;
    }
    for (const [id, sig] of Object.entries(doc.entries)) {
      if (!/^[a-f0-9]{24}$/.test(id) || !sig || typeof sig !== 'object') continue;
      if (Number.isFinite(sig.jm) && Number.isFinite(sig.js) && Number.isFinite(sig.nm) && Number.isFinite(sig.ne) && Number.isFinite(sig.dm) && Number.isFinite(sig.de)) {
        map.set(id, { jm: sig.jm, js: sig.js, nm: sig.nm, ne: sig.ne, dm: sig.dm, de: sig.de });
      }
    }
  } catch {}
  return map;
}

function createBootstrapScheduler(options = {}) {
  const budgetMs = Math.max(5, Number(options.budgetMs) || 80);
  const yieldMs = Math.max(0, options.yieldMs ?? 25);
  const active = [];
  let timer = null;
  let cursor = 0;
  let running = false;

  const scheduleNext = () => {
    if (running || timer || active.length === 0) return;
    timer = setTimeout(runSlice, yieldMs);
    timer.unref?.();
  };

  const runSlice = () => {
    timer = null;
    if (active.length === 0) return;
    running = true;
    try {
      const deadline = Date.now() + budgetMs;
      let steps = 0;
      while (active.length > 0 && (steps === 0 || Date.now() < deadline)) {
        if (cursor >= active.length) cursor = 0;
        const fn = active[cursor];
        let hasMore = false;
        try { hasMore = Boolean(fn(deadline)); } catch { hasMore = false; }
        steps += 1;
        const idx = active.indexOf(fn);
        if (idx === -1) {
          if (cursor >= active.length) cursor = 0;
        } else if (!hasMore) {
          active.splice(idx, 1);
          if (cursor > idx) cursor -= 1;
          if (cursor >= active.length) cursor = 0;
        } else {
          cursor = (idx + 1) % active.length;
        }
      }
    } finally {
      running = false;
    }
    if (active.length > 0) scheduleNext();
  };

  return {
    enqueue(fn) {
      if (typeof fn !== 'function') return;
      if (!active.includes(fn)) active.push(fn);
      scheduleNext();
    },
    remove(fn) {
      const idx = active.indexOf(fn);
      if (idx !== -1) {
        active.splice(idx, 1);
        if (cursor > idx) cursor -= 1;
        if (cursor >= active.length) cursor = 0;
      }
      if (active.length === 0 && timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };
}

function watch(broker, send, options = {}) {
  const pendingByRecipient = new Map(), recipientByJob = new Map(), timers = new Map(), offsets = new Map(), known = new Set(), tracked = new Set(), schema2Jobs = new Set(), orphanedPublished = new Set();
  const quiescentJobs = new Map(), auditedStateKeys = new Map(), awaitingJobJson = new Set();
  const canQuiesceUncertain = !options.reconcile || typeof options.eventsDirMtime === 'function';
  const currentEventsToken = () => (typeof options.eventsDirMtime === 'function' ? options.eventsDirMtime() : null);
  const wakeNotSentQuiescent = () => {
    for (const [qid, q] of quiescentJobs) {
      if (q.hasNotSent) {
        quiescentJobs.delete(qid);
        auditedStateKeys.delete(qid);
      }
    }
  };
  const bootstrapQueue = [];
  let draining = false, drainScheduled = false, reconcileTimer = null, closed = false, interval, watcher;
  const bootstrapBatchSize = Math.max(1, Number(options.bootstrapBatchSize) || 12);
  const bootstrapScheduler = options.bootstrapScheduler || createBootstrapScheduler({
    budgetMs: options.bootstrapBudgetMs,
    yieldMs: options.bootstrapYieldMs
  });
  const dataRoot = path.dirname(broker.jobs);
  const settledCacheFile = path.join(dataRoot, 'settled-watch-cache.json');
  const settledCache = loadSettledWatchCache(settledCacheFile);
  let settledCacheDirty = false;
  const flushSettledCache = () => {
    if (!settledCacheDirty || !fs.existsSync(dataRoot)) return;
    try {
      save(settledCacheFile, {
        schema: SETTLED_WATCH_CACHE_SCHEMA,
        updated_at: new Date().toISOString(),
        entries: Object.fromEntries(settledCache)
      }, { compact: true });
      settledCacheDirty = false;
    } catch {}
  };
  const markSettled = (id, sigBefore = null) => {
    if (!sigBefore) {
      tracked.delete(id);
      return;
    }
    const sigAfter = readSettledSignature(broker, id);
    if (!settledSignatureMatches(sigBefore, sigAfter)) {
      // Directory mutated during settlement check; keep tracked for next reconcile so no event can be missed.
      unmarkSettled(id);
      tracked.add(id);
      return;
    }
    tracked.delete(id);
    const prev = settledCache.get(id);
    if (!settledSignatureMatches(prev, sigAfter)) {
      settledCache.set(id, sigAfter);
      settledCacheDirty = true;
    }
  };
  const unmarkSettled = id => {
    if (settledCache.delete(id)) settledCacheDirty = true;
  };
  const jobIndex = createJobIndex(broker);
  const deliverOptions = { ...options, jobIndex };
  // Delivery slots bound native API calls, not execution jobs. Serialize one
  // conversation while allowing other recipients past a slow or timed-out host.
  const inFlight = new Set(), deliveryConcurrency = 4;
  const healthFile = path.join(dataRoot, 'notification-health.json');
  const health = { pid: process.pid, generation: options.generation || null, interval_ms: options.reconcileMs ?? 15000, last_delivery_at: null, watch_error: null };
  const heartbeat = () => { if (fs.existsSync(path.dirname(healthFile))) save(healthFile, { ...health, checked_at: new Date().toISOString(), tracked_jobs: tracked.size, pending_bootstrap: bootstrapQueue.length, closed }); };
  const recipientOf = id => {
    if (recipientByJob.has(id)) return recipientByJob.get(id);
    const meta = jobIndex.entries.get(id);
    if (meta && meta.conversation_id) { recipientByJob.set(id, meta.conversation_id); return meta.conversation_id; }
    const recipient = broker.get(id).conversation_id || id;
    recipientByJob.set(id, recipient);
    return recipient;
  };
  const enqueue = id => {
    if (closed) return;
    if (!fs.existsSync(broker.jobPath(id))) return;
    let recipient;
    try { recipient = recipientOf(id); }
    catch (error) { process.stderr.write(`${id}: ${error.message}\n`); return; }
    let bucket = pendingByRecipient.get(recipient);
    if (!bucket) { bucket = new Set(); pendingByRecipient.set(recipient, bucket); }
    bucket.add(id);
  };
  const scheduleDrain = () => {
    if (closed || drainScheduled) return;
    drainScheduled = true;
    setImmediate(() => { drainScheduled = false; drain(); });
  };
  const inspectAndTrack = id => {
    if (closed) return;
    const sigBefore = readSettledSignature(broker, id);
    const cached = settledCache.get(id);
    if (cached) {
      if (settledSignatureMatches(cached, sigBefore)) {
        tracked.delete(id);
        return;
      }
      // Signature changed or disappeared: fall through to full inspection.
      unmarkSettled(id);
    }
    if (isJobSettledForWatch(broker, id, options)) {
      awaitingJobJson.delete(id);
      markSettled(id, sigBefore);
      return;
    }
    if (!fs.existsSync(broker.jobPath(id))) awaitingJobJson.add(id);
    else awaitingJobJson.delete(id);
    unmarkSettled(id);
    tracked.add(id);
    enqueue(id);
  };
  const bootstrapStep = deadline => {
    if (closed) return false;
    if (options.owns && !options.owns()) { close(); return false; }
    let processed = 0;
    while (bootstrapQueue.length > 0 && processed < bootstrapBatchSize && (processed === 0 || Date.now() < deadline)) {
      if (closed) return false;
      const id = bootstrapQueue.shift();
      inspectAndTrack(id);
      processed += 1;
    }
    if (tracked.size > 0) void drain();
    if (bootstrapQueue.length > 0) return true;
    flushSettledCache();
    heartbeat();
    return false;
  };
  const scheduleBootstrap = () => {
    if (closed || bootstrapQueue.length === 0) return;
    bootstrapScheduler.enqueue(bootstrapStep);
  };
  const schedule = (id, delay = 300, urgent = false) => {
    if (closed) return;
    if (timers.has(id) && !urgent) return; // A busy log stream cannot postpone a progress event indefinitely.
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => { timers.delete(id); enqueue(id); void drain(); }, delay));
  };
  const adaptLegacy = id => {
    const job = broker.get(id); if (!job.conversation_id) return;
    if (job.notification_schema === 2) schema2Jobs.add(id);
    if (job.status === 'orphaned') {
      if (!orphanedPublished.has(id)) {
        publishNotification(broker.jobPath(id), job, 'orphaned-worker', 'execution_alert', '执行器进程已退出，但其后台子进程可能仍在运行。结果未知，需要核对进程归属与日志。');
        orphanedPublished.add(id);
      }
      return;
    }
    if (job.notification_schema === 2) {
      // A worker crash can persist a terminal state without ever running its finalizer.
      // However, worker() writes notice.json ONLY AFTER calling publishNotification('terminal'),
      // so an existing notice.json proves the terminal notice was already finalized (e.g. later pruned);
      // never synthesize a duplicate terminal event for an already-finalized job.
      const finalizedNotice = fs.existsSync(path.join(path.dirname(broker.jobPath(id)), 'notice.json'));
      if (terminal.has(job.status) && !finalizedNotice && !notificationEvents(broker.jobPath(id)).some(e => e.kind === 'terminal')) {
        publishNotification(broker.jobPath(id), job, 'terminal', 'terminal', job.error || '执行轮次已结束，请核对原回执与业务验收。');
      }
      return;
    }
    if (terminal.has(job.status)) {
      if (notificationEvents(broker.jobPath(id)).some(e => ['recovered', 'progress'].includes(e.kind))) publishNotification(broker.jobPath(id), job, 'terminal', 'terminal', job.error || '原执行轮次已结束，通知服务已恢复。');
      return;
    }
    publishNotification(broker.jobPath(id), job, `recovered-${options.generation || 'local'}`, 'recovered', '通知服务已恢复，沿用原任务与原会话，没有重新执行。');
    const file = path.join(path.dirname(broker.jobPath(id)), 'events.jsonl'); if (!fs.existsSync(file)) return;
    const stat = fs.statSync(file), offset = offsets.get(id) ?? stat.size;
    offsets.set(id, stat.size);
    if (stat.size > offset) {
      const progress = latestProgress(file);
      if (progress?.item_type === 'command_execution' && commandPhase(progress.command)) publishNotification(broker.jobPath(id), job, `legacy-${progress.item_id}-${progress.event_type}`, 'progress', `${commandPhase(progress.command)}状态变化：${progress.event_type}。`);
    }
  };
  const deliverOne = async id => {
    const eventsTokenBefore = currentEventsToken();
    try {
      adaptLegacy(id);
      const delivered = await deliver(broker, id, send, deliverOptions);
      if (delivered) health.last_delivery_at = new Date().toISOString();
      const sigBefore = readSettledSignature(broker, id);
      const job = broker.get(id);
      if (job.notification_schema === 2) schema2Jobs.add(id);
      if (isJobSettledForWatch(broker, id, options)) {
        quiescentJobs.delete(id);
        auditedStateKeys.delete(id);
        markSettled(id, sigBefore);
      } else {
        unmarkSettled(id);
        tracked.add(id);
        const eventsTokenAfter = currentEventsToken();
        const qInfo = (!delivered && canQuiesceUncertain && sigBefore && eventsTokenAfter === eventsTokenBefore)
          ? classifyJobQuiescence(broker, id, options.generation || null)
          : { quiescent: false, hasNotSent: false, holdsOpenAlert: false, stateKey: null };
        if (qInfo.quiescent && qInfo.stateKey && auditedStateKeys.get(id) === qInfo.stateKey) {
          quiescentJobs.set(id, { sig: sigBefore, eventsToken: eventsTokenBefore, hasNotSent: qInfo.hasNotSent, holdsOpenAlert: qInfo.holdsOpenAlert });
        } else {
          quiescentJobs.delete(id);
        }
      }
    }
    catch (error) {
      quiescentJobs.delete(id);
      auditedStateKeys.delete(id);
      unmarkSettled(id);
      tracked.add(id);
      process.stderr.write(`${id}: ${error.message}\n`);
      if (error.not_sent && error.retry_at) schedule(id, Math.max(0, Date.parse(error.retry_at) - Date.now()), true);
    }
  };
  const drain = () => {
    if (draining || closed) return;
    draining = true;
    try {
      for (const [recipient, bucket] of pendingByRecipient) {
        if (closed || (options.owns && !options.owns())) { close(); break; }
        if (inFlight.size >= deliveryConcurrency) break;
        if (inFlight.has(recipient)) continue;
        const id = bucket.values().next().value;
        if (!id) { pendingByRecipient.delete(recipient); continue; }
        bucket.delete(id);
        if (bucket.size === 0) pendingByRecipient.delete(recipient);
        inFlight.add(recipient);
        void deliverOne(id).finally(() => { inFlight.delete(recipient); scheduleDrain(); });
      }
    } finally { draining = false; }
  };
  const reconcile = () => {
    if (closed) return;
    if (options.owns && !options.owns()) { close(); return; }
    try {
      if (!watcher) attachWatch();
      // Read directory names for discovery, not every historical receipt every fifteen seconds.
      const diskNames = fs.readdirSync(broker.jobs).filter(id => /^[a-f0-9]{24}$/.test(id));
      const diskSet = new Set(diskNames);
      let discoveredNewJob = false;
      for (const id of diskNames) {
        if (!known.has(id)) {
          known.add(id);
          const hasJobFile = fs.existsSync(broker.jobPath(id));
          if (hasJobFile) {
            discoveredNewJob = true;
            jobIndex.invalidate(id);
          } else {
            awaitingJobJson.add(id);
          }
          const sigBefore = readSettledSignature(broker, id);
          if (isJobSettledForWatch(broker, id, options)) {
            awaitingJobJson.delete(id);
            markSettled(id, sigBefore);
          } else {
            unmarkSettled(id);
            tracked.add(id);
          }
        }
      }
      for (const id of Array.from(awaitingJobJson)) {
        if (!diskSet.has(id)) {
          awaitingJobJson.delete(id);
          continue;
        }
        if (fs.existsSync(broker.jobPath(id))) {
          awaitingJobJson.delete(id);
          discoveredNewJob = true;
          jobIndex.invalidate(id);
          recipientByJob.delete(id);
        }
      }
      if (discoveredNewJob) wakeNotSentQuiescent();
      // Clean up deleted job directories from in-memory state and persistent settled cache.
      for (const id of Array.from(known)) {
        if (!diskSet.has(id)) {
          known.delete(id);
          tracked.delete(id);
          quiescentJobs.delete(id);
          auditedStateKeys.delete(id);
          awaitingJobJson.delete(id);
          recipientByJob.delete(id);
          schema2Jobs.delete(id);
          orphanedPublished.delete(id);
          jobIndex.invalidate(id);
          unmarkSettled(id);
        }
      }
      for (const id of Array.from(settledCache.keys())) {
        if (!diskSet.has(id)) unmarkSettled(id);
      }
      const evToken = currentEventsToken();
      const isStillQuiescent = (id, sig) => {
        if (!canQuiesceUncertain) return false;
        const q = quiescentJobs.get(id);
        if (!q || !sig) return false;
        if (q.eventsToken === evToken && settledSignatureMatches(q.sig, sig)) return true;
        quiescentJobs.delete(id);
        return false;
      };
      const ids = new Set();
      for (const id of Array.from(tracked)) {
        if (!diskSet.has(id)) {
          tracked.delete(id);
          quiescentJobs.delete(id);
          auditedStateKeys.delete(id);
          continue;
        }
        const sigBefore = readSettledSignature(broker, id);
        if (isStillQuiescent(id, sigBefore)) continue;
        if (isJobSettledForWatch(broker, id, options)) {
          quiescentJobs.delete(id);
          auditedStateKeys.delete(id);
          awaitingJobJson.delete(id);
          markSettled(id, sigBefore);
        } else {
          unmarkSettled(id);
          ids.add(id);
        }
      }
      const isQuietInOpenGroup = id => {
        if (!diskSet.has(id)) return false;
        const sig = readSettledSignature(broker, id);
        if (!sig) return false;
        if (isStillQuiescent(id, sig)) {
          return quiescentJobs.get(id)?.holdsOpenAlert ? 'quiescent_root' : 'quiescent';
        }
        const cached = settledCache.get(id);
        if (cached && settledSignatureMatches(cached, sig)) return 'settled';
        return false;
      };
      const alertFile = path.join(dataRoot, 'notification-alerts.json');
      if (fs.existsSync(alertFile)) {
        for (const g of Object.values(read(alertFile).groups)) {
          if (g.state === 'open') {
            let hasAlertRoot = false;
            const checkQuiet = id => {
              const kind = isQuietInOpenGroup(id);
              if (kind === 'quiescent_root') hasAlertRoot = true;
              return Boolean(kind);
            };
            const allQuiet = g.jobs.length > 0 && g.jobs.every(checkQuiet) && (!g.alert_job_id || checkQuiet(g.alert_job_id));
            if (allQuiet && hasAlertRoot) continue;
            for (const id of g.jobs) {
              quiescentJobs.delete(id);
              ids.add(id);
              if (diskSet.has(id)) unmarkSettled(id);
            }
            if (g.alert_job_id && !g.jobs.includes(g.alert_job_id)) {
              quiescentJobs.delete(g.alert_job_id);
              if (diskSet.has(g.alert_job_id)) unmarkSettled(g.alert_job_id);
            }
          }
        }
      }
      const ledger = auditNotifications(broker, ids, {
        ...options,
        onAudited: auditedIds => {
          for (const id of auditedIds) {
            const key = readJobAuditStateKey(broker, id);
            if (key) auditedStateKeys.set(id, key);
          }
        }
      });
      for (const g of Object.values(ledger.groups)) {
        if (g.state === 'open') {
          if (g.alert_job_id && Boolean(isQuietInOpenGroup(g.alert_job_id))) continue;
          ids.add(g.alert_job_id);
          if (diskSet.has(g.alert_job_id)) unmarkSettled(g.alert_job_id);
        }
      }
      for (const id of ids) {
        if (diskSet.has(id)) { tracked.add(id); enqueue(id); }
      }
      flushSettledCache();
      heartbeat(); void drain();
    } catch (error) { health.watch_error = error.message; heartbeat(); process.stderr.write(`Local reconciliation: ${error.message}\n`); }
  };
  const scheduleReconcile = () => {
    if (closed || reconcileTimer) return;
    const delay = Math.min(500, Math.max(50, Math.floor(health.interval_ms / 4)));
    reconcileTimer = setTimeout(() => { reconcileTimer = null; reconcile(); }, delay);
  };
  const onChange = (_event, name) => {
    if (!name) { scheduleReconcile(); return; }
    const parts = String(name).split(/[\\/]/);
    if (/^[a-f0-9]{24}$/.test(parts[0]) && ((parts.length === 2 && ['notice.json', 'job.json', 'events.jsonl'].includes(parts[1])) || (parts.length === 3 && parts[1] === 'notifications' && /^\d{8}\.json$/.test(parts[2])))) {
      const isJobJson = parts.length === 2 && parts[1] === 'job.json';
      if (isJobJson) {
        jobIndex.invalidate(parts[0]);
        recipientByJob.delete(parts[0]);
        awaitingJobJson.delete(parts[0]);
      }
      // Modern schema-2 jobs emit explicit outbox files under notifications/ and do not consume events.jsonl.
      if (parts.length === 2 && parts[1] === 'events.jsonl' && schema2Jobs.has(parts[0])) return;
      const isNewJob = !known.has(parts[0]);
      if (isNewJob || isJobJson) {
        jobIndex.invalidate(parts[0]);
        wakeNotSentQuiescent();
      }
      unmarkSettled(parts[0]);
      quiescentJobs.delete(parts[0]);
      auditedStateKeys.delete(parts[0]);
      known.add(parts[0]); tracked.add(parts[0]);
      let urgent = parts[1] === 'notice.json';
      if (parts[1] === 'notifications') { try { urgent = read(path.join(broker.jobs, String(name))).kind === 'terminal'; } catch {} }
      schedule(parts[0], urgent ? 0 : 300, urgent);
    }
  };
  const watchFailed = error => {
    const changed = health.watch_error !== error.message;
    health.watch_error = error.message; health.watch_online = false;
    watcher?.close(); watcher = null;
    heartbeat(); // Local reconciliation remains alive, even if reattachment also fails.
    if (changed) process.stderr.write(`File watcher degraded; local reconciliation continues: ${error.message}\n`);
  };
  const attachWatch = () => {
    try {
      watcher = fs.watch(broker.jobs, { recursive: true }, onChange);
      watcher.on('error', watchFailed);
      if (health.watch_error) health.watch_recovered_at = new Date().toISOString();
      health.watch_error = null; health.watch_online = true;
    } catch (error) { watchFailed(error); }
  };
  attachWatch();
  // Subscribe before recovery scan, so completion during startup cannot be missed.
  // Prioritize uncached/non-terminal jobs first and verify cached settled entries in time-budgeted slices.
  const initialNames = fs.readdirSync(broker.jobs).filter(name => /^[a-f0-9]{24}$/.test(name));
  const initialSet = new Set(initialNames);
  for (const id of Array.from(settledCache.keys())) {
    if (!initialSet.has(id)) unmarkSettled(id);
  }
  // Hydrate lightweight index snapshot once (single sequential read, never reading per-job files) to prioritize non-terminal jobs first.
  if (initialNames.length > 32) {
    try { jobIndex.hydrateSnapshot(); } catch {}
  }
  const priorityNames = [];
  const cachedNames = [];
  for (const name of initialNames) {
    known.add(name);
    const meta = jobIndex.entries.get(name);
    const nonTerminalHint = meta && meta.status && !terminal.has(meta.status);
    if (!settledCache.has(name) || nonTerminalHint) priorityNames.push(name);
    else cachedNames.push(name);
  }
  const orderedInitial = [...priorityNames, ...cachedNames];
  if (orderedInitial.length <= 32) {
    for (const name of orderedInitial) inspectAndTrack(name);
    flushSettledCache();
  } else {
    for (const name of orderedInitial) bootstrapQueue.push(name);
    scheduleBootstrap();
  }
  const close = () => {
    if (closed) return;
    closed = true;
    watcher?.close();
    watcher = null;
    clearInterval(interval);
    bootstrapScheduler.remove(bootstrapStep);
    bootstrapQueue.length = 0;
    if (reconcileTimer) { clearTimeout(reconcileTimer); reconcileTimer = null; }
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    flushSettledCache();
    heartbeat();
  };
  interval = setInterval(reconcile, health.interval_ms);
  heartbeat(); void drain(); return { close, reconcile };
}
function sendDesktopBalloonAlert(title, body, options = {}) {
  if (typeof options.desktopNotify === 'function') {
    options.desktopNotify({ title, body });
    return true;
  }
  if (process.platform !== 'win32' || process.env.CODEX_EXECUTOR_TEST_ROOT) return false;
  try {
    const pwsh = options.pwsh || process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe';
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$ni = [System.Windows.Forms.NotifyIcon]::new()',
      '$ni.Icon = [System.Drawing.SystemIcons]::Warning',
      '$ni.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Warning',
      '$ni.BalloonTipTitle = $env:AGY_ALERT_TITLE',
      '$ni.BalloonTipText = $env:AGY_ALERT_BODY',
      '$ni.Visible = $true',
      '$ni.ShowBalloonTip(8000)',
      'Start-Sleep -Seconds 9',
      '$ni.Dispose()'
    ].join('; ');
    const child = spawn(pwsh, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, AGY_ALERT_TITLE: String(title || '').slice(0, 60), AGY_ALERT_BODY: String(body || '').slice(0, 240) }
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function notifyAgyHealthIfNeeded(broker, report, options = {}) {
  if (!broker?.jobs || !report?.agy_health) return false;
  const alertFile = path.join(path.dirname(broker.jobs), 'agy-auth-alert.json');
  const nowIso = new Date(options.now ?? Date.now()).toISOString();
  const prev = fs.existsSync(alertFile) ? read(alertFile) : null;
  const health = report.agy_health;

  if (health.alert_needed) {
    const incidentId = `${health.status}:${health.since || 'active'}`;
    if (prev?.notified && prev.incident_id === incidentId) return false;
    const title = health.status === 'auth_required'
      ? 'Antigravity 账号已掉线（需重新登录）'
      : 'Antigravity 额度查询异常';
    const body = health.status === 'auth_required'
      ? '检测到 Antigravity CLI 授权失效（已拦截自动弹浏览器）。请打开 CC Switch 检查账号，或运行 Mode.ps1 agy-login 登录恢复。'
      : `Antigravity 五桶额度已连续 ${health.consecutive_failures} 次查询失败（${String(health.last_error || '网络/认证异常').slice(0, 90)}）。请检查代理或 CC Switch。`;
    sendDesktopBalloonAlert(title, body, options);
    save(alertFile, {
      notified: true,
      incident_id: incidentId,
      status: health.status,
      last_error: health.last_error || null,
      notified_at: nowIso
    });
    return true;
  }

  if (health.status === 'healthy' && prev?.notified) {
    save(alertFile, { ...prev, notified: false, resolved_at: nowIso });
  }
  return false;
}

function notifyAgyQuotaUsageIfNeeded(broker, report, options = {}) {
  const alert = report?.agy_usage_alert;
  if (!broker?.jobs || !alert?.alert_key) return false;
  const alertFile = path.join(path.dirname(broker.jobs), 'agy-quota-alert.json');
  const nowIso = new Date(options.now ?? Date.now()).toISOString();
  const prev = fs.existsSync(alertFile) ? read(alertFile) : { notified_keys: [] };
  const known = Array.isArray(prev?.notified_keys) ? prev.notified_keys : [];
  if (known.includes(alert.alert_key)) return false;
  sendDesktopBalloonAlert(alert.title || 'Antigravity 额度消耗提醒', alert.message, options);
  save(alertFile, {
    notified_keys: [...known.slice(-24), alert.alert_key],
    last_alert: alert,
    notified_at: nowIso
  });
  return true;
}

function runScheduledMaintenanceInChild(payload, options = {}) {
  const timeoutMs = Math.max(10000, Number(options.maintenanceTimeoutMs) || 15 * 60 * 1000);
  return new Promise(resolve => {
    let settled = false;
    let stderr = '';
    let child;
    try {
      child = spawn(process.execPath, [__filename, '--run-scheduled-maintenance'], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
        env: { ...process.env }
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || String(err) });
      return;
    }
    if (typeof options.onChild === 'function') options.onChild(child);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof options.onChild === 'function') options.onChild(null);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: `scheduled maintenance timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.stdin.on('error', () => {});
    child.once('error', err => finish({ ok: false, error: err?.message || String(err) }));
    child.once('close', code => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim() || `scheduled maintenance exited with code ${code}` });
    });
    try {
      child.stdin.end(JSON.stringify(payload));
    } catch (err) {
      try { child.kill(); } catch {}
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

function startQuotaSyncLoop(broker, options = {}) {
  const intervalMs = options.intervalMs ?? 120000;
  const initialDelayMs = options.initialDelayMs ?? 1500;
  const failureBackoffMs = Math.max(60000, Number(options.maintenanceFailureBackoffMs) || 15 * 60 * 1000);
  const getNowMs = () => (typeof options.now === 'function' ? options.now() : (options.now ?? options.nowMs ?? Date.now()));
  const runMaint = typeof options.runMaintenanceImpl === 'function' ? options.runMaintenanceImpl : runScheduledMaintenanceInChild;
  let closed = false, running = false, initTimer = null, timer = null, maintenanceChild = null, maintenancePromise = null, maintenanceCooldownUntil = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    if (initTimer) clearTimeout(initTimer);
    if (timer) clearInterval(timer);
    if (maintenanceChild) { try { maintenanceChild.kill(); } catch {} maintenanceChild = null; }
    initTimer = null;
    timer = null;
  };
  const tick = async () => {
    if (closed || running) return null;
    if (options.owns && !options.owns()) { close(); return null; }
    running = true;
    let report = null;
    let pendingMaint = null;
    try {
      report = await broker.quota({ background: true });
      const alertOpts = { ...options, now: getNowMs() };
      try { notifyAgyHealthIfNeeded(broker, report, alertOpts); } catch {}
      try { notifyAgyQuotaUsageIfNeeded(broker, report, alertOpts); } catch {}
      try {
        const { defaultPolicyPath } = require('./routing-policy.cjs');
        const { reconcilePendingHandoffArchives } = require('./handoff.cjs');
        const policyPath = options.policyPath || defaultPolicyPath(broker?.settings || null);
        await reconcilePendingHandoffArchives({
          policyPath,
          scope: broker?.settings || null,
          nowMs: getNowMs()
        });
      } catch {}
      if (options.enableAutoPrune === true && !closed && !maintenancePromise) {
        try {
          const { defaultPolicyPath, loadRoutingPolicy, isScheduledBridgeMaintenanceDue } = require('./routing-policy.cjs');
          const policyPath = options.policyPath || defaultPolicyPath(broker?.settings || null);
          const policy = options.policy || (policyPath ? loadRoutingPolicy(policyPath) : null);
          const dataRoots = Array.isArray(options.dataRoots) && options.dataRoots.length
            ? options.dataRoots
            : (broker?.settings?.data ? [broker.settings.data] : (broker?.jobs ? [path.dirname(broker.jobs)] : []));
          const nowMs = getNowMs();
          if (nowMs >= maintenanceCooldownUntil) {
            const dueCheck = isScheduledBridgeMaintenanceDue({ dataRoots, policy, policyPath, nowMs });
            if (dueCheck.due && !closed) {
              // Run heavy multi-project filesystem pruning in an isolated child process without holding the quota-sync `running` lock.
              maintenancePromise = Promise.resolve()
                .then(() => (closed
                  ? { ok: true }
                  : runMaint(
                      {
                        dataRoots,
                        policy,
                        policyPath,
                        mcpConfigPath: options.mcpConfigPath || null,
                        sidecarPath: options.sidecarPath || null,
                        nowMs,
                        apply: true
                      },
                      {
                        maintenanceTimeoutMs: options.maintenanceTimeoutMs,
                        onChild: c => {
                          if (closed && c) {
                            try { c.kill(); } catch {}
                            maintenanceChild = null;
                            return;
                          }
                          maintenanceChild = c;
                        }
                      }
                    )))
                .then(res => {
                  if (!res?.ok && !closed) {
                    maintenanceCooldownUntil = getNowMs() + failureBackoffMs;
                    process.stderr.write(`Scheduled bridge maintenance: ${res?.error || 'unknown error'}\n`);
                  }
                })
                .catch(err => {
                  if (!closed) {
                    maintenanceCooldownUntil = getNowMs() + failureBackoffMs;
                    process.stderr.write(`Scheduled bridge maintenance: ${err?.message || err}\n`);
                  }
                })
                .finally(() => {
                  maintenancePromise = null;
                });
              pendingMaint = maintenancePromise;
            }
          }
        } catch (pruneErr) {
          process.stderr.write(`Scheduled bridge maintenance: ${pruneErr?.message || pruneErr}\n`);
        }
      }
    } catch (error) {
      process.stderr.write(`Shared quota sync: ${error.message}\n`);
      return null;
    } finally {
      running = false;
    }
    if (pendingMaint) await pendingMaint;
    return report;
  };
  initTimer = setTimeout(() => { initTimer = null; void tick(); }, initialDelayMs);
  initTimer.unref?.();
  timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref?.();
  return { close, tick };
}
const HOOK_IPC_MAX_LINE_BYTES = 16 * 1024 * 1024 + 16384;

function loadHookConfigFromMcp(configPath, configCache = null) {
  const st = fs.statSync(configPath);
  const cached = configCache?.get(configPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }
  const entry = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers['codex-executor'];
  const cleanProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODEX_EXECUTOR_')));
  const settings = config({ ...cleanProcessEnv, ...(entry?.env || {}) }, { tolerateMissingProject: true });
  const projects = Array.isArray(settings.projects) ? settings.projects : (settings.project ? [settings] : []);
  const { defaultPolicyPath } = require('./routing-policy.cjs');
  const hookOptions = {
    policyPath: defaultPolicyPath(settings) || undefined,
    skippedProjects: settings.skipped_projects || []
  };
  const next = { mtimeMs: st.mtimeMs, size: st.size, projects, hookOptions };
  if (configCache) configCache.set(configPath, next);
  return next;
}

function normalizeHookMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (m === 'origin' || m === '--origin-hook' || m === '-originhook') return '--origin-hook';
  if (m === 'context' || m === '--context-hook' || m === '-contexthook') return '--context-hook';
  if (m === 'post_tool' || m === '--post-tool-hook' || m === '-posttoolhook') return '--post-tool-hook';
  if (m === 'stop' || m === '--stop-hook' || m === '-stophook') return '--stop-hook';
  return null;
}

function executeHookInvocation({ mode, configPath = null, projectRoot = null, rawPayload = '', configCache = null } = {}) {
  const normalizedMode = normalizeHookMode(mode);
  if (!normalizedMode) throw new Error(`Unknown hook mode: ${mode}`);
  const failOpen = normalizedMode !== '--origin-hook';
  let payload = {};
  try {
    const text = typeof rawPayload === 'string' ? rawPayload : '';
    payload = text.trim() ? JSON.parse(text) : {};
    let project = projectRoot;
    let hookOptions;
    if (configPath) {
      const loaded = loadHookConfigFromMcp(configPath, configCache);
      project = loaded.projects;
      hookOptions = loaded.hookOptions;
    }
    const reply = normalizedMode === '--context-hook'
      ? contextHook(payload, project, hookOptions)
      : normalizedMode === '--post-tool-hook'
        ? postToolHook(payload, project, hookOptions)
        : normalizedMode === '--stop-hook'
          ? stopHook(payload, project, hookOptions)
          : originHook(payload, project, hookOptions);
    return { stdout: JSON.stringify(reply) + '\n', exit_code: 0 };
  } catch (error) {
    if (failOpen) {
      return { stdout: '{}\n', exit_code: 0 };
    }
    try {
      const { isStrictBridgeOnlyWorkspace, isCodexToolCall } = require('./router.cjs');
      if (!isCodexToolCall(payload) && isStrictBridgeOnlyWorkspace(payload?.workspacePaths || [])) {
        return { stdout: JSON.stringify({ decision: 'allow' }) + '\n', exit_code: 0 };
      }
    } catch {}
    return {
      stdout: JSON.stringify({ decision: 'deny', reason: `无法验证当前项目及任务身份，未执行：${error.message}` }) + '\n',
      exit_code: 0
    };
  }
}

function timingSafeTokenEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function startHookIpcServer({ dataRoot, build = null, owns = null, host = '127.0.0.1', port = 0, descriptorName = 'hook-ipc.json' } = {}) {
  if (!dataRoot || !fs.existsSync(dataRoot)) return null;
  const token = crypto.randomBytes(32).toString('hex');
  const descriptorFile = path.join(dataRoot, descriptorName);
  const configCache = new Map();
  let closed = false;
  let boundPort = 0;

  const cleanupDescriptor = () => {
    try {
      if (!fs.existsSync(descriptorFile)) return;
      const cur = read(descriptorFile);
      if (cur && cur.pid === process.pid && cur.token === token) {
        fs.unlinkSync(descriptorFile);
      }
    } catch {}
  };

  const server = net.createServer({ allowHalfOpen: false }, socket => {
    if (closed) { socket.destroy(); return; }
    socket.setNoDelay(true);
    socket.setTimeout(15000, () => { socket.destroy(); });
    const chunks = [];
    let totalBytes = 0;
    let handled = false;
    const handleLine = line => {
      if (handled) return;
      handled = true;
      try {
        if (owns && !owns()) {
          socket.end(JSON.stringify({ ok: false, error: 'ownership_lost' }) + '\n');
          close();
          return;
        }
        const req = JSON.parse(line);
        if (!req || !timingSafeTokenEqual(token, req.token)) {
          socket.destroy();
          return;
        }
        const res = executeHookInvocation({
          mode: req.mode,
          configPath: typeof req.config_path === 'string' && req.config_path ? req.config_path : null,
          projectRoot: typeof req.project_root === 'string' && req.project_root ? req.project_root : null,
          rawPayload: typeof req.payload === 'string' ? req.payload : '',
          configCache
        });
        socket.end(JSON.stringify({ ok: true, stdout: res.stdout, exit_code: res.exit_code }) + '\n');
      } catch (error) {
        try { socket.end(JSON.stringify({ ok: false, error: error.message }) + '\n'); } catch { socket.destroy(); }
      }
    };
    socket.on('data', chunk => {
      if (handled) return;
      totalBytes += chunk.length;
      if (totalBytes > HOOK_IPC_MAX_LINE_BYTES) {
        handled = true;
        socket.destroy();
        return;
      }
      chunks.push(chunk);
      const nl = chunk.indexOf(10);
      if (nl !== -1) {
        const buf = Buffer.concat(chunks);
        const lineEnd = buf.indexOf(10);
        handleLine(buf.subarray(0, lineEnd).toString('utf8'));
      }
    });
    socket.on('end', () => {
      if (!handled && totalBytes > 0) {
        handleLine(Buffer.concat(chunks).toString('utf8'));
      }
    });
    socket.on('error', () => { socket.destroy(); });
  });

  const close = () => {
    if (closed) return;
    closed = true;
    cleanupDescriptor();
    try { server.close(); } catch {}
  };

  server.on('error', error => {
    process.stderr.write(`Hook IPC server error: ${error.message}\n`);
    close();
  });

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      if (closed) {
        try { server.close(); } catch {}
        resolve({ port: 0, descriptorFile, token });
        return;
      }
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : 0;
      try {
        save(descriptorFile, {
          schema: 1,
          pid: process.pid,
          host,
          port: boundPort,
          token,
          build: build || null,
          started_at: new Date().toISOString()
        }, { compact: true });
      } catch (error) {
        close();
        reject(error);
        return;
      }
      server.unref();
      resolve({ port: boundPort, descriptorFile, token });
    });
  });
  ready.catch(() => {});

  return {
    ready,
    descriptorFile,
    get port() { return boundPort; },
    close
  };
}

module.exports = { originHook, contextHook, postToolHook, stopHook, executeHookInvocation, startHookIpcServer, deliver, watch, startQuotaSyncLoop, notifyAgyHealthIfNeeded, notifyAgyQuotaUsageIfNeeded, nativeSend, agentCall, httpPreflightConversation, resolveExactLsHttpCredentials, recordedReceipt, createReceiptCache, buildEventsStateToken, createJobIndex, createBootstrapScheduler, readSettledSignature, isJobSettledForWatch, isJobQuiescentForWatch, claimHost, eventMessage, notificationPolicy, notificationHeading, auditNotifications };
if (require.main === module) {
  if (process.argv[2] === '--run-scheduled-maintenance') {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', data => { input += data; });
    process.stdin.on('end', async () => {
      try {
        const { runScheduledBridgeMaintenanceIfDue } = require('./routing-policy.cjs');
        const { fetchConversationLifecycleSnapshot } = require('./handoff.cjs');
        const payload = input.trim() ? JSON.parse(input) : {};
        let conversationLifecycle = payload.conversationLifecycle ?? null;
        if (!conversationLifecycle) {
          try { conversationLifecycle = await fetchConversationLifecycleSnapshot(); }
          catch { conversationLifecycle = { available: false, reason: 'fetch_error', activeIds: [], archivedIds: [] }; }
        }
        runScheduledBridgeMaintenanceIfDue({
          dataRoots: Array.isArray(payload.dataRoots) ? payload.dataRoots : [],
          policy: payload.policy || null,
          policyPath: payload.policyPath || null,
          mcpConfigPath: payload.mcpConfigPath || null,
          sidecarPath: payload.sidecarPath || null,
          nowMs: Number.isFinite(payload.nowMs) ? payload.nowMs : Date.now(),
          apply: payload.apply !== false,
          conversationLifecycle
        });
      } catch (error) {
        process.stderr.write(`${error?.message || error}\n`);
        process.exitCode = 1;
      }
    });
  } else if (['--origin-hook', '--context-hook', '--post-tool-hook', '--stop-hook'].includes(process.argv[2])) {
    const mode = process.argv[2];
    let input = '';
    process.stdin.setEncoding('utf8'); process.stdin.on('data', data => { input += data; });
    process.stdin.on('end', () => {
      const configPath = process.argv[3] === '--config' ? process.argv[4] : null;
      const projectRoot = process.argv[3] === '--config' ? null : (process.argv[3] || null);
      const res = executeHookInvocation({ mode, configPath, projectRoot, rawPayload: input });
      process.stdout.write(res.stdout);
      if (res.exit_code) process.exitCode = res.exit_code;
    });
  } else {
    try {
      if (!process.env.ANTIGRAVITY_LS_ADDRESS) throw new Error('Native sidecar host address is required; run through Antigravity, not a guessed endpoint');
      const executable = process.env.CODEX_EXECUTOR_AGENTAPI;
      if (!executable || !fs.existsSync(executable)) throw new Error('CODEX_EXECUTOR_AGENTAPI must identify the installed native language_server.exe');
      const settings = config(process.env, { tolerateMissingProject: true });
      const projects = Array.isArray(settings.projects) ? settings.projects : (settings.project ? [settings] : []);
      if (settings.skipped_projects?.length) {
        process.stderr.write(`Sidecar shielded missing/unavailable registered projects: ${settings.skipped_projects.map(p => `${p.project} (${p.reason || p.status})`).join(', ')}\n`);
      }
      if (!settings.data || !fs.existsSync(settings.data)) throw new Error('No accessible runtime data directory for notification host');
      const generation = crypto.createHash('sha256').update(process.env.ANTIGRAVITY_LS_ADDRESS + '|' + (process.env.CODEX_EXECUTOR_BUILD || '')).digest('hex');
      const owner = claimHost(settings.data, generation);
      const eventDirectory = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ? path.resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, '../events') : null;
      const receiptCache = createReceiptCache();
      const bootstrapScheduler = createBootstrapScheduler({ budgetMs: 80, yieldMs: 25 });
      const eventsDirMtime = () => buildEventsStateToken(eventDirectory, receiptCache);
      const watchers = projects.map(p => watch(new Broker(p), (recipient, message) => nativeSend(executable, recipient, message), { generation, owns: owner.owns, bootstrapScheduler, eventsDirMtime, reconcile: (event, meta) => recordedReceipt(eventDirectory, event, receiptCache, meta) }));
      const quotaBrokerSettings = projects[0] || { ...settings, project: settings.project || settings.data };
      const dataRoots = [...new Set([...projects.map(p => p.data), settings.data].filter(Boolean))];
      const quotaSync = startQuotaSyncLoop(new Broker(quotaBrokerSettings), {
        owns: owner.owns,
        dataRoots,
        mcpConfigPath: process.env.CODEX_EXECUTOR_REVIEW_CONFIG || null,
        enableAutoPrune: true
      });
      const hookIpc = startHookIpcServer({
        dataRoot: settings.data,
        build: process.env.CODEX_EXECUTOR_BUILD || null,
        owns: owner.owns
      });
      save(path.join(settings.data, 'notification-host.json'), {
        ...owner.host,
        projects: projects.map(p => p.project),
        skipped_projects: (settings.skipped_projects || []).map(p => ({ project: p.project, status: p.status, reason: p.reason })),
        watcher_count: watchers.length,
        shared_quota_sync: Boolean(quotaSync),
        hook_ipc: Boolean(hookIpc)
      });
      const shutdownAll = () => { hookIpc?.close(); quotaSync?.close(); for (const w of watchers) w.close(); ownership.close(); };
      const ownership = fs.watch(settings.data, (_event, name) => { if (String(name) === 'notification-host.json' && !owner.owns()) shutdownAll(); });
      ownership.on('error', error => { process.stderr.write(`Ownership watcher degraded; periodic fencing remains active: ${error.message}\n`); ownership.close(); });
      for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdownAll);
    } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = error.duplicate ? 0 : 1; }
  }
}
