import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const OVERLAY_VERSION = '2026.12.06.16';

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

export function createBridgeHttpHandler({
  getContext,
  getHistory,
  updateSettings,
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
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const out = await updateSettings(body);
        res.writeHead(out?.ok === false ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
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

export function createCdpOverlayBridge({ getContext, getHistory, updateSettings, pollIntervalMs = 1500 } = {}) {
  let bridgeServer = null;
  let bridgePort = 0;
  let bridgeToken = crypto.randomBytes(32).toString('hex');
  let pollTimer = null;
  let syncing = false;
  let stopped = false;
  const staleFileCache = new Map();
  const injectedTargets = new Set();

  function readOverlaySource() {
    return readFileSync(join(__dirname, 'overlay.js'), 'utf8');
  }

  async function ensureBridgeServer() {
    if (bridgeServer && bridgePort > 0) return { port: bridgePort, token: bridgeToken };
    return new Promise((resolve, reject) => {
      const handler = createBridgeHttpHandler({
        getContext,
        getHistory,
        updateSettings,
        getBridgePort: () => bridgePort,
        bridgeToken
      });
      const srv = http.createServer(handler);

      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        bridgeServer = srv;
        bridgePort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve({ port: bridgePort, token: bridgeToken });
      });
    });
  }

  async function discoverLiveCdpPorts() {
    const candidates = resolveDevToolsPortCandidates();
    const livePorts = [];
    for (const filePath of candidates) {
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
      if (staleFileCache.get(filePath) === sig) continue;

      try {
        const ver = await fetchLocalJson(desc.port, '/json/version', 800);
        const wsUrl = String(ver?.webSocketDebuggerUrl || '');
        if (desc.browserWsPath && wsUrl && !wsUrl.endsWith(desc.browserWsPath)) {
          staleFileCache.set(filePath, sig);
          continue;
        }
        staleFileCache.delete(filePath);
        if (!livePorts.includes(desc.port)) livePorts.push(desc.port);
      } catch {
        staleFileCache.set(filePath, sig);
      }
    }
    return livePorts;
  }

  async function syncOnce() {
    if (syncing || stopped) return;
    syncing = true;
    try {
      const livePorts = await discoverLiveCdpPorts();
      if (!livePorts.length) return;

      const { port, token } = await ensureBridgeServer();
      let overlaySrc = null;
      const activeTargetUrls = new Set();

      for (const cdpPort of livePorts) {
        let targets = [];
        try {
          const list = await fetchLocalJson(cdpPort, '/json/list', 1000);
          if (Array.isArray(list)) targets = list.filter(isMainChatTarget);
        } catch {
          continue;
        }

        await Promise.allSettled(targets.map(async target => {
          const wsUrl = target.webSocketDebuggerUrl;
          activeTargetUrls.add(wsUrl);
          try {
            const state = await cdpEvaluate(
              wsUrl,
              `(() => {
                const ov = window.__agContextMonitorOverlay;
                if (!ov || ov.version !== ${JSON.stringify(OVERLAY_VERSION)}) return { needInject: true };
                ov.updateBridge?.(${port}, ${JSON.stringify(token)});
                return { needInject: !ov.isAlive?.() };
              })()`,
              2500
            );
            if (state?.needInject) {
              if (!overlaySrc) overlaySrc = readOverlaySource();
              const cfgJson = JSON.stringify({ port, token, version: OVERLAY_VERSION });
              const expr = `(() => {
                window.__agContextMonitorBridgeConfig = ${cfgJson};
                ${overlaySrc}
                return Boolean(window.__agContextMonitorOverlay?.isAlive?.());
              })()`;
              const ok = await cdpEvaluate(wsUrl, expr, 5000);
              if (ok) injectedTargets.add(wsUrl);
            } else {
              injectedTargets.add(wsUrl);
            }
          } catch {
            injectedTargets.delete(wsUrl);
          }
        }));
      }

      for (const knownUrl of Array.from(injectedTargets)) {
        if (!activeTargetUrls.has(knownUrl)) injectedTargets.delete(knownUrl);
      }
    } finally {
      syncing = false;
    }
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
    if (bridgeServer) {
      await new Promise(resolve => bridgeServer.close(() => resolve()));
      bridgeServer = null;
      bridgePort = 0;
    }
  }

  return { start, stop, syncOnce };
}
