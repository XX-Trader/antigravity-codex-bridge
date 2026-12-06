'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
  const {
  isSourceFile,
  isTestFile,
  isQuantStrategySourceFile,
  inspectWorkingTreeDiff,
  pickQuotaPreferredEngine,
  evaluateReviewPoolEligibility,
  recordDiffReviewActivity,
  evaluateDiffReviewStopGate,
  buildReviewDiffPacket
} = require('../src/diff-review-guard.cjs');
const { postToolHook, stopHook, contextHook } = require('../src/router.cjs');
const { setConversationHandoffPrefs } = require('../src/context-guard.cjs');
const { saveAtomic, saveRoutingPolicy } = require('../src/routing-policy.cjs');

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

test('isSourceFile filters docs, lockfiles, and temp artifacts; isQuantStrategySourceFile strictly separates strategy coding from non-strategy quant files', () => {
  assert.equal(isSourceFile('src/router.cjs'), true);
  assert.equal(isSourceFile('README.md'), false);
  assert.equal(isSourceFile('docs/notes.txt'), false);
  assert.equal(isSourceFile('package-lock.json'), false);
  assert.equal(isSourceFile('.tmp/scratch.js'), false);

  // Strategy coding files (EN + ZH + rebalance) -> true
  assert.equal(isQuantStrategySourceFile('src/strategies/momentum_strategy.py'), true);
  assert.equal(isQuantStrategySourceFile('src/factors/momentum_alpha.py'), true);
  assert.equal(isQuantStrategySourceFile('src/rebalance.py'), true);
  assert.equal(isQuantStrategySourceFile('src/动量策略.py'), true);
  assert.equal(isQuantStrategySourceFile('src/双均线回测.py'), true);

  // Quant non-strategy files (even inside src/) -> false (must NEVER auto-pick Claude)
  assert.equal(isQuantStrategySourceFile('src/download_factor_data.py'), false);
  assert.equal(isQuantStrategySourceFile('src/backfill_signal_table.py'), false);
  assert.equal(isQuantStrategySourceFile('src/sync_strategy_db.py'), false);
  assert.equal(isQuantStrategySourceFile('src/ui_strategy_panel.tsx'), false);
  assert.equal(isQuantStrategySourceFile('etl/factor_loader.py'), false);
  assert.equal(isQuantStrategySourceFile('tests/strategy.test.py'), false);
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

  // Now make a significant 50-line source change -> Stop hook should pull back once (fixture min_changed_lines=40)
  const bigLines = Array.from({ length: 50 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'app.js'), bigLines, 'utf8');
  const diffInfo = inspectWorkingTreeDiff(project, { diffReviewConfig: { min_changed_lines: 40, min_changed_files: 3 } });
  assert.equal(diffInfo.is_significant, true);
  assert.ok(diffInfo.prod_added_lines >= 45);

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
  const bigLines = Array.from({ length: 160 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'new_module.js'), bigLines, 'utf8');

  const storageDir = path.join(root, 'handoffs');
  const pkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data },
    policyPath,
    storageDir,
    goal: '新增模块 x0..x159',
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
  assert.match(pkt.packet_file, /[\\/]reviews[\\/]\d{4}-\d{2}-\d{2}[\\/]\d{8}-\d{4}-review-diff-/);
  const content = fs.readFileSync(pkt.packet_file, 'utf8');
  assert.match(content, /新增模块 x0\.\.x159/);
  assert.match(content, /快审控耗原则/);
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

  // Generating a newer diff review packet >15m later immediately prunes the consumed previous packet
  fs.writeFileSync(path.join(project, 'src', 'new_module.js'), bigLines + 'export const zNext = 1;\n', 'utf8');
  const pkt2 = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data },
    policyPath,
    storageDir,
    goal: '第二轮改动',
    testSummary: '通过',
    conversationId: CONV_A,
    nowMs: BASE_NOW + 20 * 60 * 1000
  });
  assert.equal(pkt2.ok, true);
  assert.equal(fs.existsSync(pkt2.packet_file), true);
  assert.equal(fs.existsSync(pkt.packet_file), false, 'Old review packet (>15m) must be auto-pruned when building next packet');
});

