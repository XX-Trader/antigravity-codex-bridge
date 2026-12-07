'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  nextConversationTitle,
  validateHandoffContent,
  inspectLinkedWorktrees,
  cleanMergedWorktrees,
  collectGitSnapshot,
  executeHandoff,
  recallHistory,
  resolveHandoffDir,
  formatLocalDateFolder,
  formatLocalStamp,
  moveFileSafe,
  cleanupReviewPacketsForProject,
  cleanupConsumedEphemeralPromptFile,
  maintainHandoffProjectDir,
  maybeAutoMaintainProjectHandoffs,
  maintainHandoffStorage,
  discoverLocalLsCredentials,
  reconcilePendingHandoffArchives,
  readHandoffIndex
} = require('../src/handoff.cjs');

const CONV_OLD = '33333333-3333-3333-3333-333333333333';
const CONV_NEW = '44444444-4444-4444-4444-444444444444';
const BASE_NOW = Date.now();

const VALID_BODY = `## 一、用户原始目标与硬约束
保留完整回测口径，不得篡改既有数据源。

## 二、已证实事实与代码锚点
已核对 src/engine.js L10-L40 逻辑正常。

## 三、已排除方案 / 踩坑记录
已排除内存全量缓存方案（会造成 OOM）。

## 四、未完成清单
1. 补全边界单测。

## 五、验收标准
全量 npm test 退出码 0。

## 六、下一步第一动作
先运行 test/engine.test.cjs 核对基线。`;

function makeFixture(t) {
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'handoff-'));
  const project = path.join(root, 'my-project');
  const data = path.join(root, 'runtime');
  const storageDir = path.join(root, 'handoff-store');
  const brainDir = path.join(root, 'brain');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(brainDir, CONV_OLD, '.system_generated', 'logs'), { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, project, data, storageDir, brainDir };
}

test('nextConversationTitle increments #N / (N) cleanly and strips legacy prefixes', () => {
  assert.equal(nextConversationTitle('策略引擎优化', '', 'hash'), '策略引擎优化 #2');
  assert.equal(nextConversationTitle('策略引擎优化 #2', '', 'hash'), '策略引擎优化 #3');
  assert.equal(nextConversationTitle('【接力演示】策略引擎优化 #3', '', 'hash'), '策略引擎优化 #4');
  assert.equal(nextConversationTitle('策略引擎优化', '', 'parens'), '策略引擎优化 (2)');
  assert.equal(nextConversationTitle('策略引擎优化 (2)', '', 'parens'), '策略引擎优化 (3)');
  assert.equal(nextConversationTitle('', '第一行任务摘要描述\n第二行详情', 'hash'), '第一行任务摘要描述 第二行详情 #2');
});

test('validateHandoffContent detects missing sections accurately', () => {
  assert.equal(validateHandoffContent(VALID_BODY).ok, true);
  const bad = validateHandoffContent('## 用户目标\n测试\n## 验收标准\n跑通');
  assert.equal(bad.ok, false);
  assert.ok(bad.missing.length >= 3);
});

test('executeHandoff blocks when active Codex job or running subagent exists, while ignoring unrelated conversations', async t => {
  const { project, data, storageDir, brainDir } = makeFixture(t);
  const activeDir = path.join(data, 'active-tasks');
  const otherJobId = '111122223333444455556666';
  const jobId = 'abcdef0123456789abcdef01';
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(path.join(data, 'jobs', otherJobId), { recursive: true });
  fs.mkdirSync(path.join(data, 'jobs', jobId), { recursive: true });

  // Active Codex job owned by a different parallel conversation must NOT block CONV_OLD
  fs.writeFileSync(path.join(activeDir, `${otherJobId}.json`), JSON.stringify({
    job_id: otherJobId,
    conversation_id: '99999999-9999-9999-9999-999999999999',
    worker_pid: process.pid
  }), 'utf8');
  fs.writeFileSync(path.join(data, 'jobs', otherJobId, 'job.json'), JSON.stringify({
    job_id: otherJobId,
    status: 'running',
    topic: 'other-chat-task',
    conversation_id: '99999999-9999-9999-9999-999999999999',
    worker_pid: process.pid,
    created_at: new Date(BASE_NOW - 2000).toISOString()
  }), 'utf8');

  const dryRes = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    dryRun: true,
    nowMs: BASE_NOW
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.mode, 'dry_run');

  // Now add an active Codex job owned by CONV_OLD -> must block
  fs.writeFileSync(path.join(activeDir, `${jobId}.json`), JSON.stringify({
    job_id: jobId,
    conversation_id: CONV_OLD,
    worker_pid: process.pid
  }), 'utf8');
  fs.writeFileSync(path.join(data, 'jobs', jobId, 'job.json'), JSON.stringify({
    job_id: jobId,
    status: 'running',
    topic: 'running-task',
    conversation_id: CONV_OLD,
    worker_pid: process.pid,
    created_at: new Date(BASE_NOW - 2000).toISOString()
  }), 'utf8');

  const res1 = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    nowMs: BASE_NOW
  });
  assert.equal(res1.ok, false);
  assert.equal(res1.blocked, true);
  assert.equal(res1.active_codex.length, 1);

  // Remove Codex task, now simulate a running child subagent via mock ListConversations
  fs.rmSync(path.join(activeDir, `${jobId}.json`));
  const mockFetch = async url => {
    if (String(url).endsWith('/ListConversations')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          conversations: [
            { id: 'sub-idle', state: { runState: 'RUN_STATE_IDLE' }, annotations: { title: 'done' } },
            { id: 'sub-run', state: { runState: 'RUN_STATE_RUNNING' }, annotations: { title: 'working' } }
          ]
        })
      };
    }
    throw new Error('Unexpected API call: ' + url);
  };

  const res2 = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'test-token',
    fetchImpl: mockFetch,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    nowMs: BASE_NOW
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.blocked, true);
  assert.equal(res2.active_subagents.length, 1);
  assert.equal(res2.active_subagents[0].id, 'sub-run');
});

