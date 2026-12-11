'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DEFAULT_HANDOFF } = require('./param-catalog.cjs');
const { saveAtomic, activeCodexTasks } = require('./routing-policy.cjs');
const { withGuardLock } = require('./agy-guard.cjs');
const {
  inspectConversationContext,
  defaultContextGuardStatePath,
  loadContextGuardState,
  getConversationHandoffPrefs,
  inheritConversationHandoffPrefs,
  markConversationHandedOff,
  isExplicitUserHandoffRequest
} = require('./context-guard.cjs');
const {
  runGit,
  inspectLinkedWorktrees,
  cleanMergedWorktrees,
  collectGitSnapshot
} = require('./handoff-git.cjs');
const {
  REVIEW_INFLIGHT_GRACE_MS,
  sameFsPath,
  resolveHandoffRootDir,
  resolveHandoffDir,
  formatLocalDateFolder,
  formatLocalStamp,
  resolveHandoffBucketDir,
  readHandoffIndex,
  writeHandoffIndex,
  unlinkFileSafe,
  moveFileSafe,
  isHandoffProjectDir,
  collectFilesRecursive,
  maintainHandoffProjectDir,
  cleanupReviewPacketsForProject,
  cleanupConsumedEphemeralPromptFile,
  maybeAutoMaintainProjectHandoffs,
  maintainHandoffStorage
} = require('./handoff-storage.cjs');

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

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function discoverLocalLsCredentials({ lsAddress, csrfToken, env = process.env, appDataDir = null } = {}) {
  if (lsAddress !== undefined || csrfToken !== undefined) {
    return {
      lsAddress: lsAddress !== undefined ? lsAddress : (env?.ANTIGRAVITY_LS_ADDRESS ?? null),
      csrfToken: csrfToken !== undefined ? csrfToken : (env?.ANTIGRAVITY_CSRF_TOKEN ?? null),
      source: 'explicit'
    };
  }
  const envAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr === 'test.invalid') {
    return { lsAddress: null, csrfToken: null, source: 'disabled' };
  }
  if (envAddr && envCsrf) {
    return { lsAddress: envAddr, csrfToken: envCsrf, source: 'env' };
  }
  const envAppData = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const isNodeTestRuntime = Boolean(env?.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT || process.execArgv?.includes('--test'));
  if (!appDataDir && isNodeTestRuntime) {
    return { lsAddress: null, csrfToken: null, source: 'test_isolated' };
  }
  const resolvedAppData = appDataDir || envAppData || path.join(os.homedir(), '.gemini', 'antigravity');
  const daemonDir = path.join(resolvedAppData, 'daemon');
  if (!fs.existsSync(daemonDir)) {
    return { lsAddress: null, csrfToken: null, source: 'none' };
  }
  try {
    const files = fs.readdirSync(daemonDir)
      .filter(f => /^hub_.*\.json$/i.test(f))
      .map(f => {
        const full = path.join(daemonDir, f);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files) {
      try {
        const doc = JSON.parse(fs.readFileSync(f.full, 'utf8'));
        const tok = String(doc?.csrfToken || doc?.csrf_token || '').trim();
        const httpPort = Number(doc?.httpPort || doc?.port) || 0;
        const pid = Number(doc?.pid) || 0;
        if (!tok || !httpPort || !isPidAlive(pid)) continue;
        return { lsAddress: `127.0.0.1:${httpPort}`, csrfToken: tok, source: 'daemon_hub' };
      } catch {}
    }
  } catch {}
  return { lsAddress: null, csrfToken: null, source: 'none' };
}

function unwrapConversation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return (raw.conversation && typeof raw.conversation === 'object') ? raw.conversation : raw;
}

