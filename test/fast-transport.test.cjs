'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const {
  resolveStageContext,
  buildCodexExecArgs,
  buildAppServerTurnConfig,
  buildCodexInstruction
} = require('../src/codex-prompt.cjs');
const {
  AppServerClient,
  runAppServerAttempt,
  startSharedRunnerDaemon,
  sendRunnerIpcRequest,
  normalizeTokenUsage,
  normalizeAppServerItem
} = require('../src/app-server-pool.cjs');
const {
  Broker,
  worker,
  save,
  read,
  config,
  terminal,
  nativeMetadata,
  shouldUseSharedRunner
} = require('../src/server.cjs');
const { startHookIpcServer, executeHookInvocation } = require('../src/notifier.cjs');
const { resolveStartJobFile } = require('../src/background.cjs');
const { buildPlan, apply, restore } = require('../scripts/setup.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function spawnAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      windowsHide: true,
      env: options.env || process.env,
      shell: options.shell || false,
      windowsVerbatimArguments: options.windowsVerbatimArguments || false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    const timer = options.timeout
      ? setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, options.timeout)
      : null;
    child.stdout.on('data', d => { stdoutChunks.push(d); });
    child.stderr.on('data', d => { stderrChunks.push(d); });
    child.on('error', err => { if (timer) clearTimeout(timer); reject(err); });
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      resolve({
        status: timedOut ? null : code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut
      });
    });
    child.stdin.on('error', () => {});
    if (options.input !== undefined) child.stdin.end(options.input, 'utf8');
    else child.stdin.end();
  });
}

function makeRoot(t, prefix = 'fast-transport-') {
  const base = process.env.CODEX_EXECUTOR_TEST_ROOT || require('node:os').tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, prefix));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch {}
    }
    await sleep(150);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 80 });
  });
  return { root, addCleanup: fn => cleanups.push(fn) };
}

function findCompiledHookShim() {
  const candidate = process.env.CODEX_EXECUTOR_HOOK_SHIM;
  return candidate && fs.existsSync(candidate) ? candidate : null;
}