test('executeHandoff inherits planning model, creates new window, archives old window, and recall retrieves warm & cold history', async t => {
  const { project, data, storageDir, brainDir } = makeFixture(t);
  const oldTranscript = path.join(brainDir, CONV_OLD, '.system_generated', 'logs', 'transcript.jsonl');
  fs.writeFileSync(oldTranscript, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '排查滑点参数 alpha_slippage_bps 为什么被忽略' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, model: 'planner-expert-high', input_tokens: 8000, cache_read_tokens: 90000, content: '已核实 alpha_slippage_bps 在旧版本 parser.js 第 88 行被覆盖为 0。' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, model: 'executor-mid-model', input_tokens: 3000, cache_read_tokens: 95000, content: '运行完成。' })
  ].join('\n') + '\n', 'utf8');

  const apiCalls = [];
  const mockFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const payload = JSON.parse(init.body);
    apiCalls.push({ method, payload });
    if (method === 'ListConversations') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversations: [{ id: 'done-sub', state: { runState: 'RUN_STATE_IDLE' } }] }) };
    }
    if (method === 'GetConversation') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: CONV_OLD, annotations: { title: '滑点修复任务', tags: ['quant'] }, state: { summary: 'sum' } }) };
    }
    if (method === 'CreateConversation') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: CONV_NEW, annotations: { title: payload.title }, state: { runState: 'RUN_STATE_RUNNING' } } }) };
    }
    if (method === 'UpdateConversation') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: CONV_OLD, annotations: payload.annotations }) };
    }
    throw new Error('Unexpected method: ' + method);
  };

  const res = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    projectId: 'proj-1',
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'test-token',
    fetchImpl: mockFetch,
    content: VALID_BODY,
    gitSnapshot: { available: true, branch: 'main', head: 'abc1234', status_short: '', recent_commits: ['abc1234 init'], touched_files: ['src/engine.js'] },
    nowMs: BASE_NOW
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'created');
  assert.equal(res.next_title, '滑点修复任务 #2');
  assert.equal(res.model, 'planner-expert-high');
  assert.equal(res.to_conversation_id, CONV_NEW);
  assert.equal(res.old_archived, true);
  assert.equal(fs.existsSync(res.handoff_file), true);
  assert.equal(fs.existsSync(res.latest_file), true);
  assert.ok(res.handoff_file.includes(path.join('active', formatLocalDateFolder(BASE_NOW, 'day'))));
  assert.ok(path.basename(res.handoff_file).startsWith(formatLocalStamp(BASE_NOW)));

  const createCall = apiCalls.find(c => c.method === 'CreateConversation');
  assert.equal(createCall.payload.title, '滑点修复任务 #2');
  assert.equal(createCall.payload.model, 'planner-expert-high');
  const updateCall = apiCalls.find(c => c.method === 'UpdateConversation');
  assert.equal(updateCall.payload.annotations.archived, true);
  assert.ok(updateCall.payload.annotations.tags.includes('handed-off'));

  // Warm + cold recall test
  const warmRecall = recallHistory({
    projectRoot: project,
    query: 'engine.js',
    scope: { project, data },
    brainDir,
    options: { storageDir }
  });
  assert.ok(warmRecall.warm_hits.length >= 1);

  const deepRecall = recallHistory({
    projectRoot: project,
    query: 'alpha_slippage_bps',
    deep: true,
    scope: { project, data },
    brainDir,
    options: { storageDir }
  });
  assert.ok(deepRecall.cold_hits.length >= 1);
  assert.match(deepRecall.cold_hits[0].excerpt, /alpha_slippage_bps/);
});

test('executeHandoff stores into active/YYYY-MM-DD (or YYYY-MM), auto-cleans .tmp contentFile, and keeps external contentFile', async t => {
  const { root, project, data, storageDir, brainDir } = makeFixture(t);
  const handoffDir = resolveHandoffDir({}, { project, data }, project, { storageDir });
  const tmpDir = path.join(handoffDir, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpDraft = path.join(tmpDir, 'draft-handoff.md');
  fs.writeFileSync(tmpDraft, VALID_BODY, 'utf8');

  const resDay = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    contentFile: tmpDraft,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW
  });
  assert.equal(resDay.ok, true);
  assert.equal(resDay.cleaned_content_file, true);
  assert.equal(fs.existsSync(tmpDraft), false, 'Draft inside .tmp/ must be deleted after handoff');
  assert.ok(resDay.handoff_file.includes(path.join('active', formatLocalDateFolder(BASE_NOW, 'day'))));

  const extDraft = path.join(root, 'external-draft.md');
  fs.writeFileSync(extDraft, VALID_BODY, 'utf8');
  const resMonth = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    contentFile: extDraft,
    projectPolicy: { handoff: { date_folder: 'month' } },
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW + 60000
  });
  assert.equal(resMonth.ok, true);
  assert.equal(resMonth.cleaned_content_file, false);
  assert.equal(fs.existsSync(extDraft), true, 'External --content-file outside .tmp/ must NEVER be deleted');
  assert.ok(resMonth.handoff_file.includes(path.join('active', formatLocalDateFolder(BASE_NOW + 60000, 'month'))));
});

