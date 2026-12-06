'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { activeCodexTasks } = require('./routing-policy.cjs');

function runGit(projectRoot, args, maxBytes = 64 * 1024, options = {}) {
  if (!projectRoot || !fs.existsSync(projectRoot)) return { ok: false, stdout: '', stderr: '' };
  const trimStdout = options.trimStdout !== false;
  const res = spawnSync('git', ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: Math.max(maxBytes, 512 * 1024)
  });
  const rawStdout = String(res.stdout || '');
  return {
    ok: res.status === 0,
    stdout: trimStdout ? rawStdout.trim() : rawStdout,
    stderr: String(res.stderr || '').trim()
  };
}

function collectActiveTaskCwds(activeScopes = [], nowMs = Date.now()) {
  const cwds = [];
  const seenRoots = new Set();
  for (const scope of activeScopes || []) {
    if (!scope) continue;
    const dataRoot = typeof scope === 'string' ? scope : scope.data;
    if (!dataRoot) continue;
    const rootKey = process.platform === 'win32' ? path.resolve(dataRoot).toLowerCase() : path.resolve(dataRoot);
    if (seenRoots.has(rootKey)) continue;
    seenRoots.add(rootKey);
    let active;
    try { active = activeCodexTasks(scope, nowMs); } catch { continue; }
    for (const t of active?.tasks || []) {
      const jobFile = path.join(dataRoot, 'jobs', t.job_id, 'job.json');
      try {
        if (!fs.existsSync(jobFile)) continue;
        const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
        if (typeof job?.cwd === 'string' && job.cwd.trim()) {
          cwds.push(path.resolve(job.cwd.trim()));
        }
      } catch {}
    }
  }
  return cwds;
}

function isPathInsideOrEqual(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  const a = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const b = process.platform === 'win32' ? path.resolve(rootPath).toLowerCase() : path.resolve(rootPath);
  if (a === b) return true;
  const sep = b.endsWith(path.sep) ? '' : path.sep;
  return a.startsWith(b + sep);
}

function resolveDefaultBaseRef(projectRoot) {
  for (const cand of ['refs/heads/main', 'refs/heads/master']) {
    const check = runGit(projectRoot, ['show-ref', '--verify', '--quiet', cand]);
    if (check.ok) return cand.replace(/^refs\/heads\//, '');
  }
  const cur = runGit(projectRoot, ['branch', '--show-current']);
  if (cur.ok && cur.stdout) return cur.stdout;
  return 'HEAD';
}

function inspectLinkedWorktrees(projectRoot, options = {}) {
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return { available: false, project_root: projectRoot || null, base_ref: null, main_worktree: null, linked_worktrees: [] };
  }
  const inside = runGit(projectRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') {
    return { available: false, project_root: path.resolve(projectRoot), base_ref: null, main_worktree: null, linked_worktrees: [] };
  }
  const wtRes = runGit(projectRoot, ['worktree', 'list', '--porcelain'], 256 * 1024);
  if (!wtRes.ok || !wtRes.stdout) {
    return { available: true, project_root: path.resolve(projectRoot), base_ref: resolveDefaultBaseRef(projectRoot), main_worktree: null, linked_worktrees: [] };
  }

  const rawEntries = [];
  let cur = null;
  for (const line of wtRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur?.path) rawEntries.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur?.path) rawEntries.push(cur);
      cur = { path: path.resolve(line.slice('worktree '.length).trim()), head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
    } else if (cur) {
      if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      else if (line === 'bare') cur.bare = true;
      else if (line === 'detached') cur.detached = true;
      else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
    }
  }
  if (cur?.path) rawEntries.push(cur);

  const mainWt = rawEntries[0] || null;
  const baseRef = options.baseRef || resolveDefaultBaseRef(mainWt?.path || projectRoot);
  const activeCwds = collectActiveTaskCwds(options.activeScopes || [], options.nowMs ?? Date.now());
  const resolvedProjectRoot = path.resolve(projectRoot);

  const linked = [];
  for (let i = 1; i < rawEntries.length; i++) {
    const wt = rawEntries[i];
    const exists = fs.existsSync(wt.path);
    const isCurrentCwd = isPathInsideOrEqual(resolvedProjectRoot, wt.path);
    let dirty = false;
    let statusFailed = false;
    if (exists && !wt.prunable) {
      const st = runGit(wt.path, ['status', '--porcelain'], 64 * 1024, { trimStdout: false });
      if (!st.ok) {
        statusFailed = true;
        dirty = true; // fail-closed: never treat unreadable worktree status as clean
      } else {
        dirty = st.stdout.trim().length > 0;
      }
    }
    let merged = false;
    if (wt.head && baseRef) {
      if (wt.branch && wt.branch === baseRef) {
        merged = false;
      } else {
        const mb = runGit(mainWt?.path || projectRoot, ['merge-base', '--is-ancestor', wt.head, baseRef]);
        merged = mb.ok;
      }
    }
    const activeTask = activeCwds.some(c => isPathInsideOrEqual(c, wt.path));
    const reasons = [];
    if (wt.locked) reasons.push('locked');
    if (activeTask) reasons.push('active_task');
    if (isCurrentCwd) reasons.push('current_workspace');
    if (statusFailed) reasons.push('status_failed');
    if (dirty) reasons.push('dirty');
    if (!wt.prunable && !merged) reasons.push('unmerged');
    const safeToClean = Boolean(!wt.locked && !activeTask && !isCurrentCwd && !statusFailed && (wt.prunable || (!dirty && merged)));
    linked.push({
      path: wt.path,
      branch: wt.branch,
      head: wt.head ? wt.head.slice(0, 12) : null,
      exists,
      prunable: wt.prunable,
      locked: wt.locked,
      dirty,
      merged,
      active_task: activeTask,
      current_workspace: isCurrentCwd,
      safe_to_clean: safeToClean,
      skip_reasons: reasons
    });
  }

  return {
    available: true,
    project_root: resolvedProjectRoot,
    base_ref: baseRef,
    main_worktree: mainWt?.path || null,
    linked_worktrees: linked
  };
}

