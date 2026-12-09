import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadOverlayBundleSource } from './overlay/assemble.mjs';
import { isValidConversationId } from './storage.mjs';

export const OVERLAY_VERSION = '2026.12.06.19';
export { loadOverlayBundleSource };

export function resolveDevToolsPortCandidates(env = process.env, platform = process.platform, homeDir = homedir()) {
  const out = [];
  const pushUnique = p => {
    if (p && !out.includes(p)) out.push(p);
  };
  if (platform === 'win32') {
    const appData = env?.APPDATA || join(homeDir, 'AppData', 'Roaming');
    const localAppData = env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    pushUnique(join(appData, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(appData, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUnique(join(localAppData, 'Antigravity', 'DevToolsActivePort'));
  } else if (platform === 'darwin') {
    pushUnique(join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(homeDir, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort'));
  } else {
    const cfg = env?.XDG_CONFIG_HOME || join(homeDir, '.config');
    pushUnique(join(cfg, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(cfg, 'Antigravity IDE', 'DevToolsActivePort'));
  }
  return out;
}

export function parseDevToolsActivePort(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const lines = rawText.split(/\r?\n/);
  const first = String(lines[0] || '').trim();
  if (!/^\d+$/.test(first)) return null;
  const port = Number(first);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const second = String(lines[1] || '').trim();
  return { port, browserWsPath: second.startsWith('/') ? second : '' };
}

export function isAllowedBridgeOrigin(origin) {
  if (!origin) return true;
  if (origin === 'null' || origin === 'file://') return true;
  if (/^vscode-webview:\/\//i.test(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

function verifyTokenSafe(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !actual || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function fetchLocalJson(port, urlPath, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(val);
    };
    const req = http.get({ hostname: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(new Error(`HTTP_${res.statusCode}`));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', c => {
        raw += c;
        if (raw.length > 512 * 1024) {
          req.destroy();
          finish(new Error('RESPONSE_TOO_LARGE'));
        }
      });
      res.on('end', () => {
        try { finish(null, JSON.parse(raw)); }
        catch { finish(new Error('INVALID_JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(); finish(new Error('TIMEOUT')); });
    req.on('error', err => finish(err));
  });
}

function isMainChatTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  const url = String(target.url || '');
  if (!url || /^devtools:|^chrome-extension:|^about:/i.test(url)) return false;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(url);
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 4000) {
  if (typeof globalThis.WebSocket !== 'function') {
    return Promise.reject(new Error('WebSocket unavailable'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    const timer = setTimeout(() => {
      finish(new Error('CDP_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    try {
      ws = new globalThis.WebSocket(wsUrl);
    } catch (err) {
      finish(err);
      return;
    }

    ws.addEventListener('open', () => {
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            expression,
            returnByValue: true,
            awaitPromise: false
          }
        }));
      } catch (err) {
        finish(err);
      }
    });

    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.id === 1) {
          if (msg.error) finish(new Error(msg.error.message || 'CDP_ERROR'));
          else if (msg.result?.exceptionDetails) finish(new Error(msg.result.exceptionDetails.text || 'CDP_EXCEPTION'));
          else finish(null, msg.result?.result?.value);
        }
      } catch {}
    });

    ws.addEventListener('error', () => finish(new Error('CDP_WS_ERROR')));
    ws.addEventListener('close', () => {
      if (!settled) finish(new Error('CDP_WS_CLOSED'));
    });
  });
}

function sleepMs(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function cdpRunSession(wsUrl, runner, timeoutMs = 6000) {
  if (typeof globalThis.WebSocket !== 'function') {
    return Promise.reject(new Error('WebSocket unavailable'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    let nextId = 1;
    const pending = new Map();
    const timer = setTimeout(() => finish(new Error('CDP_TIMEOUT')), timeoutMs);
    timer.unref?.();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const item of pending.values()) item.reject(err || new Error('CDP_CLOSED'));
      pending.clear();
      try { ws?.close(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    const send = (method, params = {}) => new Promise((res, rej) => {
      if (settled || !ws || ws.readyState !== 1) {
        rej(new Error('CDP_NOT_OPEN'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        rej(err);
      }
    });

    try {
      ws = new globalThis.WebSocket(wsUrl);
    } catch (err) {
      finish(err);
      return;
    }

    ws.addEventListener('open', () => {
      Promise.resolve()
        .then(() => runner(send))
        .then(val => finish(null, val))
        .catch(err => finish(err));
    });

    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (!msg || typeof msg.id !== 'number') return;
        const item = pending.get(msg.id);
        if (!item) return;
        pending.delete(msg.id);
        if (msg.error) item.reject(new Error(msg.error.message || 'CDP_ERROR'));
        else item.resolve(msg.result);
      } catch {}
    });

    ws.addEventListener('error', () => finish(new Error('CDP_WS_ERROR')));
    ws.addEventListener('close', () => {
      if (!settled) finish(new Error('CDP_WS_CLOSED'));
    });
  });
}

export function createBridgeHttpHandler({
  getContext,
  getHistory,
  updateSettings,
  submitChat,
  getBridgePort,
  bridgeToken
} = {}) {
  return async (req, res) => {
    const port = typeof getBridgePort === 'function' ? getBridgePort() : 0;
    const origin = String(req.headers.origin || '').trim();
    if (!isAllowedBridgeOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }
    const host = String(req.headers.host || '').trim().toLowerCase();
    if (host && port > 0 && host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden host' }));
      return;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Context-Monitor-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');

    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const token = String(req.headers['x-context-monitor-token'] || '');
    if (!verifyTokenSafe(token, bridgeToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid bridge token' }));
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad URL' }));
      return;
    }

    try {
      if (method === 'GET' && parsedUrl.pathname === '/api/context') {
        const convId = parsedUrl.searchParams.get('conversationId') || '';
        const strict = parsedUrl.searchParams.get('strict') === '1';
        const lite = parsedUrl.searchParams.get('lite') === '1';
        const data = await getContext({ conversationId: convId, strict, lite });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
        return;
      }
      if (method === 'GET' && parsedUrl.pathname === '/api/history') {
        const convId = parsedUrl.searchParams.get('conversationId') || '';
        const maxPointsRaw = parsedUrl.searchParams.get('maxPoints');
        const data = typeof getHistory === 'function'
          ? await getHistory({ conversationId: convId, maxPoints: maxPointsRaw ? Number(maxPointsRaw) : undefined })
          : { ok: false, error: 'history_unavailable', points: [] };
        res.writeHead(data?.ok === false ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
        return;
      }
      if (method === 'POST' && parsedUrl.pathname === '/api/settings') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 32 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Body must be a JSON object' }));
          return;
        }
        const out = await updateSettings(body);
        res.writeHead(out?.ok === false ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
        return;
      }
      if (method === 'POST' && parsedUrl.pathname === '/api/submit-chat') {
        if (typeof submitChat !== 'function') {
          res.writeHead(501, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, submitted: false, error: 'submit_unavailable' }));
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 32 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, submitted: false, error: 'Invalid JSON body' }));
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, submitted: false, error: 'Body must be a JSON object' }));
          return;
        }
        const rawCid = String(body.conversationId || '').trim();
        if (rawCid && !isValidConversationId(rawCid)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, submitted: false, error: 'invalid_conversation_id' }));
          return;
        }
        if (body.text !== undefined && (typeof body.text !== 'string' || Buffer.byteLength(body.text, 'utf8') > 24 * 1024)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, submitted: false, error: 'invalid_text' }));
          return;
        }
        const out = await submitChat(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  };
}