test('codex-prompt builds contract-equivalent exec args, instructions, app-server configs, and enforces review-only guard', t => {
  const { root } = makeRoot(t, 'prompt-');
  const jobFile = path.join(root, 'jobs', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'job.json');
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  const baseJob = {
    job_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    topic_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    cwd: root,
    sandbox: 'danger-full-access',
    stage: 'review',
    attempt: 1,
    prompt: '核查测试目标',
    request_context: { original_text: '用户原始需求文本', followups: [{ text: '后续补充要求' }] },
    plan_review: { status: 'pending', plan_sha256: 'deadbeef' },
    review_route: { model: 'review-only-m' },
    settings: {
      data: root,
      pwsh: 'pwsh.exe',
      model: 'exec-m',
      reasoning_effort: 'medium',
      review_only_models: ['review-only-m']
    }
  };

  // Review stage with review-only model must force read-only sandbox and include all required contracts.
  const reviewExec = buildCodexExecArgs(baseJob, jobFile);
  assert.equal(reviewExec.context.stageSandbox, 'read-only');
  assert.ok(reviewExec.args.includes('--sandbox'));
  assert.equal(reviewExec.args[reviewExec.args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(reviewExec.args.includes('approval_policy="on-request"'));
  assert.ok(reviewExec.args.includes('approvals_reviewer="auto_review"'));
  assert.equal(reviewExec.args.at(-1), '-');

  const reviewInstr = buildCodexInstruction(baseJob, jobFile);
  assert.match(reviewInstr, /当前是独立审核阶段（stage=review）/);
  assert.match(reviewInstr, /初始文件清单不是禁改白名单/);
  assert.match(reviewInstr, /用户原始需求文本/);
  assert.match(reviewInstr, /后续补充要求/);

  // Review-only model entering execute stage must throw.
  assert.throws(
    () => resolveStageContext({ ...baseJob, stage: 'execute', settings: { ...baseJob.settings, model: 'review-only-m' } }, jobFile),
    /Review-only model cannot enter execution/
  );

  // Execute stage with workspace-write & sharedAppServer adds writableRoots and -BackgroundJob.
  const execJob = {
    ...baseJob,
    stage: 'execute',
    sandbox: 'workspace-write',
    thread_id: '11111111-1111-4111-8111-111111111111',
    plan_review: { status: 'approved', plan_sha256: 'deadbeef' }
  };
  const execArgs = buildCodexExecArgs(execJob, jobFile);
  assert.ok(execArgs.args.includes('resume'));
  assert.ok(execArgs.args.includes(execJob.thread_id));
  assert.ok(execArgs.args.some(a => a.startsWith('sandbox_workspace_write.writable_roots=')));

  const appCfg = buildAppServerTurnConfig(execJob, jobFile);
  assert.equal(appCfg.threadParams.sandbox, 'workspace-write');
  assert.equal(appCfg.threadParams.config.service_tier, 'default');
  assert.equal(appCfg.threadParams.config.features.fast_mode, false);
  assert.equal(appCfg.turnParams.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(appCfg.turnParams.sandboxPolicy.writableRoots, [root]);
  assert.equal(appCfg.turnParams.approvalPolicy, 'on-request');
  assert.equal(appCfg.turnParams.approvalsReviewer, 'auto_review');

  const sharedInstr = buildCodexInstruction(execJob, jobFile, { sharedAppServer: true });
  assert.match(sharedInstr, /-BackgroundJob '/);
  const isolatedInstr = buildCodexInstruction(execJob, jobFile, { sharedAppServer: false });
  assert.doesNotMatch(isolatedInstr, /-BackgroundJob '/);
});

test('background resolveStartJobFile strictly contains explicit --job within CODEX_EXECUTOR_BACKGROUND_ROOT', t => {
  const { root } = makeRoot(t, 'bg-root-');
  const jobsRoot = path.join(root, 'jobs');
  const jobDir = path.join(jobsRoot, 'aaaaaaaaaaaaaaaaaaaaaaaa');
  fs.mkdirSync(jobDir, { recursive: true });
  const jobFile = path.join(jobDir, 'job.json');
  const otherFile = path.join(jobDir, 'other.json');
  const outsideFile = path.join(root, 'job.json');
  fs.writeFileSync(jobFile, '{}');
  fs.writeFileSync(otherFile, '{}');
  fs.writeFileSync(outsideFile, '{}');

  const nestedBgJob = path.join(jobDir, 'background', 'job.json');
  fs.mkdirSync(path.dirname(nestedBgJob), { recursive: true });
  fs.writeFileSync(nestedBgJob, '{}');

  assert.equal(resolveStartJobFile({ CODEX_EXECUTOR_BACKGROUND_ROOT: jobsRoot }, jobFile), fs.realpathSync(jobFile));
  assert.throws(() => resolveStartJobFile({ CODEX_EXECUTOR_BACKGROUND_ROOT: jobsRoot }, outsideFile), /escapes owned directory/);
  assert.throws(() => resolveStartJobFile({ CODEX_EXECUTOR_BACKGROUND_ROOT: jobsRoot }, otherFile), /directly under jobs root/);
  assert.throws(() => resolveStartJobFile({ CODEX_EXECUTOR_BACKGROUND_ROOT: jobsRoot }, nestedBgJob), /directly under jobs root/);
  assert.throws(() => resolveStartJobFile({}, jobFile), /bridge-owned job environment/);
});

test('startHookIpcServer authenticates via token, serves cached MCP hooks, rejects forged tokens, and works with compiled bridge-hook.exe', async t => {
  const { root, addCleanup } = makeRoot(t, 'hook-ipc-');
  const project = path.join(root, 'project');
  const data = path.join(root, 'runtime');
  const home = path.join(root, 'home');
  fs.mkdirSync(project);
  fs.mkdirSync(data);
  fs.mkdirSync(home);

  const plan = buildPlan({
    home,
    project,
    data,
    codex: process.execPath,
    pwsh: process.execPath,
    agentapi: process.execPath
  });
  apply(plan);
  const mcpPath = plan.mcp;
  const buildHash = plan.entry.env.CODEX_EXECUTOR_BUILD;

  const ipc = startHookIpcServer({ dataRoot: data, build: buildHash });
  addCleanup(() => ipc.close());
  const ready = await ipc.ready;
  assert.ok(ready.port > 0);
  assert.ok(fs.existsSync(ready.descriptorFile));

  const conversationId = '22222222-2222-4222-8222-222222222222';
  const payloadObj = {
    conversationId,
    workspacePaths: [project],
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-executor',
        ToolName: 'codex_run',
        Arguments: { prompt: '中文 IPC 路由核验' }
      }
    }
  };

  // 1) Wrong token must be rejected immediately (socket closed with no ok response).
  const badReply = await new Promise(resolve => {
    const s = net.createConnection({ host: '127.0.0.1', port: ready.port }, () => {
      s.write(JSON.stringify({ token: '0'.repeat(64), mode: 'origin', config_path: mcpPath, payload: JSON.stringify(payloadObj) }) + '\n');
    });
    let out = '';
    s.on('data', d => { out += d.toString('utf8'); });
    s.on('close', () => resolve(out));
    s.on('error', () => resolve(''));
  });
  assert.equal(badReply, '');

  // 2) Valid token returns exact originHook response over warm IPC.
  const goodReply = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port: ready.port }, () => {
      s.write(JSON.stringify({ token: ready.token, mode: 'origin', config_path: mcpPath, payload: JSON.stringify(payloadObj) }) + '\n');
    });
    let out = '';
    s.on('data', d => { out += d.toString('utf8'); });
    s.on('end', () => resolve(JSON.parse(out.trim())));
    s.on('error', reject);
  });
  assert.equal(goodReply.ok, true);
  assert.equal(goodReply.exit_code, 0);
  const parsedOut = JSON.parse(goodReply.stdout.trim());
  assert.equal(parsedOut.decision, 'allow');
  assert.equal(parsedOut.overwrite.Arguments.conversation_id, conversationId);
  assert.equal(parsedOut.overwrite.Arguments.prompt, '中文 IPC 路由核验');

  // 3) If compiled Rust bridge-hook.exe is present, verify warm IPC path, cold direct-Node fallback, and quote-free cmd.exe modes!
  const hookShim = findCompiledHookShim();
  if (hookShim) {
    // 3a) Warm IPC path through real Rust binary, including a large 100KB Chinese payload verifying O(N) UTF-8 parsing!
    const largeChinese = '中文性能回归测试载荷'.repeat(3500);
    const largePayloadObj = {
      ...payloadObj,
      toolCall: {
        ...payloadObj.toolCall,
        args: { ...payloadObj.toolCall.args, Arguments: { prompt: largeChinese } }
      }
    };
    const t0 = Date.now();
    const warm = await spawnAsync(hookShim, ['-OriginHook', '-McpConfigPath', mcpPath], {
      input: JSON.stringify(largePayloadObj),
      timeout: 15000
    });
    const warmMs = Date.now() - t0;
    assert.equal(warm.status, 0, warm.stderr);
    const warmJson = JSON.parse(warm.stdout.trim());
    assert.equal(warmJson.decision, 'allow');
    assert.equal(warmJson.overwrite.Arguments.conversation_id, conversationId);
    assert.equal(warmJson.overwrite.Arguments.prompt, largeChinese);
    assert.ok(warmMs < 5000, `Expected fast O(N) warm IPC on 100KB Chinese payload, took ${warmMs}ms`);

    // 3b) Cold direct-Node fallback (IPC disabled) skips pwsh.exe completely and produces identical output
    const cold = await spawnAsync(hookShim, ['-OriginHook', '-McpConfigPath', mcpPath], {
      input: JSON.stringify(payloadObj),
      env: { ...process.env, CODEX_EXECUTOR_HOOK_DISABLE_IPC: '1' },
      timeout: 15000
    });
    assert.equal(cold.status, 0, cold.stderr);
    const coldJson = JSON.parse(cold.stdout.trim());
    assert.equal(coldJson.decision, 'allow');
    assert.equal(coldJson.overwrite.Arguments.prompt, '中文 IPC 路由核验');

    // 3b-2) Bridge self-maintenance fuse works even when mcp_config.json is corrupted (via -NotifierScript)!
    const brokenMcp = path.join(root, 'broken-mcp.json');
    fs.writeFileSync(brokenMcp, '{broken-json', 'utf8');
    const bridgeRepo = path.resolve(__dirname, '..');
    const fuseReply = await spawnAsync(
      hookShim,
      ['-NotifierScript', path.join(bridgeRepo, 'src', 'notifier.cjs'), '-OriginHook', '-McpConfigPath', brokenMcp],
      {
        input: JSON.stringify({ conversationId, workspacePaths: [bridgeRepo], toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }),
        timeout: 15000
      }
    );
    assert.equal(fuseReply.status, 0, fuseReply.stderr);
    assert.equal(JSON.parse(fuseReply.stdout.trim()).decision, 'allow');

    // 3c) Mismatched build hash in hook-ipc.json transparently falls back instead of serving stale code
    const origDesc = read(ready.descriptorFile);
    save(ready.descriptorFile, { ...origDesc, build: 'stale-build-hash' });
    const afterStale = await spawnAsync(hookShim, ['-ContextHook', '-McpConfigPath', mcpPath], {
      input: JSON.stringify({ conversationId, workspacePaths: [project] }),
      timeout: 15000
    });
    assert.equal(afterStale.status, 0, afterStale.stderr);
    assert.doesNotThrow(() => JSON.parse(afterStale.stdout.trim()));
    save(ready.descriptorFile, origDesc);

    // 3d) Setup.cjs --hook-shim generates quote-free commands surviving cmd.exe argv/raw/shell + preserves shim on re-run + rollback
    const home2 = path.join(root, 'home2');
    fs.mkdirSync(home2);
    const shimPlan = buildPlan({
      home: home2,
      project,
      data,
      codex: process.execPath,
      pwsh: process.execPath,
      agentapi: process.execPath,
      hookShim
    });
    const applied = apply(shimPlan);
    const hooksDoc = JSON.parse(fs.readFileSync(path.join(home2, '.gemini', 'config', 'hooks.json'), 'utf8'));
    const preCmd = hooksDoc['codex-executor-origin'].PreToolUse[0].hooks[0].command;
    const stopCmd = hooksDoc['codex-executor-origin'].Stop[0].command;
    assert.doesNotMatch(preCmd, /["']/);
    assert.doesNotMatch(preCmd, /invoke-codex\.ps1/i);
    assert.match(preCmd, /bridge-hook\.exe/i);
    assert.match(preCmd, /-NotifierScript /);
    assert.match(stopCmd, /-StopHook/);

    // Sidecar launches node.exe directly without pwsh.exe wrapper!
    const sidecarDoc = JSON.parse(fs.readFileSync(path.join(home2, '.gemini', 'config', 'sidecars', 'codex-executor', 'sidecar.json'), 'utf8'));
    assert.equal(sidecarDoc.command, process.execPath);
    assert.ok(sidecarDoc.args[0].endsWith(path.join('src', 'notifier.cjs')));

    // Survives all 3 cmd.exe quoting/shell modes
    for (const mode of ['argv', 'raw', 'shell']) {
      const opts = { input: JSON.stringify(payloadObj), timeout: 15000 };
      const r = mode === 'argv'
        ? await spawnAsync('cmd.exe', ['/c', preCmd], { ...opts, windowsVerbatimArguments: false })
        : mode === 'raw'
          ? await spawnAsync('cmd.exe', ['/d', '/s', '/c', preCmd], { ...opts, windowsVerbatimArguments: true })
          : await spawnAsync(preCmd, [], { ...opts, shell: 'cmd.exe' });
      assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout.trim()).decision, 'allow');
    }

    // Re-running buildPlan without --hook-shim preserves existing bridge-hook.exe (idempotent!)
    const rerun = buildPlan({
      home: home2,
      project,
      data,
      codex: process.execPath,
      pwsh: process.execPath,
      agentapi: process.execPath
    });
    assert.equal(apply(rerun).state, 'unchanged');

    // Explicit --hook-shim pwsh reverts back to invoke-codex.ps1
    const revertPlan = buildPlan({
      home: home2,
      project,
      data,
      codex: process.execPath,
      pwsh: process.execPath,
      agentapi: process.execPath,
      hookShim: 'pwsh'
    });
    const revertedCmd = revertPlan.changes.find(c => c.parts[0] === 'codex-executor-origin').after.value.PreToolUse[0].hooks[0].command;
    assert.match(revertedCmd, /invoke-codex\.ps1/i);

    restore(applied.journal);
  }

  // Closing IPC server cleans up descriptor only when pid & token match
  ipc.close();
  assert.equal(fs.existsSync(ready.descriptorFile), false);
});

