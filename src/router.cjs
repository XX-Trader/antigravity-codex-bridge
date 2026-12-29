'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Broker, inside, withinProjectOrWorktree, terminal, executionSandbox } = require('./server.cjs');
const {
  defaultPolicyPath,
  loadRoutingPolicy,
  resolveProjectPolicy,
  evaluateAgyPacing,
  evaluateAgyModelPools,
  evaluateCodexSprintState,
  reconcileCodexSprintState,
  evaluateCodexConcurrencyGate,
  evaluateAgyQuotaGate,
  codexIsExhausted,
  evaluateSubagentCall,
  checkExternalPoolCliMisuse,
  activeCodexTasks,
  decideRoute,
  resolveSharedQuotaSnapshot,
  DEFAULT_EXTERNAL_CLAUDE,
  inspectExternalClaudeConfigCached,
  defaultExternalClaudeHealthPath,
  evaluateExternalClaudeHealth,
  saveAtomic
} = require('./routing-policy.cjs');
const {
  defaultGuardStatePath,
  checkAgyExecutionGate,
  recordToolOutcome,
  readGuardQuotaCooldown
} = require('./agy-guard.cjs');
const { evaluateStopGuard } = require('./stop-guard.cjs');
const { evaluateContextGuard, checkContextStrictWriteBlock, evaluateContextStopAutoHandoff } = require('./context-guard.cjs');
const {
  recordDiffReviewActivity,
  evaluateDiffReviewStopGate,
  buildDiffReviewPromptGuidance
} = require('./diff-review-guard.cjs');
const {
  buildSubagentCleanupReminder,
  evaluateSubagentCleanupStopGate
} = require('./subagent-cleanup-guard.cjs');
const {
  buildOrphanTaskReminder,
  evaluateOrphanTaskStopGate
} = require('./orphan-task-guard.cjs');
const { normalizePathKey } = require('./project-registry.cjs');

const real = p => fs.realpathSync(p);
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const executionTools = ['run_command', 'manage_task', 'send_command_input', 'command_status', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'apply_patch', 'edit_file', 'write_file', 'invoke_subagent', 'define_subagent', 'manage_subagents', 'spawn_agent', 'spawn_subagent', 'delegate_task', 'send_message', 'schedule', 'run_workflow'];
const executionPattern = new RegExp('(?:^|[_/.:-])(?:' + executionTools.join('|') + ')$|subagent|sub_agent', 'i');
const hookMatcher = '(?:^|[_/.:-])(?:codex_(run|sessions|list|wait|result|cancel|quota)|call_mcp_tool|' + executionTools.join('|') + ')$|subagent|sub_agent';
const subagentInvokePattern = /(?:^|[_/.:-])invoke_subagent$/i;
const readOnlySubagentType = args => String(args?.TypeName || args?.typeName || args?.type_name || '').trim().toLowerCase() === 'research';
const isolatedWorkspace = args => ['share', 'branch'].includes(String(args?.Workspace || args?.workspace || '').trim().toLowerCase());

function scopesFor(workspaces, projects) {
  return (projects || []).filter(p => p && p.project && (workspaces || []).some(w => {
    try {
      const root = real(w);
      const proj = real(p.project);
      return same(root, proj) || inside(root, proj) || inside(proj, root) || withinProjectOrWorktree(proj, root);
    } catch { return false; }
  }));
}

function findMatchedSkippedProject(workspaces, skippedProjects) {
  if (!Array.isArray(skippedProjects) || !skippedProjects.length || !Array.isArray(workspaces) || !workspaces.length) return null;
  const wsKeys = workspaces.map(w => normalizePathKey(w)).filter(Boolean);
  if (!wsKeys.length) return null;
  return skippedProjects.find(sp => {
    const spKey = normalizePathKey(sp?.project);
    if (!spKey) return false;
    return wsKeys.some(wk => wk === spKey || wk.startsWith(spKey + path.sep) || spKey.startsWith(wk + path.sep));
  }) || null;
}

function isCodexToolCall(payload) {
  const codexToolRe = /(?:^|[_/.:-])codex_(?:run|start|continue|status|sessions|list|wait|result|cancel|quota)$/i;
  const name = payload?.toolCall?.name || '';
  if (/(?:^|[_/.:-])call_mcp_tool$/i.test(name)) {
    const outer = payload?.toolCall?.args || {};
    const innerName = String(outer.ToolName || outer.toolName || outer.tool_name || '');
    const serverName = String(outer.ServerName || outer.serverName || outer.server_name || '');
    return codexToolRe.test(innerName) || /^codex-executor(?:[-_].*)?$/i.test(serverName.trim());
  }
  return codexToolRe.test(name);
}

function isStrictBridgeOnlyWorkspace(workspaces, options = {}) {
  if (!Array.isArray(workspaces) || !workspaces.length) return false;
  const bridgeRoot = (() => {
    try { return real(options.bridgeRoot || path.resolve(__dirname, '..')); }
    catch { return path.resolve(options.bridgeRoot || path.resolve(__dirname, '..')); }
  })();
  return workspaces.every(w => {
    try {
      const root = real(w);
      return same(root, bridgeRoot) || inside(bridgeRoot, root);
    } catch { return false; }
  });
}

function isBridgeSelfWorkspace(workspaces, options = {}) {
  const bridgeRoot = (() => {
    try { return real(options.bridgeRoot || path.resolve(__dirname, '..')); }
    catch { return path.resolve(options.bridgeRoot || path.resolve(__dirname, '..')); }
  })();
  return (workspaces || []).some(w => {
    try {
      const root = real(w);
      return same(root, bridgeRoot) || inside(root, bridgeRoot) || inside(bridgeRoot, root);
    } catch { return false; }
  });
}

function resolveUnregisteredContext(workspaces, projects, options = {}) {
  if (!Array.isArray(workspaces) || !workspaces.length) return null;
  if (isBridgeSelfWorkspace(workspaces, options)) return null;
  const anchor = projects?.[0] || null;
  const policyPath = options.policyPath || defaultPolicyPath(anchor);
  const rawPolicy = options.policy || loadRoutingPolicy(policyPath, {
    defaultMode: options.defaultMode || 'auto',
    nowMs: options.nowMs,
    reloadIntervalSeconds: options.reloadIntervalSeconds ?? 0
  });
  if (!rawPolicy?.apply_to_unregistered_projects) return null;
  let projectRoot;
  try { projectRoot = real(workspaces[0]); } catch { projectRoot = path.resolve(workspaces[0]); }
  const scope = { project: projectRoot, data: anchor?.data || null, review_category: 'general', unregistered: true };
  const baseResolved = resolveProjectPolicy(rawPolicy, scope);
  const policy = {
    ...baseResolved,
    mode: 'agy',
    mode_source: 'unregistered_local_agy',
    agy_guard: { ...(baseResolved.agy_guard || {}), review_gate: 'off' }
  };
  return { rawPolicy, policyPath, selected: { scope, policy } };
}

