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
  redactSecretLikeText,
  defaultExternalClaudeHealthPath,
  withHealthFileLock,
  classifyExternalClaudeFailure,
  evaluateExternalClaudeHealth,
  recordExternalClaudeOutcome,
  resetExternalClaudeHealth,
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

test('classifyExternalClaudeFailure distinguishes transient_network, rate_limit, forbidden_403, hard_block, and client_error without false positives', () => {
  // 1. Transient network / timeout / 5xx
  for (const sample of [
    { ok: false, timed_out: true, kind: 'timeout', error: '执行超时' },
    { ok: false, error: 'API Error: 503 Service Unavailable {"type":"overloaded_error"}' },
    { ok: false, stderr_excerpt: 'HTTP/1.1 502 Bad Gateway' },
    { ok: false, error: 'fetch failed: read ECONNRESET' }
  ]) {
    const res = classifyExternalClaudeFailure(sample);
    assert.equal(res.category, 'transient_network', `Expected transient_network for: ${JSON.stringify(sample)}`);
  }

  // 2. Rate limit 429 + Retry-After parsing (clamped to 10..600s)
  const rl = classifyExternalClaudeFailure({
    ok: false,
    error: 'HTTP 429 Too Many Requests; Retry-After: 90'
  });
  assert.equal(rl.category, 'rate_limit');
  assert.equal(rl.retry_after_seconds, 90);

  const rlMin = classifyExternalClaudeFailure({
    ok: false,
    error: 'rate_limit_error: retry in 3s'
  });
  assert.equal(rlMin.category, 'rate_limit');
  assert.equal(rlMin.retry_after_seconds, 10);

  // 3. Hard block (401 / 402 / billing / insufficient balance / auth 403)
  for (const sample of [
    { ok: false, error: 'API Error: 401 Unauthorized' },
    { ok: false, error: 'status=402 Payment Required' },
    { ok: false, response: 'Your credit balance is too low (账户余额不足 / 欠费)' },
    { ok: false, error: 'HTTP 403 account suspended and api_key revoked' }
  ]) {
    const res = classifyExternalClaudeFailure(sample);
    assert.equal(res.category, 'hard_block', `Expected hard_block for: ${JSON.stringify(sample)}`);
  }

  // 4. Generic 403 without explicit auth/billing cue -> forbidden_403
  const f403 = classifyExternalClaudeFailure({ ok: false, error: 'Error: 403 Forbidden from edge WAF' });
  assert.equal(f403.category, 'forbidden_403');

  // 5. Client error (400 / invalid request / harmless telemetry numbers) -> NEVER triggers cooldown/block
  for (const sample of [
    { ok: false, error: 'API Error: 400 {"error":{"type":"invalid_request_error","message":"context_length_exceeded"}}' },
    { ok: false, error: 'prompt too long' },
    { ok: false, error: 'local parser failed at line 503 after duration_ms: 401 with 42900 tokens' }
  ]) {
    const res = classifyExternalClaudeFailure(sample);
    assert.equal(res.category, 'client_error', `Expected client_error for: ${JSON.stringify(sample)}`);
  }
});