test('maintainHandoffProjectDir migrates flat files, archives aged handoffs, expires 60d archive, prunes reviews & .tmp, and preserves LATEST.md', t => {
  const { project, data, storageDir, brainDir } = makeFixture(t);
  const DAY = 24 * 3600 * 1000;
  const HOUR = 3600 * 1000;
  const now = BASE_NOW;
  const handoffDir = resolveHandoffDir({}, { project, data }, project, { storageDir });
  fs.mkdirSync(handoffDir, { recursive: true });

  const latestFile = path.join(handoffDir, 'LATEST.md');
  fs.writeFileSync(latestFile, '# LATEST\n', 'utf8');

  const writeDated = (fp, text, tsMs) => {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, text, 'utf8');
    const d = new Date(tsMs);
    fs.utimesSync(fp, d, d);
  };

  // 1) Recent flat handoff (2d old -> rank 1, keep_min=2 -> migrate to active/<date>/)
  const h1Ms = now - 2 * DAY;
  const h1Flat = path.join(handoffDir, `${formatLocalStamp(h1Ms)}-seq5-1111aaaa.md`);
  writeDated(h1Flat, '# handoff 1 recent flat\nalpha_recent_flat', h1Ms);

  // 2) Recent active handoff (5d old -> rank 2, keep_min=2 -> stay in active/)
  const h2Ms = now - 5 * DAY;
  const h2Active = path.join(handoffDir, 'active', formatLocalDateFolder(h2Ms, 'day'), `${formatLocalStamp(h2Ms)}-seq4-2222bbbb.md`);
  writeDated(h2Active, '# handoff 2 active\nalpha_active_recent', h2Ms);

  // 3) Aged flat handoff (20d old -> rank 3 > keep_min=2, age > 14d, <= 60d -> archive/<date>/, recall still hits!)
  const h3Ms = now - 20 * DAY;
  const h3Flat = path.join(handoffDir, `${formatLocalStamp(h3Ms)}-seq3-3333cccc.md`);
  writeDated(h3Flat, '# handoff 3 archived\nkeyword_archived_20d', h3Ms);

  // 4) Expired handoff in archive/ (70d old > 60d -> deleted & index pruned)
  const h4Ms = now - 70 * DAY;
  const h4ArchiveDir = path.join(handoffDir, 'archive', formatLocalDateFolder(h4Ms, 'day'));
  const h4Archive = path.join(h4ArchiveDir, `${formatLocalStamp(h4Ms)}-seq2-4444dddd.md`);
  writeDated(h4Archive, '# handoff 4 expired 70d', h4Ms);

  // 5) Expired flat handoff (75d old > 60d -> deleted directly & index pruned)
  const h5Ms = now - 75 * DAY;
  const h5Flat = path.join(handoffDir, `${formatLocalStamp(h5Ms)}-seq1-5555eeee.md`);
  writeDated(h5Flat, '# handoff 5 expired flat 75d', h5Ms);

  const indexFile = path.join(handoffDir, 'handoff-index.jsonl');
  const indexRows = [
    { handoff_id: '1111aaaa', seq: 5, next_title: 'T5', created_at: new Date(h1Ms).toISOString(), summary: 'alpha_recent_flat', keywords: ['alpha_recent_flat'], file_path: h1Flat },
    { handoff_id: '2222bbbb', seq: 4, next_title: 'T4', created_at: new Date(h2Ms).toISOString(), summary: 'alpha_active_recent', keywords: ['alpha_active_recent'], file_path: h2Active },
    { handoff_id: '3333cccc', seq: 3, next_title: 'T3', created_at: new Date(h3Ms).toISOString(), summary: 'keyword_archived_20d', keywords: ['keyword_archived_20d'], file_path: h3Flat },
    { handoff_id: '4444dddd', seq: 2, next_title: 'T2', created_at: new Date(h4Ms).toISOString(), summary: 'expired_70d', keywords: ['expired_70d'], file_path: h4Archive },
    { handoff_id: '5555eeee', seq: 1, next_title: 'T1', created_at: new Date(h5Ms).toISOString(), summary: 'expired_75d', keywords: ['expired_75d'], file_path: h5Flat }
  ];
  fs.writeFileSync(indexFile, indexRows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // Review packets: keep_max=2, retention=7d
  const r1Ms = now - 1 * DAY;
  const r1Flat = path.join(handoffDir, 'review-diff-1111111111111111.md');
  writeDated(r1Flat, 'review 1 recent flat', r1Ms);

  const r2Ms = now - 2 * DAY;
  const r2Dir = path.join(handoffDir, 'reviews', formatLocalDateFolder(r2Ms, 'day'));
  const r2File = path.join(r2Dir, `${formatLocalStamp(r2Ms)}-review-diff-2222222222222222.md`);
  writeDated(r2File, 'review 2 recent', r2Ms);

  const r3Ms = now - 3 * DAY; // rank 3 > review_keep_max=2 -> deleted
  const r3Dir = path.join(handoffDir, 'reviews', formatLocalDateFolder(r3Ms, 'day'));
  const r3File = path.join(r3Dir, `${formatLocalStamp(r3Ms)}-review-diff-3333333333333333.md`);
  writeDated(r3File, 'review 3 over keep_max', r3Ms);

  const r4Ms = now - 10 * DAY; // age 10d > 7d -> deleted
  const r4Flat = path.join(handoffDir, 'review-diff-4444444444444444.md');
  writeDated(r4Flat, 'review 4 expired flat', r4Ms);

  // .tmp files: 1 fresh (2h), 1 stale (30h)
  const tmpFresh = path.join(handoffDir, '.tmp', 'fresh.md');
  const tmpStale = path.join(handoffDir, '.tmp', 'stale.md');
  writeDated(tmpFresh, 'fresh tmp', now - 2 * HOUR);
  writeDated(tmpStale, 'stale tmp', now - 30 * HOUR);

  const cfg = {
    date_folder: 'day',
    active_retention_days: 14,
    active_keep_min: 2,
    archive_expire_days: 60,
    review_retention_days: 7,
    review_keep_max: 2
  };

  // When archive_expire_days = 0, expired archive items must NOT be deleted
  const dryNoExpire = maintainHandoffProjectDir(handoffDir, { ...cfg, archive_expire_days: 0 }, { nowMs: now, apply: false });
  assert.equal(dryNoExpire.deleted_archived_handoffs, 0);

  // Dry run with 60d expiry
  const dry = maintainHandoffProjectDir(handoffDir, cfg, { nowMs: now, apply: false });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.migrated_files, 3, 'h1Flat + h3Flat + r1Flat migrated');
  assert.equal(dry.archived_files, 1, 'h3Flat archived');
  assert.equal(dry.deleted_archived_handoffs, 2, 'h4Archive + h5Flat expired');
  assert.equal(dry.deleted_review_packets, 2, 'r3File + r4Flat pruned');
  assert.equal(dry.deleted_tmp_files, 1, 'tmpStale pruned');
  assert.equal(dry.pruned_index_entries, 2);
  assert.equal(fs.existsSync(h4Archive), true, 'Dry-run must not mutate disk');

  // Apply
  const applied = maintainHandoffProjectDir(handoffDir, cfg, { nowMs: now, apply: true });
  assert.equal(applied.dry_run, false);
  assert.equal(fs.existsSync(latestFile), true, 'LATEST.md must be preserved');
  assert.equal(fs.existsSync(h1Flat), false);
  assert.equal(fs.existsSync(path.join(handoffDir, 'active', formatLocalDateFolder(h1Ms, 'day'), path.basename(h1Flat))), true);
  assert.equal(fs.existsSync(h2Active), true);
  assert.equal(fs.existsSync(h3Flat), false);
  const h3ArchivedDst = path.join(handoffDir, 'archive', formatLocalDateFolder(h3Ms, 'day'), path.basename(h3Flat));
  assert.equal(fs.existsSync(h3ArchivedDst), true);
  assert.equal(fs.existsSync(h4Archive), false);
  assert.equal(fs.existsSync(h4ArchiveDir), false, 'Empty expired archive date directory must be removed');
  assert.equal(fs.existsSync(h5Flat), false);
  assert.equal(fs.existsSync(path.join(handoffDir, 'reviews', formatLocalDateFolder(r1Ms, 'day'), path.basename(r1Flat))), true);
  assert.equal(fs.existsSync(r2File), true);
  assert.equal(fs.existsSync(r3File), false);
  assert.equal(fs.existsSync(r3Dir), false, 'Empty review date directory must be removed');
  assert.equal(fs.existsSync(r4Flat), false);
  assert.equal(fs.existsSync(tmpFresh), true);
  assert.equal(fs.existsSync(tmpStale), false);

  const updatedIdx = readHandoffIndex(indexFile);
  assert.equal(updatedIdx.length, 3);
  const archivedRec = updatedIdx.find(x => x.handoff_id === '3333cccc');
  assert.equal(archivedRec.archived, true);
  assert.equal(archivedRec.file_path, h3ArchivedDst);

  // Recall must still find archived handoff
  const recallArchived = recallHistory({
    projectRoot: project,
    query: 'keyword_archived_20d',
    scope: { project, data },
    brainDir,
    options: { storageDir }
  });
  assert.equal(recallArchived.warm_hits.length, 1);
  assert.equal(recallArchived.warm_hits[0].archived, true);
  assert.equal(recallArchived.warm_hits[0].file_path, h3ArchivedDst);
});

