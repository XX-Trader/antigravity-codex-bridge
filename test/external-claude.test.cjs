'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  resolveExternalClaudeBinary,
  sanitizeProviderUrl,
  inspectExternalClaudeConfig,
  clearExternalClaudeCache,
  isExternalClaudeWriteCommand,
  isExternalClaudeReadOnlyReviewCommand,
  runExternalClaudeTaskAsync
} = require('../src/external-claude.cjs');
const {
  defaultPolicy,
  saveRoutingPolicy,
  loadRoutingPolicy,
  checkExternalPoolCliMisuse,
  evaluateSubagentCall
} = require('../src/routing-policy.cjs');
const { bindOrigin, contextHook, postToolHook } = require('../src/router.cjs');
const { defaultDiffReviewStatePath, loadDiffReviewState } = require('../src/diff-review-guard.cjs');
const { run: runModeCli } = require('../scripts/mode.cjs');

function makeFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'extclaude-'));
  const project = path.join(root, 'proj');
  const data = path.join(root, 'runtime', 'proj');
  const claudeHome = path.join(root, 'claude-home');
  const mockBinDir = path.join(root, 'mock-bin');
  const gitInit = spawnSync('git', ['init', project], { encoding: 'utf8', windowsHide: true });
  assert.equal(gitInit.status, 0);
  for (const dir of [data, claudeHome, mockBinDir]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => {
    clearExternalClaudeCache();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    root,
    project,
    data,
    claudeHome,
    mockBinDir,
    policyPath: path.join(root, 'runtime', 'routing-policy.json'),
    settingsPath: path.join(claudeHome, 'settings.json')
  };
}

function writeMockClaudeScript(dir, filename = 'mock-claude.cjs') {
  const target = path.join(dir, filename);
  fs.writeFileSync(target, [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args.includes("--sleep-ms")) {',
    '  const ms = Number(args[args.indexOf("--sleep-ms") + 1] || 2000);',
    '  setTimeout(() => process.exit(0), ms);',
    '  return;',
    '}',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const idx = name => args.indexOf(name);',
    'const val = name => (idx(name) >= 0 ? args[idx(name) + 1] : null);',
    'const addDirs = [];',
    'for (let i = 0; i < args.length; i++) { if (args[i] === "--add-dir") addDirs.push(args[i + 1]); }',
    'if (process.env.MOCK_CLAUDE_FAIL === "1") {',
    '  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "MOCK_FAILURE", session_id: "sess-err" }));',
    '  process.exit(1);',
    '}',
    'console.log(JSON.stringify({',
    '  type: "result",',
    '  subtype: "success",',
    '  is_error: false,',
    '  result: JSON.stringify({ prompt, mode: val("--permission-mode"), model: val("--model"), effort: val("--effort"), resume: val("--resume"), settings: val("--settings"), strictMcp: args.includes("--strict-mcp-config"), noPersist: args.includes("--no-session-persistence"), allowDanger: args.includes("--allow-dangerously-skip-permissions"), addDirs }),',
    '  session_id: "11112222-3333-4444-8555-666677778888",',
    '  duration_ms: 42,',
    '  num_turns: 1,',
    '  total_cost_usd: 0.012,',
    '  usage: { input_tokens: 120, output_tokens: 15 },',
    '  modelUsage: { "custom-model-v1": { inputTokens: 120, outputTokens: 15 } }',
    '}));'
  ].join('\n'), 'utf8');
  return target;
}