test('external Claude health tracker enforces 2x503 10m cooldown, same-wave 429 dedup + escalation, 400 isolation, config-change auto-unblock, and --reset-health', async t => {
  const f = makeFixture(t);
  const fakeKey = 'sk-test-synthetic-health-0005';
  const customSecret = 'custom_gateway_secret_do_not_leak_778899';
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-a.invalid/v1',
      ANTHROPIC_API_KEY: fakeKey,
      ANTHROPIC_MODEL: 'model-a'
    }
  }), 'utf8');

  // Scenario-driven mock CLI: reads mode from env.MOCK_SCENARIO
  const scenarioCli = path.join(f.mockBinDir, 'scenario-claude.cjs');
  fs.writeFileSync(scenarioCli, [
    'const fs = require("node:fs");',
    'fs.readFileSync(0, "utf8");',
    'const mode = process.env.MOCK_SCENARIO || "ok";',
    'if (mode === "ok") {',
    '  console.log(JSON.stringify({ type: "result", is_error: false, result: "ok", session_id: "sess-health-ok" }));',
    '  process.exit(0);',
    '}',
    'if (mode === "503") {',
    '  console.log(JSON.stringify({ type: "result", is_error: true, result: "API Error: 503 Service Unavailable secret=" + process.env.EXTRA_SECRET }));',
    '  process.exit(1);',
    '}',
    'if (mode === "400") {',
    '  console.log(JSON.stringify({ type: "result", is_error: true, result: "API Error: 400 invalid_request_error: unknown flag" }));',
    '  process.exit(1);',
    '}',
    'console.log(JSON.stringify({ type: "result", is_error: true, result: mode }));',
    'process.exit(1);'
  ].join('\n'), 'utf8');

  const healthFile = defaultExternalClaudeHealthPath(f.policyPath);
  const t0 = Date.now();
  const baseRun = (mockMode, nowMs, extra = {}) => runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: `step-${mockMode}`,
    claudeBin: [process.execPath, scenarioCli],
    claudeHomeDir: f.claudeHome,
    healthFile,
    nowMs,
    env: { ANTHROPIC_API_KEY: fakeKey, MOCK_SCENARIO: mockMode, EXTRA_SECRET: customSecret },
    ...extra
  });

  // 1. Single 503 stays healthy (threshold=2), and intermediate ok resets streak
  const r503a = await baseRun('503', t0);
  assert.equal(r503a.ok, false);
  assert.equal(r503a.error_category, 'transient_network');
  assert.equal(r503a.health.status, 'healthy');
  assert.equal(r503a.health.consecutive_network_failures, 1);

  const rOk = await baseRun('ok', t0 + 1000);
  assert.equal(rOk.ok, true);
  assert.equal(rOk.health.status, 'healthy');
  assert.equal(rOk.health.consecutive_network_failures, 0);

  // 2. Client 400 never increments failure counters or triggers cooldown
  for (let i = 0; i < 3; i += 1) {
    const r400 = await baseRun('400', t0 + 2000 + i * 1000);
    assert.equal(r400.ok, false);
    assert.equal(r400.error_category, 'client_error');
    assert.equal(r400.health.status, 'healthy');
    assert.equal(r400.health.consecutive_network_failures, 0);
  }

  // 3. Consecutive 2x 503 triggers 10-minute cooldown, blocks until expiry, then auto-recovers
  const r503b1 = await baseRun('503', t0 + 10000);
  assert.equal(r503b1.health.status, 'healthy');
  assert.equal(r503b1.health.consecutive_network_failures, 1);

  const r503b2 = await baseRun('503', t0 + 15000);
  assert.equal(r503b2.health.status, 'cooldown');
  assert.equal(r503b2.health.kind, 'transient_network');
  assert.equal(r503b2.health.remaining_seconds, 600);
  // Secret redaction check inside health file
  const rawHealthText = fs.readFileSync(healthFile, 'utf8');
  assert.equal(rawHealthText.includes(fakeKey), false);
  assert.equal(rawHealthText.includes(customSecret), false);

  const blockedDuringCooldown = await baseRun('ok', t0 + 60000);
  assert.equal(blockedDuringCooldown.ok, false);
  assert.equal(blockedDuringCooldown.blocked, true);
  assert.equal(blockedDuringCooldown.kind, 'external_claude_cooldown');

  const recoveredAfter10m = await baseRun('ok', t0 + 15000 + 10 * 60000 + 1000);
  assert.equal(recoveredAfter10m.ok, true);
  assert.equal(recoveredAfter10m.health.status, 'healthy');
  assert.equal(recoveredAfter10m.health.consecutive_network_failures, 0);

  // 4. 429 same-wave concurrent dedup + cross-wave escalation (60s -> 120s -> 300s) + force recovery
  const cfgInfo = inspectExternalClaudeConfig({ claudeHomeDir: f.claudeHome, env: {} });
  const extCfg = defaultPolicy().external_claude;
  const w1Time = t0 + 20 * 60000;
  const h429w1 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 Too Many Requests' }, cfgInfo, extCfg, w1Time);
  assert.equal(h429w1.status, 'cooldown');
  assert.equal(h429w1.consecutive_rate_limits, 1);
  assert.equal(h429w1.remaining_seconds, 60);

  // In-flight 2nd 429 within active 60s window must NOT escalate consecutive_rate_limits, only honor Retry-After=90
  const h429w1Concurrent = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 Too Many Requests; Retry-After: 90' }, cfgInfo, extCfg, w1Time + 5000);
  assert.equal(h429w1Concurrent.consecutive_rate_limits, 1);
  assert.equal(h429w1Concurrent.remaining_seconds, 90);

  // Wave 2 after expiry -> 120s
  const w2Time = w1Time + 100000;
  const h429w2 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 rate_limit_error' }, cfgInfo, extCfg, w2Time);
  assert.equal(h429w2.consecutive_rate_limits, 2);
  assert.equal(h429w2.remaining_seconds, 120);

  // Wave 3 after expiry (hits threshold=3) -> 300s (5m)
  const w3Time = w2Time + 130000;
  const h429w3 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 rate_limit_error' }, cfgInfo, extCfg, w3Time);
  assert.equal(h429w3.consecutive_rate_limits, 3);
  assert.equal(h429w3.remaining_seconds, 300);

  const forcedRecovery = await baseRun('ok', w3Time + 1000, { force: true });
  assert.equal(forcedRecovery.ok, true);
  assert.equal(forcedRecovery.health.status, 'healthy');
  assert.equal(forcedRecovery.health.consecutive_rate_limits, 0);

  // 5. Generic 403 -> 1st cooldown, 2nd blocked -> switching CC Switch settings auto-unblocks!
  const f403a = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'Error: 403 Forbidden' }, cfgInfo, extCfg, w3Time + 5000);
  assert.equal(f403a.status, 'cooldown');
  assert.equal(f403a.consecutive_403, 1);

  const f403b = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'Error: 403 Forbidden' }, cfgInfo, extCfg, w3Time + 70000);
  assert.equal(f403b.status, 'blocked');
  assert.equal(f403b.kind, 'forbidden_403');

  const blockedCall = await baseRun('ok', w3Time + 71000);
  assert.equal(blockedCall.ok, false);
  assert.equal(blockedCall.blocked, true);
  assert.equal(blockedCall.kind, 'external_claude_hard_blocked');

  // Simulate user switching provider/key in CC Switch (settings.json changes -> new config_fingerprint)
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-b.invalid/v1',
      ANTHROPIC_API_KEY: 'sk-test-switched-channel-0006',
      ANTHROPIC_MODEL: 'model-b'
    }
  }), 'utf8');
  clearExternalClaudeCache();
  const cfgInfoB = inspectExternalClaudeConfig({ claudeHomeDir: f.claudeHome, env: {} });
  assert.notEqual(cfgInfoB.config_fingerprint, cfgInfo.config_fingerprint);
  const autoUnblocked = evaluateExternalClaudeHealth(healthFile, cfgInfoB, extCfg, w3Time + 72000);
  assert.equal(autoUnblocked.status, 'healthy');
  assert.equal(autoUnblocked.available, true);
  assert.equal(autoUnblocked.auto_unblocked, true);
  assert.equal(autoUnblocked.auto_unblocked_reason, 'config_changed');

  // 6. Immediate 402 billing hard block + manual Mode.ps1 claude-status --reset-health
  const blocked402 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'API Error: 402 Payment Required / 欠费' }, cfgInfoB, extCfg, w3Time + 73000);
  assert.equal(blocked402.status, 'blocked');
  assert.equal(blocked402.kind, 'hard_block');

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

  const resetOut = JSON.parse(await runModeCli([
    'claude-status',
    '--reset-health',
    '--claude-home', f.claudeHome,
    '--config', testMcpConfig,
    '--policy', f.policyPath
  ]));
  assert.equal(resetOut.state, 'health_reset');
  assert.equal(resetOut.health.status, 'healthy');
  assert.equal(resetOut.health.reset_reason, 'manual_reset');
});

