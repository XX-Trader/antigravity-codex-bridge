'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loopState, executionReport, takeover, captureWorkspaceFingerprint, failureCauseSignature, isLoopFailure, isSubstantiveWorktreeFile } = require('../src/loop-guard.cjs');
const { worker, save, Broker, reviewVersion, recordEvidence, recordBackgroundEvidence, restoreExecutionEvidence } = require('../src/server.cjs');
const row = (n, fields = {}) => ({ job_id: n.toString(16).padStart(24, '0'), created_at: new Date(n * 1000).toISOString(), status: 'completed', ...fields });
const rejected = n => row(n, { status: 'review_revise', handoff: { kind: 'review_revise', reason: '真实接口与方案不符' } });

test('verified progress resets previous failures; unsupported claims do not', () => {
  const rows = [rejected(1), row(2, { plan_review: { status: 'approved' }, execution_report: { outcome: 'progress' } }), rejected(3), rejected(4)];
  assert.equal(loopState(rows).failures, 3);
  assert.equal(loopState(JSON.parse(JSON.stringify(rows))).trigger, 'failed_rounds');
  const verified = [rejected(1), rejected(2), row(3, { execution_report: { outcome: 'progress', evidence_item_ids: ['a'] } }), rejected(4), rejected(5)];
  assert.equal(loopState(verified).failures, 2);
  assert.equal(loopState(verified).trigger, null);
  assert.equal(loopState([rejected(1), row(2, { status: 'review_needs_evidence', repair_round_failed: true }), rejected(3)]).failures, 2);
  assert.match(takeover(loopState(rows)).diagnostic_questions.join(" "), /原因是什么.*如何解决最合适/);
  assert.equal(loopState([...rows, row(5, { execution_report: { outcome: 'accepted', evidence_item_ids: ['a'] } })]).failures, 3, 'Bare accepted claim cannot reset');
  assert.equal(loopState([...rows, row(5, { execution_report: { outcome: 'accepted', evidence_item_ids: ['a'] }, verification_state: 'accepted_with_evidence' })]).failures, 0);
});

test('three execution rounds without evidence stop; review approval neither resets nor counts as progress', () => {
  const a = row(1, { execution_report: { outcome: 'no_progress' } }), b = row(3, { execution_report: { outcome: 'no_progress' } });
  assert.equal(loopState([a, row(2, { plan_review: { status: 'approved' } }), b]).trigger, null);
  assert.equal(loopState([a, row(2, { execution_report: { outcome: 'progress' } }), b, row(4, { execution_report: { outcome: 'no_progress' } })]).trigger, 'no_progress');
});

test('model configuration errors neither add business failures nor erase earlier progress and failures', () => {
  const prior = [rejected(1), row(2, { execution_report: { outcome: 'no_progress' } })];
  const bad = row(3, { status: 'failed', configuration_error: { kind: 'model_configuration' }, repair_round_failed: true, execution_report: { outcome: 'no_progress' } });
  assert.deepEqual(loopState([...prior, bad]), loopState(prior));
});

test('reports require exact successful execution evidence and all acceptance items', () => {
  const items = new Map([['actual1', 'pwsh verify.ps1']]);
  const report = fields => executionReport('结果\n[CODEX_EXECUTION_REPORT]\n' + JSON.stringify({ outcome: 'accepted', reason: '已回读全部目标', evidence_commands: ['pwsh verify.ps1'], remaining_checks: [], ...fields }), items);
  assert.deepEqual(report({}).evidence_item_ids, ['actual1']);
  for (const fields of [{ evidence_item_ids: ['invented'] }, { evidence_commands: ['another command'] }, { remaining_checks: ['真机验证'] }]) assert.equal(report(fields).outcome, 'no_progress');
  assert.equal(executionReport('仅声称完成', items).outcome, 'no_progress');
  for (const raw of ['null', '[]', '7', '{"evidence_commands":{}}']) assert.equal(executionReport('结果\n[CODEX_EXECUTION_REPORT]\n' + raw, items).outcome, 'no_progress');
  assert.equal(executionReport('结果\n[CODEX_EXECUTION_REPORT]\n' + JSON.stringify({ outcome: 'progress', reason: '取得了新的定位证据', evidence_outputs: ['真实命令输出：验收回读成功且参数一致'], remaining_checks: ['真机测试'] }), new Map([['actual2', { output: '真实命令输出：验收回读成功且参数一致', command: 'probe' }]])).outcome, 'progress');
});