function effectiveScopePolicy(scopes, options = {}) {
  const first = scopes[0];
  const policyPath = options.policyPath || defaultPolicyPath(first);
  const policy = options.policy || loadRoutingPolicy(policyPath, {
    defaultMode: options.defaultMode || 'auto',
    nowMs: options.nowMs,
    reloadIntervalSeconds: options.reloadIntervalSeconds ?? 0
  });
  const resolved = scopes.map(scope => ({ scope, policy: resolveProjectPolicy(policy, scope) }));
  // If any matched workspace is locked to codex-only, keep the stricter lock.
  const locked = resolved.find(item => item.policy.mode === 'codex');
  return { rawPolicy: policy, policyPath, selected: locked || resolved[0] };
}

function isReadOnlyTaskStatusCall(name, args = {}) {
  if (/(?:^|[_/.:-])command_status$/i.test(name)) return true;
  const action = String(args.Action || args.action || '').trim().toLowerCase();
  if (/(?:^|[_/.:-])manage_task$/i.test(name) && ['list', 'status'].includes(action)) return true;
  if (/(?:^|[_/.:-])manage_subagents$/i.test(name) && action === 'list') return true;
  return false;
}

function bindOrigin(payload, projects, options = {}) {
  const name = payload?.toolCall?.name || '';
  if (/(?:^|[_/.:-])call_mcp_tool$/.test(name)) {
    const outer = payload.toolCall.args || {}, key = Object.hasOwn(outer, 'Arguments') ? 'Arguments' : 'arguments';
    const innerName = outer.ToolName || outer.toolName || outer.tool_name || '';
    const args = outer[key] || {};
    if (typeof args !== 'object' || Array.isArray(args)) return { decision: 'deny', reason: 'MCP Arguments 必须是对象，未执行。' };
    const result = bindOrigin({ ...payload, toolCall: { name: innerName, args } }, projects, options);
    return result.overwrite ? { ...result, overwrite: { [key]: { ...args, ...result.overwrite } } } : result;
  }
  const match = name.match(/(?:^|[_/.:-])(codex_run|codex_sessions|codex_list|codex_wait|codex_result|codex_cancel|codex_quota)$/);
  if (!match) {
    const workspaces = payload.workspacePaths || [];
    const scopes = scopesFor(workspaces, projects);
    if (!executionPattern.test(name)) return { decision: 'allow' };
    const unregisteredCtx = !scopes.length ? resolveUnregisteredContext(workspaces, projects, options) : null;
    if (!scopes.length && !unregisteredCtx) return { decision: 'allow' };
    const isUnregistered = !scopes.length;
    const { rawPolicy, policyPath, selected } = isUnregistered ? unregisteredCtx : effectiveScopePolicy(scopes, options);
    const projectPolicy = selected.policy;
    if (!isUnregistered && projectPolicy.mode === 'codex') {
      return { decision: 'deny', reason: '本项目当前处于 codex 锁定模式：由 Antigravity 规划和验收，执行必须交给 codex_run；需要子 agent 时由 Codex 会话启动原生子 agent。如需同时启用 AGY 低成本多子代理，请将模式切回 auto 或 agy。' };
    }
    const args = payload.toolCall?.args || {};
    if (isReadOnlyTaskStatusCall(name, args)) return { decision: 'allow' };
    const extCliMisuse = checkExternalPoolCliMisuse(name, args, projectPolicy, {
      bridgeRoot: options.bridgeRoot || path.resolve(__dirname, '..'),
      projectRoot: selected.scope?.project,
      externalClaudeOptions: options.externalClaudeOptions
    });
    if (extCliMisuse.blocked) return { decision: 'deny', reason: extCliMisuse.reason };
    const guardFile = options.guardStateFile || defaultGuardStatePath(policyPath, selected.scope);
    const guardCooldown = readGuardQuotaCooldown(guardFile, options.nowMs);
    const effPolicy = { ...projectPolicy, ...(guardCooldown ? { guard_quota_cooldown: guardCooldown } : {}) };
    const { codexPacing, agyUsage, agyExternal, agyHealth } = resolveSharedQuotaSnapshot(selected.scope, effPolicy, { ...options, policyPath });
    const agyPacing = evaluateAgyPacing({ agyUsage, agyExternal, agyHealth, projectPolicy: effPolicy, codexPacing, nowMs: options.nowMs });
    const gate = checkAgyExecutionGate(payload, selected.scope, effPolicy, {
      policyPath,
      guardStateFile: guardFile,
      contextGuardStateFile: options.contextGuardStateFile,
      codexExhausted: isUnregistered ? true : codexIsExhausted(codexPacing),
      nowMs: options.nowMs
    });
    if (gate.blocked) return { decision: 'deny', reason: gate.reason };
    const ctxBlock = checkContextStrictWriteBlock(payload, selected.scope, effPolicy, {
      policyPath,
      contextGuardStateFile: options.contextGuardStateFile,
      nowMs: options.nowMs
    });
    if (ctxBlock.blocked) return { decision: 'deny', reason: ctxBlock.reason };
    const active = isUnregistered ? { count: 0, tasks: [] } : activeCodexTasks(selected.scope);
    const route = isUnregistered ? null : decideRoute({
      policy: rawPolicy,
      projectPolicy: effPolicy,
      projectScope: selected.scope,
      codexPacing,
      agyUsage,
      agyExternal,
      agyHealth,
      agyPacing,
      activeCodexTasks: active,
      modelName: payload?.modelName || '',
      nowMs: options.nowMs
    });
    const agyQuotaGate = evaluateAgyQuotaGate({
      toolName: name,
      args,
      lastUserInput: payload?.lastUserInput || '',
      transcriptPath: payload?.transcriptPath || '',
      projectPolicy: effPolicy,
      codexPacing,
      agyPacing,
      route,
      nowMs: options.nowMs
    });
    if (!isUnregistered && agyQuotaGate.blocked) return { decision: 'deny', reason: agyQuotaGate.reason };
    const notes = [];
    if (gate.advisory) notes.push(gate.advisory);
    if (gate.review) notes.push(`已关联 Codex 只读审核(${gate.review.job_id.slice(0, 8)})。`);
    if (isUnregistered && agyPacing?.limited) {
      const h5 = agyPacing.window_5h?.used_percent;
      const w7 = agyPacing.window_7d?.used_percent;
      notes.push(`[AGY 额度提醒] 当前项目未登记 Codex，仍放行本机 AGY 执行；AGY 当前已达保护线（5h=${h5 !== null && h5 !== undefined ? h5 + '%' : '未知'}，7d=${w7 !== null && w7 !== undefined ? w7 + '%' : '未知'}），建议降档省流或用 Setup.ps1 登记后切 Codex 兜底。`);
    } else if (agyQuotaGate.note) {
      notes.push(agyQuotaGate.note);
    }
    let overwrite;
    if (subagentInvokePattern.test(name)) {
      const sub = evaluateSubagentCall(args, effPolicy, payload?.modelName || '', { externalClaudeOptions: options.externalClaudeOptions });
      if (sub.overwrite) overwrite = sub.overwrite;
      if (!isUnregistered && agyQuotaGate.overwrite) overwrite = { ...(overwrite || {}), ...agyQuotaGate.overwrite };
      if (sub.note && (!agyQuotaGate.overwrite || isUnregistered)) notes.push(sub.note);
      if (active.count > 0 && !readOnlySubagentType(args) && !isolatedWorkspace(args)) {
        notes.push(`注意：当前项目有 ${active.count} 个活跃 Codex 任务；并行写同一仓库时请切分非重叠目录或为子代理指定 Workspace="share"，并由主会话串行做 Git 提交。`);
      }
    } else if (active.count > 0 && !/(?:^|[_/.:-])(?:manage_subagents|define_subagent)$/i.test(name)) {
      notes.push(`注意：当前项目有 ${active.count} 个活跃 Codex 任务，注意文件边界不重叠，Git 暂存与提交须串行协调。`);
    }
    return { decision: 'allow', ...(overwrite ? { overwrite } : {}), ...(notes.length ? { reason: notes.join(' ') } : {}) };
  }
  const tool = match[1], args = payload.toolCall.args || {};
  const scopes = scopesFor(payload.workspacePaths || [], projects);
  if (!scopes.length) {
    const shielded = findMatchedSkippedProject(payload.workspacePaths || [], options.skippedProjects);
    if (shielded) {
      return { decision: 'deny', reason: `当前项目目录不存在或暂不可用，已被自动屏蔽（${shielded.project}：${shielded.reason || shielded.status}）；未执行 Codex 任务。` };
    }
    return { decision: 'deny', reason: '当前 Antigravity 项目没有已登记的 Codex 执行根；不能误用其他项目。' };
  }
  if (['codex_wait', 'codex_result', 'codex_cancel'].includes(tool)) {
    if (!/^[a-f0-9]{24}$/.test(args.job_id || '')) return { decision: 'deny', reason: '需要真实 job_id。' };
    const owner = projects.find(p => p.data && fs.existsSync(path.join(p.data, 'jobs', args.job_id, 'job.json')));
    return owner && scopes.includes(owner) ? { decision: 'allow' } : { decision: 'deny', reason: '任务不属于当前 Antigravity 项目，禁止串项目领取或取消。' };
  }
  let cwd;
  try { if (args.cwd) cwd = real(args.cwd); } catch { return { decision: 'deny', reason: 'cwd 不存在。' }; }
  if (cwd && !scopes.some(p => withinProjectOrWorktree(p.project, cwd))) return { decision: 'deny', reason: 'cwd 不属于当前项目登记的执行根。' };
  const defaultScopeCwd = () => {
    const scope = scopes[0];
    for (const w of payload.workspacePaths || []) {
      try {
        const rw = real(w);
        if (withinProjectOrWorktree(scope.project, rw)) return rw;
      } catch {}
    }
    return scope.project;
  };
  if (tool === 'codex_quota') {
    if (!cwd && scopes.length === 1) return { decision: 'allow', overwrite: { cwd: defaultScopeCwd() } };
    return { decision: 'allow', ...(cwd ? { overwrite: { cwd } } : {}) };
  }
  if (!cwd && scopes.length !== 1) return { decision: 'deny', reason: '本项目有多个代码根；请按事项明确 cwd，不猜最近目录。' };
  cwd ||= defaultScopeCwd();
  const overwrite = { cwd };
  if (tool === 'codex_run') {
    const ownerScope = scopes.find(p => withinProjectOrWorktree(p.project, cwd)) || scopes[0];
    try { executionSandbox(args, ownerScope); }
    catch (error) { return { decision: 'deny', reason: error.message }; }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(payload.conversationId || '')) return { decision: 'deny', reason: '缺少真实发起会话 ID。' };
    const { policyPath, selected } = effectiveScopePolicy([ownerScope], options);
    const guardFile = options.guardStateFile || defaultGuardStatePath(policyPath, selected.scope);
    const guardCooldown = readGuardQuotaCooldown(guardFile, options.nowMs);
    const effPolicy = { ...selected.policy, ...(guardCooldown ? { guard_quota_cooldown: guardCooldown } : {}) };
    if (effPolicy.mode === 'auto' || effPolicy.codex_sprint?.enabled || (effPolicy.mode === 'agy' && effPolicy.codex_sprint?.override_locked_agy && effPolicy.codex_sprint?.auto_disabled_reason === 'quota_exhausted')) {
      const hadSprintOverrideAgy = effPolicy.mode === 'agy' && Boolean(effPolicy.codex_sprint?.enabled && effPolicy.codex_sprint?.override_locked_agy);
      const { codexPacing, agyUsage, agyExternal, agyHealth } = resolveSharedQuotaSnapshot(selected.scope, effPolicy, { ...options, policyPath });
      if (effPolicy.codex_sprint?.enabled) {
        reconcileCodexSprintState({ policyPath, policy: effPolicy, codexPacing, nowMs: options.nowMs });
      }
      const sprintState = evaluateCodexSprintState({ codexSprint: effPolicy.codex_sprint, codexPacing, nowMs: options.nowMs });
      const sprintDisabledByExhaustion = Boolean(
        effPolicy.mode === 'agy'
        && effPolicy.codex_sprint?.override_locked_agy
        && codexIsExhausted(codexPacing)
        && (
          hadSprintOverrideAgy
          || sprintState.disable_reason === 'quota_exhausted'
          || effPolicy.codex_sprint?.auto_disabled_reason === 'quota_exhausted'
        )
      );
      const checkAutoGate = effPolicy.mode === 'auto'
        || (effPolicy.mode === 'agy' && sprintState.active && sprintState.override_locked_agy)
        || sprintDisabledByExhaustion;
      if (checkAutoGate && codexPacing.available) {
        const agyPacing = evaluateAgyPacing({ agyUsage, agyExternal, agyHealth, projectPolicy: effPolicy, codexPacing, nowMs: options.nowMs });
        const totalActive = projects.reduce((sum, p) => sum + activeCodexTasks(p).count, 0);
        const concGate = evaluateCodexConcurrencyGate({ args, projectPolicy: effPolicy, codexPacing, agyPacing, totalActiveCodexTasks: totalActive, nowMs: options.nowMs });
        if (concGate.blocked) return { decision: 'deny', reason: concGate.reason };
      }
    }
    overwrite.conversation_id = payload.conversationId;
  }
  return { decision: 'allow', overwrite };
}

