'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DEFAULT_DIFF_REVIEW } = require('./param-catalog.cjs');
const { saveAtomic } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');
const {
  hasActiveCodexTaskForConversation,
  readLastTurnFromTranscript,
  isWaitingForUserOrQuestion
} = require('./stop-guard.cjs');
const { resolveHandoffDir } = require('./handoff.cjs');

const WRITE_TOOL_RE = /(?:^|[_/.:-])(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const SUBAGENT_INVOKE_RE = /(?:^|[_/.:-])invoke_subagent$/i;
const CODEX_RUN_RE = /(?:^|[_/.:-])codex_run$/i;
const RUN_COMMAND_RE = /(?:^|[_/.:-])run_command$/i;
const INDEPENDENT_REVIEW_ROLE_RE = /(?:diff.?review|independent.?review|code.?review|独立审查|代码审查|独立挑刺)/i;

const NON_SOURCE_EXT_RE = /\.(?:md|markdown|txt|rst|png|jpe?g|gif|svg|webp|ico|pdf|zip|gz|tar|exe|dll|so|dylib|bin|parquet|log)$/i;
const LOCK_FILE_RE = /(?:^|[/\\])(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)$/i;
const IGNORED_DIR_RE = /(?:^|[/\\])(?:\.tmp|cache|dist|target|node_modules|\.git)(?:[/\\]|$)/i;
const HIGH_RISK_PATH_RE = /(?:^|[/\\._-])(?:router|guard|policy|auth|migration|schema|strategy|backtest|order|trade|server|notifier|handoff|context)(?:[/\\._-]|$)/i;

const MAX_CONVERSATION_STATES = 40;
const MAX_DIFF_PACKET_BYTES = 80 * 1024;

function defaultDiffReviewStatePath(policyPath, scope) {
  if (policyPath) return path.join(path.dirname(policyPath), 'diff-review-state.json');
  const dataRoot = typeof scope === 'string' ? scope : scope?.data;
  return dataRoot ? path.join(path.resolve(dataRoot), 'diff-review-state.json') : null;
}

function loadDiffReviewState(file) {
  if (!file || !fs.existsSync(file)) return { schema: 1, conversations: {}, updated_at: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('invalid');
    return {
      schema: 1,
      conversations: doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations)
        ? doc.conversations
        : {},
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null
    };
  } catch {
    return { schema: 1, conversations: {}, updated_at: null };
  }
}

function persistDiffReviewState(file, state, nowMs = Date.now()) {
  if (!file) return;
  const entries = Object.entries(state.conversations || {}).slice(-MAX_CONVERSATION_STATES);
  saveAtomic(file, {
    schema: 1,
    conversations: Object.fromEntries(entries),
    updated_at: new Date(nowMs).toISOString()
  });
}

function isSourceFile(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').trim();
  if (!normalized) return false;
  if (IGNORED_DIR_RE.test(normalized)) return false;
  if (LOCK_FILE_RE.test(normalized)) return false;
  if (NON_SOURCE_EXT_RE.test(normalized)) return false;
  return true;
}

function runGit(projectRoot, args, maxBuffer = 2 * 1024 * 1024) {
  if (!projectRoot || !fs.existsSync(projectRoot)) return { ok: false, stdout: '' };
  const res = spawnSync('git', ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer
  });
  return {
    ok: res.status === 0,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || '')
  };
}

function parseNumstat(output) {
  const map = new Map();
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? 0 : (Number(parts[0]) || 0);
    const deleted = parts[1] === '-' ? 0 : (Number(parts[1]) || 0);
    const file = parts.slice(2).join('\t').trim();
    if (!file) continue;
    map.set(file, (map.get(file) || 0) + added + deleted);
  }
  return map;
}