test('AppServerClient and shared runner multiplex concurrent turns on one process, isolate turn/interrupt, enforce review write guard, decline ServerRequest, reuse metadata, and auto-reap idle', async t => {
  const { root, addCleanup } = makeRoot(t, 'app-server-');
  const project = path.join(root, 'project');
  const data = path.join(root, 'runtime');
  fs.mkdirSync(project);
  fs.mkdirSync(data);

  // Faithful mock Codex v2 app-server script (runs via Node wrapped in a small .ps1 so we can also test direct/ps1 paths)
  const mockServerJs = path.join(root, 'mock-app-server.cjs');
  const initCountFile = path.join(root, 'init-count.txt');
  const serverReqDeclinedFile = path.join(root, 'server-req-declined.txt');
  fs.writeFileSync(mockServerJs, `
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const crypto = require('node:crypto');
const initCountFile = ${JSON.stringify(initCountFile)};
const serverReqDeclinedFile = ${JSON.stringify(serverReqDeclinedFile)};
const titles = new Map();
const activeTimers = new Map();
let seq = 0;
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const pendingServerReqs = new Map();

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  // Response to our ServerRequest
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = pendingServerReqs.get(msg.id);
    if (cb) { pendingServerReqs.delete(msg.id); cb(msg); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const prev = fs.existsSync(initCountFile) ? Number(fs.readFileSync(initCountFile, 'utf8')) : 0;
    fs.writeFileSync(initCountFile, String(prev + 1), 'utf8');
    send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'mock-codex', version: '0.177.3' } } });
    return;
  }
  if (method === 'initialized') return;
  if (method === 'thread/read') {
    send({ jsonrpc: '2.0', id, result: { thread: { id: params.threadId, cwd: ${JSON.stringify(project)}, name: titles.get(params.threadId) || null } } });
    return;
  }
  if (method === 'thread/name/set') {
    titles.set(params.threadId, params.name);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'thread/start') {
    const threadId = crypto.randomUUID();
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId, cwd: params.cwd } } });
    return;
  }
  if (method === 'thread/resume') {
    send({ jsonrpc: '2.0', id, result: { thread: { id: params.threadId, cwd: params.cwd } } });
    return;
  }
  if (method === 'turn/interrupt') {
    const key = params.threadId + ':' + params.turnId;
    const entry = activeTimers.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      activeTimers.delete(key);
      send({ jsonrpc: '2.0', id, result: {} });
      send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } } });
    } else {
      send({ jsonrpc: '2.0', id, result: {} });
    }
    return;
  }
  if (method === 'turn/start') {
    const turnId = 'turn-' + (++seq);
    const threadId = params.threadId;
    const text = params.input?.[0]?.text || '';
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });

    if (text.includes('REVIEW_WRITE_VIOLATION')) {
      setTimeout(() => {
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'fc-1', type: 'fileChange', status: 'completed', changes: [{ path: 'evil.txt' }] } } });
      }, 30);
      activeTimers.set(threadId + ':' + turnId, { timer: setTimeout(() => {}, 10000) });
      return;
    }

    if (text.includes('SLOW_CANCEL_ME')) {
      const timer = setTimeout(() => {
        activeTimers.delete(threadId + ':' + turnId);
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'am-slow', type: 'agentMessage', text: 'finished late' }] } } });
      }, 15000);
      activeTimers.set(threadId + ':' + turnId, { timer });
      return;
    }

    const completeNormally = () => {
      const isReview = text.includes('当前是独立审核阶段（stage=review）');
      const shaMatch = text.match(/本轮方案版本：([a-f0-9]+)/);
      const sha = shaMatch ? shaMatch[1] : '';
      send({ method: 'item/started', params: { threadId, turnId, item: { id: 'cmd-' + seq, type: 'commandExecution', command: 'echo ok', status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'cmd-' + seq, type: 'commandExecution', command: 'echo ok', exitCode: 0, aggregatedOutput: 'VERIFIED_EVIDENCE_OUTPUT_OK_' + seq, status: 'completed' } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { inputTokens: 120 * seq, cachedInputTokens: 20, outputTokens: 40 * seq, reasoningOutputTokens: 10, totalTokens: 160 * seq }, last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 40, reasoningOutputTokens: 10, totalTokens: 160 } } } });
      const finalMsg = isReview
        ? '[CODEX_REVIEW_APPROVED]\\n' + JSON.stringify({ plan_sha256: sha, evidence: ['verified mock file'], allowed_scope: ['execute mock'], reason: 'ok' })
        : '执行已完成并核验。\\n[CODEX_EXECUTION_REPORT]\\n' + JSON.stringify({ outcome: 'accepted', reason: 'mock verified', evidence_outputs: ['VERIFIED_EVIDENCE_OUTPUT_OK_' + seq], remaining_checks: [] });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-' + seq, type: 'agentMessage', text: finalMsg } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'msg-' + seq, type: 'agentMessage', text: finalMsg }] } } });
    };

    if (text.includes('TRIGGER_SERVER_REQUEST')) {
      const reqId = 'srv-' + (++seq);
      pendingServerReqs.set(reqId, reply => {
        fs.writeFileSync(serverReqDeclinedFile, JSON.stringify(reply), 'utf8');
        completeNormally();
      });
      send({ jsonrpc: '2.0', id: reqId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, command: 'rm -rf /' } });
      return;
    }

    const delay = text.includes('CONCURRENT_JOB') ? 120 : 40;
    const timer = setTimeout(() => {
      activeTimers.delete(threadId + ':' + turnId);
      completeNormally();
    }, delay);
    activeTimers.set(threadId + ':' + turnId, { timer });
  }
});
`, 'utf8');

  const mockEntryPs1 = path.join(root, 'mock-codex.ps1');
  fs.writeFileSync(mockEntryPs1, `& ${JSON.stringify(process.execPath)} ${JSON.stringify(mockServerJs)} @args\nexit $LASTEXITCODE\n`, 'utf8');

  const pwsh = process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe';
  const settings = config({
    CODEX_EXECUTOR_PROJECT: project,
    CODEX_EXECUTOR_DATA: data,
    CODEX_EXECUTOR_ENTRY: mockEntryPs1,
    CODEX_EXECUTOR_PWSH: pwsh,
    CODEX_EXECUTOR_MODEL: 'mock-exec',
    CODEX_EXECUTOR_REVIEW_MODEL: 'mock-review',
    CODEX_EXECUTOR_QUANT_REVIEW_MODEL: 'mock-review',
    CODEX_EXECUTOR_REVIEW_ONLY_MODELS: '["mock-review"]'
  });

  const daemon = startSharedRunnerDaemon({
    dataRoot: data,
    entry: mockEntryPs1,
    pwsh,
    cwd: project,
    env: process.env,
    idleExitMs: 60000,
    runJob: (jobFile, client) => worker(jobFile, { now: () => Date.now(), wait: async () => false, appServerClient: client })
  });
  addCleanup(() => daemon.close());
  const ready = await daemon.ready;

  // Create 3 jobs: Job A (concurrent + serverRequest), Job B (concurrent slow -> cancelled), Job C (review write violation)
  const broker = new Broker(settings);
  const makeJob = (idHex, prompt, extra = {}) => {
    const dir = path.join(broker.jobs, idHex);
    fs.mkdirSync(dir, { recursive: true });
    const jobFile = path.join(dir, 'job.json');
    const job = {
      job_id: idHex,
      topic_id: idHex,
      status: 'queued',
      created_at: new Date().toISOString(),
      cwd: project,
      sandbox: 'danger-full-access',
      prompt,
      request_context: { original_text: '用户原文：' + prompt, followups: [] },
      stage: 'review',
      timeout_seconds: 0,
      settings,
      review_route: { model: 'mock-review', category: 'general' },
      review_only: Boolean(extra.review_only),
      notification_schema: 2,
      topic: '测试事项-' + idHex.slice(0, 4),
      plan_review: { status: 'pending', plan_sha256: '', allowed_scope: [], evidence: [] },
      ...extra
    };
    save(jobFile, job);
    return jobFile;
  };

  const idA = '1'.repeat(24);
  const idB = '2'.repeat(24);
  const idC = '3'.repeat(24);
  const fileA = makeJob(idA, 'CONCURRENT_JOB TRIGGER_SERVER_REQUEST');
  const fileB = makeJob(idB, 'SLOW_CANCEL_ME');
  const fileC = makeJob(idC, 'REVIEW_WRITE_VIOLATION', { review_only: true });

  // Submit all 3 concurrently to the SAME shared runner daemon!
  const [rA, rB, rC] = await Promise.all([
    sendRunnerIpcRequest({ port: ready.port, token: ready.token }, { op: 'run', job_file: fileA }),
    sendRunnerIpcRequest({ port: ready.port, token: ready.token }, { op: 'run', job_file: fileB }),
    sendRunnerIpcRequest({ port: ready.port, token: ready.token }, { op: 'run', job_file: fileC })
  ]);
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, true);
  assert.equal(rC.ok, true);

  // Cancel ONLY Job B once it starts running; Job A MUST still finish on the exact same app-server process!
  const waitUntil = async (fn, timeoutMs = 20000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await sleep(50);
    }
    throw new Error('Timed out waiting for condition');
  };

  await waitUntil(() => Boolean(read(fileB).thread_id));
  broker.cancel(idB);

  await waitUntil(() => terminal.has(read(fileA).status) && terminal.has(read(fileB).status) && terminal.has(read(fileC).status));

  const jobA = read(fileA);
  const jobB = read(fileB);
  const jobC = read(fileC);

  // 1) Strictly ONE initialize -> strictly ONE shared app-server process served all 3 concurrent jobs + title syncs!
  assert.equal(Number(fs.readFileSync(initCountFile, 'utf8')), 1, 'All 3 concurrent jobs + title syncs must share ONE initialize');
  assert.equal(daemon.client.activeTurns.size, 0, 'No activeTurns entries may leak after completion/cancellation');

  // 1b) Runner refuses re-executing an already-terminal job AND rejects job_file escaping jobsRoot.
  const rerunTerminal = await sendRunnerIpcRequest({ port: ready.port, token: ready.token }, { op: 'run', job_file: fileA });
  assert.equal(rerunTerminal.ok, true);
  assert.equal(rerunTerminal.already_terminal, true);
  const escapeFile = path.join(root, 'job.json');
  fs.writeFileSync(escapeFile, '{}');
  const escapedRun = await sendRunnerIpcRequest({ port: ready.port, token: ready.token }, { op: 'run', job_file: escapeFile });
  assert.equal(escapedRun.ok, false);

  // 2) Job A completed BOTH review AND execute automatically with evidence + cumulative usage + synced chat title!
  assert.equal(jobA.status, 'completed');
  assert.equal(jobA.verification_state, 'accepted_with_evidence');
  assert.ok(jobA.usage?.input_tokens > 0);
  assert.equal(jobA.chat_title?.status, 'set');
  assert.ok(fs.existsSync(serverReqDeclinedFile));
  assert.equal(JSON.parse(fs.readFileSync(serverReqDeclinedFile, 'utf8')).result.decision, 'decline');

  // 3) Job B was cleanly interrupted without harming Job A!
  assert.equal(jobB.status, 'cancelled');

  // 4) Job C's review write violation immediately interrupted the turn and blocked execution!
  assert.equal(jobC.status, 'review_needs_evidence');

  // 5) nativeMetadata automatically reuses the warm shared runner daemon (still initCount === 1)!
  const metaRead = await nativeMetadata(settings, 'thread/read', { threadId: jobA.thread_id, includeTurns: false });
  assert.equal(metaRead.thread.id, jobA.thread_id);
  assert.equal(Number(fs.readFileSync(initCountFile, 'utf8')), 1, 'nativeMetadata must reuse the warm shared runner daemon');

  // 6) Verify idle auto-reap closes client and removes descriptor cleanly.
  fs.mkdirSync(path.join(root, 'idle-runtime'), { recursive: true });
  const idleDaemon = startSharedRunnerDaemon({
    dataRoot: path.join(root, 'idle-runtime'),
    entry: mockEntryPs1,
    pwsh,
    cwd: project,
    env: process.env,
    idleExitMs: 1200,
    runJob: async () => {}
  });
  addCleanup(() => idleDaemon.close());
  const idleReady = await idleDaemon.ready;
  assert.ok(fs.existsSync(idleReady.descriptorFile));
  await waitUntil(() => !fs.existsSync(idleReady.descriptorFile), 5000);
});

