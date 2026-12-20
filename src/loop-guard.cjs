'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DEFAULT_LOOP_LIMITS = Object.freeze({
  max_stalled_failures: 3,
  max_total_failures: 6,
  max_no_progress: 3
});

// Hidden/tool-managed noise directories at any depth (never matches legit src/cache or app/target).
const ANY_LEVEL_NOISE_DIR_RE = /(?:^|\/)(?:\.git|node_modules|\.tmp|\.cache|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.venv|venv|\.next|\.nuxt|\.turbo|coverage)(?:\/|$)/i;
// Conventional build/log output directories only at repository top level.
const TOP_LEVEL_NOISE_DIR_RE = /^(?:dist|build|target|tmp|logs|out)(?:\/|$)/i;
const PACKAGE_LOCK_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|uv\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|flake\.lock|bun\.lock|bun\.lockb|Podfile\.lock|Pipfile\.lock)$/i;
const NOISE_EXT_RE = /\.(?:log|tmp|bak|swp|swo|pid|lock)$/i;
const MAX_HASHED_DIRTY_FILES = 512;
const MAX_FULL_HASH_BYTES = 2 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_SUBMODULE_DEPTH = 2;
const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

function isSubstantiveWorktreeFile(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || !normalized.trim()) return false;
  if (ANY_LEVEL_NOISE_DIR_RE.test(normalized)) return false;
  if (TOP_LEVEL_NOISE_DIR_RE.test(normalized)) return false;
  if (PACKAGE_LOCK_FILE_RE.test(normalized)) return true;
  if (NOISE_EXT_RE.test(normalized)) return false;
  return true;
}

function runGitSafe(cwd, args, options = {}) {
  try {
    const res = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      ...(options.input !== undefined ? { input: options.input } : {})
    });
    return {
      ok: !res.error && res.status === 0,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      errorCode: res.error?.code || null
    };
  } catch {
    return { ok: false, stdout: '', errorCode: 'EXCEPTION' };
  }
}

