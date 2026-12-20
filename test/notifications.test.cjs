'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Broker, save, read, publishNotification, notificationEvents, notificationSummary, commandPhase, dispatch, finalHandoff, executionBlock, takeFileClaim } = require('../src/server.cjs');
const { deliver, watch, claimHost, recordedReceipt, createReceiptCache, buildEventsStateToken, createJobIndex, nativeSend, agentCall, httpPreflightConversation, resolveExactLsHttpCredentials, isJobSettledForWatch, eventMessage, notificationPolicy, notificationHeading, auditNotifications } = require('../src/notifier.cjs');
const chat = '11111111-1111-1111-1111-111111111111';
const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';

test('approved review-only jobs finish with review feedback and do not wake implementation or silence alarms', t => {
  const f = fixture(t, 'completed'), job = { ...f.job, review_only: true, stage: 'review_complete', plan_review: { status: 'approved' } };
  const message = eventMessage(job, { kind: 'terminal', status: 'completed', created_at: job.created_at });
  assert.match(message, /方案审核完成/); assert.match(message, /不能派发实施/);
});

test('model configuration feedback does not invent business failure, user approval or automatic substitution', t => {
  const f = fixture(t, 'blocked'), job = { ...f.job, configuration_error: { kind: 'model_configuration', reason: '指定模型不在执行档位中' } };
  const message = eventMessage(job, { kind: 'terminal', status: 'blocked', created_at: job.created_at });
  assert.match(message, /模型配置错误/); assert.match(message, /不计业务失败/); assert.match(message, /不自动换模型或重派/);
  assert.match(message, /原用户决定和权限门禁/);
});

test('aged jobs never create silence alerts or update a previous ledger across reconciliation and restart', async t => {
  for (const [status, outcome] of [['running', null], ['completed', 'progress'], ['completed', 'no_progress'], ['failed', null], ['timed_out', null]]) {
    for (const hasLedger of [false, true]) {
      const f = fixture(t, status, 1), ledgerFile = path.join(f.root, 'feedback-watch.json');
      const job = { ...f.job, created_at: new Date(Date.now() - 5 * 86400000).toISOString(), ...(outcome ? { execution_report: { outcome } } : {}) };
      save(f.file, job);
      const ledger = JSON.stringify({ schema: 1, topics: { old: { armed_at: 1 } } });
      if (hasLedger) fs.writeFileSync(ledgerFile, ledger);
      let sends = 0;
      for (let i = 0; i < 2; i++) {
        const w = watch(new Broker({ data: f.root }), async () => { sends++; return {}; }, { now: Date.now() + 10 * 86400000, reconcileMs: 60000 });
        w.reconcile(); await new Promise(resolve => setTimeout(resolve, 50)); w.close();
      }
      assert.equal(notificationEvents(f.file).filter(e => e.kind === 'silence_alert').length, 0);
      assert.equal(sends, 0);
      if (hasLedger) assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledger);
      else assert.equal(fs.existsSync(ledgerFile), false);
    }
  }
});

test('pending and unsent old silence alerts are suppressed, including legacy schema', async t => {
  for (const state of ['pending', 'not_sent']) {
    const f = fixture(t, 'completed'), event = f.emit('old-silence', 'silence_alert');
    const delivery = event.file.replace(/\.json$/, '.delivery.json');
    if (state === 'not_sent') save(delivery, { state, attempts: 4 });
    assert.equal(notificationPolicy(f.job, { kind: 'silence_alert' }), 'silent');
    assert.equal(await deliver(f.broker, id, async () => { throw Error('must not send'); }), false);
    assert.equal(read(delivery).state, 'suppressed');
  }
});

test('unknown silence sends reconcile positive receipts without replay', async t => {
  for (const state of ['sending', 'uncertain']) for (const confirmed of [false, true]) {
    const f = fixture(t, 'completed'), event = f.emit('old-silence', 'silence_alert');
    const delivery = event.file.replace(/\.json$/, '.delivery.json'); save(delivery, { state });
    let sends = 0, checks = 0;
    await deliver(f.broker, id, async () => { sends++; }, { reconcile: async () => { checks++; return confirmed; } });
    assert.equal(sends, 0); assert.equal(checks, 1);
    assert.equal(read(delivery).state, confirmed ? 'accepted' : 'uncertain');
  }
});

test('old silence is superseded without suppressing a newer terminal notification', async t => {
  const f = fixture(t, 'completed'), old = f.emit('old-silence', 'silence_alert'); f.emit('terminal', 'terminal');
  let sends = 0; await deliver(f.broker, id, async (_recipient, message) => { sends++; assert.match(message, /事件=terminal/); return {}; });
  assert.equal(sends, 1); assert.equal(read(old.file.replace(/\.json$/, '.delivery.json')).state, 'superseded');
});

test('an unknown old silence send is reconciled even after a newer job', async t => {
  const f = fixture(t, 'completed'), old = f.emit('old-silence', 'silence_alert');
  const delivery = old.file.replace(/\.json$/, '.delivery.json'); save(delivery, { state: 'sending' });
  const next = { ...f.job, job_id: 'bbbbbbbbbbbbbbbbbbbbbbbb', created_at: new Date(Date.now() + 1000).toISOString() };
  fs.mkdirSync(path.dirname(f.broker.jobPath(next.job_id))); save(f.broker.jobPath(next.job_id), next);
  let sends = 0, checks = 0;
  await deliver(f.broker, id, async () => { sends++; }, { reconcile: async () => { checks++; return true; } });
  assert.equal(sends, 0); assert.equal(checks, 1); assert.equal(read(delivery).state, 'accepted');
});

