import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const JSON_FILE_CACHE = new Map();
const GUARD_STATE_CACHE = new Map();
const STAT_CACHE_MAX = 32;
const STATE_WRITE_CHAINS = new Map();

function normalizeCachePath(filePath) {
  const abs = resolve(filePath);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isPidAliveForLock(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

function withFileLockSync(targetPath, fn, timeoutMs = 300) {
  if (!targetPath) return fn();
  const lockFile = `${targetPath}.lock`;
  const dir = dirname(targetPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fd = openSync(lockFile, 'wx');
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); }
      finally { closeSync(fd); }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') break;
      try {
        const info = JSON.parse(readFileSync(lockFile, 'utf8'));
        const stale = (info?.pid && !isPidAliveForLock(info.pid)) || (Number.isFinite(info?.at) && Date.now() - info.at > 5000);
        if (stale) { try { unlinkSync(lockFile); } catch {} continue; }
      } catch {
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > 5000) { try { unlinkSync(lockFile); } catch {} continue; }
        } catch { continue; }
      }
      if (Date.now() >= deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) { try { unlinkSync(lockFile); } catch {} }
  }
}

async function withFileLockAsync(targetPath, fn, timeoutMs = 400) {
  if (!targetPath) return fn();
  const lockFile = `${targetPath}.lock`;
  await mkdir(dirname(targetPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fh = await open(lockFile, 'wx');
      try { await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); }
      finally { await fh.close(); }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') break;
      try {
        const info = JSON.parse(await readFile(lockFile, 'utf8'));
        const stale = (info?.pid && !isPidAliveForLock(info.pid)) || (Number.isFinite(info?.at) && Date.now() - info.at > 5000);
        if (stale) { try { await unlink(lockFile); } catch {} continue; }
      } catch {
        try {
          const st = await stat(lockFile);
          if (Date.now() - st.mtimeMs > 5000) { try { await unlink(lockFile); } catch {} continue; }
        } catch { continue; }
      }
      if (Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, 12));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) { try { await unlink(lockFile); } catch {} }
  }
}

function readJsonCached(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const key = resolve(filePath);
  let st;
  try {
    st = statSync(key);
  } catch {
    JSON_FILE_CACHE.delete(key);
    return null;
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = JSON_FILE_CACHE.get(key);
  if (hit && hit.sig === sig) return hit.doc;
  try {
    const doc = JSON.parse(readFileSync(key, 'utf8'));
    if (JSON_FILE_CACHE.size >= STAT_CACHE_MAX) {
      const oldest = JSON_FILE_CACHE.keys().next().value;
      if (oldest !== undefined) JSON_FILE_CACHE.delete(oldest);
    }
    JSON_FILE_CACHE.set(key, { sig, doc });
    return doc;
  } catch {
    JSON_FILE_CACHE.delete(key);
    return null;
  }
}

function readGuardStateCached(statePath) {
  if (!statePath || !existsSync(statePath)) return null;
  const key = resolve(statePath).toLowerCase();
  let st;
  try {
    st = statSync(statePath);
  } catch {
    GUARD_STATE_CACHE.delete(key);
    return null;
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = GUARD_STATE_CACHE.get(key);
  if (hit && hit.sig === sig) return hit.doc;
  try {
    const doc = JSON.parse(readFileSync(statePath, 'utf8'));
    if (GUARD_STATE_CACHE.size >= STAT_CACHE_MAX) {
      const oldest = GUARD_STATE_CACHE.keys().next().value;
      if (oldest !== undefined) GUARD_STATE_CACHE.delete(oldest);
    }
    GUARD_STATE_CACHE.set(key, { sig, doc });
    return doc;
  } catch {
    GUARD_STATE_CACHE.delete(key);
    return null;
  }
}

function invalidateGuardStateCache(statePath) {
  if (!statePath) return;
  GUARD_STATE_CACHE.delete(resolve(statePath).toLowerCase());
}

function invalidateJsonFileCache(filePath) {
  if (!filePath) return;
  JSON_FILE_CACHE.delete(resolve(filePath));
}

function enqueueStateWrite(statePath, taskFn) {
  const key = resolve(statePath).toLowerCase();
  const prev = STATE_WRITE_CHAINS.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => taskFn());
  const cleanup = next.finally(() => {
    if (STATE_WRITE_CHAINS.get(key) === cleanup) STATE_WRITE_CHAINS.delete(key);
  });
  STATE_WRITE_CHAINS.set(key, cleanup);
  return next;
}

export function isValidConversationId(id) {
  return typeof id === 'string' && SAFE_CONV_ID_RE.test(id) && !id.includes('..');
}

export function resolveAppDataDir(env = process.env, homeDir = homedir()) {
  const sidecarAppData = env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (typeof sidecarAppData === 'string' && sidecarAppData.trim() && !/[\0,;]/.test(sidecarAppData) && isAbsolute(sidecarAppData.trim())) {
    const resolved = resolve(sidecarAppData.trim());
    if (existsSync(join(resolved, 'brain'))) return resolved;
  }

  const execData = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof execData === 'string' && execData.trim() && !/[\0,;]/.test(execData) && isAbsolute(execData.trim())) {
    const resolved = resolve(execData.trim());
    if (existsSync(join(resolved, 'brain'))) return resolved;
    for (let d = resolved; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return appData;
    }
  }

  const defaultDir = join(homeDir, '.gemini', 'antigravity');
  if (existsSync(join(defaultDir, 'brain'))) return defaultDir;

  const geminiRoot = join(homeDir, '.gemini');
  if (existsSync(geminiRoot)) {
    try {
      for (const entry of readdirSync(geminiRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const cand = join(geminiRoot, entry.name);
        if (existsSync(join(cand, 'brain'))) return cand;
      }
    } catch {}
  }

  return defaultDir;
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

async function writeJsonAtomicAsync(filePath, obj) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  await rename(tmpPath, filePath);
}

export {
  normalizeCachePath,
  isPidAliveForLock,
  withFileLockSync,
  withFileLockAsync,
  readJsonCached,
  readGuardStateCached,
  invalidateGuardStateCache,
  invalidateJsonFileCache,
  enqueueStateWrite,
  writeJsonAtomic,
  writeJsonAtomicAsync
};