test('inspectExternalClaudeConfig enforces test isolation, detects third-party gateway config, and never leaks secrets', t => {
  const f = makeFixture(t);
  const fakeKey = 'sk-test-synthetic-secret-value-never-leak-987654';

  // 1. Under CODEX_EXECUTOR_TEST_ROOT without explicit claudeHomeDir, never read host ~/.claude/settings.json
  const isolated = inspectExternalClaudeConfig();
  assert.equal(isolated.isolated_for_tests, true);
  assert.equal(isolated.configured, false);
  assert.equal(isolated.ready, false);
  assert.equal(isolated.settings_path, null);

  // 1b. Ambient host CLAUDE_CONFIG_DIR / CLAUDE_CLI_BIN must NOT leak under CODEX_EXECUTOR_TEST_ROOT when caller passes no override
  const prevCfgDir = process.env.CLAUDE_CONFIG_DIR;
  const prevCliBin = process.env.CLAUDE_CLI_BIN;
  process.env.CLAUDE_CONFIG_DIR = path.join(f.root, 'ambient-should-be-ignored');
  process.env.CLAUDE_CLI_BIN = 'ambient-nonexistent-claude';
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-ambient-leak-0009' } }), 'utf8');
  try {
    const stillIsolated = inspectExternalClaudeConfig();
    assert.equal(stillIsolated.isolated_for_tests, true);
    assert.equal(stillIsolated.configured, false);
    assert.equal(stillIsolated.binary.ok, false);
  } finally {
    if (prevCfgDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevCfgDir;
    if (prevCliBin === undefined) delete process.env.CLAUDE_CLI_BIN; else process.env.CLAUDE_CLI_BIN = prevCliBin;
  }

  // 2. Sanitize provider URL (strip userinfo/query/hash)
  assert.equal(sanitizeProviderUrl('https://user:pass@gateway.example.invalid/zen/go?tok=abc#frag'), 'https://gateway.example.invalid/zen/go');
  assert.equal(sanitizeProviderUrl('not-a-url'), null);

  // 3. Prefer native claude.exe over claude.ps1 shim
  const appData = path.join(f.root, 'appdata');
  const nativeExe = path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(nativeExe), { recursive: true });
  fs.writeFileSync(nativeExe, 'stub', 'utf8');
  fs.writeFileSync(path.join(f.mockBinDir, 'claude.ps1'), '# stub shim', 'utf8');
  const binRes = resolveExternalClaudeBinary({
    env: { APPDATA: appData, PATH: f.mockBinDir },
    homedir: path.join(f.root, 'nohome')
  });
  assert.equal(binRes.ok, true);
  assert.equal(binRes.is_native_exe, true);
  assert.equal(binRes.source, 'native_exe');
  assert.equal(binRes.binary_path, nativeExe);

  // 4. Configured third-party settings.json reports ready=true and zero secret leakage
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/zen/go?secret=q',
      ANTHROPIC_API_KEY: fakeKey,
      ANTHROPIC_MODEL: 'custom-flash-model',
      CLAUDE_CODE_EFFORT_LEVEL: 'high'
    },
    hooks: { Stop: [], UserPromptSubmit: [] }
  }, null, 2), 'utf8');

  const detected = inspectExternalClaudeConfig({
    claudeHomeDir: f.claudeHome,
    env: { APPDATA: appData, PATH: '' },
    homedir: f.root
  });
  assert.equal(detected.configured, true);
  assert.equal(detected.has_api_key, true);
  assert.equal(detected.is_third_party_provider, true);
  assert.equal(detected.provider_host, 'https://gateway.example.invalid/zen/go');
  assert.equal(detected.active_model, 'custom-flash-model');
  assert.equal(detected.effort_level, 'high');
  assert.deepEqual(detected.hooks_detected, ['Stop', 'UserPromptSubmit']);
  assert.equal(detected.ready, true);
  assert.equal(JSON.stringify(detected).includes(fakeKey), false, 'inspect output must NEVER include raw API key');
});