test('saved review terminal is repaired only with exact durable evidence, with no notification replay', async t => {
  const f = fixture(t, 'review_revise');
  const job = { ...f.job, handoff: { kind: 'review_revise', reason: '接口错误' }, plan_review: { status: 'revise_required' } }; save(f.file, job);
  f.emit('terminal', 'terminal', '接口错误'); await deliver(f.broker, id, async () => ({}));
  save(f.file, { ...job, status: 'failed', error: 'Worker exited before recording completion' });
  assert.equal(new Broker({ data: f.root }).get(id).status, 'review_revise');
  assert.equal(await deliver(f.broker, id, async () => { throw Error('must not replay'); }), false);
  save(f.file, { ...job, status: 'failed', error: 'real worker failure' });
  assert.equal(f.broker.get(id).status, 'failed');
  save(f.file, { ...job, topic_id: 'ffffffffffffffffffffffff', status: 'failed', error: 'Worker exited before recording completion' });
  assert.equal(f.broker.get(id).status, 'failed');
});
test('review feedback reports the issue and resumes contextual checks while preserving explicit review-only', t => {
  const f = fixture(t, 'review_revise');
  const handoff = { kind: 'review_revise', reason: '方案调用不存在的接口', evidence: ['已核对当前接口列表'], suggested_changes: '按当前接口重新设计', requires_user_decision: false };
  const job = { ...f.job, handoff, stage: 'review_held', plan_review: { status: 'revise_required' } };
  const message = eventMessage(job, { schema: 2, kind: 'terminal', status: 'review_revise', handoff, created_at: new Date().toISOString() });
  assert.match(message, /方案调用不存在的接口/); assert.match(message, /已核对当前接口列表/);
  assert.match(message, /可带 review_followup.review_job_id/); assert.match(message, /结合上下文自行核查/);
  assert.match(message, /仅审核模式或没有真实审核上下文时仍独立审核/);
  assert.doesNotMatch(message, /【方案被执行端拒绝，必须反馈用户】/);
});
function fixture(t, status = 'running', schema = 2) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'notices-'));
  t.after(() => { const real = fs.realpathSync(root); assert.ok(real.startsWith(base + path.sep)); fs.rmSync(real, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  const broker = new Broker({ data: root }), file = broker.jobPath(id); fs.mkdirSync(path.dirname(file));
  const job = { job_id: id, status, notification_schema: schema, conversation_id: chat, topic_id: id, topic: 'fixture task', thread_id: '22222222-2222-2222-2222-222222222222', created_at: new Date().toISOString(), worker_pid: process.pid, loop_guard: { failures: 0, consecutive_no_progress: 0 } };
  save(file, job); return { root, broker, job, file, emit: (key, kind, detail) => publishNotification(file, read(file), key, kind, detail) };
}
function changed(dir, trigger, predicate) {
  return new Promise((resolve, reject) => {
    let watcher, timer;
    const finish = error => { watcher?.close(); clearTimeout(timer); error ? reject(error) : resolve(); };
    const check = () => { try { if (predicate()) finish(); } catch (error) { finish(error); } };
    watcher = fs.watch(dir, { recursive: true }, check);
    timer = setTimeout(() => finish(new Error('Expected persisted notification state not observed')), 10000);
    try { trigger(); check(); } catch (error) { finish(error); }
  });
}
test('durable event IDs, sequence, deduplication and restart-visible pending state', t => {
  const f = fixture(t);
  const a = f.emit('start', 'started'), b = f.emit('session', 'session_ready');
  assert.equal(a.sequence, 1); assert.equal(b.sequence, 2); assert.equal(f.emit('start', 'started').event_id, a.event_id);
  assert.equal(notificationEvents(f.file).length, 2); assert.equal(notificationSummary(f.file).pending, 2);
  assert.equal(new Broker({ data: f.root }).receipt(id).notification.latest.state, 'pending');
  assert.equal(publishNotification(f.file, { ...f.job, conversation_id: '' }, 'no', 'started'), null);
});
test('concurrent publishers allocate distinct durable sequence numbers', async t => {
  const f = fixture(t), moduleFile = path.resolve(__dirname, '../src/server.cjs');
  const code = 'const fs=require("node:fs"),{publishNotification}=require(process.argv[1]);const f=process.argv[2];publishNotification(f,JSON.parse(fs.readFileSync(f,"utf8")),process.argv[3],"progress")';
  await Promise.all(Array.from({ length: 8 }, (_, n) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code, moduleFile, f.file, 'publisher-' + n], { windowsHide: true }); let error = '';
    child.stderr.on('data', b => { error += b; }); child.on('error', reject); child.on('close', status => status === 0 ? resolve() : reject(new Error(error)));
  })));
  assert.deepEqual(notificationEvents(f.file).map(e => e.sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
});
test('known pre-send failure retries the exact event; unknown outcome never blindly replays', async t => {
  const f = fixture(t); f.emit('phase', 'execution_alert'); let calls = 0;
  await assert.rejects(deliver(f.broker, id, async () => { calls++; throw Object.assign(new Error('offline before send'), { not_sent: true }); }, { retryDelays: [0, 0, 0] }), /offline/);
  assert.equal(notificationSummary(f.file).latest.state, 'not_sent');
  assert.equal(await deliver(f.broker, id, async () => { calls++; return { exit_code: 0 }; }), true);
  assert.equal(calls, 2); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
  assert.equal(await deliver(f.broker, id, async () => { throw Error('duplicate'); }), false);
  f.emit('next', 'execution_alert');
  await assert.rejects(deliver(f.broker, id, async () => { calls++; throw Error('unknown after send'); }), /unknown/);
  assert.equal(await deliver(f.broker, id, async () => { calls++; return {}; }), false);
  assert.equal(calls, 3); assert.equal(notificationSummary(f.file).uncertain, 1);
  await deliver(f.broker, id, async () => { throw Error('must not send'); }, { reconcile: async () => true });
  assert.equal(notificationSummary(f.file).uncertain, 0); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
});
test('single event claim serializes concurrent senders', async t => {
  const f = fixture(t); f.emit('phase', 'execution_alert'); let release, calls = 0;
  const pending = deliver(f.broker, id, async () => { calls++; await new Promise(r => { release = r; }); return {}; });
  assert.equal(await deliver(f.broker, id, async () => { calls++; return {}; }), false);
  release(); await pending; assert.equal(calls, 1);
});
test('positive native receipt reconciles a send error without replay', async t => {
  const f = fixture(t); f.emit('phase', 'execution_alert'); let calls = 0;
  await deliver(f.broker, id, async () => { calls++; throw Error('receipt recording failed'); }, { reconcile: async () => true });
  assert.equal(calls, 1); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
});
test('event identity is checked and unrelated conversation receipt cannot acknowledge', async t => {
  const f = fixture(t), event = f.emit('phase', 'execution_alert');
  save(event.file, { ...event, conversation_id: '33333333-3333-3333-3333-333333333333' });
  await assert.rejects(deliver(f.broker, id, async () => { throw Error('must not send'); }), /identity/);
  const receipts = path.join(f.root, 'receipts'); fs.mkdirSync(receipts);
  const receipt = { error: '', payload: { sendMessage: { recipientId: chat, content: eventMessage(f.job, event) } } };
  save(path.join(receipts, 'one.json'), receipt); assert.equal(recordedReceipt(receipts, event), true);
  receipt.payload.sendMessage.recipientId = '33333333-3333-3333-3333-333333333333'; save(path.join(receipts, 'one.json'), receipt);
  assert.equal(recordedReceipt(receipts, event), false);
  receipt.payload.sendMessage.recipientId = chat; receipt.error = 'failed'; save(path.join(receipts, 'one.json'), receipt);
  assert.equal(recordedReceipt(receipts, event), false);
});
test('host generation takeover fences the old sender, same generation is not duplicated', t => {
  const f = fixture(t), first = claimHost(f.root, 'host-one');
  assert.equal(first.owns(), true); assert.throws(() => claimHost(f.root, 'host-one'), /already owns/);
  const next = claimHost(f.root, 'host-two'); assert.equal(first.owns(), false); assert.equal(next.owns(), true);
});
test('ownership lost prevents any send; persisted sending is uncertain after a crash', async t => {
  const f = fixture(t), event = f.emit('phase', 'execution_alert'); let calls = 0;
  await deliver(f.broker, id, async () => { calls++; return {}; }, { owns: () => false }); assert.equal(calls, 0);
  save(event.file.replace(/\.json$/, '.delivery.json'), { state: 'sending', sender_pid: 0 });
  await deliver(f.broker, id, async () => { calls++; return {}; }); assert.equal(calls, 0); assert.equal(notificationSummary(f.file).latest.state, 'uncertain');
});
test('watch sends initial chat link and terminal; restart does not resend accepted events', async t => {
  const f = fixture(t); let messages = [];
  const w = watch(f.broker, async (_, text) => { messages.push(text); return {}; }); t.after(() => w.close());
  await changed(f.root, () => f.emit('session', 'session_ready'), () => notificationSummary(f.file).latest?.state === 'accepted');
  assert.equal(read(f.file).status, 'running'); assert.ok(messages[0].includes('vscode://')); assert.ok(messages[0].includes('不调用 codex_run'));
  await changed(f.root, () => { save(f.file, { ...f.job, status: 'completed' }); publishNotification(f.file, read(f.file), 'terminal', 'terminal'); }, () => notificationSummary(f.file).latest?.kind === 'terminal' && notificationSummary(f.file).latest?.state === 'accepted');
  assert.equal(messages.length, 2); w.close(); await deliver(f.broker, id, async () => { throw Error('restart replay'); });
});
test('watch retries only not_sent with bounded backoff, without task/model polling', async t => {
  const f = fixture(t); let calls = 0;
  const original = process.stderr.write; process.stderr.write = () => true; t.after(() => { process.stderr.write = original; });
  const w = watch(f.broker, async () => { calls++; throw Object.assign(new Error('preflight'), { not_sent: true }); }, { retryDelays: [5, 5, 5] }); t.after(() => w.close());
  await changed(f.root, () => f.emit('phase', 'execution_alert'), () => notificationSummary(f.file).latest?.attempts === 4 && notificationSummary(f.file).latest?.state === 'not_sent');
  assert.equal(calls, 4);
  for (let n = 0; n < 3; n++) await deliver(f.broker, id, async () => { calls++; throw Error('must remain bounded'); });
  assert.equal(calls, 4);
  await deliver(f.broker, id, async () => { calls++; return {}; }, { generation: 'restarted-host' });
  assert.equal(calls, 5); assert.equal(notificationSummary(f.file).latest.attempts, 1);
});
test('legacy running job receives catch-up and its later terminal is not lost', async t => {
  const f = fixture(t, 'running', undefined); delete f.job.notification_schema; save(f.file, f.job);
  const w = watch(f.broker, async () => ({}), { generation: 'new-host', reconcileMs: 25 }); t.after(() => w.close());
  await changed(f.root, () => {}, () => notificationSummary(f.file).latest?.state === 'suppressed');
  assert.equal(notificationEvents(f.file)[0].kind, 'recovered');
  await changed(f.root, () => save(f.file, { ...f.job, status: 'blocked' }), () => notificationSummary(f.file).latest?.kind === 'terminal' && notificationSummary(f.file).latest?.state === 'accepted');
});
test('continuation supersedes old notices and terminal supersedes stale pending progress', async t => {
  const f = fixture(t); f.emit('start', 'started');
  const next = 'bbbbbbbbbbbbbbbbbbbbbbbb', nextFile = f.broker.jobPath(next); fs.mkdirSync(path.dirname(nextFile)); save(nextFile, { ...f.job, job_id: next, created_at: '2099-01-01T00:00:00.000Z' });
  assert.equal(await deliver(f.broker, id, async () => { throw Error('stale matter alert'); }), false);
  f.emit('check', 'notification_check'); let checks = 0;
  assert.equal(await deliver(f.broker, id, async () => { throw Error('local check must not enter chat'); }), false);
  f.emit('parallel-check', 'parallel_check');
  assert.equal(await deliver(f.broker, id, async (_, message) => { assert.match(message, /连续调用3次 codex_run/); checks++; return {}; }), true); assert.equal(checks, 1);
  fs.unlinkSync(nextFile); fs.rmdirSync(path.dirname(nextFile)); save(f.file, { ...f.job, status: 'completed' }); f.emit('end', 'terminal'); let calls = 0;
  await deliver(f.broker, id, async () => { calls++; return {}; }); assert.equal(calls, 1); assert.equal(notificationSummary(f.file).pending, 0);
});
test('native preflight failures are known-not-sent, post-send failures remain unknown', async () => {
  let calls = [];
  await assert.rejects(nativeSend('fixture', chat, 'message', async (_, args) => { calls.push(args[0]); return { exit_code: 1, stderr: 'offline' }; }), e => e.not_sent === true);
  assert.deepEqual(calls, ['get-conversation-metadata']); calls = [];
  await assert.rejects(nativeSend('fixture', chat, 'message', async (_, args) => { calls.push(args[0]); return { exit_code: args[0] === 'send-message' ? 1 : 0, stderr: 'unknown' }; }), e => e.not_sent !== true);
  assert.deepEqual(calls, ['get-conversation-metadata', 'send-message']);
});
test('phase detection selects meaningful gates, not every read/log line', () => {
  assert.equal(commandPhase('cargo test --offline -p api'), '测试'); assert.equal(commandPhase('cargo clippy --workspace'), '静态检查');
  assert.equal(commandPhase('git status --short'), null); assert.equal(commandPhase('Get-Content file.txt'), null);
  const instructions = dispatch({ settings: { project: 'fixture' } }, { method: 'initialize' }).instructions;
  assert.match(instructions, /Only terminal events require codex_result/); assert.match(instructions, /notification_check stays local and silent/);
  assert.match(instructions, /without a numeric concurrency cap/);
});
test('parallel verification is explicit read-only dispatch, not a task-count limit or a status acknowledgment', t => {
  const f = fixture(t), event = f.emit('parallel', 'parallel_check');
  const message = eventMessage(f.job, event);
  assert.match(message, /连续调用3次 codex_run/); assert.match(message, /3只是本次验收样本数/);
  assert.match(message, /PARALLEL_CHECK=/); assert.match(message, /不改文件/); assert.match(message, /不带旧 topic_id\/session_id/);
  assert.doesNotMatch(message, /这是后台事件，不是新的用户任务/);
});
test('native subagent verification requires real Codex spawn, not another CLI or Antigravity agent', t => {
  const f = fixture(t), event = f.emit('subagent', 'subagent_check'), message = eventMessage(f.job, event);
  assert.match(message, /原生 spawn_agent/); assert.match(message, /父agent不能自己读文件冒充委派/);
  assert.match(message, /不新开CLI冒充子agent/); assert.match(message, /不能调用 Antigravity invoke_subagent/);
  assert.match(message, /不要手填 conversation_id/); assert.match(message, /SUBAGENT_CHECK=/);
  const resumed = eventMessage(f.job, { ...event, detail: '恢复未派发检查 CHECK_ID=' + f.job.job_id + ':99' });
  assert.ok(resumed.includes('SUBAGENT_CHECK=' + f.job.job_id + ':99'));
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function dropWatch(t, jobs) {
  const original = fs.watch; let callback, emitter;
  fs.watch = (file, ...args) => {
    if (path.resolve(file) !== path.resolve(jobs)) return original(file, ...args);
    callback = args.at(-1); emitter = new (require('node:events').EventEmitter)(); emitter.close = () => {}; return emitter;
  };
  t.after(() => { fs.watch = original; }); const trigger = (...args) => callback(...args); trigger.fail = error => emitter.emit('error', error); return trigger;
}
test('lost callbacks, null filenames and a missed new directory recover locally without model heartbeat', async t => {
  const f = fixture(t); const callback = dropWatch(t, f.broker.jobs); let calls = 0;
  const w = watch(f.broker, async () => { calls++; return {}; }, { reconcileMs: 30 }); t.after(() => w.close());
  await sleep(50); save(f.file, { ...f.job, status: 'completed' }); f.emit('terminal', 'terminal');
  await sleep(180); assert.equal(notificationSummary(f.file).latest.state, 'accepted'); assert.equal(calls, 1);
  const next = 'bbbbbbbbbbbbbbbbbbbbbbbb', nextFile = f.broker.jobPath(next); fs.mkdirSync(path.dirname(nextFile));
  const job = { ...f.job, job_id: next, topic_id: next, status: 'completed' }; save(nextFile, job); publishNotification(nextFile, job, 'terminal', 'terminal');
  callback('rename', null); await sleep(180); assert.equal(notificationSummary(nextFile).latest.state, 'accepted'); assert.equal(calls, 2);
  await sleep(100); assert.equal(calls, 2); assert.equal(read(path.join(f.root, 'notification-health.json')).closed, false);
});
test('claim contention is recovered by reconciliation rather than dropping a terminal forever', async t => {
  const f = fixture(t, 'completed'); const event = f.emit('terminal', 'terminal');
  const release = takeFileClaim(event.file.replace(/\.json$/, '.delivery.json') + '.claim');
  const w = watch(f.broker, async () => ({}), { reconcileMs: 25 }); t.after(() => w.close());
  await sleep(70); assert.equal(notificationSummary(f.file).latest.state, 'pending'); release();
  await sleep(160); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
});
test('local checks cannot bypass persisted retry deadlines or replay uncertain sends', async t => {
  const f = fixture(t); f.emit('phase', 'execution_alert'); let calls = 0;
  await assert.rejects(deliver(f.broker, id, async () => { calls++; throw Object.assign(Error('offline'), { not_sent: true }); }, { retryDelays: [1000, 1000, 1000] }));
  for (let n = 0; n < 4; n++) await deliver(f.broker, id, async () => { calls++; return {}; });
  assert.equal(calls, 1); assert.ok(notificationSummary(f.file).latest.next_attempt_at);
});
test('notification alarms coalesce by conversation/root cause, persist and recover once', async t => {
  const f = fixture(t), e = f.emit('phase', 'execution_alert'); const old = Date.now() - 70000; save(e.file, { ...e, created_at: new Date(old).toISOString() });
  const next = 'bbbbbbbbbbbbbbbbbbbbbbbb', nf = f.broker.jobPath(next); fs.mkdirSync(path.dirname(nf));
  const job = { ...f.job, job_id: next, topic_id: next }; save(nf, job); const ne = publishNotification(nf, job, 'phase', 'execution_alert'); save(ne.file, { ...ne, created_at: new Date(old).toISOString() });
  const ids = new Set([id, next]); auditNotifications(f.broker, ids); auditNotifications(f.broker, ids);
  assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_alert').length, 1); assert.equal(notificationEvents(nf).length, 1);
  const group = Object.values(read(path.join(f.root, 'notification-alerts.json')).groups)[0]; assert.equal(group.jobs.length, 2);
  save(e.file.replace(/\.json$/, '.delivery.json'), { state: 'sending', created_at: new Date(Date.now() - 100000).toISOString() });
  auditNotifications(f.broker, ids); assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_alert').length, 1);
  assert.ok(Object.values(read(path.join(f.root, 'notification-alerts.json')).groups)[0].reasons.includes('outcome_unknown'));
  fs.unlinkSync(e.file.replace(/\.json$/, '.delivery.json'));
  await deliver(f.broker, id, async () => ({})); await deliver(f.broker, next, async () => ({}));
  auditNotifications(f.broker, ids); auditNotifications(f.broker, ids);
  assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_recovered').length, 0);
  assert.equal(Object.values(read(path.join(f.root, 'notification-alerts.json')).groups)[0].state, 'resolved');
});
test('recovery before an alert was sent suppresses stale model wakeups and does not recurse', async t => {
  const f = fixture(t), e = f.emit('phase', 'execution_alert'); save(e.file, { ...e, created_at: new Date(Date.now() - 70000).toISOString() });
  const ids = new Set([id]); auditNotifications(f.broker, ids);
  const alert = notificationEvents(f.file).find(e => e.kind === 'notification_alert');
  save(e.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted' }); auditNotifications(f.broker, ids);
  assert.equal(read(alert.file.replace(/\.json$/, '.delivery.json')).state, 'superseded');
  assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_recovered').length, 0);
  const ledger = auditNotifications(f.broker, ids); assert.equal(Object.values(ledger.groups)[0].state, 'resolved');
});
test('watch failure retains reconciliation, reattaches and delivers a later terminal', async t => {
  const f = fixture(t); const callback = dropWatch(t, f.broker.jobs); let calls = 0;
  const w = watch(f.broker, async () => { calls++; return {}; }, { reconcileMs: 25 }); t.after(() => w.close());
  await sleep(90); assert.equal(calls, 0); assert.equal(fs.existsSync(path.join(f.root, 'notification-alerts.json')), false);
  callback.fail(new Error('fixture watcher failure'));
  const health = read(path.join(f.root, 'notification-health.json')); assert.equal(health.closed, false); assert.equal(health.watch_online, false); assert.equal(health.watch_error, 'fixture watcher failure');
  save(f.file, { ...f.job, status: 'completed' }); f.emit('terminal', 'terminal');
  await sleep(180); assert.equal(calls, 1); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
  const recovered = read(path.join(f.root, 'notification-health.json'));
  assert.equal(recovered.closed, false); assert.equal(recovered.watch_online, true); assert.equal(recovered.watch_error, null); assert.ok(recovered.watch_recovered_at);
});
test('structured decisions survive persistence, include real options and do not auto-select', t => {
  const f = fixture(t, 'needs_input');
  const handoff = finalHandoff('[CODEX_NEEDS_INPUT]\n' + JSON.stringify({ question: '选工作树还是等待？', options: ['工作树：隔离修改', '等待：复用当前目录'], recommendation: '等待', completed: '已定位重叠范围' }));
  save(f.file, { ...f.job, handoff }); const event = f.emit('terminal', 'terminal'); const message = eventMessage(read(f.file), event);
  assert.deepEqual(new Broker({ data: f.root }).receipt(id).handoff, handoff);
  assert.match(message, /选工作树还是等待/); assert.match(message, /工作树：隔离修改/); assert.match(message, /不得默认选推荐项/); assert.ok(message.includes('原 topic_id/session_id'));
  assert.equal(finalHandoff('日志中引用 [CODEX_NEEDS_INPUT] 不应暂停'), null);
  assert.equal(finalHandoff('  [CODEX_NEEDS_INPUT] 请确认A或B').kind, 'needs_input');
  const blocked = finalHandoff('[CODEX_BLOCKED] 执行约束要求保留原文件，原文件未修改；候选完成不代表已经应用。');
  const blockedMessage = eventMessage(f.job, { ...event, status: 'blocked', handoff: blocked });
  assert.equal(blocked.kind, 'blocked'); assert.match(blockedMessage, /状态=blocked/); assert.match(blockedMessage, /原文件未修改/);
});

test('default reconciliation is fifteen seconds and an empty outbox does not send a model heartbeat', t => {
  const f = fixture(t); let calls = 0;
  const w = watch(f.broker, async () => { calls++; return {}; });
  try { assert.equal(read(path.join(f.root, 'notification-health.json')).interval_ms, 15000); assert.equal(calls, 0); }
  finally { w.close(); }
});

test('background notices report continued custody and unknown observations without redispatch', t => {
  const f = fixture(t, 'waiting_background');
  for (const kind of ['monitoring_alert']) {
    const detail = '进程查询暂不可用；原命令继续托管，未终止或重启。';
    const event = f.emit(kind, kind, detail);
    assert.equal(notificationPolicy(f.job, event), 'send');
    const message = eventMessage(f.job, event);
    assert.match(message, /先简短反馈/);
    assert.match(message, /不调用 codex_run/);
    assert.match(message, /观测不可用不等于进程已退出/);
    assert.ok(message.includes(detail));
    assert.doesNotMatch(message, /执行器已退出/);
  }
  const retired = f.emit('retired-wait', 'background_status', '旧版等待提醒');
  assert.equal(notificationPolicy(f.job, retired), 'silent');
  assert.equal(notificationPolicy(f.job, { ...retired, schema: undefined }), 'silent');
});

test('slow recipient does not block another conversation and same-chat deliveries remain serial', async t => {
  const f = fixture(t), second = 'bbbbbbbbbbbbbbbbbbbbbbbb', other = 'cccccccccccccccccccccccc';
  for (const [jobId, recipient] of [[second, chat], [other, '33333333-3333-3333-3333-333333333333']]) {
    const file = f.broker.jobPath(jobId); fs.mkdirSync(path.dirname(file));
    const job = { ...f.job, job_id: jobId, topic_id: jobId, conversation_id: recipient };
    save(file, job); publishNotification(file, job, 'alert', 'execution_alert');
  }
  f.emit('alert', 'execution_alert');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  let activeInChat = 0, maxInChat = 0;
  const w = watch(f.broker, async recipient => {
    calls.push(recipient);
    if (recipient === chat) {
      activeInChat++; maxInChat = Math.max(maxInChat, activeInChat);
      await gate; activeInChat--;
    }
    return {};
  }, { reconcileMs: 60000 });
  t.after(() => { release(); w.close(); });
  await changed(f.broker.jobs, () => w.reconcile(), () => notificationSummary(f.broker.jobPath(other)).latest.state === 'accepted');
  assert.equal(calls.filter(c => c === chat).length, 1);
  assert.equal(maxInChat, 1);
  await changed(f.broker.jobs, () => release(), () => notificationSummary(f.broker.jobPath(second)).latest.state === 'accepted');
  assert.equal(maxInChat, 1); assert.equal(calls.length, 3);
});

test('native delivery concurrency is bounded without limiting background jobs', async t => {
  const f = fixture(t); let release, active = 0, maximum = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const ids = [];
  for (let n = 1; n <= 7; n++) {
    const jobId = String(n).repeat(24), file = f.broker.jobPath(jobId);
    const job = { ...f.job, job_id: jobId, topic_id: jobId, conversation_id: `${String(n).repeat(8)}-1111-1111-1111-111111111111` };
    fs.mkdirSync(path.dirname(file)); save(file, job); publishNotification(file, job, 'alert', 'execution_alert'); ids.push(jobId);
  }
  const w = watch(f.broker, async () => {
    active++; maximum = Math.max(maximum, active); await gate; active--; return {};
  }, { reconcileMs: 60000 });
  t.after(() => { release(); w.close(); });
  assert.equal(active, 4);
  await changed(f.broker.jobs, () => release(), () => ids.every(id => notificationSummary(f.broker.jobPath(id)).latest.state === 'accepted'));
  assert.equal(maximum, 4);
});

test('plan refusal keeps executor reasons distinct, requires a human choice and tolerates legacy/malformed output', t => {
  const f = fixture(t, 'blocked');
  const payload = { original_plan: '直接播放', reason: '缺少画面显示通路', impact: '原目标不能交付', question: '继续补齐还是修改目标？', options: ['补齐：保留原目标', '修改：接受额外等待'], recommendation: '补齐', completed: '已核对代码' };
  const handoff = finalHandoff('[CODEX_PLAN_REJECTED]\n```json\n' + JSON.stringify(payload) + '\n```');
  assert.equal(handoff.kind, 'blocked'); assert.equal(handoff.requires_user_decision, true);
  for (const key of ['original_plan', 'reason', 'impact']) assert.equal(handoff[key], payload[key]);
  save(f.file, { ...f.job, handoff }); const event = f.emit('terminal', 'terminal'), message = eventMessage(read(f.file), event);
  assert.deepEqual(new Broker({ data: f.root }).result(id).handoff, handoff);
  for (const text of ['方案被执行端拒绝', payload.original_plan, payload.reason, payload.impact, ...payload.options, '不得掩盖拒绝', 'plan_decision.refusal_job_id=']) assert.ok(message.includes(text), text);
  const draft = message.match(/<用户通知草稿>([\s\S]*?)<\/用户通知草稿>/)[1];
  assert.ok(!draft.includes('refusal_job_id=')); assert.ok(!draft.includes('Codex建议'), 'Recommendation is not the executor reason or human answer');
  assert.equal(finalHandoff('[CODEX_BLOCKED] 旧式明确拒绝').requires_user_decision, true);
  assert.equal(finalHandoff('[CODEX_PLAN_REJECTED] { malformed').requires_user_decision, true);
  assert.equal(finalHandoff('[CODEX_NEEDS_INPUT] {"decision_scope":"plan","question":"改目标吗？"}').requires_user_decision, true);
  assert.equal(finalHandoff('[CODEX_NEEDS_INPUT] 补充一个路径').requires_user_decision, undefined);
  assert.equal(finalHandoff('测试日志引用 [CODEX_PLAN_REJECTED] 不应触发'), null);
  assert.equal(finalHandoff('编译报错，正在修复'), null);
});

test('an unacknowledged refusal notice is not erased by a newer job, restart delivery stays deduplicated', async t => {
  const f = fixture(t, 'blocked'), handoff = finalHandoff('[CODEX_PLAN_REJECTED] 方案不能达到目标');
  save(f.file, { ...f.job, created_at: '2000-01-01T00:00:00.000Z', handoff }); f.emit('terminal', 'terminal');
  const next = 'bbbbbbbbbbbbbbbbbbbbbbbb'; fs.mkdirSync(path.dirname(f.broker.jobPath(next)));
  save(f.broker.jobPath(next), { ...f.job, job_id: next, status: 'completed', created_at: '2001-01-01T00:00:00.000Z' });
  let sends = 0;
  assert.equal(await deliver(new Broker({ data: f.root }), id, async (recipient, message) => { sends++; assert.equal(recipient, chat); assert.match(message, /方案被执行端拒绝/); return {}; }), true);
  assert.equal(await deliver(new Broker({ data: f.root }), id, async () => { sends++; return {}; }), false);
  assert.equal(sends, 1); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
});

test('execution policy reports retain facts and unknowns, parse trailing JSON notes and never become plan approval', t => {
  const payload = { blocked_action: '隔离原型启动', reason: 'Rejected: blocked by policy', reported_cause: '猜测：审批参数', known_facts: ['完整访问'], unknowns: ['拒绝规则'], affected_checks: ['音画同步'], completed: ['已构建', '未实机验证'], blocker_type: 'execution_policy', decision_scope: 'plan' };
  const h = finalHandoff('[CODEX_NEEDS_INPUT]\n```json\n' + JSON.stringify(payload) + '\n```\n原始证据仍在日志中。');
  assert.equal(h.kind, 'execution_blocked'); assert.equal(h.requires_user_decision, undefined); assert.equal(h.completed, '已构建\n未实机验证');
  const block = executionBlock(h, '', id); assert.equal(block.source, 'executor_report'); assert.equal(block.cause_status, 'unverified'); assert.equal(block.reported_cause, payload.reported_cause); assert.equal(block.auto_retry_allowed, false);
  assert.equal(finalHandoff('[CODEX_EXECUTION_BLOCKED] malformed {').kind, 'execution_blocked');
  assert.equal(finalHandoff('[CODEX_PLAN_REJECTED]\n' + JSON.stringify(payload)).requires_user_decision, true, 'Do not hide an independent plan refusal');
  assert.equal(finalHandoff('引用 [CODEX_EXECUTION_BLOCKED] 不应触发'), null);
  assert.equal(executionBlock(null, 'a successful command printed Rejected: blocked by policy'), null);
});

test('only a native router execution-denial log is machine evidence; it does not prove a specific root cause', t => {
  const line = '2026-11-01T03:33:17.760090Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected: blocked by policy" }';
  const block = executionBlock(null, line, id); assert.equal(block.source, 'cli_stderr'); assert.equal(block.cause_status, 'unverified'); assert.equal(block.blocked_job_id, id);
  for (const text of [line.replace('ERROR', 'WARN'), line.replace('codex_core::tools::router', 'unrelated'), 'quoted ' + line, 'Rejected: blocked by policy']) assert.equal(executionBlock(null, text), null);
  assert.equal(executionBlock(null, line.replace('blocked by policy', 'path not found')), null);
  assert.equal(executionBlock(null, line + 'x'.repeat(4000)).raw_excerpt_truncated, true);
});

test('execution-policy notifications preserve the plan, do not ask a new plan choice and survive later diagnosis', async t => {
  const f = fixture(t, 'execution_blocked'), h = finalHandoff('[CODEX_EXECUTION_BLOCKED]\n{"blocked_action":"隔离原型启动","reason":"Rejected: blocked by policy","affected_checks":["连续播放"]}'), block = executionBlock(h, '', id);
  save(f.file, { ...f.job, created_at: '2000-01-01T00:00:00.000Z', handoff: h, execution_block: block }); const event = f.emit('terminal', 'terminal');
  assert.deepEqual(event.execution_block, block); assert.deepEqual(new Broker({ data: f.root }).receipt(id).execution_block, block);
  const message = eventMessage(read(f.file), event), draft = message.match(/<用户通知草稿>([\s\S]*?)<\/用户通知草稿>/)[1];
  for (const text of ['执行策略受阻', '原方案保留', '隔离原型启动', '连续播放']) assert.ok(draft.includes(text));
  assert.ok(!draft.includes('方案被执行端拒绝')); assert.ok(!draft.includes('选择')); assert.match(message, /不自动重试/); assert.match(message, /不是权限授予/);
  const next = 'b'.repeat(24); fs.mkdirSync(path.dirname(f.broker.jobPath(next)));
  const diagnostic = { ...f.job, job_id: next, status: 'completed', created_at: '2001-01-01T00:00:00.000Z', execution_followup: { intent: 'diagnose', blocked_job_ids: [id] }, execution_constraints: [block] }; save(f.broker.jobPath(next), diagnostic);
  assert.equal(await deliver(f.broker, id, async () => ({})), true); assert.equal(await deliver(new Broker({ data: f.root }), id, async () => { throw Error('duplicate'); }), false);
  assert.match(eventMessage(diagnostic, { ...event, status: 'completed', execution_block: null, handoff: null }), /原操作仍受阻/);
});

test('blocked and failed user drafts show the actual error, progress and next action before diagnosis', t => {
  const f = fixture(t, 'execution_blocked');
  const handoff = finalHandoff('[CODEX_EXECUTION_BLOCKED]\n' + JSON.stringify({ blocked_action: '启动隔离原型', reason: 'CreateProcess: Rejected: blocked by policy', completed: ['原型构建完成', '模块测试通过'], affected_checks: ['连续播放', '音画同步'], unknowns: ['具体规则尚未确认'] }));
  const execution_block = executionBlock(handoff, '', id), job = { ...f.job, handoff, execution_block };
  const message = eventMessage(job, { ...f.emit('terminal', 'terminal'), handoff, execution_block });
  const draft = message.match(/<用户通知草稿>([\s\S]*?)<\/用户通知草稿>/)[1];
  for (const text of ['启动隔离原型', 'CreateProcess: Rejected: blocked by policy', '原型构建完成', '模块测试通过', '连续播放', '音画同步', '未恢复', '下一步', '具体规则尚未确认']) assert.ok(draft.includes(text), text);
  assert.match(message, /先反馈，再排查/); assert.match(message, /失败、受阻、暂停或需要用户选择不受三行限制/); assert.doesNotMatch(draft, /job_id|event_id|known_facts|选择方案/);
  const failed = eventMessage({ ...f.job, status: 'failed', error: 'link.exe exited with code 1120' }, { ...f.emit('failed', 'terminal'), status: 'failed' });
  assert.match(failed.match(/<用户通知草稿>([\s\S]*?)<\/用户通知草稿>/)[1], /link.exe exited with code 1120/);
});

test('matching terminal evidence repairs legacy status overwrite without rewriting or replaying accepted notices', async t => {
  const f = fixture(t, 'execution_blocked'), handoff = finalHandoff('[CODEX_EXECUTION_BLOCKED]\n{"reason":"Rejected: blocked by policy","blocked_action":"隔离原型启动"}');
  const job = { ...f.job, handoff, execution_block: executionBlock(handoff, '', id), execution_state: 'policy_blocked', verification_state: 'blocked' }; save(f.file, job);
  fs.writeFileSync(path.join(path.dirname(f.file), 'result.txt'), '[CODEX_EXECUTION_BLOCKED]\n{"reason":"Rejected: blocked by policy"}', 'utf8');
  const event = f.emit('terminal', 'terminal'); await deliver(f.broker, id, async () => ({}));
  const eventBytes = fs.readFileSync(event.file), deliveryFile = event.file.replace(/\.json$/, '.delivery.json'), deliveryBytes = fs.readFileSync(deliveryFile);
  save(f.file, { ...job, status: 'failed', error: 'Worker exited before recording completion', ended_at: new Date().toISOString() });
  const restarted = new Broker({ data: f.root }), recovered = restarted.get(id);
  assert.equal(recovered.status, 'execution_blocked'); assert.equal(recovered.error, 'Rejected: blocked by policy'); assert.equal(recovered.ended_at, event.created_at);
  assert.equal(recovered.state_recovery.evidence_event_id, event.event_id); assert.equal(recovered.state_recovery.previous_error, 'Worker exited before recording completion');
  assert.equal(await deliver(restarted, id, async () => { throw Error('Must not replay accepted notice'); }), false);
  assert.deepEqual(fs.readFileSync(event.file), eventBytes); assert.deepEqual(fs.readFileSync(deliveryFile), deliveryBytes);
  save(f.file, { ...job, status: 'failed', error: 'independent worker failure' }); assert.equal(restarted.get(id).status, 'failed');
  save(f.file, { ...job, topic_id: 'b'.repeat(24), status: 'failed', error: 'Worker exited before recording completion' }); assert.equal(restarted.get(id).status, 'failed');
});

test('a dead worker keeps a saved refusal or question and raw stderr instead of a generic crash message', t => {
  const f = fixture(t), dir = path.dirname(f.file), stale = { ...f.job, worker_pid: 2147483647, created_at: '2000-01-01T00:00:00Z' };
  save(f.file, stale); fs.writeFileSync(path.join(dir, 'result.txt'), '[CODEX_EXECUTION_BLOCKED]\n{"reason":"Rejected: blocked by policy","completed":["已构建"]}', 'utf8');
  const recovered = f.broker.get(id); assert.equal(recovered.status, 'execution_blocked'); assert.equal(recovered.handoff.completed, '已构建'); assert.equal(recovered.error, 'Rejected: blocked by policy'); assert.match(recovered.worker_error, /Worker exited/);
  save(f.file, stale); fs.writeFileSync(path.join(dir, 'result.txt'), '[CODEX_NEEDS_INPUT]\n{"question":"是否关闭正在播放的窗口？","options":["保留窗口","稍后验收"]}', 'utf8');
  assert.equal(f.broker.get(id).status, 'needs_input'); assert.deepEqual(f.broker.get(id).handoff.options, ['保留窗口', '稍后验收']);
  save(f.file, stale); fs.unlinkSync(path.join(dir, 'result.txt')); fs.writeFileSync(path.join(dir, 'stderr.log'), 'compiler fixture: missing runtime DLL', 'utf8');
  const failed = f.broker.get(id); assert.equal(failed.status, 'failed'); assert.equal(failed.error, 'compiler fixture: missing runtime DLL');
});

test('liveness recovery re-reads terminal state under claim before writing a crash fallback', t => {
  const f = fixture(t, 'completed'), terminalBytes = fs.readFileSync(f.file), readFile = fs.readFileSync; let stale = true;
  fs.readFileSync = (file, ...args) => {
    if (path.resolve(String(file)) === f.file && stale) { stale = false; return JSON.stringify({ ...f.job, status: 'running', worker_pid: 2147483647, created_at: '2000-01-01T00:00:00Z' }); }
    return readFile(file, ...args);
  };
  try { assert.equal(f.broker.get(id).status, 'completed'); assert.deepEqual(readFile(f.file), terminalBytes); }
  finally { fs.readFileSync = readFile; }
});

test('health allows three reconciliation intervals before declaring the notifier stale', t => {
  const f = fixture(t), previous = process.env.CODEX_EXECUTOR_DATA;
  process.env.CODEX_EXECUTOR_DATA = f.root;
  try {
    save(path.join(f.root, 'notification-host.json'), { pid: process.pid });
    const health = { interval_ms: 15000, closed: false, checked_at: new Date(Date.now() - 30000).toISOString() };
    save(path.join(f.root, 'notification-health.json'), health);
    let service = notificationSummary(f.file).service;
    assert.equal(service.health_window_ms, 45000); assert.equal(service.online, true);
    save(path.join(f.root, 'notification-health.json'), { ...health, checked_at: new Date(Date.now() - 46000).toISOString() });
    service = notificationSummary(f.file).service; assert.equal(service.online, false);
  } finally { if (previous === undefined) delete process.env.CODEX_EXECUTOR_DATA; else process.env.CODEX_EXECUTOR_DATA = previous; }
});
test('a CLI terminal with unfinished commands explicitly reports background uncertainty', t => {
  const f = fixture(t, 'completed'); save(f.file, { ...f.job, execution_state: 'background_unconfirmed', verification_state: 'pending', background_commands: [{ item_id: 'test1', command: 'cargo test -p fixture', state: 'exit_unconfirmed' }] });
  const event = f.emit('terminal', 'terminal'), message = eventMessage(read(f.file), event);
  assert.match(message, /后台执行尚未确认结束/); assert.match(message, /cargo test/); assert.match(message, /不能把CLI退出0当成测试通过/);
});

test('a crashed schema2 worker receives one terminal notice, not silence or task replay', async t => {
 const f=fixture(t); fs.writeFileSync(path.join(path.dirname(f.file),'worker-error.txt'),'fixture worker crash'); let calls=0;
 const w=watch(f.broker,async(_,text)=>{calls++;assert.match(text,/状态=failed/);return{}},{reconcileMs:25});t.after(()=>w.close());
 await sleep(180);assert.equal(read(f.file).status,'failed');assert.equal(notificationEvents(f.file).filter(e=>e.kind==='terminal').length,1);assert.equal(calls,1);
});
test('an orphaned child is an inspect-only alert, not cancelled or redispatched', async t => {
 const f=fixture(t);save(f.file,{...f.job,worker_pid:2147483647,child_pid:process.pid,created_at:new Date(Date.now()-60000).toISOString()});let calls=0;
 const w=watch(f.broker,async(_,text)=>{calls++;assert.match(text,/不重派、不盲目终止PID/);return{}},{reconcileMs:25});t.after(()=>w.close());
 await sleep(180);assert.equal(notificationEvents(f.file).filter(e=>e.kind==='execution_alert').length,1);assert.equal(calls,1);
});

test('terminal status before terminal publication cannot retire the job from reconciliation', async t => {
 const f=fixture(t);f.emit('phase','execution_alert');dropWatch(t,f.broker.jobs);let release,calls=0;
 const w=watch(f.broker,async()=>{calls++;if(calls===1)await new Promise(r=>{release=r});return{}},{reconcileMs:25});t.after(()=>w.close());
 await sleep(40);assert.equal(typeof release,'function');save(f.file,{...f.job,status:'completed'});release();
 await sleep(180);const terminal=notificationEvents(f.file).find(e=>e.kind==='terminal');assert.ok(terminal);assert.equal(notificationSummary(f.file).latest.state,'accepted');assert.equal(calls,2);
 f.emit('terminal','terminal');await sleep(80);assert.equal(calls,2);
});

test('routine events stay durable but silent, never trigger alarms, and do not hide decisions', async t => {
  const f = fixture(t); let calls = 0;
  for (const kind of ['started', 'files_changed', 'phase_started', 'phase_finished', 'waiting_capacity', 'resumed', 'recovered', 'progress', 'notification_recovered']) {
    const event = f.emit(kind, kind, 'fixture');
    save(event.file, { ...event, created_at: new Date(Date.now() - 70000).toISOString() });
  }
  auditNotifications(f.broker, new Set([id]));
  assert.equal(fs.existsSync(path.join(f.root, 'notification-alerts.json')), false);
  await deliver(f.broker, id, async () => { calls++; return {}; });
  assert.equal(calls, 0); assert.equal(notificationEvents(f.file).length, 9);
  assert.equal(notificationSummary(f.file).pending, 0);
  for (const e of notificationEvents(f.file)) assert.equal(read(e.file.replace(/\.json$/, '.delivery.json')).state, 'suppressed');
  save(f.file, { ...f.job, status: 'needs_input', handoff: { question: '保留哪一份？', options: ['甲', '乙'] } });
  f.emit('decision', 'terminal');
  await deliver(f.broker, id, async (_, text) => { calls++; assert.match(text, /保留哪一份/); assert.match(text, /不得默认选推荐项/); return {}; });
  assert.equal(calls, 1);
});

test('continuation and stale startup links are silent; first fresh chat and diagnostics still send', async t => {
  const f = fixture(t), event = f.emit('session', 'session_ready'); let calls = 0;
  assert.equal(notificationPolicy(f.job, event), 'send');
  assert.equal(notificationPolicy({ ...f.job, parent_job_id: id }, event), 'silent');
  assert.equal(notificationPolicy({ ...f.job, resumed_session: true }, event), 'silent');
  assert.equal(notificationPolicy(f.job, event, Date.parse(event.created_at) + 120001), 'silent');
  save(f.file, { ...f.job, parent_job_id: id });
  await deliver(f.broker, id, async () => { calls++; return {}; });
  assert.equal(calls, 0);
  for (const kind of ['notification_check', 'parallel_check', 'subagent_check']) f.emit(kind, kind);
  await deliver(f.broker, id, async () => { calls++; return {}; });
  assert.equal(calls, 2);
});

test('silent policy preserves unknown prior sends and never blindly replays them', async t => {
  const f = fixture(t), event = f.emit('phase', 'phase_finished'); let calls = 0;
  save(event.file.replace(/\.json$/, '.delivery.json'), { state: 'sending' });
  await deliver(f.broker, id, async () => { calls++; return {}; });
  assert.equal(calls, 0); assert.equal(notificationSummary(f.file).latest.state, 'uncertain');
  auditNotifications(f.broker, new Set([id]));
  assert.equal(fs.existsSync(path.join(f.root, 'notification-alerts.json')), false);
  await deliver(f.broker, id, async () => { calls++; return {}; }, { reconcile: async () => true });
  assert.equal(calls, 0); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
});

test('startup watcher creation failure still discovers new terminal jobs through local checks', async t => {
  const f = fixture(t), original = fs.watch; let calls = 0;
  fs.watch = () => { throw new Error('watch unavailable'); };
  t.after(() => { fs.watch = original; });
  const stderr = process.stderr.write; process.stderr.write = () => true; t.after(() => { process.stderr.write = stderr; });
  const w = watch(f.broker, async () => { calls++; return {}; }, { reconcileMs: 25 }); t.after(() => w.close());
  save(f.file, { ...f.job, status: 'completed' }); f.emit('terminal', 'terminal');
  const next = 'bbbbbbbbbbbbbbbbbbbbbbbb', nextFile = f.broker.jobPath(next); fs.mkdirSync(path.dirname(nextFile));
  const job = { ...f.job, job_id: next, topic_id: next, status: 'completed' }; save(nextFile, job); publishNotification(nextFile, job, 'terminal', 'terminal');
  await sleep(180);
  assert.equal(calls, 2); assert.equal(notificationSummary(nextFile).latest.state, 'accepted');
  const health = read(path.join(f.root, 'notification-health.json')); assert.equal(health.closed, false); assert.equal(health.watch_online, false);
});

test('compact notifications use event time, distinguish dates/delay and bound result claims', t => {
  const f = fixture(t), job = { ...f.job, cwd: path.join(f.root, 'example'), topic: '播放验收', settings: { notification_timezone: 'Asia/Shanghai' } };
  const now = Date.parse('2026-10-31T12:00:00Z');
  assert.equal(notificationHeading(job, { created_at: '2026-10-31T11:59:00Z' }, '已启动', now), '19:59 · 播放验收 · 已启动');
  assert.equal(notificationHeading(job, { created_at: '2026-10-30T11:59:00Z' }, '待验收', now), '10-30 19:59 · 播放验收 · 待验收（延迟送达）');
  const message = eventMessage(job, f.emit('terminal', 'terminal'));
  assert.match(message, /最多三行/); assert.match(message, /单条命令退出0不能扩写成全部测试通过/);
  assert.match(message, /静默续接/); assert.match(message, /问题和选项/);
});

test('delivering the original result suppresses an alarm that became stale in the same drain', async t => {
  const f = fixture(t, 'completed'), event = f.emit('terminal', 'terminal');
  save(event.file, { ...event, created_at: new Date(Date.now() - 70000).toISOString() });
  auditNotifications(f.broker, new Set([id])); let calls = 0;
  await deliver(f.broker, id, async (_, message) => { calls++; assert.match(message, /事件=terminal/); return {}; });
  assert.equal(calls, 1);
  const alert = notificationEvents(f.file).find(e => e.kind === 'notification_alert');
  assert.equal(read(alert.file.replace(/\.json$/, '.delivery.json')).state, 'superseded');
  auditNotifications(f.broker, new Set([id]));
  assert.equal(Object.values(read(path.join(f.root, 'notification-alerts.json')).groups)[0].state, 'resolved');
});

test('notification checks stay local, including queued old checks, without a model acknowledgment', async t => {
  const f = fixture(t), event = f.emit('check', 'notification_check'); let calls = 0;
  save(event.file.replace(/\.json$/, '.delivery.json'), { state: 'not_sent', attempts: 2 });
  await deliver(f.broker, id, async () => { calls++; return {}; });
  assert.equal(calls, 0); assert.equal(notificationSummary(f.file).latest.state, 'suppressed');
  assert.equal(notificationPolicy(f.job, { ...event, schema: undefined }), 'silent');
  assert.doesNotMatch(eventMessage(f.job, event), /只回复.*通知已收到/);
});

test('terminal notices carry actual result content and separate it from routing codes', async t => {
  const f = fixture(t, 'completed');
  fs.writeFileSync(path.join(path.dirname(f.file), 'result.txt'), '已完成合集收藏的事务处理与跨季预热；真实窗口播放验证尚未完成。\n\njob_id: ' + id, 'utf8');
  f.emit('terminal', 'terminal'); let notice;
  await deliver(f.broker, id, async (_, message) => { notice = message; return {}; });
  const content = notice.match(/<用户通知草稿>\n([\s\S]*?)\n<\/用户通知草稿>/)[1];
  assert.match(content, /已完成合集收藏的事务处理与跨季预热/);
  assert.match(content, /真实窗口播放验证尚未完成/);
  assert.doesNotMatch(content, /job_id|event_id|sequence|phase_started|aaaaaaaaaaaaaaaaaaaaaaaa|fixture-root/);
  assert.match(notice, /必须先领取回执并核验/);
});

test('question notifications contain completed work, the concrete question and all choices', t => {
  const f = fixture(t, 'needs_input'), handoff = { completed: '已完成跨季预热实现', question: '当前窗口正在播放，何时执行播放验收？', options: ['现在关闭当前窗口后验收', '保留窗口，稍后验收'] };
  const message = eventMessage(f.job, { ...f.emit('terminal', 'terminal'), handoff });
  const content = message.match(/<用户通知草稿>\n([\s\S]*?)\n<\/用户通知草稿>/)[1];
  assert.match(content, /已完成跨季预热实现/); assert.match(content, /何时执行播放验收/);
  for (const option of handoff.options) assert.ok(content.includes(option));
  assert.doesNotMatch(content, /job_id|event_id|状态=needs_input/);
});

test('notification verification CLI confirms local suppression without sending into the chat', async t => {
  const f = fixture(t); save(f.file, { ...f.job, cwd: f.root }); let sends = 0;
  const configFile = path.join(f.root, 'mcp.json');
  save(configFile, { mcpServers: { 'codex-executor': { command: process.execPath, args: [path.resolve(__dirname, '../src/server.cjs')], env: { CODEX_EXECUTOR_PROJECT: f.root, CODEX_EXECUTOR_DATA: f.root, CODEX_EXECUTOR_ENTRY: process.execPath, CODEX_EXECUTOR_PWSH: process.execPath } } } });
  const w = watch(f.broker, async () => { sends++; return {}; }, { reconcileMs: 25 }); t.after(() => w.close());
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(__dirname, '../scripts/verify.cjs'), '--config', configFile, '--receipt', id, '--notification-check'], { windowsHide: true });
    let stdout = '', stderr = ''; const timer = setTimeout(() => { child.kill(); reject(new Error('Local verification fixture timed out')); }, 30000);
    child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(stdout) : reject(new Error(stderr)); });
  });
  assert.match(output, /"delivery_state": "suppressed"/); assert.match(output, /"verified_local_only": true/);
  assert.equal(sends, 0); assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_check').length, 1);
});