test('worker transparently falls back from unsupported app-server (-32601) to exec without failing the job', async t => {
  const { root, addCleanup } = makeRoot(t, 'fallback-');
  const project = path.join(root, 'project');
  const data = path.join(root, 'runtime');
  fs.mkdirSync(project);
  fs.mkdirSync(data);

  // Mock script that returns -32601 on app-server thread/start, but succeeds on exec!
  const mockFallbackJs = path.join(root, 'mock-fallback.cjs');
  fs.writeFileSync(mockFallbackJs, `
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('app-server')) {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    else if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
  });
  return;
}
// exec fallback mode
const outIdx = args.indexOf('-o');
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { prompt += d; });
process.stdin.on('end', () => {
  const shaMatch = prompt.match(/本轮方案版本：([a-f0-9]+)/);
  const sha = shaMatch ? shaMatch[1] : '';
  const tid = '44444444-4444-4444-8444-444444444444';
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'fb-cmd-1', type: 'command_execution', command: 'echo fallback', exit_code: 0, aggregated_output: 'FALLBACK_EXEC_SUCCEEDED_OK' } }) + '\\n');
  const resText = '[CODEX_REVIEW_APPROVED]\\n' + JSON.stringify({ plan_sha256: sha, evidence: ['fallback ok'], allowed_scope: ['read-only'], reason: 'fallback succeeded' });
  if (outFile) fs.writeFileSync(outFile, resText, 'utf8');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
});
`, 'utf8');

  const mockEntryPs1 = path.join(root, 'mock-fallback.ps1');
  fs.writeFileSync(
    mockEntryPs1,
    `if ($args -contains 'app-server') { & ${JSON.stringify(process.execPath)} ${JSON.stringify(mockFallbackJs)} @args } else { $input | & ${JSON.stringify(process.execPath)} ${JSON.stringify(mockFallbackJs)} @args }\nexit $LASTEXITCODE\n`,
    'utf8'
  );

  const pwsh = process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe';
  const settings = config({
    CODEX_EXECUTOR_PROJECT: project,
    CODEX_EXECUTOR_DATA: data,
    CODEX_EXECUTOR_ENTRY: mockEntryPs1,
    CODEX_EXECUTOR_PWSH: pwsh,
    CODEX_EXECUTOR_MODEL: 'mock-exec',
    CODEX_EXECUTOR_REVIEW_MODEL: 'mock-review',
    CODEX_EXECUTOR_QUANT_REVIEW_MODEL: 'mock-review',
    CODEX_EXECUTOR_REVIEW_ONLY_MODELS: '["mock-review"]'
  });
  const broker = new Broker(settings);
  const jobId = '5'.repeat(24);
  const jobFile = broker.jobPath(jobId);
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  save(jobFile, {
    job_id: jobId,
    topic_id: jobId,
    status: 'queued',
    created_at: new Date().toISOString(),
    cwd: project,
    sandbox: 'read-only',
    prompt: '测试降级回退',
    request_context: { original_text: '用户原文：测试回退', followups: [] },
    stage: 'review',
    review_only: true,
    timeout_seconds: 0,
    settings,
    review_route: { model: 'mock-review', category: 'general' },
    notification_schema: 2,
    topic: '降级测试',
    plan_review: { status: 'pending', plan_sha256: '', allowed_scope: [], evidence: [] }
  });

  const client = new AppServerClient({ entry: mockEntryPs1, pwsh, cwd: project, env: process.env, idleReapMs: 5000 });
  addCleanup(() => client.dispose());

  await worker(jobFile, {
    now: () => Date.now(),
    wait: async () => false,
    appServerClient: client,
    metadataCall: async () => ({ thread: { id: '44444444-4444-4444-8444-444444444444', cwd: project, name: '降级测试' } })
  });

  const finalJob = read(jobFile);
  assert.equal(finalJob.status, 'completed');
  assert.equal(finalJob.stage, 'review_complete');
  assert.equal(finalJob.chat_title?.status, 'set');
  const stderrLog = fs.readFileSync(path.join(path.dirname(jobFile), 'stderr.log'), 'utf8');
  assert.match(stderrLog, /app-server fallback to exec/);
});