function readContextMarker(file) {
  if (!file || !fs.existsSync(file)) return {};
  try { const doc = JSON.parse(fs.readFileSync(file, 'utf8')); return doc && typeof doc === 'object' ? doc : {}; } catch { return {}; }
}

function contextHook(payload, projects, options = {}) {
  const workspaces = payload?.workspacePaths || [];
  const scopes = scopesFor(workspaces, projects);
  const unregisteredCtx = !scopes.length ? resolveUnregisteredContext(workspaces, projects, options) : null;
  if (!scopes.length && !unregisteredCtx) return {};
  const isUnregistered = !scopes.length;
  const { rawPolicy, policyPath, selected } = isUnregistered ? unregisteredCtx : effectiveScopePolicy(scopes, options);
  const guardFile = options.guardStateFile || defaultGuardStatePath(policyPath, selected.scope);
  const guardCooldown = readGuardQuotaCooldown(guardFile, options.nowMs);
  const projectPolicy = { ...selected.policy, ...(guardCooldown ? { guard_quota_cooldown: guardCooldown } : {}) };
  const { codexPacing, agyUsage, agyExternal, agyHealth } = resolveSharedQuotaSnapshot(selected.scope, projectPolicy, {
    ...options,
    policyPath,
    transcriptPath: payload?.transcriptPath
  });
  const active = isUnregistered ? { count: 0, tasks: [] } : activeCodexTasks(selected.scope);
  const ctxGuard = evaluateContextGuard(payload, selected.scope, projectPolicy, {
    policyPath,
    contextGuardStateFile: options.contextGuardStateFile,
    nowMs: options.nowMs
  });
  const route = decideRoute({
    policy: rawPolicy,
    projectPolicy,
    projectScope: selected.scope,
    codexPacing,
    agyUsage,
    agyExternal,
    agyHealth,
    activeCodexTasks: active,
    modelName: payload?.modelName || '',
    nowMs: options.nowMs
  });

  const eventName = payload?.hookEventName || 'SessionStart';
  const conversationId = payload?.conversationId || '';
  const diffReviewGuidance = buildDiffReviewPromptGuidance(projectPolicy, conversationId, {
    policyPath,
    scope: selected.scope,
    contextGuardStateFile: options.contextGuardStateFile,
    projectRoot: selected.scope?.project || '',
    modelName: payload?.modelName || '',
    codexExhausted: isUnregistered ? true : codexIsExhausted(codexPacing),
    codexPacing,
    agyPacing: route.agy_pacing,
    agyModelPools: route.agy_model_pools,
    preferredEngine: route.preferred_engine,
    bridgeRoot: options.bridgeRoot
  });
  const subagentCleanupReminder = buildSubagentCleanupReminder(payload?.transcriptPath, { ...options, projectPolicy });
  const orphanTaskReminder = buildOrphanTaskReminder(payload?.transcriptPath, { ...options, projectPolicy });
  const nowMs = options.nowMs ?? Date.now();
  const extCfg = { ...DEFAULT_EXTERNAL_CLAUDE, ...(projectPolicy.external_claude || {}) };
  const extStatus = extCfg.mode !== 'disabled'
    ? inspectExternalClaudeConfigCached({
      binary: extCfg.binary,
      policy: projectPolicy,
      nowMs,
      ...(options.externalClaudeOptions || {})
    })
    : { ready: false, configured: false, active_model: null, provider_host: null };
  const extClaudeReady = Boolean(extStatus?.binary?.ok && (extStatus?.ready || extCfg.mode === 'enabled'));
  const extHealthFile = extClaudeReady
    ? (options.externalClaudeHealthFile || defaultExternalClaudeHealthPath(policyPath, selected.scope))
    : null;
  const extHealth = extClaudeReady
    ? evaluateExternalClaudeHealth(extHealthFile, extStatus, extCfg, nowMs)
    : null;
  const extClaudeSig = extClaudeReady
    ? `${extCfg.mode}|${extCfg.default_model || extStatus.active_model || ''}|${extStatus.provider_host || ''}|${extHealth?.status || 'healthy'}|${extHealth?.kind || ''}`
    : `off:${extCfg.mode}`;
  const fingerprint = JSON.stringify({
    mode: route.mode,
    preferred: route.preferred_engine,
    reason: route.reason,
    updated_at: rawPolicy.updated_at || null,
    context_level: ctxGuard.level,
    auto_handoff_enabled: Boolean(ctxGuard.auto_handoff_enabled),
    diff_review_enabled: diffReviewGuidance.enabled,
    pending_review_subagents: subagentCleanupReminder.key || null,
    stalled_bg_tasks: orphanTaskReminder.key || null,
    pool_linear_ok: Object.fromEntries(Object.entries(route.agy_model_pools || {}).map(([k, v]) => [k, Boolean(v?.linear_quota_available)])),
    external_claude_sig: extClaudeSig,
    codex_sprint: route.codex_sprint ? `${route.codex_sprint.active}:${route.codex_sprint.effective_service_tier}:${route.codex_sprint.auto_disabled_reason || ''}` : null,
    quant_reminder: route.thinking_guidance?.matches_required === false ? route.thinking_guidance.required_thinking_model : null,
    pool_stopped: Boolean(route.thinking_guidance?.current_model_pool_stopped),
    agy_alert: route.agy_health?.alert_needed ? `${route.agy_health.status}:${route.agy_health.since || ''}` : null,
    usage_alert: route.agy_usage_alert?.alert_key || null
  });
  const markerFile = options.markerFile || (policyPath ? path.join(path.dirname(policyPath), 'context-hook-state.json') : null);
  const markerRefreshMs = options.markerRefreshMs ?? 30 * 60 * 1000;
  if (eventName === 'PreInvocation' && conversationId && markerFile && !ctxGuard.should_notify) {
    const markers = readContextMarker(markerFile);
    const prev = markers[conversationId];
    const prevAtMs = prev?.at ? Date.parse(prev.at) : NaN;
    const withinRefreshWindow = !Number.isFinite(prevAtMs) || (nowMs - prevAtMs < markerRefreshMs);
    if (prev?.fingerprint === fingerprint && withinRefreshWindow) return {};
  }
  if (conversationId && markerFile) {
    try {
      const markers = readContextMarker(markerFile);
      const entries = Object.entries(markers).slice(-40);
      const next = Object.fromEntries(entries);
      next[conversationId] = { fingerprint, at: new Date(options.nowMs ?? Date.now()).toISOString() };
      saveAtomic(markerFile, next);
    } catch {}
  }

  const hostModels = projectPolicy.agy_host_models || {};
  const hostMapParts = [
    hostModels.standard ? `standard(常规)→${hostModels.standard}` : null,
    hostModels.complex ? `complex(复杂)→${hostModels.complex}` : null,
    hostModels.expert ? `expert(顶配思考)→${hostModels.expert}` : null
  ].filter(Boolean);
  const poolLines = Object.entries(route.agy_model_pools || {}).map(([name, st]) => {
    const pctText = st.weekly_used_percent !== null
      ? (st.window_active === false
        ? `7天待激活 / 已用 ${st.weekly_used_percent}%`
        : (st.target_used_percent !== null
          ? `7天线性目标 ${st.target_used_percent}% / 已用 ${st.weekly_used_percent}%（偏差 ${st.pacing_delta >= 0 ? '+' : ''}${st.pacing_delta}%），剩余 ${st.remaining_days ?? '?'}天，线性余量 ${st.linear_remaining_percent ?? 0}%`
          : `7天已用 ${st.weekly_used_percent}%`))
      : `7天线性(上限${st.weekly_protect_used_percent}%未标定)`;
    const h5Text = st.five_hour_used_percent !== null ? `5h已用 ${st.five_hour_used_percent}%` : (st.tokens_5h ? `5h=${st.tokens_5h} tokens` : '5h正常');
    const stateLabel = st.stopped
      ? '已硬停'
      : st.caution
        ? (!st.linear_quota_available ? '5h警戒/无线性额度禁审' : '5h警戒')
        : st.band === 'buffer_unlocked_drain'
          ? `≤${st.buffer_unlock_window_hours ?? 6}h已解锁100%清仓可用`
          : st.band === 'drain_window'
            ? `≤${st.drain_window_hours ?? 24}h清仓放宽至${st.weekly_protect_used_percent}%可用`
            : st.band === 'ahead_of_pace'
              ? '超前建议控速/无线性额度禁审'
              : (!st.linear_quota_available
                ? '无线性额度禁审'
                : (st.window_active === false ? '未激活可用' : '可审可用'));
    const modelTag = st.review_model ? `，本地直调=${st.review_model}` : '';
    return `${name}池(${pctText}，≥${st.weekly_protect_used_percent}%硬停留${st.buffer_percent}%缓冲，${h5Text}，状态=${stateLabel}${modelTag})`;
  });
  const bridgeScriptsPath = path.resolve(__dirname, '..', 'scripts', 'Mode.ps1').replace(/\\/g, '/');
  const projectFwd = (selected.scope?.project || '').replace(/\\/g, '/');
  const hasPoolRun = Object.entries(route.agy_model_pools || {}).some(([, st]) => Boolean(st.review_model || st.default_model));
  const poolInvokeHint = hasPoolRun
    ? (extClaudeReady
      ? `（用户点名 AGY 内置独立池时运行 pwsh -NoProfile -File "${bridgeScriptsPath}" pool-run --pool <池名> --cwd "${projectFwd}" --prompt-file "<提示词文件>" 调用本机 Antigravity 池；若改用外部已配置的自定义模型省额通道，请运行 claude-run，两者相互独立）`
      : `（用户点名独立池审查/执行时，禁止调用外部未登录 CLI，直接运行 pwsh -NoProfile -File "${bridgeScriptsPath}" pool-run --pool <池名> --cwd "${projectFwd}" --prompt-file "<提示词文件>" 调用本机 Antigravity 本地模型池）`)
    : '';
  const extClaudeModelLabel = extCfg.default_model || extStatus.active_model || '默认';
  const extClaudeProviderPart = extStatus.provider_host ? ` @ ${extStatus.provider_host}` : '';
  let extClaudeGuidanceLine = null;
  if (extClaudeReady) {
    if (extHealth?.status === 'blocked') {
      extClaudeGuidanceLine = `外部 Claude CLI 省额通道：[已熔断屏蔽]（模型=${extClaudeModelLabel}${extClaudeProviderPart}，原因：${extHealth.reason || '账务或鉴权异常'}）；请在 CC Switch 切换可用渠道或更新密钥（变更配置后自动解封），或运行 \`pwsh -NoProfile -File "${bridgeScriptsPath}" claude-status --reset-health\`；在此之前暂由 AGY / Codex 执行。`;
    } else if (extHealth?.status === 'cooldown') {
      const remMins = Math.max(1, Math.ceil((extHealth.remaining_seconds || 60) / 60));
      extClaudeGuidanceLine = `外部 Claude CLI 省额通道：[冷却中]（模型=${extClaudeModelLabel}${extClaudeProviderPart}，约剩 ${remMins} 分钟，原因：${extHealth.reason || '上游故障'}）；冷却期间暂由 AGY / Codex 执行，或切换外部渠道自动恢复。`;
    } else {
      extClaudeGuidanceLine = `外部 Claude CLI 省额通道：已就绪（模型=${extClaudeModelLabel}${extClaudeProviderPart}，不消耗 AGY/Codex 额度，支持三端不限并发协同）；独立无重叠任务可同时并行启动 AGY \`flash\` 子代理、任意多路 \`pwsh -NoProfile -File "${bridgeScriptsPath}" claude-run --cwd "${projectFwd}" --prompt-file "<提示词>"\`（不设并发上限，直至上游触发限流）与 \`codex_run\` 提速；批量/成块中低复杂度任务及调研草稿优先交 \`claude-run\`（同模块多轮建议传 \`--resume <session_id>\` 吃缓存；默认 \`--exec-mode plan\` 只读，改文件传 \`--exec-mode accept-edits\` 或 \`bypass\`，写操作须划清互不重叠文件边界并由主窗串行收口 Git）；503/超时连错 ${extCfg.network_cooldown_threshold ?? 2} 次自动冷却 ${extCfg.network_cooldown_minutes ?? 10} 分钟，429 短退避 ${extCfg.rate_limit_initial_seconds ?? 60}s 逐级升级，欠费/401/402 自动熔断并在切换外部渠道后自动解封，与 AGY 内置 \`pool-run --pool claude\` 独立区分。`;
    }
  }
  const agyTargetPct = projectPolicy.agy_pacing?.target_utilization ?? 90;
  const agyBufferPct = Math.max(0, Math.round((100 - (projectPolicy.agy_pacing?.weekly_protect_used_percent ?? 90)) * 100) / 100);
  const agyDrainHours = projectPolicy.agy_pacing?.drain_window_hours ?? 24;
  const agyDrainProtect = projectPolicy.agy_pacing?.drain_protect_used_percent ?? 95;
  const agyUnlockHours = projectPolicy.agy_pacing?.buffer_unlock_window_hours ?? 6;
  const codexDrainHours = projectPolicy.pacing?.drain_window_hours ?? 24;
  const lines = [
    `[双引擎路由状态] ${route.summary_line}`,
    isUnregistered
      ? `执行模式：本机 Antigravity 直接执行（当前项目未登记 Codex 执行根，默认直接在 AGY 内灵活完成，不强制走 Codex；如需启用 Codex 派发与独立只读审核，可随时使用 Setup.ps1 登记项目）。`
      : `执行模式：${route.mode}（支持缩写 agy/AGY/Agy 与 codex；用户显式点名优先；同事项粘性锁定单执行端；Codex 按 ${projectPolicy.pacing?.plan_days ?? 5} 天 100% 等比例消化（距重置≤${codexDrainHours}h 解锁 100% 全面清仓）、AGY 及独立池平时用 ${agyTargetPct}% 留 ${agyBufferPct}% 缓冲（距重置≤${agyDrainHours}h 全面清仓放宽至 ${agyDrainProtect}%、≤${agyUnlockHours}h 解锁 100%）且叠加 5 小时窗口限制，AGY 触及缓冲线/5h受限时由 Codex 兜底；凡需 Codex 原生子代理协作或依赖 Codex 原生子会话契约的任务固定留 Codex 执行）。`,
    `AGY 低成本多子代理分层与保缓存：simple/research→${projectPolicy.agy_tiers.simple}，standard(默认)→${projectPolicy.agy_tiers.standard}，complex→${projectPolicy.agy_tiers.complex}，expert→${projectPolicy.agy_tiers.expert}；同模块内通过 send_message 长期复用同一个低成本子代理以维持高缓存命中率，避免高配主会话亲自跑长循环或每次小改冷启动新子代理；Codex 未达保护线时，极轻量机械任务优先 Codex simple；批量扇出用 run_workflow，并行写用 Workspace="share"，Git 串行收口。`,
    ...(hostMapParts.length ? [`AGY 本机主对话档位对照：${hostMapParts.join('，')}${projectPolicy.thinking_backups?.length ? `；顶配备用顺序：${projectPolicy.thinking_backups.join(' → ')}` : ''}（整段常规开发留 AGY 主对话执行时优先切 standard 档位）。`] : []),
    ...(poolLines.length ? [`AGY 独立模型池保护与本地直调：${poolLines.join('；')}${poolInvokeHint}。`] : []),
    ...(extClaudeGuidanceLine ? [extClaudeGuidanceLine] : []),
    `求真与反附和红线：严禁盲目附和或迎合用户观点（禁用“你说得对”等顺应套话，用户陈述亦须实证，不符时直接出示反证）；严禁无依据随意下结论（一切结论必须绑定实查代码/日志/数据/测试事实）；凡未经证实的推测必须显式标注【假设】或【待验证假设】，严禁把假设写成事实。`,
    `编码与主代理必审门禁：严禁无依据硬编码（尤其是日期时间与环境常量，统一注入时钟基准或用相对偏移）；关键信息（外部接口原始 payload、核心阈值/PIT 公式、跨模块契约与子代理测试 diff）必须由主代理亲自回读审核；显式处理未使用/未激活(0%/null/纪元零值)及重置归零等特殊边界态。`,
    `任务缓存与临时产物规范：临时脚本、解析缓存与研究输出按全局/项目外部产物目录按项目与功能复用，阶段收尾及时清理 .tmp 无依赖文件；禁止向系统盘会话 scratch/ 堆积大文件或跨聊天重复缓存（browser_sandbox 等宿主强制目录除外）。`,
    `AGY 安全门禁：动手前方案审核=${projectPolicy.agy_guard.review_gate}（简单小改/删除/单步明确任务直接执行，无需事前审方案；Codex 轻量明确任务可用 execution_tier="simple" + skip_review=true 直通执行；仅复杂跨模块方案、量化策略/回测口径或不可逆操作在开工前先审方案：优先 codex_run(review_only=true) 调 astra，Codex 不可用时其次用本机顶配 Gemini（${hostModels.expert || 'expert'}）新建 invoke_subagent(TypeName="research", Model="inherit", Role="Plan Reviewer") 纯只读快审，收到结论后立即 manage_subagents(Action="kill") 清理一次性审核子代理；底栏「审核」关闭时本窗放行）；防死循环=同一错误连错 ${projectPolicy.agy_guard.max_same_error_failures} 次或无进展连错 ${projectPolicy.agy_guard.max_consecutive_failures} 次自动熔断（不同错误允许自行修复，成功即清零）。`,
    diffReviewGuidance.line
  ];
  if (route.codex_sprint?.active) {
    const cs = route.codex_sprint;
    const speedMsg = cs.effective_service_tier === 'fast'
      ? 'Fast快速档'
      : (cs.slowdown_active ? `Normal常速(已自动降速，剩余≤${cs.slowdown_remaining_percent}%)` : 'Normal常速');
    const modelMsg = cs.model || '最高配置模型';
    const scopeMsg = (route.mode === 'agy' && !cs.override_locked_agy)
      ? '（当前项目仍锁定 agy，仅手动触发 codex_run 时应用冲刺升配）'
      : '（已解除 85%/92%/97% 软限流，优先走 Codex）';
    lines.push(`[Codex 冲刺模式激活] 新任务自动升配 ${modelMsg} / ${cs.reasoning_effort} / ${speedMsg}${scopeMsg}；TTL剩余=${cs.hours_remaining ?? '?'}h，触及 100% / 重置 / 用量回落 / 到期自动关闭（不消耗额外 Credits）。`);
  }
  if (route.agy_health?.alert_needed && route.agy_health.message) {
    lines.push(`[AGY 账号与额度告警] ${route.agy_health.message}（请在回复开头向用户简要提示一次该状态及恢复方式，禁止未经用户同意自行打开浏览器）。`);
  }
  if (route.agy_usage_alert?.message) {
    lines.push(`[AGY 额度高消耗预警] ${route.agy_usage_alert.message}（若本会话尚未提示用户，请在回复开头简要提醒一次当前 AGY 与 Codex 额度使用情况）。`);
  }
  if (route.exhaustion_handover?.guidance) lines.push(`[额度耗尽与交接] ${route.exhaustion_handover.guidance}`);
  if (route.thinking_guidance?.reminder) lines.push(`${route.thinking_guidance.current_model_pool_stopped ? '[模型池硬停告警]' : '[思考模型提示]'} ${route.thinking_guidance.reminder}`);
  if (ctxGuard.should_notify && ctxGuard.notice) lines.push(ctxGuard.notice);
  if (subagentCleanupReminder.needed && subagentCleanupReminder.notice) lines.push(subagentCleanupReminder.notice);
  if (orphanTaskReminder.needed && orphanTaskReminder.notice) lines.push(orphanTaskReminder.notice);
  if (active.count > 0) lines.push(`[并发防撞] 当前项目有 ${active.count} 个活跃 Codex 任务；AGY 写操作请避开重叠文件或使用 Workspace="share"。`);

  return {
    injectSteps: [{ systemMessage: { systemMessage: lines.join('\n') } }]
  };
}