test('non-quant complex changes pick Gemini vs Codex by quota and NEVER auto-pick Claude; quant projects allow Claude pool', t => {
  const { root, project, data, transcriptPath, policyPath } = makeGitFixture(t);
  const generalProjects = [{ project, data, review_category: 'general' }];
  const quantProjects = [{ project, data, review_category: 'quant' }];

  saveAtomic(policyPath, {
    schema: 1,
    default_mode: 'agy',
    agy_host_models: {
      standard: 'hydrogen',
      complex: 'neon',
      expert: 'carbon'
    },
    agy_model_pools: {
      claude: {
        match: 'claude',
        default_model: 'claude-sonnet-5-5-high',
        review_model: 'claude-opus-5-5-high'
      }
    },
    diff_review: {
      mode: 'auto',
      min_changed_lines: 40,
      min_changed_files: 3,
      complex_min_changed_lines: 150,
      complex_min_changed_files: 5,
      max_pullbacks_per_diff: 1,
      prefer_reviewer: 'auto'
    }
  });

  // High-risk path (src/router.js) with >= 40 added production lines -> classified as complex/high-risk
  const routerLines = Array.from({ length: 45 }, (_, i) => `export const routeStep${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'router.js'), routerLines, 'utf8');
  postToolHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    toolCall: { name: 'write_file', args: { Path: path.join(project, 'src', 'router.js') } }
  }, generalProjects, { policyPath, nowMs: BASE_NOW });

  const diffInfo = inspectWorkingTreeDiff(project);
  assert.equal(diffInfo.is_significant, true);
  assert.equal(diffInfo.is_complex, true);
  assert.ok(diffInfo.high_risk_hits.includes('src/router.js'));

  // 1) Non-quant project: must NEVER recommend Claude pool even when configured; chooses Gemini vs Codex by remaining quota
  const stopGeneral = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-neon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, generalProjects, { policyPath, nowMs: BASE_NOW + 1000 });
  assert.equal(stopGeneral.decision, 'continue');
  assert.match(stopGeneral.reason, /复杂\/高风险源码改动/);
  assert.match(stopGeneral.reason, /src\/router\.js/);
  assert.doesNotMatch(stopGeneral.reason, /pool-run --pool claude/);
  assert.doesNotMatch(stopGeneral.reason, /claude-opus-5-5-high/);
  assert.match(stopGeneral.reason, /Claude 池仅限量化策略编写/);
  assert.match(stopGeneral.reason, /scripts\/Mode\.ps1"\s+review-diff/);

  // Direct quota-based routing verification for non-quant project:
  const policyGeneral = {
    review_category: 'general',
    agy_host_models: { standard: 'hydrogen', complex: 'neon', expert: 'carbon' },
    agy_model_pools: { claude: { review_model: 'claude-opus-5-5-high' } },
    diff_review: { mode: 'auto', prefer_reviewer: 'auto' }
  };
  const pktGeminiMore = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data },
    projectPolicy: policyGeneral,
    policyPath,
    storageDir: path.join(root, 'handoffs'),
    modelName: 'gemini-4-neon-high',
    codexExhausted: false,
    codexPacing: { available: true, used_percent: 70 }, // 30% remaining
    agyPacing: { window_7d: { used_percent: 20, usable_remaining_percent: 70 }, window_5h: { used_percent: 10 }, limited: false }, // 70% usable remaining (respects 10% buffer!)
    nowMs: BASE_NOW + 1200
  });
  assert.equal(pktGeminiMore.ok, true);
  assert.equal(pktGeminiMore.is_complex, true);
  assert.match(pktGeminiMore.recommended_reviewer, /^新建 invoke_subagent\(TypeName="research", Model="inherit"/);
  assert.match(pktGeminiMore.recommended_reviewer, /manage_subagents\(kill\)/);
  assert.match(pktGeminiMore.recommended_reviewer, /Gemini 可用余量 70% ≥ Codex 余量 30%/);
  assert.doesNotMatch(pktGeminiMore.recommended_reviewer, /claude-opus-5-5-high/);

  // Linear pacing delta comparison: Gemini behind pace (-19.1%) beats Codex ahead of pace (+52.2%) even if raw remaining differed
  const linearPickGemini = pickQuotaPreferredEngine({
    codexPacing: { available: true, used_percent: 60, pacing_delta: 52.24 },
    agyPacing: { window_7d: { used_percent: 40.1, usable_remaining_percent: 49.9, pacing_delta: -19.11 }, window_5h: { used_percent: 9.8 }, limited: false }
  });
  assert.equal(linearPickGemini.engine, 'gemini');
  assert.match(linearPickGemini.note, /Gemini 7天线性余量更充裕/);

  const linearPickCodex = pickQuotaPreferredEngine({
    codexPacing: { available: true, used_percent: 25, pacing_delta: -18.5 },
    agyPacing: { window_7d: { used_percent: 45, usable_remaining_percent: 45, pacing_delta: 14.2 }, window_5h: { used_percent: 10 }, limited: false }
  });
  assert.equal(linearPickCodex.engine, 'codex');
  assert.match(linearPickCodex.note, /Codex 线性余量更充裕/);

  const pktCodexMore = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data },
    projectPolicy: policyGeneral,
    policyPath,
    storageDir: path.join(root, 'handoffs'),
    modelName: 'gemini-4-hydrogen-medium',
    codexExhausted: false,
    codexPacing: { available: true, used_percent: 15 }, // 85% remaining
    agyPacing: { window_7d: { used_percent: 60 }, window_5h: { used_percent: 50 }, limited: false }, // 40% remaining
    nowMs: BASE_NOW + 1300
  });
  assert.match(pktCodexMore.recommended_reviewer, /^codex_run\(review_only=true\)/);
  assert.match(pktCodexMore.recommended_reviewer, /Codex 余量 85% > Gemini 可用余量 40%/);
  assert.match(pktCodexMore.recommended_reviewer, /切换至 Gemini 强模型（carbon）/);
  assert.doesNotMatch(pktCodexMore.recommended_reviewer, /claude-opus-5-5-high/);

  // 2a) Quant project modifying NON-strategy code (src/router.js, etl/download_kline.py, tests/strategy.test.py) MUST NOT auto-pick Claude pool
  fs.mkdirSync(path.join(project, 'etl'), { recursive: true });
  fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(project, 'etl', 'download_kline.py'), Array.from({ length: 20 }, (_, i) => `row_${i} = ${i}`).join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(project, 'tests', 'strategy.test.py'), Array.from({ length: 20 }, (_, i) => `assert ${i} == ${i}`).join('\n') + '\n', 'utf8');
  const claudeLinearOk = {
    claude: {
      window_active: true,
      weekly_used_percent: 20,
      target_used_percent: 32.31,
      usable_remaining_percent: 70,
      remaining_days: 4.49,
      linear_remaining_percent: 12.31,
      linear_quota_available: true,
      linear_quota_reason: null,
      stopped: false
    }
  };
  const claudeLinearExhausted = {
    claude: {
      window_active: true,
      weekly_used_percent: 84.99,
      target_used_percent: 32.31,
      usable_remaining_percent: 5.01,
      remaining_days: 4.49,
      linear_remaining_percent: 0,
      linear_quota_available: false,
      linear_quota_reason: 'pool_linear_quota_exhausted',
      stopped: false
    }
  };

  const pktQuantNonStrategy = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { ...policyGeneral, review_category: 'quant' },
    policyPath,
    storageDir: path.join(root, 'handoffs'),
    modelName: 'gemini-4-carbon-high',
    codexExhausted: false,
    agyModelPools: claudeLinearOk,
    nowMs: BASE_NOW + 1400
  });
  assert.equal(pktQuantNonStrategy.ok, true);
  assert.equal(pktQuantNonStrategy.is_complex, true);
  assert.equal(pktQuantNonStrategy.is_quant_strategy_change, false);
  assert.doesNotMatch(pktQuantNonStrategy.recommended_reviewer, /pool-run --pool claude/);
  assert.doesNotMatch(pktQuantNonStrategy.recommended_reviewer, /claude-opus-5-5-high/);
  assert.match(pktQuantNonStrategy.recommended_reviewer, /Claude 池仅限量化策略编写/);

  // 2b) Quant project writing actual STRATEGY source (src/strategies/momentum_strategy.py):
  fs.mkdirSync(path.join(project, 'src', 'strategies'), { recursive: true });
  fs.writeFileSync(
    path.join(project, 'src', 'strategies', 'momentum_strategy.py'),
    Array.from({ length: 35 }, (_, i) => `signal_${i} = ${i} * 0.1`).join('\n') + '\n',
    'utf8'
  );
  // 2b-1) When Claude has NO linear quota (ahead of linear pace: 84.99% used vs 32.31% target, 4.49 days left), Claude MUST be blocked!
  const pktQuantNoLinear = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { ...policyGeneral, review_category: 'quant' },
    policyPath,
    storageDir: path.join(root, 'handoffs'),
    modelName: 'gemini-4-carbon-high',
    codexExhausted: false,
    agyModelPools: claudeLinearExhausted,
    nowMs: BASE_NOW + 1450
  });
  assert.equal(pktQuantNoLinear.ok, true);
  assert.equal(pktQuantNoLinear.is_quant_strategy_change, true);
  assert.doesNotMatch(pktQuantNoLinear.recommended_reviewer, /pool-run --pool claude/);
  assert.doesNotMatch(pktQuantNoLinear.recommended_reviewer, /claude-opus-5-5-high/);
  assert.match(pktQuantNoLinear.recommended_reviewer, /无可用线性额度/);
  assert.match(pktQuantNoLinear.recommended_reviewer, /禁止使用 claude 审核/);

  // 2b-2) When Claude quota is uncalibrated/missing, Claude MUST also be blocked (fail-closed)!
  const pktQuantUncalibrated = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { ...policyGeneral, review_category: 'quant' },
    policyPath,
    storageDir: path.join(root, 'handoffs'),
    modelName: 'gemini-4-carbon-high',
    codexExhausted: false,
    nowMs: BASE_NOW + 1475
  });
  assert.doesNotMatch(pktQuantUncalibrated.recommended_reviewer, /pool-run --pool claude/);
  assert.match(pktQuantUncalibrated.recommended_reviewer, /实时线性额度未标定/);

  // 2b-3) When Claude HAS remaining days + positive linear quota -> Claude strong pool IS permitted
  const pktQuant = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { ...policyGeneral, review_category: 'quant' },
    policyPath,
    storageDir: path.join(root, 'handoffs'),
    modelName: 'gemini-4-carbon-high',
    codexExhausted: false,
    agyModelPools: claudeLinearOk,
    nowMs: BASE_NOW + 1500
  });
  assert.equal(pktQuant.ok, true);
  assert.equal(pktQuant.is_complex, true);
  assert.equal(pktQuant.is_quant_strategy_change, true);
  assert.ok(pktQuant.quant_strategy_hits.includes('src/strategies/momentum_strategy.py'));
  assert.match(pktQuant.recommended_reviewer, /pool-run --pool claude/);
  assert.match(pktQuant.recommended_reviewer, /claude-opus-5-5-high/);
  assert.match(pktQuant.recommended_reviewer, /剩余 4\.49 天，线性余量 12\.31%/);
  const pktBody = fs.readFileSync(pktQuant.packet_file, 'utf8');
  assert.match(pktBody, /quant-strategy\/high-risk/);
  assert.match(pktBody, /claude-opus-5-5-high/);

  // 3) Per-conversation toggle: turning OFF auto_diff_review skips Stop gate & updates contextHook prompt
  const ctxStateFile = path.join(path.dirname(policyPath), 'context-guard-state.json');
  setConversationHandoffPrefs(ctxStateFile, CONV_A, { auto_diff_review: false }, BASE_NOW + 2000);
  fs.writeFileSync(path.join(project, 'src', 'router.js'), routerLines + 'export const routeExtra = 999;\n', 'utf8');
  const stopWhenDisabled = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, quantProjects, { policyPath, contextGuardStateFile: ctxStateFile, nowMs: BASE_NOW + 2100 });
  assert.deepEqual(stopWhenDisabled, {});

  const promptOff = contextHook({
    hookEventName: 'SessionStart',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-hydrogen-medium'
  }, quantProjects, { policyPath, contextGuardStateFile: ctxStateFile, nowMs: BASE_NOW + 2200 });
  const msgOff = promptOff?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msgOff, /复杂改动自动强模型审核：当前状态=已关闭/);

  // Turning ON auto_diff_review explicitly overrides even global mode=off; Claude is only offered when Claude has linear quota
  saveRoutingPolicy(policyPath, {
    schema: 1,
    default_mode: 'agy',
    agy_model_pools: {
      claude: {
        match: 'claude',
        review_model: 'claude-opus-5-5-high',
        weekly_protect_used_percent: 90,
        manual_snapshot: {
          weekly_used_percent: 15,
          weekly_resets_at: new Date(BASE_NOW + 96 * 3600000).toISOString(),
          five_hour_used_percent: 10,
          five_hour_resets_at: new Date(BASE_NOW + 4 * 3600000).toISOString(),
          recorded_at: new Date(BASE_NOW).toISOString()
        }
      }
    },
    diff_review: { mode: 'off', prefer_reviewer: 'auto' }
  });
  setConversationHandoffPrefs(ctxStateFile, CONV_A, { auto_diff_review: true }, BASE_NOW + 2300);
  const stopWhenForcedOn = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, quantProjects, { policyPath, contextGuardStateFile: ctxStateFile, nowMs: BASE_NOW + 2400 });
  assert.equal(stopWhenForcedOn.decision, 'continue');
  assert.match(stopWhenForcedOn.reason, /claude-opus-5-5-high/);

  const promptOn = contextHook({
    hookEventName: 'PreInvocation',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high'
  }, quantProjects, { policyPath, contextGuardStateFile: ctxStateFile, nowMs: BASE_NOW + 2500 });
  const msgOn = promptOn?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msgOn, /复杂改动自动强模型审核：当前状态=已开启/);
  assert.match(msgOn, /claude-opus-5-5-high/);

  // When Claude manual_snapshot is over linear pace (85% used with 4 days left), contextHook & stopHook MUST disable Claude!
  saveRoutingPolicy(policyPath, {
    schema: 1,
    default_mode: 'agy',
    agy_model_pools: {
      claude: {
        match: 'claude',
        review_model: 'claude-opus-5-5-high',
        weekly_protect_used_percent: 90,
        manual_snapshot: {
          weekly_used_percent: 85,
          weekly_resets_at: new Date(BASE_NOW + 96 * 3600000).toISOString(),
          five_hour_used_percent: 20,
          five_hour_resets_at: new Date(BASE_NOW + 4 * 3600000).toISOString(),
          recorded_at: new Date(BASE_NOW).toISOString()
        }
      }
    },
    diff_review: { mode: 'off', prefer_reviewer: 'auto' }
  });
  const promptNoLinear = contextHook({
    hookEventName: 'PreInvocation',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high'
  }, quantProjects, { policyPath, contextGuardStateFile: ctxStateFile, nowMs: BASE_NOW + 2600 });
  const msgNoLinear = promptNoLinear?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msgNoLinear, /禁止使用 claude 审核/);
  assert.doesNotMatch(msgNoLinear, /pool-run --pool claude/);

  // Weak host model (hydrogen) must NOT satisfy independent strong-model diff review via Model="inherit"
  const weakReviewRec = recordDiffReviewActivity({
    conversationId: CONV_A,
    modelName: 'gemini-4-hydrogen-medium',
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'inherit', Role: 'Independent Diff Reviewer', Prompt: 'review diff' }
    }
  }, { project, data }, policyGeneral, { policyPath, nowMs: BASE_NOW + 2700 });
  assert.equal(weakReviewRec.recorded, false);

  // Quoted Mode.ps1 path with pool-run --exec-mode plan MUST record review; --exec-mode auto MUST NOT
  const quotedAutoPool = recordDiffReviewActivity({
    conversationId: CONV_A,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'pwsh -NoProfile -File "D:/bridge/scripts/Mode.ps1" pool-run --pool claude --exec-mode auto --prompt "edit"' }
    }
  }, { project, data }, policyGeneral, { policyPath, nowMs: BASE_NOW + 2750 });
  assert.equal(quotedAutoPool.recorded, false);

  const quotedPlanPool = recordDiffReviewActivity({
    conversationId: CONV_A,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'pwsh -NoProfile -File "D:/bridge/scripts/Mode.ps1" pool-run --pool claude --exec-mode plan --prompt-file "p.md"' }
    }
  }, { project, data }, policyGeneral, { policyPath, nowMs: BASE_NOW + 2800 });
  assert.equal(quotedPlanPool.recorded, true);
  assert.ok(quotedPlanPool.reviewed_hash);

  // Symmetric exhaustion short-circuit: when Gemini is 100% exhausted and Codex is only protected (not exhausted), pick Codex!
  const pickWhenGeminiExhausted = pickQuotaPreferredEngine({
    codexPacing: { available: true, used_percent: 95, pacing_delta: 20, band: 'codex_protected', hard_limited: false },
    agyPacing: { window_7d: { used_percent: 30, usable_remaining_percent: 60, pacing_delta: -25 }, window_5h: { used_percent: 100 }, limited: true, exhausted: true }
  });
  assert.equal(pickWhenGeminiExhausted.engine, 'codex');
  assert.match(pickWhenGeminiExhausted.note, /Gemini 当前已耗尽/);

  assert.equal(evaluateReviewPoolEligibility({ poolName: 'claude', isQuantOnly: true }, claudeLinearExhausted).eligible, false);
  assert.equal(evaluateReviewPoolEligibility({ poolName: 'claude', isQuantOnly: true }, claudeLinearOk).eligible, true);
});

test('Plan B tiered diff-review ignores pure deletions, test-only additions, and small edits under default 150-line threshold', t => {
  const { project, git } = makeGitFixture(t);
  assert.equal(isTestFile('test/foo.test.cjs'), true);
  assert.equal(isTestFile('src/app.spec.ts'), true);
  assert.equal(isTestFile('src/test_router.py'), true);
  assert.equal(isTestFile('pkg/router_test.go'), true);
  assert.equal(isTestFile('src/app.js'), false);

  // Commit a 220-line legacy file, then DELETE 200 lines of it -> pure deletion MUST NOT trigger review!
  const legacyLines = Array.from({ length: 220 }, (_, i) => `const legacy${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'legacy.js'), legacyLines, 'utf8');
  git('add', '.');
  git('commit', '-m', 'add legacy');

  fs.writeFileSync(path.join(project, 'src', 'legacy.js'), 'const legacy0 = 0;\n', 'utf8');
  const pureDeleteDiff = inspectWorkingTreeDiff(project);
  assert.equal(pureDeleteDiff.available, true);
  assert.ok(pureDeleteDiff.deleted_lines >= 200);
  assert.equal(pureDeleteDiff.prod_added_lines, 0);
  assert.equal(pureDeleteDiff.is_significant, false, 'Pure code deletions must NEVER trigger automatic diff review');

  // Add 220 lines in test files (both tests/ dir and root test_*.py) -> test-only additions MUST NOT trigger review!
  fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'router.test.js'), Array.from({ length: 220 }, (_, i) => `assert(${i} === ${i});`).join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(project, 'src', 'test_router.py'), Array.from({ length: 60 }, (_, i) => `assert ${i} == ${i}`).join('\n') + '\n', 'utf8');
  const testOnlyDiff = inspectWorkingTreeDiff(project);
  assert.equal(testOnlyDiff.prod_added_lines, 0);
  assert.equal(testOnlyDiff.is_significant, false, 'Test-only additions (even mentioning router) must NEVER trigger automatic diff review');

  // Trailing-newline boundary: 39-line untracked high-risk file MUST count as 39 lines (<40), not 40!
  fs.writeFileSync(path.join(project, 'src', 'router.js'), Array.from({ length: 39 }, (_, i) => `const r${i} = ${i};`).join('\n') + '\n', 'utf8');
  const exact39Diff = inspectWorkingTreeDiff(project);
  assert.equal(exact39Diff.prod_added_lines, 39);
  assert.equal(exact39Diff.is_significant, false, '39-line untracked high-risk file must not off-by-one into >=40');

  // Staged + unstaged edit to the same file must NOT double-count added lines against HEAD
  fs.writeFileSync(path.join(project, 'src', 'app.js'), Array.from({ length: 80 }, (_, i) => `const a${i} = ${i};`).join('\n') + '\n', 'utf8');
  git('add', 'src/app.js');
  fs.writeFileSync(path.join(project, 'src', 'app.js'), Array.from({ length: 82 }, (_, i) => `const a${i} = ${i};`).join('\n') + '\n', 'utf8');
  const stagedAndUnstaged = inspectWorkingTreeDiff(project);
  assert.ok(stagedAndUnstaged.prod_added_lines < 130, `Expected no double-count (<130), got ${stagedAndUnstaged.prod_added_lines}`);
  assert.equal(stagedAndUnstaged.is_significant, false, 'Small edits (<150 total prod added & <40 high-risk added) must NOT trigger review');

  // Once total added production lines reaches >= 150 -> triggers cleanly
  fs.writeFileSync(path.join(project, 'src', 'app.js'), Array.from({ length: 135 }, (_, i) => `const a${i} = ${i};`).join('\n') + '\n', 'utf8');
  const largeDiff = inspectWorkingTreeDiff(project);
  assert.equal(largeDiff.is_significant, true);
  assert.ok(largeDiff.prod_added_lines >= 150);
});