test('external Claude CLI runs unconstrained concurrent Promise.all tasks safely with zero concurrency cap and atomic health state', async t => {
  const f = makeFixture(t);
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-parallel.invalid/v1',
      ANTHROPIC_API_KEY: 'sk-test-parallel-0007',
      ANTHROPIC_MODEL: 'parallel-model'
    }
  }), 'utf8');

  const barrierDir = path.join(f.root, 'parallel-barrier');
  fs.mkdirSync(barrierDir, { recursive: true });
  const parallelCli = path.join(f.mockBinDir, 'parallel-claude.cjs');
  fs.writeFileSync(parallelCli, [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const barrierDir = process.env.MOCK_BARRIER_DIR;',
    'const expected = Number(process.env.MOCK_BARRIER_COUNT || 6);',
    'fs.writeFileSync(path.join(barrierDir, prompt + ".ready"), String(process.pid), "utf8");',
    'const deadline = Date.now() + 6000;',
    'function poll() {',
    '  const count = fs.readdirSync(barrierDir).filter(name => name.endsWith(".ready")).length;',
    '  if (count >= expected || Date.now() >= deadline) {',
    '    const barrierMet = count >= expected;',
    '    if (prompt === "single-503") {',
    '      console.log(JSON.stringify({ type: "result", is_error: true, result: "API Error: 503 Service Unavailable barrier=" + barrierMet }));',
    '      process.exit(1);',
    '    }',
    '    console.log(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify({ prompt, barrierMet, count }), session_id: "sess-" + prompt }));',
    '    process.exit(0);',
    '    return;',
    '  }',
    '  setTimeout(poll, 20);',
    '}',
    'poll();'
  ].join('\n'), 'utf8');

  const healthFile = defaultExternalClaudeHealthPath(f.policyPath);
  const prompts = ['p1', 'p2', 'p3', 'single-503', 'p4', 'p5'];
  const results = await Promise.all(prompts.map(prompt => runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt,
    claudeBin: [process.execPath, parallelCli],
    claudeHomeDir: f.claudeHome,
    healthFile,
    env: {
      MOCK_BARRIER_DIR: barrierDir,
      MOCK_BARRIER_COUNT: String(prompts.length)
    }
  })));

  // All 6 processes must be alive simultaneously to clear the rendezvous barrier (proves zero concurrency limit)
  const okResults = results.filter(r => r.ok);
  assert.equal(okResults.length, 5);
  for (const r of okResults) {
    const payload = JSON.parse(r.response);
    assert.equal(payload.barrierMet, true, `Task ${payload.prompt} observed only ${payload.count}/${prompts.length} concurrent peers`);
  }
  const err503 = results.find(r => !r.ok);
  assert.equal(err503.error_category, 'transient_network');
  assert.match(err503.response, /barrier=true/);

  const persisted = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
  assert.equal(persisted.schema, 1);
  assert.equal(persisted.status, 'healthy');
  assert.equal(fs.existsSync(`${healthFile}.lock`), false);
});