test('a temporarily locked result is a known pre-send failure and retries without losing the outcome', async t => {
  const f = fixture(t, 'completed'), resultFile = path.join(path.dirname(f.file), 'result.txt');
  fs.writeFileSync(resultFile, '已完成收藏事务修复；播放验收尚未完成。', 'utf8'); f.emit('terminal', 'terminal');
  const original = fs.readFileSync; let locked = true, sends = 0;
  fs.readFileSync = (file, ...args) => {
    if (path.resolve(String(file)) === resultFile && locked) { locked = false; throw Object.assign(new Error('fixture locked result'), { code: 'EBUSY' }); }
    return original(file, ...args);
  };
  t.after(() => { fs.readFileSync = original; });
  await assert.rejects(deliver(f.broker, id, async () => { sends++; return {}; }, { retryDelays: [0, 0, 0] }), /fixture locked result/);
  assert.equal(sends, 0); assert.equal(notificationSummary(f.file).latest.state, 'not_sent');
  await deliver(f.broker, id, async (_, message) => { sends++; assert.match(message, /收藏事务修复/); return {}; });
  assert.equal(sends, 1); assert.equal(notificationSummary(f.file).latest.state, 'accepted');
});

test('deliver fast-exits on settled jobs, caches job index, and recordedReceipt indexes host events incrementally', async t => {
  const f = fixture(t, 'completed'), event = f.emit('terminal', 'terminal');
  // Seed 25 sibling historical jobs so any O(N^2) rescan is immediately caught by read counter.
  for (let i = 0; i < 25; i++) {
    const sid = i.toString(16).padStart(24, 'b');
    fs.mkdirSync(path.dirname(f.broker.jobPath(sid)), { recursive: true });
    save(f.broker.jobPath(sid), { ...f.job, job_id: sid, topic_id: sid, created_at: '2026-10-01T00:00:00.000Z' });
  }
  const jobIndex = createJobIndex(f.broker);
  await deliver(f.broker, id, async () => ({}), { jobIndex });
  assert.equal(notificationSummary(f.file).latest.state, 'accepted');

  // Once settled, subsequent deliver() calls MUST NOT re-read sibling job.json files at all.
  const origRead = fs.readFileSync;
  let siblingReads = 0;
  fs.readFileSync = (file, ...args) => {
    if (/b{20,}[0-9a-f]+[\\/]job\.json$/i.test(String(file))) siblingReads++;
    return origRead(file, ...args);
  };
  t.after(() => { fs.readFileSync = origRead; });
  assert.equal(await deliver(f.broker, id, async () => ({}), { jobIndex }), false);
  assert.equal(siblingReads, 0, 'Settled jobs must fast-exit without scanning sibling jobs');

  // Incremental receipt cache: parse once, skip unchanged files, retry partial writes once completed.
  const receipts = path.join(f.root, 'receipts-inc');
  fs.mkdirSync(receipts);
  for (let i = 0; i < 15; i++) {
    save(path.join(receipts, `other-${i}.json`), { error: '', payload: { sendMessage: { recipientId: '33333333-3333-3333-3333-333333333333', content: 'unrelated' } } });
  }
  fs.writeFileSync(path.join(receipts, 'partial.json'), '{"incomplete":', 'utf8');
  const receiptCache = createReceiptCache();
  assert.equal(recordedReceipt(receipts, event, receiptCache), false);
  assert.equal(receiptCache.hasUnparsed, true);

  let receiptReads = 0;
  fs.readFileSync = (file, ...args) => {
    if (String(file).startsWith(receipts)) receiptReads++;
    return origRead(file, ...args);
  };
  // Finish writing partial.json with matching receipt (even without changing directory mtime)
  save(path.join(receipts, 'partial.json'), { error: '', payload: { sendMessage: { recipientId: chat, content: eventMessage(f.job, event) } } });
  assert.equal(recordedReceipt(receipts, event, receiptCache), true);
  assert.equal(receiptReads, 1, 'Only the previously unparsed file should be read');
  assert.equal(receiptCache.hasUnparsed, false);

  receiptReads = 0;
  assert.equal(recordedReceipt(receipts, event, receiptCache), true);
  assert.equal(receiptReads, 0, 'Unchanged receipt directory must be answered from memory with zero disk reads');
});