test('evidence preserves repeated IDs across attempts and admits only successful background output', async t => {
  const items = new Map();
  recordEvidence(items, 1, { id: 'item_0', type: 'command_execution', exit_code: 0, aggregated_output: 'first attempt actual verified output' });
  recordEvidence(items, 2, { id: 'item_0', type: 'command_execution', exit_code: 0, aggregated_output: 'second attempt actual verified output' }, true);
  recordBackgroundEvidence(items, { id: 'good', exit_code: 0, output_tail: 'background actual verified output' });
  recordBackgroundEvidence(items, { id: 'bad', exit_code: 1, output_tail: 'failed background output must not match' });
  recordBackgroundEvidence(items, { id: 'unknown', exit_code: null, output_tail: 'unknown background output must not match' });
  const report = fields => executionReport('x\n[CODEX_EXECUTION_REPORT]\n' + JSON.stringify({ outcome: 'progress', reason: 'verified', remaining_checks: [], ...fields }), items);
  assert.equal(report({ evidence_outputs: ['first attempt actual verified output', 'background actual verified output'] }).outcome, 'progress');
  assert.equal(report({ evidence_item_ids: ['item_0'] }).outcome, 'progress');
  assert.equal(report({ evidence_item_ids: ['bg:good'] }).outcome, 'no_progress');
  assert.equal(report({ evidence_outputs: ['failed background output must not match'] }).outcome, 'no_progress');
  assert.equal(report({ evidence_outputs: ['unknown background output must not match'] }).outcome, 'no_progress');
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'restore-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'job.json'); fs.writeFileSync(file, '{}');
  const event = (type, extra = {}) => JSON.stringify({ type, ...extra });
  fs.writeFileSync(path.join(root, 'events.jsonl'), [event('bridge.attempt', { stage: 'review', attempt: 1 }), event('item.completed', { item: { id: 'item_0', type: 'command_execution', exit_code: 0, aggregated_output: 'review secret evidence never allowed' } }), event('bridge.attempt', { stage: 'execute', attempt: 1 }), event('item.completed', { item: { id: 'item_0', type: 'command_execution', exit_code: 0, aggregated_output: 'restored execution output evidence' } })].join('\n'));
  const restored = new Map(); await restoreExecutionEvidence(file, restored);
  const make = output => executionReport('x\n[CODEX_EXECUTION_REPORT]\n' + JSON.stringify({ outcome: 'progress', reason: 'verified', remaining_checks: [], evidence_outputs: [output] }), restored);
  assert.equal(make('restored execution output evidence').outcome, 'progress');
  assert.equal(make('review secret evidence never allowed').outcome, 'no_progress');
});

test('human reset needs exact decision and appended real reply; policy denials never become repair failures', () => {
  const rows = [rejected(1), rejected(2), rejected(3)];
  const reset = row(4, { loop_reset: { human_reply_job_id: row(4).job_id }, plan_decision: { refusal_job_id: row(3).job_id } });
  assert.equal(loopState([...rows, reset]).failures, 3);
  reset.request_context = { followups: [{ job_id: reset.job_id, text: '先做只读诊断' }] };
  assert.equal(loopState([...rows, reset]).failures, 0);
  assert.equal(loopState([row(1, { status: 'execution_blocked', execution_block: { reason: 'policy' } })]).failures, 0);
});

test('fresh worker holds legacy admissions before any CLI and preserves accumulated history', async t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'loop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = { project: root, data: root, pwsh: path.join(root, 'must-never-launch.exe') };
  const broker = new Broker(settings), topic = row(1).job_id;
  for (const job of [rejected(1), rejected(2), rejected(3), row(4, { status: 'queued', timeout_seconds: 30 })]) {
    const file = broker.jobPath(job.job_id); fs.mkdirSync(path.dirname(file), { recursive: true });
    save(file, { ...job, cwd: root, settings, topic_id: topic });
  }
  await worker(broker.jobPath(row(4).job_id));
  const held = broker.get(row(4).job_id);
  assert.equal(held.status, 'needs_input'); assert.equal(held.handoff.blocker_type, 'human_takeover');
  assert.equal(held.child_pid, undefined); assert.equal(held.loop_guard.failures, 3);
  assert.match(broker.receipt(held.job_id).final_response, /原因是什么/);
});

test('worker converts the third failure or second empty execution into a human question and resumes only after the reply', async t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'rounds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'fake.ps1');
  fs.writeFileSync(entry, `$argv=@($args)
$prompt=$input -join "\n"
$oi=[Array]::IndexOf($argv,'-o')
$text=if($prompt.Contains('FAIL_ROUND')){'[CODEX_REVIEW_REVISE]'+[Environment]::NewLine+'{"decision_scope":"technical","reason":"实际接口核查失败，需要修订"}'}else{'本轮未实施，仅列出计划。'}
[IO.File]::WriteAllText($argv[$oi+1],$text,[Text.UTF8Encoding]::new($false))
'{"type":"turn.completed"}'
`, 'utf8');
  const settings = { project: root, data: root, entry, pwsh: process.env.CODEX_EXECUTOR_PWSH };
  const broker = new Broker(settings);
  let seq = 10;
  const run = async (topic, prompt, fields = {}) => {
    const job = { ...row(seq++), status: 'queued', created_at: new Date(Date.now() + seq).toISOString(), topic_id: topic,
      cwd: root, sandbox: 'danger-full-access', stage: 'execute', timeout_seconds: 30, settings, thread_id: '11111111-1111-1111-1111-111111111111', resumed_session: true,
      prompt, request_context: { original_text: '完成原验收，不能降低标准', followups: [] }, ...fields };
    // Give unrelated topics different native sessions too.
    job.thread_id = topic + '-session';
    job.plan_review = { status: 'approved', plan_sha256: reviewVersion(job), allowed_scope: ['fixture'], evidence: ['fixture'] };
    const file = broker.jobPath(job.job_id); fs.mkdirSync(path.dirname(file)); save(file, job);
    fs.mkdirSync(broker.lock, { recursive: true }); save(path.join(broker.lock, job.job_id + '.json'), { job_id: job.job_id, worker_pid: process.pid });
    const executing = worker(file), receipt = await broker.wait(job.job_id);
    assert.equal(broker.lockOwner(), null, 'A terminal receipt must not retain its active lease');
    await executing;
    const final = broker.get(job.job_id);
    assert.equal(receipt.status, final.status, 'The first terminal receipt must already contain the complete takeover decision');
    assert.deepEqual(receipt.loop_guard, final.loop_guard);
    return final;
  };
  const topic = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  assert.equal((await run(topic, 'FAIL_ROUND')).status, 'review_revise');
  assert.equal((await run(topic, 'FAIL_ROUND')).status, 'review_revise');
  const third = await run(topic, 'FAIL_ROUND');
  assert.equal(third.status, 'needs_input'); assert.equal(third.loop_guard.failures, 3);
  assert.match(broker.receipt(third.job_id).final_response, /原因是什么/);
  const blocked = await run(topic, '换个方案，直接继续');
  assert.equal(blocked.status, 'needs_input'); assert.equal(blocked.child_pid, undefined);
  const replyId = row(seq).job_id;
  const resumed = await run(topic, '先诊断', { plan_decision: { refusal_job_id: third.job_id }, request_context: { original_text: '完成原验收，不能降低标准', followups: [{ job_id: replyId, text: '先只读诊断原因，保留原标准' }] } });
  assert.equal(resumed.loop_guard.failures, 0); assert.ok(resumed.child_pid);
  const emptyTopic = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  assert.equal((await run(emptyTopic, '空执行')).status, 'completed');
  assert.equal((await run(emptyTopic, '空执行')).status, 'completed');
  const empty = await run(emptyTopic, '空执行');
  assert.equal(empty.status, 'needs_input'); assert.equal(empty.loop_guard.consecutive_no_progress, 3);
});