function hashFileContent(absPath, depth = 0) {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      return `link:${fs.readlinkSync(absPath)}`;
    }
    if (stat.isDirectory()) {
      // Handle dirty git submodules or nested repos using the same content-based fingerprint logic.
      if (depth < MAX_SUBMODULE_DEPTH) {
        const subInside = runGitSafe(absPath, ['rev-parse', '--is-inside-work-tree']);
        if (subInside.ok && subInside.stdout.trim() === 'true') {
          const subFp = captureGitTreeFingerprint(absPath, depth + 1);
          if (subFp) return `dir${subFp}`;
        }
      }
      return 'dir';
    }
    if (!stat.isFile()) return null;
    const hash = crypto.createHash('sha256');
    hash.update(`size:${stat.size}\n`);
    const fd = fs.openSync(absPath, 'r');
    try {
      if (stat.size <= MAX_FULL_HASH_BYTES) {
        const buf = Buffer.allocUnsafe(Math.min(stat.size || 1, HASH_CHUNK_BYTES));
        let offset = 0;
        while (offset < stat.size) {
          const toRead = Math.min(buf.length, stat.size - offset);
          const n = fs.readSync(fd, buf, 0, toRead, offset);
          if (n <= 0) break;
          hash.update(buf.subarray(0, n));
          offset += n;
        }
      } else {
        // Large files (>2MB): head + middle + tail 64KB samples to avoid OOM while catching edits.
        const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
        const positions = [0, Math.floor((stat.size - HASH_CHUNK_BYTES) / 2), stat.size - HASH_CHUNK_BYTES];
        for (const pos of positions) {
          const n = fs.readSync(fd, buf, 0, HASH_CHUNK_BYTES, pos);
          hash.update(Buffer.from(`\n@${pos}:\n`));
          if (n > 0) hash.update(buf.subarray(0, n));
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

// Parse `git status --porcelain -z -uall` output (NUL-delimited, unescaped, leading/trailing spaces preserved).
// Ignores staging bits (XY) so pure `git add`/`git reset` never mints a fake new fingerprint.
function parsePorcelainZ(stdout) {
  const dirtyPaths = new Set();
  const tokens = String(stdout || '').split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const primary = entry.slice(3).replace(/\\/g, '/');
    if (isSubstantiveWorktreeFile(primary)) dirtyPaths.add(primary);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const secondary = (tokens[i + 1] || '').replace(/\\/g, '/');
      i += 1;
      if (isSubstantiveWorktreeFile(secondary)) dirtyPaths.add(secondary);
    }
  }
  return [...dirtyPaths].sort();
}

// Removes pure index-only entries (e.g., `git rm --cached` or `MM` where disk file matches HEAD blob)
// so zero-byte working-tree manipulations match the clean HEAD^{tree} fingerprint.
function filterIndexOnlyNoOps(repoRoot, dirtyPaths) {
  if (!dirtyPaths.length) return dirtyPaths;
  const candidates = [];
  for (const rel of dirtyPaths.slice(0, MAX_HASHED_DIRTY_FILES)) {
    if (/[\r\n]/.test(rel)) continue;
    try {
      const st = fs.lstatSync(path.join(repoRoot, rel));
      if (st.isFile() && st.size <= MAX_FULL_HASH_BYTES) candidates.push(rel);
    } catch {}
  }
  if (!candidates.length) return dirtyPaths;

  const headBlobs = new Map();
  for (let i = 0; i < candidates.length; i += 64) {
    const batch = candidates.slice(i, i + 64);
    const lsRes = runGitSafe(repoRoot, ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', ...batch]);
    if (!lsRes.ok) return dirtyPaths;
    for (const rec of lsRes.stdout.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const meta = rec.slice(0, tab).split(' ');
      const rel = rec.slice(tab + 1).replace(/\\/g, '/');
      if (meta.length === 3 && (meta[0] === '100644' || meta[0] === '100755') && meta[1] === 'blob') {
        headBlobs.set(rel, meta[2]);
      }
    }
  }

  const checkPaths = candidates.filter(rel => headBlobs.has(rel));
  if (!checkPaths.length) return dirtyPaths;

  const hashRes = runGitSafe(repoRoot, ['hash-object', '--stdin-paths'], { input: checkPaths.join('\n') + '\n' });
  if (!hashRes.ok) return dirtyPaths;
  const oids = hashRes.stdout.trim().split(/\r?\n/);
  if (oids.length !== checkPaths.length) return dirtyPaths;

  const unchangedInWorktree = new Set();
  for (let i = 0; i < checkPaths.length; i += 1) {
    if (oids[i].trim() === headBlobs.get(checkPaths[i])) {
      unchangedInWorktree.add(checkPaths[i]);
    }
  }
  if (!unchangedInWorktree.size) return dirtyPaths;
  return dirtyPaths.filter(rel => !unchangedInWorktree.has(rel));
}

function captureGitTreeFingerprint(repoRoot, depth = 0) {
  const treeRes = runGitSafe(repoRoot, ['rev-parse', 'HEAD^{tree}']);
  const treeSha = treeRes.ok ? treeRes.stdout.trim() : 'UNBORN';
  const statusRes = runGitSafe(repoRoot, ['status', '--porcelain', '-z', '-uall']);
  if (!statusRes.ok) return null;

  let dirtyPaths = parsePorcelainZ(statusRes.stdout);
  if (treeRes.ok && dirtyPaths.length) {
    dirtyPaths = filterIndexOnlyNoOps(repoRoot, dirtyPaths);
  }

  const hash = crypto.createHash('sha256');
  hash.update(`tree:${treeSha}\n`);
  if (!dirtyPaths.length) {
    return `git:${hash.digest('hex').slice(0, 16)}`;
  }

  // Always hash the complete sorted path list (even beyond MAX_HASHED_DIRTY_FILES),
  // and hash actual disk content for every path up to the cap, independent of git index staging state.
  hash.update(`paths:${dirtyPaths.join('\0')}\n`);
  const toHash = dirtyPaths.slice(0, MAX_HASHED_DIRTY_FILES);
  for (const rel of toHash) {
    const digest = hashFileContent(path.join(repoRoot, rel), depth);
    hash.update(`file:${rel}\0${digest ?? 'deleted'}\n`);
  }

  return `git:${hash.digest('hex').slice(0, 16)}`;
}

function hashChangedFilesFallback(cwd, changedFiles) {
  if (!cwd || !Array.isArray(changedFiles) || !changedFiles.length) return null;
  const resolvedRoot = path.resolve(cwd);
  const byKey = new Map();
  for (const p of changedFiles) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(resolvedRoot, p);
    const rel = path.relative(resolvedRoot, abs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) continue;
    if (!isSubstantiveWorktreeFile(rel)) continue;
    const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
    if (!byKey.has(key)) byKey.set(key, rel);
  }
  const entries = [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, MAX_HASHED_DIRTY_FILES);
  if (!entries.length) return null;
  const hash = crypto.createHash('sha256');
  for (const [key, rel] of entries) {
    const abs = path.join(resolvedRoot, rel);
    const digest = hashFileContent(abs, 0);
    hash.update(`${key}:${digest ?? 'deleted'}\n`);
  }
  return `files:${hash.digest('hex').slice(0, 16)}`;
}

// Captures a deterministic snapshot of substantive workspace code state (excluding transient logs/tmp).
// Always resolves git toplevel so subdirectory cwds hash accurate paths; ignores pure index staging flips.
// Returns null (fail-closed) when inside a git repo whose status cannot be read or outside git without file changes.
function captureWorkspaceFingerprint(cwd, changedFiles = null) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const inside = runGitSafe(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return hashChangedFilesFallback(cwd, changedFiles);
  }

  const topRes = runGitSafe(cwd, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok || !topRes.stdout.trim()) return null;
  return captureGitTreeFingerprint(topRes.stdout.trim(), 0);
}