test('maybeAutoMaintainProjectHandoffs respects auto_maintain_interval_hours throttle', t => {
  const { project, data, storageDir } = makeFixture(t);
  const handoffDir = resolveHandoffDir({}, { project, data }, project, { storageDir });
  fs.mkdirSync(handoffDir, { recursive: true });
  const cfg = { auto_maintain_interval_hours: 24 };

  const first = maybeAutoMaintainProjectHandoffs(handoffDir, cfg, { nowMs: BASE_NOW });
  assert.equal(first.skipped, false);

  const second = maybeAutoMaintainProjectHandoffs(handoffDir, cfg, { nowMs: BASE_NOW + 3600 * 1000 });
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'throttled');

  const third = maybeAutoMaintainProjectHandoffs(handoffDir, cfg, { nowMs: BASE_NOW + 25 * 3600 * 1000 });
  assert.equal(third.skipped, false);
});

test('maintainHandoffProjectDir & maintainHandoffStorage safety: non-handoff dirs ignored, archive_expire_days=0 keeps files, .tmp/*.tmp pruned, moveFileSafe avoids overwrite, relative paths & duplicate basename protected', t => {
  const { root, project, data, storageDir } = makeFixture(t);
  const DAY = 24 * 3600 * 1000;
  const HOUR = 3600 * 1000;
  const now = Date.now();

  // 1) Unrelated business directory inside storageDir (has .tmp/ and archive/ but no handoff markers) must be completely ignored!
  const unrelatedDir = path.join(storageDir, 'unrelated-business-module');
  const unrelatedTmp = path.join(unrelatedDir, '.tmp', 'keep-me.md');
  const unrelatedArch = path.join(unrelatedDir, 'archive', 'keep-arch.md');
  for (const fp of [unrelatedTmp, unrelatedArch]) {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, 'business data', 'utf8');
    const oldTs = new Date(now - 90 * DAY);
    fs.utimesSync(fp, oldTs, oldTs);
  }
  const storageRes = maintainHandoffStorage({ rootDirs: [storageDir], policy: { handoff: { archive_expire_days: 60 } }, nowMs: now, apply: true });
  assert.equal(storageRes.scanned_projects, 0);
  assert.equal(fs.existsSync(unrelatedTmp), true);
  assert.equal(fs.existsSync(unrelatedArch), true);

  // 2) Legitimate project handoff dir:
  const handoffDir = resolveHandoffDir({}, { project, data }, project, { storageDir });
  fs.mkdirSync(handoffDir, { recursive: true });
  const writeDated = (fp, text, tsMs) => {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, text, 'utf8');
    const d = new Date(tsMs);
    fs.utimesSync(fp, d, d);
  };

  // Duplicate basename: live file in active/ AND expired copy with SAME basename in archive/
  const dupName = `${formatLocalStamp(now - 2 * DAY)}-seq9-9999aaaa.md`;
  const activeDup = path.join(handoffDir, 'active', formatLocalDateFolder(now - 2 * DAY, 'day'), dupName);
  const archiveDup = path.join(handoffDir, 'archive', formatLocalDateFolder(now - 70 * DAY, 'day'), dupName);
  writeDated(activeDup, 'live active content', now - 2 * DAY);
  writeDated(archiveDup, 'old archive dup content', now - 70 * DAY);

  // Stale .tmp/*.tmp file (> 24h) must be pruned!
  const staleDotTmp = path.join(handoffDir, '.tmp', 'stale-draft.tmp');
  writeDated(staleDotTmp, 'stale tmp', now - 30 * HOUR);

  // 72d old flat handoff tested first with archive_expire_days=0 (apply=true -> moved to archive, NOT deleted)
  const old70Ms = now - 72 * DAY;
  const old70Flat = path.join(handoffDir, `${formatLocalStamp(old70Ms)}-seq1-7777eeee.md`);
  writeDated(old70Flat, 'keep forever when expire=0', old70Ms);

  const indexFile = path.join(handoffDir, 'handoff-index.jsonl');
  fs.writeFileSync(indexFile, [
    JSON.stringify({ handoff_id: '9999aaaa', seq: 9, created_at: new Date(now - 2 * DAY).toISOString(), file_path: activeDup }),
    JSON.stringify({ handoff_id: '7777eeee', seq: 1, created_at: new Date(old70Ms).toISOString(), file_path: old70Flat })
  ].join('\n') + '\n', 'utf8');

  // Test relative path passed to maintainHandoffProjectDir: dry_run and apply empty dir counts match
  const relHandoffDir = path.relative(process.cwd(), handoffDir);
  const noExpireDry = maintainHandoffProjectDir(relHandoffDir, {
    active_retention_days: 14,
    active_keep_min: 1,
    archive_expire_days: 0
  }, { nowMs: now, apply: false });
  assert.equal(noExpireDry.deleted_archived_handoffs, 0);
  assert.equal(noExpireDry.deleted_tmp_files, 1);
  assert.equal(noExpireDry.removed_empty_dirs, 0, 'archiveDup & activeDup stay when expire=0');

  const noExpireApplied = maintainHandoffProjectDir(relHandoffDir, {
    active_retention_days: 14,
    active_keep_min: 1,
    archive_expire_days: 0
  }, { nowMs: now, apply: true });
  assert.equal(noExpireApplied.deleted_archived_handoffs, 0);
  assert.equal(fs.existsSync(staleDotTmp), false, '.tmp/*.tmp older than 24h must be removed');
  assert.equal(fs.existsSync(path.join(handoffDir, 'archive', formatLocalDateFolder(old70Ms, 'day'), path.basename(old70Flat))), true);
  assert.equal(fs.existsSync(activeDup), true);

  // Now run with archive_expire_days=60: archiveDup (70d) is deleted, but activeDup's index entry MUST NOT be hijacked/deleted!
  const dry60 = maintainHandoffProjectDir(relHandoffDir, { active_keep_min: 1, archive_expire_days: 60 }, { nowMs: now, apply: false });
  assert.equal(dry60.deleted_archived_handoffs, 2);
  assert.equal(dry60.removed_empty_dirs, 2, 'Relative-path dry-run must predict removed empty archive date dirs');

  const app60 = maintainHandoffProjectDir(relHandoffDir, { active_keep_min: 1, archive_expire_days: 60 }, { nowMs: now, apply: true });
  assert.equal(app60.deleted_archived_handoffs, 2);
  assert.equal(app60.removed_empty_dirs, 2);
  const idxAfter = readHandoffIndex(indexFile);
  assert.equal(idxAfter.length, 1, 'Active record 9999aaaa must survive deletion of duplicate-named archive file');
  assert.equal(idxAfter[0].handoff_id, '9999aaaa');

  // 3) moveFileSafe never overwrites existing destination file
  const srcA = path.join(root, 'src-a.md');
  const dstB = path.join(root, 'dst-b.md');
  fs.writeFileSync(srcA, 'new content', 'utf8');
  fs.writeFileSync(dstB, 'existing content', 'utf8');
  const mv = moveFileSafe(srcA, dstB);
  assert.equal(mv.ok, true);
  assert.notEqual(mv.dest, dstB);
  assert.equal(fs.readFileSync(dstB, 'utf8'), 'existing content');
  assert.equal(fs.readFileSync(mv.dest, 'utf8'), 'new content');
});

