'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { config, save } = require('../src/server.cjs');
const { ProjectRouter } = require('../src/router.cjs');
const {
  inspectRegisteredProjects,
  pruneRegisteredProjects,
  isDriveRootOnline
} = require('../src/project-registry.cjs');
const {
  defaultPolicyPath,
  runScheduledBridgeMaintenanceIfDue
} = require('../src/routing-policy.cjs');
const { buildPlan, apply, restore, target } = require('../scripts/setup.cjs');
const { run: runModeCli } = require('../scripts/mode.cjs');

const BRIDGE_ROOT = path.resolve(__dirname, '..');
const NOTIFIER_SCRIPT = path.join(BRIDGE_ROOT, 'src', 'notifier.cjs');
const SERVER_SCRIPT = path.join(BRIDGE_ROOT, 'src', 'server.cjs');
const INVOKE_PS1 = path.join(BRIDGE_ROOT, 'src', 'invoke-codex.ps1');

function findOfflineDriveRoot() {
  if (process.platform !== 'win32') return null;
  for (const letter of ['Q', 'V', 'W', 'X', 'Y', 'Z']) {
    const root = `${letter}:\\`;
    if (!fs.existsSync(root)) return root;
  }
  return null;
}

function makeFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'proj-registry-'));
  t.after(() => {
    const real = fs.realpathSync(root);
    assert.ok(real.startsWith(base + path.sep));
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.gemini', 'config');
  const sessionsRoot = path.join(root, 'sessions');
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  const projDeleted = path.join(root, 'proj-deleted');
  const projUnreg = path.join(root, 'proj-unregistered');
  const dataA = path.join(sessionsRoot, 'data-a');
  const dataB = path.join(sessionsRoot, 'data-b');
  const dataDeleted = path.join(sessionsRoot, 'data-deleted');
  for (const d of [configDir, projA, projB, projDeleted, projUnreg, dataA, dataB, dataDeleted]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const policyPath = path.join(sessionsRoot, 'routing-policy.json');
  const mcpPath = path.join(configDir, 'mcp_config.json');
  const sidecarPath = path.join(configDir, 'sidecars', 'codex-executor', 'sidecar.json');
  return {
    root, home, configDir, sessionsRoot,
    projA, projB, projDeleted, projUnreg,
    dataA, dataB, dataDeleted,
    policyPath, mcpPath, sidecarPath
  };
}

function runHookProcess(modeFlag, configPath, payload) {
  const res = spawnSync(process.execPath, [NOTIFIER_SCRIPT, modeFlag, '--config', configPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim());
}

test('missing registered project is shielded independently without blocking healthy, unregistered, or bridge workspaces', async t => {
  const f = makeFixture(t);
  // Delete one registered project directory after initial registration.
  fs.rmSync(f.projDeleted, { recursive: true, force: true });

  const env = {
    CODEX_EXECUTOR_PROJECT: f.projA,
    CODEX_EXECUTOR_DATA: f.dataA,
    CODEX_EXECUTOR_ENTRY: process.execPath,
    CODEX_EXECUTOR_PWSH: process.execPath,
    CODEX_EXECUTOR_PROJECTS: JSON.stringify([
      { project: f.projA, data: f.dataA, review_category: 'general' },
      { project: f.projB, data: f.dataB, review_category: 'quant' },
      { project: f.projDeleted, data: f.dataDeleted, review_category: 'general' }
    ])
  };

  // 1. config() succeeds and shields the missing project without throwing ENOENT.
  const settings = config(env);
  assert.equal(settings.projects.length, 2);
  assert.equal(settings.skipped_projects.length, 1);
  assert.equal(settings.skipped_projects[0].status, 'missing_project');
  assert.equal(settings.skipped_projects[0].reason, 'project_dir_missing');
  assert.equal(settings.skipped_projects[0].prune_eligible, true);
  assert.equal(settings.project, fs.realpathSync(f.projA));

  // 2. ProjectRouter serves active projects and exposes skipped_projects on quota().
  const router = new ProjectRouter(settings);
  assert.equal(router.forCwd(f.projA).settings.project, fs.realpathSync(f.projA));
  assert.equal(router.forCwd(f.projB).settings.project, fs.realpathSync(f.projB));
  assert.throws(() => router.forCwd(f.projDeleted), /does not exist|shielded/);
  router.brokers.forEach(b => {
    b.metadataCall = async () => ({ rateLimits: { primary: { used_percent: 10 }, secondary: { used_percent: 15, resets_at: Math.floor((Date.now() + 5 * 86400000) / 1000) } } });
  });
  const q = await router.quota({ cwd: f.projA, agy_bin: path.join(f.root, 'missing-agy.exe') });
  assert.equal(q.projects.length, 2);
  assert.equal(q.skipped_projects.length, 1);

  // 3. Real CLI PreToolUse hook allows healthy projects, unregistered projects, and bridge self; shields deleted project's codex_* calls.
  save(f.policyPath, { schema: 1, default_mode: 'auto', apply_to_unregistered_projects: true, projects: {} });
  save(f.mcpPath, {
    mcpServers: {
      'codex-executor': { command: process.execPath, args: [SERVER_SCRIPT], env }
    }
  });
  const convId = '11111111-1111-1111-1111-111111111111';

  const healthyRunCmd = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: convId,
    workspacePaths: [f.projA],
    toolCall: { name: 'run_command', args: { CommandLine: 'git status' } }
  });
  assert.equal(healthyRunCmd.decision, 'allow');

  const healthyCodexRun = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: convId,
    workspacePaths: [f.projB],
    toolCall: { name: 'codex_run', args: { prompt: 'check' } }
  });
  assert.equal(healthyCodexRun.decision, 'allow');
  assert.equal(healthyCodexRun.overwrite.cwd, fs.realpathSync(f.projB));

  const unregRunCmd = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: convId,
    workspacePaths: [f.projUnreg],
    toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } }
  });
  assert.equal(unregRunCmd.decision, 'allow');

  const deletedCodexRun = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: convId,
    workspacePaths: [f.projDeleted],
    toolCall: { name: 'codex_run', args: { prompt: 'should fail' } }
  });
  assert.equal(deletedCodexRun.decision, 'deny');
  assert.match(deletedCodexRun.reason, /自动屏蔽/);

  const ctxReply = runHookProcess('--context-hook', f.mcpPath, {
    hookEventName: 'SessionStart',
    conversationId: convId,
    workspacePaths: [f.projA]
  });
  assert.ok(Array.isArray(ctxReply.injectSteps));
});

