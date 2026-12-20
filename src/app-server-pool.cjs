'use strict';
// Persistent Codex app-server v2 client and shared detached runner daemon IPC.
// Multiplexes metadata queries (thread/read, thread/name/set, thread/list, rateLimits)
// and concurrent task turns (thread/start, thread/resume, turn/start, turn/interrupt)
// over a single warm codex.exe app-server process with idle auto-reap and exec fallback.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { buildCodexInstruction, buildAppServerTurnConfig, isDirectNativeExecutable } = require('./codex-prompt.cjs');

const DEFAULT_INIT_TIMEOUT_MS = 25000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_REAP_MS = 10 * 60 * 1000;
const DEFAULT_INTERRUPT_GRACE_MS = 5000;
const RUNNER_IPC_MAX_LINE_BYTES = 2 * 1024 * 1024;
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'needs_input', 'blocked', 'review_revise', 'review_needs_evidence', 'execution_blocked', 'orphaned']);

function timingSafeTokenEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

function normalizeTokenUsage(tokenUsage) {
  const src = tokenUsage?.total || tokenUsage?.last || tokenUsage;
  if (!src || typeof src !== 'object') return null;
  const out = {};
  const map = [
    ['inputTokens', 'input_tokens'],
    ['cachedInputTokens', 'cached_input_tokens'],
    ['outputTokens', 'output_tokens'],
    ['reasoningOutputTokens', 'reasoning_output_tokens']
  ];
  for (const [from, to] of map) {
    const val = src[from] ?? src[to];
    if (Number.isSafeInteger(val) && val >= 0) out[to] = val;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeAppServerItem(rawItem) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const t = rawItem.type;
  if (t === 'commandExecution' || t === 'command_execution') {
    return {
      id: rawItem.id || null,
      type: 'command_execution',
      command: typeof rawItem.command === 'string' ? rawItem.command : '',
      exit_code: rawItem.exitCode !== undefined ? rawItem.exitCode : (rawItem.exit_code !== undefined ? rawItem.exit_code : null),
      aggregated_output: typeof rawItem.aggregatedOutput === 'string'
        ? rawItem.aggregatedOutput
        : (typeof rawItem.aggregated_output === 'string' ? rawItem.aggregated_output : ''),
      status: rawItem.status || null
    };
  }
  if (t === 'fileChange' || t === 'file_change') {
    const rawStatus = rawItem.status;
    const normalizedStatus = rawStatus === 'completed' || rawStatus === 'applied' ? 'completed' : rawStatus;
    return {
      id: rawItem.id || null,
      type: 'file_change',
      changes: Array.isArray(rawItem.changes) ? rawItem.changes : [],
      status: normalizedStatus || null
    };
  }
  if (t === 'mcpToolCall' || t === 'mcp_tool_call') {
    let agg = '';
    if (typeof rawItem.aggregated_output === 'string') agg = rawItem.aggregated_output;
    else if (typeof rawItem.result === 'string') agg = rawItem.result;
    else if (rawItem.result && typeof rawItem.result === 'object') {
      try { agg = JSON.stringify(rawItem.result); } catch {}
    }
    return {
      id: rawItem.id || null,
      type: 'mcp_tool_call',
      server: rawItem.server || null,
      tool: rawItem.tool || null,
      status: rawItem.status || null,
      aggregated_output: agg
    };
  }
  if (t === 'agentMessage' || t === 'agent_message') {
    return {
      id: rawItem.id || null,
      type: 'agent_message',
      text: typeof rawItem.text === 'string' ? rawItem.text : ''
    };
  }
  return { ...rawItem };
}

function extractFinalTextFromTurn(turn) {
  if (!turn || !Array.isArray(turn.items)) return null;
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const it = turn.items[i];
    if ((it?.type === 'agentMessage' || it?.type === 'agent_message') && typeof it.text === 'string') {
      return it.text;
    }
  }
  return null;
}

function buildServerRequestReply(method) {
  if (method === 'item/commandExecution/requestApproval') return { result: { decision: 'decline' } };
  if (method === 'item/fileChange/requestApproval') return { result: { decision: 'decline' } };
  if (method === 'item/permissions/requestApproval') return { result: { permissions: {}, scope: 'turn' } };
  if (method === 'item/tool/requestUserInput') return { result: { answers: {} } };
  if (method === 'applyPatchApproval' || method === 'execCommandApproval') return { result: { decision: 'denied' } };
  return { error: { code: -32601, message: `Non-interactive bridge does not support server request: ${method}` } };
}

