import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DEFAULT_CONTEXT_GUARD } from './constants.mjs';
import { isValidConversationId, normalizeCachePath } from './storage.mjs';

const TRANSCRIPT_METRICS_CACHE = new Map();
const TRANSCRIPT_HISTORY_CACHE = new Map();
const TRANSCRIPT_CACHE_MAX = 24;
const TRANSCRIPT_HISTORY_MAX_POINTS = 3000;
const RECENT_CONVS_CACHE = new Map();
const RECENT_CONVS_TTL_MS = 8_000;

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