test('dual-threshold loop guard allows converging distinct fixes with code changes up to total cap 6 while still stopping stalled loops at 3', () => {
  const rev = (n, reason, fp = undefined) => row(n, {
    status: 'review_revise',
    handoff: { kind: 'review_revise', reason },
    ...(fp !== undefined ? { workspace_fingerprint: fp } : {})
  });

  // 1. Converging distinct defects across distinct workspace snapshots do not trip at 3..5, and trip at total cap 6.
  const converging = [
    rev(1, '单子进程 PID 相加导致误杀风险', 'git:1111111111111111'),
    rev(2, '未改用同一内核句柄原子停机且查询失败被误判', 'git:2222222222222222'),
    rev(3, '句柄身份比对创建时间保留 5 毫秒容差', 'git:3333333333333333'),
    rev(4, '异常退出分支缺少锁文件释放保护', 'git:4444444444444444'),
    rev(5, '跨盘符工作树路径大小写归一化遗漏', 'git:5555555555555555')
  ];
  const st3 = loopState(converging.slice(0, 3));
  assert.equal(st3.failures, 3);
  assert.equal(st3.stalled_failures, 1);
  assert.equal(st3.trigger, null);

  const st5 = loopState(converging);
  assert.equal(st5.failures, 5);
  assert.equal(st5.stalled_failures, 1);
  assert.equal(st5.trigger, null);

  const st6 = loopState([...converging, rev(6, '高并发重启恢复存在句柄竞态', 'git:6666666666666666')]);
  assert.equal(st6.failures, 6);
  assert.equal(st6.stalled_failures, 1);
  assert.equal(st6.trigger, 'failed_rounds');
  assert.equal(st6.trigger_detail, 'total_failures_cap');
  assert.match(takeover(st6).reason, /总上限 6 轮/);

  // 2. Same normalized cause despite distinct code edits still trips at 3.
  const sameCause = [
    rev(1, '句柄创建时间保留 5 毫秒容差 line 100', 'git:aaaaaaaaaaaaaaaa'),
    rev(2, '句柄创建时间保留 4 毫秒容差 line 108', 'git:bbbbbbbbbbbbbbbb'),
    rev(3, '句柄创建时间保留 3 毫秒容差 line 115', 'git:cccccccccccccccc')
  ];
  assert.equal(failureCauseSignature(sameCause[0]), failureCauseSignature(sameCause[1]));
  const stSame = loopState(sameCause);
  assert.equal(stSame.stalled_failures, 3);
  assert.equal(stSame.trigger, 'failed_rounds');
  assert.equal(stSame.trigger_detail, 'same_cause');

  // 3. Reworded distinct reasons with no code change still trip at 3.
  const noCodeChange = [
    rev(1, '第一处接口签名不匹配', 'git:same000000000001'),
    rev(2, '第二处缓存失效策略错误', 'git:same000000000001'),
    rev(3, '第三处超时重试上限错误', 'git:same000000000001')
  ];
  const stNoCode = loopState(noCodeChange);
  assert.equal(stNoCode.stalled_failures, 3);
  assert.equal(stNoCode.trigger, 'failed_rounds');
  assert.equal(stNoCode.trigger_detail, 'no_code_change');

  // 4. Ping-pong rollback (seen fingerprint) and recurring defect (seen cause) count as stalled and trip at 3.
  const pingPong = [
    rev(1, '原因 Alpha 失败', 'git:fp00000000000001'),
    rev(2, '原因 Beta 失败', 'git:fp00000000000002'),
    rev(3, '原因 Gamma 失败', 'git:fp00000000000001'), // rolled back to fp1 -> stalled=2
    rev(4, '原因 Alpha 失败', 'git:fp00000000000004')  // recurring Alpha -> stalled=3
  ];
  const stPingPong = loopState(pingPong);
  assert.equal(stPingPong.failures, 4);
  assert.equal(stPingPong.stalled_failures, 3);
  assert.equal(stPingPong.trigger, 'failed_rounds');
  assert.equal(stPingPong.trigger_detail, 'same_cause');

  // 5. After converging 3 rounds, stalling 2 more times on round 3's defect trips at round 5 (before total cap 6).
  const stallAfterConverge = [
    ...converging.slice(0, 3),
    rev(4, '句柄身份比对创建时间保留 4 毫秒容差', 'git:4444444444444444'),
    rev(5, '句柄身份比对创建时间保留 2 毫秒容差', 'git:5555555555555555')
  ];
  const stLate = loopState(stallAfterConverge);
  assert.equal(stLate.failures, 5);
  assert.equal(stLate.stalled_failures, 3);
  assert.equal(stLate.trigger, 'failed_rounds');
  assert.equal(stLate.trigger_detail, 'same_cause');
});

