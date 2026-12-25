'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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
  assert.equal(fallbackCfg.config.warn_tokens, 300000);
  assert.equal(fallbackCfg.config.critical_tokens, 420000);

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

test('context-monitor decodes real annotation titles, updates settings atomically, parses breakdown and CDP port', async t => {
  const { appData, homeDir, transcriptPath } = makeFixture(t);
  const libUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'lib.mjs')).href;
  const cdpUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'cdp-bridge.mjs')).href;
  const lib = await import(libUrl);
  const cdp = await import(cdpUrl);

  // 1. Annotation pbtxt title decoding (plain UTF-8 + octal UTF-8 escapes + archived flag)
  const annDir = path.join(appData, 'annotations');
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(
    path.join(annDir, `${CONV_ID}.pbtxt`),
    'title:"\\344\\270\\255\\346\\226\\207\\344\\274\\232\\350\\257\\235 #2"  archived:true',
    'utf8'
  );
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'hello' }) + '\n', 'utf8');

  const recent = lib.listRecentConversations(appData, 6);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].title, '中文会话 #2');
  assert.equal(recent[0].archived, true);

  // 2. Atomic settings update via routing-policy.json (preserves unrelated keys + enforces crit >= warn + 20k)
  const dataDir = path.join(homeDir, 'runtime', 'proj');
  fs.mkdirSync(dataDir, { recursive: true });
  const policyPath = path.join(path.dirname(dataDir), 'routing-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({
    default_mode: 'auto',
    context_guard: { enabled: true, mode: 'advisory', warn_tokens: 180000, critical_tokens: 280000, stop_auto_handoff: false },
    handoff: { archive_old_conversation: true }
  }), 'utf8');
  fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      'codex-executor': {
        args: [path.resolve(__dirname, '..', 'src', 'server.cjs')],
        env: { CODEX_EXECUTOR_DATA: dataDir }
      }
    }
  }), 'utf8');

  const upd = lib.updateContextSettings({
    warn_tokens: 240000,
    critical_tokens: 250000,
    stop_auto_handoff: true,
    archive_old_conversation: false,
    snooze_conversation_id: CONV_ID,
    snooze_auto_handoff: true
  }, { homeDir, env: {}, nowMs: BASE_NOW });
  assert.equal(upd.ok, true);
  assert.equal(upd.config.warn_tokens, 240000);
  assert.equal(upd.config.critical_tokens, 260000);
  assert.equal(upd.config.stop_auto_handoff, true);
  assert.equal(upd.handoff.archive_old_conversation, false);
  assert.equal(upd.snoozed, true);

  const savedPolicy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(savedPolicy.default_mode, 'auto');
  assert.equal(savedPolicy.handoff.archive_old_conversation, false);
  assert.equal(savedPolicy.context_guard.stop_auto_handoff, true);

  // 3. Read-only breakdown scaling & graceful null fallback
  const bd = lib.extractSimpleBreakdownFromMetadata({
    generatorMetadata: [{
      chatModel: {
        chatStartMetadata: {
          contextWindowMetadata: {
            tokenBreakdown: {
              groups: [
                { type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 20000 },
                {
                  type: 'TOKEN_TYPE_CHAT_MESSAGES',
                  numTokens: 80000,
                  children: [
                    { name: '1: USER_INPUT', numTokens: 10000 },
                    { name: '2: PLANNER_RESPONSE', numTokens: 20000 },
                    { name: '3: GENERIC', numTokens: 50000 }
                  ]
                }
              ]
            }
          }
        }
      }
    }]
  }, 120000);
  assert.equal(bd.total_tokens, 120000);
  assert.equal(bd.items.reduce((s, it) => s + it.tokens, 0), 120000);
  assert.equal(bd.items[0].key, 'tool_results');
  assert.equal(lib.extractSimpleBreakdownFromMetadata({}, 100000), null);

  // 4. CDP DevToolsActivePort parsing & origin allowlist
  const parsedPort = cdp.parseDevToolsActivePort('54321\n/devtools/browser/abc-123\n');
  assert.deepEqual(parsedPort, { port: 54321, browserWsPath: '/devtools/browser/abc-123' });
  assert.equal(cdp.isAllowedBridgeOrigin('https://127.0.0.1:12345'), true);
  assert.equal(cdp.isAllowedBridgeOrigin('https://evil.example.com'), false);

  // 5. strict=true on blank new conversation must NEVER fall back to an older conversation
  const blankSnap = lib.buildContextSnapshot({
    conversationId: '',
    strict: true,
    appDataDir: appData,
    config: upd.config,
    nowMs: BASE_NOW + 5000
  });
  assert.equal(blankSnap.is_new_conversation, true);
  assert.equal(blankSnap.conversation_id, null);
  assert.equal(blankSnap.conversation_title, '新对话');
  assert.equal(blankSnap.level, 'green');
  assert.equal(blankSnap.metrics.latest_context_tokens, 0);
  assert.equal(blankSnap.fallback_used, false);

  // 6. Async settings update auto-links archive_old with auto_handoff and supports independent auto_diff_review toggle
  const asyncBlockedArch = await lib.updateContextSettingsAsync({
    conversation_id: CONV_ID,
    auto_handoff: false,
    archive_old: true,
    auto_diff_review: false
  }, { homeDir, env: {}, nowMs: BASE_NOW + 5500 });
  assert.equal(asyncBlockedArch.ok, true);
  assert.equal(asyncBlockedArch.conversation_prefs.auto_handoff, false);
  assert.equal(asyncBlockedArch.conversation_prefs.archive_old, false);
  assert.equal(asyncBlockedArch.conversation_prefs.auto_diff_review, false);

  const asyncUpd = await lib.updateContextSettingsAsync({
    conversation_id: CONV_ID,
    warn_tokens: 200000,
    critical_tokens: 300000,
    auto_handoff: true,
    auto_diff_review: true
  }, { homeDir, env: {}, nowMs: BASE_NOW + 6000 });
  assert.equal(asyncUpd.ok, true);
  assert.equal(asyncUpd.config.warn_tokens, 200000);
  assert.equal(asyncUpd.config.critical_tokens, 300000);
  assert.equal(asyncUpd.conversation_prefs.auto_handoff, true);
  assert.equal(asyncUpd.conversation_prefs.archive_old, true);
  assert.equal(asyncUpd.conversation_prefs.auto_diff_review, true);
  assert.equal(asyncUpd.conversation_prefs.warn_tokens, 200000);
  assert.equal(asyncUpd.conversation_prefs.critical_tokens, 300000);

  // Global routing-policy thresholds stay untouched when updating a specific conversation
  const policyAfterPerConv = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(policyAfterPerConv.context_guard.warn_tokens, 180000);
  assert.equal(policyAfterPerConv.context_guard.critical_tokens, 280000);

  // 7. modular overlay bundle & bundled self-contained plugin script exist with transparent glass + interactive chart hooks
  const assembleUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'overlay', 'assemble.mjs')).href;
  const { OVERLAY_PART_FILES, loadOverlayBundleSource } = await import(assembleUrl);
  assert.ok(Array.isArray(OVERLAY_PART_FILES) && OVERLAY_PART_FILES.length >= 6);
  const overlaySrc = loadOverlayBundleSource();
  assert.doesNotThrow(() => new vm.Script(overlaySrc, { filename: 'overlay-bundle.js' }));
  assert.match(overlaySrc, /__agContextMonitorOverlay/);
  assert.match(overlaySrc, /fillChatInput/);
  assert.match(overlaySrc, /strict=1/);
  assert.match(overlaySrc, /backdrop-filter/);
  assert.match(overlaySrc, /queueSettingsPatch/);
  assert.match(overlaySrc, /Math\.max\(1000,/);
  assert.match(overlaySrc, /height:\s*148px/);
  assert.match(overlaySrc, /grid-template-columns:\s*repeat\(2,/);
  assert.match(overlaySrc, /id="tg-review"/);
  assert.doesNotMatch(overlaySrc, /id="tg-archive"/);
  assert.match(overlaySrc, /id="btn-manual-handoff"/);
  assert.match(overlaySrc, /id="btn-manual-review"/);
  assert.match(overlaySrc, /submitChatInput/);
  assert.match(overlaySrc, /autoSubmit:\s*true/);
  assert.match(blankSnap.commands?.review_prompt || '', /严禁动用 Claude 池/);
  assert.match(overlaySrc, /ensureFullHistoryLoaded/);
  assert.match(overlaySrc, /\/api\/history\?conversationId=/);
  assert.match(overlaySrc, /chartPinned\s*=\s*true/);
  assert.match(overlaySrc, /onDocPointerDown/);
  assert.match(overlaySrc, /onChartWindowMove/);
  assert.match(overlaySrc, /getEffectiveEditScope/);
  assert.match(overlaySrc, /id="scope-btn"/);
  assert.match(overlaySrc, /\/api\/submit-chat/);
  assert.match(overlaySrc, /focusAndFillChat/);
  assert.match(overlaySrc, /inspectChatSubmitState/);
  assert.match(overlaySrc, /lite=1/);
  assert.match(overlaySrc, /AbortController/);
  assert.match(overlaySrc, /createViewInstance/);
  assert.match(overlaySrc, /wrappedPushState/);
  assert.match(overlaySrc, /cancelThumbDrag/);
  assert.match(overlaySrc, /flushPendingSettings/);
  assert.match(overlaySrc, /settingsSeq/);
  assert.match(overlaySrc, /historyAbortCtrl/);
  assert.doesNotMatch(overlaySrc, /dblclick/);
  assert.doesNotMatch(overlaySrc, /ch-latest|ch-zoom-in|ch-zoom-out|回到最新/);
  const bundledScript = fs.readFileSync(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'scripts', 'Configure-InputBarCdp.ps1'), 'utf8');
  assert.match(bundledScript, /--remote-debugging-port=0/);
  assert.match(bundledScript, /InstallDesktopShortcut/);
  const rootWrapper = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'Configure-InputBarCdp.ps1'), 'utf8');
  assert.match(rootWrapper, /plugins\\context-monitor\\scripts\\Configure-InputBarCdp\.ps1/);
});

