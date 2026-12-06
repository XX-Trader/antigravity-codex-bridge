import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT_DIR = resolve(__dirname, '..', '..');

export const DEFAULT_CONTEXT_GUARD = Object.freeze({
  enabled: true,
  mode: 'advisory',
  warn_tokens: 300000,
  critical_tokens: 420000,
  warn_tool_rounds: 45,
  checkpoint_triggers_critical: true,
  stop_auto_handoff: false
});

export const DEFAULT_HANDOFF = Object.freeze({
  archive_old_conversation: true,
  block_on_active_tasks: true,
  title_suffix_style: 'hash',
  inherit_model: true
});

export const DEFAULT_DIFF_REVIEW = Object.freeze({
  mode: 'auto',
  min_changed_lines: 40,
  min_changed_files: 3,
  complex_min_changed_lines: 150,
  complex_min_changed_files: 5,
  prefer_reviewer: 'auto'
});

const VALID_MODES = new Set(['off', 'advisory', 'strict']);
const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const BREAKDOWN_CACHE = new Map();
const BREAKDOWN_INFLIGHT = new Map();
const BREAKDOWN_FAIL_CACHE = new Map();
const BREAKDOWN_STABLE_TTL_MS = 60_000;
const BREAKDOWN_CHANGED_TTL_MS = 6_000;
const BREAKDOWN_FAIL_COOLDOWN_MS = 15_000;
const BREAKDOWN_MAX_CACHE = 24;
const TRANSCRIPT_METRICS_CACHE = new Map();
const TRANSCRIPT_HISTORY_CACHE = new Map();
const TRANSCRIPT_CACHE_MAX = 24;
const TRANSCRIPT_HISTORY_MAX_POINTS = 3000;
const RECENT_CONVS_CACHE = new Map();
const RECENT_CONVS_TTL_MS = 8_000;
const JSON_FILE_CACHE = new Map();
const GUARD_STATE_CACHE = new Map();
const STAT_CACHE_MAX = 32;
const STATE_WRITE_CHAINS = new Map();

function normalizeCachePath(filePath) {
  const abs = resolve(filePath);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isPidAliveForLock(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

function withFileLockSync(targetPath, fn, timeoutMs = 300) {
  if (!targetPath) return fn();
  const lockFile = `${targetPath}.lock`;
  const dir = dirname(targetPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fd = openSync(lockFile, 'wx');
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); }
      finally { closeSync(fd); }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') break;
      try {
        const info = JSON.parse(readFileSync(lockFile, 'utf8'));
        const stale = (info?.pid && !isPidAliveForLock(info.pid)) || (Number.isFinite(info?.at) && Date.now() - info.at > 5000);
        if (stale) { try { unlinkSync(lockFile); } catch {} continue; }
      } catch {
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > 5000) { try { unlinkSync(lockFile); } catch {} continue; }
        } catch { continue; }
      }
      if (Date.now() >= deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) { try { unlinkSync(lockFile); } catch {} }
  }
}

async function withFileLockAsync(targetPath, fn, timeoutMs = 400) {
  if (!targetPath) return fn();
  const lockFile = `${targetPath}.lock`;
  await mkdir(dirname(targetPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fh = await open(lockFile, 'wx');
      try { await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); }
      finally { await fh.close(); }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') break;
      try {
        const info = JSON.parse(await readFile(lockFile, 'utf8'));
        const stale = (info?.pid && !isPidAliveForLock(info.pid)) || (Number.isFinite(info?.at) && Date.now() - info.at > 5000);
        if (stale) { try { await unlink(lockFile); } catch {} continue; }
      } catch {
        try {
          const st = await stat(lockFile);
          if (Date.now() - st.mtimeMs > 5000) { try { await unlink(lockFile); } catch {} continue; }
        } catch { continue; }
      }
      if (Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, 12));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) { try { await unlink(lockFile); } catch {} }
  }
}

function readJsonCached(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const key = resolve(filePath);
  let st;
  try {
    st = statSync(key);
  } catch {
    JSON_FILE_CACHE.delete(key);
    return null;
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = JSON_FILE_CACHE.get(key);
  if (hit && hit.sig === sig) return hit.doc;
  try {
    const doc = JSON.parse(readFileSync(key, 'utf8'));
    if (JSON_FILE_CACHE.size >= STAT_CACHE_MAX) {
      const oldest = JSON_FILE_CACHE.keys().next().value;
      if (oldest !== undefined) JSON_FILE_CACHE.delete(oldest);
    }
    JSON_FILE_CACHE.set(key, { sig, doc });
    return doc;
  } catch {
    JSON_FILE_CACHE.delete(key);
    return null;
  }
}

function readGuardStateCached(statePath) {
  if (!statePath || !existsSync(statePath)) return null;
  const key = resolve(statePath).toLowerCase();
  let st;
  try {
    st = statSync(statePath);
  } catch {
    GUARD_STATE_CACHE.delete(key);
    return null;
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = GUARD_STATE_CACHE.get(key);
  if (hit && hit.sig === sig) return hit.doc;
  try {
    const doc = JSON.parse(readFileSync(statePath, 'utf8'));
    if (GUARD_STATE_CACHE.size >= STAT_CACHE_MAX) {
      const oldest = GUARD_STATE_CACHE.keys().next().value;
      if (oldest !== undefined) GUARD_STATE_CACHE.delete(oldest);
    }
    GUARD_STATE_CACHE.set(key, { sig, doc });
    return doc;
  } catch {
    GUARD_STATE_CACHE.delete(key);
    return null;
  }
}

function invalidateGuardStateCache(statePath) {
  if (!statePath) return;
  GUARD_STATE_CACHE.delete(resolve(statePath).toLowerCase());
}

function invalidateJsonFileCache(filePath) {
  if (!filePath) return;
  JSON_FILE_CACHE.delete(resolve(filePath));
}

function enqueueStateWrite(statePath, taskFn) {
  const key = resolve(statePath).toLowerCase();
  const prev = STATE_WRITE_CHAINS.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => taskFn());
  const cleanup = next.finally(() => {
    if (STATE_WRITE_CHAINS.get(key) === cleanup) STATE_WRITE_CHAINS.delete(key);
  });
  STATE_WRITE_CHAINS.set(key, cleanup);
  return next;
}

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

export function unescapePbtxtString(input) {
  if (typeof input !== 'string' || !input) return '';
  const bytes = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch !== '\\' || i + 1 >= input.length) {
      const code = input.codePointAt(i);
      const str = String.fromCodePoint(code);
      if (code > 0xffff) i += 1;
      for (const b of Buffer.from(str, 'utf8')) bytes.push(b);
      continue;
    }
    const next = input[i + 1];
    if (/[0-7]/.test(next)) {
      let oct = next;
      if (i + 2 < input.length && /[0-7]/.test(input[i + 2])) oct += input[i + 2];
      if (oct.length === 2 && i + 3 < input.length && /[0-7]/.test(input[i + 3])) oct += input[i + 3];
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    }
    if ((next === 'x' || next === 'X') && i + 3 < input.length && /^[0-9a-fA-F]{2}$/.test(input.slice(i + 2, i + 4))) {
      bytes.push(parseInt(input.slice(i + 2, i + 4), 16) & 0xff);
      i += 3;
      continue;
    }
    if (next === 'u' && i + 5 < input.length && /^[0-9a-fA-F]{4}$/.test(input.slice(i + 2, i + 6))) {
      const chStr = String.fromCharCode(parseInt(input.slice(i + 2, i + 6), 16));
      for (const b of Buffer.from(chStr, 'utf8')) bytes.push(b);
      i += 5;
      continue;
    }
    const simple = { n: 0x0a, r: 0x0d, t: 0x09, '"': 0x22, "'": 0x27, '\\': 0x5c }[next];
    if (simple !== undefined) {
      bytes.push(simple);
      i += 1;
      continue;
    }
    for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseAnnotationPbtxt(rawText) {
  if (typeof rawText !== 'string' || !rawText) return { title: '', archived: false };
  let title = '';
  const dq = rawText.match(/(?:^|[\r\n\s])title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (dq) title = unescapePbtxtString(dq[1]).trim();
  else {
    const sq = rawText.match(/(?:^|[\r\n\s])title\s*:\s*'((?:\\.|[^'\\])*)'/);
    if (sq) title = unescapePbtxtString(sq[1]).trim();
  }
  const archived = /(?:^|[\r\n\s])archived\s*:\s*true\b/i.test(rawText);
  return { title, archived };
}

