import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';
import { createCdpOverlayBridge } from './cdp-bridge.mjs';
import {
  buildContextSnapshot,
  getContextBreakdownNonBlocking,
  loadContextGuardConfig,
  loadConversationHistoryAsync,
  resolveAppDataDir,
  updateContextSettingsAsync
} from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();

async function handleGetContext(data = {}) {
  const strict = data.strict === true || String(data.strict || '').trim() === '1';
  const lite = data.lite === true || String(data.lite || '').trim() === '1';
  const rawConv = String(data.conversationId || '').trim();
  const convId = strict ? rawConv : String(rawConv || app.config?.conversationId || '').trim();
  const appDataDir = resolveAppDataDir(process.env);
  const {
    config,
    handoff,
    diff_review: diffReview,
    source,
    policy_path: policyPath,
    state_path: statePath,
    bridge_root: bridgeRoot
  } = loadContextGuardConfig({ env: process.env });

  const baseSnap = buildContextSnapshot({
    conversationId: convId,
    strict,
    includeRecent: !lite,
    appDataDir,
    config,
    handoff,
    diffReview,
    configSource: source,
    policyPath,
    statePath,
    bridgeRoot
  });

  if (baseSnap.conversation_id && baseSnap.metrics?.available) {
    const breakdown = getContextBreakdownNonBlocking(
      baseSnap.conversation_id,
      baseSnap.metrics.latest_context_tokens || 0,
      { env: process.env, appDataDir }
    );
    if (breakdown) baseSnap.breakdown = breakdown;
  }

  return baseSnap;
}

async function handleGetHistory(data = {}) {
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const appDataDir = resolveAppDataDir(process.env);
  const maxPoints = data.maxPoints !== undefined ? Number(data.maxPoints) : undefined;
  return loadConversationHistoryAsync(convId, { appDataDir, maxPoints });
}

async function handleUpdateSettings(data = {}) {
  return updateContextSettingsAsync(data || {}, { env: process.env });
}

let cdpBridge = null;

async function handleSubmitChat(data = {}) {
  if (!cdpBridge || typeof cdpBridge.submitChat !== 'function') {
    return { ok: false, submitted: false, reason: 'cdp_disabled' };
  }
  return cdpBridge.submitChat(data || {});
}

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));
app.api('/api/context', (data = {}) => handleGetContext(data), 'GET');
app.api('/api/history', (data = {}) => handleGetHistory(data), 'GET');
app.api('/api/settings', (data = {}) => handleUpdateSettings(data), 'POST');
app.api('/api/submit-chat', (data = {}) => handleSubmitChat(data), 'POST');

app.run();

const isTestEnv = String(process.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid';
if (!isTestEnv) {
  cdpBridge = createCdpOverlayBridge({
    getContext: handleGetContext,
    getHistory: handleGetHistory,
    updateSettings: handleUpdateSettings
  });
  cdpBridge.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(0), 1800);
    force.unref?.();
    try { await cdpBridge.stop(); } catch {}
    clearTimeout(force);
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });
}
