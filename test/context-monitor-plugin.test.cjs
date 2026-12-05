'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { inspectConversationContext, classifyContextLevel } = require('../src/context-guard.cjs');

const BASE_NOW = 1780308000000;
const CONV_ID = '77777777-7777-7777-7777-777777777777';

function makeFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'ctx-plugin-'));
  const appData = path.join(root, 'antigravity');
  const homeDir = path.join(root, 'home');
  const logsDir = path.join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, appData, homeDir, transcriptPath: path.join(logsDir, 'transcript.jsonl') };
}

test('context-monitor plugin manifests and UI assets are valid', () => {
  const pluginDir = path.resolve(__dirname, '..', 'plugins', 'context-monitor');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const sidecarPkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'sidecars', 'context_monitor', 'package.json'), 'utf8'));
  const sidecar = JSON.parse(fs.readFileSync(path.join(pluginDir, 'sidecars', 'context_monitor', 'sidecar.json'), 'utf8'));
  const html = fs.readFileSync(path.join(pluginDir, 'sidecars', 'context_monitor', 'index.html'), 'utf8');

  assert.equal(manifest.name, 'context-monitor');
  assert.equal(sidecarPkg.type, 'module');
  assert.equal(sidecar.has_web_ui, true);
  assert.equal(sidecar.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.match(html, /lamp-red/);
  assert.match(html, /lamp-yellow/);
  assert.match(html, /lamp-green/);
  assert.match(html, /\/api\/context/);
});

test('context-monitor lib.mjs stays 100% aligned with src/context-guard.cjs across green/yellow/red/checkpoint and custom policy', async t => {
  const { appData, homeDir, transcriptPath } = makeFixture(t);
  const libUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'lib.mjs')).href;
  const lib = await import(libUrl);

  // Fallback config when no mcp_config exists
  const fallbackCfg = lib.loadContextGuardConfig({ homeDir, env: {} });
  assert.equal(fallbackCfg.source, 'default');
  assert.equal(fallbackCfg.config.warn_tokens, 180000);

  // Custom routing-policy.json via mcp_config.json
  const dataDir = path.join(homeDir, 'runtime', 'proj');
  fs.mkdirSync(dataDir, { recursive: true });
  const policyPath = path.join(path.dirname(dataDir), 'routing-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({
    context_guard: {
      enabled: true,
      mode: 'strict',
      warn_tokens: 90000,
      critical_tokens: 150000,
      warn_tool_rounds: 20,
      checkpoint_triggers_critical: true
    }
  }), 'utf8');
  fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      'codex-executor': {
        args: [path.resolve(__dirname, '..', 'src', 'server.cjs')],
        env: { CODEX_EXECUTOR_DATA: dataDir }
      }
    }
  }), 'utf8');

  const loadedCfg = lib.loadContextGuardConfig({ homeDir, env: {} });
  assert.equal(loadedCfg.source, 'routing-policy.json');
  assert.equal(loadedCfg.config.mode, 'strict');
  assert.equal(loadedCfg.config.warn_tokens, 90000);
  assert.equal(loadedCfg.config.critical_tokens, 150000);

  // Write sample transcript with Plan -> Execute model switch and CHECKPOINT
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'analyze' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, model: 'planner-expert-high', input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 400, tool_calls: [{ name: 'read_file' }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, model: 'executor-mid-model', input_tokens: 5000, cache_read_tokens: 115000, output_tokens: 300, tool_calls: [{ name: 'edit_file' }] })
  ].join('\n') + '\n', 'utf8');

  const snapYellow = lib.buildContextSnapshot({
    conversationId: CONV_ID,
    appDataDir: appData,
    config: loadedCfg.config,
    configSource: loadedCfg.source,
    policyPath: loadedCfg.policy_path,
    nowMs: BASE_NOW
  });
  const guardCore1 = inspectConversationContext(transcriptPath);
  const guardLevel1 = classifyContextLevel(guardCore1, loadedCfg.config);

  assert.equal(snapYellow.level, guardLevel1.level);
  assert.equal(snapYellow.level, 'yellow');
  assert.equal(snapYellow.metrics.latest_context_tokens, guardCore1.latest_context_tokens);
  assert.equal(snapYellow.metrics.primary_model, guardCore1.primary_model);
  assert.equal(snapYellow.metrics.primary_model, 'planner-expert-high');
  assert.equal(snapYellow.metrics.series.length, 2);
  assert.equal(snapYellow.metrics.cache_hit_percent, 95.8);

  // Add CHECKPOINT -> must upgrade both to red
  fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'CHECKPOINT', step_index: 4, content: 'compacted' }) + '\n', 'utf8');
  const snapRed = lib.buildContextSnapshot({
    conversationId: CONV_ID,
    appDataDir: appData,
    config: loadedCfg.config,
    configSource: loadedCfg.source,
    nowMs: BASE_NOW + 1000
  });
  const guardCore2 = inspectConversationContext(transcriptPath);
  const guardLevel2 = classifyContextLevel(guardCore2, loadedCfg.config);

  assert.equal(snapRed.level, guardLevel2.level);
  assert.equal(snapRed.level, 'red');
  assert.equal(snapRed.metrics.checkpoint_count, 1);

  // Path traversal attempt must be rejected and safely fall back
  const safeSnap = lib.buildContextSnapshot({
    conversationId: '..\\..\\etc',
    appDataDir: appData,
    config: loadedCfg.config,
    nowMs: BASE_NOW + 2000
  });
  assert.equal(safeSnap.fallback_used, true);
  assert.equal(safeSnap.conversation_id, CONV_ID);

  // Real Antigravity host sets ANTIGRAVITY_EXECUTABLE_DATA_DIR to <appData>/sidecar_data/<plugin>/<sidecar>/data
  const execDataDir = path.join(appData, 'sidecar_data', 'context-monitor', 'context_monitor', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  const resolvedAppData = lib.resolveAppDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir }, homeDir);
  assert.equal(resolvedAppData, appData);
  const realHostSnap = lib.buildContextSnapshot({
    conversationId: CONV_ID,
    appDataDir: resolvedAppData,
    config: loadedCfg.config,
    nowMs: BASE_NOW + 3000
  });
  assert.equal(realHostSnap.available, true);
  assert.equal(realHostSnap.level, 'red');
});