test('broker.get on already-orphaned job does not rewrite job.json or trigger fs.watch feedback loop', async t => {
  const f = fixture(t);
  save(f.file, { ...f.job, status: 'orphaned', background_wait: { id: 'bg-1' }, worker_pid: 2147483647, created_at: new Date(Date.now() - 60000).toISOString(), error: 'Worker exited during owned background wait; preserve registration and session, never replay the command' });
  const origWrite = fs.writeFileSync;
  let jobWrites = 0;
  fs.writeFileSync = (file, ...args) => {
    if (String(file).includes('job.json')) jobWrites++;
    return origWrite(file, ...args);
  };
  t.after(() => { fs.writeFileSync = origWrite; });
  assert.equal(f.broker.get(id).status, 'orphaned');
  assert.equal(f.broker.get(id).status, 'orphaned');
  assert.equal(jobWrites, 0, 'Repeated broker.get() on an already-orphaned job must never rewrite job.json');
});

test('deliverEvent on already-uncertain event performs zero claim or disk writes when unreconciled', async t => {
  const f = fixture(t, 'completed'), event = f.emit('terminal', 'terminal');
  const dfile = event.file.replace(/\.json$/, '.delivery.json');
  save(dfile, { state: 'uncertain', event_id: event.event_id, action_required: 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.' });
  const origWrite = fs.writeFileSync, origMkdir = fs.mkdirSync;
  let diskMut = 0;
  fs.writeFileSync = (p, ...a) => { if (String(p).includes(path.dirname(dfile))) diskMut++; return origWrite(p, ...a); };
  fs.mkdirSync = (p, ...a) => { if (String(p).includes(path.dirname(dfile))) diskMut++; return origMkdir(p, ...a); };
  t.after(() => { fs.writeFileSync = origWrite; fs.mkdirSync = origMkdir; });
  assert.equal(await deliver(f.broker, id, async () => { throw Error('must not send'); }, { reconcile: async () => false }), false);
  assert.equal(diskMut, 0, 'Already-uncertain event must not create .claim or rewrite delivery.json when still unreconciled');
});

test('schema-2 finalized job with pruned notifications dir never republishes terminal or falls back to legacy notice.json', async t => {
  const f = fixture(t, 'completed');
  // Simulate a completed schema-2 job whose worker already wrote notice.json, then notifications/ was externally pruned.
  save(path.join(path.dirname(f.file), 'notice.json'), {
    job_id: id, topic_id: id, conversation_id: chat, status: 'completed', created_at: new Date(Date.now() - 86400000).toISOString()
  });
  let sent = 0;
  const service = watch(f.broker, async () => { sent++; return { exit_code: 0 }; }, { reconcileMs: 5000 });
  t.after(() => service.close());
  await new Promise(r => setTimeout(r, 250));
  assert.equal(sent, 0, 'must never replay terminal or legacy notice for an already-finalized schema-2 job');
  assert.equal(notificationEvents(f.file).length, 0, 'adaptLegacy must not synthesize a duplicate terminal event');
  assert.equal(await deliver(f.broker, id, async () => { sent++; return { exit_code: 0 }; }), false);
  assert.equal(sent, 0);
});

test('watch async-bootstraps large settled job dirs without retiring >24h running jobs or blocking heartbeats', async t => {
  const f = fixture(t, 'running');
  const nowMs = Date.now();
  // Keep main job running for 36 hours with live worker_pid -> must NEVER be retired by age
  save(f.file, {
    ...f.job,
    status: 'running',
    worker_pid: process.pid,
    created_at: new Date(nowMs - 36 * 3600 * 1000).toISOString()
  });

  // Seed 42 already-settled completed historical jobs (>32 triggers async chunked bootstrap)
  for (let i = 0; i < 42; i++) {
    const sid = i.toString(16).padStart(24, 'c');
    const sPath = f.broker.jobPath(sid);
    fs.mkdirSync(path.dirname(sPath), { recursive: true });
    const sJob = {
      ...f.job,
      job_id: sid,
      topic_id: sid,
      status: 'completed',
      created_at: new Date(nowMs - (48 + i) * 3600 * 1000).toISOString(),
      ended_at: new Date(nowMs - (47 + i) * 3600 * 1000).toISOString()
    };
    save(sPath, sJob);
    const ev = publishNotification(sPath, sJob, 'terminal', 'terminal', 'done');
    save(ev.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: ev.event_id });
  }

  // Plus 1 completed job with an undelivered terminal event -> must still be discovered & delivered
  const pendingId = 'd'.repeat(24);
  const pPath = f.broker.jobPath(pendingId);
  fs.mkdirSync(path.dirname(pPath), { recursive: true });
  const pJob = {
    ...f.job,
    job_id: pendingId,
    topic_id: pendingId,
    status: 'completed',
    created_at: new Date(nowMs - 30 * 3600 * 1000).toISOString(),
    ended_at: new Date(nowMs - 1000).toISOString()
  };
  save(pPath, pJob);
  publishNotification(pPath, pJob, 'terminal', 'terminal', 'long-running task finished');

  const deliveredIds = [];
  const service = watch(f.broker, async (_recipient, message) => {
    const m = message.match(/\[CODEX_EVENT ([a-f0-9]{24})\]/);
    if (m) deliveredIds.push(m[1]);
    return { exit_code: 0 };
  }, { reconcileMs: 100, bootstrapBatchSize: 8 });
  t.after(() => service.close());

  const healthFile = path.join(f.root, 'notification-health.json');
  const deadline = Date.now() + 5000;
  let health = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(healthFile)) {
      health = read(healthFile);
      if (health.pending_bootstrap === 0 && deliveredIds.includes(pendingId) && health.tracked_jobs === 1) break;
    }
    await new Promise(r => setTimeout(r, 30));
  }
  assert.ok(health, 'notification-health.json must be written');
  assert.equal(health.pending_bootstrap, 0, 'async bootstrap must finish');
  assert.deepEqual(deliveredIds, [pendingId], 'only the undelivered terminal job must be sent');
  assert.equal(health.tracked_jobs, 1, '42 settled historical jobs + newly delivered job must retire, leaving ONLY the 36h running job tracked');

  // Verify the 36h running job is still actively watched: completing it now delivers terminal immediately!
  const doneLong = { ...read(f.file), status: 'completed', ended_at: new Date().toISOString() };
  save(f.file, doneLong);
  publishNotification(f.file, doneLong, 'terminal', 'terminal', '36h job completed');
  const deadline2 = Date.now() + 3000;
  while (Date.now() < deadline2 && !deliveredIds.includes(id)) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.ok(deliveredIds.includes(id), '36h long-running job must still deliver its terminal notification');

  // Verify createJobIndex replays compacting WAL -> active WAL with upsert semantics overwriting stale snapshot values
  const walId = 'e'.repeat(24);
  const walJobPath = f.broker.jobPath(walId);
  fs.mkdirSync(path.dirname(walJobPath), { recursive: true });
  save(walJobPath, { ...f.job, job_id: walId, topic_id: 'topic-latest', conversation_id: chat, created_at: new Date(nowMs).toISOString() });
  save(f.broker.indexFile, {
    schema: 1,
    jobs: {
      [walId]: { job_id: walId, topic_id: 'topic-stale-snap', conversation_id: chat, created_at: new Date(nowMs - 10000).toISOString() }
    }
  });
  fs.writeFileSync(f.broker.indexCompactingWalFile, JSON.stringify({ job_id: walId, entry: { topic_id: 'topic-compacting', conversation_id: chat, created_at: new Date(nowMs - 5000).toISOString() } }) + '\n', 'utf8');
  fs.writeFileSync(f.broker.indexWalFile, JSON.stringify({ job_id: walId, entry: { topic_id: 'topic-latest', conversation_id: chat, created_at: new Date(nowMs).toISOString() } }) + '\n', 'utf8');
  const idx = createJobIndex(f.broker);
  idx.sync(true);
  assert.equal(idx.entries.get(walId).topic_id, 'topic-latest', 'WAL upsert must overwrite stale snapshot and compacting WAL entries');
});