test('inspectLinkedWorktrees & cleanMergedWorktrees audit linked worktrees and safely remove only merged clean ones', t => {
  const { spawnSync } = require('node:child_process');
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'handoff-wt-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  // 1) Merged + clean worktree (safe to clean)
  const wtMerged = path.join(root, 'wt-merged');
  git(repo, 'worktree', 'add', '-b', 'feat-merged', wtMerged);
  fs.writeFileSync(path.join(wtMerged, 'merged.txt'), 'ok\n', 'utf8');
  git(wtMerged, 'add', '.');
  git(wtMerged, 'commit', '-m', 'feat merged');
  git(repo, 'merge', '--no-ff', 'feat-merged', '-m', 'merge feat-merged');

  // 2) Unmerged clean worktree (must NOT be removed)
  const wtUnmerged = path.join(root, 'wt-unmerged');
  git(repo, 'worktree', 'add', '-b', 'feat-unmerged', wtUnmerged);
  fs.writeFileSync(path.join(wtUnmerged, 'wip.txt'), 'wip\n', 'utf8');
  git(wtUnmerged, 'add', '.');
  git(wtUnmerged, 'commit', '-m', 'feat unmerged');

  // 3) Merged-head but dirty worktree (must NOT be removed)
  const wtDirty = path.join(root, 'wt-dirty');
  git(repo, 'worktree', 'add', '-b', 'feat-dirty', wtDirty);
  fs.writeFileSync(path.join(wtDirty, 'unsaved.txt'), 'unsaved\n', 'utf8');

  const snap = collectGitSnapshot(repo);
  assert.equal(snap.available, true);
  assert.equal(snap.linked_worktrees.length, 3);

  const info = inspectLinkedWorktrees(repo);
  const byBranch = Object.fromEntries(info.linked_worktrees.map(w => [w.branch, w]));
  assert.equal(byBranch['feat-merged'].safe_to_clean, true);
  assert.equal(byBranch['feat-unmerged'].safe_to_clean, false);
  assert.ok(byBranch['feat-unmerged'].skip_reasons.includes('unmerged'));
  assert.equal(byBranch['feat-dirty'].safe_to_clean, false);
  assert.ok(byBranch['feat-dirty'].skip_reasons.includes('dirty'));

  // Dry-run leaves disk untouched
  const dry = cleanMergedWorktrees(repo, { apply: false });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.cleanable_count, 1);
  assert.equal(dry.cleaned_count, 0);
  assert.equal(fs.existsSync(wtMerged), true);

  // CLI parseArgs must treat --clean-merged-worktrees as a boolean flag without eating --apply
  const { parseArgs } = require('../scripts/mode.cjs');
  const parsed = parseArgs(['prune-cache', '--project', repo, '--clean-merged-worktrees', '--apply']);
  assert.equal(parsed['clean-merged-worktrees'], true);
  assert.equal(parsed.apply, true);
  const parsedTail = parseArgs(['prune-cache', '--project', repo, '--clean-merged-worktrees']);
  assert.equal(parsedTail['clean-merged-worktrees'], true);

  // Apply removes ONLY feat-merged and its merged branch; unmerged and dirty survive intact
  const applied = cleanMergedWorktrees(repo, { apply: true });
  assert.equal(applied.dry_run, false);
  assert.equal(applied.cleaned_count, 1);
  assert.deepEqual(applied.deleted_branches, ['feat-merged']);
  assert.equal(fs.existsSync(wtMerged), false);
  assert.equal(fs.existsSync(wtUnmerged), true);
  assert.equal(fs.existsSync(wtDirty), true);
});

