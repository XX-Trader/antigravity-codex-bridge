'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DEFAULT_DIFF_REVIEW, DEFAULT_HANDOFF } = require('./param-catalog.cjs');
const { saveAtomic, compareEndOfWindowDrainUrgency } = require('./routing-policy.cjs');
const { defaultGuardStatePath, loadGuardState, withGuardLock } = require('./agy-guard.cjs');
const {
  hasActiveCodexTaskForConversation,
  readLastTurnFromTranscript,
  isWaitingForUserOrQuestion
} = require('./stop-guard.cjs');
const {
  resolveHandoffDir,
  resolveHandoffBucketDir,
  formatLocalStamp,
  cleanupReviewPacketsForProject,
  maybeAutoMaintainProjectHandoffs
} = require('./handoff.cjs');
const { defaultContextGuardStatePath, getConversationHandoffPrefs } = require('./context-guard.cjs');
const {
  isExternalClaudeWriteCommand,
  isExternalClaudeReadOnlyReviewCommand,
  inspectExternalClaudeConfigCached
} = require('./external-claude.cjs');

const WRITE_TOOL_RE = /(?:^|[_/.:-])(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const SUBAGENT_INVOKE_RE = /(?:^|[_/.:-])invoke_subagent$/i;
const CODEX_RUN_RE = /(?:^|[_/.:-])codex_run$/i;
const RUN_COMMAND_RE = /(?:^|[_/.:-])run_command$/i;
const INDEPENDENT_REVIEW_ROLE_RE = /(?:diff.?review|independent.?review|code.?review|独立审查|代码审查|独立挑刺)/i;

const NON_SOURCE_EXT_RE = /\.(?:md|markdown|txt|rst|png|jpe?g|gif|svg|webp|ico|pdf|zip|gz|tar|exe|dll|so|dylib|bin|parquet|log)$/i;
const LOCK_FILE_RE = /(?:^|[/\\])(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)$/i;
const IGNORED_DIR_RE = /(?:^|[/\\])(?:\.tmp|cache|dist|target|node_modules|\.git)(?:[/\\]|$)/i;
const TEST_FILE_RE = /(?:^|[/\\])(?:tests?|__tests__|spec|fixtures?|mocks?)(?:[/\\]|$)|(?:^|[/\\])test_[^/\\]+$|(?:[._](?:test|spec))\.[^./\\]+$/i;
const HIGH_RISK_PATH_RE = /(?:^|[/\\._-])(?:router|guard|policy|auth|migration|schema|strategy|backtest|order|trade|server|notifier|handoff|context)(?:[/\\._-]|$)/i;
const QUANT_STRATEGY_EN_RE = /(?:^|[/\\._-])(?:strateg(?:y|ies)|alpha|factor(?:s)?|signal(?:s)?|portfolio|position|sizing|risk.?model|rebalanc(?:e|er|ing)|scoring|ranking|selector|timing|execution.?engine|backtest(?:er|ing)?|simulator)(?:[/\\._-]|$)/i;
const QUANT_STRATEGY_ZH_RE = /(?:策略|因子|信号|选股|择时|仓位|回测)/;
const QUANT_NON_STRATEGY_DIR_RE = /(?:^|[/\\])(?:tests?|__tests__|fixtures?|mocks?|scripts?|tools?|etl|ingest|crawler|fetch(?:er)?|download(?:er)?|sync|backfill|ui|web|frontend|dashboard|pages?|components?|static|assets|migrations?|docs?|ops|infra)(?:[/\\]|$)|\.(?:test|spec)\.[^./\\]+$/i;
const QUANT_NON_STRATEGY_FILE_RE = /(?:^|[/\\._-])(?:download(?:er)?|backfill|sync|fetch(?:er)?|crawl(?:er)?|ingest|etl|scrape(?:r)?|import(?:er)?|export(?:er)?|dump|migrate|migration|ui|panel|dashboard|chart|widget|view|page|cli|server|api|route|router|db|mysql|sqlite|parquet|cache|log|logger|monitor|notifier|collector|cleaner|loader)(?:[/\\._-]|$)|(?:下载|回补|采集|同步|清洗|入库|看板|界面|页面|面板|监控|脚本|工具)/i;

function isQuantStrategySourceFile(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').trim();
  if (!normalized || !isSourceFile(normalized)) return false;
  if (QUANT_NON_STRATEGY_DIR_RE.test(normalized)) return false;
  const baseName = normalized.split('/').pop() || normalized;
  if (QUANT_NON_STRATEGY_FILE_RE.test(baseName)) return false;
  return QUANT_STRATEGY_EN_RE.test(normalized) || QUANT_STRATEGY_ZH_RE.test(normalized);
}

const MAX_CONVERSATION_STATES = 40;
const MAX_DIFF_PACKET_BYTES = 80 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;

function unquoteGitPath(raw) {
  let s = String(raw || '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escMap = { n: 0x0a, r: 0x0d, t: 0x09, '"': 0x22, '\\': 0x5c };
        if (Object.hasOwn(escMap, next)) {
          bytes.push(escMap[next]);
          i += 1;
          continue;
        }
      }
      const chBuf = Buffer.from(inner[i], 'utf8');
      for (const b of chBuf) bytes.push(b);
    }
    s = Buffer.from(bytes).toString('utf8');
  }
  return s.replace(/\\/g, '/');
}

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

function isTestFile(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').trim();
  if (!normalized) return false;
  return TEST_FILE_RE.test(normalized);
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
    const file = unquoteGitPath(parts.slice(2).join('\t'));
    if (!file) continue;
    const prev = map.get(file) || { added: 0, deleted: 0, total: 0 };
    map.set(file, {
      added: prev.added + added,
      deleted: prev.deleted + deleted,
      total: prev.total + added + deleted
    });
  }
  return map;
}