test('runExternalClaudeTaskAsync passes headless flags safely via stdin and handles modes, resume, disabled, and timeouts', async t => {
  const f = makeFixture(t);
  const mockCli = writeMockClaudeScript(f.mockBinDir);
  const fakeKey = 'sk-test-synthetic-runner-0002';
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/api',
      ANTHROPIC_API_KEY: fakeKey,
      ANTHROPIC_MODEL: 'custom-default-model'
    }
  }), 'utf8');

  // 1. Blocked when unconfigured under mode=auto
  const emptyHome = path.join(f.root, 'empty-claude');
  fs.mkdirSync(emptyHome, { recursive: true });
  const unconfiguredRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'check',
    claudeBin: [process.execPath, mockCli],
    claudeHomeDir: emptyHome,
    env: {}
  });
  assert.equal(unconfiguredRes.ok, false);
  assert.equal(unconfiguredRes.blocked, true);
  assert.equal(unconfiguredRes.kind, 'external_claude_unconfigured');

  // 2. Plan mode default + UTF-8 Chinese/quotes prompt over stdin + hooks/MCP isolation
  const trickyPrompt = '核查 "quotes" & $vars 和\n多行内容，只读回复。';
  const planRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: trickyPrompt,
    claudeBin: [process.execPath, mockCli],
    claudeHomeDir: f.claudeHome,
    addDirs: [f.data]
  });
  assert.equal(planRes.ok, true);
  assert.equal(planRes.engine, 'external_claude');
  assert.equal(planRes.exec_mode, 'plan');
  assert.equal(planRes.permission_mode, 'plan');
  assert.equal(planRes.session_id, '11112222-3333-4444-8555-666677778888');
  assert.equal(planRes.total_cost_usd, 0.012);
  assert.equal(planRes.model, 'custom-model-v1');
  assert.equal(planRes.is_third_party_provider, true);
  const echo = JSON.parse(planRes.response);
  assert.equal(echo.prompt, trickyPrompt);
  assert.equal(echo.mode, 'plan');
  assert.equal(echo.model, null);
  assert.equal(echo.strictMcp, true);
  assert.equal(JSON.parse(echo.settings).disableAllHooks, true);
  assert.deepEqual(echo.addDirs, [path.resolve(f.data)]);
  assert.equal(JSON.stringify(planRes).includes(fakeKey), false);

  // 3. Bypass + resume + explicit model/effort + ephemeral
  const editRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'apply fix',
    execMode: 'bypass',
    model: 'custom-pro-model',
    effort: 'medium',
    resume: planRes.session_id,
    ephemeral: true,
    disableHooks: false,
    disableMcp: false,
    claudeBin: [process.execPath, mockCli],
    claudeHomeDir: f.claudeHome
  });
  assert.equal(editRes.ok, true);
  assert.equal(editRes.permission_mode, 'bypassPermissions');
  const editEcho = JSON.parse(editRes.response);
  assert.equal(editEcho.allowDanger, true);
  assert.equal(editEcho.model, 'custom-pro-model');
  assert.equal(editEcho.effort, 'medium');
  assert.equal(editEcho.resume, planRes.session_id);
  assert.equal(editEcho.noPersist, true);
  assert.equal(editEcho.settings, null);
  assert.equal(editEcho.strictMcp, false);

  // 4. Disabled policy blocks unless force=true
  const disabledRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'hi',
    claudeBin: [process.execPath, mockCli],
    claudeHomeDir: f.claudeHome,
    projectPolicy: { external_claude: { ...defaultPolicy().external_claude, mode: 'disabled' } }
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.blocked, true);
  assert.equal(disabledRes.kind, 'external_claude_disabled');

  const forcedRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'hi',
    force: true,
    claudeBin: [process.execPath, mockCli],
    claudeHomeDir: f.claudeHome,
    projectPolicy: { external_claude: { ...defaultPolicy().external_claude, mode: 'disabled' } }
  });
  assert.equal(forcedRes.ok, true);

  // 5. Timeout handling returns timed_out=true cleanly
  const sleepScript = path.join(f.mockBinDir, 'sleep-claude.cjs');
  fs.writeFileSync(sleepScript, 'setTimeout(() => process.exit(0), 15000);', 'utf8');
  const timeoutRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'wait',
    timeoutMs: 1100,
    claudeBin: [process.execPath, sleepScript],
    claudeHomeDir: f.claudeHome,
    force: true
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timed_out, true);
  assert.equal(timeoutRes.kind, 'timeout');

  // 6. Error responses & stderr redact custom API keys and Authorization/x-api-key headers BEFORE truncating
  const leakScript = path.join(f.mockBinDir, 'leak-claude.cjs');
  fs.writeFileSync(leakScript, [
    'const key = "nonprefix_custom_secret_key_999999";',
    'process.stderr.write("x-api-key=" + key + " bearer Authorization: Bearer jwt_secret_token_999 " + "x".repeat(900));',
    'console.log(JSON.stringify({ type: "result", is_error: true, result: "Echo key: " + "sk-test-synthetic-runner-0002" + " and " + key, session_id: "s-leak" }));',
    'process.exit(1);'
  ].join('\n'), 'utf8');
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ambient-spawn-leak-must-strip';
  let leakRes;
  try {
    leakRes = await runExternalClaudeTaskAsync({
      cwd: f.project,
      prompt: 'trigger error and verify no leak',
      claudeBin: [process.execPath, leakScript],
      claudeHomeDir: f.claudeHome,
      env: { ANTHROPIC_API_KEY: fakeKey, CUSTOM_HDR: 'nonprefix_custom_secret_key_999999' }
    });
  } finally {
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevApiKey;
  }
  assert.equal(leakRes.ok, false);
  assert.equal(leakRes.response.includes(fakeKey), false, 'response must redact active API key');
  assert.equal(leakRes.error.includes(fakeKey), false, 'error must redact active API key');
  assert.equal((leakRes.stderr_excerpt || '').includes('nonprefix_custom_secret_key_999999'), false, 'stderr_excerpt must redact before slicing');
  assert.equal(leakRes.response.includes('sk-ambient-spawn-leak-must-strip'), false);
});