function postToolHook(payload, projects, options = {}) {
  const workspaces = payload?.workspacePaths || [];
  const scopes = scopesFor(workspaces, projects);
  const unregisteredCtx = !scopes.length ? resolveUnregisteredContext(workspaces, projects, options) : null;
  if (!scopes.length && !unregisteredCtx) {
    if (isBridgeSelfWorkspace(workspaces, options)) {
      const fallbackPolicyPath = options.policyPath || defaultPolicyPath(projects?.[0] || null);
      if (fallbackPolicyPath) {
        const rawPolicy = options.policy || loadRoutingPolicy(fallbackPolicyPath, {
          defaultMode: options.defaultMode || 'auto',
          nowMs: options.nowMs,
          reloadIntervalSeconds: options.reloadIntervalSeconds ?? 0
        });
        let selfRoot;
        try { selfRoot = real(workspaces[0]); } catch { selfRoot = path.resolve(workspaces[0]); }
        const selfScope = { project: selfRoot, data: projects?.[0]?.data || null };
        recordDiffReviewActivity(payload, selfScope, resolveProjectPolicy(rawPolicy, selfScope), {
          policyPath: fallbackPolicyPath,
          diffReviewStateFile: options.diffReviewStateFile,
          nowMs: options.nowMs
        });
      }
    }
    return {};
  }
  const { policyPath, selected } = scopes.length ? effectiveScopePolicy(scopes, options) : unregisteredCtx;
  if (selected.policy.mode === 'codex') return {};
  recordToolOutcome(payload, selected.scope, selected.policy, {
    policyPath,
    guardStateFile: options.guardStateFile,
    nowMs: options.nowMs
  });
  recordDiffReviewActivity(payload, selected.scope, selected.policy, {
    policyPath,
    diffReviewStateFile: options.diffReviewStateFile,
    nowMs: options.nowMs
  });
  return {};
}