test('captureWorkspaceFingerprint detects substantive git edits, ignores noise logs/tmp, and falls back safely outside git', t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'ws-fp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const nonGitDir = path.join(root, 'plain');
  fs.mkdirSync(nonGitDir);
  const plainFile = path.join(nonGitDir, 'mod.js');
  fs.writeFileSync(plainFile, 'module.exports = 1;\n', 'utf8');
  assert.equal(captureWorkspaceFingerprint(nonGitDir), null);
  const f1 = captureWorkspaceFingerprint(nonGitDir, ['mod.js']);
  assert.match(f1, /^files:[0-9a-f]{16}$/);
  fs.writeFileSync(plainFile, 'module.exports = 2;\n', 'utf8');
  const f2 = captureWorkspaceFingerprint(nonGitDir, ['mod.js']);
  assert.notEqual(f1, f2);

  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = args => {
    const res = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  const srcFile = path.join(repoDir, 'app.js');
  fs.writeFileSync(srcFile, 'export const v = 1;\n', 'utf8');
  git(['add', 'app.js']);
  git(['commit', '-m', 'init']);

  const baseFp = captureWorkspaceFingerprint(repoDir);
  assert.match(baseFp, /^git:[0-9a-f]{16}$/);
  assert.equal(captureWorkspaceFingerprint(repoDir), baseFp);

  // Noise artifacts (.log and .tmp/) must not change the fingerprint.
  fs.mkdirSync(path.join(repoDir, '.tmp'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.tmp', 'scratch.txt'), 'temp output\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'debug.log'), 'run log\n', 'utf8');
  assert.equal(captureWorkspaceFingerprint(repoDir), baseFp);

  // Substantive source edit changes fingerprint; reverting restores exact fingerprint.
  fs.writeFileSync(srcFile, 'export const v = 2;\n', 'utf8');
  const editFp = captureWorkspaceFingerprint(repoDir);
  assert.notEqual(editFp, baseFp);
  fs.writeFileSync(srcFile, 'export const v = 1;\n', 'utf8');
  assert.equal(captureWorkspaceFingerprint(repoDir), baseFp);
});

