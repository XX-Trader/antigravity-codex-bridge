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