function inspectWorkingTreeDiff(projectRoot, options = {}) {
  const cfg = { ...DEFAULT_DIFF_REVIEW, ...(options.diffReviewConfig || {}) };
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return { available: false, is_significant: false, source_files: [], source_changed_lines: 0, high_risk_hits: [], diff_hash: null };
  }
  const inside = runGit(projectRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { available: false, is_significant: false, source_files: [], source_changed_lines: 0, high_risk_hits: [], diff_hash: null };
  }

  const statusRes = runGit(projectRoot, ['status', '--porcelain']);
  const unstagedNum = parseNumstat(runGit(projectRoot, ['diff', '--numstat']).stdout);
  const cachedNum = parseNumstat(runGit(projectRoot, ['diff', '--cached', '--numstat']).stdout);

  const trackedSet = new Set();
  const untrackedSource = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const rawPath = line.slice(3).trim();
    const rel = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop().trim() : rawPath;
    if (!rel || !isSourceFile(rel)) continue;
    if (code === '??') {
      untrackedSource.push(rel);
    } else {
      trackedSet.add(rel);
    }
  }

  const lineCountByFile = new Map();
  for (const [file, lines] of unstagedNum.entries()) {
    if (isSourceFile(file)) {
      trackedSet.add(file);
      lineCountByFile.set(file, (lineCountByFile.get(file) || 0) + lines);
    }
  }
  for (const [file, lines] of cachedNum.entries()) {
    if (isSourceFile(file)) {
      trackedSet.add(file);
      lineCountByFile.set(file, (lineCountByFile.get(file) || 0) + lines);
    }
  }

  const untrackedDigests = [];
  for (const rel of untrackedSource) {
    const abs = path.join(projectRoot, rel);
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile() && stat.size <= 512 * 1024) {
        const content = fs.readFileSync(abs, 'utf8');
        const lineCount = content ? content.split(/\r?\n/).length : 0;
        lineCountByFile.set(rel, lineCount);
        untrackedDigests.push(`${rel}:${crypto.createHash('sha256').update(content.slice(0, 16384)).digest('hex').slice(0, 12)}`);
      }
    } catch {}
  }

  const sourceFiles = [...new Set([...trackedSet, ...untrackedSource])].sort();
  if (!sourceFiles.length) {
    return { available: true, is_significant: false, source_files: [], source_changed_lines: 0, high_risk_hits: [], diff_hash: null };
  }

  let totalLines = 0;
  for (const f of sourceFiles) totalLines += lineCountByFile.get(f) || 0;
  const highRiskHits = sourceFiles.filter(f => HIGH_RISK_PATH_RE.test(f));

  const hash = crypto.createHash('sha256');
  hash.update(sourceFiles.join('\n') + '\n');
  if (trackedSet.size) {
    const trackedList = [...trackedSet].sort();
    const diffBody = runGit(projectRoot, ['diff', 'HEAD', '--', ...trackedList]);
    if (diffBody.ok) hash.update(diffBody.stdout);
    else {
      hash.update(runGit(projectRoot, ['diff', '--', ...trackedList]).stdout);
      hash.update(runGit(projectRoot, ['diff', '--cached', '--', ...trackedList]).stdout);
    }
  }
  if (untrackedDigests.length) hash.update(untrackedDigests.join('\n'));
  const diffHash = hash.digest('hex').slice(0, 16);

  const isSignificant = totalLines >= (cfg.min_changed_lines ?? 40)
    || sourceFiles.length >= (cfg.min_changed_files ?? 3)
    || (totalLines >= 15 && highRiskHits.length > 0);

  return {
    available: true,
    is_significant: isSignificant,
    source_files: sourceFiles,
    source_changed_lines: totalLines,
    high_risk_hits: highRiskHits,
    diff_hash: diffHash
  };
}

function unwrapToolCall(payload) {
  const name = payload?.toolCall?.name || '';
  const args = payload?.toolCall?.args || {};
  if (/(?:^|[_/.:-])call_mcp_tool$/i.test(name)) {
    const key = Object.hasOwn(args, 'Arguments') ? 'Arguments' : 'arguments';
    return {
      name: args.ToolName || args.toolName || args.tool_name || '',
      args: (args[key] && typeof args[key] === 'object' && !Array.isArray(args[key])) ? args[key] : {}
    };
  }
  return { name, args };
}

function isWriteTargetSource(args, projectRoot) {
  const target = String(args?.Path || args?.path || args?.TargetFile || args?.target_file || args?.FilePath || args?.filePath || '').trim();
  if (!target) return true;
  if (projectRoot && path.isAbsolute(target)) {
    const rel = path.relative(path.resolve(projectRoot), path.resolve(target));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return isSourceFile(rel);
    }
    return !NON_SOURCE_EXT_RE.test(target) && !LOCK_FILE_RE.test(target);
  }
  return isSourceFile(target);
}