function isLoopFailure(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.configuration_error?.kind === 'model_configuration') return false;
  if (job.execution_block) return false;
  if (job.status === 'cancelled' || job.prior_status === 'cancelled') return false;
  const needsEvidence = job.handoff?.kind === 'review_needs_evidence'
    || job.prior_handoff?.kind === 'review_needs_evidence'
    || job.status === 'review_needs_evidence'
    || job.prior_status === 'review_needs_evidence';
  if (needsEvidence) return false;
  const rejected = job.handoff?.kind === 'review_revise'
    || job.prior_handoff?.kind === 'review_revise'
    || job.status === 'review_revise'
    || job.prior_status === 'review_revise';
  return Boolean(
    job.repair_round_failed ||
    rejected ||
    ['failed', 'timed_out'].includes(job.status) ||
    ['failed', 'timed_out'].includes(job.prior_status) ||
    job.execution_report?.outcome === 'failed'
  );
}

// Extracts the genuine underlying failure reason without letting synthetic no_progress reports,
// skip_review/approved plan_review notes, or overwritten human_takeover handoffs shadow real errors.
function extractFailureReason(job) {
  if (!job || typeof job !== 'object') return '';
  if (job.execution_report?.outcome === 'failed' && typeof job.execution_report.reason === 'string' && job.execution_report.reason.trim()) {
    return job.execution_report.reason;
  }
  if (['revise_required', 'needs_evidence'].includes(job.plan_review?.status) && typeof job.plan_review.reason === 'string' && job.plan_review.reason.trim()) {
    return job.plan_review.reason;
  }
  const effectiveHandoff = job.handoff?.blocker_type === 'human_takeover' ? job.prior_handoff : job.handoff;
  if (typeof effectiveHandoff?.reason === 'string' && effectiveHandoff.reason.trim()) {
    return effectiveHandoff.reason;
  }
  if (typeof effectiveHandoff?.text === 'string' && effectiveHandoff.text.trim()) {
    return effectiveHandoff.text;
  }
  if (typeof job.error === 'string' && job.error.trim()) {
    return job.error;
  }
  return '';
}