test('missing default project falls back to next active project, and all-missing / empty projects degrade cleanly', async t => {
  const f = makeFixture(t);
  fs.rmSync(f.projA, { recursive: true, force: true });

  const envDefaultDeleted = {
    CODEX_EXECUTOR_PROJECT: f.projA,
    CODEX_EXECUTOR_DATA: f.dataA,
    CODEX_EXECUTOR_ENTRY: process.execPath,
    CODEX_EXECUTOR_PROJECTS: JSON.stringify([
      { project: f.projA, data: f.dataA },
      { project: f.projB, data: f.dataB }
    ])
  };
  const fallbackSettings = config(envDefaultDeleted);
  assert.equal(fallbackSettings.projects.length, 1);
  assert.equal(fallbackSettings.project, fs.realpathSync(f.projB));
  assert.equal(fallbackSettings.data, fs.realpathSync(f.dataB));
  assert.equal(fallbackSettings.skipped_projects.length, 1);

  // Now delete the last remaining project too.
  fs.rmSync(f.projB, { recursive: true, force: true });
  const allMissingSettings = config(envDefaultDeleted);
  assert.equal(allMissingSettings.projects.length, 0);
  assert.equal(allMissingSettings.project, null);
  assert.equal(allMissingSettings.data, fs.realpathSync(f.dataA));
  assert.equal(allMissingSettings.skipped_projects.length, 2);
  assert.equal(defaultPolicyPath(allMissingSettings), path.join(fs.realpathSync(f.sessionsRoot), 'routing-policy.json'));

  const emptyRouter = new ProjectRouter(allMissingSettings);
  assert.deepEqual(emptyRouter.list(), []);
  assert.throws(() => emptyRouter.forCwd(f.projUnreg), /No active registered projects/);

  // Explicit empty array CODEX_EXECUTOR_PROJECTS='[]' also works cleanly.
  const emptyListSettings = config({
    CODEX_EXECUTOR_DATA: f.dataA,
    CODEX_EXECUTOR_ENTRY: process.execPath,
    CODEX_EXECUTOR_PROJECTS: '[]'
  });
  assert.deepEqual(emptyListSettings.projects, []);
  assert.equal(emptyListSettings.data, fs.realpathSync(f.dataA));

  // Single-project mode with tolerateMissingProject does not crash hooks.
  const singleMissing = config({
    CODEX_EXECUTOR_PROJECT: f.projA,
    CODEX_EXECUTOR_DATA: f.dataA,
    CODEX_EXECUTOR_ENTRY: process.execPath
  }, { tolerateMissingProject: true });
  assert.deepEqual(singleMissing.projects, []);
  assert.equal(singleMissing.skipped_projects.length, 1);
});