function recordDiffReviewActivity(payload, scope, projectPolicy, options = {}) {
  const { name, args } = unwrapToolCall(payload);
  if (!name) return { recorded: false };
  const errorText = typeof payload?.error === 'string' ? payload.error.trim() : '';
  if (errorText) return { recorded: false, reason: 'tool_error' };

  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.diffReviewStateFile || defaultDiffReviewStatePath(options.policyPath, scope);
  if (!convId || !stateFile) return { recorded: false };

  const projectRoot = typeof scope === 'string' ? scope : scope?.project;
  const isAgyWrite = (WRITE_TOOL_RE.test(name) && isWriteTargetSource(args, projectRoot))
    || (SUBAGENT_INVOKE_RE.test(name) && String(args?.TypeName || args?.typeName || '').trim().toLowerCase() !== 'research' && !INDEPENDENT_REVIEW_ROLE_RE.test(String(args?.Role || args?.role || '')));

  const isReviewAction = (CODEX_RUN_RE.test(name) && args?.review_only === true)
    || (SUBAGENT_INVOKE_RE.test(name) && String(args?.Model || args?.model || '').trim().toLowerCase() === 'inherit' && INDEPENDENT_REVIEW_ROLE_RE.test(String(args?.Role || args?.role || '')))
    || (RUN_COMMAND_RE.test(name) && /(?:Mode\.ps1|mode\.cjs)\s+(?:pool-run\b|review-diff\b[^\n]*--mark-reviewed\b)/i.test(String(args?.CommandLine || args?.commandLine || '')));

  if (!isAgyWrite && !isReviewAction) return { recorded: false };

  const nowMs = options.nowMs ?? Date.now();
  let currentHash = null;
  if (isReviewAction) {
    const diffInfo = options.diffInspector
      ? options.diffInspector(projectRoot)
      : inspectWorkingTreeDiff(projectRoot, { diffReviewConfig: projectPolicy?.diff_review });
    currentHash = diffInfo?.diff_hash || null;
  }

  return withGuardLock(stateFile, () => {
    const state = loadDiffReviewState(stateFile);
    const entry = state.conversations[convId] || {
      agy_wrote_code: false,
      reviewed_hashes: {},
      pullback_counts: {},
      updated_at: null
    };
    if (isAgyWrite) entry.agy_wrote_code = true;
    if (isReviewAction && currentHash) {
      entry.reviewed_hashes = entry.reviewed_hashes || {};
      entry.reviewed_hashes[currentHash] = new Date(nowMs).toISOString();
    }
    entry.updated_at = new Date(nowMs).toISOString();
    state.conversations[convId] = entry;
    persistDiffReviewState(stateFile, state, nowMs);
    return { recorded: true, agy_wrote_code: entry.agy_wrote_code, reviewed_hash: currentHash };
  });
}

function markDiffReviewed(stateFile, conversationId, diffHash, nowMs = Date.now()) {
  if (!stateFile || !diffHash) return false;
  const key = conversationId || 'global';
  return withGuardLock(stateFile, () => {
    const state = loadDiffReviewState(stateFile);
    const entry = state.conversations[key] || { agy_wrote_code: false, reviewed_hashes: {}, pullback_counts: {} };
    entry.reviewed_hashes = entry.reviewed_hashes || {};
    entry.reviewed_hashes[diffHash] = new Date(nowMs).toISOString();
    entry.updated_at = new Date(nowMs).toISOString();
    state.conversations[key] = entry;
    persistDiffReviewState(stateFile, state, nowMs);
    return true;
  });
}

function chooseRecommendedReviewer({ cfg, codexExhausted = false }) {
  const pref = cfg?.prefer_reviewer || 'auto';
  if (pref === 'codex' && !codexExhausted) return 'codex_run(review_only=true)';
  if (pref === 'pool') return 'pwsh -NoProfile -File scripts/Mode.ps1 pool-run --pool claude --exec-mode plan --prompt-file "<review-diff文件>"';
  if (pref === 'subagent') return 'invoke_subagent(Model="inherit", Role="Independent Diff Reviewer")';
  if (!codexExhausted) return 'codex_run(review_only=true)（或新建 invoke_subagent(Model="inherit", Role="Independent Diff Reviewer")）';
  return '新建 invoke_subagent(Model="inherit", Role="Independent Diff Reviewer")（或 Mode.ps1 pool-run --pool claude）';
}