test('contextHook surfaces three-engine parallelism guidance, cooldown, blocked state, and auto-refreshes fingerprint on state transitions', t => {
  const f = makeFixture(t);
  const mockScript = writeMockClaudeScript(f.mockBinDir);
  const mockCmd = path.join(f.mockBinDir, 'claude.cmd');
  fs.writeFileSync(mockCmd, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/v1',
      ANTHROPIC_API_KEY: 'sk-test-ctx-0008',
      ANTHROPIC_MODEL: 'ctx-model'
    }
  }), 'utf8');
  saveRoutingPolicy(f.policyPath, defaultPolicy());

  const scopes = [{ project: f.project, data: f.data, review_category: 'general' }];
  const convId = 'ffffffff-1111-2222-3333-444444444444';
  const markerFile = path.join(f.root, 'ctx-health-marker.json');
  const healthFile = defaultExternalClaudeHealthPath(f.policyPath);
  const extOpts = { claudeHomeDir: f.claudeHome, binary: mockCmd, env: {} };
  const extCfg = defaultPolicy().external_claude;
  const cfgInfo = inspectExternalClaudeConfig(extOpts);
  const baseMs = Date.now();

  // 1. Healthy -> three-engine parallelism guidance
  const healthyCtx = contextHook(
    { hookEventName: 'PreInvocation', conversationId: convId, workspacePaths: [f.project] },
    scopes,
    { policyPath: f.policyPath, markerFile, externalClaudeOptions: extOpts, externalClaudeHealthFile: healthFile, nowMs: baseMs }
  );
  const healthyText = healthyCtx.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(healthyText, /外部 Claude CLI 省额通道：已就绪/);
  assert.match(healthyText, /三端不限并发协同/);

  // Same state within refresh window -> deduplicated to {}
  const dedupCtx = contextHook(
    { hookEventName: 'PreInvocation', conversationId: convId, workspacePaths: [f.project] },
    scopes,
    { policyPath: f.policyPath, markerFile, externalClaudeOptions: extOpts, externalClaudeHealthFile: healthFile, nowMs: baseMs + 5000 }
  );
  assert.deepEqual(dedupCtx, {});

  // 2. Two 503s -> state flips to cooldown -> PreInvocation fingerprint refreshes immediately!
  recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 503 Service Unavailable' }, cfgInfo, extCfg, baseMs + 6000);
  recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 503 Service Unavailable' }, cfgInfo, extCfg, baseMs + 7000);
  const cooldownCtx = contextHook(
    { hookEventName: 'PreInvocation', conversationId: convId, workspacePaths: [f.project] },
    scopes,
    { policyPath: f.policyPath, markerFile, externalClaudeOptions: extOpts, externalClaudeHealthFile: healthFile, nowMs: baseMs + 8000 }
  );
  const cooldownText = cooldownCtx.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(cooldownText, /外部 Claude CLI 省额通道：\[冷却中\]/);

  // 3. 401 -> state flips to blocked -> PreInvocation refreshes immediately!
  recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 401 Unauthorized' }, cfgInfo, extCfg, baseMs + 9000);
  const blockedCtx = contextHook(
    { hookEventName: 'PreInvocation', conversationId: convId, workspacePaths: [f.project] },
    scopes,
    { policyPath: f.policyPath, markerFile, externalClaudeOptions: extOpts, externalClaudeHealthFile: healthFile, nowMs: baseMs + 10000 }
  );
  const blockedText = blockedCtx.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(blockedText, /外部 Claude CLI 省额通道：\[已熔断屏蔽\]/);
  assert.match(blockedText, /claude-status --reset-health/);
});