// Normalizes volatile tokens (timestamps, hex IDs, line numbers, durations, PIDs) so genuine
// same-cause retries share a signature while distinct bugs produce distinct signatures.
function failureCauseSignature(job) {
  const raw = extractFailureReason(job);
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = raw
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/g, '<ts>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{8,}(?:-[0-9a-f]{4,}){0,4}\b/g, '<hex>')
    .replace(/\bpid[=:\s]+\d+\b/g, 'pid=<num>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|bytes?|kb|mb|gb)\b/g, '<num>')
    .replace(/\d+(?:\.\d+)?\s*(?:毫秒|秒|字节|轮|次)/g, '<num>')
    .replace(/(?::\d+(?::\d+)?|\bline\s+\d+\b|第\s*\d+\s*行)/g, '<line>')
    .replace(/[^\p{L}\p{N}<>]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const keyText = cleaned.length <= 240
    ? cleaned
    : `${cleaned.slice(0, 140)}|${cleaned.slice(-100)}`;
  return crypto.createHash('sha256').update(keyText, 'utf8').digest('hex').slice(0, 16);
}

// Saved jobs are the ledger: restarting a host or changing a proposal cannot reset it.
function executionReport(text, items) {
  const marker = '\n[CODEX_EXECUTION_REPORT]';
  const at = text.lastIndexOf(marker);
  let report;
  try { report = JSON.parse(text.slice(at + marker.length).trim()); } catch { return { outcome: 'no_progress', reason: '缺少可核验的本轮执行报告' }; }
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      ['evidence_item_ids', 'evidence_commands', 'evidence_outputs'].some(key => report[key] !== undefined && !Array.isArray(report[key]))) {
    return { outcome: 'no_progress', reason: '执行报告结构无效' };
  }
  const ids = Array.isArray(report.evidence_item_ids) ? report.evidence_item_ids : [];
  const commands = Array.isArray(report.evidence_commands) ? report.evidence_commands : [];
  const outputs = Array.isArray(report.evidence_outputs) ? report.evidence_outputs : [];
  const matchesCommand = command => [...items].filter(([, value]) => typeof command === 'string' && command.trim() && command === (value.command ?? value));
  const matchesOutput = output => [...items].filter(([, value]) => typeof output === 'string' && output.trim().length >= 16 && value.output?.includes(output));
  const matched = [...commands.flatMap(c => matchesCommand(c).map(([id]) => id)), ...outputs.flatMap(o => matchesOutput(o).map(([id]) => id))];
  const evidence = [...new Set([...ids, ...matched])];
  if (at < 0 || !['accepted', 'progress', 'failed', 'no_progress'].includes(report.outcome) ||
      !evidence.length || ids.some(id => typeof id !== 'string' || !items.has(id) || items.get(id)?.explicit === false) || commands.some(c => !matchesCommand(c).length) || outputs.some(o => !matchesOutput(o).length) ||
      typeof report.reason !== 'string' || !report.reason.trim() ||
      !Array.isArray(report.remaining_checks) || report.remaining_checks.some(v => typeof v !== 'string') ||
      (report.outcome === 'accepted' && report.remaining_checks.length)) {
    return { outcome: 'no_progress', reason: '执行报告缺失、证据未对应本轮成功工具记录，或验收仍有缺项' };
  }
  return { outcome: report.outcome, reason: report.reason.slice(0, 4000), evidence_item_ids: evidence, remaining_checks: report.remaining_checks };
}

function loopState(jobs, options = {}) {
  const maxStalled = Number.isInteger(options.max_stalled_failures) && options.max_stalled_failures > 0
    ? options.max_stalled_failures
    : DEFAULT_LOOP_LIMITS.max_stalled_failures;
  const maxTotal = Number.isInteger(options.max_total_failures) && options.max_total_failures >= maxStalled
    ? options.max_total_failures
    : Math.max(maxStalled, DEFAULT_LOOP_LIMITS.max_total_failures);
  const maxNoProgress = Number.isInteger(options.max_no_progress) && options.max_no_progress > 0
    ? options.max_no_progress
    : DEFAULT_LOOP_LIMITS.max_no_progress;

  let failures = 0, stalledFailures = 0, noProgress = 0, since = null, last = null;
  let lastStallKind = null;
  let seenCauses = new Set();
  let seenFingerprints = new Set();

  const resetAll = () => {
    failures = 0;
    stalledFailures = 0;
    noProgress = 0;
    since = null;
    last = null;
    lastStallKind = null;
    seenCauses = new Set();
    seenFingerprints = new Set();
  };

  for (const job of [...jobs].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.job_id.localeCompare(b.job_id))) {
    if (job.loop_reset?.human_reply_job_id === job.job_id && job.plan_decision && job.request_context?.followups?.some(f => f.job_id === job.job_id && f.text?.trim())) {
      resetAll();
    }
    if (job.configuration_error?.kind === 'model_configuration') continue;
    if (job.handoff?.blocker_type === 'human_takeover' && !job.repair_round_failed && !job.execution_report) continue;
    if (job.status === 'completed' && job.execution_report?.evidence_item_ids?.length && (job.execution_report.outcome === 'progress' || (job.execution_report.outcome === 'accepted' && job.verification_state === 'accepted_with_evidence'))) {
      resetAll();
      continue;
    }
    const failed = isLoopFailure(job);
    if (failed) {
      failures++;
      noProgress = 0;
      since ||= job.created_at;
      last = job;
      const causeSig = failureCauseSignature(job);
      const fp = typeof job.workspace_fingerprint === 'string' && job.workspace_fingerprint.trim()
        ? job.workspace_fingerprint.trim()
        : null;
      if (failures === 1) {
        stalledFailures = 1;
        lastStallKind = null;
      } else {
        const isNewCause = Boolean(causeSig && !seenCauses.has(causeSig));
        const isNewCode = Boolean(fp && !seenFingerprints.has(fp));
        if (isNewCause && isNewCode) {
          // Verified distinct defect after substantive code change: reset stalled streak to 1
          // while still advancing total failure budget against whack-a-mole / nitpick loops.
          stalledFailures = 1;
          lastStallKind = null;
        } else {
          stalledFailures++;
          lastStallKind = !isNewCause ? 'same_cause' : 'no_code_change';
        }
      }
      if (causeSig) seenCauses.add(causeSig);
      if (fp) seenFingerprints.add(fp);
    } else if (job.execution_report) {
      // A review pass or an unexecuted plan is never progress. Legacy execution rounds
      // without reports are unknown; new workers explicitly save no_progress for completed rounds.
      if (job.execution_report.outcome === 'no_progress') {
        noProgress++;
        since ||= job.created_at;
        last = job;
      }
    }
  }

  const stalledTripped = stalledFailures >= maxStalled;
  const totalTripped = failures >= maxTotal;
  const noProgressTripped = noProgress >= maxNoProgress;
  const trigger = (stalledTripped || totalTripped) ? 'failed_rounds' : noProgressTripped ? 'no_progress' : null;
  const trigger_detail = stalledTripped
    ? (lastStallKind || 'stalled_failures')
    : totalTripped
      ? 'total_failures_cap'
      : noProgressTripped
        ? 'no_progress'
        : null;

  const lastReason = extractFailureReason(last) || last?.execution_report?.reason || null;

  return {
    failures,
    stalled_failures: stalledFailures,
    max_stalled_failures: maxStalled,
    max_total_failures: maxTotal,
    max_no_progress: maxNoProgress,
    consecutive_no_progress: noProgress,
    since,
    trigger,
    trigger_detail,
    last_job_id: last?.job_id || null,
    last_reason: lastReason
  };
}

