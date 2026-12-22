'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { DEFAULT_EXTERNAL_CLAUDE } = require('./param-catalog.cjs');

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

const EXEC_MODE_MAP = Object.freeze({
  plan: { exec_mode: 'plan', permission_mode: 'plan', read_only: true, needs_allow_dangerously: false },
  'accept-edits': { exec_mode: 'accept-edits', permission_mode: 'acceptEdits', read_only: false, needs_allow_dangerously: false },
  acceptedits: { exec_mode: 'accept-edits', permission_mode: 'acceptEdits', read_only: false, needs_allow_dangerously: false },
  edit: { exec_mode: 'accept-edits', permission_mode: 'acceptEdits', read_only: false, needs_allow_dangerously: false },
  'dont-ask': { exec_mode: 'dont-ask', permission_mode: 'dontAsk', read_only: false, needs_allow_dangerously: false },
  dontask: { exec_mode: 'dont-ask', permission_mode: 'dontAsk', read_only: false, needs_allow_dangerously: false },
  auto: { exec_mode: 'auto', permission_mode: 'auto', read_only: false, needs_allow_dangerously: false },
  bypass: { exec_mode: 'bypass', permission_mode: 'bypassPermissions', read_only: false, needs_allow_dangerously: true },
  full: { exec_mode: 'bypass', permission_mode: 'bypassPermissions', read_only: false, needs_allow_dangerously: true },
  bypasspermissions: { exec_mode: 'bypass', permission_mode: 'bypassPermissions', read_only: false, needs_allow_dangerously: true }
});

