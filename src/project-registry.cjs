'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_ACTIVE_PROJECTS = 50;
const MAX_CONFIGURED_PROJECTS = 200;
const TERMINAL_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'timed_out',
  'needs_input', 'blocked', 'execution_blocked',
  'review_revise', 'review_needs_evidence'
]);

function normalizePathKey(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const resolved = path.resolve(p);
  const parsed = path.parse(resolved);
  const trimmed = resolved !== parsed.root ? resolved.replace(/[\\/]+$/, '') : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function sameFsPath(a, b) {
  const ka = normalizePathKey(a);
  const kb = normalizePathKey(b);
  return Boolean(ka && kb && ka === kb);
}

function isDriveRootOnline(targetPath) {
  try {
    const resolved = path.resolve(String(targetPath));
    const parsed = path.parse(resolved);
    if (!parsed.root) return true;
    return fs.existsSync(parsed.root);
  } catch {
    return false;
  }
}

function inspectDirectory(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath)) {
    return { ok: false, reason: 'invalid_path', drive_online: false, resolved: null };
  }
  const resolved = path.resolve(targetPath);
  const driveOnline = isDriveRootOnline(resolved);
  if (!driveOnline) {
    return { ok: false, reason: 'drive_offline', drive_online: false, resolved };
  }
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { ok: false, reason: 'not_directory', drive_online: true, resolved };
    }
    const realpath = fs.realpathSync(resolved);
    return { ok: true, reason: null, drive_online: true, resolved, realpath };
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      try {
        const lstat = fs.lstatSync(resolved);
        if (lstat.isSymbolicLink()) {
          const linkTarget = path.resolve(path.dirname(resolved), fs.readlinkSync(resolved));
          if (!isDriveRootOnline(linkTarget)) {
            return { ok: false, reason: 'drive_offline', drive_online: false, resolved };
          }
        }
      } catch {}
      return { ok: false, reason: 'missing', drive_online: true, resolved };
    }
    return { ok: false, reason: 'inaccessible', error: error?.message || String(error), drive_online: driveOnline, resolved };
  }
}

function inspectProjectEntry(entry, defaultReviewCategory = 'general') {
  const reviewCategory = entry?.review_category || defaultReviewCategory || 'general';
  if (!entry || typeof entry !== 'object' || typeof entry.project !== 'string' || typeof entry.data !== 'string' || !path.isAbsolute(entry.project) || !path.isAbsolute(entry.data)) {
    return {
      raw: entry,
      project: typeof entry?.project === 'string' && path.isAbsolute(entry.project) ? path.resolve(entry.project) : null,
      data: typeof entry?.data === 'string' && path.isAbsolute(entry.data) ? path.resolve(entry.data) : null,
      configured_project: entry?.project ?? null,
      configured_data: entry?.data ?? null,
      review_category: reviewCategory,
      active: false,
      status: 'invalid',
      reason: 'invalid_entry',
      drive_online: false,
      data_drive_online: false,
      prune_eligible: false
    };
  }

  const projCheck = inspectDirectory(entry.project);
  const dataCheck = inspectDirectory(entry.data);
  const active = projCheck.ok && dataCheck.ok;

  let status = 'active';
  let reason = null;
  if (!projCheck.ok) {
    if (projCheck.reason === 'drive_offline') {
      status = 'drive_offline';
      reason = 'project_drive_offline';
    } else if (projCheck.reason === 'missing') {
      status = 'missing_project';
      reason = 'project_dir_missing';
    } else if (projCheck.reason === 'not_directory') {
      status = 'project_not_directory';
      reason = 'project_not_directory';
    } else {
      status = 'project_inaccessible';
      reason = projCheck.error || 'project_inaccessible';
    }
  } else if (!dataCheck.ok) {
    if (dataCheck.reason === 'drive_offline') {
      status = 'data_drive_offline';
      reason = 'data_drive_offline';
    } else if (dataCheck.reason === 'missing') {
      status = 'missing_data';
      reason = 'data_dir_missing';
    } else if (dataCheck.reason === 'not_directory') {
      status = 'data_not_directory';
      reason = 'data_not_directory';
    } else {
      status = 'data_inaccessible';
      reason = dataCheck.error || 'data_inaccessible';
    }
  }

  return {
    raw: entry,
    project: projCheck.ok ? projCheck.realpath : projCheck.resolved,
    data: dataCheck.ok ? dataCheck.realpath : dataCheck.resolved,
    configured_project: entry.project,
    configured_data: entry.data,
    review_category: reviewCategory,
    active,
    status,
    reason,
    drive_online: projCheck.drive_online,
    data_drive_online: dataCheck.drive_online,
    data_exists: dataCheck.ok,
    prune_eligible: !projCheck.ok && projCheck.reason === 'missing' && projCheck.drive_online === true
  };
}

