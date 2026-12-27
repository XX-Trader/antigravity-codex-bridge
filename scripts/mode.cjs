'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { config, Broker } = require('../src/server.cjs');
const { ProjectRouter } = require('../src/router.cjs');
const {
  normalizeMode,
  normalizeSubagentModel,
  defaultPolicyPath,
  defaultQuotaCachePath,
  loadRoutingPolicy,
  saveRoutingPolicy,
  resolveProjectPolicy,
  resolveSharedQuotaSnapshot,
  DEFAULT_CODEX_SPRINT,
  evaluateCodexSprintState,
  reconcileCodexSprintState,
  evaluateAgyPacing,
  evaluateAgyModelPools,
  codexIsExhausted,
  detectCcSwitchAccountsMtimeMs,
  detectAgyKeyringLastWrittenMs,
  defaultAgyProbeHome,
  pruneBridgeRuntimeCache,
  evaluateAgyProbeHealth,
  runAgyInteractiveLoginAsync,
  runAgyPoolTaskAsync,
  inspectExternalClaudeConfig,
  runExternalClaudeTaskAsync,
  defaultExternalClaudeHealthPath,
  evaluateExternalClaudeHealth,
  resetExternalClaudeHealth,
  readStaleQuotaCache,
  writeQuotaCache,
  activeCodexTasks,
  PARAM_GROUPS,
  listParams,
  getParamValue,
  setParamValue,
  resetParamValue,
  buildDefaultTemplate
} = require('../src/routing-policy.cjs');
const {
  VALID_EFFORTS: EXTERNAL_CLAUDE_EFFORTS,
  normalizeExternalClaudeExecMode
} = require('../src/external-claude.cjs');
const { defaultGuardStatePath, resetAgyGuard, readGuardQuotaCooldown } = require('../src/agy-guard.cjs');
const { executeHandoff, recallHistory, cleanupConsumedEphemeralPromptFile, resolveHandoffDir, fetchConversationLifecycleSnapshot } = require('../src/handoff.cjs');
const { buildReviewDiffPacket } = require('../src/diff-review-guard.cjs');
const {
  inspectRegisteredProjects,
  parseConfiguredProjectsFromEnv,
  findBridgeServerKeys,
  pruneRegisteredProjects
} = require('../src/project-registry.cjs');

function usage() {
  return [
    'Usage: pwsh -NoProfile -File scripts/Mode.ps1 <command> [options]',
    '',
    'Commands:',
    '  status [--refresh] [--project ABS_PATH] [--config MCP_JSON]',
    '  projects [--config MCP_JSON]',
    '  prune-projects [--remove-project ABS_PATH] [--include-offline] [--apply] [--config MCP_JSON] [--sidecar SIDECAR_JSON] [--policy POLICY_JSON]',
    '  agy-login [--timeout-ms N] [--config MCP_JSON] [--policy POLICY_JSON]',
    '  probe-home [--path ABS_ASCII_DIR | --clear] [--policy POLICY_JSON]',
    '  prune-cache [--older-than-days N] [--deleted-chat-days N] [--archived-chat-days N] [--no-delete-old-jobs] [--keep-probe-logs N] [--handoffs-only] [--storage-dir DIR] [--project ABS_PATH] [--tmp-root DIR] [--all] [--clean-merged-worktrees] [--apply] [--config MCP_JSON] [--policy POLICY_JSON]',
    '  set --mode auto|agy|codex [--project ABS_PATH] [--config MCP_JSON] [--policy POLICY_JSON]',
    '      (aliases: agy/AGY/Agy/antigravity -> agy; auto/hybrid/balanced -> auto)',
    '  reset-project --project ABS_PATH [--config MCP_JSON] [--policy POLICY_JSON]',
    '  agy-hint --level plenty|normal|low [--config MCP_JSON] [--policy POLICY_JSON]',
    '  agy-quota [--weekly-used PCT] [--weekly-reset ISO] [--5h-used PCT] [--5h-reset ISO] [--clear]',
    '  agy-budget [--tokens-5h N] [--tokens-7d N] [--weekly-reset ISO] [--target PCT] [--weekly-protect PCT] [--drain-hours N] [--drain-protect PCT] [--drain-min-remaining PCT] [--unlock-hours N] [--5h-caution PCT] [--5h-protect PCT] [--clear]',
    '  codex-pacing [--days N] [--target PCT] [--drain-hours N] [--drain-min-remaining PCT] [--ahead-max N] [--high-max N] [--protect-max N] [--policy POLICY_JSON]',
    '  codex-sprint [--on | --off] [--hours N] [--model NAME|auto] [--effort low|medium|high|xhigh|max|ultra] [--speed fast|default] [--slowdown-remaining PCT] [--drop-reset PCT] [--include-agy | --no-include-agy] [--allow-review-only true|false] [--refresh] [--project ABS_PATH] [--policy POLICY_JSON]',
    '  agy-review-gate --level off|advisory|strict [--project ABS_PATH] [--valid-hours N] [--max-same N] [--max-total N]',
    '  reset-agy-guard [--conversation UUID] [--policy POLICY_JSON]',
    '  quant-thinking [--model NAME] [--general NAME] [--backups A,B] [--clear] [--config MCP_JSON] [--policy POLICY_JSON]',
    '  agy-models [--standard NAME] [--complex NAME] [--expert NAME] [--clear] [--policy POLICY_JSON]',
    '  pool --name POOL [--match TEXT] [--review-model MODEL] [--default-model MODEL] [--weekly-protect PCT] [--drain-hours N] [--drain-protect PCT] [--unlock-hours N] [--5h-caution PCT] [--5h-protect PCT] [--tokens-5h N] [--tokens-7d N] [--weekly-used PCT] [--weekly-reset ISO] [--5h-used PCT] [--5h-reset ISO] [--clear-snapshot] [--remove]',
    '  pool-run --pool POOL [--model MODEL] [--exec-mode plan|auto|accept-edits] [--cwd ABS_PATH] [--conversation UUID] [--prompt TEXT | --prompt-file UTF8_FILE] [--force]',
    '  claude-status [--mode auto|enabled|disabled] [--binary PATH | --clear-binary] [--exec-mode plan|accept-edits|dont-ask|auto|bypass] [--model MODEL | --clear-model] [--effort low|medium|high|xhigh|max | --clear-effort] [--disable-hooks true|false] [--disable-mcp true|false] [--allow-direct-cli true|false] [--use-for-diff-review true|false] [--timeout-ms N] [--network-cooldown-minutes N] [--network-cooldown-threshold N] [--rate-limit-initial-seconds N] [--rate-limit-escalation-threshold N] [--forbidden-block-threshold N] [--reset-health] [--policy POLICY_JSON]',
    '  claude-run [--cwd ABS_PATH] (--prompt TEXT | --prompt-file UTF8_FILE) [--exec-mode plan|accept-edits|dont-ask|auto|bypass] [--model MODEL] [--effort low|medium|high|xhigh|max] [--resume SESSION_ID] [--ephemeral] [--add-dir DIRS] [--tools TOOLS] [--allowed-tools TOOLS] [--disallowed-tools TOOLS] [--append-system-prompt TEXT] [--max-budget-usd N] [--keep-hooks] [--keep-mcp] [--timeout-ms N] [--claude-bin PATH] [--force]',
    '  tier [--simple MODEL] [--standard MODEL] [--complex MODEL] [--expert MODEL] [--enforce-low-cost true|false]',
    '  cooldown --engine codex|agy --minutes N [--reason TEXT]',
    '  clear-cooldown --engine codex|agy',
    '  global-guard --enabled true|false [--policy POLICY_JSON]',
    '  handoff [--project ABS_PATH] (--content TEXT | --content-file UTF8_FILE) [--title TEXT] [--model MODEL] [--conversation UUID] [--storage-dir DIR] [--archive-old | --no-archive-old] [--force] [--dry-run]',
    '  recall --query TEXT [--project ABS_PATH] [--limit N] [--deep] [--conversation UUID] [--storage-dir DIR]',
    '  review-diff [--project ABS_PATH] [--goal TEXT] [--test-summary TEXT] [--conversation UUID] [--storage-dir DIR] [--mark-reviewed]',
    '  params [list|get|set|reset|export] [--group GROUP] [--key KEY] [--value VAL] [--all] [--out PATH] [--policy POLICY_JSON]'
  ].join('\n');
}