const CLAUDE_RUN_CMD_RE = /(?:Mode\.ps1|mode\.cjs)["']?\s+claude-run\b/i;
const CLAUDE_STATUS_CMD_RE = /(?:Mode\.ps1|mode\.cjs)["']?\s+(?:claude-status|external-claude)\b/i;
const REVIEW_PACKET_PATH_RE = /(?:^|[/\\])(?:reviews|review-diff)(?:[/\\._-]|$)|review[-_]diff/i;
const REVIEW_PROMPT_RE = /\breview[- ]diff\b|独立审查|代码审查|code\s*review/i;
const BARE_CLAUDE_EXE_RE = /^claude(?:_mcp_server(?:\.py)?|-code)?(?:\.(?:exe|cmd|ps1|bat))?$/i;
const WRITE_TOOL_NAME_RE = /\b(?:Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell|KillShell)\b/;

const INSPECT_CACHE = new Map();
const MAX_INSPECT_CACHE_ENTRIES = 16;

function isTestIsolationActive(options = {}) {
  if (options.allowHostClaudeHome === true) return false;
  return Boolean(process.env.CODEX_EXECUTOR_TEST_ROOT || process.env.NODE_TEST_CONTEXT);
}

function isRegularFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function wrapCommandSpec(foundPath, source) {
  const lower = String(foundPath || '').toLowerCase();
  if (lower.endsWith('.ps1')) {
    const pwshBin = process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe';
    return {
      ok: true,
      command: pwshBin,
      argsPrefix: ['-NoProfile', '-File', foundPath],
      binary_path: foundPath,
      source,
      is_native_exe: false
    };
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return {
      ok: true,
      command: comspec,
      argsPrefix: ['/d', '/c', foundPath],
      binary_path: foundPath,
      source,
      is_native_exe: false
    };
  }
  return {
    ok: true,
    command: foundPath,
    argsPrefix: [],
    binary_path: foundPath,
    source,
    is_native_exe: lower.endsWith('.exe')
  };
}

function resolveOnPath(candidateName, pathEnv, preferNativeNpm = true) {
  if (!pathEnv || typeof pathEnv !== 'string') return null;
  const dirs = pathEnv.split(path.delimiter).map(d => d.trim()).filter(Boolean);
  for (const dir of dirs) {
    if (process.platform === 'win32') {
      const exePath = path.join(dir, candidateName.endsWith('.exe') ? candidateName : `${candidateName}.exe`);
      if (isRegularFile(exePath)) return exePath;
      if (preferNativeNpm && (isRegularFile(path.join(dir, 'claude.ps1')) || isRegularFile(path.join(dir, 'claude.cmd')))) {
        const npmNative = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
        if (isRegularFile(npmNative)) return npmNative;
      }
    } else {
      const unixPath = path.join(dir, candidateName);
      if (isRegularFile(unixPath)) return unixPath;
    }
  }
  if (process.platform === 'win32') {
    const baseName = candidateName.replace(/\.(?:exe|cmd|ps1|bat)$/i, '');
    for (const dir of dirs) {
      for (const ext of ['.cmd', '.ps1']) {
        const p = path.join(dir, `${baseName}${ext}`);
        if (isRegularFile(p)) return p;
      }
    }
  }
  return null;
}

function resolveExplicitBinary(spec, source, env) {
  if (Array.isArray(spec)) {
    const clean = spec.map(v => String(v || '').trim()).filter(Boolean);
    if (!clean.length) return null;
    return {
      ok: true,
      command: clean[0],
      argsPrefix: clean.slice(1),
      binary_path: clean[0],
      source,
      is_native_exe: /\.exe$/i.test(clean[0])
    };
  }
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const trimmed = spec.trim();
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const resolved = path.resolve(trimmed);
    if (isRegularFile(resolved)) return wrapCommandSpec(resolved, source);
    return { ok: false, command: null, argsPrefix: [], binary_path: resolved, source, is_native_exe: false, error: `Configured Claude binary not found: ${resolved}` };
  }
  const onPath = resolveOnPath(trimmed, env?.PATH || env?.Path || '');
  if (onPath) return wrapCommandSpec(onPath, source);
  return { ok: false, command: null, argsPrefix: [], binary_path: trimmed, source, is_native_exe: false, error: `Configured Claude command not found on PATH: ${trimmed}` };
}

function resolveExternalClaudeBinary(options = {}) {
  const testIsolated = isTestIsolationActive(options);
  const effectiveEnv = options.env || (testIsolated ? {} : process.env);

  if (options.claudeBin !== undefined && options.claudeBin !== null) {
    const r = resolveExplicitBinary(options.claudeBin, 'explicit', effectiveEnv);
    if (r) return r;
  }
  if (options.binary !== undefined && options.binary !== null) {
    const r = resolveExplicitBinary(options.binary, 'explicit', effectiveEnv);
    if (r) return r;
  }
  const policyBinary = options.policy?.external_claude?.binary ?? options.externalClaudeConfig?.binary;
  if (policyBinary) {
    const r = resolveExplicitBinary(policyBinary, 'policy', effectiveEnv);
    if (r) return r;
  }
  const envBin = effectiveEnv?.CLAUDE_CLI_BIN;
  if (typeof envBin === 'string' && envBin.trim()) {
    const r = resolveExplicitBinary(envBin, 'env', effectiveEnv);
    if (r) return r;
  }

  // Under automated tests without explicit env/homedir/allowHostClaudeHome, never probe host npm/AppData paths.
  if (testIsolated && options.env === undefined && options.homedir === undefined) {
    return { ok: false, command: null, argsPrefix: [], binary_path: null, source: 'isolated_test', is_native_exe: false };
  }

  const home = options.homedir || os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    if (effectiveEnv.APPDATA) {
      candidates.push({
        p: path.join(effectiveEnv.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
        source: 'native_exe'
      });
    }
    if (effectiveEnv.LOCALAPPDATA) {
      candidates.push({
        p: path.join(effectiveEnv.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe'),
        source: 'native_exe'
      });
    }
    if (home) {
      candidates.push({
        p: path.join(home, '.local', 'bin', 'claude.exe'),
        source: 'native_exe'
      });
    }
  } else if (home) {
    candidates.push({
      p: path.join(home, '.local', 'bin', 'claude'),
      source: 'native_exe'
    });
  }

  for (const item of candidates) {
    if (isRegularFile(item.p)) {
      return wrapCommandSpec(item.p, item.source);
    }
  }

  const pathVar = effectiveEnv.PATH || effectiveEnv.Path || '';
  const fromPath = resolveOnPath('claude', pathVar, true);
  if (fromPath) {
    const src = /@anthropic-ai[\\/]+claude-code[\\/]+bin[\\/]+claude\.exe$/i.test(fromPath) ? 'native_exe' : 'path';
    return wrapCommandSpec(fromPath, src);
  }

  return { ok: false, command: null, argsPrefix: [], binary_path: null, source: 'not_found', is_native_exe: false };
}

function sanitizeProviderUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return null;
  try {
    const parsed = new URL(text);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    const cleanPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function shortHash(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function buildConfigFingerprint({
  providerHost,
  activeModel,
  apiKey,
  authToken,
  apiKeyHelper,
  hasOauthCredentials,
  settingsMtimeMs,
  settingsSize,
  credMtimeMs,
  credSize
}) {
  const payload = JSON.stringify([
    providerHost || '',
    activeModel || '',
    apiKey || '',
    authToken || '',
    apiKeyHelper || '',
    Boolean(hasOauthCredentials),
    Number.isFinite(settingsMtimeMs) ? settingsMtimeMs : 0,
    Number.isFinite(settingsSize) ? settingsSize : 0,
    Number.isFinite(credMtimeMs) ? credMtimeMs : 0,
    Number.isFinite(credSize) ? credSize : 0
  ]);
  return shortHash(payload);
}

function readJsonSafe(filePath) {
  if (!filePath) return { exists: false, data: null, mtimeMs: null, size: null };
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { exists: false, data: null, mtimeMs: null, size: null };
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      exists: true,
      data: (data && typeof data === 'object' && !Array.isArray(data)) ? data : {},
      mtimeMs: st.mtimeMs,
      size: st.size
    };
  } catch {
    return { exists: false, data: null, mtimeMs: null, size: null };
  }
}

function resolveClaudeHomeAndPaths(options = {}) {
  const testIsolated = isTestIsolationActive(options);
  const explicitEnv = options.env || {};
  const configDirEnv = explicitEnv.CLAUDE_CONFIG_DIR || (!testIsolated ? process.env.CLAUDE_CONFIG_DIR : null);

  if (options.claudeSettingsPath) {
    const settingsPath = path.resolve(options.claudeSettingsPath);
    const homeDir = options.claudeHomeDir ? path.resolve(options.claudeHomeDir) : path.dirname(settingsPath);
    return {
      homeDir,
      settingsPath,
      credentialsPath: path.join(homeDir, '.credentials.json'),
      isolated: false
    };
  }
  if (options.claudeHomeDir) {
    const homeDir = path.resolve(options.claudeHomeDir);
    return {
      homeDir,
      settingsPath: path.join(homeDir, 'settings.json'),
      credentialsPath: path.join(homeDir, '.credentials.json'),
      isolated: false
    };
  }
  if (configDirEnv && typeof configDirEnv === 'string' && configDirEnv.trim()) {
    const homeDir = path.resolve(configDirEnv.trim());
    return {
      homeDir,
      settingsPath: path.join(homeDir, 'settings.json'),
      credentialsPath: path.join(homeDir, '.credentials.json'),
      isolated: false
    };
  }
  if (testIsolated) {
    return {
      homeDir: null,
      settingsPath: null,
      credentialsPath: null,
      isolated: true
    };
  }
  const homeDir = path.join(options.homedir || os.homedir(), '.claude');
  return {
    homeDir,
    settingsPath: path.join(homeDir, 'settings.json'),
    credentialsPath: path.join(homeDir, '.credentials.json'),
    isolated: false
  };
}

function inspectExternalClaudeConfig(options = {}) {
  const testIsolated = isTestIsolationActive(options);
  const { homeDir, settingsPath, credentialsPath, isolated } = resolveClaudeHomeAndPaths(options);
  const settingsInfo = readJsonSafe(settingsPath);
  const credInfo = readJsonSafe(credentialsPath);
  const settings = settingsInfo.data || {};
  const settingsEnv = (settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)) ? settings.env : {};

  // Under tests, ignore ambient OS ANTHROPIC_* / CLAUDE_* vars unless caller explicitly passed options.env or allowHostClaudeHome.
  const rawProcessEnv = options.env || (testIsolated ? {} : process.env);
  const mergedEnv = { ...settingsEnv, ...rawProcessEnv };

  const nonEmpty = v => typeof v === 'string' && v.trim().length > 0;
  const hasApiKey = nonEmpty(mergedEnv.ANTHROPIC_API_KEY);
  const hasAuthToken = nonEmpty(mergedEnv.ANTHROPIC_AUTH_TOKEN);
  const hasApiKeyHelper = nonEmpty(settings.apiKeyHelper);

  const creds = credInfo.data || {};
  const oauth = creds.claudeAiOauth;
  const hasOauthCredentials = Boolean(
    (oauth && typeof oauth === 'object' && (nonEmpty(oauth.accessToken) || nonEmpty(oauth.refreshToken)))
    || nonEmpty(creds.accessToken)
    || nonEmpty(creds.apiKey)
  );

  const configured = hasApiKey || hasAuthToken || hasApiKeyHelper || hasOauthCredentials;
  const providerHost = sanitizeProviderUrl(mergedEnv.ANTHROPIC_BASE_URL);
  const isThirdPartyProvider = Boolean(providerHost && !/^https?:\/\/api\.anthropic\.com(?:\/|$)/i.test(providerHost));

  const activeModel = [
    mergedEnv.ANTHROPIC_MODEL,
    mergedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL,
    mergedEnv.ANTHROPIC_DEFAULT_OPUS_MODEL,
    mergedEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    settings.model
  ].find(nonEmpty)?.trim() || null;

  const effortLevel = [
    mergedEnv.CLAUDE_CODE_EFFORT_LEVEL,
    settings.effortLevel
  ].find(nonEmpty)?.trim() || null;

  const hooksDetected = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
    ? Object.keys(settings.hooks).filter(Boolean)
    : [];

  const binary = resolveExternalClaudeBinary(options);
  const ready = Boolean(binary.ok && configured);
  const configFingerprint = buildConfigFingerprint({
    providerHost,
    activeModel,
    apiKey: nonEmpty(mergedEnv.ANTHROPIC_API_KEY) ? mergedEnv.ANTHROPIC_API_KEY.trim() : '',
    authToken: nonEmpty(mergedEnv.ANTHROPIC_AUTH_TOKEN) ? mergedEnv.ANTHROPIC_AUTH_TOKEN.trim() : '',
    apiKeyHelper: nonEmpty(settings.apiKeyHelper) ? settings.apiKeyHelper.trim() : '',
    hasOauthCredentials,
    settingsMtimeMs: settingsInfo.mtimeMs,
    settingsSize: settingsInfo.size,
    credMtimeMs: credInfo.mtimeMs,
    credSize: credInfo.size
  });

  return {
    ready,
    configured,
    has_api_key: hasApiKey,
    has_auth_token: hasAuthToken,
    has_api_key_helper: hasApiKeyHelper,
    has_oauth_credentials: hasOauthCredentials,
    provider_host: providerHost,
    is_third_party_provider: isThirdPartyProvider,
    active_model: activeModel,
    effort_level: effortLevel,
    hooks_detected: hooksDetected,
    settings_exists: settingsInfo.exists,
    credentials_exists: credInfo.exists,
    config_fingerprint: configFingerprint,
    home_dir: homeDir,
    settings_path: settingsPath,
    isolated_for_tests: isolated,
    binary
  };
}

function statSignature(filePath) {
  if (!filePath) return 'none';
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function clearExternalClaudeCache() {
  INSPECT_CACHE.clear();
}

function inspectExternalClaudeConfigCached(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(0, options.ttlMs) : 5000;
  if (ttlMs <= 0) return inspectExternalClaudeConfig(options);

  const testIsolated = isTestIsolationActive(options);
  const { settingsPath, credentialsPath } = resolveClaudeHomeAndPaths(options);
  const policyBin = options.policy?.external_claude?.binary || options.binary || options.claudeBin || '';
  const binTag = Array.isArray(policyBin) ? policyBin.join('|') : String(policyBin || '');
  const envObj = options.env || (testIsolated ? {} : process.env);
  const envTag = [
    testIsolated ? '1' : '0',
    String(envObj.CLAUDE_CONFIG_DIR || ''),
    String(envObj.CLAUDE_CLI_BIN || ''),
    String(envObj.APPDATA || ''),
    String(envObj.LOCALAPPDATA || ''),
    String(envObj.PATH || envObj.Path || ''),
    envObj.ANTHROPIC_API_KEY ? shortHash(envObj.ANTHROPIC_API_KEY) : '',
    envObj.ANTHROPIC_AUTH_TOKEN ? shortHash(envObj.ANTHROPIC_AUTH_TOKEN) : '',
    String(envObj.ANTHROPIC_BASE_URL || ''),
    String(envObj.ANTHROPIC_MODEL || ''),
    String(envObj.ANTHROPIC_DEFAULT_SONNET_MODEL || ''),
    String(envObj.ANTHROPIC_DEFAULT_OPUS_MODEL || ''),
    String(envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL || ''),
    String(envObj.CLAUDE_CODE_EFFORT_LEVEL || '')
  ].join('|');

  const key = `${settingsPath || ''}|${credentialsPath || ''}|${binTag}|${envTag}`;
  const sig = `${statSignature(settingsPath)}|${statSignature(credentialsPath)}`;
  const cached = INSPECT_CACHE.get(key);
  if (cached && cached.sig === sig && (nowMs - cached.atMs) < ttlMs) {
    return { ...cached.value, binary: { ...cached.value.binary } };
  }

  const fresh = inspectExternalClaudeConfig(options);
  if (INSPECT_CACHE.has(key)) INSPECT_CACHE.delete(key);
  while (INSPECT_CACHE.size >= MAX_INSPECT_CACHE_ENTRIES) {
    const oldest = INSPECT_CACHE.keys().next().value;
    INSPECT_CACHE.delete(oldest);
  }
  INSPECT_CACHE.set(key, { sig, atMs: nowMs, value: fresh });
  return fresh;
}

function normalizeExternalClaudeExecMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return EXEC_MODE_MAP.plan;
  }
  const key = String(raw).trim().toLowerCase();
  const mapped = EXEC_MODE_MAP[key];
  if (!mapped) {
    throw new Error(`Unsupported external Claude exec mode "${raw}"; expected plan, accept-edits, dont-ask, auto, or bypass`);
  }
  return mapped;
}