function inspectWorkingTreeDiff(projectRoot, options = {}) {
  const cfg = { ...DEFAULT_DIFF_REVIEW, ...(options.diffReviewConfig || {}) };
  const emptyResult = available => ({
    available,
    is_significant: false,
    is_complex: false,
    is_quant_strategy_change: false,
    source_files: [],
    prod_source_files: [],
    source_changed_lines: 0,
    added_lines: 0,
    deleted_lines: 0,
    prod_added_lines: 0,
    high_risk_hits: [],
    quant_strategy_hits: [],
    diff_hash: null
  });
  if (!projectRoot || !fs.existsSync(projectRoot)) return emptyResult(false);
  const inside = runGit(projectRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return emptyResult(false);

  const statusRes = runGit(projectRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall']);
  const headNumRes = runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--numstat', '--no-renames']);
  const numstatMaps = headNumRes.ok
    ? [parseNumstat(headNumRes.stdout)]
    : [
        parseNumstat(runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--numstat', '--no-renames']).stdout),
        parseNumstat(runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--numstat', '--no-renames']).stdout)
      ];

  const trackedSet = new Set();
  const untrackedSource = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const rawPath = line.slice(3).trim();
    const isRenameOrCopy = code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C';
    const rel = unquoteGitPath(isRenameOrCopy && rawPath.includes(' -> ') ? rawPath.split(' -> ').pop() : rawPath);
    if (!rel || !isSourceFile(rel)) continue;
    if (code === '??') {
      untrackedSource.push(rel);
    } else {
      trackedSet.add(rel);
    }
  }

  const statsByFile = new Map();
  const mergeStat = (file, stat) => {
    const prev = statsByFile.get(file) || { added: 0, deleted: 0, total: 0 };
    statsByFile.set(file, {
      added: prev.added + (stat.added || 0),
      deleted: prev.deleted + (stat.deleted || 0),
      total: prev.total + (stat.total || 0)
    });
  };
  for (const numMap of numstatMaps) {
    for (const [file, stat] of numMap.entries()) {
      if (isSourceFile(file)) {
        trackedSet.add(file);
        mergeStat(file, stat);
      }
    }
  }

  const untrackedDigests = [];
  for (const rel of untrackedSource) {
    const abs = path.join(projectRoot, rel);
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile() && stat.size <= MAX_UNTRACKED_FILE_BYTES) {
        const content = fs.readFileSync(abs, 'utf8');
        const lineCount = content ? content.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
        mergeStat(rel, { added: lineCount, deleted: 0, total: lineCount });
        untrackedDigests.push(`${rel}:${crypto.createHash('sha256').update(content.slice(0, 16384)).digest('hex').slice(0, 12)}`);
      }
    } catch {}
  }

  const sourceFiles = [...new Set([...trackedSet, ...untrackedSource])].sort();
  if (!sourceFiles.length) return emptyResult(true);

  let totalLines = 0;
  let totalAdded = 0;
  let totalDeleted = 0;
  let prodAddedLines = 0;
  const prodSourceFiles = [];
  for (const f of sourceFiles) {
    const st = statsByFile.get(f) || { added: 0, deleted: 0, total: 0 };
    totalLines += st.total;
    totalAdded += st.added;
    totalDeleted += st.deleted;
    if (!isTestFile(f) && st.added > 0) {
      prodSourceFiles.push(f);
      prodAddedLines += st.added;
    }
  }
  const highRiskHits = prodSourceFiles.filter(f => HIGH_RISK_PATH_RE.test(f));
  let highRiskAddedLines = 0;
  for (const f of highRiskHits) highRiskAddedLines += (statsByFile.get(f)?.added || 0);

  const quantStrategyHits = prodSourceFiles.filter(f => isQuantStrategySourceFile(f));
  let quantStrategyAddedLines = 0;
  for (const f of quantStrategyHits) quantStrategyAddedLines += (statsByFile.get(f)?.added || 0);

  const hash = crypto.createHash('sha256');
  hash.update(sourceFiles.join('\n') + '\n');
  if (trackedSet.size) {
    const trackedList = [...trackedSet].sort();
    const diffBody = runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--', ...trackedList]);
    if (diffBody.ok) hash.update(diffBody.stdout);
    else {
      hash.update(runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--', ...trackedList]).stdout);
      hash.update(runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--', ...trackedList]).stdout);
    }
  }
  if (untrackedDigests.length) hash.update(untrackedDigests.join('\n'));
  const diffHash = hash.digest('hex').slice(0, 16);

  // Plan B tiered gate: pure deletions and test-only edits never trigger auto-review;
  // only substantial NEW production code (or >=40 added lines in high-risk / >=30 in quant strategy) triggers.
  const isQuantStrategyChange = quantStrategyHits.length > 0 && quantStrategyAddedLines >= 30;
  const isSignificant = prodAddedLines >= (cfg.min_changed_lines ?? 150)
    || prodSourceFiles.length >= (cfg.min_changed_files ?? 5)
    || (highRiskAddedLines >= 40 && highRiskHits.length > 0)
    || isQuantStrategyChange;
  const isComplex = prodAddedLines >= (cfg.complex_min_changed_lines ?? 200)
    || prodSourceFiles.length >= (cfg.complex_min_changed_files ?? 6)
    || (highRiskAddedLines >= 40 && highRiskHits.length > 0)
    || isQuantStrategyChange;

  return {
    available: true,
    is_significant: isSignificant,
    is_complex: isComplex,
    is_quant_strategy_change: isQuantStrategyChange,
    source_files: sourceFiles,
    prod_source_files: prodSourceFiles,
    source_changed_lines: totalLines,
    added_lines: totalAdded,
    deleted_lines: totalDeleted,
    prod_added_lines: prodAddedLines,
    high_risk_hits: highRiskHits,
    quant_strategy_hits: quantStrategyHits,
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
  const target = getWriteTargetPath(args);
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

function getWriteTargetPath(args) {
  return String(args?.Path || args?.path || args?.TargetFile || args?.target_file || args?.FilePath || args?.filePath || '').trim();
}

function isSubagentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.parentConversationId || payload.agentId) return true;
  if (payload.rootConversationId && payload.conversationId && payload.rootConversationId !== payload.conversationId) {
    return true;
  }
  const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const CHUNK_BYTES = 8192;
    const MAX_FIRST_LINE_BYTES = 256 * 1024;
    const chunks = [];
    let totalBytes = 0;
    while (totalBytes < MAX_FIRST_LINE_BYTES) {
      const toRead = Math.min(CHUNK_BYTES, MAX_FIRST_LINE_BYTES - totalBytes);
      const buf = Buffer.alloc(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, totalBytes);
      if (!bytesRead) break;
      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(0x0a);
      if (nlIdx >= 0) {
        chunks.push(slice.subarray(0, nlIdx));
        break;
      }
      chunks.push(slice);
      totalBytes += bytesRead;
      if (bytesRead < toRead) break;
    }
    if (!chunks.length) return false;
    const firstLine = Buffer.concat(chunks).toString('utf8').trim();
    if (!firstLine) return false;
    const first = JSON.parse(firstLine);
    return first?.type === 'SYSTEM_MESSAGE' && first?.source === 'SYSTEM_SDK';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function findExistingDir(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  let cur;
  try { cur = path.resolve(targetPath); } catch { return null; }
  for (let i = 0; i < 16; i += 1) {
    try {
      const st = fs.statSync(cur);
      return st.isDirectory() ? cur : path.dirname(cur);
    } catch {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}

function resolveGitTopLevel(targetPath) {
  const dir = findExistingDir(targetPath);
  if (!dir) return null;
  try {
    const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000
    });
    if (res.status !== 0) return null;
    const top = String(res.stdout || '').trim();
    if (!top) return null;
    try { return fs.realpathSync(top); } catch { return path.resolve(top); }
  } catch {
    return null;
  }
}

function resolveGitCommonDir(targetPath) {
  const dir = findExistingDir(targetPath);
  if (!dir) return null;
  try {
    const res = spawnSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000
    });
    if (res.status !== 0) return null;
    const raw = String(res.stdout || '').trim();
    if (!raw) return null;
    const abs = path.isAbsolute(raw) ? raw : path.resolve(dir, raw);
    try { return fs.realpathSync(abs); } catch { return path.resolve(abs); }
  } catch {
    return null;
  }
}

function sameNormPath(a, b) {
  if (!a || !b) return false;
  let ra = path.resolve(a);
  let rb = path.resolve(b);
  try { ra = fs.realpathSync(ra); } catch {}
  try { rb = fs.realpathSync(rb); } catch {}
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isSameGitRepoOrWorktree(candidateRoot, projectRoot) {
  if (!candidateRoot || !projectRoot) return false;
  if (sameNormPath(candidateRoot, projectRoot)) return true;
  const candCommon = resolveGitCommonDir(candidateRoot);
  const projCommon = resolveGitCommonDir(projectRoot);
  if (!candCommon || !projCommon) return false;
  return sameNormPath(candCommon, projCommon);
}

function recordDiffReviewActivity(payload, scope, projectPolicy, options = {}) {
  if (isSubagentPayload(payload)) return { recorded: false, reason: 'subagent' };
  const { name, args } = unwrapToolCall(payload);
  if (!name) return { recorded: false };
  const errorText = typeof payload?.error === 'string' ? payload.error.trim() : '';
  if (errorText) return { recorded: false, reason: 'tool_error' };

  const convId = payload?.conversationId || options.conversationId || '';
  const stateFile = options.diffReviewStateFile || defaultDiffReviewStatePath(options.policyPath, scope);
  if (!convId || !stateFile) return { recorded: false };

  const projectRoot = typeof scope === 'string' ? scope : scope?.project;
  const projectGitTop = projectRoot ? resolveGitTopLevel(projectRoot) : null;
  const writeTarget = WRITE_TOOL_RE.test(name) ? getWriteTargetPath(args) : '';
  let writtenRoot = null;
  let isForeignRepoWrite = false;
  if (WRITE_TOOL_RE.test(name) && writeTarget && path.isAbsolute(writeTarget)) {
    writtenRoot = resolveGitTopLevel(path.dirname(writeTarget));
    if (projectGitTop && writtenRoot && !isSameGitRepoOrWorktree(writtenRoot, projectGitTop)) {
      isForeignRepoWrite = true;
      writtenRoot = null;
    }
  }
  const isAgyWrite = (!isForeignRepoWrite && WRITE_TOOL_RE.test(name) && isWriteTargetSource(args, projectRoot))
    || isExternalClaudeWriteCommand(name, args, projectPolicy)
    || (SUBAGENT_INVOKE_RE.test(name) && String(args?.TypeName || args?.typeName || '').trim().toLowerCase() !== 'research' && !INDEPENDENT_REVIEW_ROLE_RE.test(String(args?.Role || args?.role || '')));

  const hostModel = payload?.modelName || options.modelName || '';
  const isStrongSubagentReview = SUBAGENT_INVOKE_RE.test(name)
    && String(args?.Model || args?.model || '').trim().toLowerCase() === 'inherit'
    && INDEPENDENT_REVIEW_ROLE_RE.test(String(args?.Role || args?.role || ''))
    && (!hostModel || !isHostModelWeakForComplexReview(hostModel, projectPolicy));

  const isPoolOrMarkedReviewCmd = RUN_COMMAND_RE.test(name)
    && /(?:Mode\.ps1|mode\.cjs)["']?\s+(?:pool-run\b(?![^\n]*--exec-mode(?:\s+|=)["']?(?:auto|accept-edits)\b)|review-diff\b[^\n]*--mark-reviewed\b)/i.test(String(args?.CommandLine || args?.commandLine || ''));

  const isReviewAction = (CODEX_RUN_RE.test(name) && args?.review_only === true)
    || isStrongSubagentReview
    || isPoolOrMarkedReviewCmd
    || isExternalClaudeReadOnlyReviewCommand(name, args, projectPolicy);

  if (!isAgyWrite && !isReviewAction) {
    return isForeignRepoWrite ? { recorded: false, reason: 'foreign_repo_write' } : { recorded: false };
  }

  const nowMs = options.nowMs ?? Date.now();
  return withGuardLock(stateFile, () => {
    const state = loadDiffReviewState(stateFile);
    const entry = state.conversations[convId] || {
      agy_wrote_code: false,
      reviewed_hashes: {},
      pullback_counts: {},
      updated_at: null
    };
    let currentHash = null;
    if (isReviewAction) {
      let cwdTop = null;
      if (args?.cwd) {
        const rawCwd = String(args.cwd);
        const absCwd = path.isAbsolute(rawCwd) ? rawCwd : (projectRoot ? path.resolve(projectRoot, rawCwd) : rawCwd);
        const resolved = resolveGitTopLevel(absCwd);
        if (resolved && (!projectGitTop || isSameGitRepoOrWorktree(resolved, projectGitTop))) {
          cwdTop = resolved;
        }
      }
      const existingRoot = (entry.last_written_root && fs.existsSync(entry.last_written_root)
        && (!projectGitTop || isSameGitRepoOrWorktree(entry.last_written_root, projectGitTop)))
        ? entry.last_written_root
        : null;
      const reviewRoot = cwdTop || existingRoot || projectRoot;
      const diffInfo = options.diffInspector
        ? options.diffInspector(reviewRoot)
        : inspectWorkingTreeDiff(reviewRoot, { diffReviewConfig: projectPolicy?.diff_review });
      currentHash = diffInfo?.diff_hash || null;
    }
    if (isAgyWrite) entry.agy_wrote_code = true;
    if (writtenRoot) entry.last_written_root = writtenRoot;
    if (isReviewAction && currentHash) {
      entry.reviewed_hashes = entry.reviewed_hashes || {};
      entry.reviewed_hashes[currentHash] = new Date(nowMs).toISOString();
    }
    entry.updated_at = new Date(nowMs).toISOString();
    state.conversations[convId] = entry;
    persistDiffReviewState(stateFile, state, nowMs);
    return {
      recorded: true,
      agy_wrote_code: entry.agy_wrote_code,
      reviewed_hash: currentHash,
      ...(entry.last_written_root ? { last_written_root: entry.last_written_root } : {})
    };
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

function resolveModeScriptPath(options = {}) {
  const bridgeRoot = options.bridgeRoot || path.resolve(__dirname, '..');
  return path.join(bridgeRoot, 'scripts', 'Mode.ps1').replace(/\\/g, '/');
}

function isQuantReviewProject(projectPolicy = {}) {
  return String(projectPolicy?.review_category || '').trim().toLowerCase() === 'quant';
}

function isClaudePoolEntry(poolName, cfg = {}) {
  const name = String(poolName || '').trim().toLowerCase();
  const match = String(cfg?.match || '').trim().toLowerCase();
  const rev = String(cfg?.review_model || cfg?.default_model || '').trim().toLowerCase();
  return name.includes('claude') || match.includes('claude') || rev.includes('claude');
}

function pickConfiguredReviewPool(projectPolicy = {}, { allowQuantOnlyPools = false } = {}) {
  const pools = projectPolicy?.agy_model_pools;
  if (!pools || typeof pools !== 'object' || Array.isArray(pools)) return null;
  for (const [poolName, cfg] of Object.entries(pools)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const isQuantOnly = cfg.quant_only === true || isClaudePoolEntry(poolName, cfg);
    if (isQuantOnly && !allowQuantOnlyPools) continue;
    const model = String(cfg.review_model || cfg.default_model || '').trim();
    if (model) return { poolName, model, isQuantOnly };
  }
  return null;
}

function isHostModelWeakForComplexReview(modelName, projectPolicy = {}) {
  const raw = String(modelName || '').trim().toLowerCase();
  if (!raw) return false;
  const strongTokens = [
    projectPolicy?.agy_host_models?.expert,
    projectPolicy?.agy_host_models?.complex,
    projectPolicy?.thinking_model,
    projectPolicy?.thinking_models?.quant,
    projectPolicy?.thinking_models?.general,
    ...(Array.isArray(projectPolicy?.thinking_backups) ? projectPolicy.thinking_backups : []),
    ...(Array.isArray(projectPolicy?.thinking_models?.backups) ? projectPolicy.thinking_models.backups : [])
  ]
    .map(v => String(v || '').trim().toLowerCase())
    .filter(Boolean);
  if (strongTokens.some(tok => raw.includes(tok))) {
    return false;
  }
  const pools = projectPolicy?.agy_model_pools || {};
  for (const cfg of Object.values(pools)) {
    const rev = String(cfg?.review_model || '').trim().toLowerCase();
    if (rev && raw.includes(rev)) return false;
  }
  const standard = String(projectPolicy?.agy_host_models?.standard || '').trim().toLowerCase();
  if (standard && raw.includes(standard)) return true;
  return /(?:flash|lite|mini|nano|haiku)/i.test(raw);
}

function formatPoolRunCmd(modePs1Path, pool, projectRoot) {
  const cwdPart = projectRoot ? ` --cwd "${String(projectRoot).replace(/\\/g, '/')}"` : '';
  return `pwsh -NoProfile -File "${modePs1Path}" pool-run --pool ${pool.poolName} --exec-mode plan${cwdPart} --prompt-file "<review-diff文件>"（强模型 ${pool.model}）`;
}

function formatGeminiStrongReviewer(modelName, projectPolicy = {}) {
  const weakHost = isHostModelWeakForComplexReview(modelName, projectPolicy);
  const expertName = String(projectPolicy?.agy_host_models?.expert || '').trim();
  const complexName = String(projectPolicy?.agy_host_models?.complex || '').trim();
  const targetLabel = expertName || complexName || '顶配 Gemini';
  if (weakHost) {
    return `切换至 Gemini 强模型（${targetLabel}）后新建 invoke_subagent(TypeName="research", Model="inherit", Role="Independent Diff Reviewer")（当前主窗为常规/轻量模型，禁止直接自审；审完回报后立即 manage_subagents(kill) 清理）`;
  }
  return `新建 invoke_subagent(TypeName="research", Model="inherit", Role="Independent Diff Reviewer")（继承 Gemini 强模型纯只读快审，限定仅读审查包与改动片段，回报后立即 manage_subagents(kill) 清理）`;
}

function evaluateReviewPoolEligibility(pool, agyModelPools = null) {
  if (!pool) return { eligible: false, poolState: null, okNote: null, blockNote: null };
  const st = agyModelPools && typeof agyModelPools === 'object' ? (agyModelPools[pool.poolName] || null) : null;
  if (!st || typeof st !== 'object') {
    return {
      eligible: false,
      poolState: null,
      okNote: null,
      blockNote: `${pool.poolName} 池实时线性额度未标定，禁止使用 ${pool.poolName} 审核`
    };
  }
  if (st.linear_quota_available === true) {
    const daysPart = typeof st.remaining_days === 'number' ? `剩余 ${st.remaining_days} 天` : '窗口未激活';
    const linPart = st.buffer_unlocked
      ? `≤${st.buffer_unlock_window_hours ?? 6}h已解锁100%清仓，可用余量 ${st.usable_remaining_percent ?? st.linear_remaining_percent ?? '?'}%`
      : (st.drain_window_active
        ? `≤${st.drain_window_hours ?? 24}h清仓放宽至${st.weekly_protect_used_percent ?? 95}%，可用余量 ${st.usable_remaining_percent ?? st.linear_remaining_percent ?? '?'}%`
        : (typeof st.linear_remaining_percent === 'number' ? `线性余量 ${st.linear_remaining_percent}%` : '线性额度充足'));
    return {
      eligible: true,
      poolState: st,
      okNote: `${pool.poolName} 池具备审核额度（${daysPart}，${linPart}）`,
      blockNote: null
    };
  }
  const detail = st.window_active
    ? `7天目标 ${st.target_used_percent ?? '?'}% / 已用 ${st.weekly_used_percent ?? '?'}%，剩余 ${st.remaining_days ?? '?'} 天，可用余量 ${st.usable_remaining_percent ?? '?'}%，线性余量 ${st.linear_remaining_percent ?? 0}%`
    : `原因=${st.linear_quota_reason || st.reason || 'uncalibrated'}`;
  return {
    eligible: false,
    poolState: st,
    okNote: null,
    blockNote: `${pool.poolName} 池当前无可用线性额度（${detail}），禁止使用 ${pool.poolName} 审核`
  };
}

function pickQuotaPreferredEngine({ codexPacing = null, agyPacing = null, preferredEngine = null, codexExhausted = false } = {}) {
  const codexHardOut = Boolean(
    codexExhausted ||
    (codexPacing?.available && typeof codexPacing.used_percent === 'number' && codexPacing.used_percent >= 100)
  );
  if (codexHardOut) {
    return { engine: 'gemini', note: 'Codex 当前不可用/已耗尽，由 Gemini 强模型独立审查' };
  }
  if (agyPacing?.exhausted) {
    return { engine: 'codex', note: 'Gemini 当前已耗尽，优先 Codex 独立强审' };
  }
  const codexRem = (codexPacing?.available && typeof codexPacing.used_percent === 'number')
    ? Math.max(0, Math.round(100 - codexPacing.used_percent))
    : null;
  const codexProtected = Boolean(codexPacing?.band === 'codex_protected' || codexPacing?.hard_limited);

  const agyW7Used = typeof agyPacing?.window_7d?.used_percent === 'number' ? agyPacing.window_7d.used_percent : null;
  const agyH5Used = typeof agyPacing?.window_5h?.used_percent === 'number' ? agyPacing.window_5h.used_percent : null;
  const agyUsable7d = typeof agyPacing?.window_7d?.usable_remaining_percent === 'number'
    ? Math.round(agyPacing.window_7d.usable_remaining_percent)
    : (typeof agyPacing?.usable_remaining_percent === 'number'
      ? Math.round(agyPacing.usable_remaining_percent)
      : (agyW7Used !== null ? Math.max(0, Math.round(100 - agyW7Used)) : null));
  const agyRem5h = agyH5Used !== null ? Math.max(0, Math.round(100 - agyH5Used)) : null;
  const agyRem = (agyUsable7d !== null && agyRem5h !== null)
    ? Math.min(agyUsable7d, agyRem5h)
    : (agyUsable7d !== null ? agyUsable7d : agyRem5h);
  const agyConstrained = Boolean(agyPacing?.limited || agyPacing?.exhausted);

  if (agyConstrained && !codexProtected) {
    return {
      engine: 'codex',
      note: agyRem !== null ? `Gemini 受限/可用余量约 ${agyRem}%，优先 Codex 独立强审` : 'Gemini 当前受限，优先 Codex 独立强审'
    };
  }
  if (codexProtected && !agyConstrained) {
    return {
      engine: 'gemini',
      note: codexRem !== null ? `Codex 处于保护线（余量 ${codexRem}%），优先 Gemini 强模型审核` : 'Codex 处于保护线，优先 Gemini 强模型审核'
    };
  }
  const codexDraining = Boolean(codexPacing?.available && codexPacing.band === 'codex_drain' && !codexProtected);
  const agyDraining = Boolean(agyPacing?.window_7d?.available && agyPacing.window_7d.band === 'agy_drain' && !agyConstrained && !agyPacing?.caution);
  if (codexDraining || agyDraining) {
    const drainWinner = (codexDraining && agyDraining)
      ? compareEndOfWindowDrainUrgency(codexPacing, agyPacing).winner
      : (codexDraining ? 'codex' : 'agy');
    if (drainWinner === 'agy') {
      const hrs = agyPacing.window_7d.hours_until_reset;
      const cap = agyPacing.window_7d.protect_used_percent;
      return {
        engine: 'gemini',
        note: `Gemini 处于到期清仓期（距重置 ${hrs ?? '?'}h，上限 ${cap ?? 95}%，可用余量 ${agyUsable7d ?? agyRem ?? '?'}%），优先 Gemini 强模型审核消化即将过期额度`
      };
    }
    return {
      engine: 'codex',
      note: `Codex 处于到期清仓期（距重置 ${codexPacing.hours_until_reset ?? '?'}h，余量 ${codexRem ?? '?'}%），优先 Codex 强审消化即将过期额度`
    };
  }
  const codexDelta = typeof codexPacing?.pacing_delta === 'number' && Number.isFinite(codexPacing.pacing_delta)
    ? Math.round(codexPacing.pacing_delta * 10) / 10
    : null;
  const agyDelta = typeof agyPacing?.window_7d?.pacing_delta === 'number' && Number.isFinite(agyPacing.window_7d.pacing_delta)
    ? Math.round(agyPacing.window_7d.pacing_delta * 10) / 10
    : null;
  if (codexDelta !== null && agyDelta !== null) {
    if (codexDelta - agyDelta > 5 && (!agyPacing?.caution || codexProtected)) {
      return {
        engine: 'gemini',
        note: `Gemini 7天线性余量更充裕（偏差 ${agyDelta >= 0 ? '+' : ''}${agyDelta}% vs Codex ${codexDelta >= 0 ? '+' : ''}${codexDelta}%），优先 Gemini 强模型审核`
      };
    }
    if (agyDelta - codexDelta > 5) {
      return {
        engine: 'codex',
        note: `Codex 线性余量更充裕（偏差 ${codexDelta >= 0 ? '+' : ''}${codexDelta}% vs Gemini ${agyDelta >= 0 ? '+' : ''}${agyDelta}%），优先 Codex 强审`
      };
    }
  }
  if (codexRem !== null && agyRem !== null) {
    if (codexRem > agyRem + 5) {
      return { engine: 'codex', note: `Codex 余量 ${codexRem}% > Gemini 可用余量 ${agyRem}%，优先 Codex 强审` };
    }
    if (agyRem >= codexRem) {
      return { engine: 'gemini', note: `Gemini 可用余量 ${agyRem}% ≥ Codex 余量 ${codexRem}%，优先 Gemini 强模型审核` };
    }
    return { engine: 'gemini', note: `Gemini 可用余量 ${agyRem}% 与 Codex 余量 ${codexRem}% 接近，优先 Gemini 强模型审核` };
  }
  if (preferredEngine === 'codex') {
    return { engine: 'codex', note: '当前双引擎路由偏向 Codex，优先 Codex 强审' };
  }
  return { engine: 'gemini', note: '优先 Gemini 强模型，次选 Codex 强审（按实时额度余量择优）' };
}

function formatExternalClaudeReviewCmd(modePs1Path, projectRoot, modelHint = null) {
  const cwdPart = projectRoot ? ` --cwd "${String(projectRoot).replace(/\\/g, '/')}"` : '';
  const modelNote = modelHint ? `（外部配置模型 ${modelHint}，不消耗 AGY/Codex 额度）` : '（外部配置模型，不消耗 AGY/Codex 额度）';
  return `pwsh -NoProfile -File "${modePs1Path}" claude-run --exec-mode plan${cwdPart} --prompt-file "<review-diff文件>"${modelNote}`;
}

function chooseRecommendedReviewer({
  cfg,
  projectPolicy = {},
  diffInfo = null,
  modelName = '',
  projectRoot = '',
  codexExhausted = false,
  codexPacing = null,
  agyPacing = null,
  agyModelPools = null,
  preferredEngine = null,
  modePs1Path = resolveModeScriptPath(),
  externalClaudeOptions = null
}) {
  const pref = cfg?.prefer_reviewer || 'auto';
  const extCfg = projectPolicy?.external_claude || {};
  const extOptedIn = pref === 'external_claude' || extCfg.use_for_diff_review === true;
  const extStatus = (extOptedIn && extCfg.mode !== 'disabled')
    ? inspectExternalClaudeConfigCached({ binary: extCfg.binary, policy: projectPolicy, ...(externalClaudeOptions || {}) })
    : null;
  const extReady = Boolean(extCfg.mode !== 'disabled' && extStatus?.binary?.ok && (extStatus?.ready || extCfg.mode === 'enabled'));
  const extReviewCmd = extReady
    ? formatExternalClaudeReviewCmd(modePs1Path, projectRoot, extCfg.default_model || extStatus?.active_model || null)
    : null;
  const isQuant = isQuantReviewProject(projectPolicy);
  const isQuantStrategy = Boolean(diffInfo?.is_quant_strategy_change);
  const allowQuantPool = isQuant && isQuantStrategy;
  const pool = pickConfiguredReviewPool(projectPolicy, { allowQuantOnlyPools: allowQuantPool });
  const poolCheck = evaluateReviewPoolEligibility(pool, agyModelPools);
  const weakHost = isHostModelWeakForComplexReview(modelName, projectPolicy);
  const geminiReviewer = formatGeminiStrongReviewer(modelName, projectPolicy);
  const isComplex = Boolean(diffInfo?.is_complex);
  const quotaPick = pickQuotaPreferredEngine({ codexPacing, agyPacing, preferredEngine, codexExhausted });
  const codexUsable = !codexExhausted && !(codexPacing?.available && typeof codexPacing.used_percent === 'number' && codexPacing.used_percent >= 100);
  const claudeScopeNote = (allowQuantPool && pool && !poolCheck.eligible && poolCheck.blockNote)
    ? poolCheck.blockNote
    : 'Claude 池仅限量化策略编写且具备线性审核额度时使用';

  if (pref === 'external_claude' && extReviewCmd) return extReviewCmd;
  if (pref === 'codex' && codexUsable) return 'codex_run(review_only=true)';
  if (pref === 'pool') {
    if (pool && poolCheck.eligible) return formatPoolRunCmd(modePs1Path, pool, projectRoot);
    const poolReason = poolCheck.blockNote || claudeScopeNote;
    return quotaPick.engine === 'codex' && codexUsable
      ? `codex_run(review_only=true)（${poolReason}；${quotaPick.note}）`
      : `${geminiReviewer}（${poolReason}；${quotaPick.note}）`;
  }
  if (pref === 'subagent') {
    return geminiReviewer;
  }

  // Strictly limit Claude strong pool to actual quantitative STRATEGY coding inside quant projects,
  // AND require verified remaining days + positive linear pacing headroom before allowing Claude review.
  if (allowQuantPool && isComplex && pool && poolCheck.eligible) {
    if (codexUsable) {
      return `${formatPoolRunCmd(modePs1Path, pool, projectRoot)} 或 codex_run(review_only=true) / ${geminiReviewer}（${poolCheck.okNote}；量化策略编写改动可动用 Claude 强模型池，或按额度选 Gemini/Codex）`;
    }
    return `${formatPoolRunCmd(modePs1Path, pool, projectRoot)} 或 ${geminiReviewer}（${poolCheck.okNote}；量化策略编写改动可动用 Claude 强模型池或 Gemini 顶配）`;
  }

  const extSuffix = extCfg.use_for_diff_review === true && extReviewCmd ? `；也可选省额外部通道：${extReviewCmd}` : '';

  // Non-strategy changes (and non-quant projects, or quant strategy when Claude has no linear quota):
  // if current host is a weak/light model and Codex is usable, prefer Codex directly instead of asking user to switch host model first.
  if (weakHost && codexUsable) {
    return `codex_run(review_only=true)（当前主窗为常规/轻量模型，优先直接走 Codex 强审；次选：${geminiReviewer}；${quotaPick.note}；${claudeScopeNote}${extSuffix}）`;
  }

  // Strictly pick between Gemini strong model and Codex by remaining linear/usable quota; never auto-pick Claude pool without linear headroom.
  if (quotaPick.engine === 'codex' && codexUsable) {
    return `codex_run(review_only=true)（次选：${geminiReviewer}；${quotaPick.note}；${claudeScopeNote}${extSuffix}）`;
  }
  if (codexUsable) {
    return `${geminiReviewer}（次选：codex_run(review_only=true)；${quotaPick.note}；${claudeScopeNote}${extSuffix}）`;
  }
  return `${geminiReviewer}（${quotaPick.note}；${claudeScopeNote}${extSuffix}）`;
}

function resolveEffectiveDiffReviewSetting(projectPolicy, convId, options = {}) {
  const cfg = { ...DEFAULT_DIFF_REVIEW, ...(projectPolicy?.diff_review || {}) };
  const ctxStateFile = options.contextGuardStateFile || defaultContextGuardStatePath(options.policyPath, options.scope || null);
  const convPref = ctxStateFile && convId ? getConversationHandoffPrefs(ctxStateFile, convId) : null;
  if (convPref && typeof convPref.auto_diff_review === 'boolean') {
    return {
      enabled: convPref.auto_diff_review,
      mode: convPref.auto_diff_review ? 'auto' : 'off',
      source: 'conversation_override',
      cfg
    };
  }
  const mode = cfg.mode || 'auto';
  if (mode !== 'off' && cfg.only_when_codex_unavailable === true) {
    const codexHardOut = Boolean(
      options.codexExhausted === true
      || (options.codexPacing && options.codexPacing.available === false)
      || (options.codexPacing?.available && typeof options.codexPacing.used_percent === 'number' && options.codexPacing.used_percent >= 100)
    );
    if (!codexHardOut) {
      return {
        enabled: false,
        mode: 'off',
        source: 'codex_review_available',
        cfg
      };
    }
    return {
      enabled: mode === 'auto',
      mode,
      source: 'codex_unavailable_auto',
      cfg
    };
  }
  return {
    enabled: mode === 'auto',
    mode,
    source: 'global_policy',
    cfg
  };
}

function buildDiffReviewPromptGuidance(projectPolicy, convId, options = {}) {
  const eff = resolveEffectiveDiffReviewSetting(projectPolicy, convId, options);
  if (!eff.enabled) {
    if (eff.source === 'codex_review_available') {
      return {
        enabled: false,
        source: eff.source,
        line: '复杂改动自动强模型审核：当前状态=按需关闭（当前 Codex 可用于审核，收口不强制拉回；当 Codex 不可用或未接入项目时自动开启独立强子代理检查，也可随时通过底栏「审核」手动开启本窗强制检查）。'
      };
    }
    return {
      enabled: false,
      source: eff.source,
      line: `复杂改动自动强模型审核：当前状态=已关闭（${eff.source === 'conversation_override' ? '本窗手动关闭' : `全局 mode=${eff.mode}`}，可随时通过底栏「审核」开关开启）。`
    };
  }
  const modePs1Path = resolveModeScriptPath(options);
  const isQuant = isQuantReviewProject(projectPolicy);
  const strongHintGeneral = chooseRecommendedReviewer({
    cfg: eff.cfg,
    projectPolicy,
    diffInfo: { is_significant: true, is_complex: true, is_quant_strategy_change: false },
    modelName: options.modelName || '',
    projectRoot: options.projectRoot || '',
    codexExhausted: options.codexExhausted === true,
    codexPacing: options.codexPacing || null,
    agyPacing: options.agyPacing || null,
    agyModelPools: options.agyModelPools || null,
    preferredEngine: options.preferredEngine || null,
    modePs1Path,
    externalClaudeOptions: options.externalClaudeOptions || null
  });
  const quantStrategyPool = isQuant ? pickConfiguredReviewPool(projectPolicy, { allowQuantOnlyPools: true }) : null;
  const quantPoolCheck = evaluateReviewPoolEligibility(quantStrategyPool, options.agyModelPools || null);
  const quantStrategyExtra = quantStrategyPool
    ? (quantPoolCheck.eligible
      ? `；仅当本次改动属于「量化策略编写」（策略/因子/信号/选股/择时/仓位/回测核心源码）且 Claude 池具备剩余天数与正向线性额度（当前：${quantPoolCheck.okNote}）时，方可使用 Claude 强模型池（${formatPoolRunCmd(modePs1Path, quantStrategyPool, options.projectRoot || '')}），量化项目中的其它代码（数据采集/清洗/UI/运维/工具等）严禁动用 Claude 池`
      : `；量化策略编写仅在 Claude 池同时具备剩余天数与正向线性额度时方可使用，当前 ${quantPoolCheck.blockNote}，因此本次量化策略改动亦改用 Gemini 强模型或 Codex 独立审查`)
    : '';
  const minLines = eff.cfg.min_changed_lines ?? 150;
  const minFiles = eff.cfg.min_changed_files ?? 5;
  const quantFormulaGuidance = isQuant
    ? '；量化/公式改动除常规工程挑刺外，必须按审查包内《公式与量化逻辑专项审校清单》深度审校量纲与除零/NaN边界、复权与滑窗衰减、隐变量共线混淆、T0/T1前瞻泄漏、正反转化/反事实少数派路径及反一阶混合均值（生态切片与真实案例/交割单完备性），若 Diff 超 80 KiB 截断须定向补读被截断的核心公式函数'
    : '';
  return {
    enabled: true,
    source: eff.source,
    line: `复杂改动自动强模型审核：当前状态=已开启（底栏「审核」开关可按窗控制并自动继承）。小修、纯删除、文档与纯测试改动无需审核；仅在完成大块业务源码改动并准备收口交付时（新增业务源码≥${minLines}行、含新增代码业务源码≥${minFiles}文件、核心路径新增≥40行或量化策略核心新增≥30行），先运行 \`pwsh -NoProfile -File "${modePs1Path}" review-diff --project "${String(options.projectRoot || '').replace(/\\/g, '/')}"\` 打包干净差异，再交由最强独立审查模型（${strongHintGeneral}${quantStrategyExtra}）一次性独立挑刺后回复用户${quantFormulaGuidance}；审完收到一次性审核子代理结论后立即调用 \`manage_subagents(Action="kill")\` 清理，避免挂留闲置审核子代理；禁止轻量主窗或写代码的同一子代理自检。`
  };
}

function evaluateDiffReviewStopGate(payload, scopes, projectPolicy, options = {}) {
  if (isSubagentPayload(payload)) return {};
  const primaryScope = scopes?.[0] || null;
  const convId = payload?.conversationId || '';
  const eff = resolveEffectiveDiffReviewSetting(projectPolicy, convId, {
    ...options,
    scope: primaryScope,
    codexExhausted: options.codexExhausted,
    codexPacing: options.codexPacing
  });
  const cfg = eff.cfg;
  if (eff.mode === 'off') return {};

  const terminationReason = String(payload?.terminationReason || '');
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return {};
  if (typeof payload?.error === 'string' && payload.error.trim()) return {};
  if (payload?.continuationActive === true) return {};
  if (payload?.fullyIdle === false) return {};

  if (!convId) return {};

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
  const projectGitTop = projectRoot ? resolveGitTopLevel(projectRoot) : null;
  const effectiveProjectRoot = (entry.last_written_root && fs.existsSync(entry.last_written_root)
    && (!projectGitTop || isSameGitRepoOrWorktree(entry.last_written_root, projectGitTop)))
    ? entry.last_written_root
    : projectRoot;
  const diffInfo = options.diffInspector
    ? options.diffInspector(effectiveProjectRoot, cfg)
    : inspectWorkingTreeDiff(effectiveProjectRoot, { diffReviewConfig: cfg });

  if (!diffInfo?.available || !diffInfo.is_significant || !diffInfo.diff_hash) return {};

  if (entry.reviewed_hashes?.[diffInfo.diff_hash]) return {};
  const globalReviewed = state.conversations?.global?.reviewed_hashes?.[diffInfo.diff_hash];
  if (globalReviewed) return {};

  const maxPullbacks = cfg.max_pullbacks_per_diff ?? 1;
  const currentPullbacks = entry.pullback_counts?.[diffInfo.diff_hash] || 0;
  if (currentPullbacks >= maxPullbacks) return {};

  if (eff.mode === 'advisory') return {};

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

  const modePs1Path = resolveModeScriptPath(options);
  const recReviewer = chooseRecommendedReviewer({
    cfg,
    projectPolicy,
    diffInfo,
    modelName: payload?.modelName || options.modelName || '',
    projectRoot: effectiveProjectRoot,
    codexExhausted: options.codexExhausted === true,
    codexPacing: options.codexPacing || null,
    agyPacing: options.agyPacing || null,
    agyModelPools: options.agyModelPools || null,
    preferredEngine: options.preferredEngine || null,
    modePs1Path,
    externalClaudeOptions: options.externalClaudeOptions || null
  });
  const isQuantAudit = Boolean(diffInfo.is_quant_strategy_change || isQuantReviewProject(projectPolicy));
  const severityTag = diffInfo.is_quant_strategy_change
    ? '量化策略/高风险源码改动'
    : (diffInfo.is_complex ? '复杂/高风险源码改动' : '重要源码改动');
  const focusHits = [...new Set([...(diffInfo.quant_strategy_hits || []), ...(diffInfo.high_risk_hits || [])])];
  const highRiskNote = focusHits.length
    ? `，命中核心路径：${focusHits.slice(0, 4).join(', ')}`
    : '';
  const quantFormulaNote = isQuantAudit
    ? '；本次涉及量化项目/策略公式，除工程缺陷外，必须按审查包内《公式与量化逻辑专项审校清单》逐项深审量纲与除零/NaN边界、复权/滑窗衰减、隐变量共线混淆、T0/T1前瞻泄漏、正反转化/反事实少数派路径及反一阶混合均值（生态切片与真实案例/交割单完备性）（若 Diff 被 80 KiB 截断须定向补读核心公式完整定义）'
    : '';
  return {
    decision: 'continue',
    reason: `[BRIDGE_DIFF_REVIEW_GUARD] 检测到本会话刚刚在 AGY 侧完成了${severityTag}（含新增业务源码 ${diffInfo.prod_source_files?.length ?? diffInfo.source_files.length} 个文件、新增 ${diffInfo.prod_added_lines ?? diffInfo.source_changed_lines} 行${highRiskNote}，diff=${diffInfo.diff_hash}），且尚未做过零历史上下文独立审查。为避免同窗自审盲区并控制审查耗时，请先运行 \`pwsh -NoProfile -File "${modePs1Path}" review-diff --project "${String(effectiveProjectRoot || '').replace(/\\/g, '/')}"\` 打包干净的审查材料（仅含用户要求 + git diff + 测试结果），再交由 ${recReviewer} 一次性快审挑刺${quantFormulaNote}（收到审核结论后立即 \`manage_subagents(Action="kill")\` 清理一次性审核子代理）后回复用户；不要让写代码的同一个复用子代理自检。`
  };
}

function truncateUtf8AtLineBoundary(text, maxBytes) {
  const str = String(text || '');
  const limit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0;
  if (limit <= 0 || !str) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= limit) return str;
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  const lastNewline = end > 0 ? buf.lastIndexOf(0x0a, end - 1) : -1;
  if (lastNewline > 0) {
    end = lastNewline + 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function stripDiffSidePrefix(rawPath, prefix) {
  const unquoted = unquoteGitPath(rawPath);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseGitDiffHeaderFile(line) {
  const clean = String(line || '').replace(/\r?\n$/, '');
  if (!clean.startsWith('diff --git ')) return null;
  const rest = clean.slice('diff --git '.length).trim();
  if (!rest) return null;
  // Quoted second path: diff --git ("a/..."|a/...) "b/..."
  if (rest.endsWith('"')) {
    let i = rest.length - 2;
    while (i >= 0) {
      if (rest[i] === '"') {
        let bs = 0;
        for (let j = i - 1; j >= 0 && rest[j] === '\\'; j -= 1) bs += 1;
        if (bs % 2 === 0) break;
      }
      i -= 1;
    }
    if (i >= 0) {
      const bToken = rest.slice(i);
      const bPath = stripDiffSidePrefix(bToken, 'b/');
      if (bPath) return bPath;
    }
  }
  // Exact symmetric unquoted path: a/<p> b/<p> (handles paths containing " b/")
  if (rest.startsWith('a/') && rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === ' ' && rest.slice(mid + 1, mid + 3) === 'b/') {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left && left === right) return right;
    }
  }
  const fallback = rest.match(/^a\/(.+?)\s+b\/(.+)$/);
  return fallback ? unquoteGitPath(fallback[2]) : null;
}

function parsePlusMinusHeaderFile(line) {
  const clean = String(line || '').replace(/\r?\n$/, '');
  const plusMatch = clean.match(/^\+\+\+\s+(.+?)(?:\s+\(untracked\))?$/);
  if (plusMatch) {
    const token = plusMatch[1].trim();
    if (token !== '/dev/null') return stripDiffSidePrefix(token, 'b/');
    return null;
  }
  const minusMatch = clean.match(/^---\s+(.+)$/);
  if (minusMatch) {
    const token = minusMatch[1].trim();
    if (token !== '/dev/null') return stripDiffSidePrefix(token, 'a/');
  }
  return null;
}

function splitRawDiffIntoFileSections(rawDiff) {
  const text = String(rawDiff || '');
  if (!text) return [];
  const lines = text.split(/(?<=\n)/);
  const sections = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isGitHeader = line.startsWith('diff --git ');
    const isUntrackedHeader = line.startsWith('--- /dev/null')
      && i + 1 < lines.length
      && /^\+\+\+\s+(?:"?b\/)/.test(lines[i + 1])
      && (!current || current.hasBody || /\(untracked\)\r?\n?$/.test(lines[i + 1]));
    if (isGitHeader || isUntrackedHeader) {
      if (current && current.text) sections.push({ file: current.file, text: current.text });
      const file = isGitHeader ? parseGitDiffHeaderFile(line) : parsePlusMinusHeaderFile(lines[i + 1]);
      current = { file, text: line, hasBody: false, hasPlusFile: false };
    } else if (current) {
      current.text += line;
      if (line.startsWith('+++ ')) {
        current.hasBody = true;
        const plusFile = parsePlusMinusHeaderFile(line);
        if (plusFile) {
          current.file = plusFile;
          current.hasPlusFile = true;
        }
      } else if (line.startsWith('--- ') && !current.hasPlusFile) {
        const minusFile = parsePlusMinusHeaderFile(line);
        if (minusFile && !current.file) current.file = minusFile;
      } else if (line.startsWith('@@ ')) {
        current.hasBody = true;
      }
    } else {
      const file = parseGitDiffHeaderFile(line) || parsePlusMinusHeaderFile(line);
      current = { file, text: line, hasBody: line.startsWith('+++ ') || line.startsWith('@@ '), hasPlusFile: line.startsWith('+++ ') && Boolean(file) };
    }
  }
  if (current && current.text) sections.push({ file: current.file, text: current.text });
  return sections;
}

function orderDiffSourceFiles(diffInfo = {}) {
  const files = Array.isArray(diffInfo.source_files) ? [...diffInfo.source_files] : [];
  const quantSet = new Set(diffInfo.quant_strategy_hits || []);
  const highRiskSet = new Set(diffInfo.high_risk_hits || []);
  const prodSet = new Set(diffInfo.prod_source_files || []);
  const rank = file => {
    if (quantSet.has(file)) return 0;
    if (highRiskSet.has(file)) return 1;
    if (prodSet.has(file)) return 2;
    return 3;
  };
  return files.sort((a, b) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

function orderDiffSections(sections, diffInfo = {}) {
  if (!Array.isArray(sections) || sections.length <= 1) return Array.isArray(sections) ? sections : [];
  const orderedFiles = orderDiffSourceFiles(diffInfo);
  const posMap = new Map(orderedFiles.map((f, idx) => [f, idx]));
  const fallbackRank = file => {
    if (!file) return Number.MAX_SAFE_INTEGER;
    if (posMap.has(file)) return posMap.get(file);
    if (isQuantStrategySourceFile(file)) return -3;
    if (HIGH_RISK_PATH_RE.test(file)) return -2;
    if (!isTestFile(file)) return -1;
    return orderedFiles.length + 1;
  };
  return sections
    .map((sec, idx) => ({ sec, idx, rank: fallbackRank(sec?.file) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map(item => item.sec);
}

function formatUntrackedDiffText(normRel, content) {
  const lines = String(content || '').replace(/\r?\n$/, '').split(/\r?\n/);
  const body = content ? lines.map(l => `+${l}`).join('\n') + '\n' : '';
  return `--- /dev/null\n+++ b/${normRel} (untracked)\n${body}`;
}

function collectDiffSectionsForFiles(projectRoot, orderedFiles) {
  if (!orderedFiles.length) return [];
  const statusRes = runGit(projectRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall']);
  const untrackedSet = new Set();
  for (const line of String(statusRes.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.slice(0, 2) === '??') {
      const rel = unquoteGitPath(line.slice(3));
      if (rel) untrackedSet.add(rel);
    }
  }
  const hasHead = runGit(projectRoot, ['rev-parse', '--verify', 'HEAD']).ok;
  const sections = [];
  for (const rel of orderedFiles) {
    const normRel = unquoteGitPath(rel);
    if (untrackedSet.has(normRel)) {
      const abs = path.join(projectRoot, normRel);
      try {
        const st = fs.statSync(abs);
        if (!st.isFile()) continue;
        if (st.size > MAX_UNTRACKED_FILE_BYTES) {
          sections.push({ file: normRel, text: '', omitted: true });
          continue;
        }
        const content = fs.readFileSync(abs, 'utf8');
        const text = formatUntrackedDiffText(normRel, content);
        if (text.trim()) sections.push({ file: normRel, text });
      } catch {
        sections.push({ file: normRel, text: '', omitted: true });
      }
      continue;
    }
    if (hasHead) {
      const r = runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--', normRel]);
      if (!r.ok) {
        sections.push({ file: normRel, text: '', omitted: true });
      } else if (r.stdout && r.stdout.trim()) {
        sections.push({ file: normRel, text: r.stdout });
      }
    } else {
      const u = runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--', normRel]);
      const s = runGit(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--', normRel]);
      if (!u.ok || !s.ok) {
        sections.push({ file: normRel, text: '', omitted: true });
      } else {
        const text = [u.stdout, s.stdout].filter(Boolean).join('\n');
        if (text && text.trim()) sections.push({ file: normRel, text });
      }
    }
  }
  return sections;
}

function assembleBoundedDiffSections(sections, maxBytes = MAX_DIFF_PACKET_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_DIFF_PACKET_BYTES;
  const chunks = [];
  const truncatedFiles = [];
  const omittedFiles = [];
  let usedBytes = 0;
  let truncated = false;

  for (const sec of sections) {
    const file = sec?.file || null;
    if (sec?.omitted === true) {
      truncated = true;
      if (file && !omittedFiles.includes(file) && !truncatedFiles.includes(file)) {
        omittedFiles.push(file);
      }
      continue;
    }
    const text = String(sec?.text || '');
    if (!text) continue;
    const sepBytes = chunks.length > 0 ? 1 : 0;
    const remaining = limit - usedBytes - sepBytes;
    if (remaining <= 0) {
      truncated = true;
      if (file && !omittedFiles.includes(file) && !truncatedFiles.includes(file)) {
        omittedFiles.push(file);
      }
      continue;
    }
    const secBytes = Buffer.byteLength(text, 'utf8');
    if (secBytes <= remaining) {
      chunks.push(text);
      usedBytes += sepBytes + secBytes;
    } else {
      truncated = true;
      const sliced = truncateUtf8AtLineBoundary(text, remaining);
      if (sliced && sliced.trim()) {
        chunks.push(sliced);
        if (file && !truncatedFiles.includes(file)) {
          truncatedFiles.push(file);
        }
      } else if (file && !omittedFiles.includes(file) && !truncatedFiles.includes(file)) {
        omittedFiles.push(file);
      }
      usedBytes = limit;
    }
  }

  return {
    rawDiff: chunks.join('\n'),
    truncated,
    truncatedFiles,
    omittedFiles
  };
}

function buildQuantFormulaChecklistLines({ isQuantStrategy = false, isQuantProject = false } = {}) {
  if (!isQuantStrategy && !isQuantProject) return [];
  const lead = isQuantStrategy
    ? '本次命中**量化策略/核心公式编写改动**，严禁仅做表面工程挑刺，必须结合完整公式定义逐项深入推导并核验以下 6 项：'
    : '当前属于**量化项目（`review_category=quant`）**；凡本次改动涉及因子、信号、回测、仓位、统计口径或数学/金融公式（含研究脚本），必须结合完整公式定义逐项核验以下 6 项：';
  return [
    '## 公式与量化逻辑专项审校清单',
    '',
    lead,
    '1. **量纲、单位与数值边界**：核对公式分子/分母量纲及单位一致性（元/股/手、百分比/小数、日频/年化等），严查除零、极小分母、`NaN`/`Inf`、空序列、极值截断与浮点精度边界。',
    '2. **复权/除权漂移、时间/换手衰减与滑窗热身**：核对前复权/后复权/不复权口径一致性与除权除息跳变处理，检查时间衰减/换手衰减系数、指数平滑及滚动窗口热身期（`min_periods`/首日初始化）与样本不足时的默认行为。',
    '3. **隐变量共线与口径混淆**：核对新因子/指标是否无意混入价格位置/区间分位、市值、波动率、流动性/成交额或行业暴露等隐变量导致共线混淆或虚假显著，确认去极值/标准化/中性化截面与计算顺序正确。',
    '4. **T0/T1 时钟对齐与前瞻泄漏（PIT）**：核对信号生成时刻（T0）与成交/收益归因时刻（T1）的严格因果对齐，严查误用未来收盘价/未来极值/未来公告/全样本统计量或同日不可得数据造成前瞻泄漏。',
    '5. **未覆盖分支与反事实路径**：核对正反转化边界（多/空、强/弱、涨跌停/停牌/一字板、开闭区间 `>`/`>=`）、少数派/极端行情分支与反事实路径（条件不满足、缺失值回退、信号翻转或空仓过渡）是否遗漏或静默失效。',
    '6. **反一阶混合均值与实证交付契约完备性**：凡涉及择时、形态、大波动、状态机或事件实证研究，核查结果是否仅输出全市场无条件一阶混合均值而遗漏关键生态条件切片（市场气候 × 板块/行业或同伴聚类共振 × 标的辨识度/市值/角色分层）及可逐笔抽查的真实交割单/案例清单；除立项明确声明仅作 `unfiltered_baseline_only` 无过滤基线外，缺少上述生态切片或真实案例/交割单交付一律按 **P1 缺陷** 指出，并核查重底表计算与轻切片分析是否合理复用缓存避免盲目重跑。',
    ''
  ];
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

  const maxDiffBytes = Number.isFinite(options.maxDiffBytes) && options.maxDiffBytes > 0
    ? Math.floor(options.maxDiffBytes)
    : MAX_DIFF_PACKET_BYTES;
  const diffSections = options.rawDiffText !== undefined
    ? orderDiffSections(splitRawDiffIntoFileSections(String(options.rawDiffText)), diffInfo)
    : collectDiffSectionsForFiles(projectRoot, orderDiffSourceFiles(diffInfo));
  const { rawDiff, truncated, truncatedFiles, omittedFiles } = assembleBoundedDiffSections(diffSections, maxDiffBytes);

  const handoffCfg = { ...DEFAULT_HANDOFF, ...(projectPolicy.handoff || {}) };
  const handoffDir = resolveHandoffDir(projectPolicy, options.scope, projectRoot, options);
  const reviewsBucketDir = resolveHandoffBucketDir(handoffDir, 'reviews', nowMs, handoffCfg.date_folder || 'day');
  fs.mkdirSync(reviewsBucketDir, { recursive: true });
  const packetFile = path.join(reviewsBucketDir, `${formatLocalStamp(nowMs)}-review-diff-${diffInfo.diff_hash}.md`);

  const userGoal = options.goal || '（请核对用户原始要求与当前改动是否完全对齐）';
  const testSummary = options.testSummary || '（请审查者核查是否提供了真实运行测试/命令输出，缺失则指出）';
  const modePs1Path = resolveModeScriptPath(options);
  const recommended = chooseRecommendedReviewer({
    cfg,
    projectPolicy,
    diffInfo,
    modelName: options.modelName || '',
    projectRoot,
    codexExhausted: options.codexExhausted === true,
    codexPacing: options.codexPacing || null,
    agyPacing: options.agyPacing || null,
    agyModelPools: options.agyModelPools || null,
    preferredEngine: options.preferredEngine || null,
    modePs1Path,
    externalClaudeOptions: options.externalClaudeOptions || null
  });

  const isQuantProject = isQuantReviewProject(projectPolicy);
  const includeQuantChecklist = Boolean(diffInfo.is_quant_strategy_change || isQuantProject);
  const quantChecklistLines = buildQuantFormulaChecklistLines({
    isQuantStrategy: Boolean(diffInfo.is_quant_strategy_change),
    isQuantProject
  });

  const readBudgetRule = truncated
    ? (includeQuantChecklist
      ? '- **快审控耗原则**：优先直接依据下方「用户原始要求」「测试结果」和「真实源码 Diff」判定；仅对确实存疑的改动函数补读上下文（常规场景全轮读文件原则上 ≤5 次，**但对下方明确列出的被截断/未收入文件及核心公式定义函数，允许突破 5 次限制定向补读完整定义**，严禁无关全仓漫游、严禁重跑耗时测试）。'
      : '- **快审控耗原则**：优先直接依据下方「用户原始要求」「测试结果」和「真实源码 Diff」判定；仅对确实存疑的改动函数补读上下文（常规场景全轮读文件原则上 ≤5 次，**但对下方明确列出的被截断/未收入文件及核心逻辑函数，允许突破 5 次限制定向补读完整定义**，严禁无关全仓漫游、严禁重跑耗时测试）。')
    : (includeQuantChecklist
      ? '- **快审控耗原则**：优先直接依据下方「用户原始要求」「测试结果」和「真实源码 Diff」判定；对改动涉及的公式函数或存疑逻辑须补读完整函数上下文（全轮读文件原则上 ≤5 次，若核心公式跨越多文件允许定向补读其完整定义，严禁全仓漫游、严禁重跑耗时测试）。'
      : '- **快审控耗原则**：优先直接依据下方「用户原始要求」「测试结果」和「真实源码 Diff」判定；仅对确实存疑的改动函数补读上下文（全轮读文件原则上 ≤5 次，严禁全仓漫游、严禁重跑耗时测试）。');

  const reviewerInstructions = [
    '- 你是全新隔离的只读独立审查者，不继承写代码窗口的任何假设或辩解。',
    readBudgetRule,
    ...(includeQuantChecklist
      ? ['- **量化公式深度审校**：严禁仅做表面工程挑刺；必须逐行推导改动涉及的数学/金融公式并对照下方《公式与量化逻辑专项审校清单》逐项核验（含正反转化与反事实少数派路径），若 Diff 上下文不完整必须回读完整公式定义。']
      : []),
    '- 按严重程度（P0/P1/P2）输出精简分级缺陷清单（含精确路径与行号，无缺陷写 NO_DEFECTS_FOUND），通过 `send_message` 一次发回主代理后立即结束，不展开冗长复述。'
  ];

  const truncationNoticeLines = [];
  if (truncated) {
    const maxKb = Math.max(1, Math.round(maxDiffBytes / 1024));
    const focusNoun = includeQuantChecklist ? '核心逻辑与公式定义' : '核心逻辑与边界处理';
    const focusTargets = includeQuantChecklist ? '核心公式、策略计算、边界条件与风控函数' : '核心逻辑、状态机、边界条件与高风险函数';
    truncationNoticeLines.push('');
    truncationNoticeLines.push(`> **[截断告警] Diff 超过 ${maxKb} KiB 上限或存在超大单文件已按文件/行边界截断，请勿遗漏被截断部分的${focusNoun}。**`);
    if (truncatedFiles.length) {
      truncationNoticeLines.push(`> - **部分截断文件**：${truncatedFiles.map(f => `\`${f}\``).join('、')}`);
    }
    if (omittedFiles.length) {
      truncationNoticeLines.push(`> - **完全未收入 Diff 的文件**：${omittedFiles.map(f => `\`${f}\``).join('、')}`);
    }
    truncationNoticeLines.push(`> - **定向补读要求**：对上述被截断/未收入文件（尤其是${focusTargets}），**允许突破常规 5 次读文件限制直接读取工作区完整函数定义核对**，严禁因截断跳过审查。`);
  }

  const packetBody = [
    `# 零历史独立代码审查包（diff=${diffInfo.diff_hash}）`,
    '',
    '## 审查指令（面向独立审查者）',
    '',
    ...reviewerInstructions,
    '',
    ...quantChecklistLines,
    `## 生成信息`,
    `- **生成时间**：\`${new Date(nowMs).toISOString()}\``,
    `- **项目根**：\`${projectRoot}\``,
    `- **改动评级**：\`${diffInfo.is_quant_strategy_change ? 'quant-strategy/high-risk（量化策略编写）' : (diffInfo.is_complex ? 'complex/high-risk（复杂/高风险）' : 'significant（重要）')}\``,
    `- **推荐强模型审查通道**：${recommended}`,
    `- **源码变更文件（总计 ${diffInfo.source_files.length} 个、增删 ${diffInfo.source_changed_lines} 行；含新增业务源码 ${diffInfo.prod_source_files?.length ?? diffInfo.source_files.length} 个、新增 ${diffInfo.prod_added_lines ?? diffInfo.source_changed_lines} 行）**：`,
    ...diffInfo.source_files.map(f => {
      const tags = [];
      if (diffInfo.quant_strategy_hits?.includes(f)) tags.push('📈(量化策略)');
      if (diffInfo.high_risk_hits?.includes(f)) tags.push('⚠️(核心路径)');
      if (truncatedFiles.includes(f)) tags.push('✂️(Diff部分截断-须补读)');
      if (omittedFiles.includes(f)) tags.push('✂️(Diff未收入-须补读)');
      return `  - \`${f}\`${tags.length ? ' ' + tags.join(' ') : ''}`;
    }),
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
    ...truncationNoticeLines,
    ''
  ].join('\n');

  fs.writeFileSync(packetFile, packetBody, 'utf8');
  if (options.nowMs !== undefined) {
    try {
      const ts = new Date(nowMs);
      fs.utimesSync(packetFile, ts, ts);
    } catch {}
  }

  if (!options.skipMaintenance) {
    try {
      cleanupReviewPacketsForProject(handoffDir, handoffCfg, { nowMs, apply: true, protectFiles: [packetFile] });
      maybeAutoMaintainProjectHandoffs(handoffDir, handoffCfg, { nowMs, protectFiles: [packetFile] });
    } catch {}
  }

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
    is_complex: diffInfo.is_complex,
    is_quant_strategy_change: Boolean(diffInfo.is_quant_strategy_change),
    quant_formula_checklist_included: includeQuantChecklist,
    truncated,
    truncated_files: truncatedFiles,
    omitted_files: omittedFiles,
    source_files: diffInfo.source_files,
    prod_source_files: diffInfo.prod_source_files || [],
    source_changed_lines: diffInfo.source_changed_lines,
    added_lines: diffInfo.added_lines ?? diffInfo.source_changed_lines,
    deleted_lines: diffInfo.deleted_lines ?? 0,
    prod_added_lines: diffInfo.prod_added_lines ?? diffInfo.source_changed_lines,
    high_risk_hits: diffInfo.high_risk_hits,
    quant_strategy_hits: diffInfo.quant_strategy_hits || [],
    packet_file: packetFile,
    recommended_reviewer: recommended,
    marked_reviewed: marked
  };
}

module.exports = {
  defaultDiffReviewStatePath,
  loadDiffReviewState,
  isSourceFile,
  isTestFile,
  isQuantStrategySourceFile,
  isSubagentPayload,
  resolveGitTopLevel,
  isSameGitRepoOrWorktree,
  inspectWorkingTreeDiff,
  isQuantReviewProject,
  pickConfiguredReviewPool,
  evaluateReviewPoolEligibility,
  isHostModelWeakForComplexReview,
  pickQuotaPreferredEngine,
  chooseRecommendedReviewer,
  resolveEffectiveDiffReviewSetting,
  buildDiffReviewPromptGuidance,
  recordDiffReviewActivity,
  markDiffReviewed,
  evaluateDiffReviewStopGate,
  truncateUtf8AtLineBoundary,
  unquoteGitPath,
  splitRawDiffIntoFileSections,
  orderDiffSourceFiles,
  orderDiffSections,
  assembleBoundedDiffSections,
  buildQuantFormulaChecklistLines,
  buildReviewDiffPacket
};