function stopHook(payload, projects, options = {}) {
  const workspaces = payload?.workspacePaths || [];
  const scopes = scopesFor(workspaces, projects);
  const unregisteredCtx = !scopes.length ? resolveUnregisteredContext(workspaces, projects, options) : null;
  if (!scopes.length && !unregisteredCtx) {
    // Even in excluded workspaces (e.g. bridge self repo or chat-only windows without workspace),
    // honor per-conversation red-light auto-handoff and bridge-self strong-model diff review (never Codex recursion).
    const fallbackPolicyPath = options.policyPath || defaultPolicyPath(projects?.[0] || null);
    if (!fallbackPolicyPath) return {};
    const rawPolicy = options.policy || loadRoutingPolicy(fallbackPolicyPath, {
      defaultMode: options.defaultMode || 'auto',
      nowMs: options.nowMs,
      reloadIntervalSeconds: options.reloadIntervalSeconds ?? 0
    });
    let excludedScopes = [];
    let excludedPolicy = rawPolicy;
    let excludedGuardFile = options.guardStateFile || defaultGuardStatePath(fallbackPolicyPath, null);
    if (isBridgeSelfWorkspace(workspaces, options) && workspaces.length) {
      let selfRoot;
      try { selfRoot = real(workspaces[0]); } catch { selfRoot = path.resolve(workspaces[0]); }
      const selfScope = { project: selfRoot, data: projects?.[0]?.data || null };
      const selfGuardFile = options.guardStateFile || defaultGuardStatePath(fallbackPolicyPath, selfScope);
      const selfGuardCooldown = readGuardQuotaCooldown(selfGuardFile, options.nowMs);
      const selfPolicy = { ...resolveProjectPolicy(rawPolicy, selfScope), ...(selfGuardCooldown ? { guard_quota_cooldown: selfGuardCooldown } : {}) };
      excludedScopes = [selfScope];
      excludedPolicy = selfPolicy;
      excludedGuardFile = selfGuardFile;
      let selfAgyPacing = null;
      let selfAgyPools = null;
      try {
        const snap = resolveSharedQuotaSnapshot(selfScope, selfPolicy, { ...options, policyPath: fallbackPolicyPath, transcriptPath: payload?.transcriptPath });
        selfAgyPacing = evaluateAgyPacing({
          agyUsage: snap.agyUsage,
          agyExternal: snap.agyExternal,
          agyHealth: snap.agyHealth,
          projectPolicy: selfPolicy,
          codexPacing: snap.codexPacing,
          nowMs: options.nowMs
        });
        selfAgyPools = evaluateAgyModelPools({
          agyUsage: snap.agyUsage,
          agyExternal: snap.agyExternal,
          projectPolicy: selfPolicy,
          codexPacing: snap.codexPacing,
          nowMs: options.nowMs
        });
      } catch {}
      const diffReply = evaluateDiffReviewStopGate(payload, [selfScope], selfPolicy, {
        ...options,
        policyPath: fallbackPolicyPath,
        guardStateFile: selfGuardFile,
        codexExhausted: true,
        agyPacing: selfAgyPacing,
        agyModelPools: selfAgyPools
      });
      if (diffReply?.decision === 'continue') return diffReply;
    }
    const excludedCleanupReply = evaluateSubagentCleanupStopGate(payload, excludedScopes, excludedPolicy, {
      ...options,
      policyPath: fallbackPolicyPath,
      guardStateFile: excludedGuardFile
    });
    if (excludedCleanupReply?.decision === 'continue') return excludedCleanupReply;
    const excludedOrphanReply = evaluateOrphanTaskStopGate(payload, excludedScopes, excludedPolicy, {
      ...options,
      policyPath: fallbackPolicyPath,
      guardStateFile: excludedGuardFile
    });
    if (excludedOrphanReply?.decision === 'continue') return excludedOrphanReply;
    return evaluateContextStopAutoHandoff(payload, [], rawPolicy, {
      ...options,
      policyPath: fallbackPolicyPath,
      guardStateFile: options.guardStateFile || defaultGuardStatePath(fallbackPolicyPath, null)
    });
  }
  const { policyPath, selected } = scopes.length ? effectiveScopePolicy(scopes, options) : unregisteredCtx;
  const activeScopes = scopes.length ? scopes : [selected.scope];
  const stopReply = evaluateStopGuard(payload, activeScopes, selected.policy, {
    ...options,
    policyPath,
    guardStateFile: options.guardStateFile || defaultGuardStatePath(policyPath, selected.scope)
  });
  if (stopReply?.decision === 'continue') return stopReply;
  let stopCodexPacing = null;
  let stopAgyPacing = null;
  let stopAgyModelPools = null;
  let stopCodexExhausted = options.codexExhausted ?? (!scopes.length);
  const stopGuardFile = options.guardStateFile || defaultGuardStatePath(policyPath, selected.scope);
  const stopGuardCooldown = readGuardQuotaCooldown(stopGuardFile, options.nowMs);
  const stopProjectPolicy = { ...selected.policy, ...(stopGuardCooldown ? { guard_quota_cooldown: stopGuardCooldown } : {}) };
  try {
    const snap = resolveSharedQuotaSnapshot(selected.scope, stopProjectPolicy, { ...options, policyPath, transcriptPath: payload?.transcriptPath });
    stopCodexPacing = scopes.length ? snap.codexPacing : null;
    stopAgyPacing = evaluateAgyPacing({
      agyUsage: snap.agyUsage,
      agyExternal: snap.agyExternal,
      agyHealth: snap.agyHealth,
      projectPolicy: stopProjectPolicy,
      codexPacing: snap.codexPacing,
      nowMs: options.nowMs
    });
    stopAgyModelPools = evaluateAgyModelPools({
      agyUsage: snap.agyUsage,
      agyExternal: snap.agyExternal,
      projectPolicy: stopProjectPolicy,
      codexPacing: snap.codexPacing,
      nowMs: options.nowMs
    });
    if (scopes.length && options.codexExhausted === undefined) {
      stopCodexExhausted = codexIsExhausted(snap.codexPacing);
    }
  } catch {
    if (scopes.length && options.codexExhausted === undefined) {
      stopCodexExhausted = true;
    }
  }
  const diffReply = evaluateDiffReviewStopGate(payload, activeScopes, stopProjectPolicy, {
    ...options,
    policyPath,
    guardStateFile: stopGuardFile,
    codexExhausted: stopCodexExhausted,
    codexPacing: stopCodexPacing,
    agyPacing: stopAgyPacing,
    agyModelPools: stopAgyModelPools
  });
  if (diffReply?.decision === 'continue') return diffReply;
  const cleanupReply = evaluateSubagentCleanupStopGate(payload, activeScopes, stopProjectPolicy, {
    ...options,
    policyPath,
    guardStateFile: stopGuardFile
  });
  if (cleanupReply?.decision === 'continue') return cleanupReply;
  const orphanReply = evaluateOrphanTaskStopGate(payload, activeScopes, stopProjectPolicy, {
    ...options,
    policyPath,
    guardStateFile: stopGuardFile
  });
  if (orphanReply?.decision === 'continue') return orphanReply;
  return evaluateContextStopAutoHandoff(payload, activeScopes, selected.policy, {
    ...options,
    policyPath,
    guardStateFile: options.guardStateFile || defaultGuardStatePath(policyPath, selected.scope)
  });
}

