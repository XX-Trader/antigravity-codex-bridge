'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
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
    Boolean(envObj.ANTHROPIC_API_KEY) ? '1' : '0',
    Boolean(envObj.ANTHROPIC_AUTH_TOKEN) ? '1' : '0',
    String(envObj.ANTHROPIC_BASE_URL || ''),
    String(envObj.ANTHROPIC_MODEL || ''),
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
    .replace(/\b(ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|x-api-key|Authorization)\b\s*([:=])\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;}\r\n]+))/gi, '$1$2<REDACTED>')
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
      if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD)/i.test(k) && typeof v === 'string' && v.trim().length >= 8) {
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
      resolve(result);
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
          error = safeResult || stderrExcerpt || redactSecretLikeText(stdout.trim(), extraSecrets).slice(-800) || `Claude CLI exited with code ${exitCode}`;
        } else {
          kind = 'invalid_json_output';
          error = redactSecretLikeText(stdout.trim(), extraSecrets).slice(0, 600) || 'Claude CLI produced empty or non-JSON stdout.';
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
  runExternalClaudeTaskAsync
};