function evaluateDiffReviewStopGate(payload, scopes, projectPolicy, options = {}) {
  const cfg = { ...DEFAULT_DIFF_REVIEW, ...(projectPolicy?.diff_review || {}) };
  if (cfg.mode === 'off') return {};

  const terminationReason = String(payload?.terminationReason || '');
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return {};
  if (typeof payload?.error === 'string' && payload.error.trim()) return {};
  if (payload?.continuationActive === true) return {};
  if (payload?.fullyIdle === false) return {};

  const convId = payload?.conversationId || '';
  if (!convId) return {};

  const primaryScope = scopes?.[0] || null;
  const agyGuardFile = options.guardStateFile || defaultGuardStatePath(options.policyPath, primaryScope);
  if (agyGuardFile) {
    const agyState = loadGuardState(agyGuardFile);
    if (agyState.conversations?.[convId]?.tripped) return {};
  }

  const nowMs = options.nowMs ?? Date.now();
  if (hasActiveCodexTaskForConversation(scopes, convId, nowMs)) return {};

  const stateFile = options.diffReviewStateFile || defaultDiffReviewStatePath(options.policyPath, primaryScope);
  if (!stateFile) return {};

  const state = loadDiffReviewState(stateFile);
  const entry = state.conversations?.[convId];
  if (!entry || entry.agy_wrote_code !== true) return {};

  const turn = readLastTurnFromTranscript(payload?.transcriptPath, options.maxTailBytes);
  if (turn?.content && isWaitingForUserOrQuestion(turn.content)) return {};

  const projectRoot = typeof primaryScope === 'string' ? primaryScope : primaryScope?.project;
  const diffInfo = options.diffInspector
    ? options.diffInspector(projectRoot, cfg)
    : inspectWorkingTreeDiff(projectRoot, { diffReviewConfig: cfg });

  if (!diffInfo?.available || !diffInfo.is_significant || !diffInfo.diff_hash) return {};

  if (entry.reviewed_hashes?.[diffInfo.diff_hash]) return {};
  const globalReviewed = state.conversations?.global?.reviewed_hashes?.[diffInfo.diff_hash];
  if (globalReviewed) return {};

  const maxPullbacks = cfg.max_pullbacks_per_diff ?? 1;
  const currentPullbacks = entry.pullback_counts?.[diffInfo.diff_hash] || 0;
  if (currentPullbacks >= maxPullbacks) return {};

  if (cfg.mode === 'advisory') return {};

  const updated = withGuardLock(stateFile, () => {
    const latest = loadDiffReviewState(stateFile);
    const cur = latest.conversations?.[convId] || { agy_wrote_code: true, reviewed_hashes: {}, pullback_counts: {} };
    if (cur.reviewed_hashes?.[diffInfo.diff_hash]) return false;
    const count = cur.pullback_counts?.[diffInfo.diff_hash] || 0;
    if (count >= maxPullbacks) return false;
    cur.pullback_counts = cur.pullback_counts || {};
    cur.pullback_counts[diffInfo.diff_hash] = count + 1;
    cur.last_pullback_at = new Date(nowMs).toISOString();
    latest.conversations[convId] = cur;
    persistDiffReviewState(stateFile, latest, nowMs);
    return true;
  });

  if (!updated) return {};

  const recReviewer = chooseRecommendedReviewer({ cfg, codexExhausted: options.codexExhausted === true });
  return {
    decision: 'continue',
    reason: `[BRIDGE_DIFF_REVIEW_GUARD] 检测到本会话刚刚在 AGY 侧完成了重要源码改动（${diffInfo.source_files.length} 个源码文件，净变动 ${diffInfo.source_changed_lines} 行，diff=${diffInfo.diff_hash}），且尚未做过零历史上下文独立审查。为避免同窗自审盲区，请先运行 \`pwsh -NoProfile -File scripts/Mode.ps1 review-diff --project "${String(projectRoot || '').replace(/\\/g, '/')}"\` 打包干净的审查材料（仅含用户要求 + git diff + 测试结果），再交由 ${recReviewer} 独立挑刺后回复用户；不要让写代码的同一个复用子代理自检。`
  };
}