function inspectRegisteredProjects(rawProjects, defaultReviewCategory = 'general') {
  const list = Array.isArray(rawProjects) ? rawProjects : [];
  const all = list.map(entry => inspectProjectEntry(entry, defaultReviewCategory));
  const active = all.filter(item => item.active);
  const skipped = all.filter(item => !item.active);
  return { active, skipped, all };
}

function skippedProjectSummary(item) {
  return {
    project: item.project || item.configured_project || null,
    configured_project: item.configured_project || item.project || null,
    data: item.data || item.configured_data || null,
    review_category: item.review_category || 'general',
    status: item.status,
    reason: item.reason,
    drive_online: Boolean(item.drive_online),
    prune_eligible: Boolean(item.prune_eligible)
  };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function hasActiveCodexTaskInData(dataDir, nowMs = Date.now()) {
  if (!dataDir || typeof dataDir !== 'string' || !fs.existsSync(dataDir)) return false;
  const lockDir = path.join(dataDir, 'active-tasks');
  if (!fs.existsSync(lockDir)) return false;
  let names = [];
  try { names = fs.readdirSync(lockDir); } catch { return false; }
  for (const name of names) {
    if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    const leaseFile = path.join(lockDir, name);
    try {
      const lease = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
      const jobFile = path.join(dataDir, 'jobs', id, 'job.json');
      const job = fs.existsSync(jobFile) ? JSON.parse(fs.readFileSync(jobFile, 'utf8')) : null;
      if (job && TERMINAL_STATUSES.has(job.status)) continue;
      if (job?.status === 'orphaned') continue;
      const pid = job?.worker_pid || lease?.worker_pid;
      let createdMs = job?.created_at ? Date.parse(job.created_at) : NaN;
      if (!Number.isFinite(createdMs)) {
        try { createdMs = fs.statSync(leaseFile).mtimeMs; } catch {}
      }
      if (pid && !pidAlive(pid) && (!Number.isFinite(createdMs) || nowMs - createdMs > 15000)) continue;
      if (!job && (!pid || !pidAlive(pid)) && (!Number.isFinite(createdMs) || nowMs - createdMs > 15000)) continue;
      return true;
    } catch {}
  }
  return false;
}

function resolveTargetFile(file) {
  const absolute = path.resolve(file);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  let parent = path.dirname(absolute);
  let suffix = path.basename(absolute);
  while (!fs.existsSync(parent)) {
    const nextParent = path.dirname(parent);
    if (nextParent === parent) break;
    suffix = path.join(path.basename(parent), suffix);
    parent = nextParent;
  }
  return fs.existsSync(parent) ? path.join(fs.realpathSync(parent), suffix) : absolute;
}

function writeJsonAtomic(file, value) {
  const target = resolveTargetFile(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, target);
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

function isBridgeServerEntry(entry, bridgeRoot) {
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.args)) return false;
  const serverFile = path.join(bridgeRoot, 'src', 'server.cjs');
  return entry.args.some(arg => typeof arg === 'string' && sameFsPath(arg, serverFile));
}

function isBridgeSidecarDoc(doc, bridgeRoot) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.args)) return false;
  const invokeFile = path.join(bridgeRoot, 'src', 'invoke-codex.ps1');
  const notifierFile = path.join(bridgeRoot, 'src', 'notifier.cjs');
  return doc.args.some(arg => typeof arg === 'string' && (sameFsPath(arg, invokeFile) || sameFsPath(arg, notifierFile)));
}