class AppServerClient {
  constructor(options = {}) {
    this.entry = options.entry;
    this.pwsh = options.pwsh || 'pwsh.exe';
    this.cwd = options.cwd || process.cwd();
    this.env = options.env || {};
    this.version = options.version || '1.6.2';
    this.invokeScriptPath = options.invokeScriptPath || path.join(__dirname, 'invoke-codex.ps1');
    this.initTimeoutMs = Math.max(2000, Number(options.initTimeoutMs) || DEFAULT_INIT_TIMEOUT_MS);
    this.idleReapMs = options.idleReapMs === 0 ? 0 : Math.max(1000, Number(options.idleReapMs) || DEFAULT_IDLE_REAP_MS);
    this.onStderr = typeof options.onStderr === 'function' ? options.onStderr : null;
    this.onIdleClose = typeof options.onIdleClose === 'function' ? options.onIdleClose : null;

    this.child = null;
    this.readyPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.threadSubscribers = new Map();
    this.activeTurns = new Set();
    this.stderrTail = '';
    this.idleTimer = null;
    this.disposed = false;
  }

  get pid() {
    return this.child && this.child.exitCode === null ? this.child.pid : null;
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null);
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _scheduleIdleCheck() {
    this._clearIdleTimer();
    if (this.disposed || this.idleReapMs <= 0 || !this.child) return;
    if (this.pending.size > 0 || this.activeTurns.size > 0 || this.threadSubscribers.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.activeTurns.size === 0 && this.threadSubscribers.size === 0) {
        this.close();
        this.onIdleClose?.();
      }
    }, this.idleReapMs);
    this.idleTimer.unref?.();
  }

  _writeJson(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || this.child.exitCode !== null) {
      throw new Error('Codex app-server stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _handleCrash(error) {
    this._clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    const subscribers = [...this.threadSubscribers.entries()];
    this.threadSubscribers.clear();
    this.activeTurns.clear();
    if (child && child.exitCode === null) killProcessTree(child);
    for (const entry of pendingEntries) {
      clearTimeout(entry.timer);
      try { entry.reject(error); } catch {}
    }
    for (const [threadId, sub] of subscribers) {
      try { sub.onDisconnect?.(error, threadId); } catch {}
    }
  }

  _spawnProcess() {
    const direct = isDirectNativeExecutable(this.entry);
    const spawnCmd = direct ? this.entry : this.pwsh;
    const spawnArgs = direct
      ? ['--no-daemon', 'app-server', '--listen', 'stdio://']
      : ['-NoProfile', '-NonInteractive', '-File', this.invokeScriptPath, '-AppServer', '-CodexEntry', this.entry];
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: this.cwd,
      windowsHide: true,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child = child;
    this.stderrTail = '';

    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-4000);
      this.onStderr?.(text);
    });

    child.stdin.on('error', err => {
      if (this.child === child) {
        this._handleCrash(new Error(`Codex app-server pipe error: ${err.message}`));
      }
    });

    child.on('error', err => {
      if (this.child === child) {
        this._handleCrash(new Error(`Codex app-server spawn error: ${err.message}`));
      }
    });

    child.on('close', (code, signal) => {
      if (this.child === child) {
        const msg = `Codex app-server exited (code=${code}, signal=${signal || 'none'}): ${this.stderrTail.trim()}`;
        this._handleCrash(Object.assign(new Error(msg), { exit_code: code, signal }));
      }
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', line => {
      if (this.child !== child || !line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }

      // 1) Response to one of our JSON-RPC requests
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || JSON.stringify(msg.error));
          err.rpcCode = msg.error.code;
          err.rpcData = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        this._scheduleIdleCheck();
        return;
      }

      // 2) ServerRequest (server asking client for approval/input) -> reply immediately so turns never deadlock
      if (msg.id !== undefined && typeof msg.method === 'string') {
        const reply = buildServerRequestReply(msg.method);
        try {
          if (reply.error) this._writeJson({ jsonrpc: '2.0', id: msg.id, error: reply.error });
          else this._writeJson({ jsonrpc: '2.0', id: msg.id, result: reply.result });
        } catch {}
        const threadId = msg.params?.threadId || msg.params?.conversationId || null;
        if (threadId && this.threadSubscribers.has(threadId)) {
          try { this.threadSubscribers.get(threadId).onServerRequest?.(msg); } catch {}
        }
        return;
      }

      // 3) ServerNotification
      if (typeof msg.method === 'string') {
        const params = msg.params || {};
        const threadId = params.threadId || params.thread?.id || null;
        if (threadId && this.threadSubscribers.has(threadId)) {
          try { this.threadSubscribers.get(threadId).onNotification?.(msg.method, params); } catch {}
        }
      }
    });

    return child;
  }

  ensureReady() {
    if (this.disposed) return Promise.reject(new Error('AppServerClient has been closed'));
    if (this.readyPromise && this.isRunning()) return this.readyPromise;
    this._clearIdleTimer();
    this.readyPromise = new Promise((resolve, reject) => {
      try {
        this._spawnProcess();
      } catch (error) {
        this.readyPromise = null;
        reject(error);
        return;
      }
      const initId = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(initId);
        const err = new Error(`Codex app-server initialize timed out after ${this.initTimeoutMs}ms`);
        this._handleCrash(err);
        reject(err);
      }, this.initTimeoutMs);
      timer.unref?.();
      this.pending.set(initId, {
        timer,
        resolve: result => {
          try {
            this._writeJson({ method: 'initialized', params: {} });
          } catch (err) {
            this._handleCrash(err);
            reject(err);
            return;
          }
          this._scheduleIdleCheck();
          resolve(result);
        },
        reject: err => {
          if (this.child) this._handleCrash(err);
          reject(err);
        }
      });
      try {
        this._writeJson({
          id: initId,
          method: 'initialize',
          params: {
            clientInfo: { name: 'antigravity-codex-bridge', version: this.version },
            capabilities: { experimentalApi: true }
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(initId);
        this._handleCrash(err);
        reject(err);
      }
    });
    return this.readyPromise;
  }

  async request(method, params = {}, options = {}) {
    await this.ensureReady();
    this._clearIdleTimer();
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this._scheduleIdleCheck();
        reject(new Error(`Codex app-server request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { timer, resolve, reject });
      try {
        this._writeJson({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this._scheduleIdleCheck();
        reject(err);
      }
    });
  }

  subscribeThread(threadId, handlers) {
    this._clearIdleTimer();
    this.threadSubscribers.set(threadId, handlers);
    return () => {
      if (this.threadSubscribers.get(threadId) === handlers) {
        this.threadSubscribers.delete(threadId);
        this._scheduleIdleCheck();
      }
    };
  }

  close(immediate = false) {
    this._clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    const subscribers = [...this.threadSubscribers.entries()];
    this.threadSubscribers.clear();
    this.activeTurns.clear();
    if (child) {
      try { child.stdin?.end(); } catch {}
      if (immediate) {
        killProcessTree(child);
      } else {
        const killer = setTimeout(() => killProcessTree(child), 200);
        killer.unref?.();
      }
    }
    for (const entry of pendingEntries) {
      clearTimeout(entry.timer);
      try { entry.reject(new Error('Codex app-server closed')); } catch {}
    }
    for (const [threadId, sub] of subscribers) {
      try { sub.onDisconnect?.(new Error('Codex app-server closed'), threadId); } catch {}
    }
  }

  dispose() {
    this.disposed = true;
    this.close(true);
  }
}

async function runAppServerAttempt(client, job, requestPath, hooks = {}) {
  const {
    onEvent = () => {},
    onStderr = () => {},
    shouldStop = () => null,
    deadline = null,
    pollIntervalMs = 250,
    interruptGraceMs = DEFAULT_INTERRUPT_GRACE_MS
  } = hooks;

  const instruction = buildCodexInstruction(job, requestPath, { sharedAppServer: true });
  const { context, threadParams, turnParams } = buildAppServerTurnConfig(job, requestPath);

  try {
    await client.ensureReady();
  } catch (error) {
    error.appServerFallbackEligible = true;
    throw error;
  }

  let threadId = null;
  try {
    if (context.resumeThread && job.thread_id) {
      const resumed = await client.request('thread/resume', {
        ...threadParams,
        threadId: job.thread_id
      }, { timeoutMs: 30000 });
      threadId = resumed?.thread?.id || job.thread_id;
    } else {
      const started = await client.request('thread/start', {
        ...threadParams,
        ephemeral: false
      }, { timeoutMs: 30000 });
      threadId = started?.thread?.id || null;
    }
  } catch (error) {
    // Method not found (-32601) or unsupported server before business execution started: safe to fall back to exec.
    if (error.rpcCode === -32601 || error.rpcCode === -32602 || /method not found|unknown method|not supported/i.test(error.message || '')) {
      error.appServerFallbackEligible = true;
    }
    throw error;
  }

  if (!threadId) {
    const err = new Error('Codex app-server thread/start did not return thread.id');
    err.appServerFallbackEligible = true;
    throw err;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeTurnId = null;
    let turnStartAccepted = false;
    let threadEventEmitted = false;
    let bufferedTurnCompleted = null;
    let lastAgentText = '';
    let latestUsage = null;
    let lastError = '';
    let interruptRequested = false;
    let interruptSent = false;
    let stopReason = null;
    let interruptTimer = null;
    let pollTimer = null;

    const emitThreadStartedOnce = () => {
      if (threadEventEmitted) return;
      threadEventEmitted = true;
      onEvent({ type: 'thread.started', thread_id: threadId });
    };

    const finish = result => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (interruptTimer) clearTimeout(interruptTimer);
      if (activeTurnId) client.activeTurns.delete(`${threadId}:${activeTurnId}`);
      unsubscribe();
      resolve(result);
    };

    const fail = error => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (interruptTimer) clearTimeout(interruptTimer);
      if (activeTurnId) client.activeTurns.delete(`${threadId}:${activeTurnId}`);
      unsubscribe();
      reject(error);
    };

    const sendInterruptIfReady = () => {
      if (settled || !interruptRequested || interruptSent || !activeTurnId) return;
      interruptSent = true;
      client.request('turn/interrupt', { threadId, turnId: activeTurnId }, { timeoutMs: 5000 }).catch(() => {});
    };

    const requestInterrupt = reason => {
      if (interruptRequested || settled) return;
      interruptRequested = true;
      stopReason = reason;
      sendInterruptIfReady();
      interruptTimer = setTimeout(() => {
        finish({
          code: 1,
          signal: null,
          turnCompleted: false,
          turnFailed: false,
          lastError,
          usage: latestUsage,
          stopReason,
          terminationRequested: true
        });
      }, interruptGraceMs);
      interruptTimer.unref?.();
    };

    const handleTurnCompleted = turn => {
      if (settled) return;
      const inlineText = extractFinalTextFromTurn(turn);
      if (typeof inlineText === 'string' && inlineText.length > 0) {
        lastAgentText = inlineText;
      }
      const status = turn.status || 'completed';
      if (lastAgentText || status === 'completed') {
        try { fs.writeFileSync(context.resultPath, lastAgentText, 'utf8'); } catch {}
      }
      if (status === 'completed') {
        onEvent({ type: 'turn.completed', ...(latestUsage ? { usage: latestUsage } : {}) });
        finish({
          code: 0,
          signal: null,
          turnCompleted: true,
          turnFailed: false,
          lastError: '',
          usage: latestUsage,
          stopReason,
          terminationRequested: interruptRequested
        });
      } else if (status === 'interrupted') {
        finish({
          code: 1,
          signal: 'SIGINT',
          turnCompleted: false,
          turnFailed: false,
          lastError,
          usage: latestUsage,
          stopReason: stopReason || 'cancelled',
          terminationRequested: true
        });
      } else {
        const errMsg = turn.error?.message || lastError || `Codex turn ended with status=${status}`;
        const details = turn.error?.additionalDetails ? `${errMsg}: ${turn.error.additionalDetails}` : errMsg;
        lastError = details;
        onEvent({ type: 'turn.failed', error: { message: details } });
        finish({
          code: 1,
          signal: null,
          turnCompleted: false,
          turnFailed: true,
          lastError: details,
          usage: latestUsage,
          stopReason,
          terminationRequested: interruptRequested
        });
      }
    };

    const unsubscribe = client.subscribeThread(threadId, {
      onServerRequest: msg => {
        onStderr(`[app-server serverRequest declined] ${msg.method}\n`);
      },
      onDisconnect: error => {
        onStderr(`[app-server disconnected] ${error.message}\n`);
        onEvent({ type: 'error', message: error.message });
        finish({
          code: error.exit_code ?? 1,
          signal: error.signal ?? null,
          turnCompleted: false,
          turnFailed: true,
          lastError: error.message,
          usage: latestUsage,
          stopReason,
          terminationRequested: interruptRequested
        });
      },
      onNotification: (method, params) => {
        if (settled) return;
        if (method === 'turn/started') {
          emitThreadStartedOnce();
          if (params.turn?.id && !activeTurnId) {
            activeTurnId = params.turn.id;
            client.activeTurns.add(`${threadId}:${activeTurnId}`);
          }
          onEvent({ type: 'turn.started', turn_id: activeTurnId });
          sendInterruptIfReady();
          return;
        }
        if (method === 'item/started' || method === 'item/completed') {
          emitThreadStartedOnce();
          const item = normalizeAppServerItem(params.item);
          if (!item) return;
          if (method === 'item/completed' && item.type === 'agent_message' && typeof item.text === 'string' && item.text.length > 0) {
            lastAgentText = item.text;
          }
          const evType = method === 'item/completed' ? 'item.completed' : 'item.started';
          const hookAction = onEvent({ type: evType, item });
          if (hookAction && hookAction.stop) {
            requestInterrupt(hookAction.stop);
          }
          return;
        }
        if (method === 'thread/tokenUsage/updated') {
          const normalized = normalizeTokenUsage(params.tokenUsage);
          if (normalized) latestUsage = normalized;
          return;
        }
        if (method === 'error') {
          const msg = params.error?.message || params.message || 'Unknown app-server error';
          lastError = msg;
          onEvent({ type: 'error', message: msg });
          return;
        }
        if (method === 'turn/completed') {
          const turn = params.turn || {};
          if (activeTurnId) {
            if (turn.id && turn.id !== activeTurnId) return;
            emitThreadStartedOnce();
            handleTurnCompleted(turn);
          } else if (turnStartAccepted) {
            emitThreadStartedOnce();
            handleTurnCompleted(turn);
          } else {
            // Hold until turn/start resolves so a late completion from a prior abandoned turn on the same threadId cannot hijack this turn.
            bufferedTurnCompleted = turn;
          }
        }
      }
    });

    pollTimer = setInterval(() => {
      if (settled) return;
      const reason = shouldStop();
      if (reason) {
        requestInterrupt(reason);
        return;
      }
      if (deadline !== null && Date.now() >= deadline) {
        requestInterrupt('timed_out');
      }
    }, pollIntervalMs);
    pollTimer.unref?.();

    client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: instruction }],
      ...turnParams
    }, { timeoutMs: 30000 }).then(started => {
      if (settled) return;
      turnStartAccepted = true;
      emitThreadStartedOnce();
      if (started?.turn?.id && !activeTurnId) {
        activeTurnId = started.turn.id;
        client.activeTurns.add(`${threadId}:${activeTurnId}`);
      }
      if (bufferedTurnCompleted) {
        const held = bufferedTurnCompleted;
        bufferedTurnCompleted = null;
        if (!activeTurnId || !held.id || held.id === activeTurnId) {
          handleTurnCompleted(held);
          return;
        }
      }
      sendInterruptIfReady();
    }).catch(error => {
      if (settled) return;
      if (error.rpcCode === -32601 || error.rpcCode === -32602 || /method not found|unknown method|not supported/i.test(error.message || '')) {
        error.appServerFallbackEligible = true;
      }
      fail(error);
    });
  });
}

// --- Shared detached runner daemon IPC (one Node process + one codex.exe app-server for all jobs) ---

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 9) {
        try { fs.unlinkSync(tmp); } catch {}
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

function runnerDescriptorPath(dataRoot, entry) {
  const hash = crypto.createHash('sha256').update(String(entry || '').toLowerCase()).digest('hex').slice(0, 12);
  return path.join(dataRoot, `runner-ipc-${hash}.json`);
}

function sendRunnerIpcRequest(descriptor, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!descriptor || !descriptor.port || !descriptor.token) {
      reject(new Error('Invalid runner IPC descriptor'));
      return;
    }
    const socket = net.createConnection({ host: descriptor.host || '127.0.0.1', port: descriptor.port });
    let settled = false;
    const chunks = [];
    let totalBytes = 0;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`Runner IPC timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();

    socket.setNoDelay(true);
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ ...payload, token: descriptor.token })}\n`);
    });
    socket.on('data', chunk => {
      totalBytes += chunk.length;
      if (totalBytes > RUNNER_IPC_MAX_LINE_BYTES) {
        done(new Error('Oversized runner IPC response'));
        return;
      }
      chunks.push(chunk);
      if (chunk.indexOf(10) !== -1) {
        const buf = Buffer.concat(chunks);
        const line = buf.subarray(0, buf.indexOf(10)).toString('utf8');
        try { done(null, JSON.parse(line)); }
        catch (err) { done(err); }
      }
    });
    socket.on('error', err => done(err));
    socket.on('end', () => {
      if (!settled) {
        if (totalBytes > 0) {
          try { done(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch (err) { done(err); }
        } else {
          done(new Error('Runner IPC closed without response'));
        }
      }
    });
  });
}

function startSharedRunnerDaemon({
  dataRoot,
  entry,
  pwsh = 'pwsh.exe',
  cwd = process.cwd(),
  env = process.env,
  build = null,
  version = '1.6.2',
  idleExitMs = DEFAULT_IDLE_REAP_MS,
  runJob,
  host = '127.0.0.1',
  port = 0
} = {}) {
  const descriptorFile = runnerDescriptorPath(dataRoot, entry);
  const token = crypto.randomBytes(32).toString('hex');
  const jobsRoot = path.join(dataRoot, 'jobs');
  fs.mkdirSync(jobsRoot, { recursive: true });

  const client = new AppServerClient({
    entry,
    pwsh,
    cwd,
    env: {
      ...env,
      CODEX_EXECUTOR_BACKGROUND_ROOT: jobsRoot,
      CODEX_EXECUTOR_BACKGROUND_NODE: process.execPath
    },
    version,
    idleReapMs: idleExitMs
  });

  const activeJobs = new Set();
  let activeRequests = 0;
  let idleTimer = null;
  let closed = false;
  let boundPort = 0;
  const realJobsRoot = fs.realpathSync(jobsRoot);

  const canonicalizeContainedJobFile = rawJobFile => {
    if (typeof rawJobFile !== 'string' || !rawJobFile || !fs.existsSync(rawJobFile)) return null;
    try {
      const resolved = fs.realpathSync(rawJobFile);
      const rel = path.relative(realJobsRoot, resolved);
      if (!/^[a-f0-9]{24}[\\/]job\.json$/.test(rel)) return null;
      return resolved;
    } catch {
      return null;
    }
  };

  const cleanupDescriptor = () => {
    try {
      const cur = readJsonSafe(descriptorFile);
      if (cur && cur.pid === process.pid && cur.token === token) {
        fs.unlinkSync(descriptorFile);
      }
    } catch {}
  };

  const resetIdleTimer = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (closed || idleExitMs <= 0 || activeJobs.size > 0 || activeRequests > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeJobs.size === 0 && activeRequests === 0) close();
    }, idleExitMs);
    idleTimer.unref?.();
  };

  const enqueueLocal = rawJobFile => {
    if (closed) return { accepted: false, reason: 'runner_closing' };
    const jobFile = canonicalizeContainedJobFile(rawJobFile);
    if (!jobFile) return { accepted: false, reason: 'invalid_job_file' };
    const key = process.platform === 'win32' ? jobFile.toLowerCase() : jobFile;
    if (activeJobs.has(key)) return { accepted: true, duplicate: true };
    const currentJob = readJsonSafe(jobFile);
    if (currentJob && TERMINAL_JOB_STATUSES.has(currentJob.status)) {
      return { accepted: true, already_terminal: true };
    }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    activeJobs.add(key);
    Promise.resolve()
      .then(() => runJob(jobFile, client))
      .catch(error => {
        try {
          fs.writeFileSync(path.join(path.dirname(jobFile), 'worker-error.txt'), error.stack || error.message, 'utf8');
        } catch {}
      })
      .finally(() => {
        activeJobs.delete(key);
        resetIdleTimer();
      });
    return { accepted: true };
  };

  const server = net.createServer({ allowHalfOpen: false }, socket => {
    if (closed) { socket.destroy(); return; }
    socket.setNoDelay(true);
    socket.setTimeout(35000, () => socket.destroy());
    const chunks = [];
    let totalBytes = 0;
    let handled = false;
    const handleLine = async line => {
      if (handled) return;
      handled = true;
      if (closed) {
        try { socket.end(JSON.stringify({ ok: false, error: 'runner_closing' }) + '\n'); } catch { socket.destroy(); }
        return;
      }
      try {
        const req = JSON.parse(line);
        if (!req || !timingSafeTokenEqual(token, req.token)) {
          socket.destroy();
          return;
        }
        if (req.op === 'ping') {
          socket.end(JSON.stringify({
            ok: true,
            pid: process.pid,
            active_jobs: activeJobs.size,
            app_server_pid: client.pid
          }) + '\n');
          return;
        }
        if (req.op === 'shutdown') {
          socket.end(JSON.stringify({ ok: true }) + '\n');
          close();
          return;
        }
        if (req.op === 'metadata') {
          activeRequests += 1;
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          try {
            const result = await client.request(req.method, req.params || {}, { timeoutMs: req.timeout_ms || 20000 });
            socket.end(JSON.stringify({ ok: true, result }) + '\n');
          } catch (error) {
            socket.end(JSON.stringify({ ok: false, error: error.message, rpc_code: error.rpcCode ?? null }) + '\n');
          } finally {
            activeRequests = Math.max(0, activeRequests - 1);
            resetIdleTimer();
          }
          return;
        }
        if (req.op === 'run') {
          const outcome = enqueueLocal(req.job_file);
          if (!outcome.accepted) {
            socket.end(JSON.stringify({ ok: false, error: outcome.reason || 'Invalid job_file' }) + '\n');
            return;
          }
          socket.end(JSON.stringify({
            ok: true,
            accepted: true,
            ...(outcome.duplicate ? { duplicate: true } : {}),
            ...(outcome.already_terminal ? { already_terminal: true } : {}),
            runner_pid: process.pid
          }) + '\n');
          return;
        }
        socket.end(JSON.stringify({ ok: false, error: `Unknown runner op: ${req.op}` }) + '\n');
      } catch (error) {
        try { socket.end(JSON.stringify({ ok: false, error: error.message }) + '\n'); } catch { socket.destroy(); }
      }
    };
    socket.on('data', chunk => {
      if (handled) return;
      totalBytes += chunk.length;
      if (totalBytes > RUNNER_IPC_MAX_LINE_BYTES) {
        handled = true;
        socket.destroy();
        return;
      }
      chunks.push(chunk);
      if (chunk.indexOf(10) !== -1) {
        const buf = Buffer.concat(chunks);
        void handleLine(buf.subarray(0, buf.indexOf(10)).toString('utf8'));
      }
    });
    socket.on('end', () => {
      if (!handled && totalBytes > 0) {
        void handleLine(Buffer.concat(chunks).toString('utf8'));
      }
    });
    socket.on('error', () => socket.destroy());
  });

  const close = () => {
    if (closed) return;
    closed = true;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    cleanupDescriptor();
    client.dispose();
    try { server.close(); } catch {}
  };

  server.on('error', () => close());

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      if (closed) {
        try { server.close(); } catch {}
        resolve({ port: 0, descriptorFile, token, pid: process.pid });
        return;
      }
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : 0;
      try {
        writeJsonAtomic(descriptorFile, {
          schema: 1,
          pid: process.pid,
          host,
          port: boundPort,
          token,
          entry,
          build: build || null,
          started_at: new Date().toISOString()
        });
      } catch (error) {
        close();
        reject(error);
        return;
      }
      resetIdleTimer();
      resolve({ port: boundPort, descriptorFile, token, pid: process.pid });
    });
  });

  return {
    ready,
    descriptorFile,
    client,
    activeJobs,
    enqueueLocal,
    get port() { return boundPort; },
    close
  };
}

module.exports = {
  AppServerClient,
  runAppServerAttempt,
  startSharedRunnerDaemon,
  sendRunnerIpcRequest,
  runnerDescriptorPath,
  normalizeTokenUsage,
  normalizeAppServerItem,
  extractFinalTextFromTurn,
  buildServerRequestReply,
  DEFAULT_IDLE_REAP_MS
};