class ProjectRouter {
  constructor(settings) {
    this.settings = settings;
    this.brokers = (settings.projects || []).map(p => new Broker(p));
    this.skippedProjects = Array.isArray(settings.skipped_projects) ? settings.skipped_projects : [];
  }
  forCwd(cwd) {
    if (!this.brokers.length) throw new Error('No active registered projects available (all registered project directories are missing or shielded)');
    const rawTarget = cwd || this.settings.project;
    if (!rawTarget) throw new Error('cwd is outside registered projects');
    let target;
    try { target = real(rawTarget); } catch { throw new Error('cwd does not exist or is shielded'); }
    const matches = this.brokers.filter(b => withinProjectOrWorktree(b.settings.project, target));
    matches.sort((a, b) => b.settings.project.length - a.settings.project.length);
    if (!matches.length) throw new Error('cwd is outside registered projects');
    return matches[0];
  }
  forJob(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid job_id');
    const matches = this.brokers.filter(b => fs.existsSync(b.jobPath(id)));
    if (matches.length !== 1) throw new Error('Unknown or ambiguous project job_id');
    return matches[0];
  }
  forInput(input) {
    let matches = [];
    if (input.topic_id) matches = this.brokers.filter(b => b.listIndex().some(j => j.topic_id === input.topic_id));
    else if (input.session_id && !input.cwd) matches = this.brokers.filter(b => b.knownSessions().some(s => s.session_id === input.session_id));
    if (matches.length > 1) throw new Error('Ambiguous cross-project matter/session');
    const owner = matches[0];
    if (owner && input.cwd && !withinProjectOrWorktree(owner.settings.project, real(input.cwd))) throw new Error('Selected matter belongs to a different project');
    return owner || this.forCwd(input.cwd);
  }
  async run(input, signal) { return this.forInput(input).run(input, signal); }
  start(input) { return this.forInput(input).start(input); }
  get(id) { return this.forJob(id).get(id); }
  status(id) { return this.forJob(id).status(id); }
  syncTitle(id, diagnostics) { return this.forJob(id).syncTitle(id, diagnostics); }
  result(id, diagnostics) { return this.forJob(id).result(id, diagnostics); }
  wait(id, signal) { return this.forJob(id).wait(id, signal); }
  cancel(id) { return this.forJob(id).cancel(id); }
  async sessions(input = {}) { return this.forCwd(input.cwd).sessions(input); }
  async quota(input = {}) {
    const broker = input.cwd
      ? this.forCwd(input.cwd)
      : (this.brokers[0] || (this.settings.data && fs.existsSync(this.settings.data)
        ? new Broker({ ...this.settings, project: this.settings.project || this.settings.data })
        : null));
    if (!broker) {
      return {
        available: false,
        reason: 'no_active_projects',
        projects: [],
        ...(this.skippedProjects.length ? { skipped_projects: this.skippedProjects } : {})
      };
    }
    const report = await broker.quota(input);
    return {
      ...report,
      projects: this.brokers.map(b => ({
        project: b.settings.project,
        review_category: b.settings.review_category || 'general',
        active_codex_tasks: activeCodexTasks(b.settings).count
      })),
      ...(this.skippedProjects.length ? { skipped_projects: this.skippedProjects } : {})
    };
  }
  list(limit = 20, cwd, activeOnly = false) {
    if (cwd) return this.forCwd(cwd).list(limit, undefined, activeOnly);
    if (!this.brokers.length) return [];
    return this.brokers.flatMap(b => b.list(limit, undefined, activeOnly)).filter(j => !activeOnly || !terminal.has(j.status)).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, activeOnly ? Number.MAX_SAFE_INTEGER : limit);
  }
}

module.exports = { ProjectRouter, bindOrigin, contextHook, postToolHook, stopHook, hookMatcher, isBridgeSelfWorkspace, isStrictBridgeOnlyWorkspace, isCodexToolCall };