function findBridgeServerKeys(mcpDoc, bridgeRoot = path.resolve(__dirname, '..')) {
  const servers = mcpDoc?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  return Object.keys(servers).filter(key => isBridgeServerEntry(servers[key], bridgeRoot));
}

function parseConfiguredProjectsFromEnv(env) {
  if (!env || typeof env !== 'object') return [];
  if (env.CODEX_EXECUTOR_PROJECTS) {
    const parsed = JSON.parse(env.CODEX_EXECUTOR_PROJECTS);
    if (Array.isArray(parsed)) return parsed;
  }
  if (env.CODEX_EXECUTOR_PROJECT && env.CODEX_EXECUTOR_DATA) {
    return [{
      project: env.CODEX_EXECUTOR_PROJECT,
      data: env.CODEX_EXECUTOR_DATA,
      ...(env.CODEX_EXECUTOR_REVIEW_CATEGORY ? { review_category: env.CODEX_EXECUTOR_REVIEW_CATEGORY } : {})
    }];
  }
  return [];
}

function pathMatchKeys(targetPath) {
  const keys = new Set();
  const rawKey = normalizePathKey(targetPath);
  if (rawKey) keys.add(rawKey);
  if (typeof targetPath === 'string' && targetPath.trim()) {
    try {
      const realKey = normalizePathKey(fs.realpathSync(targetPath));
      if (realKey) keys.add(realKey);
    } catch {}
  }
  return keys;
}

function digestSnapshotValue(value) {
  return crypto.createHash('sha256').update(JSON.stringify({ present: true, value })).digest('hex');
}

function syncInstallJournals(dataDirs, updates) {
  if (!Array.isArray(updates) || !updates.length) return;
  const seenDirs = new Set();
  for (const dir of dataDirs || []) {
    if (!dir || typeof dir !== 'string') continue;
    const norm = normalizePathKey(dir);
    if (!norm || seenDirs.has(norm)) continue;
    seenDirs.add(norm);
    const journalFile = path.join(dir, 'install-state.json');
    if (!fs.existsSync(journalFile)) continue;
    try {
      const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
      if (journal?.schema !== 1 || journal.state !== 'applied' || !Array.isArray(journal.entries)) continue;
      let dirty = false;
      for (const entry of journal.entries) {
        for (const upd of updates) {
          if (sameFsPath(entry.file, upd.file) && JSON.stringify(entry.parts) === JSON.stringify(upd.parts)) {
            if (entry.afterHash === upd.beforeHash && upd.beforeHash !== upd.afterHash) {
              entry.afterHash = upd.afterHash;
              dirty = true;
            }
          }
        }
      }
      if (dirty) writeJsonAtomic(journalFile, journal);
    } catch {}
  }
}