function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
  const rest = argv[0] && !argv[0].startsWith('--') ? argv.slice(1) : argv;
  const opts = { command };
  const flags = new Set([
    '--refresh', '--clear', '--clear-snapshot', '--remove', '--include-offline',
    '--force', '--apply', '--handoffs-only', '--clean-merged-worktrees', '--all',
    '--deep', '--dry-run', '--mark-reviewed', '--archive-old', '--no-archive-old',
    '--ephemeral', '--keep-hooks', '--keep-mcp', '--clear-binary', '--clear-model', '--clear-effort', '--reset-health',
    '--on', '--off', '--include-agy', '--no-include-agy',
    '--help', '-h'
  ]);
  let startIdx = 0;
  if (command === 'params' && rest[0] && !rest[0].startsWith('--')) {
    opts.action = rest[0];
    startIdx = 1;
  }
  for (let i = startIdx; i < rest.length; i++) {
    const token = rest[i];
    if (flags.has(token)) { opts[token.replace(/^-+/, '')] = true; continue; }
    if (!token.startsWith('--') || i + 1 >= rest.length) throw new Error('Invalid option or missing value: ' + token);
    opts[token.slice(2)] = rest[++i];
  }
  return opts;
}

function loadSettings(opts) {
  const mcpPath = path.resolve(opts.config || path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'));
  if (!fs.existsSync(mcpPath)) return { settings: null, mcpPath };
  const doc = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  const entry = doc.mcpServers?.['codex-executor'];
  if (!entry?.env) return { settings: null, mcpPath };
  return { settings: config({ ...process.env, ...entry.env }, { tolerateMissingProject: true }), mcpPath };
}

function pathWithinScope(targetCwd, projectRoot) {
  if (!targetCwd || !projectRoot) return false;
  const normTarget = path.resolve(String(targetCwd));
  const normRoot = path.resolve(String(projectRoot));
  const a = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const b = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  if (a === b) return true;
  const sep = b.endsWith(path.sep) ? '' : path.sep;
  return a.startsWith(b + sep);
}

function resolveScopeForPath(settings, targetPath) {
  const cwd = path.resolve(targetPath || settings?.project || process.cwd());
  const candidates = settings?.projects || (settings ? [settings] : []);
  const matches = candidates.filter(p => p?.project && pathWithinScope(cwd, p.project));
  matches.sort((x, y) => String(y.project).length - String(x.project).length);
  const matched = matches[0] || null;
  return {
    cwd,
    matched: Boolean(matched),
    scope: matched || settings?.projects?.[0] || settings || { project: cwd },
    scopes: matched ? [matched] : candidates
  };
}

function resolvePolicyFile(opts, settings) {
  if (opts.policy) return path.resolve(opts.policy);
  const found = defaultPolicyPath(settings);
  if (!found) throw new Error('Cannot resolve routing policy path; pass --policy ABS_PATH or --config MCP_JSON');
  return found;
}

async function run(argv) {
  const opts = parseArgs(argv);
  if (opts.help || opts.h || opts.command === 'help') return usage();
  const mcpPath = path.resolve(opts.config || path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'));

  if (opts.command === 'projects') {
    if (!fs.existsSync(mcpPath)) {
      return JSON.stringify({ mcp_config_path: mcpPath, exists: false, active_count: 0, shielded_count: 0, prune_eligible_count: 0, projects: [] }, null, 2);
    }
    const doc = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    const serverKeys = findBridgeServerKeys(doc, path.resolve(__dirname, '..'));
    const primaryKey = serverKeys.includes('codex-executor') ? 'codex-executor' : serverKeys[0];
    const entry = primaryKey ? doc.mcpServers?.[primaryKey] : doc.mcpServers?.['codex-executor'];
    const rawProjects = parseConfiguredProjectsFromEnv(entry?.env || {});
    const inspected = inspectRegisteredProjects(rawProjects, entry?.env?.CODEX_EXECUTOR_REVIEW_CATEGORY || 'general');
    return JSON.stringify({
      mcp_config_path: mcpPath,
      servers: serverKeys,
      active_count: inspected.active.length,
      shielded_count: inspected.skipped.length,
      prune_eligible_count: inspected.skipped.filter(p => p.prune_eligible).length,
      projects: inspected.all.map(item => ({
        project: item.project || item.configured_project,
        data: item.data || item.configured_data,
        review_category: item.review_category,
        active: item.active,
        status: item.status,
        reason: item.reason,
        drive_online: item.drive_online,
        prune_eligible: item.prune_eligible
      }))
    }, null, 2);
  }

  if (opts.command === 'prune-projects') {
    let settings = null;
    try { settings = loadSettings(opts).settings; } catch {}
    const policyHint = opts.policy ? path.resolve(opts.policy) : (defaultPolicyPath(settings) || null);
    const removeTarget = typeof opts['remove-project'] === 'string' ? opts['remove-project'] : (typeof opts.project === 'string' ? opts.project : null);
    const report = pruneRegisteredProjects({
      mcpConfigPath: mcpPath,
      sidecarPath: opts.sidecar ? path.resolve(opts.sidecar) : null,
      policyPath: policyHint,
      bridgeRoot: path.resolve(__dirname, '..'),
      apply: opts.apply === true,
      includeOffline: opts['include-offline'] === true,
      removeProject: removeTarget
    });
    return JSON.stringify(report, null, 2);
  }

  const { settings } = loadSettings(opts);
  const policyFile = resolvePolicyFile(opts, settings);

  if (opts.command === 'status') {
    if (!settings) {
      const policy = loadRoutingPolicy(policyFile, { forceReload: opts.refresh === true });
      return JSON.stringify({ policy_path: policyFile, policy }, null, 2);
    }
    const runtime = Array.isArray(settings.projects) ? new ProjectRouter(settings) : new Broker(settings);
    const report = await runtime.quota({
      ...(opts.project ? { cwd: path.resolve(opts.project) } : {}),
      refresh: opts.refresh === true
    });
    const policy = loadRoutingPolicy(policyFile, { forceReload: opts.refresh === true });
    const extDetected = inspectExternalClaudeConfig({
      binary: policy.external_claude?.binary || opts['claude-bin'],
      policy,
      claudeHomeDir: opts['claude-home'],
      claudeSettingsPath: opts['claude-settings']
    });
    const statusScope = settings?.projects?.[0] || settings || null;
    const extHealthFile = defaultExternalClaudeHealthPath(policyFile, statusScope);
    const extHealth = evaluateExternalClaudeHealth(extHealthFile, extDetected, policy.external_claude);
    const externalClaudeSummary = {
      policy: policy.external_claude,
      ready: extDetected.ready,
      configured: extDetected.configured,
      active_model: extDetected.active_model,
      provider_host: extDetected.provider_host,
      is_third_party_provider: extDetected.is_third_party_provider,
      binary_source: extDetected.binary?.source || 'not_found',
      health_status: extHealth.status,
      health_kind: extHealth.kind,
      cooldown_until: extHealth.cooldown_until,
      remaining_seconds: extHealth.remaining_seconds,
      health_reason: extHealth.reason
    };
    const activeScopes = Array.isArray(settings.projects) ? settings.projects : (settings.project ? [settings] : []);
    const projects = activeScopes.map(p => {
      const eff = resolveProjectPolicy(policy, p);
      return {
        project: p.project,
        mode: eff.mode,
        mode_source: eff.mode_source,
        review_category: eff.review_category,
        thinking_model: eff.thinking_model,
        active_codex_tasks: activeCodexTasks(p).count
      };
    });
    return JSON.stringify({
      ...report,
      external_claude: externalClaudeSummary,
      projects,
      ...(settings.skipped_projects?.length ? { skipped_projects: settings.skipped_projects } : {})
    }, null, 2);
  }

  if (opts.command === 'agy-login') {
    const policyDoc = loadRoutingPolicy(policyFile);
    const loginRes = await runAgyInteractiveLoginAsync({
      policy: policyDoc,
      agyBin: opts['agy-bin'],
      timeoutMs: opts['timeout-ms'] ? Number(opts['timeout-ms']) : 180000
    });
    if (!loginRes.ok) {
      process.exitCode = 1;
      return JSON.stringify(loginRes, null, 2);
    }
    const scope = settings?.projects?.[0] || settings || null;
    const cachePath = defaultQuotaCachePath(policyFile, scope);
    if (cachePath) {
      const nowMs = Date.now();
      const prev = readStaleQuotaCache(cachePath, nowMs, 86400);
      const ccSwitchMtimeMs = detectCcSwitchAccountsMtimeMs();
      const keyringLastWrittenMs = detectAgyKeyringLastWrittenMs({ probeHomeDir: policyDoc.agy_probe_home || undefined });
      const agyHealth = evaluateAgyProbeHealth({
        probed: loginRes.agy_external,
        prevHealth: prev?.agy_health || null,
        prevExternal: prev?.agy_external || null,
        ccSwitchMtimeMs,
        keyringLastWrittenMs,
        nowMs,
        modeScriptPath: path.resolve(__dirname, 'Mode.ps1')
      });
      writeQuotaCache(cachePath, {
        ...(prev || {}),
        agy_external: loginRes.agy_external,
        agy_health: agyHealth,
        agy_probed_at: new Date(nowMs).toISOString(),
        fetched_at: new Date(nowMs).toISOString()
      });
    }
    return JSON.stringify({
      state: 'authenticated',
      account_email: loginRes.account_email,
      agy_external: loginRes.agy_external
    }, null, 2);
  }

  if (opts.command === 'probe-home') {
    const current = loadRoutingPolicy(policyFile, { forceReload: true });
    if (opts.clear) {
      current.agy_probe_home = null;
      const saved = saveRoutingPolicy(policyFile, current);
      return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_probe_home: saved.agy_probe_home, effective_probe_home: defaultAgyProbeHome({ policy: saved }) }, null, 2);
    }
    if (!opts.path) {
      return JSON.stringify({ policy_path: policyFile, agy_probe_home: current.agy_probe_home, effective_probe_home: defaultAgyProbeHome({ policy: current }) }, null, 2);
    }
    const resolved = path.resolve(String(opts.path).trim());
    if (!path.isAbsolute(resolved) || !/^[\x20-\x7e]+$/.test(resolved)) {
      throw new Error('--path must be an absolute pure-ASCII directory path (required by agy CLI)');
    }
    current.agy_probe_home = resolved;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_probe_home: saved.agy_probe_home, effective_probe_home: defaultAgyProbeHome({ policy: saved }) }, null, 2);
  }

  if (opts.command === 'prune-cache') {
    const current = loadRoutingPolicy(policyFile, { forceReload: true });
    const allScopes = settings ? (settings.projects || [settings]) : [];
    const singleProjectMode = Boolean(opts.project) && opts.all !== true;
    const targetProjectAbs = opts.project ? path.resolve(opts.project) : null;

    const dataRoots = [];
    if (opts['data-root']) {
      dataRoots.push(path.resolve(opts['data-root']));
    } else if (singleProjectMode) {
      for (const p of allScopes) {
        if (!p?.data || !p?.project) continue;
        if (pathWithinScope(targetProjectAbs, p.project) || pathWithinScope(p.project, targetProjectAbs)) {
          dataRoots.push(p.data);
        }
      }
    } else {
      for (const p of allScopes) {
        if (p?.data) dataRoots.push(p.data);
      }
    }
    const defaultDays = current.maintenance?.prune_older_than_days ?? 7;
    const defaultKeepLogs = current.maintenance?.keep_probe_logs ?? 10;
    const olderThanDays = opts['older-than-days'] !== undefined ? Number(opts['older-than-days']) : defaultDays;
    if (!Number.isFinite(olderThanDays) || olderThanDays < 0 || olderThanDays > 3650) {
      throw new Error('--older-than-days must be a number in 0..3650');
    }
    const parseStrictIntRange = (flagName, raw, min, max, fallback) => {
      if (raw === undefined) return fallback;
      if (typeof raw === 'boolean' || String(raw).trim() === '') {
        throw new Error(`--${flagName} must be an integer in ${min}..${max}`);
      }
      const n = Number(String(raw).trim());
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`--${flagName} must be an integer in ${min}..${max}`);
      }
      return n;
    };
    const deletedChatDays = parseStrictIntRange('deleted-chat-days', opts['deleted-chat-days'], 0, 365, current.maintenance?.delete_deleted_chat_job_days ?? 3);
    const archivedChatDays = parseStrictIntRange('archived-chat-days', opts['archived-chat-days'], 0, 365, current.maintenance?.delete_archived_chat_job_days ?? 14);
    const keepProbeLogs = opts['keep-probe-logs'] !== undefined ? Math.floor(Number(opts['keep-probe-logs'])) : defaultKeepLogs;
    if (!Number.isFinite(keepProbeLogs) || keepProbeLogs < 1 || keepProbeLogs > 500) {
      throw new Error('--keep-probe-logs must be an integer in 1..500');
    }
    const projectRoots = [];
    if (targetProjectAbs) {
      projectRoots.push(targetProjectAbs);
    } else {
      for (const p of allScopes) {
        if (p?.project) projectRoots.push(p.project);
      }
    }

    let handoffProjectDirs = [];
    let handoffProjectDirsOnly = false;
    let projectTmpRoots = undefined;
    let projectTmpSkippedReason = null;
    if (singleProjectMode) {
      const matchedScope = allScopes.find(p => p?.project && (pathWithinScope(targetProjectAbs, p.project) || pathWithinScope(p.project, targetProjectAbs))) || null;
      const singleHandoffDir = resolveHandoffDir(
        current,
        matchedScope,
        targetProjectAbs,
        {
          storageDir: opts['storage-dir'] ? path.resolve(opts['storage-dir']) : undefined,
          policyPath: policyFile
        }
      );
      if (singleHandoffDir && fs.existsSync(singleHandoffDir)) {
        handoffProjectDirs = [singleHandoffDir];
      }
      handoffProjectDirsOnly = true;

      // Never guess <artifact-root>/<basename> heuristically (avoids missing aliases or hitting same-named projects).
      // Only prune project_tmp in single-project mode when explicitly bound via --tmp-root or projects[p].artifact_roots.
      const explicitTmpRoots = [];
      if (opts['tmp-root']) {
        explicitTmpRoots.push(path.resolve(opts['tmp-root']));
      } else {
        const effProjPolicy = resolveProjectPolicy(current, { project: targetProjectAbs });
        if (Array.isArray(effProjPolicy.artifact_roots) && effProjPolicy.artifact_roots.length > 0) {
          explicitTmpRoots.push(...effProjPolicy.artifact_roots);
        }
      }
      projectTmpRoots = explicitTmpRoots;
      if (explicitTmpRoots.length === 0) {
        projectTmpSkippedReason = 'no_explicit_artifact_roots';
      }
    } else if (opts['tmp-root']) {
      projectTmpRoots = [path.resolve(opts['tmp-root'])];
    }

    let conversationLifecycle = null;
    if (opts['handoffs-only'] !== true && opts['no-delete-old-jobs'] !== true && (deletedChatDays > 0 || archivedChatDays > 0)) {
      try {
        conversationLifecycle = await fetchConversationLifecycleSnapshot();
      } catch {
        conversationLifecycle = { available: false, reason: 'fetch_error', activeIds: [], archivedIds: [] };
      }
    }
    const report = pruneBridgeRuntimeCache({
      dataRoots,
      projectRoots,
      activeScopes: allScopes,
      cleanMergedWorktrees: opts['clean-merged-worktrees'] === true,
      policy: current,
      policyPath: policyFile,
      handoffStorageDir: opts['storage-dir'] ? path.resolve(opts['storage-dir']) : null,
      handoffProjectDirs,
      handoffProjectDirsOnly,
      handoffsOnly: opts['handoffs-only'] === true,
      includeProbeLogs: singleProjectMode ? false : undefined,
      projectTmpRoots,
      projectTmpSkippedReason,
      probeHomeDir: opts['probe-home'] ? path.resolve(opts['probe-home']) : undefined,
      olderThanDays,
      deleteDeletedChatJobDays: opts['no-delete-old-jobs'] === true ? 0 : deletedChatDays,
      deleteArchivedChatJobDays: opts['no-delete-old-jobs'] === true ? 0 : archivedChatDays,
      conversationLifecycle,
      keepProbeLogs,
      apply: opts.apply === true
    });
    return JSON.stringify(report, null, 2);
  }

  const current = loadRoutingPolicy(policyFile, { forceReload: true });
  if (opts.command === 'set') {
    if (!opts.mode) throw new Error('--mode is required (auto, agy, or codex)');
    const mode = normalizeMode(opts.mode);
    if (opts.project) {
      const target = fs.existsSync(opts.project) ? fs.realpathSync(opts.project) : path.resolve(opts.project);
      current.projects[target] = { ...(current.projects[target] || {}), mode };
    } else {
      current.default_mode = mode;
    }
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, default_mode: saved.default_mode, projects: saved.projects, updated_at: saved.updated_at }, null, 2);
  }

  if (opts.command === 'reset-project') {
    if (!opts.project) throw new Error('--project is required');
    const target = fs.existsSync(opts.project) ? fs.realpathSync(opts.project) : path.resolve(opts.project);
    const key = Object.keys(current.projects).find(k => (process.platform === 'win32' ? k.toLowerCase() === target.toLowerCase() : k === target));
    if (key) delete current.projects[key];
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, removed: key || null, default_mode: saved.default_mode, projects: saved.projects }, null, 2);
  }

  if (opts.command === 'agy-hint') {
    const level = String(opts.level || '').trim().toLowerCase();
    if (!['plenty', 'normal', 'low'].includes(level)) throw new Error('--level must be plenty, normal, or low');
    current.agy_quota_hint = level;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_quota_hint: saved.agy_quota_hint }, null, 2);
  }

  if (opts.command === 'agy-quota') {
    if (opts.clear) {
      current.agy_manual_snapshot = null;
      const saved = saveRoutingPolicy(policyFile, current);
      return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_manual_snapshot: null }, null, 2);
    }
    const parsePct = (name, val) => {
      if (val === undefined) return undefined;
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`--${name} must be a number in 0..100`);
      return n;
    };
    const parseIso = (name, val) => {
      if (val === undefined) return undefined;
      const ms = Date.parse(val);
      if (!Number.isFinite(ms)) throw new Error(`--${name} must be a valid ISO timestamp`);
      return new Date(ms).toISOString();
    };
    const weeklyUsed = parsePct('weekly-used', opts['weekly-used']);
    const fiveHourUsed = parsePct('5h-used', opts['5h-used']);
    const weeklyReset = parseIso('weekly-reset', opts['weekly-reset']);
    const fiveHourReset = parseIso('5h-reset', opts['5h-reset']);
    if (weeklyUsed === undefined && fiveHourUsed === undefined && weeklyReset === undefined && fiveHourReset === undefined) {
      throw new Error('Provide at least one of --weekly-used, --weekly-reset, --5h-used, --5h-reset, or --clear');
    }
    const prev = current.agy_manual_snapshot || {};
    current.agy_manual_snapshot = {
      recorded_at: new Date().toISOString(),
      weekly_used_percent: weeklyUsed ?? prev.weekly_used_percent ?? null,
      weekly_resets_at: weeklyReset ?? prev.weekly_resets_at ?? null,
      five_hour_used_percent: fiveHourUsed ?? prev.five_hour_used_percent ?? null,
      five_hour_resets_at: fiveHourReset ?? prev.five_hour_resets_at ?? null
    };
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_manual_snapshot: saved.agy_manual_snapshot }, null, 2);
  }

  if (opts.command === 'agy-budget') {
    if (opts.clear) {
      current.agy_pacing = { ...(current.agy_pacing || {}), window_5h_tokens: null, window_7d_tokens: null, weekly_resets_at: null };
      const saved = saveRoutingPolicy(policyFile, current);
      return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_pacing: saved.agy_pacing }, null, 2);
    }
    const ap = { ...(current.agy_pacing || {}) };
    if (opts['tokens-5h'] !== undefined) {
      const n = Number(opts['tokens-5h']);
      if (!Number.isFinite(n) || n <= 0) throw new Error('--tokens-5h must be a positive number');
      ap.window_5h_tokens = Math.floor(n);
    }
    if (opts['tokens-7d'] !== undefined) {
      const n = Number(opts['tokens-7d']);
      if (!Number.isFinite(n) || n <= 0) throw new Error('--tokens-7d must be a positive number');
      ap.window_7d_tokens = Math.floor(n);
    }
    if (opts['weekly-reset'] !== undefined) {
      const ms = Date.parse(opts['weekly-reset']);
      if (!Number.isFinite(ms)) throw new Error('--weekly-reset must be a valid ISO timestamp');
      ap.weekly_resets_at = new Date(ms).toISOString();
    }
    if (opts['5h-caution'] !== undefined) {
      const n = Number(opts['5h-caution']);
      if (!Number.isFinite(n) || n < 30 || n > 99) throw new Error('--5h-caution must be in 30..99');
      ap.window_5h_caution_percent = n;
    }
    if (opts['5h-protect'] !== undefined) {
      const n = Number(opts['5h-protect']);
      if (!Number.isFinite(n) || n < 40 || n > 100) throw new Error('--5h-protect must be in 40..100');
      ap.window_5h_protect_percent = n;
    }
    if (opts.target !== undefined) {
      const n = Number(opts.target);
      if (!Number.isFinite(n) || n < 10 || n > 100) throw new Error('--target must be in 10..100');
      ap.target_utilization = n;
    }
    if (opts['weekly-protect'] !== undefined) {
      const n = Number(opts['weekly-protect']);
      if (!Number.isFinite(n) || n < 60 || n > 100) throw new Error('--weekly-protect must be in 60..100');
      ap.weekly_protect_used_percent = n;
    }
    if (opts['unlock-hours'] !== undefined) {
      const n = Number(opts['unlock-hours']);
      if (!Number.isFinite(n) || n < 0 || n > 72) throw new Error('--unlock-hours must be in 0..72');
      ap.buffer_unlock_window_hours = n;
    }
    if (opts['drain-hours'] !== undefined) {
      const n = Number(opts['drain-hours']);
      if (!Number.isFinite(n) || n < 0 || n > 72) throw new Error('--drain-hours must be in 0..72');
      ap.drain_window_hours = n;
    }
    if (opts['drain-protect'] !== undefined) {
      const n = Number(opts['drain-protect']);
      if (!Number.isFinite(n) || n < 60 || n > 100) throw new Error('--drain-protect must be in 60..100');
      ap.drain_protect_used_percent = n;
    }
    if (opts['drain-min-remaining'] !== undefined) {
      const n = Number(opts['drain-min-remaining']);
      if (!Number.isFinite(n) || n < 1 || n > 80) throw new Error('--drain-min-remaining must be in 1..80');
      ap.drain_min_remaining_percent = n;
    }
    current.agy_pacing = ap;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_pacing: saved.agy_pacing }, null, 2);
  }

  if (opts.command === 'codex-pacing') {
    const p = { ...(current.pacing || {}) };
    if (opts.days !== undefined) {
      const n = Number(opts.days);
      if (!Number.isFinite(n) || n < 0.1 || n > 30) throw new Error('--days must be a number in 0.1..30');
      p.plan_days = n;
    }
    if (opts.target !== undefined) {
      const n = Number(opts.target);
      if (!Number.isFinite(n) || n < 10 || n > 100) throw new Error('--target must be a number in 10..100');
      p.target_utilization = n;
    }
    if (opts['drain-hours'] !== undefined) {
      const n = Number(opts['drain-hours']);
      if (!Number.isFinite(n) || n < 0 || n > 72) throw new Error('--drain-hours must be in 0..72');
      p.drain_window_hours = n;
    }
    if (opts['drain-min-remaining'] !== undefined) {
      const n = Number(opts['drain-min-remaining']);
      if (!Number.isFinite(n) || n < 1 || n > 80) throw new Error('--drain-min-remaining must be in 1..80');
      p.drain_min_remaining_percent = n;
    }
    for (const [flag, key] of [['ahead-max', 'ahead_max_concurrent'], ['high-max', 'high_max_concurrent'], ['protect-max', 'protect_max_concurrent']]) {
      if (opts[flag] !== undefined) {
        if (String(opts[flag]).toLowerCase() === 'none') { p[key] = null; continue; }
        const n = Number(opts[flag]);
        if (!Number.isFinite(n) || n < 1 || n > 50) throw new Error(`--${flag} must be 1..50 or none`);
        p[key] = Math.floor(n);
      }
    }
    if (opts.days === undefined && opts.target === undefined && opts['drain-hours'] === undefined && opts['drain-min-remaining'] === undefined && opts['ahead-max'] === undefined && opts['high-max'] === undefined && opts['protect-max'] === undefined) {
      throw new Error('Specify --days, --target, --drain-hours, --drain-min-remaining, --ahead-max, --high-max, or --protect-max');
    }
    current.pacing = p;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, pacing: saved.pacing }, null, 2);
  }

  if (opts.command === 'codex-sprint') {
    if (opts.on && opts.off) throw new Error('Cannot pass both --on and --off');
    if (opts['include-agy'] && opts['no-include-agy']) throw new Error('Cannot pass both --include-agy and --no-include-agy');

    const patch = {};
    let configChanged = false;
    const parseBoolStr = (raw, flag) => {
      const s = String(raw).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(s)) return true;
      if (['false', '0', 'no', 'off'].includes(s)) return false;
      throw new Error(`--${flag} must be true or false`);
    };
    if (opts.hours !== undefined) {
      const n = Number(opts.hours);
      if (!Number.isFinite(n) || n < 1 || n > 72) throw new Error('--hours must be a number in 1..72');
      patch.ttl_hours = Math.round(n * 100) / 100;
      configChanged = true;
    }
    if (opts.model !== undefined) {
      const m = String(opts.model).trim();
      patch.model = (!m || m.toLowerCase() === 'auto' || m.toLowerCase() === 'null') ? null : m.slice(0, 120);
      configChanged = true;
    }
    if (opts.effort !== undefined) {
      const e = String(opts.effort).trim().toLowerCase();
      if (!['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(e)) {
        throw new Error('--effort must be low, medium, high, xhigh, max, or ultra');
      }
      patch.reasoning_effort = e;
      configChanged = true;
    }
    if (opts.speed !== undefined) {
      const sp = String(opts.speed).trim().toLowerCase();
      if (!['default', 'fast'].includes(sp)) throw new Error('--speed must be default or fast');
      patch.speed_tier = sp;
      configChanged = true;
    }
    if (opts['slowdown-remaining'] !== undefined) {
      const n = Number(opts['slowdown-remaining']);
      if (!Number.isFinite(n) || n < 0 || n > 99) throw new Error('--slowdown-remaining must be a number in 0..99');
      patch.slowdown_remaining_percent = Math.round(n * 100) / 100;
      configChanged = true;
    }
    if (opts['drop-reset'] !== undefined) {
      const n = Number(opts['drop-reset']);
      if (!Number.isFinite(n) || n < 1 || n > 99) throw new Error('--drop-reset must be a number in 1..99');
      patch.usage_drop_reset_percent = Math.round(n * 100) / 100;
      configChanged = true;
    }
    if (opts['include-agy']) {
      patch.override_locked_agy = true;
      configChanged = true;
    } else if (opts['no-include-agy']) {
      patch.override_locked_agy = false;
      configChanged = true;
    }
    if (opts['allow-review-only'] !== undefined) {
      patch.allow_review_only_model = parseBoolStr(opts['allow-review-only'], 'allow-review-only');
      configChanged = true;
    }

    const wasEnabledOnEntry = Boolean(current.codex_sprint?.enabled);
    const { scope } = resolveScopeForPath(settings, opts.project || opts.cwd);
    let codexPacing = { available: false };
    try {
      if (opts.refresh && settings && scope?.data) {
        const broker = new Broker(scope);
        const q = await broker.quota({ refresh: true });
        codexPacing = q.codex_pacing || { available: false };
      } else {
        const snap = resolveSharedQuotaSnapshot(scope, resolveProjectPolicy(current, scope), { policyPath: policyFile });
        codexPacing = snap.codexPacing || { available: false };
      }
    } catch {}

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const latestPolicy = (policyFile && fs.existsSync(policyFile))
      ? loadRoutingPolicy(policyFile, { forceReload: true, nowMs })
      : { ...current };

    if (opts.on) {
      if (codexIsExhausted(codexPacing)) {
        throw new Error('[CODEX_SPRINT_REJECTED] Codex 当前周额度已 100% 耗尽或硬受限，禁止开启冲刺模式（防止静默消耗额外 Credits）。');
      }
      const next = { ...DEFAULT_CODEX_SPRINT, ...(latestPolicy.codex_sprint || {}), ...patch };
      const curUsed = (codexPacing?.available && typeof codexPacing.used_percent === 'number' && Number.isFinite(codexPacing.used_percent))
        ? Math.round(codexPacing.used_percent * 100) / 100
        : null;
      next.enabled = true;
      next.enabled_at = nowIso;
      next.expires_at = new Date(nowMs + next.ttl_hours * 3600000).toISOString();
      next.baseline_resets_at = codexPacing?.resets_at || null;
      next.opened_used_percent = curUsed;
      next.peak_used_percent = curUsed;
      next.auto_disabled_at = null;
      next.auto_disabled_reason = null;
      const saved = saveRoutingPolicy(policyFile, { ...latestPolicy, codex_sprint: next }, { nowMs });
      const status = evaluateCodexSprintState({ codexSprint: saved.codex_sprint, codexPacing, nowMs });
      return JSON.stringify({ state: 'enabled', policy_path: saved.path, codex_sprint: saved.codex_sprint, status, codex_pacing: codexPacing }, null, 2);
    }

    if (opts.off) {
      const next = { ...DEFAULT_CODEX_SPRINT, ...(latestPolicy.codex_sprint || {}), ...patch };
      next.enabled = false;
      next.auto_disabled_at = nowIso;
      next.auto_disabled_reason = 'manual_off';
      const saved = saveRoutingPolicy(policyFile, { ...latestPolicy, codex_sprint: next }, { nowMs });
      const status = evaluateCodexSprintState({ codexSprint: saved.codex_sprint, codexPacing, nowMs });
      return JSON.stringify({ state: 'disabled', policy_path: saved.path, codex_sprint: saved.codex_sprint, status, codex_pacing: codexPacing }, null, 2);
    }

    const preStatus = reconcileCodexSprintState({ policyPath: policyFile, policy: latestPolicy, codexPacing, nowMs });
    const autoUpdated = Boolean(preStatus.persisted_update || (wasEnabledOnEntry && !latestPolicy.codex_sprint?.enabled));

    let effectivePolicy = latestPolicy;
    let status = preStatus;
    if (configChanged) {
      const next = { ...DEFAULT_CODEX_SPRINT, ...(latestPolicy.codex_sprint || {}), ...patch };
      if (opts.hours !== undefined && latestPolicy.codex_sprint?.enabled === true && preStatus.active === true) {
        next.expires_at = new Date(nowMs + next.ttl_hours * 3600000).toISOString();
      }
      effectivePolicy = saveRoutingPolicy(policyFile, { ...latestPolicy, codex_sprint: next }, { nowMs });
      status = reconcileCodexSprintState({ policyPath: policyFile, policy: effectivePolicy, codexPacing, nowMs });
    }
    return JSON.stringify({
      state: autoUpdated ? 'auto_updated' : (configChanged ? 'updated' : 'current'),
      policy_path: policyFile,
      codex_sprint: effectivePolicy.codex_sprint,
      status,
      codex_pacing: codexPacing
    }, null, 2);
  }

  if (opts.command === 'agy-review-gate') {
    const level = opts.level !== undefined ? String(opts.level).trim().toLowerCase() : undefined;
    if (level !== undefined && !['off', 'advisory', 'strict'].includes(level)) throw new Error('--level must be off, advisory, or strict');
    if (opts.project) {
      if (!level) throw new Error('--level is required when setting a project override');
      const target = fs.existsSync(opts.project) ? fs.realpathSync(opts.project) : path.resolve(opts.project);
      current.projects[target] = { ...(current.projects[target] || {}), agy_review_gate: level };
    } else {
      current.agy_guard = { ...(current.agy_guard || {}) };
      if (level !== undefined) current.agy_guard.review_gate = level;
    }
    if (opts['valid-hours'] !== undefined) {
      const n = Number(opts['valid-hours']);
      if (!Number.isFinite(n) || n < 1 || n > 168) throw new Error('--valid-hours must be in 1..168');
      current.agy_guard = { ...(current.agy_guard || {}), review_valid_hours: n };
    }
    if (opts['max-same'] !== undefined) {
      const n = Number(opts['max-same']);
      if (!Number.isFinite(n) || n < 0 || n > 20) throw new Error('--max-same must be in 0..20');
      current.agy_guard = { ...(current.agy_guard || {}), max_same_error_failures: Math.floor(n) };
    }
    if (opts['max-total'] !== undefined) {
      const n = Number(opts['max-total']);
      if (!Number.isFinite(n) || n < 0 || n > 50) throw new Error('--max-total must be in 0..50');
      current.agy_guard = { ...(current.agy_guard || {}), max_consecutive_failures: Math.floor(n) };
    }
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_guard: saved.agy_guard, projects: saved.projects }, null, 2);
  }

  if (opts.command === 'reset-agy-guard') {
    const stateFile = defaultGuardStatePath(policyFile, settings);
    const next = resetAgyGuard(stateFile, opts.conversation || null);
    return JSON.stringify({ state: 'reset', guard_state_path: stateFile, conversation: opts.conversation || 'all', remaining_conversations: Object.keys(next.conversations).length }, null, 2);
  }

  if (opts.command === 'quant-thinking') {
    if (!opts.clear && !opts.model && opts.general === undefined && opts.backups === undefined) {
      throw new Error('Specify --model NAME, --general NAME, --backups A,B, or --clear');
    }
    const next = { ...(current.thinking_models || { general: null, quant: null, backups: [] }) };
    if (opts.clear) {
      next.quant = null;
      next.general = null;
      next.backups = [];
    } else {
      if (opts.model !== undefined) next.quant = String(opts.model).trim() || null;
      if (opts.general !== undefined) next.general = String(opts.general).trim() || null;
      if (opts.backups !== undefined) {
        next.backups = String(opts.backups).split(',').map(s => s.trim()).filter(Boolean);
      }
    }
    current.thinking_models = next;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, thinking_models: saved.thinking_models }, null, 2);
  }

  if (opts.command === 'pool') {
    const name = String(opts.name || '').trim().toLowerCase();
    if (!name) throw new Error('--name is required');
    current.agy_model_pools = { ...(current.agy_model_pools || {}) };
    if (opts.remove) {
      delete current.agy_model_pools[name];
      const saved = saveRoutingPolicy(policyFile, current);
      return JSON.stringify({ state: 'updated', policy_path: saved.path, removed: name, agy_model_pools: saved.agy_model_pools }, null, 2);
    }
    const prev = current.agy_model_pools[name] || { match: name, weekly_protect_used_percent: 90, window_5h_caution_percent: 75, window_5h_protect_percent: 88, manual_snapshot: null, cooldown: null };
    const next = { ...prev };
    if (opts.match !== undefined) next.match = String(opts.match).trim().toLowerCase() || name;
    const parseRange = (k, min, max) => {
      const n = Number(opts[k]);
      if (!Number.isFinite(n) || n < min || n > max) throw new Error(`--${k} must be in ${min}..${max}`);
      return n;
    };
    if (opts['weekly-protect'] !== undefined) next.weekly_protect_used_percent = parseRange('weekly-protect', 50, 100);
    if (opts['drain-hours'] !== undefined) next.drain_window_hours = parseRange('drain-hours', 0, 72);
    if (opts['drain-protect'] !== undefined) next.drain_protect_used_percent = parseRange('drain-protect', 50, 100);
    if (opts['unlock-hours'] !== undefined) next.buffer_unlock_window_hours = parseRange('unlock-hours', 0, 72);
    if (opts['5h-caution'] !== undefined) next.window_5h_caution_percent = parseRange('5h-caution', 30, 99);
    if (opts['5h-protect'] !== undefined) next.window_5h_protect_percent = parseRange('5h-protect', 40, 100);
    if (opts['tokens-5h'] !== undefined) {
      const n = Number(opts['tokens-5h']);
      if (!Number.isFinite(n) || n <= 0) throw new Error('--tokens-5h must be positive');
      next.window_5h_tokens = Math.floor(n);
    }
    if (opts['tokens-7d'] !== undefined) {
      const n = Number(opts['tokens-7d']);
      if (!Number.isFinite(n) || n <= 0) throw new Error('--tokens-7d must be positive');
      next.window_7d_tokens = Math.floor(n);
    }
    if (opts['bucket-5h'] !== undefined) next.bucket_5h = String(opts['bucket-5h']).trim() || null;
    if (opts['bucket-7d'] !== undefined) next.bucket_7d = String(opts['bucket-7d']).trim() || null;
    if (opts['default-model'] !== undefined) next.default_model = String(opts['default-model']).trim() || null;
    if (opts['review-model'] !== undefined) next.review_model = String(opts['review-model']).trim() || null;
    if (opts['clear-snapshot']) {
      next.manual_snapshot = null;
    } else if (opts['weekly-used'] !== undefined || opts['5h-used'] !== undefined || opts['weekly-reset'] !== undefined || opts['5h-reset'] !== undefined) {
      const snap = next.manual_snapshot || {};
      const parseIso = k => {
        if (opts[k] === undefined) return undefined;
        const ms = Date.parse(opts[k]);
        if (!Number.isFinite(ms)) throw new Error(`--${k} must be a valid ISO timestamp`);
        return new Date(ms).toISOString();
      };
      next.manual_snapshot = {
        recorded_at: new Date().toISOString(),
        weekly_used_percent: opts['weekly-used'] !== undefined ? parseRange('weekly-used', 0, 100) : (snap.weekly_used_percent ?? null),
        weekly_resets_at: parseIso('weekly-reset') ?? snap.weekly_resets_at ?? null,
        five_hour_used_percent: opts['5h-used'] !== undefined ? parseRange('5h-used', 0, 100) : (snap.five_hour_used_percent ?? null),
        five_hour_resets_at: parseIso('5h-reset') ?? snap.five_hour_resets_at ?? null
      };
    }
    current.agy_model_pools[name] = next;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, pool: saved.agy_model_pools[name] }, null, 2);
  }

  if (opts.command === 'pool-run') {
    const poolName = String(opts.pool || '').trim().toLowerCase();
    if (!poolName) throw new Error('--pool is required for pool-run');
    const cwd = opts.cwd ? path.resolve(opts.cwd) : (settings?.project || process.cwd());
    const promptText = opts['prompt-file']
      ? fs.readFileSync(path.resolve(opts['prompt-file']), 'utf8')
      : (opts.prompt || '');
    const resolvedPoolScope = resolveScopeForPath(settings, cwd);
    const scope = resolvedPoolScope.matched
      ? resolvedPoolScope.scope
      : { project: cwd, data: resolvedPoolScope.scope?.data || null, review_category: 'general', unregistered: true };
    const guardCooldown = readGuardQuotaCooldown(defaultGuardStatePath(policyFile, scope));
    const projectPolicy = { ...resolveProjectPolicy(current, scope), ...(guardCooldown ? { guard_quota_cooldown: guardCooldown } : {}) };
    const snap = resolveSharedQuotaSnapshot(scope, projectPolicy, { policyPath: policyFile });
    const res = await runAgyPoolTaskAsync({
      poolName,
      model: opts.model,
      execMode: opts['exec-mode'] || 'plan',
      cwd,
      prompt: promptText,
      promptFile: opts['prompt-file'] ? path.resolve(opts['prompt-file']) : null,
      conversationId: opts.conversation,
      force: opts.force === true,
      timeoutMs: opts['timeout-ms'] ? Number(opts['timeout-ms']) : 600000,
      projectPolicy,
      codexPacing: snap.codexPacing,
      agyUsage: snap.agyUsage,
      agyExternal: snap.agyExternal,
      agyBin: opts['agy-bin']
    });
    if (!res.ok) {
      process.exitCode = res.blocked ? 2 : 1;
    } else if (opts['prompt-file']) {
      const resolvedHandoffDir = resolveHandoffDir(current, scope, cwd, { policyPath: policyFile });
      const handoffRoots = [
        current.handoff?.storage_dir,
        scope?.data ? path.join(scope.data, 'handoffs') : null,
        resolvedHandoffDir ? path.dirname(resolvedHandoffDir) : null,
        policyFile ? path.join(path.dirname(policyFile), 'handoffs') : null
      ].filter(Boolean);
      const cleaned = cleanupConsumedEphemeralPromptFile(path.resolve(opts['prompt-file']), handoffRoots);
      if (cleaned.cleaned) res.cleaned_prompt_file = true;
    }
    return JSON.stringify(res, null, 2);
  }

  if (opts.command === 'claude-status' || opts.command === 'external-claude') {
    const parseBoolFlag = (raw, flagName) => {
      const s = String(raw).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(s)) return true;
      if (['false', '0', 'no', 'off'].includes(s)) return false;
      throw new Error(`--${flagName} must be true or false`);
    };
    const nextEc = { ...(current.external_claude || {}) };
    let changed = false;
    if (opts.mode !== undefined) {
      const m = String(opts.mode).trim().toLowerCase();
      if (!['auto', 'enabled', 'disabled'].includes(m)) throw new Error('--mode must be auto, enabled, or disabled');
      nextEc.mode = m;
      changed = true;
    }
    if (opts['clear-binary']) {
      nextEc.binary = null;
      changed = true;
    } else if (opts.binary !== undefined) {
      const b = String(opts.binary).trim();
      nextEc.binary = b || null;
      changed = true;
    }
    if (opts['exec-mode'] !== undefined) {
      nextEc.default_exec_mode = normalizeExternalClaudeExecMode(opts['exec-mode']).exec_mode;
      changed = true;
    }
    if (opts['clear-model']) {
      nextEc.default_model = null;
      changed = true;
    } else if (opts.model !== undefined) {
      nextEc.default_model = String(opts.model).trim() || null;
      changed = true;
    }
    if (opts['clear-effort']) {
      nextEc.default_effort = null;
      changed = true;
    } else if (opts.effort !== undefined) {
      const e = String(opts.effort).trim().toLowerCase();
      if (!EXTERNAL_CLAUDE_EFFORTS.has(e)) throw new Error('--effort must be low, medium, high, xhigh, or max');
      nextEc.default_effort = e;
      changed = true;
    }
    if (opts['disable-hooks'] !== undefined) {
      nextEc.disable_hooks = parseBoolFlag(opts['disable-hooks'], 'disable-hooks');
      changed = true;
    }
    if (opts['disable-mcp'] !== undefined) {
      nextEc.disable_mcp = parseBoolFlag(opts['disable-mcp'], 'disable-mcp');
      changed = true;
    }
    if (opts['allow-direct-cli'] !== undefined) {
      nextEc.allow_direct_cli = parseBoolFlag(opts['allow-direct-cli'], 'allow-direct-cli');
      changed = true;
    }
    if (opts['use-for-diff-review'] !== undefined) {
      nextEc.use_for_diff_review = parseBoolFlag(opts['use-for-diff-review'], 'use-for-diff-review');
      changed = true;
    }
    if (opts['timeout-ms'] !== undefined) {
      const n = Number(opts['timeout-ms']);
      if (!Number.isInteger(n) || n < 5000 || n > 1800000) throw new Error('--timeout-ms must be an integer in 5000..1800000');
      nextEc.timeout_ms = n;
      changed = true;
    }
    for (const [flagName, fieldName, min, max] of [
      ['network-cooldown-minutes', 'network_cooldown_minutes', 1, 240],
      ['network-cooldown-threshold', 'network_cooldown_threshold', 1, 10],
      ['rate-limit-initial-seconds', 'rate_limit_initial_seconds', 10, 1800],
      ['rate_limit_escalation_threshold', 'rate_limit_escalation_threshold', 2, 20],
      ['forbidden-block-threshold', 'forbidden_block_threshold', 1, 10]
    ]) {
      const cliFlag = flagName.replace(/_/g, '-');
      if (opts[cliFlag] !== undefined) {
        const n = Number(opts[cliFlag]);
        if (!Number.isInteger(n) || n < min || n > max) {
          throw new Error(`--${cliFlag} must be an integer in ${min}..${max}`);
        }
        nextEc[fieldName] = n;
        changed = true;
      }
    }
    const effectivePolicy = changed ? saveRoutingPolicy(policyFile, { ...current, external_claude: nextEc }) : current;
    const detected = inspectExternalClaudeConfig({
      binary: effectivePolicy.external_claude?.binary || opts['claude-bin'],
      policy: effectivePolicy,
      claudeHomeDir: opts['claude-home'],
      claudeSettingsPath: opts['claude-settings']
    });
    const healthScope = settings?.projects?.[0] || settings || null;
    const healthFile = defaultExternalClaudeHealthPath(policyFile, healthScope);
    if (opts['reset-health']) {
      resetExternalClaudeHealth(healthFile, Date.now(), {
        reason: 'manual_reset',
        configFingerprint: detected.config_fingerprint,
        providerHost: detected.provider_host,
        activeModel: detected.active_model
      });
    }
    const health = evaluateExternalClaudeHealth(healthFile, detected, effectivePolicy.external_claude);
    return JSON.stringify({
      state: changed ? 'updated' : (opts['reset-health'] ? 'health_reset' : 'current'),
      policy_path: policyFile,
      health_file: healthFile,
      external_claude: effectivePolicy.external_claude,
      detected,
      health
    }, null, 2);
  }

  if (opts.command === 'claude-run') {
    const cwd = opts.cwd ? path.resolve(opts.cwd) : (settings?.project || process.cwd());
    const promptText = opts['prompt-file']
      ? fs.readFileSync(path.resolve(opts['prompt-file']), 'utf8')
      : (opts.prompt || '');
    const resolvedScope = resolveScopeForPath(settings, cwd);
    const scope = resolvedScope.matched
      ? resolvedScope.scope
      : { project: cwd, data: resolvedScope.scope?.data || null, review_category: 'general', unregistered: true };
    const projectPolicy = resolveProjectPolicy(current, scope);
    let parsedTimeoutMs;
    if (opts['timeout-ms'] !== undefined) {
      const n = Number(opts['timeout-ms']);
      if (!Number.isInteger(n) || n < 1000 || n > 1800000) {
        throw new Error('--timeout-ms must be an integer in 1000..1800000');
      }
      parsedTimeoutMs = n;
    }
    const healthFile = defaultExternalClaudeHealthPath(policyFile, scope);
    const res = await runExternalClaudeTaskAsync({
      cwd,
      prompt: promptText,
      promptFile: opts['prompt-file'] ? path.resolve(opts['prompt-file']) : null,
      execMode: opts['exec-mode'],
      model: opts.model,
      effort: opts.effort,
      resume: opts.resume,
      ephemeral: opts.ephemeral === true,
      addDirs: opts['add-dir'],
      tools: opts.tools,
      allowedTools: opts['allowed-tools'],
      disallowedTools: opts['disallowed-tools'],
      appendSystemPrompt: opts['append-system-prompt'],
      maxBudgetUsd: opts['max-budget-usd'],
      disableHooks: opts['keep-hooks'] ? false : undefined,
      disableMcp: opts['keep-mcp'] ? false : undefined,
      timeoutMs: parsedTimeoutMs,
      claudeBin: opts['claude-bin'],
      binary: opts.binary,
      force: opts.force === true,
      healthFile,
      projectPolicy,
      claudeHomeDir: opts['claude-home'],
      claudeSettingsPath: opts['claude-settings']
    });
    if (!res.ok) {
      process.exitCode = res.blocked ? 2 : 1;
    } else if (opts['prompt-file']) {
      const resolvedHandoffDir = resolveHandoffDir(current, scope, cwd, { policyPath: policyFile });
      const handoffRoots = [
        current.handoff?.storage_dir,
        scope?.data ? path.join(scope.data, 'handoffs') : null,
        resolvedHandoffDir ? path.dirname(resolvedHandoffDir) : null,
        policyFile ? path.join(path.dirname(policyFile), 'handoffs') : null
      ].filter(Boolean);
      const cleaned = cleanupConsumedEphemeralPromptFile(path.resolve(opts['prompt-file']), handoffRoots);
      if (cleaned.cleaned) res.cleaned_prompt_file = true;
    }
    return JSON.stringify(res, null, 2);
  }

  if (opts.command === 'agy-models') {
    if (opts.clear) {
      current.agy_host_models = { standard: null, complex: null, expert: null };
      const saved = saveRoutingPolicy(policyFile, current);
      return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_host_models: saved.agy_host_models }, null, 2);
    }
    const nextModels = { ...(current.agy_host_models || { standard: null, complex: null, expert: null }) };
    let changed = false;
    for (const key of ['standard', 'complex', 'expert']) {
      if (opts[key] !== undefined) {
        nextModels[key] = String(opts[key]).trim() || null;
        changed = true;
      }
    }
    if (!changed) throw new Error('Specify at least one of --standard, --complex, --expert, or --clear');
    current.agy_host_models = nextModels;
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_host_models: saved.agy_host_models }, null, 2);
  }

  if (opts.command === 'tier') {
    const nextTiers = { ...current.agy_tiers };
    for (const key of ['simple', 'standard', 'complex', 'expert']) {
      if (opts[key] !== undefined) nextTiers[key] = normalizeSubagentModel(opts[key]);
    }
    current.agy_tiers = nextTiers;
    if (opts.standard !== undefined) current.subagent_default_model = nextTiers.standard;
    if (opts.simple !== undefined) current.subagent_research_model = nextTiers.simple;
    if (opts['enforce-low-cost'] !== undefined) {
      if (!['true', 'false'].includes(String(opts['enforce-low-cost']).toLowerCase())) throw new Error('--enforce-low-cost must be true or false');
      current.enforce_subagent_low_cost = String(opts['enforce-low-cost']).toLowerCase() === 'true';
    }
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, agy_tiers: saved.agy_tiers, subagent_default_model: saved.subagent_default_model, subagent_research_model: saved.subagent_research_model, enforce_subagent_low_cost: saved.enforce_subagent_low_cost }, null, 2);
  }

  if (opts.command === 'cooldown') {
    const engine = String(opts.engine || '').trim().toLowerCase();
    const mapped = engine === 'antigravity' ? 'agy' : engine;
    if (!['codex', 'agy'].includes(mapped)) throw new Error('--engine must be codex or agy');
    const minutes = Number(opts.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 10080) throw new Error('--minutes must be in 1..10080');
    current.cooldowns = { ...(current.cooldowns || {}), [mapped]: { until: new Date(Date.now() + minutes * 60000).toISOString(), reason: opts.reason || 'manual cooldown' } };
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, cooldowns: saved.cooldowns }, null, 2);
  }

  if (opts.command === 'clear-cooldown') {
    const engine = String(opts.engine || '').trim().toLowerCase();
    const mapped = engine === 'antigravity' ? 'agy' : engine;
    if (!['codex', 'agy'].includes(mapped)) throw new Error('--engine must be codex or agy');
    current.cooldowns = { ...(current.cooldowns || {}), [mapped]: null };
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({ state: 'updated', policy_path: saved.path, cooldowns: saved.cooldowns }, null, 2);
  }

  if (opts.command === 'global-guard') {
    if (opts.enabled === undefined) {
      return JSON.stringify({
        state: 'current',
        policy_path: policyFile,
        apply_to_unregistered_projects: Boolean(current.apply_to_unregistered_projects)
      }, null, 2);
    }
    const rawVal = String(opts.enabled).trim().toLowerCase();
    if (!['true', 'false', '1', '0', 'on', 'off'].includes(rawVal)) {
      throw new Error('--enabled must be true or false');
    }
    current.apply_to_unregistered_projects = ['true', '1', 'on'].includes(rawVal);
    const saved = saveRoutingPolicy(policyFile, current);
    return JSON.stringify({
      state: 'updated',
      policy_path: saved.path,
      apply_to_unregistered_projects: saved.apply_to_unregistered_projects
    }, null, 2);
  }

  if (opts.command === 'params') {
    const action = (opts.action || 'list').toLowerCase();
    if (action === 'list') {
      const items = listParams(current, opts.group || null);
      return JSON.stringify({ policy_path: policyFile, groups: PARAM_GROUPS, count: items.length, params: items }, null, 2);
    }
    if (action === 'get') {
      if (!opts.key) throw new Error('--key is required (e.g. --key agy_pacing.buffer_unlock_window_hours)');
      const item = listParams(current).find(p => p.key === opts.key);
      if (!item) throw new Error(`Unknown parameter "${opts.key}". Run "Mode.ps1 params list" to see all keys.`);
      return JSON.stringify({ policy_path: policyFile, ...item }, null, 2);
    }
    if (action === 'set') {
      if (!opts.key) throw new Error('--key is required');
      if (opts.value === undefined) throw new Error('--value is required');
      const wasSprintEnabled = Boolean(current.codex_sprint?.enabled);
      const { policy: updated, spec, value } = setParamValue(current, opts.key, opts.value);
      if (spec.key === 'codex_sprint.enabled') {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const cs = { ...DEFAULT_CODEX_SPRINT, ...(updated.codex_sprint || {}) };
        if (value === true) {
          const { scope } = resolveScopeForPath(settings, opts.project || opts.cwd);
          let codexPacing = { available: false };
          try {
            const snap = resolveSharedQuotaSnapshot(scope, resolveProjectPolicy(current, scope), { policyPath: policyFile, nowMs });
            codexPacing = snap.codexPacing || { available: false };
          } catch {}
          if (codexIsExhausted(codexPacing)) {
            throw new Error('[CODEX_SPRINT_REJECTED] Codex 当前周额度已 100% 耗尽或硬受限，禁止开启冲刺模式（防止静默消耗额外 Credits）。');
          }
          const preState = evaluateCodexSprintState({ codexSprint: current.codex_sprint, codexPacing, nowMs });
          if (!wasSprintEnabled || !preState.active) {
            const curUsed = (codexPacing?.available && typeof codexPacing.used_percent === 'number' && Number.isFinite(codexPacing.used_percent))
              ? Math.round(codexPacing.used_percent * 100) / 100
              : null;
            cs.enabled = true;
            cs.enabled_at = nowIso;
            cs.expires_at = new Date(nowMs + cs.ttl_hours * 3600000).toISOString();
            cs.baseline_resets_at = codexPacing?.resets_at || null;
            cs.opened_used_percent = curUsed;
            cs.peak_used_percent = curUsed;
            cs.auto_disabled_at = null;
            cs.auto_disabled_reason = null;
            updated.codex_sprint = cs;
          } else if (preState.needs_snapshot_update) {
            cs.enabled = true;
            cs.enabled_at = preState.next_enabled_at ?? cs.enabled_at;
            cs.expires_at = preState.next_expires_at ?? cs.expires_at;
            cs.baseline_resets_at = preState.next_baseline_resets_at ?? cs.baseline_resets_at;
            cs.opened_used_percent = preState.next_opened_used_percent ?? cs.opened_used_percent;
            cs.peak_used_percent = preState.next_peak_used_percent ?? cs.peak_used_percent;
            updated.codex_sprint = cs;
          }
        } else if (value === false && wasSprintEnabled) {
          cs.enabled = false;
          cs.auto_disabled_at = nowIso;
          cs.auto_disabled_reason = 'manual_off';
          updated.codex_sprint = cs;
        }
      }
      const saved = saveRoutingPolicy(policyFile, updated);
      return JSON.stringify({ state: 'updated', policy_path: saved.path, key: spec.key, value: getParamValue(saved, spec.key), requested: value, unit: spec.unit, desc: spec.desc }, null, 2);
    }
    if (action === 'reset') {
      if (opts.all) {
        let next = current;
        for (const item of listParams(current)) {
          next = resetParamValue(next, item.key).policy;
        }
        const saved = saveRoutingPolicy(policyFile, next);
        return JSON.stringify({ state: 'reset_all', policy_path: saved.path, count: listParams(saved).length }, null, 2);
      }
      if (!opts.key) throw new Error('Pass --key KEY or --all');
      const { policy: updated, spec } = resetParamValue(current, opts.key);
      const saved = saveRoutingPolicy(policyFile, updated);
      return JSON.stringify({ state: 'reset', policy_path: saved.path, key: spec.key, value: getParamValue(saved, spec.key), default: spec.default }, null, 2);
    }
    if (action === 'export') {
      const template = buildDefaultTemplate();
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
        return JSON.stringify({ state: 'exported', out: outPath, groups: PARAM_GROUPS }, null, 2);
      }
      return JSON.stringify(template, null, 2);
    }
    throw new Error(`Unknown params action "${action}"; expected list, get, set, reset, or export`);
  }

  if (opts.command === 'handoff') {
    const { cwd, scope, scopes } = resolveScopeForPath(settings, opts.project || opts.cwd);
    const projectPolicy = resolveProjectPolicy(current, scope);
    const res = await executeHandoff({
      projectRoot: cwd,
      scope,
      scopes,
      projectPolicy,
      policyPath: policyFile,
      content: opts.content,
      contentFile: opts['content-file'],
      title: opts.title,
      model: opts.model,
      hostModel: opts['host-model'],
      conversationId: opts.conversation,
      projectId: opts['project-id'],
      storageDir: opts['storage-dir'],
      archiveOld: opts['no-archive-old'] === true ? false : (opts['archive-old'] === true ? true : undefined),
      force: opts.force === true,
      dryRun: opts['dry-run'] === true
    });
    if (!res.ok) process.exitCode = res.blocked ? 2 : 1;
    return JSON.stringify(res, null, 2);
  }

  if (opts.command === 'recall') {
    if (!opts.query) throw new Error('--query is required for recall');
    const { cwd, scope } = resolveScopeForPath(settings, opts.project || opts.cwd);
    const projectPolicy = resolveProjectPolicy(current, scope);
    const res = recallHistory({
      projectRoot: cwd,
      query: opts.query,
      limit: opts.limit ? Number(opts.limit) : 5,
      deep: opts.deep === true,
      policy: projectPolicy,
      scope,
      policyPath: policyFile,
      options: {
        storageDir: opts['storage-dir'],
        conversationId: opts.conversation
      }
    });
    return JSON.stringify(res, null, 2);
  }

  if (opts.command === 'review-diff') {
    const { cwd, matched, scope } = resolveScopeForPath(settings, opts.project || opts.cwd);
    const effectiveScope = matched
      ? scope
      : { project: cwd, data: scope?.data || null, review_category: 'general', unregistered: true };
    const guardCooldown = readGuardQuotaCooldown(defaultGuardStatePath(policyFile, effectiveScope));
    const projectPolicy = { ...resolveProjectPolicy(current, effectiveScope), ...(guardCooldown ? { guard_quota_cooldown: guardCooldown } : {}) };
    let codexExhausted = !matched;
    let codexPacing = null;
    let agyPacing = null;
    let agyModelPools = null;
    try {
      const snap = resolveSharedQuotaSnapshot(effectiveScope, projectPolicy, { policyPath: policyFile });
      codexPacing = snap.codexPacing;
      agyPacing = evaluateAgyPacing({
        agyUsage: snap.agyUsage,
        agyExternal: snap.agyExternal,
        agyHealth: snap.agyHealth,
        projectPolicy,
        codexPacing: snap.codexPacing
      });
      agyModelPools = evaluateAgyModelPools({
        agyUsage: snap.agyUsage,
        agyExternal: snap.agyExternal,
        projectPolicy,
        codexPacing: snap.codexPacing
      });
      if (matched) codexExhausted = codexIsExhausted(snap.codexPacing);
    } catch {}
    const res = buildReviewDiffPacket({
      projectRoot: cwd,
      scope: effectiveScope,
      projectPolicy,
      policyPath: policyFile,
      storageDir: opts['storage-dir'],
      goal: opts.goal,
      testSummary: opts['test-summary'],
      modelName: opts.model || '',
      conversationId: opts.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
      markReviewed: opts['mark-reviewed'] === true,
      codexExhausted,
      codexPacing,
      agyPacing,
      agyModelPools
    });
    if (!res.ok) process.exitCode = 1;
    return JSON.stringify(res, null, 2);
  }

  throw new Error('Unknown command: ' + opts.command);
}

module.exports = { run, parseArgs };
if (require.main === module) {
  run(process.argv.slice(2)).then(out => console.log(out)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