test('default review_retention_days=0 keeps 15m inflight review packet, deletes older packets, and cleanupConsumedEphemeralPromptFile only cleans reviews/.tmp', t => {
  const { root, project, data, storageDir } = makeFixture(t);
  const MIN = 60 * 1000;
  const now = Date.now();
  const handoffDir = resolveHandoffDir({}, { project, data }, project, { storageDir });
  const dateDir = formatLocalDateFolder(now, 'day');

  const recentRev = path.join(handoffDir, 'reviews', dateDir, `${formatLocalStamp(now - 5 * MIN)}-review-diff-1111aaaa.md`);
  const expiredRev = path.join(handoffDir, 'reviews', dateDir, `${formatLocalStamp(now - 20 * MIN)}-review-diff-2222bbbb.md`);
  const tmpPrompt = path.join(handoffDir, '.tmp', 'pool-prompt.md');
  const extPrompt = path.join(root, 'external-prompt.md');

  for (const [fp, ts] of [[recentRev, now - 5 * MIN], [expiredRev, now - 20 * MIN], [tmpPrompt, now], [extPrompt, now]]) {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, 'prompt body', 'utf8');
    fs.utimesSync(fp, new Date(ts), new Date(ts));
  }

  // Default policy (review_retention_days=0 -> 15m grace, review_keep_max=1): keeps 5m packet, deletes 20m packet
  const cleanRes = cleanupReviewPacketsForProject(handoffDir, {}, { nowMs: now, apply: true });
  assert.equal(cleanRes.deleted, 1);
  assert.equal(fs.existsSync(recentRev), true);
  assert.equal(fs.existsSync(expiredRev), false);

  // cleanupConsumedEphemeralPromptFile deletes files inside reviews/ and .tmp/ and refuses external paths
  const r1 = cleanupConsumedEphemeralPromptFile(recentRev, [storageDir]);
  assert.equal(r1.cleaned, true);
  assert.equal(fs.existsSync(recentRev), false);

  const r2 = cleanupConsumedEphemeralPromptFile(tmpPrompt, [storageDir]);
  assert.equal(r2.cleaned, true);
  assert.equal(fs.existsSync(tmpPrompt), false);

  const r3 = cleanupConsumedEphemeralPromptFile(extPrompt, [storageDir]);
  assert.equal(r3.cleaned, false);
  assert.equal(fs.existsSync(extPrompt), true);
});