test('diff-review P1/P2 fixes: cross-fault cooldown preservation, monotonic 429 escalation, stale mid-flight switch guard, 500/408 + head-tail stdout, camelCase/quoted secrets, and lock token safety', async t => {
  const f = makeFixture(t);
  const fakeKeyA = 'sk-test-channel-a-secret-0001';
  const fakeKeyB = 'sk-test-channel-b-secret-0002';
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-a.invalid/v1',
      ANTHROPIC_API_KEY: fakeKeyA,
      ANTHROPIC_MODEL: 'model-a'
    }
  }), 'utf8');
  const healthFile = defaultExternalClaudeHealthPath(f.policyPath);
  const extCfg = defaultPolicy().external_claude;
  const cfgA = inspectExternalClaudeConfig({ claudeHomeDir: f.claudeHome, env: {} });
  const t0 = Date.now();

  // P1 #2a: 2x503 sets 600s cooldown; subsequent in-flight 429 must NOT shorten cooldown to 60s
  recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 503 Service Unavailable' }, cfgA, extCfg, t0);
  const after2x503 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 503 Service Unavailable' }, cfgA, extCfg, t0 + 1000);
  assert.equal(after2x503.status, 'cooldown');
  assert.equal(after2x503.remaining_seconds, 600);
  const afterInflight429 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 Too Many Requests' }, cfgA, extCfg, t0 + 2000);
  assert.equal(afterInflight429.status, 'cooldown');
  assert.equal(afterInflight429.kind, 'transient_network');
  assert.equal(afterInflight429.remaining_seconds >= 599, true, '429 must not shorten active 10m network cooldown');

  // P1 #2b: During active 429 cooldown (e.g. 300s), interleaved 1st generic 403 preserves duration + kind, and next 429 stays deduped in same wave
  resetExternalClaudeHealth(healthFile, t0 + 5000, { configFingerprint: cfgA.config_fingerprint });
  const h429w1 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 Too Many Requests' }, cfgA, { ...extCfg, rate_limit_initial_seconds: 120 }, t0 + 6000);
  assert.equal(h429w1.remaining_seconds, 120);
  assert.equal(h429w1.consecutive_rate_limits, 1);
  const hInterleaved403 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'Error: 403 Forbidden' }, cfgA, { ...extCfg, rate_limit_initial_seconds: 60 }, t0 + 7000);
  assert.equal(hInterleaved403.kind, 'rate_limit');
  assert.equal(hInterleaved403.remaining_seconds >= 119, true);
  const hNext429SameWave = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 Too Many Requests' }, cfgA, { ...extCfg, rate_limit_initial_seconds: 60 }, t0 + 8000);
  assert.equal(hNext429SameWave.consecutive_rate_limits, 1, 'interleaved 403 must not break same-wave 429 dedup');

  // P2 #6a: Monotonic escalation when custom rate_limit_escalation_threshold >= 5
  resetExternalClaudeHealth(healthFile, t0 + 10000, { configFingerprint: cfgA.config_fingerprint });
  const highThreshCfg = { ...extCfg, rate_limit_initial_seconds: 60, rate_limit_escalation_threshold: 6 };
  let waveT = t0 + 11000;
  let prevSec = 0;
  for (let w = 1; w <= 6; w += 1) {
    const hw = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 429 rate_limit_error' }, cfgA, highThreshCfg, waveT);
    assert.equal(hw.remaining_seconds >= prevSec, true, `wave ${w} (${hw.remaining_seconds}s) must not drop below wave ${w - 1} (${prevSec}s)`);
    prevSec = hw.remaining_seconds;
    waveT += hw.remaining_seconds * 1000 + 2000;
  }

  // P2 #6b: Healthy state with failure streak refreshes metadata & clears old streak when config changes
  resetExternalClaudeHealth(healthFile, waveT, { configFingerprint: cfgA.config_fingerprint, providerHost: cfgA.provider_host, activeModel: cfgA.active_model });
  const one503 = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 503 Service Unavailable' }, cfgA, extCfg, waveT + 1000);
  assert.equal(one503.status, 'healthy');
  assert.equal(one503.consecutive_network_failures, 1);

  // Switch to channel B -> evaluateExternalClaudeHealth clears old streak & refreshes channel metadata with auto_unblocked=false
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-b.invalid/v1',
      ANTHROPIC_API_KEY: fakeKeyB,
      ANTHROPIC_MODEL: 'model-b'
    }
  }), 'utf8');
  clearExternalClaudeCache();
  const cfgB = inspectExternalClaudeConfig({ claudeHomeDir: f.claudeHome, env: {} });
  const healthySwitched = evaluateExternalClaudeHealth(healthFile, cfgB, extCfg, waveT + 2000);
  assert.equal(healthySwitched.status, 'healthy');
  assert.equal(healthySwitched.auto_unblocked, false);
  assert.equal(healthySwitched.consecutive_network_failures, 0);
  assert.equal(healthySwitched.provider_host, 'https://relay-b.invalid/v1');
  assert.equal(healthySwitched.active_model, 'model-b');
  assert.equal(healthySwitched.last_error_category, null);

  // P1 #3: Old spawn-time channel A process finishing AFTER user switched to blocked channel B must NOT auto-unblock/overwrite B
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-a.invalid/v1',
      ANTHROPIC_API_KEY: fakeKeyA,
      ANTHROPIC_MODEL: 'model-a'
    }
  }), 'utf8');
  clearExternalClaudeCache();
  const cfgA2 = inspectExternalClaudeConfig({ claudeHomeDir: f.claudeHome, env: {} });
  resetExternalClaudeHealth(healthFile, Date.now(), { configFingerprint: cfgA2.config_fingerprint, providerHost: cfgA2.provider_host, activeModel: cfgA2.active_model });

  const switchBarrier = path.join(f.root, 'a-started.flag');
  const continueBarrier = path.join(f.root, 'switch-done.flag');
  const midFlightCli = path.join(f.mockBinDir, 'midflight-claude.cjs');
  fs.writeFileSync(midFlightCli, [
    'const fs = require("node:fs");',
    'fs.readFileSync(0, "utf8");',
    'fs.writeFileSync(process.env.MOCK_STARTED_FLAG, "1", "utf8");',
    'const deadline = Date.now() + 5000;',
    'function waitSwitch() {',
    '  if (fs.existsSync(process.env.MOCK_DONE_FLAG) || Date.now() >= deadline) {',
    '    console.log(JSON.stringify({ type: "result", is_error: false, result: "old-a-finished", session_id: "sess-a" }));',
    '    process.exit(0);',
    '    return;',
    '  }',
    '  setTimeout(waitSwitch, 20);',
    '}',
    'waitSwitch();'
  ].join('\n'), 'utf8');

  const taskAPromise = runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'slow task on channel A',
    claudeBin: [process.execPath, midFlightCli],
    claudeHomeDir: f.claudeHome,
    healthFile,
    env: {
      MOCK_STARTED_FLAG: switchBarrier,
      MOCK_DONE_FLAG: continueBarrier
    }
  });

  // Wait until process A has actually spawned, then switch settings to B and block B with 401
  const waitStart = Date.now();
  while (!fs.existsSync(switchBarrier) && Date.now() - waitStart < 4000) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(fs.existsSync(switchBarrier), true);
  fs.writeFileSync(f.settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://relay-b.invalid/v1',
      ANTHROPIC_API_KEY: fakeKeyB,
      ANTHROPIC_MODEL: 'model-b'
    }
  }), 'utf8');
  clearExternalClaudeCache();
  const cfgB2 = inspectExternalClaudeConfig({ claudeHomeDir: f.claudeHome, env: {} });
  const blockedB = recordExternalClaudeOutcome(healthFile, { ok: false, error: 'HTTP 401 Unauthorized' }, cfgB2, extCfg, Date.now());
  assert.equal(blockedB.status, 'blocked');
  fs.writeFileSync(continueBarrier, 'go', 'utf8');

  const resA = await taskAPromise;
  assert.equal(resA.ok, true);
  assert.equal(resA.stale_config_skipped, true);
  assert.equal(resA.health.status, 'blocked', 'stale A completion must NOT unblock newly blocked channel B');
  assert.equal(resA.health.config_fingerprint, cfgB2.config_fingerprint);

  // P2 #4: HTTP 500 / 408 classification and head+tail capture of >800 char non-JSON HTML 502 error page
  assert.equal(classifyExternalClaudeFailure({ ok: false, error: 'API Error: 500 Internal Server Error' }).category, 'transient_network');
  assert.equal(classifyExternalClaudeFailure({ ok: false, error: 'HTTP 408 Request Timeout' }).category, 'transient_network');
  const htmlErrCli = path.join(f.mockBinDir, 'html502-claude.cjs');
  fs.writeFileSync(htmlErrCli, [
    'require("node:fs").readFileSync(0, "utf8");',
    'console.log("<html><head><title>502 Bad Gateway</title></head><body>" + "padding-".repeat(140) + "tail-end</body></html>");',
    'process.exit(1);'
  ].join('\n'), 'utf8');
  resetExternalClaudeHealth(healthFile, Date.now(), { configFingerprint: cfgB2.config_fingerprint });
  const html502Res = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'trigger 502 html',
    claudeBin: [process.execPath, htmlErrCli],
    claudeHomeDir: f.claudeHome,
    healthFile
  });
  assert.equal(html502Res.ok, false);
  assert.match(html502Res.error, /502 Bad Gateway/);
  assert.equal(html502Res.error_category, 'transient_network');

  // P2 #5: camelCase credentials (.credentials.json) & quoted JSON "x-api-key" / "Authorization" redaction
  const credsPath = path.join(f.claudeHome, '.credentials.json');
  fs.writeFileSync(credsPath, JSON.stringify({
    claudeAiOauth: {
      accessToken: 'opaque_oauth_access_tok_9999',
      refreshToken: 'opaque_oauth_refresh_tok_8888'
    },
    apiKey: 'opaque_creds_api_key_7777'
  }), 'utf8');
  const camelLeakCli = path.join(f.mockBinDir, 'camel-leak-claude.cjs');
  fs.writeFileSync(camelLeakCli, [
    'require("node:fs").readFileSync(0, "utf8");',
    'console.log(JSON.stringify({ type: "result", is_error: true, result: JSON.stringify({ "x-api-key": "inline_quoted_secret_5555", access: "opaque_oauth_access_tok_9999", refresh: "opaque_oauth_refresh_tok_8888", cred: "opaque_creds_api_key_7777" }), session_id: "s-camel" }));',
    'process.exit(1);'
  ].join('\n'), 'utf8');
  const camelRes = await runExternalClaudeTaskAsync({
    cwd: f.project,
    prompt: 'check camelCase leak redaction',
    claudeBin: [process.execPath, camelLeakCli],
    claudeHomeDir: f.claudeHome,
    healthFile
  });
  const serializedCamel = JSON.stringify(camelRes);
  for (const secret of ['opaque_oauth_access_tok_9999', 'opaque_oauth_refresh_tok_8888', 'opaque_creds_api_key_7777', 'inline_quoted_secret_5555']) {
    assert.equal(serializedCamel.includes(secret), false, `Must redact ${secret}`);
  }
  assert.equal(redactSecretLikeText('{"Authorization": "custom_bearer_abc12345"}').includes('custom_bearer_abc12345'), false);

  // P1 #1: withHealthFileLock refuses unlocked write on live lock timeout, reclaims stale lock, and never deletes another holder's lock
  const lockFile = `${healthFile}.lock`;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'external-live-lock' }), 'utf8');
  let ranUnlocked = false;
  assert.throws(
    () => withHealthFileLock(healthFile, () => { ranUnlocked = true; }, 60),
    /Timed out acquiring external Claude health lock/
  );
  assert.equal(ranUnlocked, false);
  fs.unlinkSync(lockFile);

  // Stale timestamp lock is reclaimed cleanly
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() - 60000, token: 'expired-stale-lock' }), 'utf8');
  const reclaimed = withHealthFileLock(healthFile, () => 'ok-reclaimed', 200);
  assert.equal(reclaimed, 'ok-reclaimed');
  assert.equal(fs.existsSync(lockFile), false);

  // Owner token check prevents deleting a newer holder's lock if lock file was replaced mid-run
  withHealthFileLock(healthFile, () => {
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'newer-owner-token' }), 'utf8');
  }, 200);
  assert.equal(fs.existsSync(lockFile), true, 'must NOT unlink a lock owned by a newer token');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'newer-owner-token');
  fs.unlinkSync(lockFile);
});