function splitShellSegments(commandLine) {
  const src = String(commandLine || '');
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote === "'") {
      current += ch;
      if (ch === "'" && src[i + 1] === "'") {
        current += "'";
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '`' || ch === '\\') {
        if (i + 1 < src.length) {
          current += ch + src[i + 1];
          i += 1;
          continue;
        }
      }
      current += ch;
      if (ch === '"' && src[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '`' && src[i + 1] === '\r' && src[i + 2] === '\n') {
      current += ' ';
      i += 2;
      continue;
    }
    if (ch === '`' && (src[i + 1] === '\n' || src[i + 1] === '\r')) {
      current += ' ';
      i += 1;
      continue;
    }
    if (ch === '`' && i + 1 < src.length) {
      current += ch + src[i + 1];
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === ';') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeShellSegment(segment) {
  const src = String(segment || '');
  const tokens = [];
  let raw = '';
  let text = '';
  let quoted = false;
  let hasToken = false;
  let quote = null;
  const flush = () => {
    if (!hasToken) return;
    tokens.push({ raw, text, quoted });
    raw = '';
    text = '';
    quoted = false;
    hasToken = false;
  };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote === "'") {
      raw += ch;
      if (ch === "'" && src[i + 1] === "'") {
        text += "'";
        raw += "'";
        i += 1;
      } else if (ch === "'") {
        quote = null;
      } else {
        text += ch;
      }
      continue;
    }
    if (quote === '"') {
      raw += ch;
      if ((ch === '\\' || ch === '`') && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\' || src[i + 1] === '`')) {
        text += src[i + 1];
        raw += src[i + 1];
        i += 1;
      } else if (ch === '"' && src[i + 1] === '"') {
        text += '"';
        raw += '"';
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        text += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    hasToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      raw += ch;
      continue;
    }
    if ((ch === '`' || ch === '\\') && i + 1 < src.length && /\s|"|'/.test(src[i + 1])) {
      raw += ch + src[i + 1];
      text += src[i + 1];
      i += 1;
      continue;
    }
    raw += ch;
    text += ch;
  }
  flush();
  return tokens;
}

function tokenBasename(tokenText) {
  return String(tokenText || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
}

function classifyModeBridgeSegment(tokens) {
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const base = tokenBasename(tokens[i].text);
    if (/^(?:Mode\.ps1|mode\.cjs)$/i.test(base)) {
      const subcmd = String(tokens[i + 1]?.text || '').trim().toLowerCase();
      if (['pool', 'pool-run', 'claude-run', 'claude-status', 'external-claude'].includes(subcmd)) {
        return { matched: true, subcmd, subcmdIdx: i + 1 };
      }
      return { matched: false };
    }
  }
  return { matched: false };
}

function isModeBridgeAllowedSegment(segment) {
  const tokens = tokenizeShellSegment(segment);
  return classifyModeBridgeSegment(tokens).matched;
}

function analyzeCommandSegments(cmd, projectPolicy = null) {
  const segments = splitShellSegments(cmd);
  let hasClaudeRun = false;
  let hasWrite = false;
  let hasReviewIntent = false;
  let hasNonReviewClaudeRun = false;
  const defaultExecRaw = projectPolicy?.external_claude?.default_exec_mode || 'plan';

  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg);
    if (!tokens.length) continue;
    const bridge = classifyModeBridgeSegment(tokens);
    if (bridge.matched) {
      if (bridge.subcmd !== 'claude-run') continue;
      hasClaudeRun = true;
      let lastExecMode = null;
      let promptFile = '';
      let promptText = '';
      for (let i = bridge.subcmdIdx + 1; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const lower = tok.text.toLowerCase();
        if (lower === '--exec-mode' && i + 1 < tokens.length) {
          lastExecMode = tokens[++i].text;
        } else if (lower.startsWith('--exec-mode=')) {
          lastExecMode = tok.text.slice('--exec-mode='.length);
        } else if (lower === '--prompt-file' && i + 1 < tokens.length) {
          promptFile = tokens[++i].text;
        } else if (lower.startsWith('--prompt-file=')) {
          promptFile = tok.text.slice('--prompt-file='.length);
        } else if (lower === '--prompt' && i + 1 < tokens.length) {
          promptText = tokens[++i].text;
        } else if (lower.startsWith('--prompt=')) {
          promptText = tok.text.slice('--prompt='.length);
        }
      }
      let modeInfo = null;
      try {
        modeInfo = normalizeExternalClaudeExecMode(lastExecMode ?? defaultExecRaw);
      } catch {
        hasWrite = true;
        hasNonReviewClaudeRun = true;
        continue;
      }
      if (!modeInfo.read_only) {
        hasWrite = true;
        hasNonReviewClaudeRun = true;
      } else if (REVIEW_PACKET_PATH_RE.test(promptFile) || REVIEW_PROMPT_RE.test(promptText) || REVIEW_PROMPT_RE.test(promptFile)) {
        hasReviewIntent = true;
      } else {
        hasNonReviewClaudeRun = true;
      }
      continue;
    }

    // Also inspect direct bare `claude` CLI calls so write flags cannot bypass agy-guard/diff-review-guard.
    let claudeIdx = -1;
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i].text;
      if (t === '&' || t === 'call') continue;
      if (/^(?:pwsh(?:\.exe)?|powershell(?:\.exe)?|cmd(?:\.exe)?|env)$/i.test(tokenBasename(t))) continue;
      if (t.startsWith('-')) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
      if (BARE_CLAUDE_EXE_RE.test(tokenBasename(t))) {
        claudeIdx = i;
      }
      break;
    }
    if (claudeIdx < 0) continue;

    let lastPermMode = null;
    let hasDangerously = false;
    let hasWriteAllowedTools = false;
    for (let i = claudeIdx + 1; i < tokens.length; i += 1) {
      const lower = tokens[i].text.toLowerCase();
      if ((lower === '--permission-mode' || lower === '--mode') && i + 1 < tokens.length) {
        lastPermMode = tokens[++i].text;
      } else if (lower.startsWith('--permission-mode=')) {
        lastPermMode = tokens[i].text.slice('--permission-mode='.length);
      } else if (lower.startsWith('--mode=')) {
        lastPermMode = tokens[i].text.slice('--mode='.length);
      } else if (lower === '--dangerously-skip-permissions') {
        hasDangerously = true;
      } else if ((lower === '--allowedtools' || lower === '--allowed-tools') && i + 1 < tokens.length) {
        if (WRITE_TOOL_NAME_RE.test(tokens[++i].text)) hasWriteAllowedTools = true;
      } else if (lower.startsWith('--allowedtools=') || lower.startsWith('--allowed-tools=')) {
        const val = tokens[i].text.slice(tokens[i].text.indexOf('=') + 1);
        if (WRITE_TOOL_NAME_RE.test(val)) hasWriteAllowedTools = true;
      }
    }
    const permWrite = lastPermMode !== null && lastPermMode.trim().toLowerCase() !== 'plan';
    if (hasDangerously || permWrite || hasWriteAllowedTools) {
      hasWrite = true;
    }
  }

  return { hasClaudeRun, hasWrite, hasReviewIntent, hasNonReviewClaudeRun };
}

function isExternalClaudeCommand(cmd) {
  return splitShellSegments(cmd).some(seg => isModeBridgeAllowedSegment(seg));
}

function isExternalClaudeWriteCommand(toolName, args = {}, projectPolicy = null) {
  if (!/(?:^|[_/.:-])run_command$/i.test(toolName || '')) return false;
  const cmd = String(args?.CommandLine || args?.commandLine || args?.command || '');
  return analyzeCommandSegments(cmd, projectPolicy).hasWrite;
}

function isExternalClaudeReadOnlyReviewCommand(toolName, args = {}, projectPolicy = null) {
  if (!/(?:^|[_/.:-])run_command$/i.test(toolName || '')) return false;
  const cmd = String(args?.CommandLine || args?.commandLine || args?.command || '');
  const info = analyzeCommandSegments(cmd, projectPolicy);
  return Boolean(info.hasClaudeRun && !info.hasWrite && info.hasReviewIntent);
}

function escapeRegExpLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactSecretLikeText(text, extraSecrets = []) {
  let out = String(text || '')
    .replace(/\b(?:sk-ant-|sk-|cr_|AIza)[A-Za-z0-9._-]{8,}\b/g, '<REDACTED_KEY>')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer <REDACTED_TOKEN>')
    .replace(/(["']?)\b(ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|x-api-key|Authorization)\b\1\s*([:=])\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;}\r\n]+))/gi, '$1$2$1$3<REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '<REDACTED_JWT>');
  for (const secret of extraSecrets || []) {
    if (typeof secret === 'string' && secret.trim().length >= 8) {
      out = out.replace(new RegExp(escapeRegExpLiteral(secret.trim()), 'g'), '<REDACTED>');
    }
  }
  return out;
}

function normalizeParsedDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const modelUsage = (doc.modelUsage && typeof doc.modelUsage === 'object' && !Array.isArray(doc.modelUsage))
    ? doc.modelUsage
    : null;
  const modelKeys = modelUsage ? Object.keys(modelUsage).filter(Boolean) : [];
  return {
    type: typeof doc.type === 'string' ? doc.type : null,
    subtype: typeof doc.subtype === 'string' ? doc.subtype : null,
    is_error: Boolean(doc.is_error),
    result: typeof doc.result === 'string'
      ? doc.result
      : (doc.result !== undefined && doc.result !== null ? String(doc.result) : ''),
    session_id: typeof doc.session_id === 'string' && doc.session_id.trim() ? doc.session_id.trim() : null,
    duration_ms: Number.isFinite(doc.duration_ms) ? doc.duration_ms : null,
    num_turns: Number.isFinite(doc.num_turns) ? doc.num_turns : null,
    total_cost_usd: Number.isFinite(doc.total_cost_usd) ? doc.total_cost_usd : null,
    usage: doc.usage && typeof doc.usage === 'object' && !Array.isArray(doc.usage) ? doc.usage : null,
    model: modelKeys[0] || (typeof doc.model === 'string' ? doc.model : null),
    model_usage_keys: modelKeys
  };
}

function parseExternalClaudeJsonOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;

  try {
    const whole = JSON.parse(trimmed);
    if (Array.isArray(whole)) {
      for (let i = whole.length - 1; i >= 0; i--) {
        const item = whole[i];
        if (item && typeof item === 'object' && (item.type === 'result' || Object.hasOwn(item, 'result') || Object.hasOwn(item, 'session_id'))) {
          return normalizeParsedDoc(item);
        }
      }
      for (let i = whole.length - 1; i >= 0; i--) {
        const norm = normalizeParsedDoc(whole[i]);
        if (norm) return norm;
      }
      return null;
    }
    const norm = normalizeParsedDoc(whole);
    if (norm) return norm;
  } catch {}

  const lines = trimmed.split(/\r?\n/);
  let fallback = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || (!line.startsWith('{') && !line.startsWith('['))) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (obj.type === 'result' || Object.hasOwn(obj, 'result')) {
          return normalizeParsedDoc(obj);
        }
        if (!fallback) fallback = normalizeParsedDoc(obj);
      }
    } catch {}
  }
  return fallback;
}