function cleanMergedWorktrees(projectRoot, options = {}) {
  const apply = options.apply === true;
  const info = inspectLinkedWorktrees(projectRoot, options);
  const summary = {
    project_root: info.project_root,
    available: info.available,
    base_ref: info.base_ref,
    dry_run: !apply,
    total_linked: info.linked_worktrees.length,
    cleanable_count: 0,
    cleaned_count: 0,
    deleted_branches: [],
    candidates: [],
    cleaned: [],
    skipped: [],
    errors: []
  };
  if (!info.available || !info.linked_worktrees.length) return summary;

  const gitAnchor = info.main_worktree || projectRoot;
  let needPrune = false;
  for (const wt of info.linked_worktrees) {
    if (!wt.safe_to_clean) {
      summary.skipped.push({ path: wt.path, branch: wt.branch, reasons: wt.skip_reasons });
      continue;
    }
    summary.cleanable_count += 1;
    summary.candidates.push({ path: wt.path, branch: wt.branch, prunable: wt.prunable, merged: wt.merged });
    if (!apply) continue;

    if (wt.prunable || !wt.exists) {
      needPrune = true;
      summary.cleaned.push({ path: wt.path, branch: wt.branch, action: 'prune_missing' });
      summary.cleaned_count += 1;
      continue;
    }

    const rem = runGit(gitAnchor, ['worktree', 'remove', wt.path]);
    if (!rem.ok) {
      summary.errors.push({ path: wt.path, error: rem.stderr || rem.stdout || 'git worktree remove failed' });
      continue;
    }
    needPrune = true;
    summary.cleaned.push({ path: wt.path, branch: wt.branch, action: 'removed' });
    summary.cleaned_count += 1;

    if (wt.branch && wt.branch !== info.base_ref) {
      const delBr = runGit(gitAnchor, ['branch', '-d', wt.branch]);
      if (delBr.ok) summary.deleted_branches.push(wt.branch);
    }
  }
  if (apply && needPrune) {
    runGit(gitAnchor, ['worktree', 'prune']);
  }
  return summary;
}

function collectGitSnapshot(projectRoot) {
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return { available: false, reason: 'project_root_missing' };
  }
  const inside = runGit(projectRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') {
    return { available: false, reason: 'not_a_git_repo' };
  }
  const branchRes = runGit(projectRoot, ['branch', '--show-current']);
  const headRes = runGit(projectRoot, ['rev-parse', '--short', 'HEAD']);
  const statusRes = runGit(projectRoot, ['status', '--short'], 64 * 1024, { trimStdout: false });
  const diffStatRes = runGit(projectRoot, ['diff', '--stat']);
  const cachedStatRes = runGit(projectRoot, ['diff', '--cached', '--stat']);
  const logRes = runGit(projectRoot, ['log', '--oneline', '-n', '5']);
  const wtInfo = inspectLinkedWorktrees(projectRoot);

  const touchedFiles = [];
  for (const line of (statusRes.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const filePart = line.slice(3).trim();
    const renamed = filePart.includes(' -> ') ? filePart.split(' -> ').pop().trim() : filePart;
    if (renamed) touchedFiles.push(renamed);
  }

  return {
    available: true,
    branch: branchRes.ok && branchRes.stdout ? branchRes.stdout : 'HEAD',
    head: headRes.ok && headRes.stdout ? headRes.stdout : null,
    status_short: (statusRes.stdout || '').trimEnd(),
    diff_stat: [diffStatRes.stdout, cachedStatRes.stdout].filter(Boolean).join('\n'),
    recent_commits: logRes.ok && logRes.stdout ? logRes.stdout.split(/\r?\n/).filter(Boolean) : [],
    touched_files: [...new Set(touchedFiles)],
    linked_worktrees: wtInfo.linked_worktrees || []
  };
}

module.exports = {
  runGit,
  collectActiveTaskCwds,
  isPathInsideOrEqual,
  resolveDefaultBaseRef,
  inspectLinkedWorktrees,
  cleanMergedWorktrees,
  collectGitSnapshot
};