export function createCdpOverlayBridge({
  getContext,
  getHistory,
  updateSettings,
  pollIntervalMs = 1500,
  portCandidates = null,
  fetchLocalJsonImpl = fetchLocalJson,
  now = () => Date.now()
} = {}) {
  let bridgeServer = null;
  let bridgePort = 0;
  let bridgeToken = crypto.randomBytes(32).toString('hex');
  let pollTimer = null;
  let syncPromise = null;
  let stopped = false;
  const staleFileCache = new Map();
  const injectedTargets = new Set();
  const targetRegistry = new Map();
  const inflightSubmitTargets = new Set();

  function readOverlaySource() {
    return loadOverlayBundleSource();
  }

  async function resolveTargetWsUrl({ targetId = '', conversationId = '' } = {}) {
    const tid = String(targetId || '').trim();
    const cid = String(conversationId || '').trim();
    let synced = false;
    const ensureSynced = async () => {
      if (synced) return;
      synced = true;
      await syncOnce();
    };

    if (tid) {
      if (targetRegistry.has(tid)) return targetRegistry.get(tid).wsUrl;
      await ensureSynced();
      if (targetRegistry.has(tid)) return targetRegistry.get(tid).wsUrl;
      return null;
    }

    const matchByCid = async entries => {
      const byUrl = entries.find(item => item.url && item.url.includes(cid));
      if (byUrl) return byUrl.wsUrl;
      for (const item of entries) {
        try {
          const matched = await cdpEvaluate(
            item.wsUrl,
            `Boolean(window.__agContextMonitorOverlay?.hasConversationView?.(${JSON.stringify(cid)}))`,
            1200
          );
          if (matched) return item.wsUrl;
        } catch {}
      }
      return null;
    };

    if (targetRegistry.size === 0) {
      await ensureSynced();
    }

    if (cid) {
      const firstHit = await matchByCid(Array.from(targetRegistry.values()));
      if (firstHit) return firstHit;
      if (!synced) {
        await ensureSynced();
        const secondHit = await matchByCid(Array.from(targetRegistry.values()));
        if (secondHit) return secondHit;
      }
      return null;
    }

    const entries = Array.from(targetRegistry.values());
    if (entries.length === 1) return entries[0].wsUrl;
    return null;
  }

  async function submitChat(rawReq = {}) {
    const reqObj = rawReq && typeof rawReq === 'object' && !Array.isArray(rawReq) ? rawReq : {};
    const targetId = String(reqObj.targetId || '').trim();
    const conversationId = String(reqObj.conversationId || '').trim();
    if (conversationId && !isValidConversationId(conversationId)) {
      return { ok: false, submitted: false, filled: false, reason: 'invalid_conversation_id' };
    }
    if (reqObj.text !== undefined && (typeof reqObj.text !== 'string' || Buffer.byteLength(reqObj.text, 'utf8') > 24 * 1024)) {
      return { ok: false, submitted: false, filled: false, reason: 'invalid_text' };
    }
    const textStr = typeof reqObj.text === 'string' ? reqObj.text : '';
    const wsUrl = await resolveTargetWsUrl({ targetId, conversationId });
    if (!wsUrl) {
      return { ok: false, submitted: false, filled: false, reason: (conversationId || targetId) ? 'target_not_found' : 'no_cdp_target' };
    }
    if (inflightSubmitTargets.has(wsUrl)) {
      return { ok: true, submitted: false, filled: false, reason: 'busy' };
    }
    inflightSubmitTargets.add(wsUrl);
    const convArg = JSON.stringify(conversationId);
    const textArg = JSON.stringify(textStr);

    try {
      return await cdpRunSession(wsUrl, async send => {
        const evalValue = async expression => {
          const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false });
          if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text || 'CDP_EVAL_EXCEPTION');
          return r?.result?.value;
        };

        const inspectState = async shouldFocus => evalValue(
          `(() => window.__agContextMonitorOverlay?.inspectChatSubmitState?.(${convArg}, ${shouldFocus ? 'true' : 'false'}) || { hasEditor: false, focused: false, len: 0, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false })()`
        );

        const waitForTextAndBtn = async (maxWaitMs = 360) => {
          const deadline = Date.now() + maxWaitMs;
          let st = await inspectState(true);
          while (st?.hasEditor && Number(st.len || 0) === 0 && Date.now() < deadline) {
            await sleepMs(40);
            st = await inspectState(true);
          }
          if (st?.hasEditor && Number(st.len || 0) > 0 && !st.exactSendBtn) {
            const btnDeadline = Date.now() + 160;
            while (!st.exactSendBtn && Date.now() < btnDeadline) {
              await sleepMs(40);
              st = await inspectState(false);
            }
          }
          return st;
        };

        const pollUntilEmpty = async (maxAttempts = 8, stepMs = 80, hadCancelBefore = false) => {
          let last = { hasEditor: true, focused: true, len: 1, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false };
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            await sleepMs(stepMs);
            last = await inspectState(false);
            if (Number(last?.len || 0) === 0) return { cleared: true, state: last };
            if (!hadCancelBefore && last?.hasCancelBtn && !last?.exactSendBtn) {
              return { cleared: true, state: last };
            }
          }
          return { cleared: false, state: last };
        };

        const dispatchTrustedClick = async rect => {
          const x = Math.round(rect.x);
          const y = Math.round(rect.y);
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        };

        let prep = null;
        let filled = false;
        if (textStr) {
          prep = await evalValue(`(() => {
            const ov = window.__agContextMonitorOverlay;
            if (typeof ov?.focusAndFillChat === 'function') return ov.focusAndFillChat(${convArg}, ${textArg});
            return { hasEditor: false, focused: false, filled: false, len: 0, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false };
          })()`);
          if (!prep?.hasEditor) {
            return { ok: true, submitted: false, filled: false, reason: 'no_editor' };
          }
          if (prep.filled) filled = true;
          // Wait briefly for Lexical's async DOM commit before deciding whether Input.insertText fallback is needed.
          prep = await waitForTextAndBtn(260);
          if (!prep?.hasEditor) {
            return { ok: true, submitted: false, filled, reason: 'no_editor' };
          }
          if (Number(prep.len || 0) === 0) {
            if (!prep.focused) {
              return { ok: true, submitted: false, filled: false, reason: 'not_focused' };
            }
            await send('Input.insertText', { text: textStr });
            prep = await waitForTextAndBtn(320);
            if (Number(prep?.len || 0) > 0) filled = true;
          } else {
            filled = true;
          }
        } else {
          prep = await waitForTextAndBtn(360);
          if (Number(prep?.len || 0) > 0) filled = true;
        }

        if (!prep?.hasEditor) {
          return { ok: true, submitted: false, filled, reason: 'no_editor' };
        }
        const beforeLen = Number(prep.len || 0);
        if (beforeLen === 0) {
          return { ok: true, submitted: false, filled: false, reason: 'empty' };
        }
        const hadCancelBefore = Boolean(prep.hasCancelBtn);

        // Strategy 1 (preferred): trusted CDP mouse click on Antigravity's exact [data-testid="send-button"].
        // Immune to Lexical async Enter handling, Enter-for-newline preferences, and side-panel iframe focus traps.
        if (prep.exactSendBtn && prep.sendBtnRect && Number.isFinite(prep.sendBtnRect.x) && Number.isFinite(prep.sendBtnRect.y)) {
          await dispatchTrustedClick(prep.sendBtnRect);
          const afterExactClick = await pollUntilEmpty(8, 80, hadCancelBefore);
          if (afterExactClick.cleared) {
            return { ok: true, submitted: true, filled, method: 'cdp_click' };
          }
          prep = afterExactClick.state;
        }

        // Strategy 2 (fallback): trusted CDP keyDown/keyUp Enter when editor is confirmed focused.
        const focusCheck = await inspectState(true);
        if (!focusCheck?.focused) {
          return { ok: true, submitted: false, filled, reason: 'not_focused' };
        }
        if (Number(focusCheck.len || 0) === 0 || (!hadCancelBefore && focusCheck.hasCancelBtn && !focusCheck.exactSendBtn)) {
          return { ok: true, submitted: true, filled, method: 'cdp_click' };
        }

        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r'
        });
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13
        });

        const afterEnter = await pollUntilEmpty(7, 80, hadCancelBefore);
        if (afterEnter.cleared) {
          return { ok: true, submitted: true, filled, method: 'cdp_enter' };
        }

        // Strategy 3 (last resort): only click if live post-Enter inspection still finds an exact or semantic send button.
        // Never click unverified geometric fallback buttons or stale pre-Enter coordinates.
        const liveBtnRect = afterEnter.state?.sendBtnRect || null;
        const canClickLiveBtn = Boolean(afterEnter.state?.exactSendBtn || afterEnter.state?.semanticSendBtn);
        if (Number(afterEnter.state?.len || 0) > 0 && canClickLiveBtn && liveBtnRect && Number.isFinite(liveBtnRect.x) && Number.isFinite(liveBtnRect.y)) {
          await dispatchTrustedClick(liveBtnRect);
          const afterFallbackClick = await pollUntilEmpty(6, 80, hadCancelBefore);
          if (afterFallbackClick.cleared) {
            return { ok: true, submitted: true, filled, method: 'cdp_click' };
          }
        }

        return { ok: true, submitted: false, filled, method: 'pending' };
      }, 6500);
    } catch (err) {
      return { ok: false, submitted: false, filled: false, reason: err?.message || 'cdp_submit_error' };
    } finally {
      inflightSubmitTargets.delete(wsUrl);
    }
  }

  async function ensureBridgeServer() {
    if (stopped) return null;
    if (bridgeServer && bridgePort > 0) return { port: bridgePort, token: bridgeToken };
    return new Promise((resolve, reject) => {
      const handler = createBridgeHttpHandler({
        getContext,
        getHistory,
        updateSettings,
        submitChat,
        getBridgePort: () => bridgePort,
        bridgeToken
      });
      const srv = http.createServer(handler);

      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        if (stopped) {
          srv.close(() => resolve(null));
          return;
        }
        const addr = srv.address();
        bridgeServer = srv;
        bridgePort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve({ port: bridgePort, token: bridgeToken });
      });
    });
  }

  async function discoverLiveCdpPorts() {
    const candidates = typeof portCandidates === 'function'
      ? portCandidates()
      : (Array.isArray(portCandidates) ? portCandidates : resolveDevToolsPortCandidates());
    const livePorts = [];
    for (const filePath of candidates) {
      if (stopped) break;
      if (!existsSync(filePath)) {
        staleFileCache.delete(filePath);
        continue;
      }
      let st;
      let raw;
      try {
        st = statSync(filePath);
        raw = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      const desc = parseDevToolsActivePort(raw);
      if (!desc) continue;
      const sig = `${st.mtimeMs}:${st.size}:${desc.port}`;
      const cached = staleFileCache.get(filePath);
      const checkNow = now();
      if (cached && cached.sig === sig && checkNow < cached.nextRetryAt) continue;

      try {
        const ver = await fetchLocalJsonImpl(desc.port, '/json/version', 1500);
        if (stopped) break;
        const wsUrl = String(ver?.webSocketDebuggerUrl || '');
        if (desc.browserWsPath && wsUrl && !wsUrl.endsWith(desc.browserWsPath)) {
          staleFileCache.set(filePath, { sig, failures: 1, nextRetryAt: now() + 30000 });
          continue;
        }
        staleFileCache.delete(filePath);
        if (!livePorts.includes(desc.port)) livePorts.push(desc.port);
      } catch {
        const failures = (cached && cached.sig === sig ? cached.failures : 0) + 1;
        const backoffMs = Math.min(30000, 3000 * (2 ** Math.min(failures - 1, 4)));
        staleFileCache.set(filePath, { sig, failures, nextRetryAt: now() + backoffMs });
      }
    }
    return livePorts;
  }

  function syncOnce() {
    if (stopped) return Promise.resolve();
    if (syncPromise) return syncPromise;
    syncPromise = (async () => {
      try {
        const livePorts = await discoverLiveCdpPorts();
        if (stopped || !livePorts.length) return;

        const serverInfo = await ensureBridgeServer();
        if (stopped || !serverInfo) return;
        const { port, token } = serverInfo;
        let overlaySrc = null;
        const activeTargetUrls = new Set();
        const activeTargetIds = new Set();

        for (const cdpPort of livePorts) {
          if (stopped) return;
          let targets = [];
          try {
            const list = await fetchLocalJsonImpl(cdpPort, '/json/list', 1500);
            if (stopped) return;
            if (Array.isArray(list)) targets = list.filter(isMainChatTarget);
          } catch {
            continue;
          }

          await Promise.allSettled(targets.map(async target => {
            if (stopped) return;
            const wsUrl = target.webSocketDebuggerUrl;
            const targetId = String(target.id || wsUrl);
            activeTargetUrls.add(wsUrl);
            activeTargetIds.add(targetId);
            targetRegistry.set(targetId, { wsUrl, url: String(target.url || ''), title: String(target.title || '') });
            try {
              const state = await cdpEvaluate(
                wsUrl,
                `(() => {
                  const ov = window.__agContextMonitorOverlay;
                  if (!ov || ov.version !== ${JSON.stringify(OVERLAY_VERSION)}) return { needInject: true };
                  ov.updateBridge?.(${port}, ${JSON.stringify(token)}, ${JSON.stringify(targetId)});
                  return { needInject: !ov.isAlive?.() };
                })()`,
                2500
              );
              if (stopped) return;
              if (state?.needInject) {
                if (!overlaySrc) overlaySrc = readOverlaySource();
                const cfgJson = JSON.stringify({ port, token, version: OVERLAY_VERSION, targetId });
                const expr = `(() => {
                  window.__agContextMonitorBridgeConfig = ${cfgJson};
                  ${overlaySrc}
                  return Boolean(window.__agContextMonitorOverlay?.isAlive?.());
                })()`;
                const ok = await cdpEvaluate(wsUrl, expr, 5000);
                if (!stopped && ok) injectedTargets.add(wsUrl);
              } else {
                injectedTargets.add(wsUrl);
              }
            } catch {
              injectedTargets.delete(wsUrl);
            }
          }));
        }

        if (stopped) return;
        for (const knownUrl of Array.from(injectedTargets)) {
          if (!activeTargetUrls.has(knownUrl)) injectedTargets.delete(knownUrl);
        }
        for (const knownId of Array.from(targetRegistry.keys())) {
          if (!activeTargetIds.has(knownId)) targetRegistry.delete(knownId);
        }
      } finally {
        syncPromise = null;
      }
    })();
    return syncPromise;
  }

  function start() {
    if (stopped || pollTimer) return;
    void syncOnce();
    pollTimer = setInterval(() => {
      void syncOnce();
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  async function stop() {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const disposeJobs = Array.from(injectedTargets).map(wsUrl =>
      cdpEvaluate(wsUrl, `(() => { try { window.__agContextMonitorOverlay?.dispose?.(); } catch {} return true; })()`, 1200).catch(() => {})
    );
    await Promise.allSettled(disposeJobs);
    injectedTargets.clear();
    targetRegistry.clear();
    if (bridgeServer) {
      await new Promise(resolve => bridgeServer.close(() => resolve()));
      bridgeServer = null;
      bridgePort = 0;
    }
  }

  return { start, stop, syncOnce, submitChat, discoverLiveCdpPorts };
}