function killProcessTree(child) {
  if (!child) return;
  if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000
      });
    } catch {}
  }
  try { child.kill(); } catch {}
}

function collectRuntimeSecrets(options = {}) {
  const secrets = [];
  const collectFromObj = obj => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      if (/(?:API_?KEY|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN|SECRET|PASSWORD)/i.test(k) && typeof v === 'string' && v.trim().length >= 8) {
        secrets.push(v.trim());
      }
    }
  };
  collectFromObj(options.env);
  if (!isTestIsolationActive(options)) collectFromObj(process.env);
  try {
    const { settingsPath, credentialsPath } = resolveClaudeHomeAndPaths(options);
    const s = readJsonSafe(settingsPath).data;
    if (s?.env) collectFromObj(s.env);
    const c = readJsonSafe(credentialsPath).data;
    if (c?.claudeAiOauth) collectFromObj(c.claudeAiOauth);
    collectFromObj(c);
  } catch {}
  return [...new Set(secrets)];
}

function buildIsolatedSpawnEnv(options = {}, testIsolated = false) {
  const shouldStripAmbient = Boolean(options.env || testIsolated);
  const base = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (shouldStripAmbient && /^(?:ANTHROPIC_|CLAUDE_)/i.test(k)) continue;
    base[k] = v;
  }
  if (options.env && typeof options.env === 'object') {
    for (const [k, v] of Object.entries(options.env)) {
      if (v === undefined || v === null) delete base[k];
      else base[k] = String(v);
    }
  }
  if (options.claudeHomeDir) {
    base.CLAUDE_CONFIG_DIR = path.resolve(options.claudeHomeDir);
  } else if (options.claudeSettingsPath && !base.CLAUDE_CONFIG_DIR) {
    base.CLAUDE_CONFIG_DIR = path.dirname(path.resolve(options.claudeSettingsPath));
  }
  return base;
}

const HEALTH_STALE_LOCK_MS = 10000;
const HEALTH_FAILURE_DECAY_MS = 3600000;
const RATE_LIMIT_ESCALATION_SECONDS = Object.freeze([300, 600, 900, 1800]);
const MAX_RATE_LIMIT_COOLDOWN_SECONDS = 1800;
const MIN_RETRY_AFTER_SECONDS = 10;
const MAX_RETRY_AFTER_SECONDS = 600;

