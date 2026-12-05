import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';
import { buildContextSnapshot, loadContextGuardConfig, resolveAppDataDir } from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api('/api/context', (data = {}) => {
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const appDataDir = resolveAppDataDir(process.env);
  const { config, source, policy_path: policyPath, bridge_root: bridgeRoot } = loadContextGuardConfig({ env: process.env });
  return buildContextSnapshot({
    conversationId: convId,
    appDataDir,
    config,
    configSource: source,
    policyPath,
    bridgeRoot
  });
}, 'GET');

app.run();