function buildPrunedEnv(env, { includeOffline = false, removeProject = null, nowMs = Date.now() } = {}) {
  const rawList = parseConfiguredProjectsFromEnv(env);
  const inspected = inspectRegisteredProjects(rawList, env?.CODEX_EXECUTOR_REVIEW_CATEGORY || 'general');
  const removeKeys = removeProject ? pathMatchKeys(removeProject) : null;

  const keptRaw = [];
  const removed = [];
  const shieldedOffline = [];
  const activeTaskProtected = [];

  for (const item of inspected.all) {
    const itemKeys = new Set([
      normalizePathKey(item.configured_project),
      normalizePathKey(item.project)
    ].filter(Boolean));
    const matchesExplicitRemove = Boolean(removeKeys && [...itemKeys].some(k => removeKeys.has(k)));
    const shouldAutoPrune = !removeKeys && (
      item.prune_eligible ||
      (includeOffline && item.status === 'drive_offline')
    );

    if (matchesExplicitRemove || shouldAutoPrune) {
      if (!matchesExplicitRemove && hasActiveCodexTaskInData(item.data, nowMs)) {
        keptRaw.push(item.raw);
        activeTaskProtected.push(skippedProjectSummary(item));
        continue;
      }
      removed.push({
        ...skippedProjectSummary(item),
        removal_reason: matchesExplicitRemove ? 'explicit_remove' : item.status
      });
      continue;
    }

    if (!item.active && item.status === 'drive_offline') {
      shieldedOffline.push(skippedProjectSummary(item));
    }
    keptRaw.push(item.raw);
  }

  const nextEnv = { ...(env || {}) };
  const keptInspected = inspectRegisteredProjects(keptRaw, env?.CODEX_EXECUTOR_REVIEW_CATEGORY || 'general');
  const nextProjectsJson = JSON.stringify(keptRaw);
  const hadProjectsKey = Object.hasOwn(nextEnv, 'CODEX_EXECUTOR_PROJECTS');
  let changed = removed.length > 0;

  if (hadProjectsKey || removed.length > 0) {
    if (nextEnv.CODEX_EXECUTOR_PROJECTS !== nextProjectsJson) {
      nextEnv.CODEX_EXECUTOR_PROJECTS = nextProjectsJson;
      changed = true;
    }
  }

  const defaultKeys = nextEnv.CODEX_EXECUTOR_PROJECT ? pathMatchKeys(nextEnv.CODEX_EXECUTOR_PROJECT) : new Set();
  const currentDefaultKeptActive = defaultKeys.size
    ? keptInspected.active.find(item => defaultKeys.has(normalizePathKey(item.configured_project)) || defaultKeys.has(normalizePathKey(item.project)))
    : null;
  if (!currentDefaultKeptActive) {
    const fallback = keptInspected.active[0] || keptInspected.all[0] || null;
    if (fallback) {
      if (nextEnv.CODEX_EXECUTOR_PROJECT !== fallback.raw.project) {
        nextEnv.CODEX_EXECUTOR_PROJECT = fallback.raw.project;
        changed = true;
      }
      if (nextEnv.CODEX_EXECUTOR_DATA !== fallback.raw.data) {
        nextEnv.CODEX_EXECUTOR_DATA = fallback.raw.data;
        changed = true;
      }
    } else if (removed.length > 0) {
      // All projects removed: keep CODEX_EXECUTOR_DATA pointing to an existing data dir (if any) so routing-policy.json stays discoverable,
      // while CODEX_EXECUTOR_PROJECTS="[]" prevents config() from falling back to process.cwd().
      const removedDefault = removed.some(r =>
        defaultKeys.has(normalizePathKey(r.project)) || defaultKeys.has(normalizePathKey(r.configured_project))
      );
      if (removedDefault && nextEnv.CODEX_EXECUTOR_PROJECT) {
        delete nextEnv.CODEX_EXECUTOR_PROJECT;
        changed = true;
      }
    }
  }

  return {
    changed,
    nextEnv,
    keptRaw,
    keptActive: keptInspected.active,
    removed,
    shieldedOffline,
    activeTaskProtected
  };
}