const HTTP_STATUS_CONTEXT_RE = /(?:^|[\s(\[{,:])(?:api\s+error|http(?:\/\d+(?:\.\d+)?)?|status(?:\s*_?\s*code)?|error(?:\s*_?\s*code)?|response(?:\s*status)?|returned(?:\s+http)?|failed\s+with(?:\s+status)?|code)\s*[:=\s(\[]+\s*(400|401|402|403|404|408|429|500|502|503|504|520|522|524)\b(?![.\-]\d)/gi;
const HTTP_STATUS_PHRASE_RE = /(?:^|[\r\n]\s*|\[\s*|"status"\s*:\s*)(400|401|402|403|404|408|429|500|502|503|504|520|522|524)\b(?![.\-]\d)(?:\s*(?:bad request|unauthorized|payment required|forbidden|not found|request timeout|too many requests|rate limit|internal server error|bad gateway|service unavailable|gateway timeout|cloudflare|\]|\}|$|:))/gi;

const HARD_BLOCK_TEXT_RE = /(?:insufficient[_\s-]*(?:balance|quota|credits?)|credit\s+balance(?:\s+is\s+(?:too\s+low|insufficient))?|balance\s+(?:is\s+)?(?:insufficient|too\s+low)|payment\s+required|billing(?:[_\s-]*(?:error|disabled|inactive|required|limit|hard_limit))|account\s*(?:suspended|disabled|deactivated)|(?:api[_\s-]?key|key|token)\s*(?:revoked|expired|invalid)|invalid[_\s-]*(?:api[_\s-]?key|x-api-key|auth[_\s-]?token|credentials?)|authentication[_\s-]*(?:error|failed)|\bunauthorized\b|欠费|余额不足|额度已用尽|账户已停用|账户被冻结|密钥无效|未授权)/i;
const FORBIDDEN_AUTH_CUE_RE = /(?:account|billing|balance|credit|suspended|revoked|disabled|invalid|api[_\s-]?key|token|auth|欠费|余额|停用|冻结|禁用|密钥)/i;
const RATE_LIMIT_TEXT_RE = /(?:rate[_\s-]?limit(?:_error)?|too\s+many\s+requests|\b(?:rpm|tpm)\s*limit|throttl(?:ed|ing)|concurrency\s+limit|请求过于频繁|触发限流|并发超限)/i;
const TRANSIENT_NETWORK_TEXT_RE = /(?:\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EPIPE)\b|socket\s+hang\s+up|network\s+error|fetch\s+failed|overloaded(?:_error)?|service\s+unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|request\s+timeout|upstream\s+connect\s+error|connection\s+(?:reset|refused)|timed\s+out)/i;

function defaultExternalClaudeHealthPath(policyPath, scope = null) {
  if (typeof policyPath === 'string' && policyPath.trim()) {
    return path.join(path.dirname(path.resolve(policyPath.trim())), 'external-claude-health.json');
  }
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  if (typeof dataRoot === 'string' && dataRoot.trim()) {
    return path.join(path.resolve(dataRoot.trim()), 'external-claude-health.json');
  }
  return null;
}

function healthProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function saveHealthAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 10)}`;
  const body = JSON.stringify(data, null, 2);
  let renamed = false;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        renamed = true;
        break;
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) || attempt === 3) throw err;
        sleepSyncMs(12 * (attempt + 1));
      }
    }
  } finally {
    if (!renamed) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

function withHealthFileLock(filePath, fn, timeoutMs = 3000) {
  if (!filePath) return fn();
  const lockFile = `${filePath}.lock`;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token: lockToken }), 'utf8'); }
      finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
        throw error;
      }
      if (error?.code === 'EEXIST') {
        let removedStale = false;
        try {
          const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          const stale = (info?.pid && !healthProcessAlive(info.pid)) || (Number.isFinite(info?.at) && Date.now() - info.at > HEALTH_STALE_LOCK_MS);
          if (stale) {
            try { fs.unlinkSync(lockFile); removedStale = true; } catch {}
          }
        } catch {
          try {
            const st = fs.statSync(lockFile);
            if (Date.now() - st.mtimeMs > HEALTH_STALE_LOCK_MS) {
              try { fs.unlinkSync(lockFile); removedStale = true; } catch {}
            }
          } catch {}
        }
        if (removedStale && Date.now() < deadline) continue;
      }
      if (Date.now() >= deadline) break;
      sleepSyncMs(10);
    }
  }
  if (!acquired) {
    throw new Error(`Timed out acquiring external Claude health lock: ${lockFile}`);
  }
  try {
    return fn();
  } finally {
    try {
      const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (info?.token === lockToken) {
        fs.unlinkSync(lockFile);
      }
    } catch {}
  }
}

function defaultHealthDoc(configInfo = null) {
  return {
    schema: 1,
    status: 'healthy',
    kind: null,
    reason: null,
    cooldown_until: null,
    rate_limit_cooldown_until: null,
    consecutive_network_failures: 0,
    consecutive_rate_limits: 0,
    consecutive_403: 0,
    config_fingerprint: configInfo?.config_fingerprint || null,
    provider_host: configInfo?.provider_host || null,
    active_model: configInfo?.active_model || null,
    last_success_at: null,
    last_failure_at: null,
    last_error_at: null,
    last_error_category: null,
    last_error_excerpt: null,
    auto_unblocked_at: null,
    auto_unblocked_reason: null,
    reset_at: null,
    reset_reason: null,
    updated_at: null
  };
}

function loadHealthDocSafe(filePath, configInfo = null) {
  const base = defaultHealthDoc(configInfo);
  if (!filePath || !isRegularFile(filePath)) return base;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
    const status = ['healthy', 'cooldown', 'blocked'].includes(raw.status) ? raw.status : 'healthy';
    return {
      ...base,
      status,
      kind: typeof raw.kind === 'string' ? raw.kind : null,
      reason: typeof raw.reason === 'string' ? raw.reason : null,
      cooldown_until: typeof raw.cooldown_until === 'string' ? raw.cooldown_until : null,
      rate_limit_cooldown_until: typeof raw.rate_limit_cooldown_until === 'string' ? raw.rate_limit_cooldown_until : null,
      consecutive_network_failures: Number.isInteger(raw.consecutive_network_failures) && raw.consecutive_network_failures >= 0 ? raw.consecutive_network_failures : 0,
      consecutive_rate_limits: Number.isInteger(raw.consecutive_rate_limits) && raw.consecutive_rate_limits >= 0 ? raw.consecutive_rate_limits : 0,
      consecutive_403: Number.isInteger(raw.consecutive_403) && raw.consecutive_403 >= 0 ? raw.consecutive_403 : 0,
      config_fingerprint: typeof raw.config_fingerprint === 'string' ? raw.config_fingerprint : null,
      provider_host: typeof raw.provider_host === 'string' ? raw.provider_host : null,
      active_model: typeof raw.active_model === 'string' ? raw.active_model : null,
      last_success_at: typeof raw.last_success_at === 'string' ? raw.last_success_at : null,
      last_failure_at: typeof raw.last_failure_at === 'string' ? raw.last_failure_at : null,
      last_error_at: typeof raw.last_error_at === 'string' ? raw.last_error_at : null,
      last_error_category: typeof raw.last_error_category === 'string' ? raw.last_error_category : null,
      last_error_excerpt: typeof raw.last_error_excerpt === 'string' ? raw.last_error_excerpt : null,
      auto_unblocked_at: typeof raw.auto_unblocked_at === 'string' ? raw.auto_unblocked_at : null,
      auto_unblocked_reason: typeof raw.auto_unblocked_reason === 'string' ? raw.auto_unblocked_reason : null,
      reset_at: typeof raw.reset_at === 'string' ? raw.reset_at : null,
      reset_reason: typeof raw.reset_reason === 'string' ? raw.reset_reason : null,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null
    };
  } catch {
    return base;
  }
}

function extractHttpStatusCodes(text) {
  const codes = new Set();
  const src = String(text || '');
  if (!src) return codes;
  for (const re of [HTTP_STATUS_CONTEXT_RE, HTTP_STATUS_PHRASE_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m[1]) codes.add(m[1]);
    }
  }
  return codes;
}

function extractRetryAfterSeconds(text) {
  const src = String(text || '');
  if (!src) return null;
  let m = src.match(/retry[-_ ]?after\s*[:=\s]+\s*(\d+)\b/i);
  if (m) {
    const raw = Number(m[1]);
    if (Number.isFinite(raw) && raw > 0) {
      return Math.max(MIN_RETRY_AFTER_SECONDS, Math.min(MAX_RETRY_AFTER_SECONDS, Math.round(raw)));
    }
  }
  m = src.match(/retry(?:\s+again)?\s+in\s+(\d+)\s*(?:(m(?:in(?:utes?)?)?)|(s(?:ec(?:onds?)?)?))\b/i);
  if (m) {
    const raw = Number(m[1]) * (m[2] ? 60 : 1);
    if (Number.isFinite(raw) && raw > 0) {
      return Math.max(MIN_RETRY_AFTER_SECONDS, Math.min(MAX_RETRY_AFTER_SECONDS, Math.round(raw)));
    }
  }
  return null;
}

function makeShortExcerpt(text, extraSecrets = []) {
  return redactSecretLikeText(String(text || '').replace(/\s+/g, ' ').trim(), extraSecrets).slice(0, 240) || null;
}

function classifyExternalClaudeFailure(outcome = {}, extraSecrets = []) {
  if (outcome?.ok === true) {
    return { category: 'ok', kind: null, reason: null, retry_after_seconds: null };
  }
  const rawText = [outcome.error, outcome.response, outcome.stderr_excerpt, outcome.stderr].filter(Boolean).join('\n');
  const codes = extractHttpStatusCodes(rawText);
  const excerpt = makeShortExcerpt(rawText, extraSecrets) || outcome.kind || 'unknown_error';

  const is401 = codes.has('401');
  const is402 = codes.has('402');
  const is403 = codes.has('403') || /\bforbidden\b/i.test(rawText);
  const is429 = codes.has('429') || RATE_LIMIT_TEXT_RE.test(rawText);

  if (is401 || is402 || HARD_BLOCK_TEXT_RE.test(rawText) || (is403 && FORBIDDEN_AUTH_CUE_RE.test(rawText))) {
    const tag = is401 ? 'HTTP 401' : (is402 ? 'HTTP 402' : (is403 ? 'HTTP 403 鉴权/账户受限' : '账务或鉴权异常'));
    return {
      category: 'hard_block',
      kind: 'hard_block',
      reason: `${tag}：${excerpt.slice(0, 140)}`,
      retry_after_seconds: null
    };
  }

  if (is429) {
    const retryAfter = extractRetryAfterSeconds(rawText);
    return {
      category: 'rate_limit',
      kind: 'rate_limit',
      reason: `触发上游限流（429）：${excerpt.slice(0, 140)}`,
      retry_after_seconds: retryAfter
    };
  }

  if (is403) {
    return {
      category: 'forbidden_403',
      kind: 'forbidden_403',
      reason: `HTTP 403 拒绝访问：${excerpt.slice(0, 140)}`,
      retry_after_seconds: null
    };
  }

  const transientHttp = ['408', '500', '502', '503', '504', '520', '522', '524'].find(c => codes.has(c));
  if (outcome?.timed_out === true || outcome?.kind === 'timeout' || transientHttp || TRANSIENT_NETWORK_TEXT_RE.test(rawText)) {
    const label = outcome?.timed_out || outcome?.kind === 'timeout'
      ? '请求超时'
      : (transientHttp ? `HTTP ${transientHttp}` : '网络连接/过载异常');
    return {
      category: 'transient_network',
      kind: 'transient_network',
      reason: `${label}：${excerpt.slice(0, 140)}`,
      retry_after_seconds: null
    };
  }

  return {
    category: 'client_error',
    kind: 'client_error',
    reason: `请求参数或本地执行错误：${excerpt.slice(0, 140)}`,
    retry_after_seconds: null
  };
}

function toPublicHealthView(doc, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const base = doc || defaultHealthDoc();
  const status = options.status ?? base.status ?? 'healthy';
  const available = options.available !== undefined ? options.available : status === 'healthy';
  const cooldownUntil = options.cooldown_until !== undefined ? options.cooldown_until : (status === 'cooldown' ? base.cooldown_until : null);
  let remainingSeconds = options.remaining_seconds !== undefined ? options.remaining_seconds : 0;
  if (status === 'cooldown' && options.remaining_seconds === undefined) {
    const untilMs = cooldownUntil ? Date.parse(cooldownUntil) : NaN;
    remainingSeconds = Number.isFinite(untilMs) && untilMs > nowMs ? Math.max(1, Math.ceil((untilMs - nowMs) / 1000)) : 0;
  } else if (status === 'blocked' && options.remaining_seconds === undefined) {
    remainingSeconds = null;
  }

  return {
    schema: 1,
    status,
    available,
    kind: options.kind !== undefined ? options.kind : (status === 'healthy' ? null : (base.kind || null)),
    reason: options.reason !== undefined ? options.reason : (status === 'healthy' ? null : (base.reason || null)),
    cooldown_until: status === 'cooldown' ? cooldownUntil : null,
    remaining_seconds: remainingSeconds,
    cooldown_expired: Boolean(options.cooldown_expired),
    consecutive_network_failures: base.consecutive_network_failures || 0,
    consecutive_rate_limits: base.consecutive_rate_limits || 0,
    consecutive_403: base.consecutive_403 || 0,
    config_fingerprint: base.config_fingerprint || null,
    provider_host: base.provider_host || null,
    active_model: base.active_model || null,
    last_success_at: base.last_success_at || null,
    last_failure_at: base.last_failure_at || null,
    last_error_at: base.last_error_at || null,
    last_error_category: base.last_error_category || null,
    last_error_excerpt: base.last_error_excerpt || null,
    auto_unblocked: Boolean(options.auto_unblocked),
    auto_unblocked_reason: options.auto_unblocked_reason !== undefined ? options.auto_unblocked_reason : null,
    auto_unblocked_at: base.auto_unblocked_at || null,
    reset_at: base.reset_at || null,
    reset_reason: base.reset_reason || null,
    updated_at: base.updated_at || null,
    ...(options.recorded !== undefined ? { recorded: Boolean(options.recorded) } : {}),
    ...(options.category !== undefined ? { category: options.category } : {})
  };
}

function applyStaleStreakDecay(doc, nowMs) {
  if (doc.status === 'blocked') return;
  const untilMs = doc.cooldown_until ? Date.parse(doc.cooldown_until) : NaN;
  const cooldownActive = doc.status === 'cooldown' && Number.isFinite(untilMs) && untilMs > nowMs;
  if (cooldownActive) return;
  const lastFailMs = doc.last_failure_at ? Date.parse(doc.last_failure_at) : NaN;
  const cooldownLongExpired = Number.isFinite(untilMs) && untilMs <= nowMs && (nowMs - untilMs > HEALTH_FAILURE_DECAY_MS);
  const staleWithoutCooldown = doc.status === 'healthy' && Number.isFinite(lastFailMs) && (nowMs - lastFailMs > HEALTH_FAILURE_DECAY_MS);
  if (cooldownLongExpired || staleWithoutCooldown) {
    doc.consecutive_network_failures = 0;
    doc.consecutive_rate_limits = 0;
    doc.consecutive_403 = 0;
  }
}

function evaluateExternalClaudeHealth(healthFile, configInfo = null, extCfg = null, nowMs = Date.now()) {
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!healthFile || !isRegularFile(healthFile)) {
    return toPublicHealthView(defaultHealthDoc(configInfo), { nowMs: effectiveNow });
  }

  let doc = loadHealthDocSafe(healthFile, configInfo);
  const curFp = configInfo?.config_fingerprint || null;
  const docFp = doc.config_fingerprint || null;
  const configChanged = Boolean(curFp && docFp && curFp !== docFp);

  if (configChanged) {
    let resetView = null;
    try {
      resetView = withHealthFileLock(healthFile, () => {
        const latest = loadHealthDocSafe(healthFile, configInfo);
        const latestChanged = Boolean(curFp && latest.config_fingerprint && curFp !== latest.config_fingerprint);
        if (!latestChanged) return null;
        const latestWasConstrained = latest.status === 'blocked' || latest.status === 'cooldown';
        const nowIso = new Date(effectiveNow).toISOString();
        const next = {
          ...latest,
          status: 'healthy',
          kind: null,
          reason: null,
          cooldown_until: null,
          rate_limit_cooldown_until: null,
          consecutive_network_failures: 0,
          consecutive_rate_limits: 0,
          consecutive_403: 0,
          last_error_category: null,
          last_error_excerpt: null,
          last_failure_at: null,
          last_error_at: null,
          config_fingerprint: curFp,
          provider_host: configInfo?.provider_host ?? null,
          active_model: configInfo?.active_model ?? null,
          ...(latestWasConstrained ? {
            auto_unblocked_at: nowIso,
            auto_unblocked_reason: 'config_changed'
          } : {}),
          updated_at: nowIso
        };
        saveHealthAtomic(healthFile, next);
        return toPublicHealthView(next, {
          nowMs: effectiveNow,
          auto_unblocked: latestWasConstrained,
          auto_unblocked_reason: latestWasConstrained ? 'config_changed' : null
        });
      });
    } catch {}
    if (resetView) return resetView;
    doc = loadHealthDocSafe(healthFile, configInfo);
  }

  if (doc.status === 'cooldown') {
    const untilMs = doc.cooldown_until ? Date.parse(doc.cooldown_until) : NaN;
    if (Number.isFinite(untilMs) && untilMs > effectiveNow) {
      return toPublicHealthView(doc, {
        nowMs: effectiveNow,
        status: 'cooldown',
        available: false,
        cooldown_until: new Date(untilMs).toISOString(),
        remaining_seconds: Math.max(1, Math.ceil((untilMs - effectiveNow) / 1000))
      });
    }
    return toPublicHealthView(doc, {
      nowMs: effectiveNow,
      status: 'healthy',
      available: true,
      kind: null,
      reason: null,
      cooldown_until: null,
      remaining_seconds: 0,
      cooldown_expired: true
    });
  }

  if (doc.status === 'blocked') {
    return toPublicHealthView(doc, {
      nowMs: effectiveNow,
      status: 'blocked',
      available: false,
      remaining_seconds: null
    });
  }

  return toPublicHealthView(doc, {
    nowMs: effectiveNow,
    status: 'healthy',
    available: true,
    remaining_seconds: 0
  });
}

function recordExternalClaudeOutcome(healthFile, outcome, configInfo = null, extCfg = null, nowMs = Date.now(), extraSecrets = []) {
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cfg = { ...DEFAULT_EXTERNAL_CLAUDE, ...(extCfg || {}) };
  const classified = classifyExternalClaudeFailure(outcome, extraSecrets);

  if (!healthFile) {
    return toPublicHealthView(defaultHealthDoc(configInfo), {
      nowMs: effectiveNow,
      recorded: false,
      category: classified.category
    });
  }

  return withHealthFileLock(healthFile, () => {
    const nowIso = new Date(effectiveNow).toISOString();
    const next = loadHealthDocSafe(healthFile, configInfo);
    const curFp = configInfo?.config_fingerprint || null;

    if (curFp && next.config_fingerprint && curFp !== next.config_fingerprint) {
      next.consecutive_network_failures = 0;
      next.consecutive_rate_limits = 0;
      next.consecutive_403 = 0;
      next.rate_limit_cooldown_until = null;
      if (next.status === 'blocked' || next.status === 'cooldown') {
        next.status = 'healthy';
        next.kind = null;
        next.reason = null;
        next.cooldown_until = null;
        next.auto_unblocked_at = nowIso;
        next.auto_unblocked_reason = 'config_changed';
      }
    }

    if (curFp) next.config_fingerprint = curFp;
    if (configInfo?.provider_host !== undefined) next.provider_host = configInfo.provider_host || null;
    if (configInfo?.active_model !== undefined) next.active_model = configInfo.active_model || null;

    const prevUntilMs = next.cooldown_until ? Date.parse(next.cooldown_until) : NaN;
    const prevCooldownActive = next.status === 'cooldown' && Number.isFinite(prevUntilMs) && prevUntilMs > effectiveNow;
    const prevKind = next.kind;
    const prevRlUntilMs = next.rate_limit_cooldown_until ? Date.parse(next.rate_limit_cooldown_until) : NaN;
    applyStaleStreakDecay(next, effectiveNow);

    if (next.status === 'cooldown' && !prevCooldownActive) {
      next.status = 'healthy';
      next.kind = null;
      next.reason = null;
      next.cooldown_until = null;
      next.rate_limit_cooldown_until = null;
    }

    const excerpt = classified.category === 'ok'
      ? null
      : makeShortExcerpt([outcome?.error, outcome?.response, outcome?.stderr_excerpt, outcome?.stderr].filter(Boolean).join(' '), extraSecrets);

    if (classified.category === 'ok') {
      next.status = 'healthy';
      next.kind = null;
      next.reason = null;
      next.cooldown_until = null;
      next.rate_limit_cooldown_until = null;
      next.consecutive_network_failures = 0;
      next.consecutive_rate_limits = 0;
      next.consecutive_403 = 0;
      next.last_success_at = nowIso;
    } else if (classified.category === 'client_error') {
      next.last_error_at = nowIso;
      next.last_error_category = 'client_error';
      next.last_error_excerpt = excerpt;
    } else if (classified.category === 'hard_block') {
      next.status = 'blocked';
      next.kind = 'hard_block';
      next.reason = classified.reason;
      next.cooldown_until = null;
      next.rate_limit_cooldown_until = null;
      next.last_failure_at = nowIso;
      next.last_error_at = nowIso;
      next.last_error_category = 'hard_block';
      next.last_error_excerpt = excerpt;
    } else if (classified.category === 'forbidden_403') {
      next.consecutive_403 += 1;
      next.last_failure_at = nowIso;
      next.last_error_at = nowIso;
      next.last_error_category = 'forbidden_403';
      next.last_error_excerpt = excerpt;
      const threshold = Number.isInteger(cfg.forbidden_block_threshold) && cfg.forbidden_block_threshold >= 1 ? cfg.forbidden_block_threshold : 2;
      if (next.consecutive_403 >= threshold) {
        next.status = 'blocked';
        next.kind = 'forbidden_403';
        next.cooldown_until = null;
        next.rate_limit_cooldown_until = null;
        next.reason = `连续 ${next.consecutive_403} 次 HTTP 403，已自动屏蔽：${excerpt || 'Forbidden'}`;
      } else if (next.status !== 'blocked') {
        const waitSec = Number.isInteger(cfg.rate_limit_initial_seconds) && cfg.rate_limit_initial_seconds >= 10 ? cfg.rate_limit_initial_seconds : 60;
        const candidateMs = effectiveNow + waitSec * 1000;
        const targetMs = Math.max(prevCooldownActive ? prevUntilMs : 0, candidateMs);
        next.status = 'cooldown';
        next.cooldown_until = new Date(targetMs).toISOString();
        if (!prevCooldownActive || candidateMs >= prevUntilMs) {
          next.kind = 'forbidden_403';
          next.reason = `HTTP 403（${next.consecutive_403}/${threshold}），短冷却 ${waitSec}s 后可重试；连续达 ${threshold} 次将自动屏蔽。`;
        }
      }
    } else if (classified.category === 'transient_network') {
      next.consecutive_network_failures += 1;
      next.last_failure_at = nowIso;
      next.last_error_at = nowIso;
      next.last_error_category = 'transient_network';
      next.last_error_excerpt = excerpt;
      const threshold = Number.isInteger(cfg.network_cooldown_threshold) && cfg.network_cooldown_threshold >= 1 ? cfg.network_cooldown_threshold : 2;
      const cooldownMins = Number.isInteger(cfg.network_cooldown_minutes) && cfg.network_cooldown_minutes >= 1 ? cfg.network_cooldown_minutes : 10;
      if (next.consecutive_network_failures >= threshold && next.status !== 'blocked') {
        const candidateMs = effectiveNow + cooldownMins * 60000;
        const targetMs = Math.max(prevCooldownActive ? prevUntilMs : 0, candidateMs);
        next.status = 'cooldown';
        next.cooldown_until = new Date(targetMs).toISOString();
        if (!prevCooldownActive || candidateMs >= prevUntilMs) {
          next.kind = 'transient_network';
          next.reason = `连续 ${next.consecutive_network_failures} 次瞬时网络/5xx/超时，已自动冷却 ${cooldownMins} 分钟：${excerpt || 'network error'}`;
        }
      }
    } else if (classified.category === 'rate_limit') {
      next.last_failure_at = nowIso;
      next.last_error_at = nowIso;
      next.last_error_category = 'rate_limit';
      next.last_error_excerpt = excerpt;
      if (next.status !== 'blocked') {
        const initialSec = Number.isInteger(cfg.rate_limit_initial_seconds) && cfg.rate_limit_initial_seconds >= 10 ? cfg.rate_limit_initial_seconds : 60;
        const escalateAt = Number.isInteger(cfg.rate_limit_escalation_threshold) && cfg.rate_limit_escalation_threshold >= 2 ? cfg.rate_limit_escalation_threshold : 3;
        const inActiveRateLimitWave = (prevCooldownActive && prevKind === 'rate_limit') || (Number.isFinite(prevRlUntilMs) && prevRlUntilMs > effectiveNow);
        if (inActiveRateLimitWave) {
          if (classified.retry_after_seconds) {
            const retryMs = effectiveNow + classified.retry_after_seconds * 1000;
            const targetMs = Math.max(prevCooldownActive ? prevUntilMs : 0, Number.isFinite(prevRlUntilMs) ? prevRlUntilMs : 0, retryMs);
            next.status = 'cooldown';
            next.cooldown_until = new Date(targetMs).toISOString();
            next.rate_limit_cooldown_until = new Date(Math.max(Number.isFinite(prevRlUntilMs) ? prevRlUntilMs : 0, retryMs)).toISOString();
          }
        } else {
          next.consecutive_rate_limits += 1;
          let waitSec;
          if (next.consecutive_rate_limits < escalateAt) {
            waitSec = initialSec * Math.pow(2, next.consecutive_rate_limits - 1);
          } else {
            const prevWaveFloor = escalateAt > 2 ? initialSec * Math.pow(2, escalateAt - 2) : initialSec;
            const idx = Math.min(RATE_LIMIT_ESCALATION_SECONDS.length - 1, next.consecutive_rate_limits - escalateAt);
            waitSec = Math.max(initialSec, prevWaveFloor, RATE_LIMIT_ESCALATION_SECONDS[idx]);
          }
          if (classified.retry_after_seconds) {
            waitSec = Math.max(waitSec, classified.retry_after_seconds);
          }
          waitSec = Math.min(MAX_RATE_LIMIT_COOLDOWN_SECONDS, Math.max(10, Math.round(waitSec)));
          const candidateMs = effectiveNow + waitSec * 1000;
          const targetMs = Math.max(prevCooldownActive ? prevUntilMs : 0, candidateMs);
          next.status = 'cooldown';
          next.cooldown_until = new Date(targetMs).toISOString();
          next.rate_limit_cooldown_until = new Date(candidateMs).toISOString();
          if (!prevCooldownActive || candidateMs >= prevUntilMs) {
            next.kind = 'rate_limit';
            next.reason = `触发 429 限流（第 ${next.consecutive_rate_limits} 波），退避冷却 ${waitSec}s：${excerpt || 'rate limit'}`;
          }
        }
      }
    }

    next.updated_at = nowIso;
    saveHealthAtomic(healthFile, next);
    return toPublicHealthView(next, {
      nowMs: effectiveNow,
      recorded: true,
      category: classified.category
    });
  });
}

function resetExternalClaudeHealth(healthFile, nowMs = Date.now(), meta = {}) {
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowIso = new Date(effectiveNow).toISOString();
  const resetReason = typeof meta.reason === 'string' && meta.reason.trim() ? meta.reason.trim() : 'manual_reset';
  if (!healthFile) {
    return toPublicHealthView({
      ...defaultHealthDoc(),
      reset_at: nowIso,
      reset_reason: resetReason,
      updated_at: nowIso
    }, { nowMs: effectiveNow });
  }

  return withHealthFileLock(healthFile, () => {
    const prev = loadHealthDocSafe(healthFile);
    const next = {
      ...prev,
      status: 'healthy',
      kind: null,
      reason: null,
      cooldown_until: null,
      rate_limit_cooldown_until: null,
      consecutive_network_failures: 0,
      consecutive_rate_limits: 0,
      consecutive_403: 0,
      config_fingerprint: meta.configFingerprint ?? prev.config_fingerprint ?? null,
      provider_host: meta.providerHost !== undefined ? meta.providerHost : prev.provider_host,
      active_model: meta.activeModel !== undefined ? meta.activeModel : prev.active_model,
      reset_at: nowIso,
      reset_reason: resetReason,
      updated_at: nowIso
    };
    saveHealthAtomic(healthFile, next);
    return toPublicHealthView(next, { nowMs: effectiveNow });
  });
}

async function runExternalClaudeTaskAsync(options = {}) {
  const extCfg = {
    ...DEFAULT_EXTERNAL_CLAUDE,
    ...(options.projectPolicy?.external_claude || {}),
    ...(options.externalClaudeConfig || {})
  };

  if (extCfg.mode === 'disabled' && options.force !== true) {
    return {
      ok: false,
      blocked: true,
      kind: 'external_claude_disabled',
      engine: 'external_claude',
      error: '[EXTERNAL_CLAUDE_DISABLED] external_claude.mode 当前为 disabled，已禁止调用外部 Claude CLI；如需启用请运行 scripts/Mode.ps1 claude-status --mode auto，或传 --force。'
    };
  }

  const promptText = typeof options.prompt === 'string' ? options.prompt.trim() : '';
  if (!promptText) {
    return {
      ok: false,
      blocked: false,
      kind: 'empty_prompt',
      engine: 'external_claude',
      error: '缺少外部 Claude 执行提示词（请传 --prompt 或 --prompt-file）。'
    };
  }

  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  if (!isDirectory(cwd)) {
    return {
      ok: false,
      blocked: false,
      kind: 'invalid_cwd',
      engine: 'external_claude',
      error: `工作目录不存在或不是目录：${cwd}`
    };
  }

  let modeInfo;
  try {
    modeInfo = normalizeExternalClaudeExecMode(options.execMode ?? extCfg.default_exec_mode ?? 'plan');
  } catch (err) {
    return {
      ok: false,
      blocked: false,
      kind: 'invalid_exec_mode',
      engine: 'external_claude',
      error: err.message
    };
  }

  const requestedEffort = options.effort !== undefined && options.effort !== null && String(options.effort).trim()
    ? String(options.effort).trim().toLowerCase()
    : (extCfg.default_effort ? String(extCfg.default_effort).trim().toLowerCase() : null);
  if (requestedEffort && !VALID_EFFORTS.has(requestedEffort)) {
    return {
      ok: false,
      blocked: false,
      kind: 'invalid_effort',
      engine: 'external_claude',
      error: `不支持的 --effort "${requestedEffort}"；仅支持 low, medium, high, xhigh, max。`
    };
  }

  const inspectOpts = {
    claudeBin: options.claudeBin,
    binary: options.binary ?? extCfg.binary,
    policy: options.projectPolicy,
    externalClaudeConfig: extCfg,
    env: options.env,
    homedir: options.homedir,
    claudeHomeDir: options.claudeHomeDir,
    claudeSettingsPath: options.claudeSettingsPath,
    allowHostClaudeHome: options.allowHostClaudeHome
  };
  const status = inspectExternalClaudeConfig(inspectOpts);
  if (!status.binary?.ok) {
    return {
      ok: false,
      blocked: false,
      kind: 'external_claude_missing',
      engine: 'external_claude',
      error: status.binary?.error || '未找到本机外部 Claude Code CLI 可执行文件（claude.exe / claude）；请确认已安装或通过 external_claude.binary 指定路径。'
    };
  }

  if (extCfg.mode === 'auto' && !status.configured && options.force !== true) {
    return {
      ok: false,
      blocked: true,
      kind: 'external_claude_unconfigured',
      engine: 'external_claude',
      binary_source: status.binary.source,
      error: '[EXTERNAL_CLAUDE_UNCONFIGURED] 未检测到外部 Claude CLI 的第三方 API Key / Auth Token / OAuth 凭证；如需调用 AGY 内置 Claude 池请用 Mode.ps1 pool-run --pool claude，或先在外部 Claude CLI / CC Switch 完成配置（如确认已有自定义认证方式可传 --force）。'
    };
  }

  const healthFile = typeof options.healthFile === 'string' && options.healthFile.trim() ? path.resolve(options.healthFile.trim()) : null;
  const getHealthNowMs = () => (Number.isFinite(options.nowMs) ? options.nowMs : Date.now());
  if (healthFile && options.force !== true) {
    const health = evaluateExternalClaudeHealth(healthFile, status, extCfg, getHealthNowMs());
    if (health.status === 'blocked') {
      return {
        ok: false,
        blocked: true,
        kind: 'external_claude_hard_blocked',
        engine: 'external_claude',
        binary_source: status.binary.source,
        provider_host: status.provider_host,
        configured_model: status.active_model,
        health,
        error: `[EXTERNAL_CLAUDE_BLOCKED] 外部 Claude CLI 当前已熔断屏蔽（${health.reason || '账务或鉴权异常'}）。请在 CC Switch 切换可用渠道/更新密钥（变更配置后将自动解封），或执行 Mode.ps1 claude-status --reset-health / 传 --force 强行试探。`
      };
    }
    if (health.status === 'cooldown') {
      const remMins = Math.max(1, Math.ceil((health.remaining_seconds || 60) / 60));
      return {
        ok: false,
        blocked: true,
        kind: 'external_claude_cooldown',
        engine: 'external_claude',
        binary_source: status.binary.source,
        provider_host: status.provider_host,
        configured_model: status.active_model,
        health,
        error: `[EXTERNAL_CLAUDE_COOLDOWN] 外部 Claude CLI 当前冷却中（约剩 ${health.remaining_seconds}s / ~${remMins} 分钟，原因：${health.reason || '上游故障'}）。当前请改由 AGY / Codex 执行，或切换外部渠道，或传 --force 强制试探。`
      };
    }
  }

  const disableHooks = options.disableHooks !== undefined ? Boolean(options.disableHooks) : (extCfg.disable_hooks !== false);
  const disableMcp = options.disableMcp !== undefined ? Boolean(options.disableMcp) : (extCfg.disable_mcp !== false);
  const requestedModel = (typeof options.model === 'string' && options.model.trim())
    ? options.model.trim()
    : (extCfg.default_model || null);

  const cliArgs = [
    ...(status.binary.argsPrefix || []),
    '-p',
    '--output-format', 'json',
    '--permission-mode', modeInfo.permission_mode
  ];
  if (modeInfo.needs_allow_dangerously) {
    cliArgs.push('--allow-dangerously-skip-permissions');
  }
  cliArgs.push('--permission-prompts', 'none');
  if (disableHooks) {
    cliArgs.push('--settings', JSON.stringify({ disableAllHooks: true }));
  }
  if (disableMcp) {
    cliArgs.push('--strict-mcp-config');
  }
  if (requestedModel) {
    cliArgs.push('--model', requestedModel);
  }
  if (requestedEffort) {
    cliArgs.push('--effort', requestedEffort);
  }
  if (typeof options.resume === 'string' && options.resume.trim()) {
    cliArgs.push('--resume', options.resume.trim());
  }
  if (options.ephemeral === true) {
    cliArgs.push('--no-session-persistence');
  }
  if (options.maxBudgetUsd !== undefined && options.maxBudgetUsd !== null && String(options.maxBudgetUsd).trim() !== '') {
    const budget = Number(options.maxBudgetUsd);
    if (!Number.isFinite(budget) || budget <= 0) {
      return {
        ok: false,
        blocked: false,
        kind: 'invalid_max_budget',
        engine: 'external_claude',
        error: `--max-budget-usd 必须是正数：${options.maxBudgetUsd}`
      };
    }
    cliArgs.push('--max-budget-usd', String(budget));
  }
  if (typeof options.appendSystemPrompt === 'string' && options.appendSystemPrompt.trim()) {
    cliArgs.push('--append-system-prompt', options.appendSystemPrompt.trim());
  }
  if (options.tools !== undefined && options.tools !== null) {
    cliArgs.push('--tools', String(options.tools));
  }
  if (typeof options.allowedTools === 'string' && options.allowedTools.trim()) {
    cliArgs.push('--allowedTools', options.allowedTools.trim());
  }
  if (typeof options.disallowedTools === 'string' && options.disallowedTools.trim()) {
    cliArgs.push('--disallowedTools', options.disallowedTools.trim());
  }
  const addDirs = Array.isArray(options.addDirs)
    ? options.addDirs
    : (typeof options.addDirs === 'string' && options.addDirs.trim() ? options.addDirs.split(',').map(s => s.trim()).filter(Boolean) : []);
  for (const dir of addDirs) {
    cliArgs.push('--add-dir', path.resolve(dir));
  }

  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = (Number.isFinite(rawTimeout) && rawTimeout >= 1000)
    ? Math.floor(rawTimeout)
    : (extCfg.timeout_ms || 300000);

  const testIsolated = isTestIsolationActive(options);
  const extraSecrets = collectRuntimeSecrets(options);
  const spawnEnv = buildIsolatedSpawnEnv(options, testIsolated);

  return await new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    const startedAt = Date.now();

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const classified = classifyExternalClaudeFailure(result);
      const nextResult = {
        ...result,
        error_category: classified.category
      };
      if (healthFile) {
        try {
          let latestStatus = status;
          try {
            latestStatus = inspectExternalClaudeConfig(inspectOpts);
          } catch {}
          const staleConfig = Boolean(
            latestStatus?.config_fingerprint
            && status?.config_fingerprint
            && latestStatus.config_fingerprint !== status.config_fingerprint
          );
          if (staleConfig) {
            nextResult.stale_config_skipped = true;
            nextResult.health = evaluateExternalClaudeHealth(
              healthFile,
              latestStatus,
              extCfg,
              getHealthNowMs()
            );
          } else {
            nextResult.health = recordExternalClaudeOutcome(
              healthFile,
              nextResult,
              latestStatus || status,
              extCfg,
              getHealthNowMs(),
              extraSecrets
            );
          }
        } catch {}
      }
      resolve(nextResult);
    };

    let child;
    try {
      child = spawn(status.binary.command, cliArgs, {
        cwd,
        env: spawnEnv,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (spawnErr) {
      finish({
        ok: false,
        blocked: false,
        kind: 'spawn_error',
        engine: 'external_claude',
        binary_source: status.binary.source,
        error: redactSecretLikeText(spawnErr.message, extraSecrets)
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish({
        ok: false,
        blocked: false,
        timed_out: true,
        kind: 'timeout',
        engine: 'external_claude',
        binary_source: status.binary.source,
        provider_host: status.provider_host,
        is_third_party_provider: status.is_third_party_provider,
        configured_model: status.active_model,
        requested_model: requestedModel,
        exec_mode: modeInfo.exec_mode,
        permission_mode: modeInfo.permission_mode,
        hooks_disabled: disableHooks,
        mcp_disabled: disableMcp,
        duration_ms: Date.now() - startedAt,
        exit_code: null,
        error: `外部 Claude CLI 执行超时（>${timeoutMs}ms）。`,
        stderr_excerpt: redactSecretLikeText(stderr.trim(), extraSecrets).slice(-800) || null
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 32768) stderr += String(chunk);
    });
    child.stdin.on('error', () => {});

    child.once('error', err => {
      finish({
        ok: false,
        blocked: false,
        timed_out: false,
        kind: 'spawn_error',
        engine: 'external_claude',
        binary_source: status.binary.source,
        provider_host: status.provider_host,
        is_third_party_provider: status.is_third_party_provider,
        configured_model: status.active_model,
        requested_model: requestedModel,
        exec_mode: modeInfo.exec_mode,
        permission_mode: modeInfo.permission_mode,
        hooks_disabled: disableHooks,
        mcp_disabled: disableMcp,
        duration_ms: Date.now() - startedAt,
        exit_code: null,
        error: redactSecretLikeText(err.message, extraSecrets),
        stderr_excerpt: redactSecretLikeText(stderr.trim(), extraSecrets).slice(-800) || null
      });
    });

    child.once('close', exitCode => {
      if (timedOut) return;
      const wallMs = Date.now() - startedAt;
      const parsed = parseExternalClaudeJsonOutput(stdout);
      const safeResult = redactSecretLikeText(parsed?.result || '', extraSecrets);
      const stderrExcerpt = redactSecretLikeText(stderr.trim(), extraSecrets).slice(-800) || null;
      const ok = exitCode === 0 && parsed !== null && !parsed.is_error;
      let kind = null;
      let error = null;
      if (!ok) {
        if (parsed?.is_error) {
          kind = 'claude_cli_error';
          error = safeResult || stderrExcerpt || `Claude CLI returned is_error=true (exit=${exitCode})`;
        } else if (exitCode !== 0) {
          kind = 'claude_cli_failed';
          const safeStdout = redactSecretLikeText(stdout.trim(), extraSecrets);
          const stdoutExcerpt = safeStdout.length > 800
            ? `${safeStdout.slice(0, 400)} ... ${safeStdout.slice(-400)}`
            : safeStdout;
          error = safeResult || stderrExcerpt || stdoutExcerpt || `Claude CLI exited with code ${exitCode}`;
        } else {
          kind = 'invalid_json_output';
          const safeStdout = redactSecretLikeText(stdout.trim(), extraSecrets);
          const stdoutExcerpt = safeStdout.length > 600
            ? `${safeStdout.slice(0, 300)} ... ${safeStdout.slice(-300)}`
            : safeStdout;
          error = stdoutExcerpt || 'Claude CLI produced empty or non-JSON stdout.';
        }
      }
      finish({
        ok,
        blocked: false,
        timed_out: false,
        kind,
        engine: 'external_claude',
        binary_source: status.binary.source,
        provider_host: status.provider_host,
        is_third_party_provider: status.is_third_party_provider,
        configured_model: status.active_model,
        requested_model: requestedModel,
        model: parsed?.model || requestedModel || status.active_model || null,
        exec_mode: modeInfo.exec_mode,
        permission_mode: modeInfo.permission_mode,
        hooks_disabled: disableHooks,
        mcp_disabled: disableMcp,
        session_id: parsed?.session_id || null,
        subtype: parsed?.subtype || null,
        is_error: parsed ? parsed.is_error : exitCode !== 0,
        response: safeResult,
        duration_ms: parsed?.duration_ms ?? wallMs,
        num_turns: parsed?.num_turns ?? null,
        total_cost_usd: parsed?.total_cost_usd ?? null,
        usage: parsed?.usage || null,
        exit_code: exitCode,
        error,
        stderr_excerpt: stderrExcerpt
      });
    });

    try {
      child.stdin.end(promptText, 'utf8');
    } catch {}
  });
}

module.exports = {
  EXEC_MODE_MAP,
  VALID_EFFORTS,
  resolveExternalClaudeBinary,
  sanitizeProviderUrl,
  inspectExternalClaudeConfig,
  inspectExternalClaudeConfigCached,
  clearExternalClaudeCache,
  normalizeExternalClaudeExecMode,
  isExternalClaudeCommand,
  isExternalClaudeWriteCommand,
  isExternalClaudeReadOnlyReviewCommand,
  splitShellSegments,
  tokenizeShellSegment,
  isModeBridgeAllowedSegment,
  redactSecretLikeText,
  parseExternalClaudeJsonOutput,
  defaultExternalClaudeHealthPath,
  withHealthFileLock,
  classifyExternalClaudeFailure,
  evaluateExternalClaudeHealth,
  recordExternalClaudeOutcome,
  resetExternalClaudeHealth,
  runExternalClaudeTaskAsync
};