test('startQuotaSyncLoop decouples maintenance from quota lock and applies failure cooldown using consistent injected clock', async t => {
  const { startQuotaSyncLoop } = require('../src/notifier.cjs');
  const f = fixture(t);
  let clock = Date.now();
  let quotaCalls = 0;
  let maintCalls = 0;
  let releaseMaint = null;
  const fakeBroker = {
    settings: { project: f.root, data: f.root },
    jobs: path.join(f.root, 'jobs'),
    async quota() { quotaCalls += 1; return { engine: 'auto', call: quotaCalls }; }
  };
  const policyPath = path.join(f.root, 'routing-policy.json');
  save(policyPath, { schema: 1, maintenance: { auto_prune_enabled: true, auto_prune_interval_hours: 24 } });

  const loop = startQuotaSyncLoop(fakeBroker, {
    initialDelayMs: 60000,
    intervalMs: 120000,
    policyPath,
    dataRoots: [f.root],
    enableAutoPrune: true,
    maintenanceFailureBackoffMs: 120000,
    now: () => clock,
    runMaintenanceImpl: () => {
      maintCalls += 1;
      if (maintCalls === 1) {
        return new Promise(resolve => { releaseMaint = () => resolve({ ok: false, error: 'simulated failure' }); });
      }
      return Promise.resolve({ ok: true });
    }
  });
  t.after(() => loop.close());

  // 1) First tick starts slow maintenance; while maintenance is running, a second tick MUST still run broker.quota() without being blocked or spawning a 2nd maintenance!
  const p1 = loop.tick();
  await new Promise(r => setImmediate(r));
  const r2 = await loop.tick();
  assert.equal(r2.call, 2, 'subsequent quota tick must not be blocked while maintenance child is running');
  assert.equal(maintCalls, 1, 'must not spawn duplicate maintenance while one is already in flight');

  // 2) First maintenance fails -> enters 120s cooldown on injected clock
  releaseMaint();
  await p1;
  clock += 60000;
  await loop.tick();
  assert.equal(maintCalls, 1, 'failed maintenance must stay in cooldown before backoff expires');

  // 3) Once injected clock advances past 120s cooldown, maintenance runs again
  clock += 60001;
  await loop.tick();
  assert.equal(maintCalls, 2, 'maintenance must retry once failure cooldown expires');
});

test('settled-watch-cache skips re-reading unchanged settled jobs on restart, catches offline changes, and prunes deleted job entries', async t => {
  const { createBootstrapScheduler } = require('../src/notifier.cjs');
  const f = fixture(t);
  const chat = '33333333-3333-4333-8333-333333333333';
  const nowMs = Date.now();
  const settledId = 'c00000000000000000000001';
  const modifiedId = 'c00000000000000000000002';
  const deletedId = 'c00000000000000000000003';
  const runningId = 'c00000000000000000000004';

  for (const id of [settledId, modifiedId, deletedId]) {
    const jPath = f.broker.jobPath(id);
    fs.mkdirSync(path.dirname(jPath), { recursive: true });
    const job = {
      job_id: id, topic_id: id, status: 'completed', notification_schema: 2,
      conversation_id: chat,
      created_at: new Date(nowMs - 48 * 3600 * 1000).toISOString(),
      ended_at: new Date(nowMs - 47 * 3600 * 1000).toISOString(),
      cwd: f.project, settings: f.broker.settings
    };
    save(jPath, job);
    const evt = publishNotification(jPath, job, 'terminal', 'terminal', 'done');
    save(evt.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: evt.event_id });
  }
  const runPath = f.broker.jobPath(runningId);
  fs.mkdirSync(path.dirname(runPath), { recursive: true });
  save(runPath, {
    job_id: runningId, topic_id: runningId, status: 'running', notification_schema: 2,
    worker_pid: process.pid,
    conversation_id: chat,
    created_at: new Date(nowMs - 30 * 3600 * 1000).toISOString(),
    cwd: f.project, settings: f.broker.settings
  });

  // First boot populates settled-watch-cache.json with the 3 settled jobs only (never the >24h running job)
  const w1 = watch(f.broker, async () => ({ exit_code: 0 }), { reconcileMs: 60000 });
  w1.close();
  const dataDir = f.broker.settings.data;
  const cacheFile = path.join(dataDir, 'settled-watch-cache.json');
  assert.equal(fs.existsSync(cacheFile), true, 'settled-watch-cache.json must be persisted');
  const cache1 = read(cacheFile);
  assert.ok(cache1.entries[settledId], 'settled job must be cached');
  assert.ok(cache1.entries[modifiedId], 'second settled job must be cached');
  assert.ok(cache1.entries[deletedId], 'third settled job must be cached');
  assert.equal(cache1.entries[runningId], undefined, 'non-terminal >24h running job must never be cached as settled');

  // Offline changes while sidecar is stopped:
  // 1) Delete deletedId directory
  fs.rmSync(path.dirname(f.broker.jobPath(deletedId)), { recursive: true, force: true });
  // 2) Add a brand-new diagnostic notification file to modifiedId (touching notifications/ mtime)
  const modJob = f.broker.get(modifiedId);
  publishNotification(f.broker.jobPath(modifiedId), modJob, 'diag-check', 'parallel_check', 'offline check');

  // Second boot with spy on broker.get: settledId MUST be skipped via cache signature hit (0 reads of job.json)!
  const getCalls = new Map();
  const origGet = f.broker.get.bind(f.broker);
  f.broker.get = id => {
    getCalls.set(id, (getCalls.get(id) || 0) + 1);
    return origGet(id);
  };
  const sent = [];
  const w2 = watch(f.broker, async (recipient, message) => { sent.push({ recipient, message }); return { exit_code: 0 }; }, {
    reconcileMs: 60000,
    bootstrapScheduler: createBootstrapScheduler({ budgetMs: 40, yieldMs: 5 })
  });
  t.after(() => w2.close());

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && sent.length === 0) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(getCalls.get(settledId) || 0, 0, 'unchanged cached settled job must not call broker.get on restart');
  assert.equal(sent.length, 1, 'offline notification added to previously settled job must still be detected and delivered');
  assert.match(sent[0].message, new RegExp(modifiedId));

  w2.reconcile();
  const cache2 = read(cacheFile);
  assert.equal(cache2.entries[deletedId], undefined, 'deleted job directory must be evicted from settled-watch-cache.json');
  assert.ok(cache2.entries[settledId], 'unchanged settled job stays cached');
  assert.equal(cache2.entries[runningId], undefined, 'running job stays uncached');
});

test('pruneBridgeRuntimeCache cleans orphan entries from jobs-index.json, prune-state.json, and settled-watch-cache.json', t => {
  const { pruneBridgeRuntimeCache } = require('../src/routing-policy.cjs');
  const f = fixture(t);
  const nowMs = Date.now();
  const liveId = 'd00000000000000000000001';
  const ghostId = 'd00000000000000000000002';

  const livePath = f.broker.jobPath(liveId);
  fs.mkdirSync(path.dirname(livePath), { recursive: true });
  save(livePath, {
    job_id: liveId, topic_id: liveId, status: 'completed',
    created_at: new Date(nowMs - 3600 * 1000).toISOString(),
    ended_at: new Date(nowMs - 1800 * 1000).toISOString(),
    cwd: f.project, settings: f.broker.settings
  });
  const dataDir = f.broker.settings.data;
  save(path.join(dataDir, 'jobs-index.json'), {
    schema: 1,
    updated_at: new Date(nowMs).toISOString(),
    jobs: {
      [liveId]: { job_id: liveId, status: 'completed' },
      [ghostId]: { job_id: ghostId, status: 'completed' }
    }
  });
  save(path.join(dataDir, 'prune-state.json'), {
    schema: 1,
    entries: {
      [liveId]: { dm: 1, jm: 1, js: 1, je: 0, nm: 0, ne: 0, bm: 0, be: 0, d: 7, p: nowMs },
      [ghostId]: { dm: 1, jm: 1, js: 1, je: 0, nm: 0, ne: 0, bm: 0, be: 0, d: 7, p: nowMs }
    }
  });
  save(path.join(dataDir, 'settled-watch-cache.json'), {
    schema: 1,
    updated_at: new Date(nowMs).toISOString(),
    entries: {
      [liveId]: { jm: 1, js: 1, nm: 0, ne: 0, dm: 1, de: 1 },
      [ghostId]: { jm: 1, js: 1, nm: 0, ne: 0, dm: 1, de: 1 }
    }
  });

  // Dry-run reports orphan counts without mutating files
  const dry = pruneBridgeRuntimeCache({
    dataRoots: [dataDir],
    includeHandoffs: false,
    includeProbeLogs: false,
    includeProjectTmp: false,
    apply: false,
    nowMs
  });
  assert.equal(dry.pruned_index_entries, 1);
  assert.equal(dry.pruned_settled_cache_entries, 1);
  assert.ok(read(path.join(dataDir, 'jobs-index.json')).jobs[ghostId], 'dry-run must not mutate jobs-index.json');
  assert.ok(read(path.join(dataDir, 'settled-watch-cache.json')).entries[ghostId], 'dry-run must not mutate settled-watch-cache.json');

  // Apply removes ghostId from all 3 caches while preserving liveId
  const applied = pruneBridgeRuntimeCache({
    dataRoots: [dataDir],
    includeHandoffs: false,
    includeProbeLogs: false,
    includeProjectTmp: false,
    apply: true,
    nowMs
  });
  assert.equal(applied.pruned_index_entries, 1);
  assert.equal(applied.pruned_settled_cache_entries, 1);
  const idxAfter = read(path.join(dataDir, 'jobs-index.json'));
  const pruneAfter = read(path.join(dataDir, 'prune-state.json'));
  const settledAfter = read(path.join(dataDir, 'settled-watch-cache.json'));
  assert.equal(idxAfter.jobs[ghostId], undefined, 'ghost job must be removed from jobs-index.json');
  assert.ok(idxAfter.jobs[liveId], 'live job must remain in jobs-index.json');
  assert.equal(pruneAfter.entries[ghostId], undefined, 'ghost job must be removed from prune-state.json');
  assert.equal(settledAfter.entries[ghostId], undefined, 'ghost job must be removed from settled-watch-cache.json');
  assert.ok(settledAfter.entries[liveId], 'live job must remain in settled-watch-cache.json');
});