test('context-monitor async history loader and peak/checkpoint-preserving downsampler', async (t) => {
  const {
    inspectTranscriptMetrics,
    loadConversationHistoryAsync,
    downsampleSeries
  } = await import('../plugins/context-monitor/sidecars/context_monitor/lib.mjs');

  const { appData } = makeFixture(t);
  const convId = '11223344-5566-7788-99aa-bbccddeeff00';
  const transcriptPath = path.join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

  // Build 120 planner steps + 2 checkpoints + 1 dramatic spike to test full history & downsampling
  const baseMs = BASE_NOW - 120 * 60_000;
  const rows = [];
  for (let i = 1; i <= 120; i += 1) {
    const ts = new Date(baseMs + i * 60_000).toISOString();
    const tokens = i === 45 ? 420000 : 80000 + i * 1500;
    rows.push(JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: i,
      input_tokens: 10000,
      cache_read_tokens: tokens - 10000,
      output_tokens: 500,
      created_at: ts
    }));
    if (i === 50 || i === 100) {
      rows.push(JSON.stringify({
        type: 'CHECKPOINT',
        step_index: i + 0.5,
        created_at: ts
      }));
    }
  }
  fs.writeFileSync(transcriptPath, `${rows.join('\n')}\n`, 'utf8');

  // Regular /api/context metrics stays lightweight (30 points) while reporting total length (122)
  const metrics = inspectTranscriptMetrics(transcriptPath);
  assert.equal(metrics.available, true);
  assert.equal(metrics.series.length, 30);
  assert.equal(metrics.series_total, 122);
  assert.ok(typeof metrics.series[0].ts === 'string' && metrics.series[0].ts.length > 0);

  // Async history returns all 122 points cleanly (hitting RAM cache from inspectTranscriptMetrics)
  const full = await loadConversationHistoryAsync(convId, { appDataDir: appData });
  assert.equal(full.ok, true);
  assert.equal(full.total_points, 122);
  assert.equal(full.downsampled, false);
  assert.equal(full.points.length, 122);
  assert.equal(full.points.filter(p => p.is_checkpoint).length, 2);

  // Downsampling caps points while strictly preserving endpoints, ALL checkpoints, and peak spike
  const ds = downsampleSeries(full.points, 32);
  assert.ok(ds.length <= 36 && ds.length >= 16);
  assert.equal(ds[0].step, full.points[0].step);
  assert.equal(ds[ds.length - 1].step, full.points[full.points.length - 1].step);
  assert.equal(ds.filter(p => p.is_checkpoint).length, 2);
  assert.ok(ds.some(p => p.tokens === 420000), 'local peak spike must be preserved');

  // Downsampled load via maxPoints param
  const capped = await loadConversationHistoryAsync(convId, { appDataDir: appData, maxPoints: 40 });
  assert.equal(capped.ok, true);
  assert.equal(capped.total_points, 122);
  assert.equal(capped.downsampled, true);
  assert.equal(capped.points.filter(p => p.is_checkpoint).length, 2);

  // Invalid ID rejected cleanly
  const bad = await loadConversationHistoryAsync('../escape', { appDataDir: appData });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_conversation_id');
});