function pruneRegisteredProjects({
  mcpConfigPath = null,
  sidecarPath = null,
  policyPath = null,
  bridgeRoot = path.resolve(__dirname, '..'),
  apply = false,
  includeOffline = false,
  removeProject = null,
  nowMs = Date.now()
} = {}) {
  const report = {
    apply: apply === true,
    changed: false,
    mcp_config_path: mcpConfigPath ? path.resolve(mcpConfigPath) : null,
    sidecar_path: null,
    policy_path: policyPath ? path.resolve(policyPath) : null,
    servers_checked: [],
    servers_updated: [],
    sidecar_updated: false,
    policy_updated: false,
    removed_projects: [],
    kept_projects: [],
    shielded_offline_projects: [],
    active_task_protected_projects: [],
    removed_policy_keys: [],
    errors: []
  };

  const seenRemoved = new Map();
  const seenRemovedKeys = new Set();
  const seenKept = new Map();
  const seenOffline = new Map();
  const seenProtected = new Map();
  const seenProtectedKeys = new Set();
  const journalUpdates = [];
  const journalDataDirs = [];

  let primaryUpdatedEnv = null;
  let derivedDataDir = null;

  if (report.mcp_config_path && fs.existsSync(report.mcp_config_path)) {
    const resolvedMcpTarget = resolveTargetFile(report.mcp_config_path);
    const mcpDoc = JSON.parse(fs.readFileSync(report.mcp_config_path, 'utf8'));
    const serverKeys = findBridgeServerKeys(mcpDoc, bridgeRoot);
    report.servers_checked = serverKeys;
    let mcpDirty = false;
    const pendingServerKeys = [];

    for (const key of serverKeys) {
      const server = mcpDoc.mcpServers[key];
      const res = buildPrunedEnv(server.env || {}, { includeOffline, removeProject, nowMs });
      for (const r of res.removed) {
        seenRemoved.set(normalizePathKey(r.project), r);
        if (r.project) seenRemovedKeys.add(normalizePathKey(r.project));
        if (r.configured_project) seenRemovedKeys.add(normalizePathKey(r.configured_project));
        if (r.data) journalDataDirs.push(r.data);
      }
      for (const k of res.keptRaw) {
        seenKept.set(normalizePathKey(k.project), { project: k.project, data: k.data, review_category: k.review_category || 'general' });
        if (k.data) journalDataDirs.push(k.data);
      }
      for (const o of res.shieldedOffline) seenOffline.set(normalizePathKey(o.project), o);
      for (const p of res.activeTaskProtected) {
        seenProtected.set(normalizePathKey(p.project), p);
        if (p.project) seenProtectedKeys.add(normalizePathKey(p.project));
        if (p.configured_project) seenProtectedKeys.add(normalizePathKey(p.configured_project));
      }

      if (!derivedDataDir) {
        derivedDataDir = res.nextEnv.CODEX_EXECUTOR_DATA
          || res.keptActive[0]?.data
          || res.removed.find(r => r.data && fs.existsSync(r.data))?.data
          || null;
      }

      if (key === 'codex-executor' || !primaryUpdatedEnv) {
        primaryUpdatedEnv = res.nextEnv;
      }

      if (res.changed) {
        mcpDirty = true;
        pendingServerKeys.push(key);
        const beforeHash = digestSnapshotValue(server);
        const updatedServer = { ...server, env: res.nextEnv };
        const afterHash = digestSnapshotValue(updatedServer);
        journalUpdates.push({ file: resolvedMcpTarget, parts: ['mcpServers', key], beforeHash, afterHash });
        mcpDoc.mcpServers[key] = updatedServer;
      }
    }

    if (mcpDirty) {
      if (apply) {
        writeJsonAtomic(report.mcp_config_path, mcpDoc);
      }
      report.servers_updated.push(...pendingServerKeys);
      report.changed = true;
    }
  }

  const resolvedSidecarPath = sidecarPath
    ? path.resolve(sidecarPath)
    : (report.mcp_config_path ? path.join(path.dirname(report.mcp_config_path), 'sidecars', 'codex-executor', 'sidecar.json') : null);
  report.sidecar_path = resolvedSidecarPath;

  if (resolvedSidecarPath && fs.existsSync(resolvedSidecarPath)) {
    try {
      const resolvedSidecarTarget = resolveTargetFile(resolvedSidecarPath);
      const sidecarDoc = JSON.parse(fs.readFileSync(resolvedSidecarPath, 'utf8'));
      if (isBridgeSidecarDoc(sidecarDoc, bridgeRoot)) {
        const res = buildPrunedEnv(sidecarDoc.env || {}, { includeOffline, removeProject, nowMs });
        for (const r of res.removed) {
          if (!seenRemoved.has(normalizePathKey(r.project))) seenRemoved.set(normalizePathKey(r.project), r);
          if (r.project) seenRemovedKeys.add(normalizePathKey(r.project));
          if (r.configured_project) seenRemovedKeys.add(normalizePathKey(r.configured_project));
        }
        // Keep sidecar's project keys aligned with codex-executor when primary MCP was updated.
        const nextSidecarEnv = { ...res.nextEnv };
        let sidecarChanged = res.changed;
        if (primaryUpdatedEnv && report.servers_updated.length > 0) {
          for (const field of ['CODEX_EXECUTOR_PROJECTS', 'CODEX_EXECUTOR_PROJECT', 'CODEX_EXECUTOR_DATA']) {
            if (Object.hasOwn(primaryUpdatedEnv, field)) {
              if (nextSidecarEnv[field] !== primaryUpdatedEnv[field]) {
                nextSidecarEnv[field] = primaryUpdatedEnv[field];
                sidecarChanged = true;
              }
            } else if (Object.hasOwn(nextSidecarEnv, field)) {
              delete nextSidecarEnv[field];
              sidecarChanged = true;
            }
          }
        }
        if (sidecarChanged) {
          const nextSidecarDoc = { ...sidecarDoc, env: nextSidecarEnv };
          const beforeHash = digestSnapshotValue(sidecarDoc);
          const afterHash = digestSnapshotValue(nextSidecarDoc);
          if (apply) {
            writeJsonAtomic(resolvedSidecarPath, nextSidecarDoc);
          }
          journalUpdates.push({ file: resolvedSidecarTarget, parts: [], beforeHash, afterHash });
          report.sidecar_updated = true;
          report.changed = true;
        }
      }
    } catch (error) {
      report.errors.push(`sidecar: ${error?.message || String(error)}`);
    }
  }

  let resolvedPolicyPath = report.policy_path;
  if (!resolvedPolicyPath && derivedDataDir) {
    const parentCandidate = path.join(path.dirname(path.resolve(derivedDataDir)), 'routing-policy.json');
    const localCandidate = path.join(path.resolve(derivedDataDir), 'routing-policy.json');
    if (fs.existsSync(parentCandidate)) resolvedPolicyPath = parentCandidate;
    else if (fs.existsSync(localCandidate)) resolvedPolicyPath = localCandidate;
  }
  report.policy_path = resolvedPolicyPath;

  if (resolvedPolicyPath && fs.existsSync(resolvedPolicyPath)) {
    try {
      const policyDoc = JSON.parse(fs.readFileSync(resolvedPolicyPath, 'utf8'));
      if (policyDoc && typeof policyDoc === 'object' && policyDoc.projects && typeof policyDoc.projects === 'object' && !Array.isArray(policyDoc.projects)) {
        const removeKeys = removeProject ? pathMatchKeys(removeProject) : null;
        const removedKeys = [];
        for (const projKey of Object.keys(policyDoc.projects)) {
          const keyVariants = pathMatchKeys(projKey);
          const matchesRemoved = [...keyVariants].some(k => (removeKeys && removeKeys.has(k)) || seenRemovedKeys.has(k));
          const isProtected = [...keyVariants].some(k => seenProtectedKeys.has(k));
          let autoPrunePolicyKey = false;
          if (!removeKeys && !matchesRemoved && !isProtected) {
            const check = inspectDirectory(projKey);
            if (!check.ok && ((check.reason === 'missing' && check.drive_online) || (includeOffline && check.reason === 'drive_offline'))) {
              autoPrunePolicyKey = true;
            }
          }
          if (matchesRemoved || autoPrunePolicyKey) {
            removedKeys.push(projKey);
            delete policyDoc.projects[projKey];
          }
        }
        if (removedKeys.length > 0) {
          if (apply) {
            policyDoc.updated_at = new Date(nowMs).toISOString();
            writeJsonAtomic(resolvedPolicyPath, policyDoc);
          }
          report.removed_policy_keys = removedKeys;
          report.policy_updated = true;
          report.changed = true;
        }
      }
    } catch (error) {
      report.errors.push(`policy: ${error?.message || String(error)}`);
    }
  }

  if (apply && journalUpdates.length > 0) {
    syncInstallJournals(journalDataDirs, journalUpdates);
  }

  report.removed_projects = [...seenRemoved.values()];
  report.kept_projects = [...seenKept.values()];
  report.shielded_offline_projects = [...seenOffline.values()];
  report.active_task_protected_projects = [...seenProtected.values()];
  return report;
}

module.exports = {
  MAX_ACTIVE_PROJECTS,
  MAX_CONFIGURED_PROJECTS,
  normalizePathKey,
  sameFsPath,
  isDriveRootOnline,
  inspectDirectory,
  inspectProjectEntry,
  inspectRegisteredProjects,
  skippedProjectSummary,
  hasActiveCodexTaskInData,
  resolveTargetFile,
  writeJsonAtomic,
  isBridgeServerEntry,
  isBridgeSidecarDoc,
  findBridgeServerKeys,
  parseConfiguredProjectsFromEnv,
  pruneRegisteredProjects
};