function takeover(state) {
  const maxTotal = state.max_total_failures ?? DEFAULT_LOOP_LIMITS.max_total_failures;
  const stalled = state.stalled_failures ?? state.failures;
  let reason;
  let fact;
  if (state.trigger_detail === 'total_failures_cap') {
    reason = `同一未完成事项自上次可核验进展后累计失败 ${state.failures} 轮（虽有代码变更与不同问题点，但已达总上限 ${maxTotal} 轮），连续无可核验进展 ${state.consecutive_no_progress} 轮，已停止自动修订和执行。`;
    fact = `自上次可核验进展后累计失败 ${state.failures} 轮（已达总上限 ${maxTotal} 轮），连续无可核验进展 ${state.consecutive_no_progress} 轮`;
  } else if (state.trigger_detail === 'no_progress' || state.trigger === 'no_progress') {
    reason = `同一未完成事项连续无可核验进展 ${state.consecutive_no_progress} 轮（自上次可核验进展后失败 ${state.failures} 轮），已停止自动修订和执行。`;
    fact = `连续无可核验进展 ${state.consecutive_no_progress} 轮，自上次可核验进展后失败 ${state.failures} 轮`;
  } else {
    const stallNote = state.trigger_detail === 'same_cause'
      ? `同因重复失败 ${stalled} 轮`
      : state.trigger_detail === 'no_code_change'
        ? `无实质代码变更连续失败 ${stalled} 轮`
        : `同因或无实质代码推进停滞 ${stalled} 轮`;
    reason = `同一未完成事项自上次可核验进展后失败 ${state.failures} 轮（${stallNote}），连续无可核验进展 ${state.consecutive_no_progress} 轮，已停止自动修订和执行。`;
    fact = `自上次可核验进展后失败 ${state.failures} 轮（${stallNote}），连续无可核验进展 ${state.consecutive_no_progress} 轮`;
  }
  return { kind: 'needs_input', blocker_type: 'human_takeover', requires_user_decision: true,
    reason,
    known_facts: [fact],
    reported_cause: state.last_reason || '现有记录不足以确认失败根因',
    unknowns: ['为何反复失败或没有实质进展？需要补充哪些证据才能确定根因？'],
    diagnostic_questions: ['现在失败的原因是什么？哪些已证实、哪些仍是假设？', '如何解决最合适？建议有什么证据、影响和未完成项？'],
    question: '自动重试已暂停。说明失败原因、证据和解决建议后，请你决定：按建议继续、先补诊断，还是暂停交人工处理？',
    options: ['按已核实原因修改方案后继续，保留原验收条件', '先做只读诊断补齐根因证据', '暂停，交人工处理'],
    recommendation: '先核对最近失败证据，给出最合适的解决方案；不得自动选择。' };
}

module.exports = {
  DEFAULT_LOOP_LIMITS,
  isSubstantiveWorktreeFile,
  isLoopFailure,
  extractFailureReason,
  captureWorkspaceFingerprint,
  failureCauseSignature,
  executionReport,
  loopState,
  takeover
};