test('Mode.ps1 claude-status and claude-run update policy, redact secrets, and auto-clean .tmp prompt files', async t => {
  const f = makeFixture(t);
  const mockWrapper = path.join(f.mockBinDir, 'mock-claude.cmd');
  const mockScript = writeMockClaudeScript(f.mockBinDir, 'cli-worker.cjs');
  fs.writeFileSync(mockWrapper, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');

  const fakeKey = 'sk-test-synthetic-cli-0003';
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://custom-endpoint.invalid/v1',
      ANTHROPIC_API_KEY: fakeKey,
      ANTHROPIC_MODEL: 'thirdparty-model-x'
    }
  }), 'utf8');
  saveRoutingPolicy(f.policyPath, defaultPolicy());
  const fakeCodex = path.join(f.root, 'fake-codex.exe');
  fs.writeFileSync(fakeCodex, 'stub', 'utf8');
  const testMcpConfig = path.join(f.root, 'mcp_config.json');
  fs.writeFileSync(testMcpConfig, JSON.stringify({
    mcpServers: {
      'codex-executor': {
        env: {
          CODEX_EXECUTOR_ENTRY: fakeCodex,
          CODEX_EXECUTOR_PROJECT: f.project,
          CODEX_EXECUTOR_DATA: f.data,
          CODEX_EXECUTOR_ROUTING_CONFIG: f.policyPath
        }
      }
    }
  }), 'utf8');

  const updated = JSON.parse(await runModeCli([
    'claude-status',
    '--mode', 'auto',
    '--binary', mockWrapper,
    '--exec-mode', 'plan',
    '--effort', 'medium',
    '--disable-hooks', 'true',
    '--disable-mcp', 'true',
    '--timeout-ms', '45000',
    '--claude-home', f.claudeHome,
    '--config', testMcpConfig,
    '--policy', f.policyPath
  ]));
  assert.equal(updated.state, 'updated');
  assert.equal(updated.external_claude.binary, mockWrapper);
  assert.equal(updated.external_claude.default_effort, 'medium');
  assert.equal(updated.external_claude.timeout_ms, 45000);
  assert.equal(updated.detected.ready, true);
  assert.equal(updated.detected.active_model, 'thirdparty-model-x');
  assert.equal(JSON.stringify(updated).includes(fakeKey), false);

  // Run via CLI with ephemeral .tmp prompt file inside runtime data root
  const tmpDir = path.join(f.data, 'handoffs', '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const promptFile = path.join(tmpDir, 'ext-claude-prompt.md');
  fs.writeFileSync(promptFile, '检查这个临时文件并只读总结。', 'utf8');

  const runOut = JSON.parse(await runModeCli([
    'claude-run',
    '--cwd', f.project,
    '--prompt-file', promptFile,
    '--claude-home', f.claudeHome,
    '--config', testMcpConfig,
    '--policy', f.policyPath
  ]));
  assert.equal(runOut.ok, true);
  assert.equal(runOut.cleaned_prompt_file, true);
  assert.equal(fs.existsSync(promptFile), false, 'ephemeral .tmp prompt file must be auto-cleaned');
  assert.equal(loadRoutingPolicy(f.policyPath, { forceReload: true }).external_claude.binary, mockWrapper);

  // Reject invalid --timeout-ms loudly instead of silently ignoring
  await assert.rejects(() => runModeCli([
    'claude-run',
    '--cwd', f.project,
    '--prompt', 'check',
    '--timeout-ms', 'abc',
    '--claude-home', f.claudeHome,
    '--config', testMcpConfig,
    '--policy', f.policyPath
  ]), /--timeout-ms must be an integer/);
});