test('worker captures git workspace fingerprints across rounds so distinct code-backed review revisions converge past round 3 while unchanged code still stops at 3', async t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'git-converge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(repoDir);
  fs.mkdirSync(dataDir);
  const git = args => {
    const res = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  const targetFile = path.join(repoDir, 'worker.js');
  fs.writeFileSync(targetFile, 'module.exports = { version: 0 };\n', 'utf8');
  git(['add', 'worker.js']);
  git(['commit', '-m', 'init']);

  const entry = path.join(root, 'fake-review.ps1');
  fs.writeFileSync(entry, `$argv=@($args)
$prompt=$input -join "\n"
$oi=[Array]::IndexOf($argv,'-o')
$reason = if ($prompt.Contains('CASE_1')) { '单子进程 PID 相加存在误杀风险' }
  elseif ($prompt.Contains('CASE_2')) { '未改用同一内核句柄原子停机且查询失败误判' }
  elseif ($prompt.Contains('CASE_3')) { '句柄身份比对创建时间保留 5 毫秒容差' }
  else { '未知差异' }
$text = '[CODEX_REVIEW_REVISE]' + [Environment]::NewLine + (@{ decision_scope = 'technical'; reason = $reason } | ConvertTo-Json -Compress)
[IO.File]::WriteAllText($argv[$oi+1], $text, [Text.UTF8Encoding]::new($false))
'{"type":"turn.completed"}'
`, 'utf8');

  const settings = { project: repoDir, data: dataDir, entry, pwsh: process.env.CODEX_EXECUTOR_PWSH };
  const broker = new Broker(settings);
  let seq = 100;
  const runReview = async (topic, marker) => {
    const job = {
      ...row(seq++),
      status: 'queued',
      created_at: new Date(Date.now() + seq).toISOString(),
      topic_id: topic,
      cwd: repoDir,
      sandbox: 'danger-full-access',
      stage: 'execute',
      timeout_seconds: 30,
      settings,
      thread_id: topic + '-session',
      resumed_session: true,
      prompt: marker,
      request_context: { original_text: '修复进程句柄停机逻辑', followups: [] }
    };
    job.plan_review = { status: 'approved', plan_sha256: reviewVersion(job), allowed_scope: ['worker.js'], evidence: ['fixture'] };
    const file = broker.jobPath(job.job_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    save(file, job);
    fs.mkdirSync(broker.lock, { recursive: true });
    save(path.join(broker.lock, job.job_id + '.json'), { job_id: job.job_id, worker_pid: process.pid });
    const executing = worker(file);
    const receipt = await broker.wait(job.job_id);
    await executing;
    return { receipt, final: broker.get(job.job_id) };
  };

  // Converging topic: code changes between each review round with distinct defects -> 3rd round stays review_revise (not human_takeover).
  const convergingTopic = 'cccccccccccccccccccccccc';
  fs.writeFileSync(targetFile, 'module.exports = { version: 1, fix: "pid" };\n', 'utf8');
  const r1 = await runReview(convergingTopic, 'CASE_1');
  assert.equal(r1.final.status, 'review_revise');
  assert.match(r1.final.workspace_fingerprint, /^git:[0-9a-f]{16}$/);

  fs.writeFileSync(targetFile, 'module.exports = { version: 2, fix: "handle" };\n', 'utf8');
  const r2 = await runReview(convergingTopic, 'CASE_2');
  assert.equal(r2.final.status, 'review_revise');
  assert.notEqual(r2.final.workspace_fingerprint, r1.final.workspace_fingerprint);
  assert.equal(r2.final.loop_guard.stalled_failures, 1);

  fs.writeFileSync(targetFile, 'module.exports = { version: 3, fix: "zero-tolerance" };\n', 'utf8');
  const r3 = await runReview(convergingTopic, 'CASE_3');
  assert.equal(r3.final.status, 'review_revise', 'Third distinct code-backed defect must not prematurely trigger 3-round stall takeover');
  assert.equal(r3.final.loop_guard.failures, 3);
  assert.equal(r3.final.loop_guard.stalled_failures, 1);
  assert.equal(r3.final.loop_guard.trigger, null);

  // Control topic: unchanged code across 3 rounds with distinct reasons -> trips at 3rd round with no_code_change.
  const stalledTopic = 'dddddddddddddddddddddddd';
  assert.equal((await runReview(stalledTopic, 'CASE_1')).final.status, 'review_revise');
  assert.equal((await runReview(stalledTopic, 'CASE_2')).final.status, 'review_revise');
  const s3 = await runReview(stalledTopic, 'CASE_3');
  assert.equal(s3.final.status, 'needs_input');
  assert.equal(s3.final.handoff.blocker_type, 'human_takeover');
  assert.equal(s3.final.loop_guard.stalled_failures, 3);
  assert.equal(s3.final.loop_guard.trigger_detail, 'no_code_change');
});

test('persisted human_takeover handoffs never self-unseal loopState on re-evaluation, and template reasons never shadow real errors', () => {
  // P0 #1: failed / timed_out 3rd round overwritten with human_takeover handoff must stay tripped on subsequent loopState().
  const f1 = row(1, { status: 'failed', repair_round_failed: true, error: 'ECONNREFUSED 127.0.0.1:9999', workspace_fingerprint: 'git:1111111111111111' });
  const f2 = row(2, { status: 'failed', repair_round_failed: true, error: 'ECONNREFUSED 127.0.0.1:9999', workspace_fingerprint: 'git:2222222222222222' });
  const f3Pre = row(3, { status: 'failed', repair_round_failed: true, error: 'ECONNREFUSED 127.0.0.1:9999', workspace_fingerprint: 'git:3333333333333333' });
  const preGuard = loopState([f1, f2, f3Pre]);
  assert.equal(preGuard.trigger, 'failed_rounds');
  assert.equal(preGuard.stalled_failures, 3);
  const f3Persisted = { ...f3Pre, status: 'needs_input', prior_status: 'failed', handoff: takeover(preGuard), prior_handoff: null };
  const postGuard = loopState([f1, f2, f3Persisted]);
  assert.equal(postGuard.trigger, 'failed_rounds', 'Overwritten takeover handoff must never reset stalled_failures');
  assert.equal(postGuard.stalled_failures, 3);
  assert.equal(postGuard.last_reason, 'ECONNREFUSED 127.0.0.1:9999');

  // Same regression check for timed_out (null causeSig).
  const t1 = row(11, { status: 'timed_out', repair_round_failed: true, workspace_fingerprint: 'git:a111111111111111' });
  const t2 = row(12, { status: 'timed_out', repair_round_failed: true, workspace_fingerprint: 'git:a222222222222222' });
  const t3Pre = row(13, { status: 'timed_out', repair_round_failed: true, workspace_fingerprint: 'git:a333333333333333' });
  const tGuard = loopState([t1, t2, t3Pre]);
  assert.equal(tGuard.trigger, 'failed_rounds');
  const t3Persisted = { ...t3Pre, status: 'needs_input', prior_status: 'timed_out', handoff: takeover(tGuard), prior_handoff: null };
  assert.equal(loopState([t1, t2, t3Persisted]).trigger, 'failed_rounds');

  // P1 #4 & P1 #1: synthetic no_progress report & skip_review/approved plan_review reasons must not shadow real job.error
  // nor prematurely trip `no_progress` across 3 distinct code-backed execution failures.
  const crashA = row(21, {
    status: 'failed',
    repair_round_failed: true,
    error: 'SyntaxError: unexpected token in parser.js',
    execution_report: { outcome: 'no_progress', reason: '缺少可核验的本轮执行报告' },
    plan_review: { status: 'skipped_simple', reason: 'Simple-tier low-risk mechanical task fast path (first-round review skipped)' },
    workspace_fingerprint: 'git:b111111111111111'
  });
  const crashB = row(22, {
    status: 'failed',
    repair_round_failed: true,
    error: 'ReferenceError: missing symbol in runner.js',
    execution_report: { outcome: 'no_progress', reason: '缺少可核验的本轮执行报告' },
    workspace_fingerprint: 'git:b222222222222222'
  });
  const crashC = row(24, {
    status: 'failed',
    repair_round_failed: true,
    error: 'RangeError: buffer overflow in codec.js',
    execution_report: { outcome: 'no_progress', reason: '缺少可核验的本轮执行报告' },
    workspace_fingerprint: 'git:b444444444444444'
  });
  assert.notEqual(failureCauseSignature(crashA), failureCauseSignature(crashB));
  const crashState3 = loopState([crashA, crashB, crashC]);
  assert.equal(crashState3.failures, 3);
  assert.equal(crashState3.stalled_failures, 1);
  assert.equal(crashState3.consecutive_no_progress, 0, 'Synthetic no_progress on failed rounds must not prematurely trip no_progress');
  assert.equal(crashState3.trigger, null);
  const crashASameOnRound2 = row(23, {
    status: 'failed',
    repair_round_failed: true,
    error: 'SyntaxError: unexpected token in parser.js',
    workspace_fingerprint: 'git:b333333333333333'
  });
  assert.equal(failureCauseSignature(crashA), failureCauseSignature(crashASameOnRound2));

  // P2 #9: cancelled job with stale review_revise handoff never counts as a loop failure.
  assert.equal(isLoopFailure(row(31, { status: 'cancelled', handoff: { kind: 'review_revise', reason: 'aborted' } })), false);

  // Verified progress & human reset clear seenCauses and seenFingerprints cleanly.
  const beforeReset = [
    row(41, { status: 'review_revise', handoff: { kind: 'review_revise', reason: '旧问题 A' }, workspace_fingerprint: 'git:c111111111111111' }),
    row(42, { status: 'review_revise', handoff: { kind: 'review_revise', reason: '旧问题 B' }, workspace_fingerprint: 'git:c222222222222222' }),
    row(43, { status: 'completed', execution_report: { outcome: 'progress', evidence_item_ids: ['cmd1'] } }),
    row(44, { status: 'review_revise', handoff: { kind: 'review_revise', reason: '旧问题 A' }, workspace_fingerprint: 'git:c111111111111111' }),
    row(45, { status: 'review_revise', handoff: { kind: 'review_revise', reason: '旧问题 B' }, workspace_fingerprint: 'git:c222222222222222' })
  ];
  const afterProg = loopState(beforeReset);
  assert.equal(afterProg.failures, 2);
  assert.equal(afterProg.stalled_failures, 1);
  assert.equal(afterProg.trigger, null);
});

test('captureWorkspaceFingerprint handles subdir cwd, staging flips, empty commits, unborn HEAD, special paths, mid-file edits, and legit cache/target dirs', t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'ws-fp-edge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Noise dir filtering must keep legit nested source dirs and package locks while filtering logs/tmp/dot-caches/runtime locks.
  assert.equal(isSubstantiveWorktreeFile('src/cache/lru.js'), true);
  assert.equal(isSubstantiveWorktreeFile('app/target/selector.py'), true);
  assert.equal(isSubstantiveWorktreeFile('Cargo.lock'), true);
  assert.equal(isSubstantiveWorktreeFile('services/api/uv.lock'), true);
  assert.equal(isSubstantiveWorktreeFile('poetry.lock'), true);
  assert.equal(isSubstantiveWorktreeFile('runtime.lock'), false);
  assert.equal(isSubstantiveWorktreeFile('logs/run-1.json'), false);
  assert.equal(isSubstantiveWorktreeFile('.tmp/scratch.txt'), false);
  assert.equal(isSubstantiveWorktreeFile('debug.log'), false);

  // Non-git fallback: double-dot filenames (`..env.js`) are allowed and Windows case variants normalize identically.
  const plainEdgeDir = path.join(root, 'plain-edge');
  fs.mkdirSync(path.join(plainEdgeDir, 'Src'), { recursive: true });
  fs.writeFileSync(path.join(plainEdgeDir, '..env.js'), 'export const k = 1;\n', 'utf8');
  fs.writeFileSync(path.join(plainEdgeDir, 'Src', 'App.js'), 'export const app = 1;\n', 'utf8');
  const fpDot = captureWorkspaceFingerprint(plainEdgeDir, ['..env.js']);
  assert.match(fpDot, /^files:[0-9a-f]{16}$/, 'valid filename starting with .. must not be rejected as parent escape');
  if (process.platform === 'win32') {
    assert.equal(
      captureWorkspaceFingerprint(plainEdgeDir, ['Src/App.js']),
      captureWorkspaceFingerprint(plainEdgeDir, ['src/app.js']),
      'Windows non-git fallback must normalize path casing'
    );
  }

  const repoDir = path.join(root, 'repo');
  const subDir = path.join(repoDir, 'packages', 'app');
  fs.mkdirSync(subDir, { recursive: true });
  const git = (args, cwd = repoDir) => {
    const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);

  // Unborn HEAD: untracked vs git-added file must share exact fingerprint (no staging-flip bypass).
  const subFile = path.join(subDir, 'index.js');
  fs.writeFileSync(subFile, 'export const a = 1;\n', 'utf8');
  const unbornUntracked = captureWorkspaceFingerprint(repoDir);
  assert.match(unbornUntracked, /^git:[0-9a-f]{16}$/);
  git(['add', 'packages/app/index.js']);
  const unbornStaged = captureWorkspaceFingerprint(repoDir);
  assert.equal(unbornStaged, unbornUntracked, 'git add on unborn HEAD must not mint a new fingerprint');
  assert.equal(captureWorkspaceFingerprint(subDir), unbornStaged, 'subdir cwd must match repo root fingerprint');

  git(['commit', '-m', 'init']);
  const committedFp = captureWorkspaceFingerprint(repoDir);

  // Empty commit preserves HEAD^{tree}, so fingerprint must remain identical.
  git(['commit', '--allow-empty', '-m', 'empty']);
  assert.equal(captureWorkspaceFingerprint(repoDir), committedFp, 'empty commit must not change tree fingerprint');

  // Subdir edit + git add/reset staging flips must yield identical fingerprint for unchanged disk content.
  fs.writeFileSync(subFile, 'export const a = 2;\n', 'utf8');
  const dirtyUnstagedRoot = captureWorkspaceFingerprint(repoDir);
  const dirtyUnstagedSub = captureWorkspaceFingerprint(subDir);
  assert.notEqual(dirtyUnstagedRoot, committedFp);
  assert.equal(dirtyUnstagedSub, dirtyUnstagedRoot, 'subdir cwd must accurately hash modified tracked file');
  git(['add', 'packages/app/index.js']);
  assert.equal(captureWorkspaceFingerprint(subDir), dirtyUnstagedRoot, 'git add must not change fingerprint');
  git(['reset', 'HEAD', 'packages/app/index.js']);
  assert.equal(captureWorkspaceFingerprint(subDir), dirtyUnstagedRoot, 'git reset must not change fingerprint');

  // Special paths: CJK, glob brackets `[id]`, spaces, and legit `src/cache/` subdir.
  const specialDir = path.join(repoDir, 'src', 'cache', '中文目录', '[id]');
  fs.mkdirSync(specialDir, { recursive: true });
  const specialFile = path.join(specialDir, 'page with space.js');
  fs.writeFileSync(specialFile, 'export const id = 1;\n', 'utf8');
  const fpSpecial1 = captureWorkspaceFingerprint(subDir);
  assert.notEqual(fpSpecial1, dirtyUnstagedRoot);
  fs.writeFileSync(specialFile, 'export const id = 2;\n', 'utf8');
  const fpSpecial2 = captureWorkspaceFingerprint(subDir);
  assert.notEqual(fpSpecial2, fpSpecial1);

  // Mid-file equal-length edit in a >80KB file (120KB) must be detected.
  const largeFile = path.join(repoDir, 'large.js');
  const head = 'a'.repeat(70 * 1024);
  const tail = 'z'.repeat(50 * 1024);
  fs.writeFileSync(largeFile, `${head}OLD_TOKEN${tail}`, 'utf8');
  const fpLarge1 = captureWorkspaceFingerprint(repoDir);
  fs.writeFileSync(largeFile, `${head}NEW_TOKEN${tail}`, 'utf8');
  const fpLarge2 = captureWorkspaceFingerprint(repoDir);
  assert.notEqual(fpLarge2, fpLarge1, 'equal-length mid-file edit in >80KB file must change fingerprint');

  // Moving a tracked source file into a noise dir (.tmp/) must still register the source deletion.
  git(['add', 'large.js']);
  git(['commit', '-m', 'add large']);
  const beforeMove = captureWorkspaceFingerprint(repoDir);
  fs.mkdirSync(path.join(repoDir, '.tmp'), { recursive: true });
  git(['mv', 'large.js', '.tmp/large.js']);
  const afterMove = captureWorkspaceFingerprint(repoDir);
  assert.notEqual(afterMove, beforeMove, 'moving tracked source file into .tmp must change fingerprint');

  // P1 #3: pure index-only operations (`git rm --cached` and `MM` disk-reverted-to-HEAD) must match clean HEAD^{tree}.
  const idxRepo = path.join(root, 'idx-repo');
  fs.mkdirSync(path.join(idxRepo, '中文', '[id]'), { recursive: true });
  git(['init'], idxRepo);
  git(['config', 'user.email', 'test@example.com'], idxRepo);
  git(['config', 'user.name', 'Test'], idxRepo);
  const idxFile = path.join(idxRepo, '中文', '[id]', 'app file.js');
  fs.writeFileSync(idxFile, 'const x = 1;\n', 'utf8');
  git(['add', '.'], idxRepo);
  git(['commit', '-m', 'init'], idxRepo);
  const cleanIdxFp = captureWorkspaceFingerprint(idxRepo);
  git(['rm', '--cached', '中文/[id]/app file.js'], idxRepo);
  assert.equal(captureWorkspaceFingerprint(idxRepo), cleanIdxFp, 'git rm --cached without disk change must match clean fingerprint');
  git(['reset', 'HEAD', '--', '中文/[id]/app file.js'], idxRepo);
  fs.writeFileSync(idxFile, 'const x = 2;\n', 'utf8');
  git(['add', '中文/[id]/app file.js'], idxRepo);
  fs.writeFileSync(idxFile, 'const x = 1;\n', 'utf8'); // MM state matching HEAD on disk
  assert.equal(captureWorkspaceFingerprint(idxRepo), cleanIdxFp, 'MM staged-then-reverted disk file must match clean fingerprint');

  // P1 #2: nested git repo / submodule tracks repeated edits to same file while ignoring empty commits, staging flips and noise.
  const nestedRepo = path.join(idxRepo, 'vendor-sub');
  fs.mkdirSync(nestedRepo, { recursive: true });
  git(['init'], nestedRepo);
  git(['config', 'user.email', 'test@example.com'], nestedRepo);
  git(['config', 'user.name', 'Test'], nestedRepo);
  const subCode = path.join(nestedRepo, 'lib.js');
  fs.writeFileSync(subCode, 'module.exports = 1;\n', 'utf8');
  git(['add', 'lib.js'], nestedRepo);
  git(['commit', '-m', 'sub init'], nestedRepo);
  const fpSubClean = captureWorkspaceFingerprint(idxRepo);
  git(['commit', '--allow-empty', '-m', 'sub empty'], nestedRepo);
  assert.equal(captureWorkspaceFingerprint(idxRepo), fpSubClean, 'submodule empty commit must not mint new fingerprint');
  fs.writeFileSync(path.join(nestedRepo, 'sub.log'), 'noise\n', 'utf8');
  assert.equal(captureWorkspaceFingerprint(idxRepo), fpSubClean, 'submodule .log noise must not mint new fingerprint');
  fs.writeFileSync(subCode, 'module.exports = 2;\n', 'utf8');
  const fpSubEdit1 = captureWorkspaceFingerprint(idxRepo);
  assert.notEqual(fpSubEdit1, fpSubClean);
  git(['add', 'lib.js'], nestedRepo);
  assert.equal(captureWorkspaceFingerprint(idxRepo), fpSubEdit1, 'submodule git add must not mint new fingerprint');
  fs.writeFileSync(subCode, 'module.exports = 3;\n', 'utf8');
  const fpSubEdit2 = captureWorkspaceFingerprint(idxRepo);
  assert.notEqual(fpSubEdit2, fpSubEdit1, 'subsequent edit to same already-dirty submodule file must change fingerprint');
});

