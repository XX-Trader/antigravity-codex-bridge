'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  isSourceFile,
  inspectWorkingTreeDiff,
  recordDiffReviewActivity,
  evaluateDiffReviewStopGate,
  buildReviewDiffPacket
} = require('../src/diff-review-guard.cjs');
const { postToolHook, stopHook } = require('../src/router.cjs');
const { saveAtomic } = require('../src/routing-policy.cjs');

const CONV_A = '55555555-5555-5555-5555-555555555555';
const BASE_NOW = 1780308000000;

function makeGitFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'diff-rev-'));
  const project = path.join(root, 'repo');
  const data = path.join(root, 'runtime');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const git = (...args) => {
    const r = spawnSync('git', ['-C', project, ...args], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(project, 'src', 'app.js'), 'const a = 1;\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'init');

  const transcriptPath = path.join(root, 'transcript.jsonl');
  const policyPath = path.join(data, 'routing-policy.json');
  saveAtomic(policyPath, {
    schema: 1,
    default_mode: 'agy',
    diff_review: {
      mode: 'auto',
      min_changed_lines: 40,
      min_changed_files: 3,
      max_pullbacks_per_diff: 1,
      prefer_reviewer: 'auto'
    }
  });
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'implement feature' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, content: '功能已完成。' })
  ].join('\n') + '\n', 'utf8');

  return { root, project, data, transcriptPath, policyPath, git };
}

test('isSourceFile filters docs, lockfiles, and temp artifacts', () => {
  assert.equal(isSourceFile('src/router.cjs'), true);
  assert.equal(isSourceFile('README.md'), false);
  assert.equal(isSourceFile('docs/notes.txt'), false);
  assert.equal(isSourceFile('package-lock.json'), false);
  assert.equal(isSourceFile('.tmp/scratch.js'), false);
});

test('Stop hook skips small or doc-only changes, pulls back once for significant source diff, and clears after independent review', t => {
  const { project, data, transcriptPath, policyPath } = makeGitFixture(t);
  const projects = [{ project, data }];

  // Doc-only write + small 3-line source change -> should NOT trigger
  fs.writeFileSync(path.join(project, 'README.md'), '# hello\n'.repeat(60), 'utf8');
  fs.writeFileSync(path.join(project, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\n', 'utf8');
  postToolHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    toolCall: { name: 'edit_file', args: { Path: path.join(project, 'src', 'app.js') } }
  }, projects, { policyPath, nowMs: BASE_NOW });

  const smallStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, nowMs: BASE_NOW + 1000 });
  assert.deepEqual(smallStop, {});

  // Now make a significant 50-line source change -> Stop hook should pull back once
  const bigLines = Array.from({ length: 50 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'app.js'), bigLines, 'utf8');
  const diffInfo = inspectWorkingTreeDiff(project);
  assert.equal(diffInfo.is_significant, true);
  assert.ok(diffInfo.source_changed_lines >= 45);

  const firstStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, nowMs: BASE_NOW + 2000 });
  assert.equal(firstStop.decision, 'continue');
  assert.match(firstStop.reason, /BRIDGE_DIFF_REVIEW_GUARD/);

  // Same diff_hash will NOT pull back a second time (max_pullbacks_per_diff = 1)
  const secondStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, nowMs: BASE_NOW + 3000 });
  assert.deepEqual(secondStop, {});

  // Modify source again -> new diff_hash, running review-diff WITHOUT --mark-reviewed must NOT clear gate
  fs.writeFileSync(path.join(project, 'src', 'app.js'), bigLines + 'const packetOnly = 1;\n', 'utf8');
  postToolHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'pwsh -NoProfile -File scripts/Mode.ps1 review-diff --project "' + project + '"' }
    }
  }, projects, { policyPath, nowMs: BASE_NOW + 3500 });
  const afterPacketOnlyStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, nowMs: BASE_NOW + 3600 });
  assert.equal(afterPacketOnlyStop.decision, 'continue');

  // Modify source again -> new diff_hash, then perform an independent inherit diff review -> cleared
  fs.writeFileSync(path.join(project, 'src', 'app.js'), bigLines + 'const extra = 99;\n', 'utf8');
  postToolHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'inherit', Role: 'Independent Diff Reviewer', Prompt: 'review diff' }
    }
  }, projects, { policyPath, nowMs: BASE_NOW + 4000 });

  const afterReviewStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, nowMs: BASE_NOW + 5000 });
  assert.deepEqual(afterReviewStop, {});
});

test('buildReviewDiffPacket produces clean diff packet and supports --mark-reviewed', t => {
  const { root, project, data, policyPath } = makeGitFixture(t);
  const bigLines = Array.from({ length: 45 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'new_module.js'), bigLines, 'utf8');

  const storageDir = path.join(root, 'handoffs');
  const pkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data },
    policyPath,
    storageDir,
    goal: '新增模块 x0..x44',
    testSummary: '单元测试全绿',
    conversationId: CONV_A,
    markReviewed: true,
    nowMs: BASE_NOW
  });
  assert.equal(pkt.ok, true);
  assert.equal(pkt.empty, false);
  assert.equal(pkt.is_significant, true);
  assert.equal(pkt.marked_reviewed, true);
  assert.equal(fs.existsSync(pkt.packet_file), true);
  const content = fs.readFileSync(pkt.packet_file, 'utf8');
  assert.match(content, /新增模块 x0\.\.x44/);
  assert.match(content, /new_module\.js/);

  // Since marked_reviewed=true, evaluateDiffReviewStopGate must pass cleanly
  const stateFile = path.join(path.dirname(policyPath), 'diff-review-state.json');
  recordDiffReviewActivity({
    conversationId: CONV_A,
    toolCall: { name: 'write_file', args: { Path: path.join(project, 'src', 'new_module.js') } }
  }, { project, data }, {}, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW });
  const stopRes = evaluateDiffReviewStopGate({
    conversationId: CONV_A,
    terminationReason: 'NO_TOOL_CALL'
  }, [{ project, data }], { diff_review: { mode: 'auto' } }, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW + 1000 });
  assert.deepEqual(stopRes, {});
});