test('bridge self-maintenance fuse allows non-codex tools even when mcp_config.json is corrupted, while still blocking codex_* and external workspaces', t => {
  const f = makeFixture(t);
  fs.writeFileSync(f.mcpPath, '{broken-json', 'utf8');

  const selfRunCmd = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: '11111111-1111-1111-1111-111111111111',
    workspacePaths: [BRIDGE_ROOT],
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }
  });
  assert.equal(selfRunCmd.decision, 'allow');

  const selfEdit = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: '11111111-1111-1111-1111-111111111111',
    workspacePaths: [BRIDGE_ROOT],
    toolCall: { name: 'edit_file', args: { Path: path.join(BRIDGE_ROOT, 'src', 'server.cjs') } }
  });
  assert.equal(selfEdit.decision, 'allow');

  const selfCodex = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: '11111111-1111-1111-1111-111111111111',
    workspacePaths: [BRIDGE_ROOT],
    toolCall: { name: 'codex_run', args: { prompt: 'recursive' } }
  });
  assert.equal(selfCodex.decision, 'deny');

  const selfWrappedCodex = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: '11111111-1111-1111-1111-111111111111',
    workspacePaths: [BRIDGE_ROOT],
    toolCall: { name: 'call_mcp_tool', args: { ToolName: 'codex_run', Arguments: { prompt: 'recursive' } } }
  });
  assert.equal(selfWrappedCodex.decision, 'deny');

  const externalDenied = runHookProcess('--origin-hook', f.mcpPath, {
    conversationId: '11111111-1111-1111-1111-111111111111',
    workspacePaths: [f.projA],
    toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } }
  });
  assert.equal(externalDenied.decision, 'deny');
});

