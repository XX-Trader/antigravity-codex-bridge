'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  nextConversationTitle,
  validateHandoffContent,
  executeHandoff,
  recallHistory
} = require('../src/handoff.cjs');

const CONV_OLD = '33333333-3333-3333-3333-333333333333';
const CONV_NEW = '44444444-4444-4444-4444-444444444444';
const BASE_NOW = 1780308000000;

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