test('collectGitSnapshot preserves first character of first modified file in git status --short (including dotfiles)', t => {
  const { spawnSync } = require('node:child_process');
  const base = fs.realpathSync(process.env.CODEX_EXECUTOR_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(base, 'handoff-git-status-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, '.agents', 'rules', 'rule.md'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'config', 'app.json'), '{"v":1}\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'init');

  // Unstaged modifications produce leading-space lines (" M .agents/rules/rule.md") where global .trim() would truncate char 0!
  fs.writeFileSync(path.join(repo, '.agents', 'rules', 'rule.md'), 'v2\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'config', 'app.json'), '{"v":2}\n', 'utf8');

  const snap = collectGitSnapshot(repo);
  assert.equal(snap.available, true);
  assert.deepEqual(snap.touched_files, ['.agents/rules/rule.md', 'config/app.json']);
});

test('executeHandoff blocks mid-step (1/6 update_steps), allows once 6/6 completed, and honors explicit user handoff prompt or force=true', async t => {
  const { project, data, storageDir, brainDir } = makeFixture(t);
  const oldTranscript = path.join(brainDir, CONV_OLD, '.system_generated', 'logs', 'transcript.jsonl');

  const steps1Of6 = JSON.stringify([
    { status: 'done', title: '梳理旧模块' },
    { status: 'in_progress', title: '实现新接口' },
    { status: 'pending', title: '迁移调用方' },
    { status: 'pending', title: '补齐单测' },
    { status: 'pending', title: '回归校验' },
    { status: 'pending', title: '清理旧文件' }
  ]);
  fs.writeFileSync(oldTranscript, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>按计划执行 6 步重构</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      model: 'planner-expert-high',
      tool_calls: [{ name: 'default_api:update_steps', args: { steps: steps1Of6 } }]
    })
  ].join('\n') + '\n', 'utf8');

  // 1) Blocked at 1/6 steps
  const blockedRes = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.incomplete_steps.done_count, 1);
  assert.equal(blockedRes.incomplete_steps.total, 6);
  assert.match(blockedRes.reason, /1\/6/);

  // 2) Explicit user handoff command in latest <USER_REQUEST> bypasses incomplete-steps block
  fs.writeFileSync(oldTranscript, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>按计划执行 6 步重构</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [{ name: 'update_steps', args: { steps: steps1Of6 } }]
    }),
    JSON.stringify({ type: 'USER_INPUT', step_index: 3, content: '<USER_REQUEST>现在直接换窗接力</USER_REQUEST>' })
  ].join('\n') + '\n', 'utf8');

  const userExplicitDry = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    dryRun: true,
    nowMs: BASE_NOW + 1000
  });
  assert.equal(userExplicitDry.ok, true);

  // 3) Force=true also bypasses incomplete-steps block on normal prompt
  fs.writeFileSync(oldTranscript, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>继续执行，不要现在换窗</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [{ name: 'update_steps', args: { steps: steps1Of6 } }]
    })
  ].join('\n') + '\n', 'utf8');

  const negatedBlocked = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    dryRun: true,
    nowMs: BASE_NOW + 2000
  });
  assert.equal(negatedBlocked.ok, false);
  assert.equal(negatedBlocked.blocked, true);

  const forcedDry = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    force: true,
    dryRun: true,
    nowMs: BASE_NOW + 3000
  });
  assert.equal(forcedDry.ok, true);

  // 4) Once all 6/6 steps are done/skipped, normal executeHandoff succeeds without force
  const steps6Of6 = JSON.stringify([
    { status: 'done', title: '梳理旧模块' },
    { status: 'done', title: '实现新接口' },
    { status: 'done', title: '迁移调用方' },
    { status: 'done', title: '补齐单测' },
    { status: 'done', title: '回归校验' },
    { status: 'skipped', title: '清理旧文件' }
  ]);
  fs.writeFileSync(oldTranscript, [
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>按计划执行 6 步重构</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [{ name: 'update_steps', args: { steps: steps6Of6 } }]
    })
  ].join('\n') + '\n', 'utf8');

  const doneRes = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_OLD,
    lsAddress: null,
    csrfToken: null,
    content: VALID_BODY,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW + 4000
  });
  assert.equal(doneRes.ok, true);
});