test('pruneRegisteredProjects distinguishes missing dirs vs offline drives, protects active tasks, and syncs MCP + parallel + sidecar + policy', t => {
  const f = makeFixture(t);
  const projBusyDeleted = path.join(f.root, 'proj-busy-deleted');
  const dataBusyDeleted = path.join(f.sessionsRoot, 'data-busy-deleted');
  fs.mkdirSync(dataBusyDeleted, { recursive: true });
  // Create a live active task lease under dataBusyDeleted so auto-prune protects it.
  const activeJobId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  fs.mkdirSync(path.join(dataBusyDeleted, 'active-tasks'), { recursive: true });
  fs.mkdirSync(path.join(dataBusyDeleted, 'jobs', activeJobId), { recursive: true });
  save(path.join(dataBusyDeleted, 'active-tasks', `${activeJobId}.json`), { job_id: activeJobId, worker_pid: process.pid });
  save(path.join(dataBusyDeleted, 'jobs', activeJobId, 'job.json'), {
    job_id: activeJobId, status: 'running', worker_pid: process.pid, created_at: new Date().toISOString()
  });

  // Delete projA (default project!) and projDeleted.
  fs.rmSync(f.projA, { recursive: true, force: true });
  fs.rmSync(f.projDeleted, { recursive: true, force: true });

  const offlineDrive = findOfflineDriveRoot();
  const offlineProject = offlineDrive ? path.join(offlineDrive, 'offline-proj') : null;
  const offlineData = path.join(f.sessionsRoot, 'data-offline');
  fs.mkdirSync(offlineData, { recursive: true });

  const rawList = [
    { project: f.projA, data: f.dataA, review_category: 'general' },
    { project: f.projB, data: f.dataB, review_category: 'quant' },
    { project: f.projDeleted, data: f.dataDeleted, review_category: 'general' },
    { project: projBusyDeleted, data: dataBusyDeleted, review_category: 'general' },
    ...(offlineProject ? [{ project: offlineProject, data: offlineData, review_category: 'general' }] : [])
  ];
  const baseEnv = {
    CODEX_EXECUTOR_PROJECT: f.projA,
    CODEX_EXECUTOR_DATA: f.dataA,
    CODEX_EXECUTOR_ENTRY: process.execPath,
    CODEX_EXECUTOR_PROJECTS: JSON.stringify(rawList)
  };
  save(f.mcpPath, {
    mcpServers: {
      'codex-executor': { command: process.execPath, args: [SERVER_SCRIPT], env: { ...baseEnv } },
      'codex-executor-parallel': { command: process.execPath, args: [SERVER_SCRIPT], env: { ...baseEnv } },
      'unrelated-server': { command: 'node', args: ['other.js'], env: { KEEP: '1' } }
    }
  });
  fs.mkdirSync(path.dirname(f.sidecarPath), { recursive: true });
  save(f.sidecarPath, {
    command: process.execPath,
    args: ['-File', INVOKE_PS1, '-Notify'],
    env: { ...baseEnv, CODEX_EXECUTOR_AGENTAPI: process.execPath }
  });
  save(f.policyPath, {
    schema: 1,
    default_mode: 'auto',
    projects: {
      [f.projB]: { mode: 'agy' },
      [f.projDeleted]: { mode: 'codex' }
    }
  });

  // Dry-run does not modify disk.
  const beforeMcp = fs.readFileSync(f.mcpPath, 'utf8');
  const dry = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, sidecarPath: f.sidecarPath, policyPath: f.policyPath, bridgeRoot: BRIDGE_ROOT, apply: false });
  assert.equal(dry.changed, true);
  assert.equal(dry.removed_projects.length, 2); // projA + projDeleted
  assert.equal(dry.active_task_protected_projects.length, 1);
  if (offlineProject) {
    assert.equal(isDriveRootOnline(offlineProject), false);
    assert.equal(dry.shielded_offline_projects.length, 1);
  }
  assert.equal(fs.readFileSync(f.mcpPath, 'utf8'), beforeMcp);

  // Apply updates codex-executor, codex-executor-parallel, sidecar.json, and routing-policy.json, without touching unrelated MCP or runtime data dirs.
  const applied = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, sidecarPath: f.sidecarPath, policyPath: f.policyPath, bridgeRoot: BRIDGE_ROOT, apply: true });
  assert.deepEqual(applied.servers_updated.sort(), ['codex-executor', 'codex-executor-parallel']);
  assert.equal(applied.sidecar_updated, true);
  assert.equal(applied.policy_updated, true);
  assert.deepEqual(applied.removed_policy_keys, [f.projDeleted]);

  const mcpAfter = JSON.parse(fs.readFileSync(f.mcpPath, 'utf8'));
  assert.deepEqual(mcpAfter.mcpServers['unrelated-server'], { command: 'node', args: ['other.js'], env: { KEEP: '1' } });
  for (const key of ['codex-executor', 'codex-executor-parallel']) {
    const serverEnv = mcpAfter.mcpServers[key].env;
    const kept = JSON.parse(serverEnv.CODEX_EXECUTOR_PROJECTS);
    assert.equal(serverEnv.CODEX_EXECUTOR_PROJECT, f.projB, `${key} default migrated to remaining active project`);
    assert.equal(serverEnv.CODEX_EXECUTOR_DATA, f.dataB);
    assert.ok(kept.some(p => p.project === f.projB));
    assert.ok(kept.some(p => p.project === projBusyDeleted), 'active task protected');
    assert.ok(!kept.some(p => p.project === f.projDeleted));
    assert.ok(!kept.some(p => p.project === f.projA));
    if (offlineProject) assert.ok(kept.some(p => p.project === offlineProject), 'offline drive preserved by default');
  }
  const sidecarAfter = JSON.parse(fs.readFileSync(f.sidecarPath, 'utf8'));
  assert.equal(sidecarAfter.env.CODEX_EXECUTOR_PROJECT, f.projB);
  assert.equal(sidecarAfter.env.CODEX_EXECUTOR_PROJECTS, mcpAfter.mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS);
  const policyAfter = JSON.parse(fs.readFileSync(f.policyPath, 'utf8'));
  assert.equal(policyAfter.projects[f.projDeleted], undefined);
  assert.equal(policyAfter.projects[f.projB].mode, 'agy');
  // Historical data directories are never deleted.
  assert.equal(fs.existsSync(f.dataDeleted), true);
  assert.equal(fs.existsSync(f.dataA), true);

  // Explicit --remove-project removes an offline or active entry cleanly.
  if (offlineProject) {
    const removedOffline = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, sidecarPath: f.sidecarPath, policyPath: f.policyPath, bridgeRoot: BRIDGE_ROOT, removeProject: offlineProject, apply: true });
    assert.equal(removedOffline.removed_projects.length, 1);
    const keptAfter = JSON.parse(JSON.parse(fs.readFileSync(f.mcpPath, 'utf8')).mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS);
    assert.ok(!keptAfter.some(p => p.project === offlineProject));
  }
});