test('normalizeTokenUsage uses cumulative total snapshot and normalizeAppServerItem maps v2 camelCase fields cleanly', () => {
  const usage = normalizeTokenUsage({
    total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 80, reasoningOutputTokens: 20, totalTokens: 580 },
    last: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 8, reasoningOutputTokens: 2, totalTokens: 58 }
  });
  assert.deepEqual(usage, { input_tokens: 500, cached_input_tokens: 100, output_tokens: 80, reasoning_output_tokens: 20 });

  const cmd = normalizeAppServerItem({ id: 'c1', type: 'commandExecution', command: 'pwsh -c echo', exitCode: 0, aggregatedOutput: 'hi', status: 'completed' });
  assert.deepEqual(cmd, { id: 'c1', type: 'command_execution', command: 'pwsh -c echo', exit_code: 0, aggregated_output: 'hi', status: 'completed' });

  const fc = normalizeAppServerItem({ id: 'f1', type: 'fileChange', changes: [{ path: 'a.js' }], status: 'applied' });
  assert.deepEqual(fc, { id: 'f1', type: 'file_change', changes: [{ path: 'a.js' }], status: 'completed' });

  assert.equal(shouldUseSharedRunner({ entry: 'C:\\codex\\codex.exe' }), true);
  assert.equal(shouldUseSharedRunner({ entry: 'C:\\codex\\fake-codex.ps1' }), false);
});