test('restoreExecutionEvidence restores observedChangedFiles and worker enforces 6-round total_failures_cap and persisted takeover durability', async t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_EXECUTOR_TEST_ROOT, 'cap6-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Verify restoreExecutionEvidence populates observedChangedFiles from execute-stage file_change events only.
  const evJob = path.join(root, 'ev-job', 'job.json');
  fs.mkdirSync(path.dirname(evJob), { recursive: true });
  fs.writeFileSync(evJob, '{}', 'utf8');
  fs.writeFileSync(path.join(path.dirname(evJob), 'events.jsonl'), [
    JSON.stringify({ type: 'bridge.attempt', stage: 'review', attempt: 1 }),
    JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'file_change', status: 'completed', path: 'ignored-review.js' } }),
    JSON.stringify({ type: 'bridge.attempt', stage: 'execute', attempt: 1 }),
    JSON.stringify({ type: 'item.completed', item: { id: 'e1', type: 'file_change', status: 'completed', changes: [{ path: 'src/real.js' }] } })
  ].join('\n'), 'utf8');
  const restoredItems = new Map();
  const restoredFiles = new Set();
  await restoreExecutionEvidence(evJob, restoredItems, restoredFiles);
  assert.deepEqual([...restoredFiles], ['src/real.js']);

  // End-to-end 6-round distinct code-backed failures hit total_failures_cap on round 6,
  // and a 7th queued job is blocked by persisted human_takeover (never self-unseals).
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(repoDir);
  fs.mkdirSync(dataDir);
  const git = args => {
    const res = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  const codeFile = path.join(repoDir, 'engine.js');
  fs.writeFileSync(codeFile, 'module.exports = 0;\n', 'utf8');
  git(['add', 'engine.js']);
  git(['commit', '-m', 'init']);

  const entry = path.join(root, 'fake-cap6.ps1');
  fs.writeFileSync(entry, `$argv=@($args)
$prompt=$input -join "\n"
$oi=[Array]::IndexOf($argv,'-o')
$tag = ([regex]::Match($prompt, 'DEFECT_[A-Z0-9]+')).Value
$text = '[CODEX_REVIEW_REVISE]' + [Environment]::NewLine + (@{ decision_scope = 'technical'; reason = "独立缺陷 $tag 未满足边界要求" } | ConvertTo-Json -Compress)
[IO.File]::WriteAllText($argv[$oi+1], $text, [Text.UTF8Encoding]::new($false))
'{"type":"turn.completed"}'
`, 'utf8');

  const settings = { project: repoDir, data: dataDir, entry, pwsh: process.env.CODEX_EXECUTOR_PWSH };
  const broker = new Broker(settings);
  let seq = 200;
  const topic = 'eeeeeeeeeeeeeeeeeeeeeeee';
  const runStep = async (stepNum, tag) => {
    fs.writeFileSync(codeFile, `module.exports = ${stepNum};\n`, 'utf8');
    const job = {
      ...row(seq++),
      status: 'queued',
      created_at: new Date(Date.now() + seq).toISOString(),
      topic_id: topic,
      cwd: repoDir,
      sandbox: 'danger-full-access',
      stage: 'execute',
      timeout_seconds: 30,
      settings,
      thread_id: topic + '-session',
      resumed_session: true,
      prompt: `修复并复审 ${tag}`,
      request_context: { original_text: '端到端收敛至通过', followups: [] }
    };
    job.plan_review = { status: 'approved', plan_sha256: reviewVersion(job), allowed_scope: ['engine.js'], evidence: ['fixture'] };
    const file = broker.jobPath(job.job_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    save(file, job);
    fs.mkdirSync(broker.lock, { recursive: true });
    save(path.join(broker.lock, job.job_id + '.json'), { job_id: job.job_id, worker_pid: process.pid });
    const executing = worker(file);
    await broker.wait(job.job_id);
    await executing;
    return broker.get(job.job_id);
  };

  for (let i = 1; i <= 5; i++) {
    const res = await runStep(i, `DEFECT_R${i}`);
    assert.equal(res.status, 'review_revise', `Round ${i} with distinct defect and code change must stay review_revise`);
    assert.equal(res.loop_guard.failures, i);
    assert.equal(res.loop_guard.stalled_failures, 1);
  }
  const r6 = await runStep(6, 'DEFECT_R6');
  assert.equal(r6.status, 'needs_input');
  assert.equal(r6.handoff.blocker_type, 'human_takeover');
  assert.equal(r6.loop_guard.failures, 6);
  assert.equal(r6.loop_guard.trigger_detail, 'total_failures_cap');

  // Round 7 without human reset must be held before launching CLI (no self-unsealing).
  const r7 = await runStep(7, 'DEFECT_R7');
  assert.equal(r7.status, 'needs_input');
  assert.equal(r7.handoff.blocker_type, 'human_takeover');
  assert.equal(r7.child_pid, undefined);
});