test('Setup.ps1 auto-prunes missing registrations when adding a new project, Mode.ps1 inspects/prunes, and scheduled maintenance auto-prunes safely', async t => {
  const f = makeFixture(t);
  const firstPlan = buildPlan({
    home: f.home,
    project: f.projA,
    data: f.dataA,
    codex: process.execPath,
    pwsh: process.execPath,
    agentapi: process.execPath
  });
  apply(firstPlan);

  // Delete projA and add projB via setup.cjs: must NOT throw ENOENT and must prune projA.
  fs.rmSync(f.projA, { recursive: true, force: true });
  const secondPlan = buildPlan({
    home: f.home,
    project: f.projB,
    data: f.dataB,
    codex: process.execPath,
    pwsh: process.execPath,
    agentapi: process.execPath
  });
  assert.equal(secondPlan.pruned_missing_projects.length, 1);
  const applied = apply(secondPlan);
  assert.equal(applied.state, 'applied');
  assert.equal(applied.pruned_missing_projects.length, 1);

  const mcpAfterSetup = JSON.parse(fs.readFileSync(f.mcpPath, 'utf8'));
  const registeredAfterSetup = JSON.parse(mcpAfterSetup.mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS);
  assert.equal(registeredAfterSetup.length, 1);
  assert.equal(registeredAfterSetup[0].project, fs.realpathSync(f.projB));
  assert.equal(mcpAfterSetup.mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECT, fs.realpathSync(f.projB));

  // Inject a dead entry and test Mode.ps1 projects + prune-projects + scheduled maintenance.
  registeredAfterSetup.push({ project: f.projDeleted, data: f.dataDeleted, review_category: 'general' });
  mcpAfterSetup.mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS = JSON.stringify(registeredAfterSetup);
  save(f.mcpPath, mcpAfterSetup);
  fs.rmSync(f.projDeleted, { recursive: true, force: true });

  const listOut = JSON.parse(await runModeCli(['projects', '--config', f.mcpPath]));
  assert.equal(listOut.active_count, 1);
  assert.equal(listOut.shielded_count, 1);
  assert.equal(listOut.prune_eligible_count, 1);

  const dryMode = JSON.parse(await runModeCli(['prune-projects', '--config', f.mcpPath, '--policy', f.policyPath]));
  assert.equal(dryMode.apply, false);
  assert.equal(dryMode.removed_projects.length, 1);

  // Scheduled maintenance with auto_prune_missing_projects=false leaves config untouched.
  const nowMs = Date.now();
  save(f.policyPath, { schema: 1, default_mode: 'auto', maintenance: { auto_prune_enabled: true, auto_prune_missing_projects: false } });
  const schedDisabled = runScheduledBridgeMaintenanceIfDue({
    dataRoots: [f.dataB],
    policyPath: f.policyPath,
    mcpConfigPath: f.mcpPath,
    sidecarPath: f.sidecarPath,
    nowMs,
    apply: true
  });
  assert.equal(schedDisabled.skipped, false);
  assert.equal(schedDisabled.report.pruned_projects, undefined);
  assert.equal(JSON.parse(JSON.parse(fs.readFileSync(f.mcpPath, 'utf8')).mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS).length, 2);

  // Scheduled maintenance after interval with auto_prune_missing_projects=true automatically prunes dead entry.
  save(f.policyPath, { schema: 1, default_mode: 'auto', maintenance: { auto_prune_enabled: true, auto_prune_missing_projects: true } });
  const schedEnabled = runScheduledBridgeMaintenanceIfDue({
    dataRoots: [f.dataB],
    policyPath: f.policyPath,
    mcpConfigPath: f.mcpPath,
    sidecarPath: f.sidecarPath,
    nowMs: nowMs + 25 * 3600 * 1000,
    apply: true
  });
  assert.equal(schedEnabled.skipped, false);
  assert.equal(schedEnabled.report.pruned_projects.removed_projects.length, 1);
  assert.equal(JSON.parse(JSON.parse(fs.readFileSync(f.mcpPath, 'utf8')).mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS).length, 1);

  // inspectRegisteredProjects reports clean active state afterwards.
  const finalList = JSON.parse(JSON.parse(fs.readFileSync(f.mcpPath, 'utf8')).mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS);
  const inspected = inspectRegisteredProjects(finalList);
  assert.equal(inspected.active.length, 1);
  assert.equal(inspected.skipped.length, 0);
});