test('shared createBootstrapScheduler handles >32 dirs across multiple watchers without dropping sibling when one closes re-entrantly', async t => {
  const { createBootstrapScheduler } = require('../src/notifier.cjs');
  const fA = fixture(t);
  const fB = fixture(t);
  const chat = '44444444-4444-4444-8444-444444444444';
  const nowMs = Date.now();

  // Seed 40 settled jobs in project A (>32 threshold -> async bootstrap)
  for (let i = 0; i < 40; i++) {
    const id = `e1${String(i).padStart(22, '0')}`;
    const jp = fA.broker.jobPath(id);
    fs.mkdirSync(path.dirname(jp), { recursive: true });
    const job = {
      job_id: id, topic_id: id, status: 'completed', notification_schema: 2,
      conversation_id: chat, created_at: new Date(nowMs - 7200 * 1000).toISOString(),
      ended_at: new Date(nowMs - 3600 * 1000).toISOString(),
      cwd: fA.project, settings: fA.broker.settings
    };
    save(jp, job);
    const evt = publishNotification(jp, job, 'terminal', 'terminal', 'done A');
    save(evt.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: evt.event_id });
  }

  // Seed 39 settled jobs + 1 unsettled terminal job in project B (>32 threshold -> async bootstrap)
  const pendingB = 'e2ffffffffffffffffffffff';
  for (let i = 0; i < 39; i++) {
    const id = `e2${String(i).padStart(22, '0')}`;
    const jp = fB.broker.jobPath(id);
    fs.mkdirSync(path.dirname(jp), { recursive: true });
    const job = {
      job_id: id, topic_id: id, status: 'completed', notification_schema: 2,
      conversation_id: chat, created_at: new Date(nowMs - 7200 * 1000).toISOString(),
      ended_at: new Date(nowMs - 3600 * 1000).toISOString(),
      cwd: fB.project, settings: fB.broker.settings
    };
    save(jp, job);
    const evt = publishNotification(jp, job, 'terminal', 'terminal', 'done B');
    save(evt.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: evt.event_id });
  }
  {
    const jp = fB.broker.jobPath(pendingB);
    fs.mkdirSync(path.dirname(jp), { recursive: true });
    const job = {
      job_id: pendingB, topic_id: pendingB, status: 'completed', notification_schema: 2,
      conversation_id: chat, created_at: new Date(nowMs - 1000).toISOString(),
      ended_at: new Date(nowMs).toISOString(),
      cwd: fB.project, settings: fB.broker.settings
    };
    save(jp, job);
    publishNotification(jp, job, 'terminal', 'terminal', 'pending B');
  }

  const scheduler = createBootstrapScheduler({ budgetMs: 30, yieldMs: 5 });
  let ownsACalls = 0;
  const sentB = [];
  const wA = watch(fA.broker, async () => ({ exit_code: 0 }), {
    reconcileMs: 60000,
    bootstrapBatchSize: 6,
    bootstrapScheduler: scheduler,
    owns: () => {
      ownsACalls += 1;
      // Lose ownership on the first bootstrap slice, triggering re-entrant close() -> scheduler.remove(bootstrapStep)
      return ownsACalls <= 0;
    }
  });
  const wB = watch(fB.broker, async (recipient, message) => { sentB.push({ recipient, message }); return { exit_code: 0 }; }, {
    reconcileMs: 60000,
    bootstrapBatchSize: 6,
    bootstrapScheduler: scheduler
  });
  t.after(() => { wA.close(); wB.close(); });

  const healthFileB = path.join(fB.broker.settings.data, 'notification-health.json');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const hB = fs.existsSync(healthFileB) ? read(healthFileB) : null;
    if (hB && hB.pending_bootstrap === 0 && sentB.length === 1) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const finalHB = read(healthFileB);
  assert.equal(finalHB.pending_bootstrap, 0, 'sibling watcher B must finish bootstrapping even when watcher A closes re-entrantly');
  assert.equal(sentB.length, 1, 'sibling watcher B must deliver its unsettled job');
  assert.match(sentB[0].message, new RegExp(pendingB));
});

test('chat-lifecycle job dir deletion enforces active/non-terminal/fail-closed guards, cleans 3 caches, and resolves stale alerts', async t => {
  const { pruneBridgeRuntimeCache } = require('../src/routing-policy.cjs');
  const { fetchConversationLifecycleSnapshot } = require('../src/handoff.cjs');
  const f = fixture(t);
  const dataDir = f.broker.settings.data;
  const nowMs = Date.now();
  const dayMs = 24 * 3600 * 1000;

  const activeChat = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const archivedChat = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const deletedChat = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  const makeJob = (id, { status = 'completed', chat, ageDays, workerPid = null, childPid = null }) => {
    const jp = f.broker.jobPath(id);
    fs.mkdirSync(path.dirname(jp), { recursive: true });
    save(jp, {
      job_id: id,
      topic_id: id,
      status,
      worker_pid: workerPid,
      child_pid: childPid,
      conversation_id: chat,
      created_at: new Date(nowMs - (ageDays + 1) * dayMs).toISOString(),
      ended_at: status === 'running' ? null : new Date(nowMs - ageDays * dayMs).toISOString(),
      cwd: f.project,
      settings: f.broker.settings
    });
    fs.writeFileSync(path.join(path.dirname(jp), 'result.txt'), 'ok', 'utf8');
  };

  const idActiveOld = 'f00000000000000000000001';     // active chat, 30d old -> MUST KEEP
  const idRunningDel = 'f00000000000000000000002';    // deleted chat, 30d old, running -> MUST KEEP
  const idDelRecent = 'f00000000000000000000003';     // deleted chat, 2d old (<3d) -> MUST KEEP
  const idDelExpired = 'f00000000000000000000004';    // deleted chat, 5d old (>3d) -> DELETE
  const idArchRecent = 'f00000000000000000000005';    // archived chat, 10d old (<14d) -> MUST KEEP
  const idArchExpired = 'f00000000000000000000006';   // archived chat, 20d old (>14d, review_revise) -> DELETE
  const idAliveChild = 'f00000000000000000000007';    // deleted chat, 20d old, failed with alive child_pid -> MUST KEEP

  makeJob(idActiveOld, { chat: activeChat, ageDays: 30 });
  makeJob(idRunningDel, { status: 'running', chat: deletedChat, ageDays: 30, workerPid: process.pid });
  makeJob(idDelRecent, { chat: deletedChat, ageDays: 2 });
  makeJob(idDelExpired, { chat: deletedChat, ageDays: 5 });
  makeJob(idArchRecent, { chat: archivedChat, ageDays: 10 });
  makeJob(idArchExpired, { status: 'review_revise', chat: archivedChat, ageDays: 20 });
  makeJob(idAliveChild, { status: 'failed', chat: deletedChat, ageDays: 20, childPid: process.pid });

  // Populate jobs-index.json, settled-watch-cache.json, and notification-alerts.json
  const allIds = [idActiveOld, idRunningDel, idDelRecent, idDelExpired, idArchRecent, idArchExpired, idAliveChild];
  save(path.join(dataDir, 'jobs-index.json'), {
    schema: 1,
    updated_at: new Date(nowMs).toISOString(),
    jobs: Object.fromEntries(allIds.map(id => [id, { job_id: id, status: 'completed' }]))
  });
  save(path.join(dataDir, 'settled-watch-cache.json'), {
    schema: 1,
    updated_at: new Date(nowMs).toISOString(),
    entries: Object.fromEntries(allIds.map(id => [id, { jm: 1, js: 1, nm: 0, ne: 0, dm: 1, de: 1 }]))
  });
  save(path.join(dataDir, 'notification-alerts.json'), {
    schema: 1,
    groups: {
      [`${archivedChat}:notification_delivery`]: { state: 'open', jobs: [idArchExpired], opened_at: new Date(nowMs - 20 * dayMs).toISOString() },
      [`${activeChat}:notification_delivery`]: { state: 'open', jobs: [idActiveOld], opened_at: new Date(nowMs - 1 * dayMs).toISOString() }
    }
  });

  // 1) Fail-closed when conversationLifecycle is unavailable -> 0 dirs deleted
  const failClosed = pruneBridgeRuntimeCache({
    dataRoots: [dataDir],
    includeHandoffs: false,
    includeProbeLogs: false,
    includeProjectTmp: false,
    conversationLifecycle: { available: false, reason: 'no_ls', activeIds: [], archivedIds: [] },
    apply: true,
    nowMs
  });
  assert.equal(failClosed.deleted_chat_job_dirs, 0);
  assert.equal(failClosed.archived_chat_job_dirs, 0);
  assert.equal(failClosed.lifecycle_job_cleanup.enabled, false);
  assert.equal(fs.existsSync(path.dirname(f.broker.jobPath(idDelExpired))), true);
  assert.equal(fs.existsSync(path.dirname(f.broker.jobPath(idArchExpired))), true);

  // 2) Dry-run with authoritative lifecycle reports exact counts without mutating disk
  const lifecycle = { available: true, activeIds: [activeChat], archivedIds: [archivedChat] };
  const dry = pruneBridgeRuntimeCache({
    dataRoots: [dataDir],
    includeHandoffs: false,
    includeProbeLogs: false,
    includeProjectTmp: false,
    deleteDeletedChatJobDays: 3,
    deleteArchivedChatJobDays: 14,
    conversationLifecycle: lifecycle,
    apply: false,
    nowMs
  });
  assert.equal(dry.deleted_chat_job_dirs, 1);
  assert.equal(dry.archived_chat_job_dirs, 1);
  assert.equal(dry.pruned_index_entries, 2);
  assert.equal(dry.pruned_settled_cache_entries, 2);
  assert.equal(dry.resolved_alert_groups, 1);
  assert.equal(fs.existsSync(path.dirname(f.broker.jobPath(idDelExpired))), true, 'dry-run must not delete job dir');

  // 3) Apply deletes ONLY idDelExpired and idArchExpired, updates all caches, and resolves ONLY archived stale alert
  const applied = pruneBridgeRuntimeCache({
    dataRoots: [dataDir],
    includeHandoffs: false,
    includeProbeLogs: false,
    includeProjectTmp: false,
    deleteDeletedChatJobDays: 3,
    deleteArchivedChatJobDays: 14,
    conversationLifecycle: lifecycle,
    apply: true,
    nowMs
  });
  assert.equal(applied.deleted_chat_job_dirs, 1);
  assert.equal(applied.archived_chat_job_dirs, 1);
  assert.equal(applied.pruned_index_entries, 2);
  assert.equal(applied.pruned_settled_cache_entries, 2);
  assert.equal(applied.resolved_alert_groups, 1);

  for (const kept of [idActiveOld, idRunningDel, idDelRecent, idArchRecent, idAliveChild]) {
    assert.equal(fs.existsSync(path.dirname(f.broker.jobPath(kept))), true, `${kept} must be protected`);
  }
  for (const gone of [idDelExpired, idArchExpired]) {
    assert.equal(fs.existsSync(path.dirname(f.broker.jobPath(gone))), false, `${gone} must be deleted`);
  }
  const idxAfter = read(path.join(dataDir, 'jobs-index.json'));
  const settledAfter = read(path.join(dataDir, 'settled-watch-cache.json'));
  const alertsAfter = read(path.join(dataDir, 'notification-alerts.json'));
  assert.equal(idxAfter.jobs[idDelExpired], undefined);
  assert.equal(idxAfter.jobs[idArchExpired], undefined);
  assert.ok(idxAfter.jobs[idActiveOld]);
  assert.equal(settledAfter.entries[idDelExpired], undefined);
  assert.equal(settledAfter.entries[idArchExpired], undefined);
  assert.equal(alertsAfter.groups[`${archivedChat}:notification_delivery`].state, 'resolved');
  assert.equal(alertsAfter.groups[`${archivedChat}:notification_delivery`].resolved_reason, 'jobs_pruned');
  assert.equal(alertsAfter.groups[`${activeChat}:notification_delivery`].state, 'open');

  // 4) fetchConversationLifecycleSnapshot fails closed on HTTP error, empty list, schema drift, and pagination cycle
  const errSnap = await fetchConversationLifecycleSnapshot({
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => ({ ok: false, status: 500 })
  });
  assert.equal(errSnap.available, false);
  const emptySnap = await fetchConversationLifecycleSnapshot({
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => ({ ok: true, async json() { return { conversations: [] }; } })
  });
  assert.equal(emptySnap.available, false);
  assert.equal(emptySnap.reason, 'empty_conversation_list');
  const driftSnap = await fetchConversationLifecycleSnapshot({
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => ({ ok: true, async json() { return { conversations: [{ unknownKey: 'x' }] }; } })
  });
  assert.equal(driftSnap.available, false);
  let cycleCalls = 0;
  const cycleSnap = await fetchConversationLifecycleSnapshot({
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => {
      cycleCalls += 1;
      const nextPageToken = cycleCalls === 1 ? 'p1' : (cycleCalls === 2 ? 'p2' : 'p1');
      return { ok: true, async json() { return { conversations: [{ id: activeChat }], nextPageToken }; } };
    }
  });
  assert.equal(cycleSnap.available, false);
  assert.equal(cycleSnap.reason, 'active_pagination_loop');
  const okSnap = await fetchConversationLifecycleSnapshot({
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        async json() {
          return body.includeArchived
            ? { conversations: [{ id: activeChat }, { id: archivedChat }] }
            : { conversations: [{ id: activeChat }] };
        }
      };
    }
  });
  assert.equal(okSnap.available, true);
  assert.deepEqual(okSnap.activeIds, [activeChat]);
  assert.deepEqual(okSnap.archivedIds, [archivedChat]);

  // 5) readLocalConversationLifecycleSnapshot reads conversations/*.db + annotations/*.pbtxt conservatively and fails closed when missing/empty
  const { readLocalConversationLifecycleSnapshot } = require('../src/handoff.cjs');
  const fakeAppData = path.join(f.root, 'fake-antigravity');
  assert.equal(readLocalConversationLifecycleSnapshot({ appDataDir: fakeAppData }).available, false);
  fs.mkdirSync(path.join(fakeAppData, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(fakeAppData, 'annotations'), { recursive: true });
  assert.equal(readLocalConversationLifecycleSnapshot({ appDataDir: fakeAppData }).reason, 'empty_local_conversations');
  fs.writeFileSync(path.join(fakeAppData, 'conversations', `${activeChat}.db`), 'db');
  fs.writeFileSync(path.join(fakeAppData, 'conversations', `${archivedChat}.db`), 'db');
  fs.writeFileSync(path.join(fakeAppData, 'annotations', `${archivedChat}.pbtxt`), 'title:"old" archived:true\n', 'utf8');
  fs.writeFileSync(path.join(fakeAppData, 'annotations', `${deletedChat}.pbtxt`), 'title:"gone" archived:true\n', 'utf8');
  const localSnap = readLocalConversationLifecycleSnapshot({ appDataDir: fakeAppData });
  assert.equal(localSnap.available, true);
  assert.equal(localSnap.source, 'local_antigravity_store');
  assert.deepEqual(localSnap.activeIds, [activeChat]);
  assert.deepEqual(localSnap.archivedIds, [archivedChat]);
});

