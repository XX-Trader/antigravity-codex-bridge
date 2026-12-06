import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isValidConversationId } from './storage.mjs';

const BREAKDOWN_CACHE = new Map();
const BREAKDOWN_INFLIGHT = new Map();
const BREAKDOWN_FAIL_CACHE = new Map();
const BREAKDOWN_STABLE_TTL_MS = 60_000;
const BREAKDOWN_CHANGED_TTL_MS = 6_000;
const BREAKDOWN_FAIL_COOLDOWN_MS = 15_000;
const BREAKDOWN_MAX_CACHE = 24;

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