test('review regressions: invoke-codex.ps1 corrupted-config fuse, strict bridge scope, legacy single-project prune, stale lease, policy protection, journal sync, and offline target()', t => {
  const f = makeFixture(t);
  const pwsh = process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe';

  // 1. Real invoke-codex.ps1 wrapper reaches bridge self-maintenance fuse when mcp_config.json is broken,
  //    while rejecting parent dir, mixed multi-root workspace, codex_start/continue/status, and ServerName=codex-executor.
  fs.writeFileSync(f.mcpPath, '{broken-json', 'utf8');
  const runViaWrapper = payload => {
    const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', INVOKE_PS1, '-OriginHook', '-McpConfigPath', f.mcpPath], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim());
  };
  const cid = '11111111-1111-1111-1111-111111111111';
  assert.equal(runViaWrapper({ conversationId: cid, workspacePaths: [BRIDGE_ROOT], toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }).decision, 'allow');
  assert.equal(runViaWrapper({ conversationId: cid, workspacePaths: [path.dirname(BRIDGE_ROOT)], toolCall: { name: 'run_command', args: { CommandLine: 'echo parent' } } }).decision, 'deny');
  assert.equal(runViaWrapper({ conversationId: cid, workspacePaths: [f.projA, BRIDGE_ROOT], toolCall: { name: 'run_command', args: { CommandLine: 'echo mixed' } } }).decision, 'deny');
  for (const name of ['codex_start', 'codex_continue', 'codex_status']) {
    assert.equal(runViaWrapper({ conversationId: cid, workspacePaths: [BRIDGE_ROOT], toolCall: { name, args: {} } }).decision, 'deny', name);
  }
  assert.equal(runViaWrapper({
    conversationId: cid,
    workspacePaths: [BRIDGE_ROOT],
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'codex-executor-parallel', ToolName: 'anything', Arguments: {} } }
  }).decision, 'deny');

  // 2. Legacy single-project config (without CODEX_EXECUTOR_PROJECTS): healthy prune is a no-op; missing prune writes "[]" and never binds process.cwd().
  const legacyEnv = {
    CODEX_EXECUTOR_PROJECT: f.projA,
    CODEX_EXECUTOR_DATA: f.dataA,
    CODEX_EXECUTOR_ENTRY: process.execPath
  };
  save(f.mcpPath, { mcpServers: { 'codex-executor': { command: process.execPath, args: [SERVER_SCRIPT], env: legacyEnv } } });
  const healthyNoop = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, bridgeRoot: BRIDGE_ROOT, apply: true });
  assert.equal(healthyNoop.changed, false);
  assert.equal(JSON.parse(fs.readFileSync(f.mcpPath, 'utf8')).mcpServers['codex-executor'].env.CODEX_EXECUTOR_PROJECTS, undefined);

  fs.rmSync(f.projA, { recursive: true, force: true });
  const legacyPruned = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, bridgeRoot: BRIDGE_ROOT, apply: true });
  assert.equal(legacyPruned.changed, true);
  assert.equal(legacyPruned.removed_projects.length, 1);
  const prunedLegacyEnv = JSON.parse(fs.readFileSync(f.mcpPath, 'utf8')).mcpServers['codex-executor'].env;
  assert.equal(prunedLegacyEnv.CODEX_EXECUTOR_PROJECTS, '[]');
  assert.equal(prunedLegacyEnv.CODEX_EXECUTOR_PROJECT, undefined);
  const parsedAfterLegacyPrune = config(prunedLegacyEnv, { tolerateMissingProject: true });
  assert.deepEqual(parsedAfterLegacyPrune.projects, []);
  assert.equal(parsedAfterLegacyPrune.project, null);
  assert.equal(parsedAfterLegacyPrune.data, fs.realpathSync(f.dataA));

  // Idempotent second prune is a strict no-op.
  const secondPass = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, bridgeRoot: BRIDGE_ROOT, apply: true });
  assert.equal(secondPass.changed, false);

  // 3. Stale lease without job.json is not misclassified as active, while live active task ALSO protects its routing-policy.json override.
  const projStale = path.join(f.root, 'proj-stale');
  const dataStale = path.join(f.sessionsRoot, 'data-stale');
  const projLive = path.join(f.root, 'proj-live');
  const dataLive = path.join(f.sessionsRoot, 'data-live');
  fs.mkdirSync(path.join(dataStale, 'active-tasks'), { recursive: true });
  const staleLease = path.join(dataStale, 'active-tasks', 'bbbbbbbbbbbbbbbbbbbbbbbb.json');
  save(staleLease, { job_id: 'bbbbbbbbbbbbbbbbbbbbbbbb', worker_pid: 99999999 });
  const oldDate = new Date(Date.now() - 60000);
  fs.utimesSync(staleLease, oldDate, oldDate);

  fs.mkdirSync(path.join(dataLive, 'active-tasks'), { recursive: true });
  fs.mkdirSync(path.join(dataLive, 'jobs', 'cccccccccccccccccccccccc'), { recursive: true });
  save(path.join(dataLive, 'active-tasks', 'cccccccccccccccccccccccc.json'), { job_id: 'cccccccccccccccccccccccc', worker_pid: process.pid });
  save(path.join(dataLive, 'jobs', 'cccccccccccccccccccccccc', 'job.json'), { job_id: 'cccccccccccccccccccccccc', status: 'running', worker_pid: process.pid, created_at: new Date().toISOString() });

  save(f.mcpPath, {
    mcpServers: {
      'codex-executor': {
        command: process.execPath,
        args: [SERVER_SCRIPT],
        env: {
          CODEX_EXECUTOR_PROJECT: f.projB,
          CODEX_EXECUTOR_DATA: f.dataB,
          CODEX_EXECUTOR_ENTRY: process.execPath,
          CODEX_EXECUTOR_PROJECTS: JSON.stringify([
            { project: f.projB, data: f.dataB },
            { project: projStale, data: dataStale },
            { project: projLive, data: dataLive }
          ])
        }
      }
    }
  });
  save(f.policyPath, {
    schema: 1,
    default_mode: 'auto',
    projects: {
      [projStale]: { mode: 'codex' },
      [projLive]: { mode: 'codex' }
    }
  });
  const leasePrune = pruneRegisteredProjects({ mcpConfigPath: f.mcpPath, policyPath: f.policyPath, bridgeRoot: BRIDGE_ROOT, apply: true });
  assert.equal(leasePrune.removed_projects.length, 1);
  assert.equal(leasePrune.removed_projects[0].project, path.resolve(projStale));
  assert.equal(leasePrune.active_task_protected_projects.length, 1);
  const polAfterLease = JSON.parse(fs.readFileSync(f.policyPath, 'utf8'));
  assert.equal(polAfterLease.projects[projStale], undefined, 'stale-lease deleted project policy removed');
  assert.equal(polAfterLease.projects[projLive].mode, 'codex', 'active-task protected project policy preserved');

  // 4. Prune syncs install-state.json so subsequent Setup.ps1 --apply and --restore still work cleanly.
  const jRoot = path.join(f.root, 'journal-home');
  const jProj1 = path.join(f.root, 'j-proj-1');
  const jProj2 = path.join(f.root, 'j-proj-2');
  const jData1 = path.join(f.sessionsRoot, 'j-data-1');
  const jData2 = path.join(f.sessionsRoot, 'j-data-2');
  for (const d of [jRoot, jProj1, jProj2, jData1, jData2]) fs.mkdirSync(d, { recursive: true });
  const r1 = apply(buildPlan({ home: jRoot, project: jProj1, data: jData1, codex: process.execPath, pwsh: process.execPath, agentapi: process.execPath }));
  apply(buildPlan({ home: jRoot, project: jProj2, data: jData2, codex: process.execPath, pwsh: process.execPath, agentapi: process.execPath }));
  fs.rmSync(jProj2, { recursive: true, force: true });
  const jMcp = path.join(jRoot, '.gemini', 'config', 'mcp_config.json');
  const jSidecar = path.join(jRoot, '.gemini', 'config', 'sidecars', 'codex-executor', 'sidecar.json');
  const jPruned = pruneRegisteredProjects({ mcpConfigPath: jMcp, sidecarPath: jSidecar, bridgeRoot: BRIDGE_ROOT, apply: true });
  assert.equal(jPruned.removed_projects.length, 1);
  // Re-applying setup on jProj1 succeeds without "Managed field changed outside installer", and restore also succeeds!
  const reapplied = apply(buildPlan({ home: jRoot, project: jProj1, data: jData1, codex: process.execPath, pwsh: process.execPath, agentapi: process.execPath }));
  assert.equal(reapplied.state, 'unchanged');
  const restored = restore(r1.journal);
  assert.ok(restored.restored > 0);

  // 5. setup.cjs target() terminates cleanly on offline drive paths (no infinite loop).
  const offlineDrive = findOfflineDriveRoot();
  if (offlineDrive) {
    const offlinePath = path.join(offlineDrive, 'missing', 'data');
    assert.equal(target(offlinePath), path.resolve(offlinePath));
  }
});