test('executeHandoff archives old window reliably (ignoring stale archive_old_conversation=false, retrying transient failures, resolving subagent root) and reconcilePendingHandoffArchives repairs failures', async t => {
  const { root, project, data, storageDir, brainDir } = makeFixture(t);
  const stateFile = path.join(data, 'context-guard-state.json');
  const SUBAGENT_ID = '55555555-5555-5555-5555-555555555555';

  // Verify daemon hub_*.json credential discovery fallback when env vars are absent
  const fakeAppData = path.join(root, 'appdata');
  fs.mkdirSync(path.join(fakeAppData, 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(fakeAppData, 'daemon', 'hub_dead.json'), JSON.stringify({
    pid: 99999999,
    httpPort: 51111,
    csrfToken: 'dead-token'
  }), 'utf8');
  fs.writeFileSync(path.join(fakeAppData, 'daemon', 'hub_live.json'), JSON.stringify({
    pid: process.pid,
    httpPort: 53888,
    csrfToken: 'live-hub-token'
  }), 'utf8');

  const discovered = discoverLocalLsCredentials({ env: {}, appDataDir: fakeAppData });
  assert.equal(discovered.source, 'daemon_hub');
  assert.equal(discovered.lsAddress, '127.0.0.1:53888');
  assert.equal(discovered.csrfToken, 'live-hub-token');

  // Case 1: Subagent env ID resolves up to root CONV_OLD, inherits projectId from sourceConv.metadata,
  // archives old window even when projectPolicy.handoff.archive_old_conversation is false, and retries transient UpdateConversation failure!
  let updateAttempts = 0;
  const calls = [];

  const mockFetchRetrySuccess = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'GetConversation') {
      if (body.conversationId === SUBAGENT_ID) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            id: SUBAGENT_ID,
            metadata: { parentConversationId: CONV_OLD, rootConversationId: CONV_OLD, projectId: 'proj-meta' },
            annotations: { title: 'Subagent Worker' },
            state: { runState: 'RUN_STATE_RUNNING' }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          id: CONV_OLD,
          metadata: { projectId: 'proj-from-root' },
          annotations: { title: '主任务窗口', tags: ['existing-tag'] },
          state: { runState: 'RUN_STATE_IDLE' }
        })
      };
    }
    if (method === 'ListConversations') {
      // Live LS includes the invoking subagent itself as RUN_STATE_RUNNING under root parent; must not self-deadlock!
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          conversations: [{ id: SUBAGENT_ID, state: { runState: 'RUN_STATE_RUNNING' }, annotations: { title: 'Subagent Worker' } }]
        })
      };
    }
    if (method === 'CreateConversation') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversation: { id: CONV_NEW, annotations: { title: body.title } } })
      };
    }
    if (method === 'UpdateConversation') {
      updateAttempts += 1;
      if (updateAttempts === 1) {
        // Simulate proto3 omitting archived:true (default false omitted) despite HTTP 200 -> must detect & retry!
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: body.conversationId, annotations: { tags: body.annotations.tags } })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: body.conversationId, annotations: body.annotations })
      };
    }
    throw new Error('Unexpected method: ' + method);
  };

  const res1 = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    // Even if subagent explicitly passes its own SUBAGENT_ID as --conversation, root traversal must still resolve CONV_OLD!
    conversationId: SUBAGENT_ID,
    contextGuardStateFile: stateFile,
    projectPolicy: { handoff: { archive_old_conversation: false } },
    env: {},
    appDataDir: fakeAppData,
    fetchImpl: mockFetchRetrySuccess,
    archiveRetryDelaysMs: [5, 10],
    content: VALID_BODY,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.from_conversation_id, CONV_OLD, 'Subagent handoff must resolve and archive root parent conversation');
  assert.equal(res1.to_conversation_id, CONV_NEW);
  assert.equal(res1.old_archived, true);
  assert.equal(updateAttempts, 2);
  const createCall = calls.find(c => c.method === 'CreateConversation');
  assert.equal(createCall.body.projectId, 'proj-from-root');
  const lastUpdate = calls.filter(c => c.method === 'UpdateConversation').pop();
  assert.equal(lastUpdate.body.conversationId, CONV_OLD);
  assert.equal(lastUpdate.body.annotations.archived, true);
  assert.deepEqual(lastUpdate.body.annotations.tags, ['existing-tag', 'handed-off']);

  // Case 2: Persistent UpdateConversation failure reports old_archived=false + archive_error, then reconcilePendingHandoffArchives repairs it!
  const CONV_FAIL = '66666666-6666-6666-6666-666666666666';
  const CONV_NEXT2 = '77777777-7777-7777-7777-777777777777';
  fs.mkdirSync(path.join(brainDir, CONV_FAIL, '.system_generated', 'logs'), { recursive: true });
  let allowArchiveNow = false;
  const mockFetchFailThenRecover = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    if (method === 'GetConversation') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: body.conversationId, annotations: { title: '待补偿窗口', tags: [] } })
      };
    }
    if (method === 'ListConversations') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversations: [] }) };
    }
    if (method === 'CreateConversation') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: CONV_NEXT2 } }) };
    }
    if (method === 'UpdateConversation') {
      if (!allowArchiveNow) {
        return { ok: false, status: 500, text: async () => 'LS busy' };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: body.conversationId, annotations: body.annotations }) };
    }
    throw new Error('Unexpected method: ' + method);
  };

  const resFail = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_FAIL,
    contextGuardStateFile: stateFile,
    lsAddress: '127.0.0.1:53888',
    csrfToken: 'live-hub-token',
    fetchImpl: mockFetchFailThenRecover,
    archiveRetryDelaysMs: [1],
    content: VALID_BODY,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW + 5000
  });
  assert.equal(resFail.ok, true);
  assert.equal(resFail.to_conversation_id, CONV_NEXT2);
  assert.equal(resFail.old_archived, false);
  assert.match(resFail.archive_error, /UpdateConversation failed/);

  // Now LS recovers; background reconcilePendingHandoffArchives repairs CONV_FAIL
  allowArchiveNow = true;
  const reconciled = await reconcilePendingHandoffArchives({
    stateFile,
    lsAddress: '127.0.0.1:53888',
    csrfToken: 'live-hub-token',
    fetchImpl: mockFetchFailThenRecover,
    retryDelaysMs: [1],
    nowMs: BASE_NOW + 10000
  });
  assert.equal(reconciled.checked, 1);
  assert.equal(reconciled.archived, 1);

  const reconciledAgain = await reconcilePendingHandoffArchives({
    stateFile,
    lsAddress: '127.0.0.1:53888',
    csrfToken: 'live-hub-token',
    fetchImpl: mockFetchFailThenRecover,
    nowMs: BASE_NOW + 11000
  });
  assert.equal(reconciledAgain.checked, 0);
  assert.equal(reconciledAgain.archived, 0);

  // Case 3: Explicit archiveOld: false (--no-archive-old) skips archived=true while tagging handed-off
  const CONV_NOARCH = '88888888-8888-8888-8888-888888888888';
  let noArchPayload = null;
  const resNoArch = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: CONV_NOARCH,
    contextGuardStateFile: stateFile,
    archiveOld: false,
    lsAddress: '127.0.0.1:53888',
    csrfToken: 'live-hub-token',
    fetchImpl: async (url, init) => {
      const method = String(url).split('/').pop();
      const body = JSON.parse(init.body);
      if (method === 'UpdateConversation') noArchPayload = body;
      return mockFetchFailThenRecover(url, init);
    },
    content: VALID_BODY,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW + 15000
  });
  assert.equal(resNoArch.ok, true);
  assert.equal(resNoArch.old_archived, false);
  assert.equal(Object.hasOwn(noArchPayload.annotations, 'archived'), false);
  assert.ok(noArchPayload.annotations.tags.includes('handed-off'));

  // Case 4: Online without conversationId (even with archiveOld: false) and ambiguous or foreign-project running roots must block
  const resMissingId = await executeHandoff({
    projectRoot: project,
    scope: { project, data },
    scopes: [{ project, data }],
    storageDir,
    brainDir,
    conversationId: '',
    projectId: 'proj-target',
    archiveOld: false,
    env: {},
    lsAddress: '127.0.0.1:53888',
    csrfToken: 'live-hub-token',
    fetchImpl: async url => {
      const method = String(url).split('/').pop();
      if (method === 'ListConversations') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            conversations: [
              { id: CONV_OLD, metadata: { projectId: 'proj-other' }, state: { runState: 'RUN_STATE_RUNNING' } }
            ]
          })
        };
      }
      throw new Error('Must not CreateConversation when source conversationId belongs to another project: ' + method);
    },
    content: VALID_BODY,
    gitSnapshot: { available: false },
    skipMaintenance: true,
    nowMs: BASE_NOW + 20000
  });
  assert.equal(resMissingId.ok, false);
  assert.equal(resMissingId.blocked, true);
  assert.equal(resMissingId.missing_conversation_id, true);
});