function buildReviewDiffPacket(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const projectPolicy = options.projectPolicy || {};
  const cfg = { ...DEFAULT_DIFF_REVIEW, ...(projectPolicy.diff_review || {}) };
  const projectRoot = options.projectRoot || options.scope?.project || '';
  const diffInfo = options.diffInspector
    ? options.diffInspector(projectRoot, cfg)
    : inspectWorkingTreeDiff(projectRoot, { diffReviewConfig: cfg });

  if (!diffInfo.available) {
    return { ok: false, reason: '当前项目不是有效的 Git 仓库，无法采集 diff。' };
  }
  if (!diffInfo.source_files.length) {
    return { ok: true, empty: true, reason: '工作区没有源码改动，无需生成独立 Diff 审查包。', diff: diffInfo };
  }

  let rawDiff = '';
  if (options.rawDiffText !== undefined) {
    rawDiff = String(options.rawDiffText);
  } else {
    const trackedRes = runGit(projectRoot, ['diff', 'HEAD', '--', ...diffInfo.source_files]);
    rawDiff = trackedRes.ok ? trackedRes.stdout : (
      runGit(projectRoot, ['diff', '--', ...diffInfo.source_files]).stdout + '\n' +
      runGit(projectRoot, ['diff', '--cached', '--', ...diffInfo.source_files]).stdout
    );
    for (const rel of diffInfo.source_files) {
      const statusCheck = runGit(projectRoot, ['status', '--porcelain', '--', rel]);
      if (statusCheck.stdout.startsWith('??')) {
        try {
          const content = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
          rawDiff += `\n--- /dev/null\n+++ b/${rel} (untracked)\n${content}\n`;
        } catch {}
      }
    }
  }

  let truncated = false;
  if (Buffer.byteLength(rawDiff, 'utf8') > MAX_DIFF_PACKET_BYTES) {
    rawDiff = Buffer.from(rawDiff, 'utf8').subarray(0, MAX_DIFF_PACKET_BYTES).toString('utf8');
    truncated = true;
  }

  const handoffDir = resolveHandoffDir(projectPolicy, options.scope, projectRoot, options);
  fs.mkdirSync(handoffDir, { recursive: true });
  const packetFile = path.join(handoffDir, `review-diff-${diffInfo.diff_hash}.md`);

  const userGoal = options.goal || '（请核对用户原始要求与当前改动是否完全对齐）';
  const testSummary = options.testSummary || '（请审查者核查是否提供了真实运行测试/命令输出，缺失则指出）';
  const recommended = chooseRecommendedReviewer({ cfg, codexExhausted: options.codexExhausted === true });

  const packetBody = [
    `# 零历史独立代码审查包（diff=${diffInfo.diff_hash}）`,
    '',
    '## 审查指令（面向独立审查者）',
    '',
    '- 你是全新隔离的独立审查者，不继承写代码窗口的任何假设或辩解。',
    '- 请只依据下面的「用户原始要求」「测试结果」和「真实源码 Diff」，按严重程度挑出逻辑漏洞、边界漏判、状态污染、硬编码和假测试。',
    '',
    `## 生成信息`,
    `- **生成时间**：\`${new Date(nowMs).toISOString()}\``,
    `- **项目根**：\`${projectRoot}\``,
    `- **源码变更文件（${diffInfo.source_files.length} 个，共 ${diffInfo.source_changed_lines} 行）**：`,
    ...diffInfo.source_files.map(f => `  - \`${f}\`${diffInfo.high_risk_hits.includes(f) ? ' ⚠️(核心路径)' : ''}`),
    '',
    '## 用户原始要求与验收条件',
    '',
    userGoal,
    '',
    '## 最新测试与命令结果',
    '',
    testSummary,
    '',
    '## 真实源码 Diff',
    '',
    '```diff',
    rawDiff.trim() || '(空)',
    '```',
    ...(truncated ? ['', '> [注意] Diff 超过 80KB 已截断，请直接读取工作区对应大文件补充核对。'] : []),
    ''
  ].join('\n');

  fs.writeFileSync(packetFile, packetBody, 'utf8');

  let marked = false;
  if (options.markReviewed) {
    const stateFile = options.diffReviewStateFile || defaultDiffReviewStatePath(options.policyPath, options.scope);
    marked = markDiffReviewed(stateFile, options.conversationId, diffInfo.diff_hash, nowMs);
  }

  return {
    ok: true,
    empty: false,
    diff_hash: diffInfo.diff_hash,
    is_significant: diffInfo.is_significant,
    source_files: diffInfo.source_files,
    source_changed_lines: diffInfo.source_changed_lines,
    high_risk_hits: diffInfo.high_risk_hits,
    packet_file: packetFile,
    recommended_reviewer: recommended,
    marked_reviewed: marked
  };
}

module.exports = {
  defaultDiffReviewStatePath,
  loadDiffReviewState,
  isSourceFile,
  inspectWorkingTreeDiff,
  recordDiffReviewActivity,
  markDiffReviewed,
  evaluateDiffReviewStopGate,
  buildReviewDiffPacket
};