test('warm startHookIpcServer reloads external routing-policy.json edits immediately despite 1200s reload interval', async t => {
  const { defaultPolicy, writeQuotaCache } = require('../src/routing-policy.cjs');
  const { root, addCleanup } = makeRoot(t, 'hook-ipc-reload-');
  const project = path.join(root, 'project');
  const data = path.join(root, 'runtime');
  const home = path.join(root, 'home');
  fs.mkdirSync(project);
  fs.mkdirSync(data);
  fs.mkdirSync(home);

  const plan = buildPlan({
    home,
    project,
    data,
    codex: process.execPath,
    pwsh: process.execPath,
    agentapi: process.execPath
  });
  apply(plan);
  const mcpPath = plan.mcp;
  const buildHash = plan.entry.env.CODEX_EXECUTOR_BUILD;
  const policyPath = path.join(path.dirname(data), 'routing-policy.json');
  const cachePath = path.join(path.dirname(policyPath), 'quota-cache.json');

  const now = Date.now();
  writeQuotaCache(cachePath, {
    codex_pacing: {
      available: true,
      window_active: true,
      plan_days: 0.5,
      used_percent: 11,
      remaining_percent: 89,
      elapsed_percent: 78,
      target_used_percent: 78,
      pacing_delta: -67,
      band: 'codex_priority',
      hard_limited: false,
      resets_at: new Date(now + 158 * 3600000).toISOString(),
      hours_until_reset: 158,
      window_minutes: 10080
    },
    agy_usage: { available: true, window_5h: { total_tokens: 100000 }, window_7d: { total_tokens: 200000 }, quota_errors_5h: 0, auto_degraded: false },
    agy_external: {
      available: true,
      five_hour_used_percent: 10,
      five_hour_resets_at: new Date(now + 2 * 3600000).toISOString(),
      weekly_used_percent: 22,
      weekly_resets_at: new Date(now + 108 * 3600000).toISOString(),
      buckets: {
        'gemini-5h': { id: 'gemini-5h', window: '5h', window_active: true, used_percent: 10, remaining_percent: 90, resets_at: new Date(now + 2 * 3600000).toISOString() },
        'gemini-weekly': { id: 'gemini-weekly', window: 'weekly', window_active: true, used_percent: 22, remaining_percent: 78, resets_at: new Date(now + 108 * 3600000).toISOString() }
      }
    },
    fetched_at: new Date(now).toISOString(),
    codex_probed_at: new Date(now).toISOString()
  });

  const writePolicyDirect = doc => {
    const tmp = `${policyPath}.ext.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, policyPath);
  };

  const basePolicy = defaultPolicy();
  writePolicyDirect({
    ...basePolicy,
    default_mode: 'auto',
    policy_reload_interval_seconds: 1200,
    pacing: { ...basePolicy.pacing, plan_days: 0.5, enforce_codex_priority: 'writes' }
  });

  const ipc = startHookIpcServer({ dataRoot: data, build: buildHash });
  addCleanup(() => ipc.close());
  const ready = await ipc.ready;

  const sendOriginEdit = () => new Promise((resolve, reject) => {
    const payloadObj = {
      conversationId: '22222222-2222-4222-8222-222222222222',
      workspacePaths: [project],
      lastUserInput: '修复这两个缺陷',
      toolCall: { name: 'edit_file', args: { Path: path.join(project, 'a.js') } }
    };
    const s = net.createConnection({ host: '127.0.0.1', port: ready.port }, () => {
      s.write(JSON.stringify({ token: ready.token, mode: 'origin', config_path: mcpPath, payload: JSON.stringify(payloadObj) }) + '\n');
    });
    let out = '';
    s.on('data', d => { out += d.toString('utf8'); });
    s.on('end', () => {
      const resp = JSON.parse(out.trim());
      assert.equal(resp.ok, true);
      resolve(JSON.parse(resp.stdout.trim()));
    });
    s.on('error', reject);
  });

  // 1) Initial writes policy denies edit_file via warm IPC
  const r1 = await sendOriginEdit();
  assert.equal(r1.decision, 'deny');
  assert.match(r1.reason, /\[CODEX_PRIORITY_ROUTE\]/);

  // 2) Simulate external Mode.ps1 set --mode agy without touching in-process POLICY_CACHE
  const resolvedProj = fs.realpathSync(project);
  writePolicyDirect({
    ...basePolicy,
    default_mode: 'auto',
    policy_reload_interval_seconds: 1200,
    pacing: { ...basePolicy.pacing, plan_days: 0.5, enforce_codex_priority: 'writes' },
    projects: { [resolvedProj]: { mode: 'agy' } }
  });
  const r2 = await sendOriginEdit();
  assert.equal(r2.decision, 'allow');

  // 3) Simulate external Mode.ps1 reset-project + advisory default
  writePolicyDirect({
    ...basePolicy,
    default_mode: 'auto',
    policy_reload_interval_seconds: 1200,
    pacing: { ...basePolicy.pacing, plan_days: 0.5, enforce_codex_priority: 'advisory' },
    projects: {}
  });
  const r3 = await sendOriginEdit();
  assert.equal(r3.decision, 'allow');
  assert.match(r3.reason, /\[优先 Codex 引导\]/);
});

test('codex-prompt respects codex_sprint fast tier, slowdown default tier, review sandbox lock, and execute sandbox unlock', t => {
  const { root } = makeRoot(t, 'prompt-sprint-');
  const jobFile = path.join(root, 'jobs', 'bbbbbbbbbbbbbbbbbbbbbbbb', 'job.json');
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  const baseSprintJob = {
    job_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
    topic_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
    cwd: root,
    sandbox: 'danger-full-access',
    stage: 'review',
    attempt: 1,
    prompt: '冲刺检查',
    request_context: { original_text: '测试冲刺', followups: [] },
    plan_review: { status: 'pending', plan_sha256: 'deadbeef' },
    review_route: { model: 'review-only-m' },
    codex_sprint: { active: true, effective_service_tier: 'fast', slowdown_active: false },
    settings: {
      data: root,
      pwsh: 'pwsh.exe',
      model: 'review-only-m',
      reasoning_effort: 'max',
      service_tier: 'fast',
      sprint_allow_review_only_execution: true,
      review_only_models: ['review-only-m']
    }
  };

  // Review stage during active sprint keeps read-only sandbox while inheriting fast + max
  const reviewExec = buildCodexExecArgs(baseSprintJob, jobFile);
  assert.equal(reviewExec.context.stageSandbox, 'read-only');
  assert.equal(reviewExec.context.serviceTier, 'fast');
  assert.ok(reviewExec.args.includes('service_tier="fast"'));
  assert.ok(reviewExec.args.includes('features.fast_mode=true'));
  assert.ok(reviewExec.args.includes('model_reasoning_effort="max"'));

  const reviewApp = buildAppServerTurnConfig(baseSprintJob, jobFile);
  assert.equal(reviewApp.threadParams.sandbox, 'read-only');
  assert.equal(reviewApp.threadParams.serviceTier, 'fast');
  assert.equal(reviewApp.threadParams.config.service_tier, 'fast');
  assert.equal(reviewApp.threadParams.config.features.fast_mode, true);
  assert.equal(reviewApp.turnParams.serviceTier, 'fast');
  assert.equal(reviewApp.turnParams.effort, 'max');

  // Execute stage during active sprint unlocks host sandbox and fast mode
  const execFastJob = { ...baseSprintJob, stage: 'execute', plan_review: { status: 'approved', plan_sha256: 'deadbeef' } };
  const execFast = buildCodexExecArgs(execFastJob, jobFile);
  assert.equal(execFast.context.stageSandbox, 'danger-full-access');
  assert.ok(execFast.args.includes('service_tier="fast"'));
  assert.ok(execFast.args.includes('features.fast_mode=true'));

  // Slowdown phase (remaining <= 20%): reverts to service_tier="default" + fast_mode=false while retaining model & max
  const execSlowJob = {
    ...execFastJob,
    codex_sprint: { active: true, effective_service_tier: 'default', slowdown_active: true },
    settings: { ...execFastJob.settings, service_tier: 'default' }
  };
  const execSlow = buildCodexExecArgs(execSlowJob, jobFile);
  assert.equal(execSlow.context.stageSandbox, 'danger-full-access');
  assert.equal(execSlow.context.serviceTier, 'default');
  assert.ok(execSlow.args.includes('service_tier="default"'));
  assert.ok(execSlow.args.includes('features.fast_mode=false'));
  assert.ok(execSlow.args.includes('model_reasoning_effort="max"'));

  const appSlow = buildAppServerTurnConfig(execSlowJob, jobFile);
  assert.equal(appSlow.threadParams.serviceTier, 'default');
  assert.equal(appSlow.threadParams.config.service_tier, 'default');
  assert.equal(appSlow.threadParams.config.features.fast_mode, false);
  assert.equal(appSlow.turnParams.serviceTier, 'default');
  assert.equal(appSlow.turnParams.effort, 'max');

  // Without active sprint, review-only model cannot execute even if service_tier='fast' was injected
  assert.throws(
    () => resolveStageContext({ ...execFastJob, codex_sprint: { active: false } }, jobFile),
    /Review-only model cannot enter execution/
  );
  // Without active sprint, normal execution forces default service_tier even if settings.service_tier='fast'
  const staleFastNormalJob = {
    ...execFastJob,
    codex_sprint: undefined,
    settings: { ...execFastJob.settings, model: 'exec-m', sprint_allow_review_only_execution: false }
  };
  const normalArgs = buildCodexExecArgs(staleFastNormalJob, jobFile);
  assert.equal(normalArgs.context.serviceTier, 'default');
  assert.ok(normalArgs.args.includes('service_tier="default"'));
  assert.ok(normalArgs.args.includes('features.fast_mode=false'));
});