test('nativeSend uses fast HTTP preflight when available, marks 404/network as not_sent, and falls back to agentapi on auth/schema mismatch', async t => {
  const f = fixture(t);
  const daemonDir = path.join(f.root, 'fake-appdata', 'daemon');
  fs.mkdirSync(daemonDir, { recursive: true });
  save(path.join(daemonDir, 'hub_55001.json'), { pid: process.pid, httpPort: 55001, csrfToken: 'tok-55001' });
  save(path.join(daemonDir, 'hub_55002.json'), { pid: process.pid, httpPort: 55002, csrfToken: 'tok-55002' });

  // Exact port matching only: never borrow CSRF token from another hub port.
  const exact = resolveExactLsHttpCredentials({
    env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:55002' },
    appDataDir: path.join(f.root, 'fake-appdata')
  });
  assert.equal(exact?.csrfToken, 'tok-55002');
  assert.equal(exact?.source, 'daemon_hub');
  const wrongPort = resolveExactLsHttpCredentials({
    env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:55999' },
    appDataDir: path.join(f.root, 'fake-appdata')
  });
  assert.equal(wrongPort, null);

  // 1) HTTP 200 with matching conversation id skips agentapi get-conversation-metadata entirely.
  const cliCalls = [];
  const resOk = await nativeSend(
    'fixture-exe',
    chat,
    'hello',
    async (_exe, args) => { cliCalls.push(args[0]); return { exit_code: 0, stdout: 'ok', stderr: '' }; },
    {
      preflight: recipient => httpPreflightConversation(recipient, {
        lsAddress: '127.0.0.1:55002',
        csrfToken: 'tok-55002',
        fetchImpl: async (url, init) => {
          assert.equal(url, 'http://127.0.0.1:55002/product.v1.ConversationService/GetConversation');
          assert.equal(init.headers['x-antigravity-csrf-token'], 'tok-55002');
          return { ok: true, status: 200, async text() { return JSON.stringify({ id: recipient }); } };
        }
      })
    }
  );
  assert.equal(resOk.exit_code, 0);
  assert.deepEqual(cliCalls, ['send-message']);

  // 2) HTTP 404 or ECONNREFUSED fails fast with not_sent=true without spawning agentapi.
  cliCalls.length = 0;
  await assert.rejects(
    nativeSend(
      'fixture-exe',
      chat,
      'hello',
      async (_exe, args) => { cliCalls.push(args[0]); return { exit_code: 0 }; },
      {
        preflight: recipient => httpPreflightConversation(recipient, {
          lsAddress: '127.0.0.1:55002',
          csrfToken: 'tok-55002',
          fetchImpl: async () => ({ ok: false, status: 404, async text() { return '{"code":"not_found"}'; } })
        })
      }
    ),
    err => err.not_sent === true && /not_found/i.test(err.message)
  );
  assert.deepEqual(cliCalls, []);

  await assert.rejects(
    nativeSend(
      'fixture-exe',
      chat,
      'hello',
      async (_exe, args) => { cliCalls.push(args[0]); return { exit_code: 0 }; },
      {
        preflight: recipient => httpPreflightConversation(recipient, {
          lsAddress: '127.0.0.1:55002',
          csrfToken: 'tok-55002',
          fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }
        })
      }
    ),
    err => err.not_sent === true && /ECONNREFUSED/.test(err.message)
  );
  assert.deepEqual(cliCalls, []);

  // 3) HTTP 401, Connect unimplemented 404, plain-text 404, and mismatched id transparently fall back to CLI preflight.
  for (const scenario of [
    { status: 401, ok: false, body: 'unauthorized' },
    { status: 404, ok: false, body: '{"code":"unimplemented","message":"unknown method"}' },
    { status: 404, ok: false, body: '404 page not found' },
    { status: 200, ok: true, body: JSON.stringify({ id: '99999999-9999-4999-8999-999999999999' }) }
  ]) {
    cliCalls.length = 0;
    await nativeSend(
      'fixture-exe',
      chat,
      'hello',
      async (_exe, args) => { cliCalls.push(args[0]); return { exit_code: 0, stdout: '', stderr: '' }; },
      {
        preflight: recipient => httpPreflightConversation(recipient, {
          lsAddress: '127.0.0.1:55002',
          csrfToken: 'tok-55002',
          fetchImpl: async () => ({ ok: scenario.ok, status: scenario.status, async text() { return scenario.body; } })
        })
      }
    );
    assert.deepEqual(cliCalls, ['get-conversation-metadata', 'send-message']);
  }

  // 4) AbortError timeout fails fast with not_sent=true without spawning agentapi.
  cliCalls.length = 0;
  await assert.rejects(
    nativeSend(
      'fixture-exe',
      chat,
      'hello',
      async (_exe, args) => { cliCalls.push(args[0]); return { exit_code: 0 }; },
      {
        preflight: recipient => httpPreflightConversation(recipient, {
          lsAddress: '127.0.0.1:55002',
          csrfToken: 'tok-55002',
          fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }
        })
      }
    ),
    err => err.not_sent === true && /timed out/i.test(err.message)
  );
  assert.deepEqual(cliCalls, []);

  // 5) Dead direct hub_<port>.json falls through to another hub_*.json matching the same port and live PID.
  save(path.join(daemonDir, 'hub_55003.json'), { pid: 2147483647, httpPort: 55003, csrfToken: 'stale-dead' });
  save(path.join(daemonDir, 'hub_alt.json'), { pid: process.pid, httpPort: 55003, csrfToken: 'live-fallback' });
  const liveAfterDead = resolveExactLsHttpCredentials({
    env: { ANTIGRAVITY_LS_ADDRESS: 'http://localhost:55003/' },
    appDataDir: path.join(f.root, 'fake-appdata')
  });
  assert.equal(liveAfterDead?.csrfToken, 'live-fallback');

  // 6) Nested { conversation: { id } } shape and trailing-slash bare host:port normalize RPC URL cleanly.
  cliCalls.length = 0;
  const resNested = await nativeSend(
    'fixture-exe',
    chat,
    'hello',
    async (_exe, args) => { cliCalls.push(args[0]); return { exit_code: 0, stdout: 'ok', stderr: '' }; },
    {
      preflight: recipient => httpPreflightConversation(recipient, {
        lsAddress: '127.0.0.1:55002/',
        csrfToken: 'tok-55002',
        fetchImpl: async url => {
          assert.equal(url, 'http://127.0.0.1:55002/product.v1.ConversationService/GetConversation');
          return { ok: true, status: 200, async text() { return JSON.stringify({ conversation: { id: recipient } }); } };
        }
      })
    }
  );
  assert.equal(resNested.exit_code, 0);
  assert.deepEqual(cliCalls, ['send-message']);
  assert.equal(resolveExactLsHttpCredentials({ lsAddress: 'test.invalid', csrfToken: 'tok' }), null);
  assert.equal(resolveExactLsHttpCredentials({ lsAddress: '   ', csrfToken: 'tok' }), null);
});

test('agentCall honors configurable timeoutMs and CODEX_EXECUTOR_AGENTAPI_TIMEOUT_MS env and reports subcommand on timeout', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'agentapi'), 'setTimeout(() => {}, 10000);\n', 'utf8');
  await assert.rejects(
    agentCall(process.execPath, ['send-message'], { cwd: f.root, timeoutMs: 1000 }),
    /agentapi send-message timed out after 1000ms/
  );
  const prevEnv = process.env.CODEX_EXECUTOR_AGENTAPI_TIMEOUT_MS;
  process.env.CODEX_EXECUTOR_AGENTAPI_TIMEOUT_MS = '1050';
  t.after(() => {
    if (prevEnv === undefined) delete process.env.CODEX_EXECUTOR_AGENTAPI_TIMEOUT_MS;
    else process.env.CODEX_EXECUTOR_AGENTAPI_TIMEOUT_MS = prevEnv;
  });
  await assert.rejects(
    agentCall(process.execPath, ['get-conversation-metadata'], { cwd: f.root }),
    /agentapi get-conversation-metadata timed out after 1050ms/
  );
  // Allow Windows to release the terminated child's cwd handle before fixture cleanup.
  await sleep(150);
});