test('context-monitor incremental transcript parser, non-blocking breakdown, lite snapshot, and conversation scope guard', async (t) => {
  const libUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'lib.mjs')).href;
  const lib = await import(libUrl);
  const { appData, homeDir } = makeFixture(t);

  // 1. Incremental parsing with UTF-8 multi-byte text, incomplete trailing line, completion, and truncation
  const incConvId = '22334455-6677-8899-aabb-ccddeeff0011';
  const tp = path.join(appData, 'brain', incConvId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(tp), { recursive: true });

  const row1 = JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '分析中文多字节编码与性能瓶颈' });
  const row2 = JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, model: 'planner-v1', input_tokens: 5000, cache_read_tokens: 45000, output_tokens: 300, tool_calls: [{ name: 'read_file' }] });
  fs.writeFileSync(tp, `${row1}\n${row2}\n`, 'utf8');

  const m1 = lib.inspectTranscriptMetrics(tp);
  assert.equal(m1.available, true);
  assert.equal(m1.latest_context_tokens, 50000);
  assert.equal(m1.tool_rounds, 1);

  // Append an incomplete line without trailing newline (simulating partial write) + complete line earlier
  const row3 = JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, model: 'planner-v1', input_tokens: 6000, cache_read_tokens: 74000, output_tokens: 400 });
  fs.appendFileSync(tp, `${row3}\n{"type":"PLANNER_RESPONSE","step_index":4`, 'utf8');
  const m2 = lib.inspectTranscriptMetrics(tp);
  assert.equal(m2.latest_context_tokens, 80000);
  assert.equal(m2.series_total, 2);

  // Complete the trailing line (still no newline at EOF) and verify temporary tail parsing works
  fs.appendFileSync(tp, `,"input_tokens":7000,"cache_read_tokens":93000,"output_tokens":200}`, 'utf8');
  const m3 = lib.inspectTranscriptMetrics(tp);
  assert.equal(m3.latest_context_tokens, 100000);
  assert.equal(m3.series_total, 3);

  // Finish newline + add CHECKPOINT and verify incremental offset stayed consistent (no duplicate counting!)
  fs.appendFileSync(tp, `\n${JSON.stringify({ type: 'CHECKPOINT', step_index: 5 })}\n`, 'utf8');
  const m4 = lib.inspectTranscriptMetrics(tp);
  assert.equal(m4.latest_context_tokens, 100000);
  assert.equal(m4.checkpoint_count, 1);
  assert.equal(m4.series_total, 4);
  assert.equal(m4.planner_responses, 3);

  const hist4 = await lib.loadConversationHistoryAsync(incConvId, { appDataDir: appData });
  assert.equal(hist4.ok, true);
  assert.equal(hist4.total_points, 4);

  // Truncate & rewrite with smaller file -> must reset state cleanly
  fs.writeFileSync(tp, `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 1000, cache_read_tokens: 9000 })}\n`, 'utf8');
  const m5 = lib.inspectTranscriptMetrics(tp);
  assert.equal(m5.latest_context_tokens, 10000);
  assert.equal(m5.checkpoint_count, 0);
  assert.equal(m5.series_total, 1);

  // Overwrite in-place with LARGER file of different content (retaining NTFS inode) -> must re-parse from scratch
  fs.writeFileSync(tp, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'completely replaced conversation prefix' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 2000, cache_read_tokens: 18000 })
  ].join('\n') + '\n', 'utf8');
  const m6 = lib.inspectTranscriptMetrics(tp);
  assert.equal(m6.latest_context_tokens, 20000);
  assert.equal(m6.planner_responses, 1);
  assert.equal(m6.series_total, 1);

  // Overwrite in-place with EXACT SAME byte size & different content (different mtimeMs) -> must re-parse
  const sameSizeA = `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 3000, cache_read_tokens: 27000 })}\n`;
  const sameSizeB = `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 4000, cache_read_tokens: 26000 })}\n`;
  assert.equal(Buffer.byteLength(sameSizeA, 'utf8'), Buffer.byteLength(sameSizeB, 'utf8'));
  const futureMtime = new Date(Date.now() + 2000);
  fs.writeFileSync(tp, sameSizeA, 'utf8');
  const m7a = lib.inspectTranscriptMetrics(tp);
  assert.equal(m7a.latest_context_tokens, 30000);
  fs.writeFileSync(tp, sameSizeB, 'utf8');
  fs.utimesSync(tp, futureMtime, futureMtime);
  const m7b = lib.inspectTranscriptMetrics(tp);
  assert.equal(m7b.latest_context_tokens, 30000);
  assert.equal(m7b.latest_input_tokens, 4000);
  assert.equal(m7b.planner_responses, 1);

  // Split a 3-byte UTF-8 Chinese character across partial writes before newline
  const splitConvId = '55667788-99aa-bbcc-ddee-ff0011223344';
  const splitTp = path.join(appData, 'brain', splitConvId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(splitTp), { recursive: true });
  fs.writeFileSync(splitTp, `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 1000, cache_read_tokens: 9000 })}\n`, 'utf8');
  const s1 = lib.inspectTranscriptMetrics(splitTp);
  assert.equal(s1.latest_context_tokens, 10000);
  const fullLineBuf = Buffer.from(`${JSON.stringify({ type: 'USER_INPUT', step_index: 2, content: '中文测试' })}\n`, 'utf8');
  const zhPos = fullLineBuf.indexOf(Buffer.from('中', 'utf8'));
  assert.ok(zhPos > 0);
  fs.appendFileSync(splitTp, fullLineBuf.subarray(0, zhPos + 1)); // split mid-UTF8-char!
  const s2 = lib.inspectTranscriptMetrics(splitTp);
  assert.equal(s2.user_turns, 0);
  fs.appendFileSync(splitTp, fullLineBuf.subarray(zhPos + 1));
  const s3 = lib.inspectTranscriptMetrics(splitTp);
  assert.equal(s3.user_turns, 1);
  assert.equal(s3.planner_responses, 1);

  // 2. Non-blocking breakdown with strictly injected future clock (no Date.now() leakage)
  const futureNow = Date.now() + 86_400_000;
  const bdConvId = '33445566-7788-99aa-bbcc-ddeeff001122';
  let fetchCalls = 0;
  const slowFetch = async () => {
    fetchCalls += 1;
    await new Promise(r => setTimeout(r, 80));
    return {
      ok: true,
      json: async () => ({
        generatorMetadata: [{
          chatModel: {
            chatStartMetadata: {
              contextWindowMetadata: {
                tokenBreakdown: {
                  groups: [{ type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 50000 }]
                }
              }
            }
          }
        }]
      })
    };
  };
  const envMock = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1', ANTIGRAVITY_CSRF_TOKEN: 'csrf-test' };
  const t0 = Date.now();
  const bdFirst = lib.getContextBreakdownNonBlocking(bdConvId, 50000, { env: envMock, appDataDir: appData, fetchImpl: slowFetch, nowMs: futureNow });
  const elapsedMs = Date.now() - t0;
  assert.equal(bdFirst, null);
  assert.ok(elapsedMs < 40, `non-blocking call must return immediately, took ${elapsedMs}ms`);
  // Duplicate call while inflight must not stampede
  lib.getContextBreakdownNonBlocking(bdConvId, 50000, { env: envMock, appDataDir: appData, fetchImpl: slowFetch, nowMs: futureNow + 10 });
  assert.equal(fetchCalls, 1);
  await new Promise(r => setTimeout(r, 130));
  const bdWarmed = lib.getContextBreakdownNonBlocking(bdConvId, 50000, { env: envMock, appDataDir: appData, fetchImpl: slowFetch, nowMs: futureNow + 200 });
  assert.ok(bdWarmed && bdWarmed.total_tokens === 50000);
  // Still fresh within 60s of futureNow
  const bdHit = lib.getContextBreakdownNonBlocking(bdConvId, 50000, { env: envMock, appDataDir: appData, fetchImpl: slowFetch, nowMs: futureNow + 30_000 });
  assert.ok(bdHit && fetchCalls === 1);

  // Failure cooldown prevents immediate retry storm under injected clock
  const failConvId = '44556677-8899-aabb-ccdd-eeff00112233';
  let failCalls = 0;
  const failFetch = async () => {
    failCalls += 1;
    throw new Error('ECONNREFUSED');
  };
  assert.equal(lib.getContextBreakdownNonBlocking(failConvId, 20000, { env: envMock, appDataDir: appData, fetchImpl: failFetch, nowMs: futureNow }), null);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(lib.getContextBreakdownNonBlocking(failConvId, 20000, { env: envMock, appDataDir: appData, fetchImpl: failFetch, nowMs: futureNow + 1000 }), null);
  assert.equal(failCalls, 1);

  // 3. lite snapshot (includeRecent=false) skips scanning brain directory
  const liteSnap = lib.buildContextSnapshot({
    conversationId: incConvId,
    strict: true,
    includeRecent: false,
    appDataDir: appData,
    nowMs: BASE_NOW
  });
  assert.equal(liteSnap.conversation_id, incConvId);
  assert.equal(liteSnap.metrics.latest_context_tokens, 4000 + 26000);
  assert.deepEqual(liteSnap.recent_conversations, []);

  // 4. scope='conversation' with empty conversation_id must fail without mutating global routing-policy.json
  const dataDir = path.join(homeDir, 'runtime', 'proj2');
  fs.mkdirSync(dataDir, { recursive: true });
  const policyPath = path.join(path.dirname(dataDir), 'routing-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ context_guard: { warn_tokens: 300000, critical_tokens: 420000 } }), 'utf8');
  fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      'codex-executor': {
        args: [path.resolve(__dirname, '..', 'src', 'server.cjs')],
        env: { CODEX_EXECUTOR_DATA: dataDir }
      }
    }
  }), 'utf8');

  const blockedUpd = await lib.updateContextSettingsAsync({
    conversation_id: '',
    scope: 'conversation',
    warn_tokens: 180000
  }, { homeDir, env: {}, nowMs: BASE_NOW });
  assert.equal(blockedUpd.ok, false);
  const untouched = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(untouched.context_guard.warn_tokens, 300000);

  // Concurrent settings writes with cross-process lock & policy serialization preserve both fields
  const convUpd1 = lib.updateContextSettingsAsync({
    conversation_id: incConvId,
    scope: 'conversation',
    auto_handoff: true
  }, { homeDir, env: {}, nowMs: BASE_NOW + 100 });
  const convUpd2 = lib.updateContextSettingsAsync({
    conversation_id: incConvId,
    scope: 'conversation',
    auto_diff_review: false,
    warn_tokens: 220000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 200 });
  const [, res2] = await Promise.all([convUpd1, convUpd2]);
  assert.equal(res2.ok, true);
  assert.equal(res2.conversation_prefs.auto_handoff, true);
  assert.equal(res2.conversation_prefs.auto_diff_review, false);
  assert.equal(res2.config.warn_tokens, 220000);

  // 5. cdp-bridge HTTP handler security & routing contract (403 token/origin, 200 lite context, 400 invalid settings)
  const http = require('node:http');
  const cdpUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'cdp-bridge.mjs')).href;
  const cdp = await import(cdpUrl);
  let testPort = 0;
  const testToken = 'bridge-test-secret-token';
  const srv = http.createServer(cdp.createBridgeHttpHandler({
    getContext: async ({ conversationId, strict, lite }) => lib.buildContextSnapshot({
      conversationId,
      strict,
      includeRecent: !lite,
      appDataDir: appData,
      nowMs: BASE_NOW
    }),
    getHistory: async ({ conversationId }) => lib.loadConversationHistoryAsync(conversationId, { appDataDir: appData }),
    updateSettings: async (body) => lib.updateContextSettingsAsync(body, { homeDir, env: {}, nowMs: BASE_NOW }),
    getBridgePort: () => testPort,
    bridgeToken: testToken
  }));
  await new Promise(res => srv.listen(0, '127.0.0.1', () => { testPort = srv.address().port; res(); }));
  t.after(() => new Promise(res => srv.close(() => res())));

  const badTokRes = await fetch(`http://127.0.0.1:${testPort}/api/context?strict=1&lite=1`, {
    headers: { 'X-Context-Monitor-Token': 'wrong-token' }
  });
  assert.equal(badTokRes.status, 403);

  const badOriginRes = await fetch(`http://127.0.0.1:${testPort}/api/context?strict=1&lite=1`, {
    headers: { Origin: 'https://evil.example.com', 'X-Context-Monitor-Token': testToken }
  });
  assert.equal(badOriginRes.status, 403);

  const okCtxRes = await fetch(`http://127.0.0.1:${testPort}/api/context?conversationId=${incConvId}&strict=1&lite=1`, {
    headers: { 'X-Context-Monitor-Token': testToken }
  });
  assert.equal(okCtxRes.status, 200);
  const okCtxJson = await okCtxRes.json();
  assert.equal(okCtxJson.conversation_id, incConvId);
  assert.deepEqual(okCtxJson.recent_conversations, []);

  const badSettingsRes = await fetch(`http://127.0.0.1:${testPort}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': testToken },
    body: JSON.stringify({ conversation_id: '', scope: 'conversation', warn_tokens: 180000 })
  });
  assert.equal(badSettingsRes.status, 400);

  // 6. Global defaults update works from 0-token new conversation (empty conversation_id) AND from active conversation via scope='global'
  const globalFromBlank = await lib.updateContextSettingsAsync({
    scope: 'global',
    auto_handoff: true,
    auto_diff_review: false,
    warn_tokens: 240000,
    critical_tokens: 360000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 300 });
  assert.equal(globalFromBlank.ok, true);
  assert.equal(globalFromBlank.scope, 'global');
  assert.equal(globalFromBlank.global_defaults.auto_handoff, true);
  assert.equal(globalFromBlank.global_defaults.auto_diff_review, false);
  assert.equal(globalFromBlank.global_defaults.warn_tokens, 240000);
  assert.equal(globalFromBlank.global_defaults.critical_tokens, 360000);
  assert.equal(globalFromBlank.effective_auto_handoff, true);
  assert.equal(globalFromBlank.effective_auto_diff_review, false);

  const policyAfterGlobal = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(policyAfterGlobal.context_guard.stop_auto_handoff, true);
  assert.equal(policyAfterGlobal.context_guard.warn_tokens, 240000);
  assert.equal(policyAfterGlobal.context_guard.critical_tokens, 360000);
  assert.equal(policyAfterGlobal.diff_review.mode, 'off');

  // Updating only warn_tokens on a fresh conversation must NOT clobber inherited global auto_handoff=true
  const freshConvId = '66778899-aabb-ccdd-eeff-001122334455';
  const freshThreshOnly = await lib.updateContextSettingsAsync({
    conversation_id: freshConvId,
    scope: 'conversation',
    warn_tokens: 260000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 400 });
  assert.equal(freshThreshOnly.ok, true);
  assert.equal(freshThreshOnly.conversation_prefs.auto_handoff_override, false);
  assert.equal(freshThreshOnly.effective_auto_handoff, true);
  assert.equal(freshThreshOnly.config.warn_tokens, 260000);

  // Updating scope='global' from an active conversation must NOT mutate that conversation's per-conv override
  const globalFromActive = await lib.updateContextSettingsAsync({
    conversation_id: freshConvId,
    scope: 'global',
    auto_diff_review: true,
    warn_tokens: 280000,
    critical_tokens: 400000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 500 });
  assert.equal(globalFromActive.ok, true);
  assert.equal(globalFromActive.global_defaults.auto_diff_review, true);
  assert.equal(globalFromActive.global_defaults.warn_tokens, 280000);
  assert.equal(globalFromActive.config.warn_tokens, 260000);

  // New blank snapshot inherits updated global defaults immediately
  const reloadedCfg = lib.loadContextGuardConfig({ homeDir, env: {} });
  const freshBlankSnap = lib.buildContextSnapshot({
    conversationId: '',
    strict: true,
    appDataDir: appData,
    config: reloadedCfg.config,
    handoff: reloadedCfg.handoff,
    diffReview: reloadedCfg.diff_review,
    statePath: reloadedCfg.state_path,
    nowMs: BASE_NOW + 600
  });
  assert.equal(freshBlankSnap.effective_auto_handoff, true);
  assert.equal(freshBlankSnap.effective_auto_diff_review, true);
  assert.equal(freshBlankSnap.global_defaults.warn_tokens, 280000);
  assert.equal(freshBlankSnap.global_defaults.critical_tokens, 400000);

  // 7. /api/submit-chat contract: 501 when unconfigured, 403 on bad token, 200 with payload when wired
  const submitUnwiredRes = await fetch(`http://127.0.0.1:${testPort}/api/submit-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': testToken },
    body: JSON.stringify({ conversationId: incConvId })
  });
  assert.equal(submitUnwiredRes.status, 501);

  let submitPort = 0;
  let capturedSubmitPayload = null;
  const submitSrv = http.createServer(cdp.createBridgeHttpHandler({
    getContext: async () => ({ ok: true }),
    getHistory: async () => ({ ok: true, points: [] }),
    updateSettings: async () => ({ ok: true }),
    submitChat: async (body) => {
      capturedSubmitPayload = body;
      return { ok: true, submitted: true, method: 'cdp_enter' };
    },
    getBridgePort: () => submitPort,
    bridgeToken: testToken
  }));
  await new Promise(res => submitSrv.listen(0, '127.0.0.1', () => { submitPort = submitSrv.address().port; res(); }));
  t.after(() => new Promise(res => submitSrv.close(() => res())));

  const submitBadTok = await fetch(`http://127.0.0.1:${submitPort}/api/submit-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': 'wrong' },
    body: JSON.stringify({ conversationId: incConvId })
  });
  assert.equal(submitBadTok.status, 403);

  const submitOk = await fetch(`http://127.0.0.1:${submitPort}/api/submit-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': testToken },
    body: JSON.stringify({ targetId: 'page-1', conversationId: incConvId })
  });
  assert.equal(submitOk.status, 200);
  const submitJson = await submitOk.json();
  assert.equal(submitJson.submitted, true);
  assert.equal(submitJson.method, 'cdp_enter');
  assert.deepEqual(capturedSubmitPayload, { targetId: 'page-1', conversationId: incConvId });

  // Malformed JSON, null JSON body, and invalid conversationId must return 400 (never 500 or global mutation)
  const submitBadJson = await fetch(`http://127.0.0.1:${submitPort}/api/submit-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': testToken },
    body: '{broken'
  });
  assert.equal(submitBadJson.status, 400);

  const submitNullBody = await fetch(`http://127.0.0.1:${submitPort}/api/submit-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': testToken },
    body: 'null'
  });
  assert.equal(submitNullBody.status, 400);

  const submitBadCid = await fetch(`http://127.0.0.1:${submitPort}/api/submit-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Context-Monitor-Token': testToken },
    body: JSON.stringify({ conversationId: '../bad"cid' })
  });
  assert.equal(submitBadCid.status, 400);

  // Invalid non-empty conversation_id & scope='conversation' must never penetrate into global routing-policy.json
  const badConvIdUpd = await lib.updateContextSettingsAsync({
    conversation_id: '../invalid',
    warn_tokens: 120000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 700 });
  assert.equal(badConvIdUpd.ok, false);

  const convScopeNoLeak = await lib.updateContextSettingsAsync({
    conversation_id: freshConvId,
    scope: 'conversation',
    stop_auto_handoff: false,
    diff_review_mode: 'off'
  }, { homeDir, env: {}, nowMs: BASE_NOW + 800 });
  assert.equal(convScopeNoLeak.ok, true);
  const policyStillIntact = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(policyStillIntact.context_guard.stop_auto_handoff, true);
  assert.equal(policyStillIntact.diff_review.mode, 'auto');

  // 8. High threshold range (warn up to 1980k, critical capped at 2000k) works in both global and conversation scopes
  const highGlobal = await lib.updateContextSettingsAsync({
    scope: 'global',
    warn_tokens: 1980000,
    critical_tokens: 2000000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 900 });
  assert.equal(highGlobal.ok, true);
  assert.equal(highGlobal.global_defaults.warn_tokens, 1980000);
  assert.equal(highGlobal.global_defaults.critical_tokens, 2000000);

  const highConv = await lib.updateContextSettingsAsync({
    conversation_id: freshConvId,
    scope: 'conversation',
    warn_tokens: 1960000,
    critical_tokens: 2000000
  }, { homeDir, env: {}, nowMs: BASE_NOW + 950 });
  assert.equal(highConv.ok, true);
  assert.equal(highConv.config.warn_tokens, 1960000);
  assert.equal(highConv.config.critical_tokens, 2000000);

  // 9. Direct submitChat validation (text size/type guard + overlay safety hooks)
  const directBridge = cdp.createCdpOverlayBridge({
    getContext: async () => ({ ok: true }),
    getHistory: async () => ({ ok: true, points: [] }),
    updateSettings: async () => ({ ok: true })
  });
  const badTextType = await directBridge.submitChat({ text: 12345 });
  assert.equal(badTextType.ok, false);
  assert.equal(badTextType.reason, 'invalid_text');
  const hugeText = await directBridge.submitChat({ text: 'x'.repeat(25 * 1024) });
  assert.equal(hugeText.ok, false);
  assert.equal(hugeText.reason, 'invalid_text');

  const assembleUrl2 = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'overlay', 'assemble.mjs')).href;
  const { loadOverlayBundleSource: loadOverlay2 } = await import(assembleUrl2);
  const overlaySrc2 = loadOverlay2();
  assert.doesNotThrow(() => new vm.Script(overlaySrc2, { filename: 'overlay-bundle-p1.js' }));
  assert.match(overlaySrc2, /pendingSubmitScopeRoot/);
  assert.match(overlaySrc2, /semanticSendBtn/);
  assert.match(overlaySrc2, /hasCancelBtn/);
  assert.match(overlaySrc2, /manualActionInFlight/);
  assert.match(overlaySrc2, /isVisibleScopeRoot/);
});

test('discoverLiveCdpPorts uses full 3s->6s->12s->24s->30s backoff measured after timeout, handles browserWsPath mismatch, coalesces syncOnce, and guards stop() race', async t => {
  const { root } = makeFixture(t);
  const cdpUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'cdp-bridge.mjs')).href;
  const cdp = await import(cdpUrl);

  const portFile = path.join(root, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '58529\n/devtools/browser/test-startup-uuid\n', 'utf8');

  let clock = Date.now();
  let calls = 0;
  let mode = 'timeout';
  const bridge = cdp.createCdpOverlayBridge({
    portCandidates: [portFile],
    now: () => clock,
    fetchLocalJsonImpl: async (port, urlPath) => {
      calls += 1;
      assert.equal(port, 58529);
      if (urlPath === '/json/list') return [];
      assert.equal(urlPath, '/json/version');
      if (mode === 'timeout') {
        clock += 1500; // simulate 1500ms timeout elapsed BEFORE backoff starts
        throw new Error('TIMEOUT');
      }
      if (mode === 'mismatch') {
        return { webSocketDebuggerUrl: 'ws://127.0.0.1:58529/devtools/browser/other-uuid' };
      }
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:58529/devtools/browser/test-startup-uuid' };
    }
  });

  // 1) Full exponential backoff ladder: 3s -> 6s -> 12s -> 24s -> 30s (post-timeout clock)
  for (const expectedDelay of [3000, 6000, 12000, 24000, 30000]) {
    const beforeCalls = calls;
    assert.deepEqual(await bridge.discoverLiveCdpPorts(), []);
    assert.equal(calls, beforeCalls + 1);
    clock += expectedDelay - 1;
    assert.deepEqual(await bridge.discoverLiveCdpPorts(), []);
    assert.equal(calls, beforeCalls + 1, `must stay in ${expectedDelay}ms backoff`);
    clock += 1;
  }

  // 2) Recovers automatically without DevToolsActivePort file changing
  mode = 'ok';
  assert.deepEqual(await bridge.discoverLiveCdpPorts(), [58529]);

  // 3) browserWsPath mismatch backs off 30s then recovers
  mode = 'mismatch';
  const mismatchStart = calls;
  assert.deepEqual(await bridge.discoverLiveCdpPorts(), []);
  assert.equal(calls, mismatchStart + 1);
  clock += 29999;
  assert.deepEqual(await bridge.discoverLiveCdpPorts(), []);
  assert.equal(calls, mismatchStart + 1);
  mode = 'ok';
  clock += 1;
  assert.deepEqual(await bridge.discoverLiveCdpPorts(), [58529]);

  // 4) Single-flight syncOnce coalescing & stop() during inflight syncOnce does not leak server
  let releaseProbe;
  let versionProbes = 0;
  let listProbes = 0;
  const raceBridge = cdp.createCdpOverlayBridge({
    portCandidates: [portFile],
    fetchLocalJsonImpl: async (_port, urlPath) => {
      if (urlPath === '/json/version') {
        versionProbes += 1;
        await new Promise(resolve => { releaseProbe = resolve; });
        return { webSocketDebuggerUrl: 'ws://127.0.0.1:58529/devtools/browser/test-startup-uuid' };
      }
      listProbes += 1;
      return [];
    }
  });
  const p1 = raceBridge.syncOnce();
  const p2 = raceBridge.syncOnce();
  assert.equal(p1, p2, 'concurrent syncOnce calls must share one inflight promise');
  await raceBridge.stop();
  releaseProbe();
  await p1;
  assert.equal(versionProbes, 1);
  assert.equal(listProbes, 0, 'stopped bridge must abort before ensureBridgeServer /json/list');
});

test('context-monitor overlay v2026.12.25.02 mounts in Antigravity 2.43.1 zh-CN, narrow-collapsed, Tier 2/3/4 fallbacks, and composer submit guards', async () => {
  const cdpUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'cdp-bridge.mjs')).href;
  const assembleUrl = pathToFileURL(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'sidecars', 'context_monitor', 'overlay', 'assemble.mjs')).href;
  const { OVERLAY_VERSION } = await import(cdpUrl);
  const { loadOverlayBundleSource } = await import(assembleUrl);
  const overlaySrc = loadOverlayBundleSource();

  // Static contract assertions
  assert.equal(OVERLAY_VERSION, '2026.12.25.02');
  assert.match(overlaySrc, /permissions-selector-trigger/);
  assert.match(overlaySrc, /\.agy-composer-footer/);
  assert.match(overlaySrc, /agent-input-box/);
  assert.match(overlaySrc, /极速/);
  assert.match(overlaySrc, /PERM_ARIA_RE/);
  assert.match(overlaySrc, /备忘录\|上下文\|模型\|权限\|预设\|极速/);
  assert.match(overlaySrc, /agy-stop-button/);

  const ps1Text = fs.readFileSync(path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'scripts', 'Configure-InputBarCdp.ps1'), 'utf8');
  assert.match(ps1Text, /Resolve-PhysicalPath/);
  assert.match(ps1Text, /GetRelativePath/);

  // Minimal compliant DOM sandbox to execute real assembled overlay bundle
  function createMockDomSandbox({ innerWidth = 1280, innerHeight = 800, convId = CONV_ID } = {}) {
    const timers = new Set();
    let nextIntervalId = 1;
    const intervalMap = new Map();
    const docListeners = new Map();
    const winListeners = new Map();
    let observerCbs = [];
    let fakeNowMs = BASE_NOW;

    class MockDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(fakeNowMs);
        else super(...args);
      }
      static now() { return fakeNowMs; }
    }

    function parseCssText(cssText) {
      const map = {};
      for (const part of String(cssText || '').split(';')) {
        const idx = part.indexOf(':');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) map[k] = v;
      }
      return map;
    }

    function makeStyleObj() {
      const props = {};
      let cssTextWrites = 0;
      return new Proxy(props, {
        get(target, prop) {
          if (prop === '_cssTextWrites') return cssTextWrites;
          if (prop === 'cssText') {
            return Object.entries(target).map(([k, v]) => `${k}: ${v};`).join(' ');
          }
          return target[prop] ?? '';
        },
        set(target, prop, val) {
          if (prop === 'cssText') {
            cssTextWrites += 1;
            for (const k of Object.keys(target)) delete target[k];
            Object.assign(target, parseCssText(String(val || '')));
            return true;
          }
          target[prop] = String(val ?? '');
          return true;
        }
      });
    }

    function matchSimpleSelector(el, sel) {
      if (!el || el.nodeType !== 1) return false;
      const tokens = [];
      const re = /(#[^.#\s[\]]+|\.[^.#\s[\]]+|\[[^\]]+\]|[a-zA-Z0-9_-]+)/g;
      let m;
      while ((m = re.exec(sel)) !== null) tokens.push(m[1]);
      if (!tokens.length) return false;
      for (const tok of tokens) {
        if (tok.startsWith('#')) {
          if (el.id !== tok.slice(1)) return false;
        } else if (tok.startsWith('.')) {
          const cls = tok.slice(1);
          if (!el.classList.contains(cls)) return false;
        } else if (tok.startsWith('[')) {
          const inner = tok.slice(1, -1);
          const starIdx = inner.indexOf('*=');
          const eqIdx = inner.indexOf('=');
          if (starIdx > 0) {
            const attr = inner.slice(0, starIdx).trim();
            const val = inner.slice(starIdx + 2).trim().replace(/^["']|["']$/g, '');
            const actual = el.getAttribute(attr);
            if (!actual || !actual.includes(val)) return false;
          } else if (eqIdx > 0) {
            const attr = inner.slice(0, eqIdx).trim();
            const val = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
            if (el.getAttribute(attr) !== val) return false;
          } else {
            if (!el.hasAttribute(inner.trim())) return false;
          }
        } else {
          if (el.tagName !== tok.toUpperCase()) return false;
        }
      }
      return true;
    }

    function matchSelectorChain(el, singleChain) {
      const parts = singleChain.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return false;
      if (!matchSimpleSelector(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        while (cur && !matchSimpleSelector(cur, parts[i])) {
          cur = cur.parentElement;
        }
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    }

    function matchesAny(el, selector) {
      return String(selector || '').split(',').some(s => matchSelectorChain(el, s));
    }

    function collectAll(root, out = []) {
      for (const ch of root.children || []) {
        out.push(ch);
        collectAll(ch, out);
      }
      return out;
    }

    class MockElement {
      constructor(tagName) {
        this.nodeType = 1;
        this.tagName = String(tagName || 'DIV').toUpperCase();
        this.children = [];
        this.parentElement = null;
        this._attrs = new Map();
        this._rect = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
        this.style = makeStyleObj();
        this._innerText = '';
        this._textContent = '';
        this.hidden = false;
        this.disabled = false;
        this.shadowRoot = null;
        const self = this;
        this.classList = {
          contains(c) { return self.className.split(/\s+/).filter(Boolean).includes(c); },
          add(...cs) {
            const set = new Set(self.className.split(/\s+/).filter(Boolean));
            for (const c of cs) if (c) set.add(c);
            self.className = Array.from(set).join(' ');
          },
          remove(...cs) {
            const drop = new Set(cs);
            self.className = self.className.split(/\s+/).filter(c => c && !drop.has(c)).join(' ');
          },
          toggle(c, force) {
            const has = this.contains(c);
            const next = force === undefined ? !has : Boolean(force);
            if (next) this.add(c); else this.remove(c);
            return next;
          }
        };
      }
      get id() { return this._attrs.get('id') || ''; }
      set id(v) { this.setAttribute('id', String(v)); }
      get className() { return this._attrs.get('class') || ''; }
      set className(v) { this.setAttribute('class', String(v)); }
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === doc.body) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      get nextSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
      }
      get nextElementSibling() { return this.nextSibling; }
      get innerText() {
        if (this._innerText) return this._innerText;
        return this.children.map(c => c.innerText).join(' ');
      }
      set innerText(v) { this._innerText = String(v ?? ''); }
      get textContent() {
        if (this._textContent) return this._textContent;
        if (this._innerText) return this._innerText;
        return this.children.map(c => c.textContent).join(' ');
      }
      set textContent(v) { this._textContent = String(v ?? ''); }
      setAttribute(k, v) { this._attrs.set(String(k), String(v)); }
      getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
      hasAttribute(k) { return this._attrs.has(k); }
      removeAttribute(k) { this._attrs.delete(String(k)); }
      setRect(r) {
        const x = r.x ?? r.left ?? 0;
        const y = r.y ?? r.top ?? 0;
        const width = r.width ?? r.w ?? 0;
        const height = r.height ?? r.h ?? 0;
        this._rect = { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height };
      }
      getBoundingClientRect() { return { ...this._rect }; }
      appendChild(child) {
        if (!child) return child;
        if (child.parentElement) child.remove();
        child.parentElement = this;
        this.children.push(child);
        return child;
      }
      insertBefore(child, refNode) {
        if (!refNode) return this.appendChild(child);
        if (child.parentElement) child.remove();
        const idx = this.children.indexOf(refNode);
        if (idx < 0) return this.appendChild(child);
        child.parentElement = this;
        this.children.splice(idx, 0, child);
        return child;
      }
      remove() {
        if (!this.parentElement) return;
        const arr = this.parentElement.children;
        const idx = arr.indexOf(this);
        if (idx >= 0) arr.splice(idx, 1);
        this.parentElement = null;
      }
      addEventListener() {}
      removeEventListener() {}
      focus() { doc.activeElement = this; }
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchesAny(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(sel) {
        return collectAll(this).filter(el => matchesAny(el, sel));
      }
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      }
      attachShadow() {
        const ids = new Map();
        let html = '';
        const sr = {
          get innerHTML() { return html; },
          set innerHTML(v) {
            html = String(v || '');
            ids.clear();
            const re = /\bid="([^"]+)"/g;
            let m;
            while ((m = re.exec(html)) !== null) {
              if (!ids.has(m[1])) {
                const stub = new MockElement('DIV');
                stub.id = m[1];
                ids.set(m[1], stub);
              }
            }
          },
          getElementById(id) {
            if (!ids.has(id)) {
              const stub = new MockElement('DIV');
              stub.id = id;
              ids.set(id, stub);
            }
            return ids.get(id);
          }
        };
        this.shadowRoot = sr;
        return sr;
      }
    }

    const doc = {
      hidden: false,
      activeElement: null,
      body: new MockElement('BODY'),
      createElement(tag) { return new MockElement(tag); },
      getElementById(id) {
        return collectAll(this.body).find(el => el.id === id) || null;
      },
      querySelectorAll(sel) {
        return this.body.querySelectorAll(sel);
      },
      querySelector(sel) {
        return this.body.querySelector(sel);
      },
      addEventListener(t, fn) {
        if (!docListeners.has(t)) docListeners.set(t, new Set());
        docListeners.get(t).add(fn);
      },
      removeEventListener(t, fn) {
        docListeners.get(t)?.delete(fn);
      }
    };
    doc.body.setRect({ x: 0, y: 0, width: innerWidth, height: innerHeight });

    const win = {
      innerWidth,
      innerHeight,
      __agContextMonitorBridgeConfig: { port: 12345, token: 'test-token', version: OVERLAY_VERSION, targetId: 'page-1' },
      location: { pathname: `/c/${convId}`, search: '' },
      history: { pushState() {}, replaceState() {} },
      matchMedia: () => ({ matches: false }),
      addEventListener(t, fn) {
        if (!winListeners.has(t)) winListeners.set(t, new Set());
        winListeners.get(t).add(fn);
      },
      removeEventListener(t, fn) {
        winListeners.get(t)?.delete(fn);
      }
    };

    const sandbox = {
      window: win,
      document: doc,
      location: win.location,
      history: win.history,
      navigator: { clipboard: { writeText: async () => {} } },
      getComputedStyle: () => ({ backgroundColor: 'rgb(19, 19, 19)' }),
      MutationObserver: class {
        constructor(cb) { this.cb = cb; observerCbs.push(cb); }
        observe() {}
        disconnect() { observerCbs = observerCbs.filter(c => c !== this.cb); }
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          conversation_id: convId,
          level: 'green',
          metrics: { available: true, latest_context_tokens: 18000, series: [] },
          config: { warn_tokens: 300000, critical_tokens: 420000 }
        })
      }),
      setTimeout: (fn, ms, ...args) => {
        const h = setTimeout(() => { timers.delete(h); fn(...args); }, ms);
        h.unref?.();
        timers.add(h);
        return h;
      },
      clearTimeout: h => { timers.delete(h); clearTimeout(h); },
      setInterval: (fn, _ms, ...args) => {
        const id = nextIntervalId++;
        intervalMap.set(id, () => fn(...args));
        return id;
      },
      clearInterval: id => { intervalMap.delete(id); },
      AbortController,
      URLSearchParams,
      Event,
      InputEvent: class InputEvent extends Event {},
      KeyboardEvent: class KeyboardEvent extends Event {},
      Date: MockDate,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      Map,
      Set,
      Promise,
      Error,
      console
    };
    sandbox.globalThis = sandbox;
    win.window = win;

    return {
      sandbox,
      doc,
      win,
      MockElement,
      advanceTime(ms) { fakeNowMs += ms; },
      runAnchorTick() {
        for (const fn of Array.from(intervalMap.values())) fn();
      },
      cleanup() {
        try { win.__agContextMonitorOverlay?.dispose?.(); } catch {}
        for (const h of timers) clearTimeout(h);
        timers.clear();
        intervalMap.clear();
      }
    };
  }

  function buildConvView(MockElement, doc, {
    convId = CONV_ID,
    withPermTrigger = true,
    permText = '极速',
    permAria = '智能体权限预设：极速',
    withModelTrigger = true,
    modelText = 'Orchestrator Gemini Neon 极高',
    withFooter = true,
    withComposer = true,
    viewRect = { x: 257, y: 46, width: 1015, height: 634 }
  } = {}) {
    const view = new MockElement('DIV');
    view.setAttribute('data-testid', 'conversation-view');
    view.setAttribute('data-cascade-id', convId);
    view.setRect(viewRect);
    doc.body.appendChild(view);

    if (!withComposer) return { view };

    const inputBox = new MockElement('DIV');
    inputBox.setAttribute('data-testid', 'agent-input-box');
    inputBox.setRect({ x: 381, y: 582, width: 768, height: 82 });
    view.appendChild(inputBox);

    const editor = new MockElement('DIV');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'combobox');
    editor.setRect({ x: 386, y: 587, width: 758, height: 40 });
    inputBox.appendChild(editor);

    if (!withFooter) return { view, inputBox, editor };

    const footer = new MockElement('DIV');
    footer.className = 'agy-composer-footer flex w-full items-center justify-between';
    footer.setRect({ x: 386, y: 627, width: 758, height: 32 });
    inputBox.appendChild(footer);

    const leftGroup = new MockElement('DIV');
    leftGroup.className = 'flex min-w-0 flex-1 items-center gap-0';
    leftGroup.setRect({ x: 388, y: 629, width: 594, height: 28 });
    footer.appendChild(leftGroup);

    const modelBtn = new MockElement('BUTTON');
    if (withModelTrigger) modelBtn.setAttribute('data-testid', 'model-selector-trigger');
    modelBtn.innerText = modelText;
    modelBtn.setRect({ x: 416, y: 629, width: 206, height: 28 });
    leftGroup.appendChild(modelBtn);

    const rightGroup = new MockElement('DIV');
    rightGroup.className = 'shrink-0 flex items-center gap-0.5';
    rightGroup.setRect({ x: 986, y: 629, width: 156, height: 28 });
    footer.appendChild(rightGroup);

    let permBtn = null;
    if (withPermTrigger) {
      permBtn = new MockElement('BUTTON');
      permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
      if (permAria) permBtn.setAttribute('aria-label', permAria);
      permBtn.innerText = permText;
      permBtn.setRect({ x: 986, y: 629, width: permText ? 52 : 28, height: 28 });
      rightGroup.appendChild(permBtn);
    }

    const micBtn = new MockElement('BUTTON');
    micBtn.setAttribute('aria-label', '录制语音备忘录');
    micBtn.setRect({ x: 1040, y: 629, width: 28, height: 28 });
    rightGroup.appendChild(micBtn);

    return { view, inputBox, editor, footer, leftGroup, rightGroup, permBtn, modelBtn, micBtn };
  }

  // Case 1: Antigravity 2.43.1 zh-CN ("极速")
  {
    const env = createMockDomSandbox();
    try {
      const dom = buildConvView(env.MockElement, env.doc, { permText: '极速' });
      vm.runInNewContext(overlaySrc, env.sandbox);
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'zh-CN pill must mount');
      assert.equal(pill.parentElement, dom.rightGroup);
      assert.equal(pill.nextSibling, dom.permBtn);
      assert.equal(pill.style.position, 'relative');
    } finally {
      env.cleanup();
    }
  }

  // Case 2: Narrow-collapsed permissions button (empty text, icon-only 28x28)
  {
    const env = createMockDomSandbox({ innerWidth: 380 });
    try {
      const dom = buildConvView(env.MockElement, env.doc, { permText: '', permAria: '智能体权限预设：极速' });
      vm.runInNewContext(overlaySrc, env.sandbox);
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'narrow-collapsed pill must mount');
      assert.equal(pill.parentElement, dom.rightGroup);
      assert.equal(pill.nextSibling, dom.permBtn);
    } finally {
      env.cleanup();
    }
  }

  // Case 3: Missing permissions-selector-trigger falls back to .agy-composer-footer rightGroup
  {
    const env = createMockDomSandbox();
    try {
      const dom = buildConvView(env.MockElement, env.doc, { withPermTrigger: false });
      vm.runInNewContext(overlaySrc, env.sandbox);
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'footer-fallback pill must mount');
      assert.equal(pill.parentElement, dom.rightGroup);
      assert.equal(pill.nextSibling, dom.micBtn);
      assert.equal(pill.style.position, 'relative');
    } finally {
      env.cleanup();
    }
  }

  // Case 4: Legacy EN input bar without data-testid ("Turbo" + "Gemini")
  {
    const env = createMockDomSandbox();
    try {
      const { view, rightGroup, permBtn } = buildConvView(env.MockElement, env.doc, {
        permText: 'Turbo',
        permAria: '',
        withModelTrigger: false,
        modelText: 'Gemini 2.5 Pro'
      });
      // Remove data-testid on permBtn & inputBox and strip agy-composer-footer class to force pure legacy text fallback
      permBtn.removeAttribute('data-testid');
      view.querySelector('[data-testid="agent-input-box"]').removeAttribute('data-testid');
      view.querySelector('.agy-composer-footer').className = 'legacy-footer flex';
      vm.runInNewContext(overlaySrc, env.sandbox);
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'legacy EN pill must mount');
      assert.equal(pill.parentElement, rightGroup);
      assert.equal(pill.nextSibling, permBtn);
    } finally {
      env.cleanup();
    }
  }

  // Case 5: Missing all composer anchors in conversation-view requires >=3 syncs AND >=2000ms, avoids CSSOM rewrite churn, then re-anchors inline once composer arrives
  {
    const env = createMockDomSandbox();
    try {
      const { view } = buildConvView(env.MockElement, env.doc, { withComposer: false });
      vm.runInNewContext(overlaySrc, env.sandbox);
      assert.equal(env.doc.querySelector('[data-ag-ctx-pill="1"]'), null, 'initial sync must debounce');
      // 3 rapid DOM ticks within <2000ms must NOT flash fixed fallback
      env.advanceTime(250);
      env.runAnchorTick();
      env.advanceTime(250);
      env.runAnchorTick();
      env.advanceTime(250);
      env.runAnchorTick();
      assert.equal(env.doc.querySelector('[data-ag-ctx-pill="1"]'), null, 'rapid <2000ms mutations must not trigger fixed fallback');

      // Crossing >=2000ms window mounts Tier 4 fixed fallback and keeps normalized style.cssText writes at 1
      env.advanceTime(1500);
      env.runAnchorTick();
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'sync >=2000ms and >=3 counts must mount fixed fallback pill inside body');
      assert.equal(pill.parentElement, env.doc.body);
      assert.equal(pill.style.position, 'fixed');
      assert.match(pill.style.cssText, /^position: fixed;/);
      const writesAfterMount = pill.style._cssTextWrites;
      env.advanceTime(1000);
      env.runAnchorTick();
      assert.equal(pill.style._cssTextWrites, writesAfterMount, 'CSSOM normalized comparison must not rewrite style.cssText on steady ticks');

      // Now attach a real 2.43.1 composer into the same conversation-view -> must migrate back inline
      const footer = new env.MockElement('DIV');
      footer.className = 'agy-composer-footer flex';
      footer.setRect({ x: 386, y: 627, width: 758, height: 32 });
      const leftGroup = new env.MockElement('DIV');
      leftGroup.setRect({ x: 388, y: 629, width: 594, height: 28 });
      const rightGroup = new env.MockElement('DIV');
      rightGroup.setRect({ x: 986, y: 629, width: 156, height: 28 });
      const permBtn = new env.MockElement('BUTTON');
      permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
      permBtn.innerText = '极速';
      permBtn.setRect({ x: 986, y: 629, width: 52, height: 28 });
      const micBtn = new env.MockElement('BUTTON');
      micBtn.setRect({ x: 1040, y: 629, width: 28, height: 28 });
      rightGroup.appendChild(permBtn);
      rightGroup.appendChild(micBtn);
      footer.appendChild(leftGroup);
      footer.appendChild(rightGroup);
      view.appendChild(footer);

      env.runAnchorTick();
      assert.equal(pill.parentElement, rightGroup);
      assert.equal(pill.nextSibling, permBtn);
      assert.equal(pill.style.position, 'relative');
    } finally {
      env.cleanup();
    }

    // Time >=2000ms with miss count <3 must NOT mount Tier 4 fixed fallback until 3rd miss
    const envTimeOnly = createMockDomSandbox();
    try {
      buildConvView(envTimeOnly.MockElement, envTimeOnly.doc, { withComposer: false });
      vm.runInNewContext(overlaySrc, envTimeOnly.sandbox);
      // Initial run was miss #1 at t=0
      assert.equal(envTimeOnly.doc.querySelector('[data-ag-ctx-pill="1"]'), null, 'initial miss #1 must debounce');

      // Advance >=2000ms and trigger only 2nd miss -> elapsed>=2000ms, count=2 < 3
      envTimeOnly.advanceTime(2500);
      envTimeOnly.runAnchorTick();
      assert.equal(envTimeOnly.doc.querySelector('[data-ag-ctx-pill="1"]'), null, 'elapsed >=2000ms with count=2 (<3) must not mount fixed fallback');

      // 3rd miss now meets both >=3 counts and >=2000ms elapsed
      envTimeOnly.runAnchorTick();
      const pill = envTimeOnly.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, '3rd miss after >=2000ms must mount Tier 4 fixed fallback inside body');
      assert.equal(pill.parentElement, envTimeOnly.doc.body);
      assert.equal(pill.style.position, 'fixed');
    } finally {
      envTimeOnly.cleanup();
    }
  }

  // Case 6: Tier 2a (aria-label without data-testid) + off-row stray permission button must not block same-row text candidate
  {
    const env = createMockDomSandbox();
    try {
      const { view, rightGroup, permBtn } = buildConvView(env.MockElement, env.doc, {
        permText: 'Turbo',
        permAria: '',
        withModelTrigger: false,
        modelText: 'Gemini 2.5 Pro'
      });
      permBtn.removeAttribute('data-testid');
      view.querySelector('[data-testid="agent-input-box"]').removeAttribute('data-testid');
      view.querySelector('.agy-composer-footer').className = 'legacy-footer flex';

      // Add a stray off-row permission button in message stream (bottom > 0.55*800, different top=460 vs 629)
      const strayBtn = new env.MockElement('BUTTON');
      strayBtn.setAttribute('aria-label', 'Allow tool permission once');
      strayBtn.innerText = 'Allow';
      strayBtn.setRect({ x: 420, y: 460, width: 80, height: 28 });
      view.appendChild(strayBtn);

      vm.runInNewContext(overlaySrc, env.sandbox);
      let pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill);
      assert.equal(pill.parentElement, rightGroup, 'same-row text button must beat off-row stray permission aria button');
      assert.equal(pill.nextSibling, permBtn);
    } finally {
      env.cleanup();
    }

    // Pure Tier 2a: aria-label on narrow icon-only button without data-testid
    const env2 = createMockDomSandbox();
    try {
      const { rightGroup, permBtn } = buildConvView(env2.MockElement, env2.doc, {
        permText: '',
        permAria: '智能体权限预设：极速'
      });
      permBtn.removeAttribute('data-testid');
      vm.runInNewContext(overlaySrc, env2.sandbox);
      const pill = env2.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'Tier 2a aria-label without data-testid must mount');
      assert.equal(pill.parentElement, rightGroup);
      assert.equal(pill.nextSibling, permBtn);
    } finally {
      env2.cleanup();
    }
  }

  // Case 7: Tier 2b zh-CN text ("极速") without data-testid or aria-label
  {
    const env = createMockDomSandbox();
    try {
      const { rightGroup, permBtn } = buildConvView(env.MockElement, env.doc, {
        permText: '极速',
        permAria: ''
      });
      permBtn.removeAttribute('data-testid');
      vm.runInNewContext(overlaySrc, env.sandbox);
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'Tier 2b zh-CN text without data-testid/aria must mount');
      assert.equal(pill.parentElement, rightGroup);
      assert.equal(pill.nextSibling, permBtn);
    } finally {
      env.cleanup();
    }
  }

  // Case 8: Hidden 0x0 [data-testid="agent-input-box"] .agy-composer-footer must not block another visible .agy-composer-footer
  {
    const env = createMockDomSandbox();
    try {
      const { view } = buildConvView(env.MockElement, env.doc, { withComposer: false });
      const hiddenBox = new env.MockElement('DIV');
      hiddenBox.setAttribute('data-testid', 'agent-input-box');
      hiddenBox.setRect({ x: 0, y: 0, width: 0, height: 0 });
      const hiddenFooter = new env.MockElement('DIV');
      hiddenFooter.className = 'agy-composer-footer';
      hiddenFooter.setRect({ x: 0, y: 0, width: 0, height: 0 });
      hiddenBox.appendChild(hiddenFooter);
      view.appendChild(hiddenBox);

      const visFooter = new env.MockElement('DIV');
      visFooter.className = 'agy-composer-footer flex';
      visFooter.setRect({ x: 386, y: 627, width: 758, height: 32 });
      const visLeft = new env.MockElement('DIV');
      visLeft.setRect({ x: 388, y: 629, width: 594, height: 28 });
      const visRight = new env.MockElement('DIV');
      visRight.setRect({ x: 986, y: 629, width: 156, height: 28 });
      const visMic = new env.MockElement('BUTTON');
      visMic.setAttribute('aria-label', '录制语音备忘录');
      visMic.setRect({ x: 1040, y: 629, width: 28, height: 28 });
      visRight.appendChild(visMic);
      visFooter.appendChild(visLeft);
      visFooter.appendChild(visRight);
      view.appendChild(visFooter);

      vm.runInNewContext(overlaySrc, env.sandbox);
      const pill = env.doc.querySelector('[data-ag-ctx-pill="1"]');
      assert.ok(pill, 'visible standalone .agy-composer-footer must mount despite hidden agent-input-box footer');
      assert.equal(pill.parentElement, visRight);
      assert.equal(pill.nextSibling, visMic);
    } finally {
      env.cleanup();
    }
  }

  // Case 9: composer.js runtime behavior: upper-screen agent-input-box (<0.35h), zh-CN exclusion, and icon-only .agy-stop-button exclusion
  {
    const env = createMockDomSandbox({ innerHeight: 800 });
    try {
      const { view, inputBox, editor, footer, rightGroup, micBtn } = buildConvView(env.MockElement, env.doc, {
        withPermTrigger: false
      });
      // Place composer in upper half (bottom=120 < 0.35*800=280, e.g. new-chat centered composer)
      inputBox.setRect({ x: 381, y: 76, width: 768, height: 82 });
      editor.setRect({ x: 386, y: 80, width: 758, height: 40 });
      editor.innerText = 'test submit content';
      footer.setRect({ x: 386, y: 124, width: 758, height: 32 });
      rightGroup.setRect({ x: 986, y: 126, width: 156, height: 28 });
      micBtn.setRect({ x: 1040, y: 126, width: 28, height: 28 });

      const addCtxBtn = new env.MockElement('BUTTON');
      addCtxBtn.setAttribute('aria-label', '添加上下文');
      addCtxBtn.setRect({ x: 986, y: 126, width: 28, height: 28 });
      rightGroup.insertBefore(addCtxBtn, micBtn);

      // Pure icon-only .agy-stop-button without testid or text on the far right
      const stopBtn = new env.MockElement('BUTTON');
      stopBtn.className = 'agy-stop-button rounded-full';
      stopBtn.setRect({ x: 1114, y: 126, width: 28, height: 28 });
      rightGroup.appendChild(stopBtn);

      vm.runInNewContext(overlaySrc, env.sandbox);
      const st1 = env.win.__agContextMonitorOverlay.inspectChatSubmitState(CONV_ID, true);
      assert.equal(st1.hasEditor, true, 'editor inside agent-input-box above 0.35h must be found');
      assert.equal(st1.focused, true);
      assert.equal(st1.hasCancelBtn, true, 'icon-only .agy-stop-button must be detected as live cancel button');
      assert.equal(st1.sendBtnRect, null, 'excluded zh-CN buttons and .agy-stop-button must never be picked as sendBtnRect');

      // Remove stopBtn and move zh-CN excluded buttons (no aria-haspopup/expanded) into rightmost fallback zone (r.right >= 1080) before adding sendBtn
      stopBtn.remove();
      micBtn.setRect({ x: 1114, y: 126, width: 28, height: 28 });
      addCtxBtn.setRect({ x: 1084, y: 126, width: 28, height: 28 });
      const zhModeBtn = new env.MockElement('BUTTON');
      zhModeBtn.innerText = '极速';
      zhModeBtn.setRect({ x: 1054, y: 126, width: 32, height: 28 });
      rightGroup.appendChild(zhModeBtn);

      const stMid = env.win.__agContextMonitorOverlay.inspectChatSubmitState(CONV_ID, false);
      assert.equal(stMid.hasCancelBtn, false);
      assert.equal(stMid.sendBtnRect, null, 'zh-CN excluded buttons inside rightmost candidate zone must not be picked as sendBtnRect');

      // Now add real send button -> must resolve exact sendBtnRect
      const sendBtn = new env.MockElement('BUTTON');
      sendBtn.setAttribute('data-testid', 'send-button');
      sendBtn.setRect({ x: 1114, y: 126, width: 28, height: 28 });
      rightGroup.appendChild(sendBtn);

      const st2 = env.win.__agContextMonitorOverlay.inspectChatSubmitState(CONV_ID, false);
      assert.equal(st2.hasCancelBtn, false);
      assert.equal(st2.exactSendBtn, true);
      assert.deepEqual({ x: st2.sendBtnRect?.x, y: st2.sendBtnRect?.y }, { x: 1128, y: 140 });
    } finally {
      env.cleanup();
    }
  }
});

test('Configure-InputBarCdp.ps1 Resolve-PhysicalPath and Sync-SidecarFiles handle PSDrives, relative paths, UNC roots, junctions, loops, and -Status cleanly', t => {
  const { spawnSync } = require('node:child_process');
  const { root } = makeFixture(t);
  const scriptPath = path.resolve(__dirname, '..', 'plugins', 'context-monitor', 'scripts', 'Configure-InputBarCdp.ps1');
  const pwsh = process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe';

  const realDir = path.join(root, 'real-plugin');
  const junctionDir = path.join(root, 'junction-plugin');
  fs.mkdirSync(path.join(realDir, 'sub'), { recursive: true });

  const psCmd = `
    $ErrorActionPreference = 'Stop'
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TEST_SCRIPT_PATH, [ref]$null, [ref]$null)
    $fnRes = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Resolve-PhysicalPath' }, $false)
    $fnSync = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Sync-SidecarFiles' }, $false)
    if (-not $fnRes) { throw 'Resolve-PhysicalPath not found' }
    if (-not $fnSync) { throw 'Sync-SidecarFiles not found' }
    . ([scriptblock]::Create($fnRes.Extent.Text))
    . ([scriptblock]::Create($fnSync.Extent.Text))

    $realDir = $env:TEST_REAL_DIR
    $juncDir = $env:TEST_JUNC_DIR
    $testRoot = $env:TEST_ROOT

    $driveRoot = [System.IO.Path]::GetPathRoot($realDir)
    $rootRes = Resolve-PhysicalPath $driveRoot

    New-Item -ItemType Junction -Path $juncDir -Target $realDir | Out-Null
    $r1 = Resolve-PhysicalPath $realDir
    $r2 = Resolve-PhysicalPath $juncDir
    $r3 = Resolve-PhysicalPath (Join-Path $realDir 'sub\\missing.js')
    $r4 = Resolve-PhysicalPath (Join-Path $juncDir 'sub\\missing.js')

    $psDrvMissing = ''
    $psDrvExpected = Join-Path $realDir 'nonexistent\\foo[1].js'
    New-PSDrive -Name AgTestDrv -PSProvider FileSystem -Root $realDir | Out-Null
    try {
      $psDrvMissing = Resolve-PhysicalPath 'AgTestDrv:\\nonexistent\\foo[1].js'
    } finally {
      Remove-PSDrive -Name AgTestDrv -Force -ErrorAction SilentlyContinue
    }

    $relMissing = ''
    $relExpected = Join-Path $realDir 'rel\\missing.js'
    Push-Location -LiteralPath $realDir
    try {
      $relMissing = Resolve-PhysicalPath 'rel\\missing.js'
    } finally {
      Pop-Location
    }

    $uncRoot = '\\\\server\\share'
    $uncSubExpected = '\\\\server\\share\\sub\\missing.js'
    $uncPair = & {
      function Resolve-Path { throw [System.IO.FileNotFoundException]::new() }
      function Test-Path { return $false }
      @{
        root = Resolve-PhysicalPath $uncRoot
        sub  = Resolve-PhysicalPath $uncSubExpected
      }
    }
    $uncRes = $uncPair.root
    $uncSubRes = $uncPair.sub

    $loopA = Join-Path $testRoot 'loop-a'
    $loopB = Join-Path $testRoot 'loop-b'
    $loopRes = ''
    try {
      & cmd.exe /c "mklink /J \`"$loopA\`" \`"$loopB\`" >nul && mklink /J \`"$loopB\`" \`"$loopA\`" >nul"
      if ($LASTEXITCODE -ne 0) { throw "mklink failed: $LASTEXITCODE" }
      $loopRes = Resolve-PhysicalPath $loopA
    } finally {
      try { [System.IO.Directory]::Delete($loopA, $false) } catch {}
      try { [System.IO.Directory]::Delete($loopB, $false) } catch {}
    }

    $srcSidecar = Join-Path $testRoot 'sync-src'
    $dstNormal = Join-Path $testRoot 'sync-dst-normal'
    $dstSubJunc = Join-Path $testRoot 'sync-dst-subjunc'
    New-Item -ItemType Directory -Path (Join-Path $srcSidecar 'overlay') -Force | Out-Null
    New-Item -ItemType Directory -Path $dstNormal -Force | Out-Null
    New-Item -ItemType Directory -Path $dstSubJunc -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $srcSidecar 'cdp-bridge.mjs') -Value 'bridge-v1' -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $srcSidecar 'overlay\\lifecycle.js') -Value 'lifecycle-v1' -Encoding UTF8

    Sync-SidecarFiles $srcSidecar $dstNormal
    $normalBridge = (Get-Content -Raw -Encoding UTF8 (Join-Path $dstNormal 'cdp-bridge.mjs')).Trim()
    $normalLifecycle = (Get-Content -Raw -Encoding UTF8 (Join-Path $dstNormal 'overlay\\lifecycle.js')).Trim()
    $nestedExists = Test-Path -LiteralPath (Join-Path $dstNormal 'overlay\\overlay')

    $dstOverlayJunc = Join-Path $dstSubJunc 'overlay'
    New-Item -ItemType Junction -Path $dstOverlayJunc -Target (Join-Path $srcSidecar 'overlay') | Out-Null
    $subJuncBridge = ''
    try {
      Sync-SidecarFiles $srcSidecar $dstSubJunc
      $subJuncBridge = (Get-Content -Raw -Encoding UTF8 (Join-Path $dstSubJunc 'cdp-bridge.mjs')).Trim()
    } finally {
      try { [System.IO.Directory]::Delete($dstOverlayJunc, $false) } catch {}
    }

    @{
      driveRoot = $driveRoot
      rootRes = $rootRes
      real = $r1
      junc = $r2
      realMissing = $r3
      juncMissing = $r4
      psDrvMissing = $psDrvMissing
      psDrvExpected = $psDrvExpected
      relMissing = $relMissing
      relExpected = $relExpected
      uncRoot = $uncRoot
      uncRes = $uncRes
      uncSubExpected = $uncSubExpected
      uncSubRes = $uncSubRes
      loopRes = $loopRes
      normalBridge = $normalBridge
      normalLifecycle = $normalLifecycle
      nestedExists = $nestedExists
      subJuncBridge = $subJuncBridge
    } | ConvertTo-Json -Compress
  `;

  const res = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      TEST_SCRIPT_PATH: scriptPath,
      TEST_ROOT: root,
      TEST_REAL_DIR: realDir,
      TEST_JUNC_DIR: junctionDir
    }
  });
  assert.equal(res.status, 0, `pwsh failed: ${res.stderr}\n${res.stdout}`);
  const parsed = JSON.parse(String(res.stdout || '').trim());
  assert.equal(parsed.rootRes.toLowerCase(), parsed.driveRoot.toLowerCase());
  assert.equal(parsed.junc.toLowerCase(), parsed.real.toLowerCase());
  assert.equal(parsed.juncMissing.toLowerCase(), parsed.realMissing.toLowerCase());
  assert.equal(parsed.psDrvMissing.toLowerCase(), parsed.psDrvExpected.toLowerCase());
  assert.equal(parsed.relMissing.toLowerCase(), parsed.relExpected.toLowerCase());
  assert.equal(parsed.uncRes.toLowerCase(), parsed.uncRoot.toLowerCase());
  assert.equal(parsed.uncSubRes.toLowerCase(), parsed.uncSubExpected.toLowerCase());
  assert.ok(parsed.loopRes.length > 0, 'looping junctions must hit depth cap and return non-empty path');
  assert.equal(parsed.normalBridge, 'bridge-v1');
  assert.equal(parsed.normalLifecycle, 'lifecycle-v1');
  assert.equal(parsed.nestedExists, false);
  assert.equal(parsed.subJuncBridge, 'bridge-v1');

  const statusRes = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', scriptPath, '-Status'], {
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(statusRes.status, 0, `Configure-InputBarCdp.ps1 -Status failed: ${statusRes.stderr}`);
});