function readFirstUserPromptSummary(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return '';
  let fd;
  try {
    const st = statSync(transcriptPath);
    if (!st.size) return '';
    fd = openSync(transcriptPath, 'r');
    const maxBytes = Math.min(st.size, 65536);
    const initialBytes = Math.min(maxBytes, 16384);
    const buf = Buffer.allocUnsafe(maxBytes);
    let readTotal = 0;
    const readChunk = targetEnd => {
      while (readTotal < targetEnd) {
        const n = readSync(fd, buf, readTotal, targetEnd - readTotal, readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
    };
    const scanText = (text, includeTail) => {
      const lines = text.split(/\r?\n/);
      const limit = Math.min(40, includeTail ? lines.length : Math.max(0, lines.length - 1));
      for (let i = 0; i < limit; i += 1) {
        const line = lines[i];
        if (!line || !line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.type === 'USER_INPUT' && typeof row.content === 'string' && row.content.trim()) {
          const clean = row.content.replace(/\s+/g, ' ').trim();
          return clean.length > 32 ? `${clean.slice(0, 31)}…` : clean;
        }
      }
      return '';
    };
    readChunk(initialBytes);
    const firstPass = scanText(buf.subarray(0, readTotal).toString('utf8'), readTotal >= st.size);
    if (firstPass) return firstPass;
    if (maxBytes > readTotal) {
      readChunk(maxBytes);
      return scanText(buf.subarray(0, readTotal).toString('utf8'), readTotal >= st.size);
    }
  } catch {} finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  return '';
}

export function readConversationMeta(appDataDir, convId, transcriptPath = null) {
  const result = { title: '', archived: false, title_source: 'id' };
  if (!isValidConversationId(convId)) return result;
  const annPath = join(appDataDir, 'annotations', `${convId}.pbtxt`);
  if (existsSync(annPath)) {
    try {
      const parsed = parseAnnotationPbtxt(readFileSync(annPath, 'utf8'));
      result.archived = parsed.archived;
      if (parsed.title) {
        result.title = parsed.title;
        result.title_source = 'annotation';
        return result;
      }
    } catch {}
  }
  const tp = transcriptPath || join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const firstPrompt = readFirstUserPromptSummary(tp);
  if (firstPrompt) {
    result.title = firstPrompt;
    result.title_source = 'first_prompt';
    return result;
  }
  result.title = `${convId.slice(0, 8)}…`;
  return result;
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
  if (raw.stop_auto_handoff !== undefined) {
    cg.stop_auto_handoff = Boolean(raw.stop_auto_handoff);
  }
  return cg;
}

function normalizeHandoffConfig(raw) {
  const hc = { ...DEFAULT_HANDOFF };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return hc;
  if (raw.archive_old_conversation !== undefined) hc.archive_old_conversation = Boolean(raw.archive_old_conversation);
  if (raw.block_on_active_tasks !== undefined) hc.block_on_active_tasks = Boolean(raw.block_on_active_tasks);
  if (raw.inherit_model !== undefined) hc.inherit_model = Boolean(raw.inherit_model);
  if (raw.title_suffix_style === 'hash' || raw.title_suffix_style === 'parens') hc.title_suffix_style = raw.title_suffix_style;
  return hc;
}

function normalizeDiffReviewConfig(raw, rawPools) {
  const dr = { ...DEFAULT_DIFF_REVIEW, strong_review_model: null };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const mode = String(raw.mode || '').trim().toLowerCase();
    if (['off', 'advisory', 'auto'].includes(mode)) dr.mode = mode;
    if (typeof raw.min_changed_lines === 'number' && Number.isFinite(raw.min_changed_lines)) dr.min_changed_lines = Math.floor(raw.min_changed_lines);
    if (typeof raw.min_changed_files === 'number' && Number.isFinite(raw.min_changed_files)) dr.min_changed_files = Math.floor(raw.min_changed_files);
    if (typeof raw.complex_min_changed_lines === 'number' && Number.isFinite(raw.complex_min_changed_lines)) dr.complex_min_changed_lines = Math.floor(raw.complex_min_changed_lines);
    if (typeof raw.complex_min_changed_files === 'number' && Number.isFinite(raw.complex_min_changed_files)) dr.complex_min_changed_files = Math.floor(raw.complex_min_changed_files);
    const pref = String(raw.prefer_reviewer || '').trim().toLowerCase();
    if (['auto', 'codex', 'subagent', 'pool'].includes(pref)) dr.prefer_reviewer = pref;
  }
  if (rawPools && typeof rawPools === 'object' && !Array.isArray(rawPools)) {
    for (const cfg of Object.values(rawPools)) {
      const m = String(cfg?.review_model || cfg?.default_model || '').trim();
      if (m) { dr.strong_review_model = m; break; }
    }
  }
  return dr;
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

async function writeJsonAtomicAsync(filePath, obj) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  await rename(tmpPath, filePath);
}

export function loadContextGuardConfig({ homeDir = homedir(), env = process.env } = {}) {
  const candidatePolicyPaths = [];
  if (typeof env?.CODEX_EXECUTOR_ROUTING_CONFIG === 'string' && env.CODEX_EXECUTOR_ROUTING_CONFIG.trim()) {
    candidatePolicyPaths.push(resolve(env.CODEX_EXECUTOR_ROUTING_CONFIG.trim()));
  }

  let bridgeRoot = null;
  let dataDir = null;
  const mcpPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
  const mcpDoc = readJsonCached(mcpPath);
  if (mcpDoc && typeof mcpDoc === 'object') {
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
  }

  for (const p of candidatePolicyPaths) {
    if (!p) continue;
    const policyDoc = readJsonCached(p);
    if (!policyDoc || typeof policyDoc !== 'object') continue;
    return {
      config: normalizeContextGuard(policyDoc?.context_guard),
      handoff: normalizeHandoffConfig(policyDoc?.handoff),
      diff_review: normalizeDiffReviewConfig(policyDoc?.diff_review, policyDoc?.agy_model_pools),
      source: 'routing-policy.json',
      policy_path: p,
      state_path: join(dirname(p), 'context-guard-state.json'),
      bridge_root: bridgeRoot
    };
  }

  const fallbackPolicyPath = candidatePolicyPaths[0] || (dataDir ? join(dirname(dataDir), 'routing-policy.json') : null);
  return {
    config: { ...DEFAULT_CONTEXT_GUARD },
    handoff: { ...DEFAULT_HANDOFF },
    diff_review: { ...DEFAULT_DIFF_REVIEW, strong_review_model: null },
    source: 'default',
    policy_path: fallbackPolicyPath,
    state_path: fallbackPolicyPath ? join(dirname(fallbackPolicyPath), 'context-guard-state.json') : null,
    bridge_root: bridgeRoot
  };
}

export function readConversationSnoozeState(statePath, convId) {
  if (!statePath || !convId) return false;
  const doc = readGuardStateCached(statePath);
  return Boolean(doc?.snoozed_conversations?.[convId]?.snoozed);
}

export function readConversationHandoffPrefs(statePath, convId) {
  if (!statePath || !convId) {
    return { has_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  const doc = readGuardStateCached(statePath);
  const pref = doc?.conversation_prefs?.[convId];
  if (!pref || typeof pref !== 'object') {
    return { has_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  }
  const autoHandoff = Boolean(pref.auto_handoff);
  const autoDiffReview = typeof pref.auto_diff_review === 'boolean' ? pref.auto_diff_review : null;
  const warnTokens = Number.isSafeInteger(pref.warn_tokens) && pref.warn_tokens >= 20000 ? pref.warn_tokens : null;
  const critTokens = Number.isSafeInteger(pref.critical_tokens) && pref.critical_tokens >= 40000 ? pref.critical_tokens : null;
  return {
    has_override: true,
    auto_handoff: autoHandoff,
    archive_old: autoHandoff,
    auto_diff_review: autoDiffReview,
    warn_tokens: warnTokens,
    critical_tokens: critTokens
  };
}

function mergeConversationThresholds(baseCfg, convPrefs) {
  const eff = { ...baseCfg };
  if (convPrefs?.warn_tokens !== null && convPrefs?.warn_tokens !== undefined) {
    eff.warn_tokens = convPrefs.warn_tokens;
  }
  if (convPrefs?.critical_tokens !== null && convPrefs?.critical_tokens !== undefined) {
    eff.critical_tokens = convPrefs.critical_tokens;
  }
  if (eff.critical_tokens < eff.warn_tokens + 20000) {
    eff.critical_tokens = eff.warn_tokens + 20000;
  }
  return eff;
}

function updateGuardStateFile(statePath, mutator, nowMs = Date.now()) {
  if (!statePath) return;
  withFileLockSync(statePath, () => {
    let doc = { schema: 1, conversations: {}, snoozed_conversations: {}, conversation_prefs: {}, updated_at: null };
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          doc = {
            schema: 1,
            conversations: parsed.conversations && typeof parsed.conversations === 'object' ? { ...parsed.conversations } : {},
            snoozed_conversations: parsed.snoozed_conversations && typeof parsed.snoozed_conversations === 'object' ? { ...parsed.snoozed_conversations } : {},
            conversation_prefs: parsed.conversation_prefs && typeof parsed.conversation_prefs === 'object' ? { ...parsed.conversation_prefs } : {},
            updated_at: parsed.updated_at || null
          };
        }
      } catch {}
    }
    mutator(doc);
    doc.updated_at = new Date(nowMs).toISOString();
    writeJsonAtomic(statePath, doc);
    invalidateGuardStateCache(statePath);
  });
}

function applyConvPrefMutation(doc, targetConvId, patch, baseCg, nowMs) {
  if (!targetConvId || !isValidConversationId(targetConvId)) return;
  const hasPrefFields =
    patch.auto_handoff !== undefined ||
    patch.archive_old !== undefined ||
    patch.auto_diff_review !== undefined ||
    patch.warn_tokens !== undefined ||
    patch.critical_tokens !== undefined;
  if (hasPrefFields) {
    const prev = doc.conversation_prefs[targetConvId] || { auto_handoff: false, archive_old: false, auto_diff_review: null };
    const nextAuto = patch.auto_handoff !== undefined ? Boolean(patch.auto_handoff) : Boolean(prev.auto_handoff);
    const nextArchive = nextAuto;
    let nextAutoDiffReview = typeof prev.auto_diff_review === 'boolean' ? prev.auto_diff_review : null;
    if (patch.auto_diff_review !== undefined) {
      nextAutoDiffReview = patch.auto_diff_review === null ? null : Boolean(patch.auto_diff_review);
    }
    let nextWarn = Number.isSafeInteger(prev.warn_tokens) ? prev.warn_tokens : null;
    let nextCrit = Number.isSafeInteger(prev.critical_tokens) ? prev.critical_tokens : null;
    const baseWarn = baseCg?.warn_tokens || DEFAULT_CONTEXT_GUARD.warn_tokens;
    const baseCrit = baseCg?.critical_tokens || DEFAULT_CONTEXT_GUARD.critical_tokens;

    if (patch.warn_tokens !== undefined) {
      const w = Math.round(Number(patch.warn_tokens) / 1000) * 1000;
      if (Number.isFinite(w) && w >= 40000 && w <= 1500000) {
        nextWarn = w;
        const effC = nextCrit ?? baseCrit;
        if (effC < nextWarn + 20000) nextCrit = Math.min(2000000, nextWarn + 20000);
      }
    }
    if (patch.critical_tokens !== undefined) {
      const c = Math.round(Number(patch.critical_tokens) / 1000) * 1000;
      if (Number.isFinite(c) && c >= 60000 && c <= 2000000) {
        const effW = nextWarn ?? baseWarn;
        nextCrit = Math.max(c, effW + 20000);
      }
    }

    doc.conversation_prefs[targetConvId] = {
      auto_handoff: nextAuto,
      archive_old: nextArchive,
      ...(nextAutoDiffReview !== null ? { auto_diff_review: nextAutoDiffReview } : {}),
      ...(nextWarn !== null ? { warn_tokens: nextWarn } : {}),
      ...(nextCrit !== null ? { critical_tokens: nextCrit } : {}),
      updated_at: new Date(nowMs).toISOString()
    };
    if (nextAuto) {
      delete doc.snoozed_conversations[targetConvId];
      if (doc.conversations[targetConvId]) {
        doc.conversations[targetConvId].stop_auto_handoff_count = 0;
      }
    }
  }
  if (patch.snooze_auto_handoff !== undefined) {
    if (patch.snooze_auto_handoff) {
      doc.snoozed_conversations[targetConvId] = { snoozed: true, updated_at: new Date(nowMs).toISOString() };
    } else {
      delete doc.snoozed_conversations[targetConvId];
      if (doc.conversations[targetConvId]) {
        doc.conversations[targetConvId].stop_auto_handoff_count = 0;
      }
    }
  }
  if (patch.stop_auto_handoff === true && doc.conversations[targetConvId]) {
    doc.conversations[targetConvId].stop_auto_handoff_count = 0;
  }
}

export function updateContextSettings(patch = {}, { homeDir = homedir(), env = process.env, nowMs = Date.now() } = {}) {
  const loaded = loadContextGuardConfig({ homeDir, env });
  const policyPath = loaded.policy_path;
  if (!policyPath) {
    return { ok: false, error: '未定位到 routing-policy.json，请先完成桥接配置。' };
  }

  const targetConvId = String(patch.conversation_id || patch.snooze_conversation_id || '').trim();
  const isPerConvScoped = Boolean(targetConvId && isValidConversationId(targetConvId));
  if (patch.scope === 'conversation' && !isPerConvScoped) {
    return { ok: false, error: '当前尚未创建会话，请先发送第一条消息后再调整本窗参数。' };
  }
  const writeGlobalThresholds = !isPerConvScoped || patch.scope === 'global';
  const mightMutatePolicy = Boolean(
    (writeGlobalThresholds && (patch.warn_tokens !== undefined || patch.critical_tokens !== undefined)) ||
    patch.stop_auto_handoff !== undefined ||
    (patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) ||
    patch.archive_old_conversation !== undefined
  );

  let policyDoc = {};
  let curCg = { ...DEFAULT_CONTEXT_GUARD };
  let curHandoff = { ...DEFAULT_HANDOFF };

  const applyPolicyReadWrite = () => {
    if (existsSync(policyPath)) {
      try {
        policyDoc = JSON.parse(readFileSync(policyPath, 'utf8')) || {};
      } catch {
        policyDoc = {};
      }
    }
    curCg = normalizeContextGuard(policyDoc.context_guard);
    curHandoff = normalizeHandoffConfig(policyDoc.handoff);
    let policyChanged = false;

    if (writeGlobalThresholds && patch.warn_tokens !== undefined) {
      const n = Math.round(Number(patch.warn_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 40000 && n <= 1500000) {
        curCg.warn_tokens = n;
        if (curCg.critical_tokens < curCg.warn_tokens + 20000) {
          curCg.critical_tokens = Math.min(2000000, curCg.warn_tokens + 20000);
        }
        policyChanged = true;
      }
    }
    if (writeGlobalThresholds && patch.critical_tokens !== undefined) {
      const n = Math.round(Number(patch.critical_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 60000 && n <= 2000000) {
        curCg.critical_tokens = Math.max(n, curCg.warn_tokens + 20000);
        policyChanged = true;
      }
    }
    if (patch.stop_auto_handoff !== undefined) {
      curCg.stop_auto_handoff = Boolean(patch.stop_auto_handoff);
      policyChanged = true;
    }
    if (patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) {
      curCg.mode = patch.mode.trim().toLowerCase();
      policyChanged = true;
    }
    if (patch.archive_old_conversation !== undefined) {
      curHandoff.archive_old_conversation = Boolean(patch.archive_old_conversation);
      policyChanged = true;
    }

    if (policyChanged) {
      policyDoc.context_guard = { ...(policyDoc.context_guard || {}), ...curCg };
      policyDoc.handoff = { ...(policyDoc.handoff || {}), ...curHandoff };
      writeJsonAtomic(policyPath, policyDoc);
      invalidateJsonFileCache(policyPath);
    }
  };

  if (mightMutatePolicy) withFileLockSync(policyPath, applyPolicyReadWrite);
  else applyPolicyReadWrite();

  const hasStatePatch = Boolean(
    loaded.state_path &&
    (
      (isPerConvScoped && (
        patch.auto_handoff !== undefined ||
        patch.archive_old !== undefined ||
        patch.auto_diff_review !== undefined ||
        patch.warn_tokens !== undefined ||
        patch.critical_tokens !== undefined ||
        patch.snooze_auto_handoff !== undefined
      )) ||
      patch.stop_auto_handoff === true
    )
  );
  if (hasStatePatch) {
    updateGuardStateFile(loaded.state_path, doc => {
      applyConvPrefMutation(doc, targetConvId, patch, curCg, nowMs);
    }, nowMs);
  }

  const savedPrefs = isPerConvScoped
    ? readConversationHandoffPrefs(loaded.state_path, targetConvId)
    : { has_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };

  return {
    ok: true,
    policy_path: policyPath,
    config: mergeConversationThresholds(curCg, savedPrefs),
    handoff: curHandoff,
    diff_review: normalizeDiffReviewConfig(policyDoc.diff_review, policyDoc.agy_model_pools),
    conversation_prefs: savedPrefs,
    snoozed: isPerConvScoped ? readConversationSnoozeState(loaded.state_path, targetConvId) : false
  };
}

export async function updateContextSettingsAsync(patch = {}, { homeDir = homedir(), env = process.env, nowMs = Date.now() } = {}) {
  const loaded = loadContextGuardConfig({ homeDir, env });
  const policyPath = loaded.policy_path;
  if (!policyPath) {
    return { ok: false, error: '未定位到 routing-policy.json，请先完成桥接配置。' };
  }

  const targetConvId = String(patch.conversation_id || patch.snooze_conversation_id || '').trim();
  const isPerConvScoped = Boolean(targetConvId && isValidConversationId(targetConvId));
  if (patch.scope === 'conversation' && !isPerConvScoped) {
    return { ok: false, error: '当前尚未创建会话，请先发送第一条消息后再调整本窗参数。' };
  }
  const writeGlobalThresholds = !isPerConvScoped || patch.scope === 'global';
  const mightMutatePolicy = Boolean(
    (writeGlobalThresholds && (patch.warn_tokens !== undefined || patch.critical_tokens !== undefined)) ||
    patch.stop_auto_handoff !== undefined ||
    (patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) ||
    patch.archive_old_conversation !== undefined
  );

  let policyDoc = {};
  let curCg = { ...DEFAULT_CONTEXT_GUARD };
  let curHandoff = { ...DEFAULT_HANDOFF };

  const applyPolicyReadWriteAsync = async () => {
    if (existsSync(policyPath)) {
      try {
        policyDoc = JSON.parse(await readFile(policyPath, 'utf8')) || {};
      } catch {
        policyDoc = {};
      }
    }
    curCg = normalizeContextGuard(policyDoc.context_guard);
    curHandoff = normalizeHandoffConfig(policyDoc.handoff);
    let policyChanged = false;

    if (writeGlobalThresholds && patch.warn_tokens !== undefined) {
      const n = Math.round(Number(patch.warn_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 40000 && n <= 1500000) {
        curCg.warn_tokens = n;
        if (curCg.critical_tokens < curCg.warn_tokens + 20000) {
          curCg.critical_tokens = Math.min(2000000, curCg.warn_tokens + 20000);
        }
        policyChanged = true;
      }
    }
    if (writeGlobalThresholds && patch.critical_tokens !== undefined) {
      const n = Math.round(Number(patch.critical_tokens) / 1000) * 1000;
      if (Number.isFinite(n) && n >= 60000 && n <= 2000000) {
        curCg.critical_tokens = Math.max(n, curCg.warn_tokens + 20000);
        policyChanged = true;
      }
    }
    if (patch.stop_auto_handoff !== undefined) {
      curCg.stop_auto_handoff = Boolean(patch.stop_auto_handoff);
      policyChanged = true;
    }
    if (patch.mode !== undefined && typeof patch.mode === 'string' && VALID_MODES.has(patch.mode.trim().toLowerCase())) {
      curCg.mode = patch.mode.trim().toLowerCase();
      policyChanged = true;
    }
    if (patch.archive_old_conversation !== undefined) {
      curHandoff.archive_old_conversation = Boolean(patch.archive_old_conversation);
      policyChanged = true;
    }

    if (policyChanged) {
      policyDoc.context_guard = { ...(policyDoc.context_guard || {}), ...curCg };
      policyDoc.handoff = { ...(policyDoc.handoff || {}), ...curHandoff };
      await writeJsonAtomicAsync(policyPath, policyDoc);
      invalidateJsonFileCache(policyPath);
    }
  };

  if (mightMutatePolicy) {
    await enqueueStateWrite(policyPath, () => withFileLockAsync(policyPath, applyPolicyReadWriteAsync));
  } else {
    await applyPolicyReadWriteAsync();
  }

  let nextSnoozed = false;
  let nextPrefs = { has_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  const hasStatePatch = Boolean(
    loaded.state_path &&
    (
      (isPerConvScoped && (
        patch.auto_handoff !== undefined ||
        patch.archive_old !== undefined ||
        patch.auto_diff_review !== undefined ||
        patch.warn_tokens !== undefined ||
        patch.critical_tokens !== undefined ||
        patch.snooze_auto_handoff !== undefined
      )) ||
      patch.stop_auto_handoff === true
    )
  );
  if (hasStatePatch) {
    await enqueueStateWrite(loaded.state_path, () => withFileLockAsync(loaded.state_path, async () => {
      let doc = { schema: 1, conversations: {}, snoozed_conversations: {}, conversation_prefs: {}, updated_at: null };
      if (existsSync(loaded.state_path)) {
        try {
          const parsed = JSON.parse(await readFile(loaded.state_path, 'utf8'));
          if (parsed && typeof parsed === 'object') {
            doc = {
              schema: 1,
              conversations: parsed.conversations && typeof parsed.conversations === 'object' ? { ...parsed.conversations } : {},
              snoozed_conversations: parsed.snoozed_conversations && typeof parsed.snoozed_conversations === 'object' ? { ...parsed.snoozed_conversations } : {},
              conversation_prefs: parsed.conversation_prefs && typeof parsed.conversation_prefs === 'object' ? { ...parsed.conversation_prefs } : {},
              updated_at: parsed.updated_at || null
            };
          }
        } catch {}
      }
      applyConvPrefMutation(doc, targetConvId, patch, curCg, nowMs);
      doc.updated_at = new Date(nowMs).toISOString();
      nextSnoozed = Boolean(isPerConvScoped && doc.snoozed_conversations[targetConvId]?.snoozed);
      const savedPref = isPerConvScoped ? doc.conversation_prefs[targetConvId] : null;
      if (savedPref) {
        const autoHandoff = Boolean(savedPref.auto_handoff);
        nextPrefs = {
          has_override: true,
          auto_handoff: autoHandoff,
          archive_old: autoHandoff,
          auto_diff_review: typeof savedPref.auto_diff_review === 'boolean' ? savedPref.auto_diff_review : null,
          warn_tokens: Number.isSafeInteger(savedPref.warn_tokens) ? savedPref.warn_tokens : null,
          critical_tokens: Number.isSafeInteger(savedPref.critical_tokens) ? savedPref.critical_tokens : null
        };
      }
      await writeJsonAtomicAsync(loaded.state_path, doc);
      invalidateGuardStateCache(loaded.state_path);
    }));
  } else if (isPerConvScoped) {
    nextSnoozed = readConversationSnoozeState(loaded.state_path, targetConvId);
    nextPrefs = readConversationHandoffPrefs(loaded.state_path, targetConvId);
  }

  return {
    ok: true,
    policy_path: policyPath,
    config: mergeConversationThresholds(curCg, nextPrefs),
    handoff: curHandoff,
    diff_review: normalizeDiffReviewConfig(policyDoc.diff_review, policyDoc.agy_model_pools),
    conversation_prefs: nextPrefs,
    snoozed: nextSnoozed
  };
}

function createTranscriptParseState() {
  return {
    userTurns: 0,
    plannerResponses: 0,
    toolCallPlanners: 0,
    genericCount: 0,
    checkpointCount: 0,
    latestContextTokens: 0,
    maxContextTokens: 0,
    latestInputTokens: 0,
    latestCacheReadTokens: 0,
    latestOutputTokens: 0,
    sumInput: 0,
    sumCacheRead: 0,
    sumOutput: 0,
    latestModel: null,
    firstPlannerModel: null,
    modelAfterLastUser: null,
    sawUserInput: false,
    lastTimestamp: null,
    series: []
  };
}

function cloneTranscriptParseState(s) {
  return {
    userTurns: s.userTurns,
    plannerResponses: s.plannerResponses,
    toolCallPlanners: s.toolCallPlanners,
    genericCount: s.genericCount,
    checkpointCount: s.checkpointCount,
    latestContextTokens: s.latestContextTokens,
    maxContextTokens: s.maxContextTokens,
    latestInputTokens: s.latestInputTokens,
    latestCacheReadTokens: s.latestCacheReadTokens,
    latestOutputTokens: s.latestOutputTokens,
    sumInput: s.sumInput,
    sumCacheRead: s.sumCacheRead,
    sumOutput: s.sumOutput,
    latestModel: s.latestModel,
    firstPlannerModel: s.firstPlannerModel,
    modelAfterLastUser: s.modelAfterLastUser,
    sawUserInput: s.sawUserInput,
    lastTimestamp: s.lastTimestamp,
    series: s.series.slice()
  };
}

function consumeTranscriptLines(state, lines) {
  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    const rowTs = typeof row.created_at === 'string'
      ? row.created_at
      : (typeof row.timestamp === 'string' ? row.timestamp : null);
    if (rowTs) state.lastTimestamp = rowTs;

    if (row.type === 'USER_INPUT') {
      state.userTurns += 1;
      state.sawUserInput = true;
      state.modelAfterLastUser = null;
      continue;
    }

    if (row.type === 'CHECKPOINT') {
      state.checkpointCount += 1;
      state.series.push({ step: row.step_index ?? state.series.length + 1, tokens: state.latestContextTokens, is_checkpoint: true, ts: rowTs });
      continue;
    }

    if (row.type === 'GENERIC') {
      state.genericCount += 1;
      continue;
    }

    if (row.type === 'PLANNER_RESPONSE') {
      state.plannerResponses += 1;
      const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null;
      if (model) {
        if (!state.firstPlannerModel) state.firstPlannerModel = model;
        if (state.sawUserInput && !state.modelAfterLastUser) state.modelAfterLastUser = model;
        state.latestModel = model;
      }
      if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
        state.toolCallPlanners += 1;
      }
      const hasTokenFields = Number.isSafeInteger(row.input_tokens) || Number.isSafeInteger(row.cache_read_tokens);
      const inp = Number.isSafeInteger(row.input_tokens) && row.input_tokens > 0 ? row.input_tokens : 0;
      const cache = Number.isSafeInteger(row.cache_read_tokens) && row.cache_read_tokens > 0 ? row.cache_read_tokens : 0;
      const out = Number.isSafeInteger(row.output_tokens) && row.output_tokens > 0 ? row.output_tokens : 0;
      state.sumInput += inp;
      state.sumCacheRead += cache;
      state.sumOutput += out;
      if (hasTokenFields) {
        const ctx = inp + cache;
        state.latestContextTokens = ctx;
        state.latestInputTokens = inp;
        state.latestCacheReadTokens = cache;
        state.latestOutputTokens = out;
        if (ctx > state.maxContextTokens) state.maxContextTokens = ctx;
        state.series.push({ step: row.step_index ?? state.series.length + 1, tokens: ctx, is_checkpoint: false, ts: rowTs });
      }
    }
  }
}

function buildMetricsResult(transcriptPath, state) {
  const toolRounds = state.toolCallPlanners > 0
    ? state.toolCallPlanners
    : (state.genericCount > 0 ? Math.max(state.plannerResponses - state.userTurns, Math.ceil(state.genericCount / 2)) : 0);

  const cacheHitPercent = state.latestContextTokens > 0
    ? Math.round((state.latestCacheReadTokens / state.latestContextTokens) * 1000) / 10
    : 0;

  return {
    available: true,
    transcript_path: transcriptPath,
    latest_context_tokens: state.latestContextTokens,
    max_context_tokens: state.maxContextTokens,
    latest_input_tokens: state.latestInputTokens,
    latest_cache_read_tokens: state.latestCacheReadTokens,
    latest_output_tokens: state.latestOutputTokens,
    cache_hit_percent: cacheHitPercent,
    user_turns: state.userTurns,
    planner_responses: state.plannerResponses,
    tool_rounds: toolRounds,
    checkpoint_count: state.checkpointCount,
    primary_model: state.modelAfterLastUser || state.firstPlannerModel || state.latestModel || null,
    latest_model: state.latestModel,
    sum_input: state.sumInput,
    sum_cache_read: state.sumCacheRead,
    sum_output: state.sumOutput,
    total_billed_tokens: state.sumInput + state.sumCacheRead + state.sumOutput,
    last_timestamp: state.lastTimestamp,
    series_total: state.series.length,
    series: state.series.slice(-30)
  };
}

function readBufferSliceSync(filePath, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let fd;
  try {
    fd = openSync(filePath, 'r');
    let total = 0;
    while (total < length) {
      const n = readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === length ? buf : buf.subarray(0, total);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function inspectTranscriptMetrics(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) {
    return { available: false, reason: 'transcript_not_found' };
  }
  const cacheKey = normalizeCachePath(transcriptPath);
  let st;
  try {
    st = statSync(transcriptPath);
  } catch (error) {
    return { available: false, reason: error.message || 'transcript_read_error' };
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const ino = Number(st.ino || 0);
  const hit = TRANSCRIPT_METRICS_CACHE.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.data;
  }

  let state;
  let offset = 0;
  let buf;
  let headLen = hit?.headLen || 0;
  let headHex = hit?.headHex || '';
  let canIncremental = Boolean(
    hit &&
    hit.state &&
    st.size > hit.size &&
    hit.offset >= 0 &&
    hit.offset <= st.size &&
    (hit.ino === 0 || ino === 0 || hit.ino === ino)
  );

  if (canIncremental && hit.headLen > 0) {
    try {
      const actualHeadHex = readBufferSliceSync(transcriptPath, 0, hit.headLen).toString('hex');
      if (actualHeadHex !== hit.headHex) {
        canIncremental = false;
      }
    } catch {
      canIncremental = false;
    }
  }

  try {
    if (canIncremental) {
      state = hit.state;
      offset = hit.offset;
      buf = readBufferSliceSync(transcriptPath, offset, st.size - offset);
      if (headLen < 512 && st.size > headLen) {
        headLen = Math.min(st.size, 512);
        headHex = readBufferSliceSync(transcriptPath, 0, headLen).toString('hex');
      }
    } else {
      state = createTranscriptParseState();
      offset = 0;
      buf = readFileSync(transcriptPath);
      headLen = Math.min(buf.length, 512);
      headHex = headLen > 0 ? buf.subarray(0, headLen).toString('hex') : '';
    }
  } catch (error) {
    return { available: false, reason: error.message || 'transcript_read_error' };
  }

  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl >= 0) {
    const completeText = buf.subarray(0, lastNl).toString('utf8');
    consumeTranscriptLines(state, completeText.split(/\r?\n/));
    offset += lastNl + 1;
  }

  let effectiveState = state;
  const tailBuf = lastNl >= 0 ? buf.subarray(lastNl + 1) : buf;
  if (tailBuf.length > 0) {
    const tailStr = tailBuf.toString('utf8').trim();
    if (tailStr) {
      try {
        const parsedTail = JSON.parse(tailStr);
        if (parsedTail && typeof parsedTail === 'object') {
          effectiveState = cloneTranscriptParseState(state);
          consumeTranscriptLines(effectiveState, [tailStr]);
        }
      } catch {}
    }
  }

  const result = buildMetricsResult(transcriptPath, effectiveState);
  if (TRANSCRIPT_METRICS_CACHE.size >= TRANSCRIPT_CACHE_MAX) {
    const oldest = TRANSCRIPT_METRICS_CACHE.keys().next().value;
    if (oldest !== undefined) TRANSCRIPT_METRICS_CACHE.delete(oldest);
  }
  TRANSCRIPT_METRICS_CACHE.set(cacheKey, { sig, mtimeMs: st.mtimeMs, size: st.size, ino, headLen, headHex, offset, state, data: result });
  if (TRANSCRIPT_HISTORY_CACHE.size >= TRANSCRIPT_CACHE_MAX) {
    const oldestH = TRANSCRIPT_HISTORY_CACHE.keys().next().value;
    if (oldestH !== undefined) TRANSCRIPT_HISTORY_CACHE.delete(oldestH);
  }
  TRANSCRIPT_HISTORY_CACHE.set(cacheKey, { sig, points: effectiveState.series.slice() });
  return result;
}

export function downsampleSeries(points, maxPoints = 240) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const cap = Number.isFinite(maxPoints) && maxPoints >= 16 ? Math.floor(maxPoints) : 240;
  if (points.length <= cap) return points.slice();

  const keep = new Set([0, points.length - 1]);
  for (let i = 0; i < points.length; i += 1) {
    if (points[i]?.is_checkpoint) keep.add(i);
  }

  const remainingBudget = Math.max(4, cap - keep.size);
  const bucketCount = Math.max(2, Math.floor(remainingBudget / 2));
  const span = points.length - 2;
  const bucketSize = span / bucketCount;
  for (let b = 0; b < bucketCount; b += 1) {
    const start = 1 + Math.floor(b * bucketSize);
    const end = Math.min(points.length - 2, 1 + Math.floor((b + 1) * bucketSize) - 1);
    if (start > end) continue;
    let minIdx = start;
    let maxIdx = start;
    let minV = points[start]?.tokens ?? 0;
    let maxV = minV;
    for (let i = start + 1; i <= end; i += 1) {
      const v = points[i]?.tokens ?? 0;
      if (v < minV) { minV = v; minIdx = i; }
      if (v > maxV) { maxV = v; maxIdx = i; }
    }
    keep.add(minIdx);
    keep.add(maxIdx);
  }

  return Array.from(keep).sort((a, b) => a - b).map(i => points[i]);
}

function parseTranscriptSeriesText(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  let latestContextTokens = 0;
  const series = [];
  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const rowTs = typeof row.created_at === 'string'
      ? row.created_at
      : (typeof row.timestamp === 'string' ? row.timestamp : null);
    if (row.type === 'CHECKPOINT') {
      series.push({ step: row.step_index ?? series.length + 1, tokens: latestContextTokens, is_checkpoint: true, ts: rowTs });
      continue;
    }
    if (row.type === 'PLANNER_RESPONSE') {
      const hasTokenFields = Number.isSafeInteger(row.input_tokens) || Number.isSafeInteger(row.cache_read_tokens);
      if (!hasTokenFields) continue;
      const inp = Number.isSafeInteger(row.input_tokens) && row.input_tokens > 0 ? row.input_tokens : 0;
      const cache = Number.isSafeInteger(row.cache_read_tokens) && row.cache_read_tokens > 0 ? row.cache_read_tokens : 0;
      const ctx = inp + cache;
      latestContextTokens = ctx;
      series.push({ step: row.step_index ?? series.length + 1, tokens: ctx, is_checkpoint: false, ts: rowTs });
    }
  }
  return series;
}

export async function loadConversationHistoryAsync(convId, { appDataDir, maxPoints = TRANSCRIPT_HISTORY_MAX_POINTS } = {}) {
  const id = String(convId || '').trim();
  if (!isValidConversationId(id) || !appDataDir) {
    return { ok: false, error: 'invalid_conversation_id', conversation_id: id || null, total_points: 0, downsampled: false, points: [] };
  }
  const transcriptPath = join(appDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const cacheKey = normalizeCachePath(transcriptPath);
  let st;
  try {
    st = await stat(transcriptPath);
  } catch {
    return { ok: true, conversation_id: id, total_points: 0, downsampled: false, points: [] };
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  let points = null;
  const hit = TRANSCRIPT_HISTORY_CACHE.get(cacheKey);
  if (hit && hit.sig === sig) {
    points = hit.points;
  } else {
    try {
      const raw = await readFile(transcriptPath, 'utf8');
      points = parseTranscriptSeriesText(raw);
      if (TRANSCRIPT_HISTORY_CACHE.size >= TRANSCRIPT_CACHE_MAX) {
        const oldestH = TRANSCRIPT_HISTORY_CACHE.keys().next().value;
        if (oldestH !== undefined) TRANSCRIPT_HISTORY_CACHE.delete(oldestH);
      }
      TRANSCRIPT_HISTORY_CACHE.set(cacheKey, { sig, points });
    } catch (error) {
      return { ok: false, error: error.message || 'history_read_error', conversation_id: id, total_points: 0, downsampled: false, points: [] };
    }
  }

  const limit = Number.isFinite(Number(maxPoints)) && Number(maxPoints) > 0
    ? Math.min(TRANSCRIPT_HISTORY_MAX_POINTS, Math.max(30, Math.floor(Number(maxPoints))))
    : TRANSCRIPT_HISTORY_MAX_POINTS;
  const out = points.length > limit ? downsampleSeries(points, limit) : points;
  return {
    ok: true,
    conversation_id: id,
    total_points: points.length,
    downsampled: out.length < points.length,
    points: out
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

export function listRecentConversations(appDataDir, limit = 12, { bypassCache = false } = {}) {
  const brainDir = join(appDataDir, 'brain');
  if (!existsSync(brainDir)) return [];
  const cacheKey = `${brainDir}::${limit}`;
  const now = Date.now();
  if (!bypassCache) {
    const cached = RECENT_CONVS_CACHE.get(cacheKey);
    if (cached && now - cached.ts < RECENT_CONVS_TTL_MS) return cached.items;
  }
  const items = [];
  try {
    for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidConversationId(entry.name)) continue;
      const tp = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(tp)) continue;
      try {
        const st = statSync(tp);
        items.push({ id: entry.name, mtimeMs: st.mtimeMs, tp });
      } catch {}
    }
  } catch {}
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = items.slice(0, limit).map(it => {
    const meta = readConversationMeta(appDataDir, it.id, it.tp);
    return {
      id: it.id,
      title: meta.title,
      archived: meta.archived,
      updated_at: new Date(it.mtimeMs).toISOString()
    };
  });
  RECENT_CONVS_CACHE.set(cacheKey, { ts: now, items: out });
  return out;
}

function classifyChatChildBucket(child) {
  const raw = String(child?.name || child?.type || '').trim().toUpperCase().replace(/^\d+:\s*/, '');
  if (raw.includes('CHECKPOINT') || raw.includes('SUMMARY')) return 'checkpoint';
  if (raw.includes('PLANNER_RESPONSE') || raw.includes('ASSISTANT') || raw.includes('MODEL')) return 'assistant';
  if (raw.includes('USER_INPUT') || raw === 'USER') return 'user_input';
  return 'tool_results';
}

export function extractSimpleBreakdownFromMetadata(payload, targetTotalTokens = 0) {
  const list = Array.isArray(payload?.generatorMetadata)
    ? payload.generatorMetadata
    : (Array.isArray(payload?.response?.generatorMetadata) ? payload.response.generatorMetadata : []);
  if (!list.length) return null;

  let groups = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const g = list[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups;
    if (Array.isArray(g) && g.length > 0) {
      groups = g;
      break;
    }
  }
  if (!groups) return null;

  const raw = {
    tool_results: 0,
    assistant: 0,
    system_and_tools: 0,
    user_input: 0,
    checkpoint: 0
  };

  for (const g of groups) {
    const gType = String(g?.type || '').toUpperCase();
    const gName = String(g?.name || '').trim().toLowerCase();
    const gTokens = Math.max(0, Number(g?.numTokens || 0));
    const children = Array.isArray(g?.children) ? g.children : [];

    if (gType === 'TOKEN_TYPE_CHAT_MESSAGES' || gName === 'chat messages' || gName === 'messages') {
      if (children.length > 0) {
        let sum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          sum += tok;
          raw[classifyChatChildBucket(c)] += tok;
        }
        if (gTokens > sum) raw.user_input += (gTokens - sum);
      } else {
        raw.user_input += gTokens;
      }
    } else {
      raw.system_and_tools += gTokens;
    }
  }

  const rawSum = Object.values(raw).reduce((a, b) => a + b, 0);
  if (rawSum <= 0) return null;

  const alignTarget = targetTotalTokens >= rawSum * 0.5 ? targetTotalTokens : rawSum;
  const keys = ['tool_results', 'assistant', 'system_and_tools', 'user_input', 'checkpoint'];
  const labels = {
    tool_results: '工具输出',
    assistant: 'AI 回复',
    system_and_tools: '系统/工具/规则',
    user_input: '用户输入',
    checkpoint: '压缩摘要'
  };
  const colors = {
    tool_results: '#3b82f6',
    assistant: '#22c55e',
    system_and_tools: '#a855f7',
    user_input: '#f59e0b',
    checkpoint: '#ef4444'
  };

  const scaled = {};
  let assigned = 0;
  let maxKey = 'tool_results';
  for (const k of keys) {
    if (raw[k] > raw[maxKey]) maxKey = k;
    scaled[k] = raw[k] > 0 ? Math.floor((raw[k] * alignTarget) / rawSum) : 0;
    assigned += scaled[k];
  }
  scaled[maxKey] += Math.max(0, alignTarget - assigned);

  const items = keys
    .map(k => ({
      key: k,
      label: labels[k],
      color: colors[k],
      tokens: scaled[k],
      percent: alignTarget > 0 ? Math.round((scaled[k] / alignTarget) * 1000) / 10 : 0
    }))
    .filter(it => it.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  return {
    source: 'ls_rpc',
    total_tokens: alignTarget,
    items
  };
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  try { process.kill(n, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

export function discoverLocalLsEndpoint({ env = process.env, appDataDir = null } = {}) {
  const envAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr && envAddr !== 'test.invalid' && envCsrf) {
    const baseUrl = /^https?:\/\//i.test(envAddr) ? envAddr : `http://${envAddr}`;
    return { baseUrl, csrfToken: envCsrf };
  }
  if (!appDataDir) return null;
  const daemonDir = join(appDataDir, 'daemon');
  if (!existsSync(daemonDir)) return null;
  try {
    const files = readdirSync(daemonDir)
      .filter(f => /^hub_.*\.json$/i.test(f))
      .map(f => {
        const full = join(daemonDir, f);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files) {
      try {
        const doc = JSON.parse(readFileSync(f.full, 'utf8'));
        const csrfToken = String(doc?.csrfToken || doc?.csrf_token || '').trim();
        const httpPort = Number(doc?.httpPort || doc?.port) || 0;
        const pid = Number(doc?.pid) || 0;
        if (!csrfToken || !httpPort || !isPidAlive(pid)) continue;
        return { baseUrl: `http://127.0.0.1:${httpPort}`, csrfToken };
      } catch {}
    }
  } catch {}
  return null;
}

function recordBreakdownFailure(convId, nowMs = Date.now()) {
  if (!convId) return;
  if (BREAKDOWN_FAIL_CACHE.size >= BREAKDOWN_MAX_CACHE) {
    const oldest = BREAKDOWN_FAIL_CACHE.keys().next().value;
    if (oldest !== undefined) BREAKDOWN_FAIL_CACHE.delete(oldest);
  }
  BREAKDOWN_FAIL_CACHE.set(convId, nowMs);
}

export async function fetchReadOnlyContextBreakdown(convId, targetTotalTokens, {
  env = process.env,
  appDataDir = null,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now()
} = {}) {
  if (!isValidConversationId(convId) || typeof fetchImpl !== 'function') return null;
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid') return null;

  const cached = BREAKDOWN_CACHE.get(convId);
  if (cached) {
    const ageMs = nowMs - cached.ts;
    const tokenUnchanged = Math.abs(cached.tokens - targetTotalTokens) < 500;
    if ((tokenUnchanged && ageMs < BREAKDOWN_STABLE_TTL_MS) || (!tokenUnchanged && ageMs < BREAKDOWN_CHANGED_TTL_MS)) {
      return cached.data;
    }
  }

  // Single-flight deduplication: never stampede large (10MB+) trajectory metadata RPCs on 2s polling.
  if (BREAKDOWN_INFLIGHT.has(convId)) {
    return cached?.data || BREAKDOWN_INFLIGHT.get(convId);
  }

  const ep = discoverLocalLsEndpoint({ env, appDataDir });
  if (!ep) return cached?.data || null;

  const job = (async () => {
    try {
      const res = await fetchImpl(
        `${ep.baseUrl}/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': ep.csrfToken
          },
          body: JSON.stringify({ cascadeId: convId }),
          signal: AbortSignal.timeout(10000)
        }
      );
      if (!res?.ok) {
        recordBreakdownFailure(convId, nowMs);
        return cached?.data || null;
      }
      const payload = await res.json();
      const breakdown = extractSimpleBreakdownFromMetadata(payload, targetTotalTokens);
      if (breakdown) {
        BREAKDOWN_FAIL_CACHE.delete(convId);
        if (BREAKDOWN_CACHE.size >= BREAKDOWN_MAX_CACHE) {
          const oldest = BREAKDOWN_CACHE.keys().next().value;
          if (oldest !== undefined) BREAKDOWN_CACHE.delete(oldest);
        }
        BREAKDOWN_CACHE.set(convId, { ts: nowMs, tokens: targetTotalTokens, data: breakdown });
        return breakdown;
      }
      recordBreakdownFailure(convId, nowMs);
      return cached?.data || null;
    } catch {
      recordBreakdownFailure(convId, nowMs);
      // Keep stale breakdown on transient timeout so the UI bar never flickers/disappears.
      return cached?.data || null;
    } finally {
      BREAKDOWN_INFLIGHT.delete(convId);
    }
  })();

  BREAKDOWN_INFLIGHT.set(convId, job);
  return job;
}

export function getContextBreakdownNonBlocking(convId, targetTotalTokens, {
  env = process.env,
  appDataDir = null,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now()
} = {}) {
  if (!isValidConversationId(convId) || typeof fetchImpl !== 'function') return null;
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid') return null;

  const cached = BREAKDOWN_CACHE.get(convId);
  if (cached) {
    const ageMs = nowMs - cached.ts;
    const tokenUnchanged = Math.abs(cached.tokens - targetTotalTokens) < 500;
    if ((tokenUnchanged && ageMs < BREAKDOWN_STABLE_TTL_MS) || (!tokenUnchanged && ageMs < BREAKDOWN_CHANGED_TTL_MS)) {
      return cached.data;
    }
  }

  const failTs = BREAKDOWN_FAIL_CACHE.get(convId) || 0;
  const inCooldown = failTs > 0 && (nowMs - failTs) < BREAKDOWN_FAIL_COOLDOWN_MS;
  if (!inCooldown && !BREAKDOWN_INFLIGHT.has(convId)) {
    void fetchReadOnlyContextBreakdown(convId, targetTotalTokens, { env, appDataDir, fetchImpl, nowMs }).catch(() => {});
  }
  return cached?.data || null;
}

export function buildHandoffPromptText(modeScript) {
  return `当前会话上下文已偏重，请立即整理包含 6 个必需章节的结构化交接单（要求：① 原样继承上一棒仍有效的用户硬约束与踩坑记录，不得省略；② 若本窗包含关键截图或界面位置决策，用文字还原清楚；③ 若本任务建有独立 worktree 或 .tmp 临时文件，请在交接单中保留待清理清单以便最终收口合并后安全清理），然后运行 pwsh -NoProfile -File "${modeScript}" handoff --content-file "<交接单路径>" 无损换入清爽新窗并自动归档旧窗。`;
}

export function buildManualReviewPromptText(modeScript) {
  return `请立即对当前工作区未提交的源码改动执行零历史独立强模型审查：先运行 pwsh -NoProfile -File "${modeScript}" review-diff 生成干净审查包，再按改动类型与实时额度余量交由最强独立审查模型挑刺复核（普通项目及量化非策略代码优先在 Gemini 强模型与 Codex review_only 之间择优，严禁动用 Claude 池；仅量化策略编写核心代码可动用 Claude 强模型池），禁止当前写代码窗口直接自审。`;
}

export function buildContextSnapshot({
  conversationId,
  strict = false,
  includeRecent = true,
  appDataDir,
  config = DEFAULT_CONTEXT_GUARD,
  handoff = DEFAULT_HANDOFF,
  diffReview = { ...DEFAULT_DIFF_REVIEW, strong_review_model: null },
  configSource = 'default',
  policyPath = null,
  statePath = null,
  bridgeRoot = null,
  breakdown = null,
  nowMs = Date.now()
}) {
  const validId = isValidConversationId(conversationId);
  const needRecent = Boolean(includeRecent) || (!strict && !validId);
  const recent = needRecent ? listRecentConversations(appDataDir, 12) : [];
  const effectiveId = validId ? conversationId : (strict ? '' : (recent[0]?.id || ''));
  const isNewConversation = Boolean(strict && !validId);

  const transcriptPath = effectiveId
    ? join(appDataDir, 'brain', effectiveId, '.system_generated', 'logs', 'transcript.jsonl')
    : null;
  const metrics = effectiveId
    ? inspectTranscriptMetrics(transcriptPath)
    : {
        available: false,
        reason: isNewConversation ? 'new_conversation' : 'no_conversation',
        latest_context_tokens: 0,
        max_context_tokens: 0,
        latest_input_tokens: 0,
        latest_cache_read_tokens: 0,
        latest_output_tokens: 0,
        cache_hit_percent: 0,
        user_turns: 0,
        planner_responses: 0,
        tool_rounds: 0,
        checkpoint_count: 0,
        primary_model: null,
        latest_model: null,
        total_billed_tokens: 0,
        series_total: 0,
        series: []
      };
  const snoozed = effectiveId ? readConversationSnoozeState(statePath, effectiveId) : false;
  const convPrefs = effectiveId
    ? readConversationHandoffPrefs(statePath, effectiveId)
    : { has_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null, warn_tokens: null, critical_tokens: null };
  const effectiveDiffReviewEnabled = typeof convPrefs.auto_diff_review === 'boolean'
    ? convPrefs.auto_diff_review
    : (diffReview?.mode === 'auto');
  const effectiveConfig = mergeConversationThresholds(config, convPrefs);

  const classified = isNewConversation
    ? { level: 'green', reasons: ['新会话尚未开始，上下文 0 tokens'] }
    : (effectiveId && !metrics.available
      ? { level: 'green', reasons: ['新会话尚无模型响应，上下文 0 tokens'] }
      : classifyContextLevel(metrics, effectiveConfig));
  const activeMeta = effectiveId
    ? readConversationMeta(appDataDir, effectiveId, transcriptPath)
    : { title: isNewConversation ? '新对话' : '未选定会话', archived: false, title_source: 'none' };

  const modeScript = bridgeRoot
    ? join(bridgeRoot, 'scripts', 'Mode.ps1').replace(/\\/g, '/')
    : 'scripts/Mode.ps1';

  return {
    available: metrics.available,
    is_new_conversation: isNewConversation,
    conversation_id: effectiveId || null,
    conversation_title: activeMeta.title || null,
    conversation_archived: Boolean(activeMeta.archived),
    requested_conversation_id: conversationId || null,
    fallback_used: Boolean(!validId && effectiveId),
    level: classified.level,
    reasons: classified.reasons,
    config: effectiveConfig,
    handoff,
    diff_review: diffReview,
    effective_auto_diff_review: effectiveDiffReviewEnabled,
    conversation_prefs: convPrefs,
    snoozed_auto_handoff: snoozed,
    config_source: configSource,
    policy_path: policyPath,
    metrics,
    breakdown: breakdown || null,
    recent_conversations: recent,
    commands: {
      handoff: `pwsh -NoProfile -File "${modeScript}" handoff --content-file "<handoff.md>"`,
      recall: `pwsh -NoProfile -File "${modeScript}" recall --query "<关键词>" --deep`,
      review: `pwsh -NoProfile -File "${modeScript}" review-diff`,
      handoff_prompt: buildHandoffPromptText(modeScript),
      review_prompt: buildManualReviewPromptText(modeScript)
    },
    generated_at: new Date(nowMs).toISOString()
  };
}
