'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DEFAULT_HANDOFF } = require('./param-catalog.cjs');
const { saveAtomic, activeCodexTasks } = require('./routing-policy.cjs');
const { withGuardLock } = require('./agy-guard.cjs');
const { hasActiveCodexTaskForConversation } = require('./stop-guard.cjs');
const { inspectConversationContext, defaultContextGuardStatePath, getConversationHandoffPrefs, inheritConversationHandoffPrefs } = require('./context-guard.cjs');

const REQUIRED_HANDOFF_SECTIONS = Object.freeze([
  {
    key: 'goals_and_constraints',
    label: '用户原始目标与硬约束',
    patterns: [
      /用户(?:原始)?目标|原始需求|硬约束|核心目标/i,
      /\b(?:goals?|objectives?|constraints?|requirements?)\b/i
    ]
  },
  {
    key: 'verified_facts',
    label: '已证实事实与代码锚点',
    patterns: [
      /已证实(?:的)?事实|代码锚点|核心事实|已核实/i,
      /\b(?:verified\s+facts?|code\s+anchors?|confirmed)\b/i
    ]
  },
  {
    key: 'excluded_paths',
    label: '已排除方案 / 踩坑记录',
    patterns: [
      /已排除(?:的)?(?:方案|死路|路径)|踩(?:过)?(?:的)?坑|排除原因/i,
      /\b(?:excluded|rejected|dead\s+ends?|pitfalls?)\b/i
    ]
  },
  {
    key: 'pending_items',
    label: '未完成清单',
    patterns: [
      /未完成(?:清单|事项|项)?|待办|剩余工作/i,
      /\b(?:pending|remaining|todo|open\s+items?)\b/i
    ]
  },
  {
    key: 'acceptance_criteria',
    label: '验收标准',
    patterns: [
      /验收标准|验收条件|完成标准/i,
      /\b(?:acceptance\s+criteria|verification)\b/i
    ]
  },
  {
    key: 'next_action',
    label: '下一步第一动作',
    patterns: [
      /下一步(?:第一动作|动作|行动)?/i,
      /\b(?:next\s+(?:step|action))\b/i
    ]
  }
]);