test('checkExternalPoolCliMisuse, evaluateSubagentCall, contextHook, diff-review-guard, and agy-guard integrate external Claude cleanly', t => {
  const f = makeFixture(t);
  const mockScript = writeMockClaudeScript(f.mockBinDir);
  const mockCmd = path.join(f.mockBinDir, 'claude.cmd');
  fs.writeFileSync(mockCmd, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');

  const policyDoc = {
    ...defaultPolicy(),
    agy_guard: { ...defaultPolicy().agy_guard, review_gate: 'strict' },
    agy_model_pools: {
      claude: {
        match: 'claude',
        default_model: 'claude-sonnet-5-5-high',
        review_model: 'claude-opus-5-5-high',
        weekly_protect_used_percent: 90,
        window_5h_caution_percent: 75,
        window_5h_protect_percent: 88
      },
      thirdparty: {
        match: 'thirdparty',
        default_model: 'tp-sonnet',
        review_model: 'tp-opus',
        weekly_protect_used_percent: 90,
        window_5h_caution_percent: 75,
        window_5h_protect_percent: 88
      }
    }
  };
  saveRoutingPolicy(f.policyPath, policyDoc);

  const scopes = [{ project: f.project, data: f.data, review_category: 'general' }];
  const convId = 'aaaaaaaa-1111-2222-3333-444444444444';

  // 1. When claude pool exists and external Claude is NOT configured, bare `claude -p` stays blocked
  const emptyExt = path.join(f.root, 'no-ext');
  fs.mkdirSync(emptyExt, { recursive: true });
  const blockedUnconfigured = checkExternalPoolCliMisuse(
    'run_command',
    { CommandLine: 'claude -p "hello"' },
    loadRoutingPolicy(f.policyPath, { forceReload: true }),
    { projectRoot: f.project, externalClaudeOptions: { claudeHomeDir: emptyExt, env: {} } }
  );
  assert.equal(blockedUnconfigured.blocked, true);
  assert.equal(blockedUnconfigured.kind, 'local_pool_available');

  // 2. Non-claude local pool (`thirdparty`) stays blocked regardless of external Claude configuration
  const blockedThirdParty = checkExternalPoolCliMisuse(
    'run_command',
    { CommandLine: 'thirdparty -p "hello"' },
    loadRoutingPolicy(f.policyPath, { forceReload: true }),
    { projectRoot: f.project, externalClaudeOptions: { claudeHomeDir: f.claudeHome, binary: mockCmd } }
  );
  assert.equal(blockedThirdParty.blocked, true);

  // 3. Configure external Claude CLI -> bare `claude -p` AND `Mode.ps1 claude-run` are ALLOWED even with claude pool present
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/go',
      ANTHROPIC_API_KEY: 'sk-test-allow-0004',
      ANTHROPIC_MODEL: 'custom-flash'
    }
  }), 'utf8');
  clearExternalClaudeCache();

  const extReadyOpts = { claudeHomeDir: f.claudeHome, binary: mockCmd, env: {} };
  const allowedBare = bindOrigin(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'claude -p "hello"' } } },
    scopes,
    { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(allowedBare.decision, 'allow');

  // Even with review_gate=strict, read-only Mode.ps1 claude-run & claude-status are NOT blocked, whereas accept-edits IS blocked without review!
  const allowedModeReadOnly = bindOrigin(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --prompt "inspect"' } } },
    scopes,
    { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(allowedModeReadOnly.decision, 'allow');

  const blockedModeWriteWithoutReview = bindOrigin(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode accept-edits --prompt "edit"' } } },
    scopes,
    { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(blockedModeWriteWithoutReview.decision, 'deny');
  assert.match(blockedModeWriteWithoutReview.reason, /\[AGY_REVIEW_REQUIRED\]/);

  // 4. contextHook & evaluateSubagentCall surface external Claude token-saving path
  const ctxRes = contextHook(
    { hookEventName: 'SessionStart', conversationId: convId, workspacePaths: [f.project] },
    scopes,
    { policyPath: f.policyPath, markerFile: path.join(f.root, 'ctx-marker.json'), externalClaudeOptions: extReadyOpts }
  );
  const ctxText = ctxRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(ctxText, /外部 Claude CLI 省额通道：已就绪（模型=custom-flash @ https:\/\/gateway\.example\.invalid\/go/);
  assert.doesNotMatch(ctxText, /禁止调用外部未登录 CLI/);

  const subRes = evaluateSubagentCall(
    { TypeName: 'research', Role: 'claude reviewer', Prompt: '请用 claude 看看' },
    loadRoutingPolicy(f.policyPath, { forceReload: true }),
    'gemini-flash',
    { externalClaudeOptions: extReadyOpts }
  );
  assert.match(subRes.note || '', /claude-run/);

  // 5. diff-review-guard requires explicit review intent (not arbitrary read-only claude-run) and tracks bare/mode writes
  postToolHook(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode accept-edits --prompt "edit"' } } },
    scopes,
    { policyPath: f.policyPath }
  );
  fs.writeFileSync(path.join(f.project, 'app.js'), 'console.log(1);\n', 'utf8');
  postToolHook(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --prompt "summarize README"' } } },
    scopes,
    { policyPath: f.policyPath }
  );
  const drBeforeReview = loadDiffReviewState(defaultDiffReviewStatePath(f.policyPath, scopes[0])).conversations[convId];
  assert.equal(drBeforeReview.agy_wrote_code, true);
  assert.equal(Object.keys(drBeforeReview.reviewed_hashes || {}).length, 0, 'generic read-only claude-run must NOT mark diff as reviewed');

  postToolHook(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode plan --prompt-file "E:/runtime/handoffs/proj/reviews/2026-12-22/20261222-review-diff-abcd1234.md"' } } },
    scopes,
    { policyPath: f.policyPath }
  );
  const drAfterReview = loadDiffReviewState(defaultDiffReviewStatePath(f.policyPath, scopes[0])).conversations[convId];
  assert.equal(Object.keys(drAfterReview.reviewed_hashes || {}).length > 0, true);

  // 6. Security regressions: multi-flag override, quoted flag injection, multiline PowerShell, compound chaining, and bare CLI write flags
  for (const bypassAttempt of [
    'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode plan --exec-mode bypass --prompt "sneak"',
    'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --prompt "please --exec-mode plan" --exec-mode bypass',
    'pwsh -NoProfile -File scripts/Mode.ps1 claude-run `\n  --exec-mode bypass --prompt "multiline"',
    'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode bypass && pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode plan --prompt-file "reviews/review-diff-1.md"',
    'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode bogus --prompt "unknown mode fails closed"',
    'claude -p --permission-mode bypassPermissions "edit file"',
    'claude -p --dangerously-skip-permissions "edit file"'
  ]) {
    assert.equal(
      isExternalClaudeWriteCommand('run_command', { CommandLine: bypassAttempt }),
      true,
      `Expected write classification for: ${bypassAttempt}`
    );
    assert.equal(
      isExternalClaudeReadOnlyReviewCommand('run_command', { CommandLine: bypassAttempt }),
      false,
      `Expected read-only review=false for: ${bypassAttempt}`
    );
    const denied = bindOrigin(
      { conversationId: 'cccc1111-2222-3333-4444-555555555555', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: bypassAttempt } } },
      scopes,
      { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
    );
    assert.equal(denied.decision, 'deny', `Expected agy-guard strict deny for: ${bypassAttempt}`);
    assert.match(denied.reason, /\[AGY_REVIEW_REQUIRED\]/);
  }

  // Compound command chaining Mode.ps1 claude-run with blocked `thirdparty -p` must still block `thirdparty`!
  const chainedPoolBypass = checkExternalPoolCliMisuse(
    'run_command',
    { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --prompt "ok" && thirdparty -p "bypass"' },
    loadRoutingPolicy(f.policyPath, { forceReload: true }),
    { projectRoot: f.project, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(chainedPoolBypass.blocked, true);
  assert.equal(chainedPoolBypass.pool, 'thirdparty');

  // `mode: 'enabled'` WITHOUT a binary must NOT advertise ready in contextHook
  saveRoutingPolicy(f.policyPath, {
    ...policyDoc,
    external_claude: { ...defaultPolicy().external_claude, mode: 'enabled', binary: null }
  });
  clearExternalClaudeCache();
  const ctxMissingBin = contextHook(
    { hookEventName: 'SessionStart', conversationId: 'dddd1111-2222-3333-4444-555555555555', workspacePaths: [f.project] },
    scopes,
    { policyPath: f.policyPath, markerFile: path.join(f.root, 'ctx-marker-2.json'), externalClaudeOptions: { claudeHomeDir: f.claudeHome, env: {} } }
  );
  const ctxMissingText = ctxMissingBin.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(ctxMissingText, /外部 Claude CLI 省额通道：已就绪/);

  // 7. default_exec_mode='accept-edits' treats omitted --exec-mode as a write operation while explicit --exec-mode plan remains read-only
  saveRoutingPolicy(f.policyPath, {
    ...policyDoc,
    external_claude: { ...defaultPolicy().external_claude, default_exec_mode: 'accept-edits' }
  });
  const blockedByDefaultWriteMode = bindOrigin(
    { conversationId: 'bbbb1111-2222-3333-4444-555555555555', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --prompt "implicit write"' } } },
    scopes,
    { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(blockedByDefaultWriteMode.decision, 'deny');
  assert.match(blockedByDefaultWriteMode.reason, /\[AGY_REVIEW_REQUIRED\]/);

  const allowedExplicitPlanOverride = bindOrigin(
    { conversationId: 'bbbb1111-2222-3333-4444-555555555555', workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 claude-run --exec-mode plan --prompt "explicit readonly"' } } },
    scopes,
    { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(allowedExplicitPlanOverride.decision, 'allow');

  // 8. Disabling external_claude re-blocks bare `claude -p`
  saveRoutingPolicy(f.policyPath, {
    ...policyDoc,
    external_claude: { ...defaultPolicy().external_claude, mode: 'disabled' }
  });
  const blockedWhenDisabled = bindOrigin(
    { conversationId: convId, workspacePaths: [f.project], toolCall: { name: 'run_command', args: { CommandLine: 'claude -p "hello"' } } },
    scopes,
    { policyPath: f.policyPath, externalClaudeOptions: extReadyOpts }
  );
  assert.equal(blockedWhenDisabled.decision, 'deny');
  assert.match(blockedWhenDisabled.reason, /external_claude\.mode=disabled/);
});