test('recordedReceipt lazily indexes only timestamped event files within the event date window while still catching live replays', t => {
  const f = fixture(t, 'completed');
  const nowMs = Date.now();
  const dayStamp = ms => {
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}.000`;
  };
  const oldMs = nowMs - 20 * 86400000;
  const freshEvent = f.emit('fresh', 'terminal');
  save(freshEvent.file, { ...freshEvent, created_at: new Date(nowMs).toISOString() });
  const freshLoaded = read(freshEvent.file);

  const receiptsDir = path.join(f.root, 'dated-receipts');
  fs.mkdirSync(receiptsDir);
  for (let i = 0; i < 20; i++) {
    save(path.join(receiptsDir, `${dayStamp(oldMs - i * 3600000)}_old-${i}.json`), {
      error: '',
      payload: { sendMessage: { recipientId: '33333333-3333-3333-3333-333333333333', content: 'old unrelated' } }
    });
  }
  const todayFile = path.join(receiptsDir, `${dayStamp(nowMs)}_today-0.json`);
  save(todayFile, {
    error: '',
    payload: { sendMessage: { recipientId: '33333333-3333-3333-3333-333333333333', content: 'today unrelated' } }
  });

  const origRead = fs.readFileSync;
  let readFiles = [];
  fs.readFileSync = (file, ...args) => {
    const s = String(file);
    if (s.startsWith(receiptsDir)) readFiles.push(path.basename(s));
    return origRead(file, ...args);
  };
  t.after(() => { fs.readFileSync = origRead; });

  const cache = createReceiptCache();
  assert.equal(recordedReceipt(receiptsDir, freshLoaded, cache), false);
  assert.equal(readFiles.length, 1, 'must only read today-window file and skip all 20 old files');
  assert.ok(readFiles[0].endsWith('_today-0.json'));

  // A brand-new receipt written after initialization is immediately detected even for an older uncertain event.
  const oldEvent = { ...freshLoaded, event_id: `${id}:99`, created_at: new Date(oldMs).toISOString() };
  const liveReplayFile = path.join(receiptsDir, `${dayStamp(nowMs + 5000)}_live-replay.json`);
  save(liveReplayFile, {
    error: '',
    payload: { sendMessage: { recipientId: chat, content: eventMessage(f.job, oldEvent) } }
  });
  const bumpedMtime = new Date(Date.now() + 2000);
  fs.utimesSync(receiptsDir, bumpedMtime, bumpedMtime);
  readFiles = [];
  assert.equal(recordedReceipt(receiptsDir, oldEvent, cache, { deliveryCreatedAt: new Date(oldMs).toISOString(), uncertain: true }), true);
  assert.deepEqual(readFiles, [path.basename(liveReplayFile)], 'newly appended receipt must match immediately without rescanning old days');
});

test('corrupt job dir missing job.json retires after grace period without Unknown job_id spam, while fresh dir still delivers once job.json arrives', async t => {
  const f = fixture(t, 'completed');
  const baseNow = Date.now();
  const brokenId = 'f10000000000000000000001';
  const brokenDir = path.dirname(f.broker.jobPath(brokenId));
  fs.mkdirSync(path.join(brokenDir, 'notifications'), { recursive: true });
  const oldTime = new Date(baseNow - 120000);
  fs.utimesSync(brokenDir, oldTime, oldTime);

  assert.equal(isJobSettledForWatch(f.broker, brokenId, { now: baseNow }), true);

  const stderrLines = [];
  const origStderr = process.stderr.write;
  process.stderr.write = chunk => { stderrLines.push(String(chunk)); return true; };
  t.after(() => { process.stderr.write = origStderr; });

  const w = watch(f.broker, async () => ({ exit_code: 0 }), { reconcileMs: 60000, now: baseNow });
  t.after(() => w.close());
  w.reconcile();
  w.reconcile();
  await sleep(60);
  w.close();
  assert.equal(stderrLines.filter(l => l.includes('Unknown job_id')).length, 0, 'stale corrupt dir must not spam Unknown job_id');

  // Fresh dir without job.json is NOT prematurely retired; once job.json + terminal arrive, it delivers cleanly.
  const freshId = 'f20000000000000000000002';
  const freshPath = f.broker.jobPath(freshId);
  fs.mkdirSync(path.dirname(freshPath), { recursive: true });
  assert.equal(isJobSettledForWatch(f.broker, freshId, { now: Date.now() }), false);
  const delivered = [];
  const w2 = watch(f.broker, async (_r, msg) => { delivered.push(msg); return { exit_code: 0 }; }, { reconcileMs: 40 });
  t.after(() => w2.close());
  await sleep(50);
  const freshJob = { ...f.job, job_id: freshId, topic_id: freshId, status: 'completed' };
  save(freshPath, freshJob);
  publishNotification(freshPath, freshJob, 'terminal', 'terminal', 'arrived');
  await changed(f.broker.jobs, () => {}, () => notificationSummary(freshPath).latest?.state === 'accepted');
  assert.equal(delivered.length, 1);
  assert.equal(stderrLines.filter(l => l.includes('Unknown job_id')).length, 0);
});

test('quiescent uncertain job skips redundant reconcile scans while events dir mtime is unchanged, and wakes immediately on change', async t => {
  const f = fixture(t, 'completed');
  const event = f.emit('terminal', 'terminal');
  const dfile = event.file.replace(/\.json$/, '.delivery.json');
  save(dfile, {
    event_id: event.event_id,
    job_id: id,
    conversation_id: chat,
    state: 'uncertain',
    action_required: 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.',
    created_at: new Date(Date.now() - 120000).toISOString()
  });

  let eventsMtime = 1000;
  let reconcileCalls = 0;
  let confirm = false;
  const w = watch(f.broker, async (_r, msg) => {
    if (msg.includes('事件=terminal')) throw new Error('must not replay uncertain');
    return { exit_code: 0 };
  }, {
    reconcileMs: 60000,
    eventsDirMtime: () => eventsMtime,
    reconcile: async () => { reconcileCalls += 1; return confirm; }
  });
  t.after(() => w.close());

  // Wait for initial boot + one reconcile pass to open alert and settle quiescent snapshot.
  await sleep(80);
  w.reconcile();
  await sleep(120);
  w.reconcile();
  await sleep(120);
  const callsAfterQuiescent = reconcileCalls;
  w.reconcile();
  await sleep(60);
  w.reconcile();
  await sleep(60);
  assert.equal(reconcileCalls, callsAfterQuiescent, 'unchanged quiescent uncertain job must not re-run reconcile on every tick');

  // Bump eventsDirMtime (new host receipt landed) -> must immediately wake and reconcile to accepted!
  confirm = true;
  eventsMtime = 2000;
  w.reconcile();
  await changed(f.broker.jobs, () => {}, () => read(dfile).state === 'accepted');
  assert.ok(reconcileCalls > callsAfterQuiescent, 'changing eventsDirMtime must wake quiescent uncertain job');
});

test('slow send audited while sending still emits notification_alert after timing out into uncertain', async t => {
  const f = fixture(t, 'completed');
  const event = f.emit('terminal', 'terminal');
  let releaseFail;
  const alertsSent = [];
  const origStderr = process.stderr.write;
  process.stderr.write = () => true;
  t.after(() => { process.stderr.write = origStderr; });

  const w = watch(f.broker, async (_r, msg) => {
    if (msg.includes('事件=terminal')) {
      await new Promise(resolve => { releaseFail = resolve; });
      throw new Error('simulated 75s agentapi timeout');
    }
    if (msg.includes('事件=notification_alert')) {
      alertsSent.push(msg);
      return { exit_code: 0 };
    }
    return { exit_code: 0 };
  }, {
    reconcileMs: 60000,
    eventsDirMtime: () => '1000',
    reconcile: async () => false
  });
  t.after(() => w.close());

  // Wait until terminal send is in-flight (state=sending), then run reconcile (audit sees sending <90s, no alert yet).
  const dfile = event.file.replace(/\.json$/, '.delivery.json');
  await changed(f.broker.jobs, () => {}, () => fs.existsSync(dfile) && read(dfile).state === 'sending' && typeof releaseFail === 'function');
  w.reconcile();
  assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_alert').length, 0);

  // Now fail the slow send -> transitions to uncertain, queued deliverOne writes action_required.
  releaseFail();
  await changed(f.broker.jobs, () => {}, () => read(dfile).state === 'uncertain' && Boolean(read(dfile).action_required));
  // Next reconcile MUST NOT have quiesced the job early; it MUST open and deliver notification_alert!
  w.reconcile();
  await changed(f.broker.jobs, () => {}, () => alertsSent.length === 1);
  assert.equal(notificationEvents(f.file).filter(e => e.kind === 'notification_alert').length, 1);
});

test('quiescent uncertain job does not miss TOCTOU events change during deliver or in-place partial receipt completion', async t => {
  // Part A: events token changes during await deliver() -> must not quiesce on stale baseline.
  const f1 = fixture(t, 'completed');
  const ev1 = f1.emit('terminal', 'terminal');
  const df1 = ev1.file.replace(/\.json$/, '.delivery.json');
  save(df1, {
    event_id: ev1.event_id,
    job_id: id,
    conversation_id: chat,
    state: 'uncertain',
    action_required: 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.',
    created_at: new Date(Date.now() - 120000).toISOString()
  });
  // Pre-seed an open alert group whose alert is already accepted so auditNotifications emits nothing new
  // and deliver() returns delivered=false; quiescence eligibility then depends strictly on eventsTokenBefore === eventsTokenAfter.
  const alert1 = f1.emit('alert-toctou', 'notification_alert', 'alert');
  save(alert1.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: alert1.event_id });
  save(path.join(f1.root, 'notification-alerts.json'), {
    schema: 1,
    groups: {
      [`${chat}:notification_delivery`]: {
        state: 'open',
        reason: 'notification_delivery',
        reasons: ['outcome_unknown'],
        episode: 1,
        opened_at: new Date(Date.now() - 120000).toISOString(),
        jobs: [id],
        alert_job_id: id,
        alert_event: alert1.file
      }
    }
  });

  let token = 'T1';
  let recCalls = 0;
  let sendCalls = 0;
  let acceptOnNext = false;
  const w1 = watch(f1.broker, async () => { sendCalls += 1; return { exit_code: 0 }; }, {
    reconcileMs: 60000,
    eventsDirMtime: () => token,
    reconcile: async () => {
      recCalls += 1;
      if (recCalls === 2) {
        // Simulate host writing receipt mid-deliver after this reconcile returned false.
        token = 'T2';
        acceptOnNext = true;
        return false;
      }
      return acceptOnNext;
    }
  });
  t.after(() => w1.close());
  await sleep(80);
  w1.reconcile();
  await sleep(100);
  assert.equal(sendCalls, 0);
  assert.equal(notificationEvents(f1.file).filter(e => e.kind === 'notification_alert').length, 1);
  w1.reconcile();
  await changed(f1.broker.jobs, () => {}, () => read(df1).state === 'accepted');
  assert.equal(sendCalls, 0);

  // Part B: partial.json completed in-place (parent dir mtime unchanged) wakes quiescent job via buildEventsStateToken.
  const f2 = fixture(t, 'completed');
  const ev2 = f2.emit('terminal', 'terminal');
  const df2 = ev2.file.replace(/\.json$/, '.delivery.json');
  save(df2, {
    event_id: ev2.event_id,
    job_id: id,
    conversation_id: chat,
    state: 'uncertain',
    action_required: 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.',
    created_at: new Date(Date.now() - 120000).toISOString()
  });
  const evDir = path.join(f2.root, 'host-events');
  fs.mkdirSync(evDir);
  const partialFile = path.join(evDir, 'partial.json');
  fs.writeFileSync(partialFile, '{"incomplete":', 'utf8');
  const receiptCache = createReceiptCache();
  const w2 = watch(f2.broker, async () => ({ exit_code: 0 }), {
    reconcileMs: 60000,
    eventsDirMtime: () => buildEventsStateToken(evDir, receiptCache),
    reconcile: (event, meta) => recordedReceipt(evDir, event, receiptCache, meta)
  });
  t.after(() => w2.close());
  await sleep(80);
  w2.reconcile();
  await sleep(100);
  w2.reconcile();
  await sleep(100);
  assert.equal(read(df2).state, 'uncertain');
  // Overwrite partial.json IN PLACE (preserving parent directory mtime) with full matching receipt.
  const dirStatBefore = fs.statSync(evDir);
  fs.writeFileSync(partialFile, JSON.stringify({ error: '', payload: { sendMessage: { recipientId: chat, content: eventMessage(f2.job, ev2) } } }), 'utf8');
  fs.utimesSync(evDir, dirStatBefore.atime, dirStatBefore.mtime);
  w2.reconcile();
  await changed(f2.broker.jobs, () => {}, () => read(df2).state === 'accepted');
});

test('new same-topic job wakes quiescent retry_exhausted job to mark superseded and resolve open alert group', async t => {
  const f = fixture(t, 'completed');
  const ev = f.emit('terminal', 'terminal');
  const dfile = ev.file.replace(/\.json$/, '.delivery.json');
  save(dfile, {
    event_id: ev.event_id,
    job_id: id,
    conversation_id: chat,
    state: 'not_sent',
    generation: 'gen-1',
    attempts: 4,
    next_attempt_at: null,
    created_at: new Date(Date.now() - 120000).toISOString()
  });
  const w = watch(f.broker, async (_r, msg) => {
    if (msg.includes('事件=notification_alert')) return { exit_code: 0 };
    return { exit_code: 0 };
  }, { generation: 'gen-1', reconcileMs: 60000 });
  t.after(() => w.close());

  // Open retry_exhausted alert, settle alert, and let job1 enter quiescentJobs.
  await sleep(80);
  w.reconcile();
  await sleep(100);
  w.reconcile();
  await sleep(100);
  const alertsBefore = read(path.join(f.root, 'notification-alerts.json'));
  assert.equal(Object.values(alertsBefore.groups)[0].state, 'open');

  // Arrive newer job in same topic_id & conversation_id -> must wake job1, mark superseded, and resolve alert group.
  const nextId = 'b'.repeat(24);
  const nextPath = f.broker.jobPath(nextId);
  fs.mkdirSync(path.dirname(nextPath), { recursive: true });
  save(nextPath, { ...f.job, job_id: nextId, topic_id: f.job.topic_id, status: 'running', created_at: new Date(Date.now() + 5000).toISOString() });
  w.reconcile();
  await changed(f.broker.jobs, () => {}, () => read(dfile).state === 'superseded');
  w.reconcile();
  const alertsAfter = read(path.join(f.root, 'notification-alerts.json'));
  assert.equal(Object.values(alertsAfter.groups)[0].state, 'resolved');
});

test('multi-job open alert group resolves when sibling recovers after alert_job_id notification_alert exhausted retries, and avoids settled-cache churn when alert_job_id is settled', async t => {
  // Part A (P1): jobA (alert_job_id) has terminal=accepted + notification_alert=not_sent(attempts=4),
  // jobB has terminal=uncertain(action_required). When jobB recovers in the same drain after jobA ran first,
  // the next reconcile MUST resolve the open alert group and supersede jobA's stale notification_alert.
  const f = fixture(t, 'completed');
  const jobAId = id;
  const jobBId = 'b'.repeat(24);
  const jobBFile = f.broker.jobPath(jobBId);
  fs.mkdirSync(path.dirname(jobBFile), { recursive: true });
  const jobB = { ...f.job, job_id: jobBId, topic_id: jobBId, status: 'completed', created_at: new Date(Date.now() - 120000).toISOString() };
  save(jobBFile, jobB);

  const termA = f.emit('term-a', 'terminal', 'done a');
  save(termA.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: termA.event_id });
  const alertA = f.emit('alert-a', 'notification_alert', 'alert');
  const alertADelivery = alertA.file.replace(/\.json$/, '.delivery.json');
  save(alertADelivery, {
    event_id: alertA.event_id,
    job_id: jobAId,
    conversation_id: chat,
    state: 'not_sent',
    generation: 'gen-1',
    attempts: 4,
    next_attempt_at: null,
    created_at: new Date(Date.now() - 120000).toISOString()
  });

  const termB = publishNotification(jobBFile, jobB, 'term-b', 'terminal', 'done b');
  const termBDelivery = termB.file.replace(/\.json$/, '.delivery.json');
  save(termBDelivery, {
    event_id: termB.event_id,
    job_id: jobBId,
    conversation_id: chat,
    state: 'uncertain',
    action_required: 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.',
    created_at: new Date(Date.now() - 120000).toISOString()
  });

  const alertFile = path.join(f.root, 'notification-alerts.json');
  save(alertFile, {
    schema: 1,
    groups: {
      [`${chat}:notification_delivery`]: {
        state: 'open',
        reason: 'notification_delivery',
        reasons: ['outcome_unknown'],
        episode: 1,
        opened_at: new Date(Date.now() - 120000).toISOString(),
        jobs: [jobAId, jobBId],
        alert_job_id: jobAId,
        alert_event: alertA.file
      }
    }
  });

  let token = 'T1';
  let acceptB = false;
  let recBCount = 0;
  const w = watch(f.broker, async () => ({ exit_code: 0 }), {
    generation: 'gen-1',
    reconcileMs: 60000,
    eventsDirMtime: () => token,
    reconcile: async event => {
      if (event.job_id === jobBId) {
        recBCount += 1;
        return acceptB;
      }
      return false;
    }
  });
  t.after(() => w.close());

  await sleep(100);
  w.reconcile();
  await sleep(120);
  // Both jobs are now quiescent while jobB is still uncertain -> repeated reconcile with same token must stay quiet.
  const callsWhileStuck = recBCount;
  w.reconcile();
  await sleep(80);
  assert.equal(recBCount, callsWhileStuck);
  assert.equal(read(alertFile).groups[`${chat}:notification_delivery`].state, 'open');

  // Now jobB receives a receipt (token T1 -> T2). In the resulting serial drain, jobA runs BEFORE jobB
  // (so jobA sees outstanding=true and re-enters quiescentJobs with holdsOpenAlert=false), then jobB settles.
  acceptB = true;
  token = 'T2';
  w.reconcile();
  await changed(f.broker.jobs, () => {}, () => read(termBDelivery).state === 'accepted');
  await sleep(80);

  // Even with token STILL at 'T2', next reconcile MUST resolve the open group and supersede alertA (no deadlock!).
  w.reconcile();
  await changed(f.broker.jobs, () => {}, () => read(alertADelivery).state === 'superseded');
  assert.equal(read(alertFile).groups[`${chat}:notification_delivery`].state, 'resolved');

  // Part B (P2): alert_job_id (jobC) is already fully settled in settledCache while sibling jobD is quiescent.
  // Repeated reconcile must NOT evict jobC from settledCache or rewrite settled-watch-cache.json.
  const f2 = fixture(t, 'completed');
  const jobCId = id;
  const jobDId = 'c'.repeat(24);
  const jobDFile = f2.broker.jobPath(jobDId);
  fs.mkdirSync(path.dirname(jobDFile), { recursive: true });
  const jobD = { ...f2.job, job_id: jobDId, topic_id: jobDId, status: 'completed', created_at: new Date(Date.now() - 120000).toISOString() };
  save(jobDFile, jobD);

  const termC = f2.emit('term-c', 'terminal', 'done c');
  save(termC.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: termC.event_id });
  const alertC = f2.emit('alert-c', 'notification_alert', 'alert c');
  save(alertC.file.replace(/\.json$/, '.delivery.json'), { state: 'accepted', event_id: alertC.event_id });

  const termD = publishNotification(jobDFile, jobD, 'term-d', 'terminal', 'done d');
  save(termD.file.replace(/\.json$/, '.delivery.json'), {
    event_id: termD.event_id,
    job_id: jobDId,
    conversation_id: chat,
    state: 'uncertain',
    action_required: 'No positive host receipt. Inspect recipient history before explicitly replaying; automatic replay is disabled.',
    created_at: new Date(Date.now() - 120000).toISOString()
  });
  save(path.join(f2.root, 'notification-alerts.json'), {
    schema: 1,
    groups: {
      [`${chat}:notification_delivery`]: {
        state: 'open',
        reason: 'notification_delivery',
        reasons: ['outcome_unknown'],
        episode: 1,
        opened_at: new Date(Date.now() - 120000).toISOString(),
        jobs: [jobCId, jobDId],
        alert_job_id: jobCId,
        alert_event: alertC.file
      }
    }
  });

  let rec2Calls = 0;
  let send2Calls = 0;
  const w2 = watch(f2.broker, async () => { send2Calls += 1; return { exit_code: 0 }; }, {
    reconcileMs: 60000,
    eventsDirMtime: () => 'STATIC-TOKEN',
    reconcile: async () => { rec2Calls += 1; return false; }
  });
  t.after(() => w2.close());
  await sleep(100);
  w2.reconcile();
  await sleep(120);
  // Second reconcile flushes jobC's markSettled to disk while keeping the open group quiescent (no eviction of jobC).
  w2.reconcile();
  await sleep(80);
  const cacheFile = path.join(f2.root, 'settled-watch-cache.json');
  assert.ok(fs.existsSync(cacheFile));
  assert.ok(read(cacheFile).entries[jobCId]);
  const cacheBefore = fs.readFileSync(cacheFile, 'utf8');
  const recBefore = rec2Calls;
  await sleep(30);
  w2.reconcile();
  await sleep(80);
  w2.reconcile();
  await sleep(80);
  assert.equal(rec2Calls, recBefore);
  assert.equal(send2Calls, 0);
  assert.ok(read(cacheFile).entries[jobCId]);
  assert.equal(fs.readFileSync(cacheFile, 'utf8'), cacheBefore);
});

test('delayed job.json creation after mkdirSync still wakes quiescent retry_exhausted job to supersede and resolve alert', async t => {
  const f = fixture(t, 'completed');
  const ev = f.emit('terminal', 'terminal');
  const dfile = ev.file.replace(/\.json$/, '.delivery.json');
  save(dfile, {
    event_id: ev.event_id,
    job_id: id,
    conversation_id: chat,
    state: 'not_sent',
    generation: 'gen-1',
    attempts: 4,
    next_attempt_at: null,
    created_at: new Date(Date.now() - 120000).toISOString()
  });
  const w = watch(f.broker, async () => ({ exit_code: 0 }), { generation: 'gen-1', reconcileMs: 60000 });
  t.after(() => w.close());

  await sleep(80);
  w.reconcile();
  await sleep(100);
  w.reconcile();
  await sleep(100);
  const alertsBefore = read(path.join(f.root, 'notification-alerts.json'));
  assert.equal(Object.values(alertsBefore.groups)[0].state, 'open');

  // Step 1: Create empty job directory BEFORE job.json is written, and let reconcile observe the empty directory.
  const nextId = 'd'.repeat(24);
  const nextPath = f.broker.jobPath(nextId);
  fs.mkdirSync(path.dirname(nextPath), { recursive: true });
  w.reconcile();
  await sleep(100);
  assert.equal(read(dfile).state, 'not_sent');

  // Step 2: Now write job.json (same topic_id & conversation_id, newer created_at); reconcile/onChange must wake job1!
  save(nextPath, { ...f.job, job_id: nextId, topic_id: f.job.topic_id, status: 'running', created_at: new Date(Date.now() + 5000).toISOString() });
  w.reconcile();
  await changed(f.broker.jobs, () => {}, () => read(dfile).state === 'superseded');
  w.reconcile();
  const alertsAfter = read(path.join(f.root, 'notification-alerts.json'));
  assert.equal(Object.values(alertsAfter.groups)[0].state, 'resolved');
});