function stripLegacyTitlePrefixes(title) {
  return String(title || '')
    .replace(/^\s*(?:【[^】]{1,24}】\s*)+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function nextConversationTitle(currentTitle, fallbackSummary, style = 'hash') {
  let base = stripLegacyTitlePrefixes(currentTitle);
  if (!base && typeof fallbackSummary === 'string' && fallbackSummary.trim()) {
    base = stripLegacyTitlePrefixes(fallbackSummary).slice(0, 28).trim();
  }
  if (!base) base = '任务会话';

  if (style === 'parens') {
    const parenMatch = base.match(/^(.*?)\s*\((\d+)\)\s*$/);
    if (parenMatch) {
      const stem = parenMatch[1].trim() || '任务会话';
      const nextNum = Number(parenMatch[2]) + 1;
      return `${stem} (${nextNum})`;
    }
    const hashMatch = base.match(/^(.*?)\s*#(\d+)\s*$/);
    if (hashMatch) {
      const stem = hashMatch[1].trim() || '任务会话';
      const nextNum = Number(hashMatch[2]) + 1;
      return `${stem} (${nextNum})`;
    }
    return `${base} (2)`;
  }

  const hashMatch = base.match(/^(.*?)\s*#(\d+)\s*$/);
  if (hashMatch) {
    const stem = hashMatch[1].trim() || '任务会话';
    const nextNum = Number(hashMatch[2]) + 1;
    return `${stem} #${nextNum}`;
  }
  const parenMatch = base.match(/^(.*?)\s*\((\d+)\)\s*$/);
  if (parenMatch) {
    const stem = parenMatch[1].trim() || '任务会话';
    const nextNum = Number(parenMatch[2]) + 1;
    return `${stem} #${nextNum}`;
  }
  return `${base} #2`;
}

function parseMarkdownSections(markdownText) {
  const lines = String(markdownText || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let current = { heading: '', body: [] };
  for (const line of lines) {
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (headingMatch) {
      if (current.heading || current.body.length) sections.push({ heading: current.heading, body: current.body.join('\n').trim() });
      current = { heading: headingMatch[1].trim(), body: [] };
    } else {
      current.body.push(line);
    }
  }
  if (current.heading || current.body.length) sections.push({ heading: current.heading, body: current.body.join('\n').trim() });
  return sections;
}

function validateHandoffContent(markdownText) {
  const text = String(markdownText || '').trim();
  if (!text) {
    return {
      ok: false,
      missing: REQUIRED_HANDOFF_SECTIONS.map(s => s.label),
      reason: '交接内容不能为空，必须包含 6 个结构化章节。'
    };
  }
  const sections = parseMarkdownSections(text);
  const missing = [];
  for (const req of REQUIRED_HANDOFF_SECTIONS) {
    const matched = sections.find(sec => req.patterns.some(re => re.test(sec.heading)) && sec.body.length > 0);
    if (!matched) {
      const inlineHit = req.patterns.some(re => re.test(text));
      if (!inlineHit || !sections.some(sec => req.patterns.some(re => re.test(sec.heading)))) {
        missing.push(req.label);
      } else {
        const emptyHeaderOnly = sections.some(sec => req.patterns.some(re => re.test(sec.heading)) && sec.body.length === 0);
        if (emptyHeaderOnly) missing.push(`${req.label}（章节内容为空）`);
      }
    }
  }
  return {
    ok: missing.length === 0,
    missing,
    reason: missing.length ? `交接单缺少必需内容：${missing.join('、')}` : null
  };
}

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

function sanitizeProjectSlug(projectRoot, scope) {
  const base = path.basename(path.resolve(projectRoot || scope?.project || 'default')) || 'project';
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'project';
  const hash = crypto.createHash('sha1').update(String(projectRoot || scope?.project || cleaned).toLowerCase()).digest('hex').slice(0, 6);
  return `${cleaned}-${hash}`;
}

function sameFsPath(a, b) {
  const pa = path.resolve(String(a || ''));
  const pb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function resolveHandoffRootDir(policy, scope, options = {}) {
  const configuredRoot = options.storageDir || policy?.handoff?.storage_dir || null;
  const fallbackBase = scope?.data
    ? path.join(path.resolve(scope.data), 'handoffs')
    : (options.policyPath ? path.join(path.dirname(path.resolve(options.policyPath)), 'handoffs') : null);
  const rootDir = configuredRoot ? path.resolve(configuredRoot) : fallbackBase;
  if (!rootDir) throw new Error('Cannot resolve handoff storage directory; pass --storage-dir or configure handoff.storage_dir');
  return rootDir;
}

function resolveHandoffDir(policy, scope, projectRoot, options = {}) {
  const rootDir = resolveHandoffRootDir(policy, scope, options);
  return path.join(rootDir, sanitizeProjectSlug(projectRoot || scope?.project, scope));
}

function formatLocalDateFolder(nowMs = Date.now(), granularity = 'day') {
  const d = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  const ym = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  return granularity === 'month' ? ym : `${ym}-${pad(d.getDate())}`;
}

function formatLocalStamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function resolveHandoffBucketDir(handoffDir, bucket, nowMs = Date.now(), granularity = 'day') {
  const normalized = String(bucket || '').trim().toLowerCase();
  if (normalized === '.tmp' || normalized === 'tmp') {
    return path.join(handoffDir, '.tmp');
  }
  if (normalized === 'active' || normalized === 'archive' || normalized === 'reviews') {
    return path.join(handoffDir, normalized, formatLocalDateFolder(nowMs, granularity));
  }
  return path.join(handoffDir, bucket);
}

async function callConversationApi({ lsAddress, csrfToken, method, body, fetchImpl = fetch }) {
  const res = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken
    },
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error(`ConversationService/${method} failed (${res.status}): ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return json || {};
}

function readTaskConversationId(scope, jobId) {
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  if (!dataRoot || !jobId) return null;
  try {
    const jobFile = path.join(dataRoot, 'jobs', jobId, 'job.json');
    if (fs.existsSync(jobFile)) {
      const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
      if (job?.conversation_id) return job.conversation_id;
    }
  } catch {}
  try {
    const leaseFile = path.join(dataRoot, 'active-tasks', `${jobId}.json`);
    if (fs.existsSync(leaseFile)) {
      const lease = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
      if (lease?.conversation_id) return lease.conversation_id;
    }
  } catch {}
  return null;
}

async function checkActiveTasksBeforeHandoff({ scopes = [], conversationId = '', lsAddress = null, csrfToken = null, fetchImpl = fetch, nowMs = Date.now() }) {
  const activeCodex = [];
  const seenCodexIds = new Set();

  for (const scope of scopes) {
    const active = activeCodexTasks(scope, nowMs);
    for (const t of active.tasks || []) {
      if (seenCodexIds.has(t.job_id)) continue;
      const ownerConvId = readTaskConversationId(scope, t.job_id);
      // When a current conversationId is specified, only block Codex tasks owned by this
      // conversation (or unowned tasks) so parallel independent chats are never blocked.
      if (conversationId && ownerConvId && ownerConvId !== conversationId) continue;
      seenCodexIds.add(t.job_id);
      activeCodex.push({ ...t, conversation_id: ownerConvId });
    }
  }

  const activeSubagents = [];
  let subagentCheckError = null;
  if (lsAddress && csrfToken && conversationId) {
    try {
      const reply = await callConversationApi({
        lsAddress,
        csrfToken,
        method: 'ListConversations',
        body: { parentConversationId: conversationId, pageSize: 50, includeArchived: false },
        fetchImpl
      });
      const list = Array.isArray(reply.conversations) ? reply.conversations : [];
      for (const conv of list) {
        const rs = conv?.state?.runState || '';
        if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
          activeSubagents.push({
            id: conv.id,
            title: conv.annotations?.title || conv.state?.summary?.slice(0, 40) || conv.id,
            runState: rs
          });
        }
      }
    } catch (error) {
      subagentCheckError = error.message;
    }
  }

  const blocked = activeCodex.length > 0 || activeSubagents.length > 0;
  const parts = [];
  if (activeCodex.length) {
    parts.push(`在途 Codex 任务 ${activeCodex.length} 个（${activeCodex.map(t => `${t.job_id.slice(0, 8)}:${t.topic || t.status}`).join('；')}）`);
  }
  if (activeSubagents.length) {
    parts.push(`运行中子代理 ${activeSubagents.length} 个（${activeSubagents.map(s => `${s.id.slice(0, 8)}:${s.runState}`).join('；')}）`);
  }
  return {
    blocked,
    active_codex: activeCodex,
    active_subagents: activeSubagents,
    subagent_check_error: subagentCheckError,
    summary: blocked ? `存在未完成任务，禁止换窗切换：${parts.join('，')}。请等待完成后再执行 handoff（如确认卡死可加 --force）。` : null
  };
}

function readHandoffIndex(indexFile) {
  if (!indexFile || !fs.existsSync(indexFile)) return [];
  const lines = fs.readFileSync(indexFile, 'utf8').split(/\r?\n/).filter(Boolean);
  const items = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') items.push(obj);
    } catch {}
  }
  return items;
}

function normFsKey(p) {
  const abs = path.resolve(String(p || ''));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function writeHandoffIndex(indexFile, items) {
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  const body = items.map(item => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  const tmp = `${indexFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, indexFile);
        return;
      } catch (err) {
        lastErr = err;
        if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 4) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

const LEGACY_HANDOFF_FILE_RE = /^\d{8}-\d{4}-seq\d+-[a-f0-9]+\.md$/i;
const LEGACY_REVIEW_FILE_RE = /^(?:\d{8}-\d{4}-)?review-diff-[a-f0-9]+\.md$/i;
const HANDOFF_SLUG_DIR_RE = /^.+-[a-f0-9]{6}$/i;
const DAY_MS = 24 * 3600 * 1000;
const REVIEW_INFLIGHT_GRACE_MS = 15 * 60 * 1000;
const round2 = value => Math.round(value * 100) / 100;

function resolveNonCollidingDest(src, dst) {
  if (!fs.existsSync(dst) || sameFsPath(src, dst)) return dst;
  const ext = path.extname(dst);
  const stem = ext ? dst.slice(0, -ext.length) : dst;
  for (let i = 1; i <= 999; i++) {
    const cand = `${stem}-dup${i}${ext}`;
    if (!fs.existsSync(cand)) return cand;
  }
  return `${stem}-dup-${crypto.randomBytes(3).toString('hex')}${ext}`;
}

function unlinkFileSafe(fp) {
  if (!fp) return false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!fs.existsSync(fp)) return true;
      fs.unlinkSync(fp);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 3) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return !fs.existsSync(fp);
}

function moveFileSafe(src, dst) {
  if (sameFsPath(src, dst)) return { ok: false, dest: dst };
  const target = resolveNonCollidingDest(src, dst);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(src, target);
      return { ok: true, dest: target };
    } catch (err) {
      if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 3) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      if (err && ['EXDEV', 'EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err.code)) {
        const finalTarget = err.code === 'EEXIST' ? resolveNonCollidingDest(src, target) : target;
        const tmp = `${finalTarget}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        try {
          fs.copyFileSync(src, tmp);
          fs.renameSync(tmp, finalTarget);
          unlinkFileSafe(src);
          return { ok: true, dest: finalTarget };
        } finally {
          try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          } catch {}
        }
      }
      throw err;
    }
  }
  return { ok: false, dest: target };
}

function isHandoffProjectDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  let st;
  try { st = fs.statSync(dirPath); } catch { return false; }
  if (!st.isDirectory()) return false;
  if (
    fs.existsSync(path.join(dirPath, 'handoff-index.jsonl')) ||
    fs.existsSync(path.join(dirPath, 'LATEST.md')) ||
    fs.existsSync(path.join(dirPath, '.maintenance-meta.json'))
  ) {
    return true;
  }
  if (!HANDOFF_SLUG_DIR_RE.test(path.basename(dirPath))) return false;
  if (
    fs.existsSync(path.join(dirPath, 'active')) ||
    fs.existsSync(path.join(dirPath, 'archive')) ||
    fs.existsSync(path.join(dirPath, 'reviews'))
  ) {
    return true;
  }
  try {
    for (const e of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (e.isFile() && (LEGACY_HANDOFF_FILE_RE.test(e.name) || LEGACY_REVIEW_FILE_RE.test(e.name))) {
        return true;
      }
    }
  } catch {}
  return false;
}

function collectFilesRecursive(dir, predicate = null) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = cur => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const fp = path.join(cur, e.name);
      if (e.isDirectory()) {
        walk(fp);
      } else if (e.isFile()) {
        if (predicate && !predicate(e.name, fp)) continue;
        try {
          const st = fs.statSync(fp);
          out.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  };
  walk(dir);
  return out;
}

function removeEmptyDirsBottomUp(dir, removeSelf = false) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let removed = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.isDirectory()) {
      removed += removeEmptyDirsBottomUp(path.join(dir, e.name), true);
    }
  }
  if (removeSelf) {
    try {
      const remaining = fs.readdirSync(dir);
      if (remaining.length === 0) {
        fs.rmdirSync(dir);
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

function countSimulatedEmptyDirs(bucketDir, removedSet, addedDirsSet) {
  if (!bucketDir || !fs.existsSync(bucketDir)) return 0;
  const check = (dir, isSub) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { empty: false, count: 0 }; }
    let subEmptyCount = 0;
    let hasLiveContent = addedDirsSet.has(normFsKey(dir));
    for (const e of entries) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        const sub = check(fp, true);
        subEmptyCount += sub.count;
        if (!sub.empty) hasLiveContent = true;
      } else if (e.isFile()) {
        if (!removedSet.has(normFsKey(fp))) hasLiveContent = true;
      } else {
        // Symlinks or other non-regular entries must never be treated as empty
        hasLiveContent = true;
      }
    }
    const empty = !hasLiveContent;
    return { empty, count: subEmptyCount + (isSub && empty ? 1 : 0) };
  };
  return check(path.resolve(bucketDir), false).count;
}

function maintainHandoffProjectDir(rawProjectHandoffDir, handoffCfg = {}, options = {}) {
  const projectHandoffDir = rawProjectHandoffDir ? path.resolve(rawProjectHandoffDir) : '';
  const nowMs = options.nowMs ?? Date.now();
  const apply = options.apply === true;
  const cfg = { ...DEFAULT_HANDOFF, ...(handoffCfg || {}) };
  const granularity = cfg.date_folder === 'month' ? 'month' : 'day';
  const activeRetentionDays = Math.max(1, Number(cfg.active_retention_days ?? DEFAULT_HANDOFF.active_retention_days));
  const activeRetentionMs = activeRetentionDays * DAY_MS;
  const activeKeepMin = Math.max(1, Math.floor(Number(cfg.active_keep_min ?? DEFAULT_HANDOFF.active_keep_min)));
  const archiveExpireDays = Math.max(0, Math.floor(Number(cfg.archive_expire_days ?? DEFAULT_HANDOFF.archive_expire_days)));
  const archiveExpireMs = archiveExpireDays > 0 ? archiveExpireDays * DAY_MS : null;
  const reviewRetentionDays = Math.max(0, Math.floor(Number(cfg.review_retention_days ?? DEFAULT_HANDOFF.review_retention_days)));
  const reviewRetentionMs = reviewRetentionDays === 0 ? REVIEW_INFLIGHT_GRACE_MS : reviewRetentionDays * DAY_MS;
  const reviewKeepMax = Math.max(0, Math.floor(Number(cfg.review_keep_max ?? DEFAULT_HANDOFF.review_keep_max)));
  const tmpRetentionMs = DAY_MS;
  const protectSet = new Set((options.protectFiles || []).filter(Boolean).map(p => normFsKey(p)));
  const isProtected = fp => protectSet.has(normFsKey(fp));

  const emptySummary = {
    project_dir: projectHandoffDir,
    dry_run: !apply,
    migrated_files: 0,
    archived_files: 0,
    deleted_archived_handoffs: 0,
    deleted_review_packets: 0,
    deleted_tmp_files: 0,
    pruned_index_entries: 0,
    removed_empty_dirs: 0,
    freed_bytes: 0,
    freed_mb: 0,
    freed_by_category: {
      expired_handoffs: { files: 0, bytes: 0 },
      expired_review_packets: { files: 0, bytes: 0 },
      stale_handoff_tmp: { files: 0, bytes: 0 }
    }
  };
  if (!projectHandoffDir || !fs.existsSync(projectHandoffDir)) return emptySummary;

  const indexFile = path.join(projectHandoffDir, 'handoff-index.jsonl');
  const indexItems = readHandoffIndex(indexFile);
  const byExactPath = new Map();
  const byBasename = new Map();
  for (let i = 0; i < indexItems.length; i++) {
    const it = indexItems[i];
    if (!it?.file_path) continue;
    byExactPath.set(normFsKey(it.file_path), i);
    const base = path.basename(it.file_path).toLowerCase();
    if (!byBasename.has(base)) byBasename.set(base, []);
    byBasename.get(base).push(i);
  }

  const findIndexPos = filePath => {
    const norm = normFsKey(filePath);
    if (byExactPath.has(norm)) return byExactPath.get(norm);
    const hits = byBasename.get(path.basename(filePath).toLowerCase());
    if (!hits || hits.length !== 1) return -1;
    const candidateIdx = hits[0];
    const recordedPath = indexItems[candidateIdx]?.file_path;
    // Only fall back by basename if the recorded path no longer exists on disk (avoid hijacking a distinct live file).
    if (recordedPath && fs.existsSync(recordedPath)) return -1;
    return candidateIdx;
  };

  const resolveItemMs = (fileObj, idxPos) => {
    if (idxPos >= 0) {
      const parsed = Date.parse(indexItems[idxPos]?.created_at || '');
      if (Number.isFinite(parsed)) return parsed;
    }
    return fileObj.mtimeMs;
  };

  const activeDir = path.join(projectHandoffDir, 'active');
  const archiveDir = path.join(projectHandoffDir, 'archive');
  const reviewsDir = path.join(projectHandoffDir, 'reviews');
  const tmpDir = path.join(projectHandoffDir, '.tmp');

  // Step A: Scan flat legacy files in projectHandoffDir root
  const flatHandoffs = [];
  const flatReviews = [];
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(projectHandoffDir, { withFileTypes: true }); } catch {}
  for (const e of rootEntries) {
    if (!e.isFile()) continue;
    if (e.name === 'LATEST.md' || e.name === 'handoff-index.jsonl' || e.name === '.maintenance-meta.json' || e.name.endsWith('.lock') || e.name.endsWith('.tmp')) {
      continue;
    }
    const fp = path.join(projectHandoffDir, e.name);
    try {
      const st = fs.statSync(fp);
      if (LEGACY_HANDOFF_FILE_RE.test(e.name)) {
        flatHandoffs.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs, isFlat: true });
      } else if (LEGACY_REVIEW_FILE_RE.test(e.name)) {
        flatReviews.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs, isFlat: true });
      }
    } catch {}
  }

  const isMdFile = name => name.toLowerCase().endsWith('.md');
  const activeFiles = collectFilesRecursive(activeDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const archiveFiles = collectFilesRecursive(archiveDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const reviewFiles = collectFilesRecursive(reviewsDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const tmpFiles = collectFilesRecursive(tmpDir, name => !name.endsWith('.lock'));

  let migratedFiles = 0;
  let archivedFiles = 0;
  let deletedArchivedHandoffs = 0;
  let deletedReviewPackets = 0;
  let deletedTmpFiles = 0;
  let freedBytes = 0;
  let freedHandoffBytes = 0;
  let freedReviewBytes = 0;
  let freedTmpBytes = 0;

  const updatesByKey = new Map();
  const deletesByKey = new Set();
  const deletePositionsPreview = new Set();
  const removedSet = new Set();
  const addedDirsSet = new Set();
  const markRemoved = fp => removedSet.add(normFsKey(fp));
  const markAddedDir = dp => addedDirsSet.add(normFsKey(dp));

  const recordIndexUpdate = (idxPos, filePath, patch) => {
    if (idxPos < 0) return;
    const item = indexItems[idxPos];
    if (item?.handoff_id) updatesByKey.set(`id:${item.handoff_id}`, patch);
    if (item?.file_path) updatesByKey.set(`path:${normFsKey(item.file_path)}`, patch);
    if (filePath) updatesByKey.set(`path:${normFsKey(filePath)}`, patch);
  };
  const recordIndexDelete = (idxPos, filePath) => {
    if (idxPos < 0) return;
    deletePositionsPreview.add(idxPos);
    const item = indexItems[idxPos];
    if (item?.handoff_id) deletesByKey.add(`id:${item.handoff_id}`);
    if (item?.file_path) deletesByKey.add(`path:${normFsKey(item.file_path)}`);
    if (filePath) deletesByKey.add(`path:${normFsKey(filePath)}`);
  };

  // Step B: Active handoffs (plus flat legacy handoffs) -> stay in active/, move to archive/, or expire
  const activeCandidates = [...activeFiles, ...flatHandoffs].map(f => {
    const idxPos = findIndexPos(f.filePath);
    const itemMs = resolveItemMs(f, idxPos);
    return { ...f, idxPos, itemMs, dateFolder: formatLocalDateFolder(itemMs, granularity) };
  });
  activeCandidates.sort((a, b) => b.itemMs - a.itemMs || b.name.localeCompare(a.name));

  for (let i = 0; i < activeCandidates.length; i++) {
    const item = activeCandidates[i];
    if (isProtected(item.filePath)) continue;
    const ageMs = nowMs - item.itemMs;
    const protectedRecent = i < activeKeepMin;
    if (!protectedRecent && ageMs > activeRetentionMs) {
      if (archiveExpireMs !== null && ageMs > archiveExpireMs) {
        if (apply) {
          if (unlinkFileSafe(item.filePath)) {
            deletedArchivedHandoffs += 1;
            freedBytes += item.size;
            freedHandoffBytes += item.size;
            markRemoved(item.filePath);
            recordIndexDelete(item.idxPos, item.filePath);
          }
        } else {
          deletedArchivedHandoffs += 1;
          freedBytes += item.size;
          freedHandoffBytes += item.size;
          markRemoved(item.filePath);
          recordIndexDelete(item.idxPos, item.filePath);
        }
      } else {
        const dst = path.join(archiveDir, item.dateFolder, item.name);
        if (apply) {
          try {
            const moved = moveFileSafe(item.filePath, dst);
            if (moved.ok) {
              archivedFiles += 1;
              if (item.isFlat) migratedFiles += 1;
              markRemoved(item.filePath);
              markAddedDir(path.dirname(moved.dest));
              recordIndexUpdate(item.idxPos, item.filePath, {
                file_path: moved.dest,
                date_folder: item.dateFolder,
                archived: true,
                archived_at: new Date(nowMs).toISOString()
              });
            }
          } catch {}
        } else {
          archivedFiles += 1;
          if (item.isFlat) migratedFiles += 1;
          markRemoved(item.filePath);
          markAddedDir(path.dirname(dst));
        }
      }
    } else if (item.isFlat) {
      const dst = path.join(activeDir, item.dateFolder, item.name);
      if (apply) {
        try {
          const moved = moveFileSafe(item.filePath, dst);
          if (moved.ok) {
            migratedFiles += 1;
            markRemoved(item.filePath);
            markAddedDir(path.dirname(moved.dest));
            recordIndexUpdate(item.idxPos, item.filePath, {
              file_path: moved.dest,
              date_folder: item.dateFolder,
              archived: false
            });
          }
        } catch {}
      } else {
        migratedFiles += 1;
        markRemoved(item.filePath);
        markAddedDir(path.dirname(dst));
      }
    } else if (item.idxPos >= 0) {
      // Self-heal active files whose index still points to an outdated path or archived=true
      const cur = indexItems[item.idxPos];
      if (cur.archived || !sameFsPath(cur.file_path, item.filePath)) {
        recordIndexUpdate(item.idxPos, item.filePath, {
          file_path: item.filePath,
          date_folder: cur.date_folder || item.dateFolder,
          archived: false
        });
      }
    }
  }

  // Step C: Archive handoffs -> delete after archive_expire_days (default 60d)
  for (const f of archiveFiles) {
    if (isProtected(f.filePath)) continue;
    const idxPos = findIndexPos(f.filePath);
    const itemMs = resolveItemMs(f, idxPos);
    const ageMs = nowMs - itemMs;
    if (archiveExpireMs !== null && ageMs > archiveExpireMs) {
      if (apply) {
        if (unlinkFileSafe(f.filePath)) {
          deletedArchivedHandoffs += 1;
          freedBytes += f.size;
          freedHandoffBytes += f.size;
          markRemoved(f.filePath);
          recordIndexDelete(idxPos, f.filePath);
        }
      } else {
        deletedArchivedHandoffs += 1;
        freedBytes += f.size;
        freedHandoffBytes += f.size;
        markRemoved(f.filePath);
        recordIndexDelete(idxPos, f.filePath);
      }
    } else if (idxPos >= 0) {
      const cur = indexItems[idxPos];
      if (!cur.archived || !sameFsPath(cur.file_path, f.filePath)) {
        recordIndexUpdate(idxPos, f.filePath, {
          file_path: f.filePath,
          date_folder: cur.date_folder || formatLocalDateFolder(itemMs, granularity),
          archived: true,
          archived_at: cur.archived_at || new Date(nowMs).toISOString()
        });
      }
    }
  }

  // Step D: Review packets -> keep newest <= review_keep_max AND <= effectiveReviewWindowMs (0d = 15m async grace)
  const reviewCandidates = [...reviewFiles, ...flatReviews];
  reviewCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (let i = 0; i < reviewCandidates.length; i++) {
    const item = reviewCandidates[i];
    if (isProtected(item.filePath)) continue;
    const ageMs = nowMs - item.mtimeMs;
    const keep = reviewKeepMax > 0 && i < reviewKeepMax && ageMs <= reviewRetentionMs;
    if (!keep) {
      if (apply) {
        if (unlinkFileSafe(item.filePath)) {
          deletedReviewPackets += 1;
          freedBytes += item.size;
          freedReviewBytes += item.size;
          markRemoved(item.filePath);
        }
      } else {
        deletedReviewPackets += 1;
        freedBytes += item.size;
        freedReviewBytes += item.size;
        markRemoved(item.filePath);
      }
    } else if (item.isFlat) {
      const dateFolder = formatLocalDateFolder(item.mtimeMs, granularity);
      const dst = path.join(reviewsDir, dateFolder, item.name);
      if (apply) {
        try {
          const moved = moveFileSafe(item.filePath, dst);
          if (moved.ok) {
            migratedFiles += 1;
            markRemoved(item.filePath);
            markAddedDir(path.dirname(moved.dest));
          }
        } catch {}
      } else {
        migratedFiles += 1;
        markRemoved(item.filePath);
        markAddedDir(path.dirname(dst));
      }
    }
  }

  // Step E: Stale .tmp files (> 24h)
  for (const f of tmpFiles) {
    if (isProtected(f.filePath)) continue;
    if ((nowMs - f.mtimeMs) > tmpRetentionMs) {
      if (apply) {
        if (unlinkFileSafe(f.filePath)) {
          deletedTmpFiles += 1;
          freedBytes += f.size;
          freedTmpBytes += f.size;
          markRemoved(f.filePath);
        }
      } else {
        deletedTmpFiles += 1;
        freedBytes += f.size;
        freedTmpBytes += f.size;
        markRemoved(f.filePath);
      }
    }
  }

  // Short-locked read-merge-write of handoff-index.jsonl (prevents overwriting concurrent executeHandoff appends)
  let prunedIndexEntries = 0;
  if (apply) {
    prunedIndexEntries = withGuardLock(indexFile, () => {
      const latestItems = readHandoffIndex(indexFile);
      const nextIndex = [];
      let pruned = 0;
      let changed = false;
      for (const cur of latestItems) {
        const idKey = cur?.handoff_id ? `id:${cur.handoff_id}` : null;
        const pathKey = cur?.file_path ? `path:${normFsKey(cur.file_path)}` : null;
        const shouldDelete = (idKey && deletesByKey.has(idKey)) || (pathKey && deletesByKey.has(pathKey));
        if (shouldDelete) {
          pruned += 1;
          changed = true;
          continue;
        }
        const upd = (idKey && updatesByKey.get(idKey)) || (pathKey && updatesByKey.get(pathKey)) || null;
        if (upd) {
          nextIndex.push({ ...cur, ...upd });
          changed = true;
          continue;
        }
        if (archiveExpireMs !== null && cur?.file_path && !fs.existsSync(cur.file_path)) {
          const createdMs = Date.parse(cur.created_at || '');
          if (Number.isFinite(createdMs) && (nowMs - createdMs) > archiveExpireMs) {
            pruned += 1;
            changed = true;
            continue;
          }
        }
        nextIndex.push(cur);
      }
      if (changed) {
        writeHandoffIndex(indexFile, nextIndex);
      }
      return pruned;
    });
  } else {
    if (archiveExpireMs !== null) {
      for (let i = 0; i < indexItems.length; i++) {
        if (deletePositionsPreview.has(i)) continue;
        const cur = indexItems[i];
        const idKey = cur?.handoff_id ? `id:${cur.handoff_id}` : null;
        const pathKey = cur?.file_path ? `path:${normFsKey(cur.file_path)}` : null;
        if ((idKey && updatesByKey.has(idKey)) || (pathKey && updatesByKey.has(pathKey))) continue;
        if (!cur?.file_path || fs.existsSync(cur.file_path)) continue;
        const createdMs = Date.parse(cur.created_at || '');
        if (Number.isFinite(createdMs) && (nowMs - createdMs) > archiveExpireMs) {
          deletePositionsPreview.add(i);
        }
      }
    }
    prunedIndexEntries = deletePositionsPreview.size;
  }

  // Step F: Clean empty date subdirectories under active/, archive/, reviews/, .tmp/
  let removedEmptyDirs = 0;
  if (apply) {
    for (const bucketDir of [activeDir, archiveDir, reviewsDir, tmpDir]) {
      removedEmptyDirs += removeEmptyDirsBottomUp(bucketDir, false);
    }
  } else {
    for (const bucketDir of [activeDir, archiveDir, reviewsDir, tmpDir]) {
      removedEmptyDirs += countSimulatedEmptyDirs(bucketDir, removedSet, addedDirsSet);
    }
  }

  return {
    project_dir: projectHandoffDir,
    dry_run: !apply,
    migrated_files: migratedFiles,
    archived_files: archivedFiles,
    deleted_archived_handoffs: deletedArchivedHandoffs,
    deleted_review_packets: deletedReviewPackets,
    deleted_tmp_files: deletedTmpFiles,
    pruned_index_entries: prunedIndexEntries,
    removed_empty_dirs: removedEmptyDirs,
    freed_bytes: freedBytes,
    freed_mb: round2(freedBytes / 1048576),
    freed_by_category: {
      expired_handoffs: { files: deletedArchivedHandoffs, bytes: freedHandoffBytes },
      expired_review_packets: { files: deletedReviewPackets, bytes: freedReviewBytes },
      stale_handoff_tmp: { files: deletedTmpFiles, bytes: freedTmpBytes }
    }
  };
}

function cleanupReviewPacketsForProject(rawProjectHandoffDir, handoffCfg = {}, options = {}) {
  const projectHandoffDir = rawProjectHandoffDir ? path.resolve(rawProjectHandoffDir) : '';
  if (!projectHandoffDir || !fs.existsSync(projectHandoffDir)) {
    return { deleted: 0, migrated: 0, freed_bytes: 0, removed_empty_dirs: 0 };
  }
  const nowMs = options.nowMs ?? Date.now();
  const apply = options.apply !== false;
  const cfg = { ...DEFAULT_HANDOFF, ...(handoffCfg || {}) };
  const granularity = cfg.date_folder === 'month' ? 'month' : 'day';
  const reviewRetentionDays = Math.max(0, Math.floor(Number(cfg.review_retention_days ?? DEFAULT_HANDOFF.review_retention_days)));
  const effectiveWindowMs = reviewRetentionDays === 0 ? REVIEW_INFLIGHT_GRACE_MS : reviewRetentionDays * DAY_MS;
  const reviewKeepMax = Math.max(0, Math.floor(Number(cfg.review_keep_max ?? DEFAULT_HANDOFF.review_keep_max)));
  const protectSet = new Set((options.protectFiles || []).filter(Boolean).map(p => normFsKey(p)));
  const isProtected = fp => protectSet.has(normFsKey(fp));

  const reviewsDir = path.join(projectHandoffDir, 'reviews');
  const isMdFile = name => name.toLowerCase().endsWith('.md');
  const reviewFiles = collectFilesRecursive(reviewsDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const flatReviews = [];
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(projectHandoffDir, { withFileTypes: true }); } catch {}
  for (const e of rootEntries) {
    if (!e.isFile() || !LEGACY_REVIEW_FILE_RE.test(e.name)) continue;
    const fp = path.join(projectHandoffDir, e.name);
    try {
      const st = fs.statSync(fp);
      flatReviews.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs, isFlat: true });
    } catch {}
  }

  const candidates = [...reviewFiles, ...flatReviews];
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  let deleted = 0;
  let migrated = 0;
  let freedBytes = 0;
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (isProtected(item.filePath)) continue;
    const ageMs = nowMs - item.mtimeMs;
    const keep = reviewKeepMax > 0 && i < reviewKeepMax && ageMs <= effectiveWindowMs;
    if (!keep) {
      if (apply) {
        if (unlinkFileSafe(item.filePath)) {
          deleted += 1;
          freedBytes += item.size;
        }
      } else {
        deleted += 1;
        freedBytes += item.size;
      }
    } else if (item.isFlat) {
      const dst = path.join(reviewsDir, formatLocalDateFolder(item.mtimeMs, granularity), item.name);
      if (apply) {
        try {
          const moved = moveFileSafe(item.filePath, dst);
          if (moved.ok) migrated += 1;
        } catch {}
      } else {
        migrated += 1;
      }
    }
  }

  const removedEmptyDirs = apply ? removeEmptyDirsBottomUp(reviewsDir, false) : 0;
  return { deleted, migrated, freed_bytes: freedBytes, removed_empty_dirs: removedEmptyDirs };
}

function cleanupConsumedEphemeralPromptFile(promptFile, handoffRootDirs = []) {
  if (!promptFile || typeof promptFile !== 'string') return { cleaned: false };
  const resolved = path.resolve(promptFile);
  if (!fs.existsSync(resolved)) return { cleaned: false };
  let st;
  try { st = fs.statSync(resolved); } catch { return { cleaned: false }; }
  if (!st.isFile()) return { cleaned: false };
  const baseLower = path.basename(resolved).toLowerCase();
  if (baseLower === 'latest.md' || baseLower.endsWith('.lock')) return { cleaned: false };

  for (const rawRoot of handoffRootDirs || []) {
    if (!rawRoot || typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const rootAbs = path.resolve(rawRoot.trim());
    const rel = path.relative(rootAbs, resolved);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep).filter(Boolean);
    let bucketRoot = null;
    if (parts.length >= 2 && (parts[0] === 'reviews' || parts[0] === '.tmp')) {
      bucketRoot = path.join(rootAbs, parts[0]);
    } else if (parts.length >= 3 && (parts[1] === 'reviews' || parts[1] === '.tmp')) {
      bucketRoot = path.join(rootAbs, parts[0], parts[1]);
    }
    if (!bucketRoot) continue;
    const ok = unlinkFileSafe(resolved);
    if (ok) {
      removeEmptyDirsBottomUp(bucketRoot, false);
      return { cleaned: true, file: resolved };
    }
  }
  return { cleaned: false };
}

function maybeAutoMaintainProjectHandoffs(projectHandoffDir, handoffCfg = {}, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const cfg = { ...DEFAULT_HANDOFF, ...(handoffCfg || {}) };
  const intervalHours = Number(cfg.auto_maintain_interval_hours ?? DEFAULT_HANDOFF.auto_maintain_interval_hours);
  if (!Number.isFinite(intervalHours) || intervalHours <= 0) {
    return { skipped: true, reason: 'disabled' };
  }
  if (!projectHandoffDir || !fs.existsSync(projectHandoffDir)) {
    return { skipped: true, reason: 'dir_missing' };
  }
  const metaFile = path.join(projectHandoffDir, '.maintenance-meta.json');
  try {
    if (fs.existsSync(metaFile)) {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const lastMs = Date.parse(meta?.last_run_at || '');
      if (Number.isFinite(lastMs) && (nowMs - lastMs) < intervalHours * 3600 * 1000) {
        return { skipped: true, reason: 'throttled', last_run_at: meta.last_run_at };
      }
    }
  } catch {}

  const summary = maintainHandoffProjectDir(projectHandoffDir, cfg, {
    nowMs,
    apply: true,
    protectFiles: options.protectFiles || []
  });
  try {
    saveAtomic(metaFile, {
      schema: 1,
      last_run_at: new Date(nowMs).toISOString(),
      last_summary: summary
    });
  } catch {}
  return { skipped: false, ...summary };
}

function maintainHandoffStorage({ rootDirs = [], projectDirs = [], policy = {}, nowMs = Date.now(), apply = false, protectFiles = [] } = {}) {
  const handoffCfg = { ...DEFAULT_HANDOFF, ...(policy?.handoff || {}) };
  const resolvedRoots = [];
  const seenRoots = new Set();
  for (const r of rootDirs || []) {
    if (!r || typeof r !== 'string') continue;
    const abs = path.resolve(r);
    const key = normFsKey(abs);
    if (seenRoots.has(key) || !fs.existsSync(abs)) continue;
    seenRoots.add(key);
    resolvedRoots.push(abs);
  }

  const targetProjectDirs = [];
  const seenProjects = new Set();
  const addProjectDir = p => {
    if (!p || typeof p !== 'string') return;
    const abs = path.resolve(p);
    const key = normFsKey(abs);
    if (seenProjects.has(key) || !fs.existsSync(abs)) return;
    seenProjects.add(key);
    targetProjectDirs.push(abs);
  };

  for (const root of resolvedRoots) {
    // If the caller pointed directly to a single project handoff directory, maintain it directly without scanning bucket subdirs.
    if (
      fs.existsSync(path.join(root, 'handoff-index.jsonl')) ||
      fs.existsSync(path.join(root, 'LATEST.md')) ||
      fs.existsSync(path.join(root, '.maintenance-meta.json'))
    ) {
      addProjectDir(root);
      continue;
    }
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) {
        const cand = path.join(root, e.name);
        if (isHandoffProjectDir(cand)) {
          addProjectDir(cand);
        }
      }
    }
  }
  for (const p of projectDirs || []) {
    if (isHandoffProjectDir(p)) addProjectDir(p);
  }

  const projects = [];
  let migratedFiles = 0;
  let archivedFiles = 0;
  let deletedArchivedHandoffs = 0;
  let deletedReviewPackets = 0;
  let deletedTmpFiles = 0;
  let prunedIndexEntries = 0;
  let removedEmptyDirs = 0;
  let freedBytes = 0;
  let freedHandoffBytes = 0;
  let freedReviewBytes = 0;
  let freedTmpBytes = 0;

  for (const pDir of targetProjectDirs) {
    const res = maintainHandoffProjectDir(pDir, handoffCfg, { nowMs, apply, protectFiles });
    projects.push(res);
    migratedFiles += res.migrated_files;
    archivedFiles += res.archived_files;
    deletedArchivedHandoffs += res.deleted_archived_handoffs;
    deletedReviewPackets += res.deleted_review_packets;
    deletedTmpFiles += res.deleted_tmp_files;
    prunedIndexEntries += res.pruned_index_entries;
    removedEmptyDirs += res.removed_empty_dirs;
    freedBytes += res.freed_bytes;
    freedHandoffBytes += res.freed_by_category?.expired_handoffs?.bytes || 0;
    freedReviewBytes += res.freed_by_category?.expired_review_packets?.bytes || 0;
    freedTmpBytes += res.freed_by_category?.stale_handoff_tmp?.bytes || 0;
  }

  return {
    dry_run: !apply,
    roots: resolvedRoots,
    scanned_projects: projects.length,
    migrated_files: migratedFiles,
    archived_files: archivedFiles,
    deleted_archived_handoffs: deletedArchivedHandoffs,
    deleted_review_packets: deletedReviewPackets,
    deleted_tmp_files: deletedTmpFiles,
    pruned_index_entries: prunedIndexEntries,
    removed_empty_dirs: removedEmptyDirs,
    freed_bytes: freedBytes,
    freed_mb: round2(freedBytes / 1048576),
    freed_by_category: {
      expired_handoffs: { files: deletedArchivedHandoffs, bytes: freedHandoffBytes },
      expired_review_packets: { files: deletedReviewPackets, bytes: freedReviewBytes },
      stale_handoff_tmp: { files: deletedTmpFiles, bytes: freedTmpBytes }
    },
    projects
  };
}

function extractKeywords(text, title, touchedFiles = []) {
  const words = new Set();
  for (const f of touchedFiles) {
    const base = path.basename(f).replace(/\.[^.]+$/, '');
    if (base.length >= 2) words.add(base);
  }
  const source = `${title || ''} ${text || ''}`;
  const matches = source.match(/[A-Za-z0-9_.-]{3,32}|[\u4e00-\u9fa5]{2,8}/g) || [];
  for (const m of matches) {
    if (words.size >= 24) break;
    words.add(m);
  }
  return [...words];
}

function buildHandoffDocument({
  handoffId,
  chainId,
  seq,
  fromTitle,
  nextTitle,
  fromConversationId,
  resolvedModel,
  projectRoot,
  contextMetrics,
  gitSnapshot,
  bodyMarkdown,
  modeScriptPath,
  nowMs
}) {
  const ctxSummary = contextMetrics?.available
    ? `${contextMetrics.latest_context_tokens.toLocaleString('en-US')} tokens（峰值 ${contextMetrics.max_context_tokens.toLocaleString('en-US')}，USER_INPUT=${contextMetrics.user_turns}，TOOL_ROUNDS=${contextMetrics.tool_rounds}，CHECKPOINT=${contextMetrics.checkpoint_count}）`
    : '未提供转录统计';
  const wtLines = Array.isArray(gitSnapshot?.linked_worktrees) && gitSnapshot.linked_worktrees.length
    ? [
        `- **关联 Git Worktrees（${gitSnapshot.linked_worktrees.length} 个，换窗中途不删除，任务最终合并验收后统一安全清理）**：`,
        ...gitSnapshot.linked_worktrees.map(wt => {
          const stText = wt.prunable
            ? '目录已缺失(prunable)'
            : `${wt.dirty ? '有未提交改动' : '干净'} / ${wt.merged ? '已合入主干' : '未合并'}`;
          return `  - \`${wt.path}\`（分支 \`${wt.branch || 'detached'}\`，${stText}${wt.safe_to_clean ? ' · 可安全清理' : ''}）`;
        })
      ]
    : [];
  const gitLines = gitSnapshot?.available
    ? [
        `- **Git 分支 / HEAD**：\`${gitSnapshot.branch}\` @ \`${gitSnapshot.head || 'unknown'}\``,
        `- **工作区状态**：${gitSnapshot.status_short ? `有未提交改动（${gitSnapshot.touched_files.length} 个文件）` : '干净'}`,
        ...wtLines,
        ...(gitSnapshot.recent_commits?.length ? ['- **最近提交**：', ...gitSnapshot.recent_commits.slice(0, 3).map(c => `  - \`${c}\``)] : [])
      ]
    : ['- **Git 状态**：不可用或非 Git 仓库'];

  const recallCmd = `pwsh -NoProfile -File "${modeScriptPath.replace(/\\/g, '/')}" recall --project "${String(projectRoot || '').replace(/\\/g, '/')}" --query "<关键词>"`;
  const pruneWtCmd = `pwsh -NoProfile -File "${modeScriptPath.replace(/\\/g, '/')}" prune-cache --project "${String(projectRoot || '').replace(/\\/g, '/')}" --clean-merged-worktrees --apply`;

  return [
    `# 结构化交接单 #${seq}：${nextTitle}`,
    '',
    '## 元数据与客观现场',
    '',
    `- **Handoff ID**：\`${handoffId}\`（链 \`${chainId}\` 第 ${seq} 棒）`,
    `- **生成时间**：\`${new Date(nowMs).toISOString()}\``,
    `- **项目根目录**：\`${projectRoot || ''}\``,
    `- **来源会话**：\`${fromConversationId || 'manual'}\`（原标题：${fromTitle || '无'}）`,
    `- **继承模型**：\`${resolvedModel}\``,
    `- **来源会话上下文水位**：${ctxSummary}`,
    ...gitLines,
    '',
    bodyMarkdown.trim(),
    '',
    '## 历史任务回忆与任务收口资源清理',
    '',
    `- 当需要回忆早期任务细节、已排除方案或旧对话上下文时，运行：\`${recallCmd}\``,
    '- 若温记忆摘要不足，加 `--deep` 参数可按需直查归档旧窗口的局部原始对话片段。',
    `- **收口清理（严禁在换窗中途删除在用 worktree）**：当本任务全部合并验收完成后，请清理本任务链登记的 \`.tmp\` 临时脚本，并运行 \`${pruneWtCmd}\` 安全清理已合入主干且工作区干净的闲置 linked worktree（未合并或有未提交改动会自动跳过）。`,
    ''
  ].join('\n');
}

function buildRelayPrompt({ handoffFile, nextTitle, projectRoot, modeScriptPath }) {
  const recallCmd = `pwsh -NoProfile -File "${modeScriptPath.replace(/\\/g, '/')}" recall --project "${String(projectRoot || '').replace(/\\/g, '/')}" --query "<关键词>"`;
  return [
    `你是接力会话「${nextTitle}」（全新干净上下文，不继承旧聊天窗噪声）。`,
    `请先读取结构化交接单 \`${handoffFile}\`，并现场核对 \`git status --short\` 与相关文件最新内容（不要盲信历史推测）。`,
    `若后续需要回顾早期已完成任务或前序决策细节，请运行 \`${recallCmd}\`（必要时加 \`--deep\`）。`,
    '核实完毕后，直接从交接单中的「下一步第一动作」与「未完成清单」开始推进。'
  ].join('\n');
}

async function executeHandoff(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const fetchImpl = options.fetchImpl || fetch;
  const projectPolicy = options.projectPolicy || {};
  const handoffCfg = { ...DEFAULT_HANDOFF, ...(projectPolicy.handoff || {}) };
  const scopes = Array.isArray(options.scopes) ? options.scopes : (options.scope ? [options.scope] : []);
  const primaryScope = options.scope || scopes[0] || null;
  const projectRoot = options.projectRoot || primaryScope?.project || '';

  let rawBody = typeof options.content === 'string' ? options.content : '';
  if (!rawBody && options.contentFile) {
    rawBody = fs.readFileSync(path.resolve(options.contentFile), 'utf8');
  }
  const validation = validateHandoffContent(rawBody);
  if (!validation.ok) {
    return { ok: false, invalid_content: true, missing: validation.missing, reason: validation.reason };
  }

  const lsAddress = options.lsAddress !== undefined ? options.lsAddress : (process.env.ANTIGRAVITY_LS_ADDRESS ?? null);
  const csrfToken = options.csrfToken !== undefined ? options.csrfToken : (process.env.ANTIGRAVITY_CSRF_TOKEN ?? null);
  const fromConversationId = options.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '';
  const projectId = options.projectId ?? process.env.ANTIGRAVITY_PROJECT_ID ?? null;

  if (handoffCfg.block_on_active_tasks !== false && !options.force) {
    const activeCheck = await checkActiveTasksBeforeHandoff({
      scopes,
      conversationId: fromConversationId,
      lsAddress: options.dryRun ? null : lsAddress,
      csrfToken: options.dryRun ? null : csrfToken,
      fetchImpl,
      nowMs
    });
    if (activeCheck.blocked) {
      return {
        ok: false,
        blocked: true,
        reason: activeCheck.summary,
        active_codex: activeCheck.active_codex,
        active_subagents: activeCheck.active_subagents
      };
    }
  }

  const handoffDir = resolveHandoffDir(projectPolicy, primaryScope, projectRoot, options);
  fs.mkdirSync(handoffDir, { recursive: true });
  const indexFile = path.join(handoffDir, 'handoff-index.jsonl');
  const contentHash = crypto.createHash('sha256').update(rawBody.trim(), 'utf8').digest('hex').slice(0, 16);

  // Idempotency check within 120s for identical handoff request unless --force is passed
  if (!options.force && !options.dryRun) {
    const existing = readHandoffIndex(indexFile);
    const duplicate = existing.find(item =>
      item.from_conversation_id === (fromConversationId || null) &&
      item.content_hash === contentHash &&
      item.to_conversation_id &&
      Number.isFinite(Date.parse(item.created_at)) &&
      (nowMs - Date.parse(item.created_at)) < 120000
    );
    if (duplicate) {
      return {
        ok: true,
        reused: true,
        mode: 'reused_recent',
        handoff_id: duplicate.handoff_id,
        to_conversation_id: duplicate.to_conversation_id,
        next_title: duplicate.next_title,
        handoff_file: duplicate.file_path
      };
    }
  }

  const transcriptPath = options.transcriptPath || (
    fromConversationId
      ? path.join(options.brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain'), fromConversationId, '.system_generated', 'logs', 'transcript.jsonl')
      : null
  );
  const ctxMetrics = inspectConversationContext(transcriptPath);
  const gitSnapshot = options.gitSnapshot || collectGitSnapshot(projectRoot);

  let sourceConv = null;
  if (!options.dryRun && lsAddress && csrfToken && fromConversationId) {
    try {
      sourceConv = await callConversationApi({
        lsAddress,
        csrfToken,
        method: 'GetConversation',
        body: { conversationId: fromConversationId },
        fetchImpl
      });
    } catch {}
  }

  const currentTitle = options.title || sourceConv?.annotations?.title || '';
  const fallbackSummary = sourceConv?.state?.summary || '';
  const nextTitle = nextConversationTitle(currentTitle, fallbackSummary, handoffCfg.title_suffix_style || 'hash');

  const resolvedModel = options.model
    || (handoffCfg.inherit_model !== false ? (options.hostModel || ctxMetrics.primary_model || null) : null)
    || 'flash';

  const priorIndex = readHandoffIndex(indexFile);
  const prevLink = fromConversationId
    ? [...priorIndex].reverse().find(it => it.to_conversation_id === fromConversationId || it.from_conversation_id === fromConversationId)
    : null;
  const chainId = prevLink?.chain_id || crypto.randomBytes(6).toString('hex');
  const seq = prevLink ? (Number(prevLink.seq) || 1) + 1 : 2;
  const handoffId = crypto.randomBytes(6).toString('hex');

  const modeScriptPath = options.modeScriptPath || path.resolve(__dirname, '..', 'scripts', 'Mode.ps1');
  const fullMarkdown = buildHandoffDocument({
    handoffId,
    chainId,
    seq,
    fromTitle: stripLegacyTitlePrefixes(currentTitle),
    nextTitle,
    fromConversationId,
    resolvedModel,
    projectRoot,
    contextMetrics: ctxMetrics,
    gitSnapshot,
    bodyMarkdown: rawBody,
    modeScriptPath,
    nowMs
  });

  const dateFolder = formatLocalDateFolder(nowMs, handoffCfg.date_folder || 'day');
  const activeBucketDir = resolveHandoffBucketDir(handoffDir, 'active', nowMs, handoffCfg.date_folder || 'day');
  fs.mkdirSync(activeBucketDir, { recursive: true });
  const fileName = `${formatLocalStamp(nowMs)}-seq${seq}-${handoffId.slice(0, 8)}.md`;
  const handoffFile = path.join(activeBucketDir, fileName);
  const latestFile = path.join(handoffDir, 'LATEST.md');

  fs.writeFileSync(handoffFile, fullMarkdown, 'utf8');
  fs.writeFileSync(latestFile, fullMarkdown, 'utf8');

  const readyPrompt = buildRelayPrompt({ handoffFile, nextTitle, projectRoot, modeScriptPath });
  const summaryLine = rawBody.replace(/\r?\n/g, ' ').replace(/#+\s*/g, '').trim().slice(0, 220);

  const indexRecord = {
    handoff_id: handoffId,
    chain_id: chainId,
    seq,
    title: stripLegacyTitlePrefixes(currentTitle) || null,
    next_title: nextTitle,
    from_conversation_id: fromConversationId || null,
    to_conversation_id: null,
    model: resolvedModel,
    content_hash: contentHash,
    created_at: new Date(nowMs).toISOString(),
    date_folder: dateFolder,
    archived: false,
    git_branch: gitSnapshot.available ? gitSnapshot.branch : null,
    git_head: gitSnapshot.available ? gitSnapshot.head : null,
    touched_files: gitSnapshot.available ? gitSnapshot.touched_files.slice(0, 30) : [],
    summary: summaryLine,
    keywords: extractKeywords(rawBody, nextTitle, gitSnapshot.touched_files || []),
    file_path: handoffFile
  };

  const contextGuardStateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, primaryScope);
  const fromPrefs = contextGuardStateFile && fromConversationId
    ? getConversationHandoffPrefs(contextGuardStateFile, fromConversationId)
    : { has_override: false, auto_handoff: false, archive_old: false };
  const shouldArchiveOld = options.archiveOld !== undefined
    ? Boolean(options.archiveOld)
    : (handoffCfg.archive_old_conversation !== false || Boolean(fromPrefs.auto_handoff));
  let inheritedPrefs = null;

  let mode = 'offline_fallback';
  let toConversationId = null;
  let oldArchived = false;
  let apiError = null;

  if (options.dryRun) {
    mode = 'dry_run';
  } else if (lsAddress && csrfToken) {
    try {
      const createBody = {
        title: nextTitle,
        model: resolvedModel,
        tags: ['handoff-relay'],
        prompt: [{ text: readyPrompt }]
      };
      if (projectId) createBody.projectId = projectId;
      const created = await callConversationApi({
        lsAddress,
        csrfToken,
        method: 'CreateConversation',
        body: createBody,
        fetchImpl
      });
      toConversationId = created?.conversation?.id || null;
      indexRecord.to_conversation_id = toConversationId;
      mode = 'created';

      // Propagate per-conversation non-default prefs (auto_handoff / archive_old) into the new relay window
      if (contextGuardStateFile && fromConversationId && toConversationId) {
        try {
          inheritedPrefs = inheritConversationHandoffPrefs(contextGuardStateFile, fromConversationId, toConversationId, nowMs);
        } catch {}
      }

      if (fromConversationId) {
        try {
          const existingTags = Array.isArray(sourceConv?.annotations?.tags) ? sourceConv.annotations.tags : [];
          const nextTags = [...new Set([...existingTags, 'handed-off'])];
          const annotations = { tags: nextTags };
          if (shouldArchiveOld) {
            annotations.archived = true;
            oldArchived = true;
          }
          await callConversationApi({
            lsAddress,
            csrfToken,
            method: 'UpdateConversation',
            body: { conversationId: fromConversationId, annotations },
            fetchImpl
          });
        } catch {}
      }
    } catch (error) {
      apiError = error.message;
      mode = 'offline_fallback';
    }
  }

  withGuardLock(indexFile, () => {
    const items = readHandoffIndex(indexFile);
    items.push(indexRecord);
    writeHandoffIndex(indexFile, items);
  });

  let cleanedContentFile = false;
  if (!options.dryRun && options.contentFile) {
    try {
      const resolvedSrc = path.resolve(options.contentFile);
      const tmpDir = path.resolve(handoffDir, '.tmp');
      const rel = path.relative(tmpDir, resolvedSrc);
      if (
        rel &&
        rel !== '..' &&
        !rel.startsWith('..' + path.sep) &&
        !path.isAbsolute(rel) &&
        !sameFsPath(resolvedSrc, handoffFile) &&
        fs.existsSync(resolvedSrc)
      ) {
        cleanedContentFile = unlinkFileSafe(resolvedSrc);
      }
    } catch {}
  }

  let maintenance = null;
  if (!options.dryRun && !options.skipMaintenance) {
    try {
      const m = maybeAutoMaintainProjectHandoffs(handoffDir, handoffCfg, { nowMs, protectFiles: [handoffFile] });
      if (m && !m.skipped) maintenance = m;
    } catch {}
  }

  return {
    ok: true,
    mode,
    handoff_id: handoffId,
    chain_id: chainId,
    seq,
    next_title: nextTitle,
    from_conversation_id: fromConversationId || null,
    to_conversation_id: toConversationId,
    model: resolvedModel,
    old_archived: oldArchived,
    inherited_prefs: inheritedPrefs,
    cleaned_content_file: cleanedContentFile,
    ...(maintenance ? { maintenance } : {}),
    handoff_file: handoffFile,
    latest_file: latestFile,
    index_file: indexFile,
    ready_prompt: readyPrompt,
    ...(apiError ? { api_error: apiError } : {})
  };
}

function tokenizeQuery(query) {
  return String(query || '')
    .trim()
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .filter(t => t.length >= 2);
}

function scoreMatch(haystack, tokens, rawQuery) {
  const lower = String(haystack || '').toLowerCase();
  if (!lower) return 0;
  let score = 0;
  const q = String(rawQuery || '').trim().toLowerCase();
  if (q && lower.includes(q)) score += 10;
  for (const t of tokens) {
    if (lower.includes(t)) score += 3;
  }
  return score;
}

function extractExcerpt(text, tokens, rawQuery, maxLen = 400) {
  const str = String(text || '');
  if (!str) return '';
  const lower = str.toLowerCase();
  const q = String(rawQuery || '').trim().toLowerCase();
  let idx = q ? lower.indexOf(q) : -1;
  if (idx < 0) {
    for (const t of tokens) {
      idx = lower.indexOf(t);
      if (idx >= 0) break;
    }
  }
  if (idx < 0) return str.slice(0, maxLen);
  const start = Math.max(0, idx - 120);
  const end = Math.min(str.length, start + maxLen);
  return `${start > 0 ? '...' : ''}${str.slice(start, end)}${end < str.length ? '...' : ''}`;
}

function searchColdTranscript(transcriptPath, tokens, rawQuery, limit = 5) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return []; }
  const hits = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || !['USER_INPUT', 'PLANNER_RESPONSE', 'CHECKPOINT'].includes(row.type)) continue;
    const content = typeof row.content === 'string' ? row.content : '';
    if (!content) continue;
    const sc = scoreMatch(content, tokens, rawQuery);
    if (sc > 0) {
      hits.push({
        type: row.type,
        step_index: row.step_index ?? null,
        created_at: row.created_at || row.timestamp || null,
        score: sc,
        excerpt: extractExcerpt(content, tokens, rawQuery, 300)
      });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

function recallHistory({
  projectRoot,
  query,
  limit = 5,
  deep = false,
  policy = {},
  scope = null,
  policyPath = null,
  brainDir = null,
  options = {}
}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('recall requires a non-empty --query');
  const tokens = tokenizeQuery(q);
  const maxItems = Math.max(1, Math.min(20, Number(limit) || 5));

  let handoffDir = null;
  try {
    handoffDir = resolveHandoffDir(policy, scope, projectRoot, { ...options, policyPath });
  } catch {
    handoffDir = null;
  }

  // Layer 1: Warm memory (handoff-index.jsonl + handoff markdown files)
  const warmHits = [];
  const indexItems = handoffDir ? readHandoffIndex(path.join(handoffDir, 'handoff-index.jsonl')) : [];
  let fallbackByBasename = null;
  const resolveExistingHandoffFile = filePath => {
    if (filePath && fs.existsSync(filePath)) return { path: filePath, bucket: null };
    if (!handoffDir || !filePath) return { path: null, bucket: null };
    if (!fallbackByBasename) {
      fallbackByBasename = new Map();
      const isMd = name => name.toLowerCase().endsWith('.md');
      for (const f of collectFilesRecursive(path.join(handoffDir, 'active'), isMd)) {
        const key = f.name.toLowerCase();
        if (!fallbackByBasename.has(key)) fallbackByBasename.set(key, { path: f.filePath, bucket: 'active' });
      }
      for (const f of collectFilesRecursive(path.join(handoffDir, 'archive'), isMd)) {
        const key = f.name.toLowerCase();
        if (!fallbackByBasename.has(key)) fallbackByBasename.set(key, { path: f.filePath, bucket: 'archive' });
      }
    }
    return fallbackByBasename.get(path.basename(filePath).toLowerCase()) || { path: null, bucket: null };
  };
  for (const item of indexItems) {
    let fileText = '';
    const located = resolveExistingHandoffFile(item.file_path);
    const resolvedPath = located.path;
    if (resolvedPath) {
      try { fileText = fs.readFileSync(resolvedPath, 'utf8'); } catch {}
    }
    const isArchived = located.bucket === 'archive' ? true : (located.bucket === 'active' ? false : Boolean(item.archived));
    const hay = [
      item.title,
      item.next_title,
      item.summary,
      ...(item.keywords || []),
      ...(item.touched_files || []),
      fileText
    ].filter(Boolean).join('\n');
    const score = scoreMatch(hay, tokens, q);
    if (score > 0) {
      warmHits.push({
        handoff_id: item.handoff_id,
        seq: item.seq,
        title: item.next_title || item.title,
        from_conversation_id: item.from_conversation_id,
        to_conversation_id: item.to_conversation_id,
        created_at: item.created_at,
        archived: isArchived,
        git_branch: item.git_branch,
        git_head: item.git_head,
        file_path: resolvedPath || item.file_path,
        score,
        excerpt: extractExcerpt(fileText || item.summary, tokens, q, 400)
      });
    }
  }
  warmHits.sort((a, b) => b.score - a.score || String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const topWarm = warmHits.slice(0, maxItems);

  // Layer 2: Git history anchors
  const gitMatches = [];
  if (projectRoot && fs.existsSync(projectRoot)) {
    const logRes = runGit(projectRoot, ['log', '--all', '--oneline', '-n', '5', `--grep=${q}`, '--regexp-ignore-case']);
    if (logRes.ok && logRes.stdout) {
      gitMatches.push(...logRes.stdout.split(/\r?\n/).filter(Boolean));
    }
    if (gitMatches.length < 5) {
      const pathHits = runGit(projectRoot, ['log', '--oneline', '-n', '5', '--', `*${q}*`]);
      if (pathHits.ok && pathHits.stdout) {
        for (const l of pathHits.stdout.split(/\r?\n/).filter(Boolean)) {
          if (!gitMatches.includes(l) && gitMatches.length < 5) gitMatches.push(l);
        }
      }
    }
  }

  // Layer 3: Cold archive transcripts (only when --deep or warm hits < maxItems)
  const coldHits = [];
  if (deep || topWarm.length < maxItems) {
    const resolvedBrain = brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    const convIds = new Set();
    if (options.conversationId) convIds.add(options.conversationId);
    for (const w of topWarm) {
      if (w.from_conversation_id) convIds.add(w.from_conversation_id);
      if (w.to_conversation_id) convIds.add(w.to_conversation_id);
    }
    if (deep) {
      for (const item of [...indexItems].reverse().slice(0, 10)) {
        if (item.from_conversation_id) convIds.add(item.from_conversation_id);
      }
    }
    for (const cid of convIds) {
      if (coldHits.length >= 5) break;
      const tp = path.join(resolvedBrain, cid, '.system_generated', 'logs', 'transcript.jsonl');
      const found = searchColdTranscript(tp, tokens, q, 5 - coldHits.length);
      for (const h of found) {
        coldHits.push({ conversation_id: cid, ...h });
      }
    }
  }

  return {
    query: q,
    handoff_dir: handoffDir,
    warm_hits: topWarm,
    git_commits: gitMatches.slice(0, 5),
    cold_hits: coldHits.slice(0, 5)
  };
}

module.exports = {
  REQUIRED_HANDOFF_SECTIONS,
  nextConversationTitle,
  validateHandoffContent,
  inspectLinkedWorktrees,
  cleanMergedWorktrees,
  collectGitSnapshot,
  resolveHandoffRootDir,
  resolveHandoffDir,
  resolveHandoffBucketDir,
  formatLocalDateFolder,
  formatLocalStamp,
  REVIEW_INFLIGHT_GRACE_MS,
  isHandoffProjectDir,
  moveFileSafe,
  cleanupReviewPacketsForProject,
  cleanupConsumedEphemeralPromptFile,
  maintainHandoffProjectDir,
  maybeAutoMaintainProjectHandoffs,
  maintainHandoffStorage,
  checkActiveTasksBeforeHandoff,
  executeHandoff,
  recallHistory,
  readHandoffIndex
};