async function callConversationApi({ lsAddress, csrfToken, method, body, fetchImpl = fetch }) {
  const rawAddr = String(lsAddress || '').trim();
  const baseUrl = /^https?:\/\//i.test(rawAddr)
    ? rawAddr.replace(/\/+$/, '')
    : `http://${rawAddr}`;
  const res = await fetchImpl(`${baseUrl}/product.v1.ConversationService/${method}`, {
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

async function archiveSourceConversation({
  lsAddress,
  csrfToken,
  conversationId,
  existingTags = null,
  shouldArchive = true,
  fetchImpl = fetch,
  retryDelaysMs = [80, 220]
}) {
  if (!lsAddress || !csrfToken || !conversationId) {
    return { ok: false, archived: false, tagged: false, error: 'missing_ls_or_conversation' };
  }
  let resolvedTags = Array.isArray(existingTags) ? existingTags : null;
  if (resolvedTags === null) {
    try {
      const got = unwrapConversation(await callConversationApi({
        lsAddress,
        csrfToken,
        method: 'GetConversation',
        body: { conversationId },
        fetchImpl
      }));
      const curTags = Array.isArray(got?.annotations?.tags) ? got.annotations.tags : [];
      if (shouldArchive && got?.annotations?.archived === true && curTags.includes('handed-off')) {
        return { ok: true, archived: true, tagged: true, error: null };
      }
      resolvedTags = curTags;
    } catch {
      resolvedTags = [];
    }
  }
  const nextTags = [...new Set([...(resolvedTags || []), 'handed-off'])];
  const annotations = {
    tags: nextTags,
    ...(shouldArchive ? { archived: true } : {})
  };

  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [];
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const updated = unwrapConversation(await callConversationApi({
        lsAddress,
        csrfToken,
        method: 'UpdateConversation',
        body: { conversationId, annotations },
        fetchImpl
      }));
      if (
        shouldArchive &&
        (updated?.id || updated?.annotations) &&
        updated?.annotations?.archived !== true
      ) {
        throw new Error('UpdateConversation did not persist archived=true');
      }
      return { ok: true, archived: Boolean(shouldArchive), tagged: true, error: null };
    } catch (error) {
      lastError = error;
      if (attempt < delays.length && delays[attempt] > 0) {
        await new Promise(r => setTimeout(r, delays[attempt]));
      }
    }
  }
  return {
    ok: false,
    archived: false,
    tagged: false,
    error: lastError?.message || 'archive_failed'
  };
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

async function checkActiveTasksBeforeHandoff({
  scopes = [],
  conversationId = '',
  ignoreSubagentIds = null,
  lsAddress = null,
  csrfToken = null,
  fetchImpl = fetch,
  nowMs = Date.now()
}) {
  const activeCodex = [];
  const seenCodexIds = new Set();
  const ignoredSubs = ignoreSubagentIds instanceof Set
    ? ignoreSubagentIds
    : new Set(Array.isArray(ignoreSubagentIds) ? ignoreSubagentIds : []);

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
        if (conv?.id && ignoredSubs.has(conv.id)) continue;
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

  const envObj = options.env || process.env;
  const lsCreds = discoverLocalLsCredentials({
    lsAddress: options.lsAddress,
    csrfToken: options.csrfToken,
    env: envObj,
    appDataDir: options.appDataDir || null
  });
  const lsAddress = lsCreds.lsAddress;
  const csrfToken = lsCreds.csrfToken;
  let fromConversationId = options.conversationId ?? envObj.ANTIGRAVITY_CONVERSATION_ID ?? '';
  const projectId = options.projectId ?? envObj.ANTIGRAVITY_PROJECT_ID ?? null;

  let sourceConv = null;
  const callerSubagentIds = new Set();
  if (!options.dryRun && lsAddress && csrfToken) {
    if (!fromConversationId) {
      try {
        const listed = await callConversationApi({
          lsAddress,
          csrfToken,
          method: 'ListConversations',
          body: { pageSize: 50, includeArchived: false },
          fetchImpl
        });
        const allConvs = Array.isArray(listed?.conversations) ? listed.conversations : [];
        const runningRoots = allConvs.filter(c =>
          c?.id &&
          !c?.metadata?.parentConversationId &&
          c?.annotations?.archived !== true &&
          c?.state?.runState === 'RUN_STATE_RUNNING' &&
          (!projectId || !c?.metadata?.projectId || c.metadata.projectId === projectId)
        );
        const exactProject = projectId
          ? runningRoots.filter(c => c?.metadata?.projectId === projectId)
          : [];
        const candidates = exactProject.length === 1 ? exactProject : (exactProject.length === 0 && runningRoots.length === 1 ? runningRoots : []);
        if (candidates.length === 1) {
          fromConversationId = candidates[0].id;
        }
      } catch {}
    }

    if (fromConversationId) {
      try {
        sourceConv = unwrapConversation(await callConversationApi({
          lsAddress,
          csrfToken,
          method: 'GetConversation',
          body: { conversationId: fromConversationId },
          fetchImpl
        }));
        // Always resolve any subagent conversation ID hop-by-hop up to the root interactive parent conversation
        // so every intermediate subagent ID is recorded in callerSubagentIds and the root window is checked & archived.
        for (let depth = 0; depth < 8 && sourceConv?.metadata?.parentConversationId; depth += 1) {
          const childConvId = fromConversationId;
          const parentConvId = String(sourceConv.metadata.parentConversationId || '').trim();
          const rootConvId = String(sourceConv.metadata.rootConversationId || '').trim();
          const nextHopId = parentConvId || rootConvId;
          if (!nextHopId || nextHopId === childConvId) break;
          callerSubagentIds.add(childConvId);
          fromConversationId = nextHopId;
          sourceConv = null;
          try {
            sourceConv = unwrapConversation(await callConversationApi({
              lsAddress,
              csrfToken,
              method: 'GetConversation',
              body: { conversationId: fromConversationId },
              fetchImpl
            }));
          } catch {
            if (rootConvId && rootConvId !== fromConversationId) {
              callerSubagentIds.add(fromConversationId);
              fromConversationId = rootConvId;
            }
            sourceConv = null;
            break;
          }
        }
      } catch {}
    }
  }

  if (!options.dryRun && lsAddress && csrfToken && !fromConversationId && !options.force) {
    return {
      ok: false,
      blocked: true,
      missing_conversation_id: true,
      reason: '未能自动唯一定位当前来源会话 ID；为防止绕过步骤完整性门禁及漏归档旧窗口，请显式传入 --conversation "<当前会话 Conversation ID>" 后重试。'
    };
  }

  const defaultAppData = options.appDataDir
    || String(envObj.ANTIGRAVITY_APP_DATA_DIR || '').trim()
    || path.join(os.homedir(), '.gemini', 'antigravity');
  const transcriptPath = options.transcriptPath || (
    fromConversationId
      ? path.join(options.brainDir || path.join(defaultAppData, 'brain'), fromConversationId, '.system_generated', 'logs', 'transcript.jsonl')
      : null
  );
  const ctxMetrics = inspectConversationContext(transcriptPath);

  if (!options.force) {
    if (
      ctxMetrics?.active_steps &&
      !ctxMetrics.active_steps.all_completed &&
      !isExplicitUserHandoffRequest(ctxMetrics.last_user_content)
    ) {
      const st = ctxMetrics.active_steps;
      const pendingHint = st.incomplete_titles?.length ? `（待完成：${st.incomplete_titles.join('、')}）` : '';
      return {
        ok: false,
        blocked: true,
        incomplete_steps: st,
        reason: `当前步骤清单尚未全部完成（已完成 ${st.done_count}/${st.total} 步${pendingHint}），禁止在步骤中途开启新窗口。请先将剩余步骤下沉给子代理在本窗全部做完并将 update_steps 更新为 done 后，再执行 handoff（若用户本人明确要求立即换窗可加 --force）。`
      };
    }

    if (handoffCfg.block_on_active_tasks !== false) {
      const activeCheck = await checkActiveTasksBeforeHandoff({
        scopes,
        conversationId: fromConversationId,
        ignoreSubagentIds: callerSubagentIds,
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
  }

  const handoffDir = resolveHandoffDir(projectPolicy, primaryScope, projectRoot, options);
  fs.mkdirSync(handoffDir, { recursive: true });
  const indexFile = path.join(handoffDir, 'handoff-index.jsonl');
  const contentHash = crypto.createHash('sha256').update(rawBody.trim(), 'utf8').digest('hex').slice(0, 16);
  const contextGuardStateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, primaryScope);
  // Whenever a relay window is opened, always archive the old conversation unless explicitly disabled via archiveOld: false (--no-archive-old).
  const shouldArchiveOld = options.archiveOld !== undefined
    ? Boolean(options.archiveOld)
    : true;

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
      let dupArchived = Boolean(duplicate.old_archived);
      if (!dupArchived && shouldArchiveOld && lsAddress && csrfToken && fromConversationId) {
        const retryArch = await archiveSourceConversation({
          lsAddress,
          csrfToken,
          conversationId: fromConversationId,
          existingTags: Array.isArray(sourceConv?.annotations?.tags) ? sourceConv.annotations.tags : null,
          shouldArchive: true,
          fetchImpl,
          retryDelaysMs: options.archiveRetryDelaysMs
        });
        if (retryArch.archived) {
          dupArchived = true;
          withGuardLock(indexFile, () => {
            const items = readHandoffIndex(indexFile);
            const target = items.find(it => it.handoff_id === duplicate.handoff_id);
            if (target) {
              target.old_archived = true;
              writeHandoffIndex(indexFile, items);
            }
          });
          if (contextGuardStateFile) {
            markConversationHandedOff(contextGuardStateFile, fromConversationId, {
              toConversationId: duplicate.to_conversation_id,
              shouldArchiveOld: true,
              oldArchived: true
            }, nowMs);
          }
        }
      }
      return {
        ok: true,
        reused: true,
        mode: 'reused_recent',
        handoff_id: duplicate.handoff_id,
        to_conversation_id: duplicate.to_conversation_id,
        old_archived: dupArchived,
        next_title: duplicate.next_title,
        handoff_file: duplicate.file_path
      };
    }
  }

  const gitSnapshot = options.gitSnapshot || collectGitSnapshot(projectRoot);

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
    old_archived: false,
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

  let inheritedPrefs = null;
  let mode = 'offline_fallback';
  let toConversationId = null;
  let oldArchived = false;
  let apiError = null;
  let archiveError = null;

  if (options.dryRun) {
    mode = 'dry_run';
  } else if (lsAddress && csrfToken) {
    try {
      const effectiveProjectId = projectId || sourceConv?.metadata?.projectId || null;
      const createBody = {
        title: nextTitle,
        model: resolvedModel,
        tags: ['handoff-relay'],
        prompt: [{ text: readyPrompt }]
      };
      if (effectiveProjectId) createBody.projectId = effectiveProjectId;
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

      // Propagate per-conversation non-default prefs into the new relay window
      if (contextGuardStateFile && fromConversationId && toConversationId) {
        try {
          inheritedPrefs = inheritConversationHandoffPrefs(contextGuardStateFile, fromConversationId, toConversationId, nowMs);
        } catch {}
      }

      if (fromConversationId && toConversationId) {
        const existingTags = Array.isArray(sourceConv?.annotations?.tags) ? sourceConv.annotations.tags : null;
        const archRes = await archiveSourceConversation({
          lsAddress,
          csrfToken,
          conversationId: fromConversationId,
          existingTags,
          shouldArchive: shouldArchiveOld,
          fetchImpl,
          retryDelaysMs: options.archiveRetryDelaysMs
        });
        oldArchived = archRes.archived;
        indexRecord.old_archived = oldArchived;
        if (!archRes.ok) {
          archiveError = archRes.error;
        }
        if (contextGuardStateFile) {
          try {
            markConversationHandedOff(contextGuardStateFile, fromConversationId, {
              toConversationId,
              shouldArchiveOld,
              oldArchived
            }, nowMs);
          } catch {}
        }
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
    ...(apiError ? { api_error: apiError } : {}),
    ...(archiveError ? { archive_error: archiveError } : {})
  };
}

async function reconcilePendingHandoffArchives(options = {}) {
  const stateFile = options.stateFile || defaultContextGuardStatePath(options.policyPath, options.scope);
  if (!stateFile || !fs.existsSync(stateFile)) return { checked: 0, archived: 0 };
  const state = loadContextGuardState(stateFile);
  const pending = Object.entries(state.conversations || {}).filter(([, entry]) =>
    Boolean(entry?.handed_off_to && entry.should_archive_old !== false && entry.old_archived !== true)
  );
  if (!pending.length) return { checked: 0, archived: 0 };

  const creds = discoverLocalLsCredentials({
    lsAddress: options.lsAddress,
    csrfToken: options.csrfToken,
    env: options.env || process.env,
    appDataDir: options.appDataDir || null
  });
  if (!creds.lsAddress || !creds.csrfToken) {
    return { checked: pending.length, archived: 0, skipped: 'no_ls' };
  }

  const nowMs = options.nowMs ?? Date.now();
  let archivedCount = 0;
  for (const [convId, entry] of pending) {
    const res = await archiveSourceConversation({
      lsAddress: creds.lsAddress,
      csrfToken: creds.csrfToken,
      conversationId: convId,
      existingTags: null,
      shouldArchive: true,
      fetchImpl: options.fetchImpl || fetch,
      retryDelaysMs: options.retryDelaysMs || [50]
    });
    if (res.archived) {
      archivedCount += 1;
      markConversationHandedOff(stateFile, convId, {
        toConversationId: entry.handed_off_to,
        shouldArchiveOld: true,
        oldArchived: true
      }, nowMs);
    }
  }
  return { checked: pending.length, archived: archivedCount };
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

function readLocalConversationLifecycleSnapshot(options = {}) {
  const env = options.env || process.env;
  if (!options.appDataDir && env.CODEX_EXECUTOR_TEST_ROOT) {
    return { available: false, reason: 'test_isolated', activeIds: [], archivedIds: [] };
  }
  const baseDir = options.appDataDir
    ? path.resolve(options.appDataDir)
    : (env.ANTIGRAVITY_APP_DATA_DIR
      ? path.resolve(env.ANTIGRAVITY_APP_DATA_DIR)
      : path.join(os.homedir(), '.gemini', 'antigravity'));
  const convDir = path.join(baseDir, 'conversations');
  const annDir = path.join(baseDir, 'annotations');
  if (!fs.existsSync(convDir) || !fs.existsSync(annDir)) {
    return { available: false, reason: 'local_store_missing', activeIds: [], archivedIds: [] };
  }
  let convEntries;
  let annEntries;
  try {
    convEntries = fs.readdirSync(convDir);
    annEntries = fs.readdirSync(annDir);
  } catch {
    return { available: false, reason: 'local_store_unreadable', activeIds: [], archivedIds: [] };
  }
  const convIds = new Set();
  for (const name of convEntries) {
    const m = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.db$/i.exec(name);
    if (m) convIds.add(m[1].toLowerCase());
  }
  if (convIds.size === 0) {
    return { available: false, reason: 'empty_local_conversations', activeIds: [], archivedIds: [] };
  }
  const archivedSet = new Set();
  for (const name of annEntries) {
    const m = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.pbtxt$/i.exec(name);
    if (!m) continue;
    const id = m[1].toLowerCase();
    if (!convIds.has(id)) continue;
    try {
      const txt = fs.readFileSync(path.join(annDir, name), 'utf8');
      if (/\barchived\s*:\s*true\b/i.test(txt)) archivedSet.add(id);
    } catch {
      // Unreadable annotation fails conservative: leave conversation in activeIds so it is never deleted.
    }
  }
  const activeIds = [];
  for (const id of convIds) {
    if (!archivedSet.has(id)) activeIds.push(id);
  }
  return {
    available: true,
    source: 'local_antigravity_store',
    reason: null,
    activeIds,
    archivedIds: [...archivedSet],
    total: convIds.size
  };
}

async function fetchConversationLifecycleSnapshot(options = {}) {
  if (!options.fetchImpl && options.preferApi !== true) {
    const localSnap = readLocalConversationLifecycleSnapshot({
      appDataDir: options.appDataDir || null,
      env: options.env || process.env
    });
    if (localSnap.available) return localSnap;
  }
  const creds = discoverLocalLsCredentials({
    lsAddress: options.lsAddress,
    csrfToken: options.csrfToken,
    env: options.env || process.env,
    appDataDir: options.appDataDir || null
  });
  if (!creds.lsAddress || !creds.csrfToken) {
    return { available: false, reason: 'no_ls', activeIds: [], archivedIds: [] };
  }
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 30000);
  const maxPages = Math.max(1, Number(options.maxPages) || 50);

  const listAll = async includeArchived => {
    const ids = new Set();
    const seenTokens = new Set();
    let pageToken = '';
    for (let page = 0; page < maxPages; page += 1) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      timer?.unref?.();
      let res;
      let data;
      try {
        const body = { pageSize: 100, includeArchived };
        if (pageToken) body.pageToken = pageToken;
        res = await fetchImpl(`http://${creds.lsAddress}/product.v1.ConversationService/ListConversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': creds.csrfToken
          },
          body: JSON.stringify(body),
          ...(controller ? { signal: controller.signal } : {})
        });
        if (!res?.ok) return { ok: false, reason: `http_${res?.status || 'error'}` };
        try { data = await res.json(); } catch (jsonErr) { return { ok: false, reason: jsonErr?.name === 'AbortError' ? 'timeout' : 'invalid_json' }; }
      } catch (err) {
        return { ok: false, reason: err?.name === 'AbortError' ? 'timeout' : (err?.message || 'fetch_failed') };
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { ok: false, reason: 'invalid_payload' };
      }
      if (data.conversations !== undefined && !Array.isArray(data.conversations)) {
        return { ok: false, reason: 'invalid_conversations_field' };
      }
      const list = Array.isArray(data.conversations) ? data.conversations : [];
      let pageValid = 0;
      for (const c of list) {
        const id = c?.id || c?.conversationId;
        if (typeof id === 'string' && id.trim()) {
          ids.add(id.trim());
          pageValid += 1;
        }
      }
      if (list.length > 0 && pageValid === 0) {
        return { ok: false, reason: 'schema_drift_missing_ids' };
      }
      const nextToken = typeof data.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
      if (!nextToken) return { ok: true, ids };
      if (nextToken === pageToken || seenTokens.has(nextToken)) {
        return { ok: false, reason: 'pagination_loop' };
      }
      seenTokens.add(pageToken);
      pageToken = nextToken;
    }
    return { ok: false, reason: 'pagination_truncated' };
  };

  // Fail closed: both active and all-including-archived lists MUST succeed completely and return non-empty evidence.
  const activeRes = await listAll(false);
  if (!activeRes.ok) {
    return { available: false, reason: `active_${activeRes.reason}`, activeIds: [], archivedIds: [] };
  }
  const allRes = await listAll(true);
  if (!allRes.ok) {
    return { available: false, reason: `all_${allRes.reason}`, activeIds: [], archivedIds: [] };
  }
  if (allRes.ids.size === 0) {
    return { available: false, reason: 'empty_conversation_list', activeIds: [], archivedIds: [] };
  }
  const archivedIds = [];
  for (const id of allRes.ids) {
    if (!activeRes.ids.has(id)) archivedIds.push(id);
  }
  return {
    available: true,
    reason: null,
    activeIds: [...activeRes.ids],
    archivedIds,
    total: allRes.ids.size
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
  discoverLocalLsCredentials,
  readLocalConversationLifecycleSnapshot,
  fetchConversationLifecycleSnapshot,
  archiveSourceConversation,
  reconcilePendingHandoffArchives,
  executeHandoff,
  recallHistory,
  readHandoffIndex
};
