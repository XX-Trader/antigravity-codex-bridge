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
  isSubagentPayload,
  inspectWorkingTreeDiff,
  pickQuotaPreferredEngine,
  evaluateReviewPoolEligibility,
  recordDiffReviewActivity,
  evaluateDiffReviewStopGate,
  truncateUtf8AtLineBoundary,
  splitRawDiffIntoFileSections,
  orderDiffSourceFiles,
  assembleBoundedDiffSections,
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

test('quant strategy and quant-project review packets + hooks include formula & counterfactual audit checklist while general projects stay clean', t => {
  const { root, project, data, transcriptPath, policyPath } = makeGitFixture(t);
  const generalProjects = [{ project, data, review_category: 'general' }];
  const quantProjects = [{ project, data, review_category: 'quant' }];
  const storageDir = path.join(root, 'handoffs');

  // 1) General project non-strategy change -> NO quant formula checklist in packet or hooks
  fs.writeFileSync(path.join(project, 'src', 'router.js'), Array.from({ length: 45 }, (_, i) => `export const step${i} = ${i};`).join('\n') + '\n', 'utf8');
  postToolHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    toolCall: { name: 'write_file', args: { Path: path.join(project, 'src', 'router.js') } }
  }, generalProjects, { policyPath, nowMs: BASE_NOW });

  const generalPkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'general' },
    projectPolicy: { review_category: 'general' },
    policyPath,
    storageDir,
    nowMs: BASE_NOW + 100
  });
  assert.equal(generalPkt.ok, true);
  assert.equal(generalPkt.quant_formula_checklist_included, false);
  const generalBody = fs.readFileSync(generalPkt.packet_file, 'utf8');
  assert.doesNotMatch(generalBody, /公式与量化逻辑专项审校清单/);

  const generalPrompt = contextHook({
    hookEventName: 'SessionStart',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-neon-high'
  }, generalProjects, { policyPath, nowMs: BASE_NOW + 150 });
  assert.doesNotMatch(generalPrompt?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /公式与量化逻辑专项审校清单/);

  const generalStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, generalProjects, { policyPath, nowMs: BASE_NOW + 200 });
  assert.equal(generalStop.decision, 'continue');
  assert.match(generalStop.reason, /BRIDGE_DIFF_REVIEW_GUARD/);
  assert.doesNotMatch(generalBody, /公式与量化逻辑专项审校清单/);
  assert.doesNotMatch(generalBody, /反一阶混合均值与实证交付契约完备性/);
  assert.doesNotMatch(generalPrompt?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /反一阶混合均值/);
  assert.doesNotMatch(generalStop.reason, /反一阶混合均值/);

  // 2) Quant project touching a non-strategy file (review_category === 'quant', is_quant_strategy_change === false)
  //    -> conditional quant formula checklist MUST still be appended
  const quantNonStrategyPkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { review_category: 'quant' },
    policyPath,
    storageDir,
    nowMs: BASE_NOW + 300
  });
  assert.equal(quantNonStrategyPkt.ok, true);
  assert.equal(quantNonStrategyPkt.is_quant_strategy_change, false);
  assert.equal(quantNonStrategyPkt.quant_formula_checklist_included, true);
  const quantNonStrategyBody = fs.readFileSync(quantNonStrategyPkt.packet_file, 'utf8');
  assert.match(quantNonStrategyBody, /## 公式与量化逻辑专项审校清单/);
  assert.match(quantNonStrategyBody, /review_category=quant/);
  assert.match(quantNonStrategyBody, /量纲、单位与数值边界/);
  assert.match(quantNonStrategyBody, /复权\/除权漂移、时间\/换手衰减与滑窗热身/);
  assert.match(quantNonStrategyBody, /隐变量共线与口径混淆/);
  assert.match(quantNonStrategyBody, /价格位置\/区间分位、市值、波动率/);
  assert.match(quantNonStrategyBody, /T0\/T1 时钟对齐与前瞻泄漏/);
  assert.match(quantNonStrategyBody, /未覆盖分支与反事实路径/);
  assert.match(quantNonStrategyBody, /反一阶混合均值与实证交付契约完备性/);
  assert.match(quantNonStrategyBody, /unfiltered_baseline_only/);
  assert.match(quantNonStrategyBody, /以下 6 项/);

  // 3) Quant strategy factor file (does NOT match HIGH_RISK_PATH_RE, only QUANT_STRATEGY_EN_RE)
  fs.rmSync(path.join(project, 'src', 'router.js'));
  fs.mkdirSync(path.join(project, 'src', 'factors'), { recursive: true });
  const factorLines = Array.from({ length: 35 }, (_, i) => `def factor_term_${i}(close, vol): return close / (vol + 1e-9) + ${i}`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'factors', 'alpha_calc.py'), factorLines, 'utf8');

  const quantStrategyPkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { review_category: 'quant' },
    policyPath,
    storageDir,
    nowMs: BASE_NOW + 400
  });
  assert.equal(quantStrategyPkt.ok, true);
  assert.equal(quantStrategyPkt.is_quant_strategy_change, true);
  assert.equal(quantStrategyPkt.quant_formula_checklist_included, true);
  const quantStrategyBody = fs.readFileSync(quantStrategyPkt.packet_file, 'utf8');
  assert.match(quantStrategyBody, /量化公式深度审校/);
  assert.match(quantStrategyBody, /本次命中\*\*量化策略\/核心公式编写改动\*\*/);
  assert.match(quantStrategyBody, /src\/factors\/alpha_calc\.py` 📈\(量化策略\)/);

  // Quant hooks (SessionStart + Stop) must inject formula/counterfactual/truncation audit dimensions and hit strategy path
  const quantPrompt = contextHook({
    hookEventName: 'SessionStart',
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high'
  }, quantProjects, { policyPath, nowMs: BASE_NOW + 450 });
  const quantMsg = quantPrompt?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(quantMsg, /公式与量化逻辑专项审校清单/);
  assert.match(quantMsg, /T0\/T1前瞻泄漏/);
  assert.match(quantMsg, /反事实少数派路径/);
  assert.match(quantMsg, /反一阶混合均值（生态切片与真实案例\/交割单完备性）/);
  assert.match(quantMsg, /80 KiB 截断须定向补读/);

  const quantStop = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, quantProjects, { policyPath, nowMs: BASE_NOW + 500 });
  assert.equal(quantStop.decision, 'continue');
  assert.match(quantStop.reason, /量化策略\/高风险源码改动/);
  assert.match(quantStop.reason, /src\/factors\/alpha_calc\.py/);
  assert.match(quantStop.reason, /公式与量化逻辑专项审校清单/);
  assert.match(quantStop.reason, /反事实少数派路径/);
  assert.match(quantStop.reason, /反一阶混合均值（生态切片与真实案例\/交割单完备性）/);
  assert.match(quantStop.reason, /80 KiB 截断须定向补读/);
});

test('80 KiB diff truncation prioritizes quant/high-risk files, avoids UTF-8 splitting, lists truncated/omitted files, and relaxes read cap', t => {
  const { root, project, data, policyPath, git } = makeGitFixture(t);
  const storageDir = path.join(root, 'handoffs');

  // Unit-level UTF-8 safe line-boundary truncation check (including fractional maxBytes -> no U+FFFD)
  const zhSample = '第一行中文注释\n第二行核心公式推导\n第三行尾部\n';
  const cutMidChar = truncateUtf8AtLineBoundary(zhSample, 25);
  assert.equal(cutMidChar.includes('\uFFFD'), false);
  assert.ok(Buffer.byteLength(cutMidChar, 'utf8') <= 25);
  assert.equal(cutMidChar, '第一行中文注释\n');

  const singleLongZh = '中文无换行测试字符'.repeat(10);
  const cutSingleLine = truncateUtf8AtLineBoundary(singleLongZh, 10);
  assert.equal(cutSingleLine.includes('\uFFFD'), false);
  assert.ok(Buffer.byteLength(cutSingleLine, 'utf8') <= 10);
  assert.equal(cutSingleLine, '中文无');

  const cutFractional = truncateUtf8AtLineBoundary('中文测试', 4.5);
  assert.equal(cutFractional.includes('\uFFFD'), false);
  assert.equal(cutFractional, '中');

  // Verify priority ordering puts quant strategy > high-risk > regular prod > tests
  const ordered = orderDiffSourceFiles({
    source_files: ['tests/a.test.py', 'src/aaa_regular.py', 'src/router.py', 'src/strategies/zzz_alpha.py'],
    prod_source_files: ['src/aaa_regular.py', 'src/router.py', 'src/strategies/zzz_alpha.py'],
    high_risk_hits: ['src/router.py'],
    quant_strategy_hits: ['src/strategies/zzz_alpha.py']
  });
  assert.deepEqual(ordered, ['src/strategies/zzz_alpha.py', 'src/router.py', 'src/aaa_regular.py', 'tests/a.test.py']);

  // Create a real git diff mixing tracked + untracked + Chinese/space filename + oversized untracked (>512 KiB):
  // - src/策略 因子.py (untracked with Chinese & space, prioritized FIRST as quant strategy)
  // - src/aaa_huge_adapter.py (TRACKED modified ~95 KB with Chinese comments -> partially truncated)
  // - src/bbb_tail_helper.py (TRACKED modified ~5 KB -> completely omitted by 80 KiB cap)
  // - src/ccc_oversized.py (untracked >512 KiB -> omitted safely without blowing memory or silently disappearing)
  fs.writeFileSync(path.join(project, 'src', 'aaa_huge_adapter.py'), 'INIT = 0\n', 'utf8');
  fs.writeFileSync(path.join(project, 'src', 'bbb_tail_helper.py'), 'INIT = 0\n', 'utf8');
  git('add', 'src/aaa_huge_adapter.py', 'src/bbb_tail_helper.py');
  git('commit', '-m', 'add tracked adapter and helper');

  const strategyContent = Array.from({ length: 40 }, (_, i) => `def core_formula_${i}(px, mv): return (px - ${i}) / (mv + 1e-8) # 核心公式`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', '策略 因子.py'), strategyContent, 'utf8');

  const hugeAdapterContent = Array.from({ length: 1400 }, (_, i) => `ADAPTER_ROW_${i} = "中文注释与大数据填充_${i}_" + "${'x'.repeat(30)}"`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'aaa_huge_adapter.py'), hugeAdapterContent, 'utf8');

  const tailHelperContent = Array.from({ length: 120 }, (_, i) => `def helper_${i}(): return ${i}`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'bbb_tail_helper.py'), tailHelperContent, 'utf8');

  fs.writeFileSync(path.join(project, 'src', 'ccc_oversized.py'), 'DATA = "' + 'z'.repeat(530 * 1024) + '"\n', 'utf8');

  const pkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { review_category: 'quant' },
    policyPath,
    storageDir,
    nowMs: BASE_NOW + 600
  });
  assert.equal(pkt.ok, true);
  assert.equal(pkt.truncated, true);
  assert.deepEqual(pkt.truncated_files, ['src/aaa_huge_adapter.py']);
  assert.deepEqual(pkt.omitted_files, ['src/bbb_tail_helper.py', 'src/ccc_oversized.py']);

  const body = fs.readFileSync(pkt.packet_file, 'utf8');
  assert.equal(body.includes('\uFFFD'), false, 'UTF-8 truncation must never emit replacement chars');
  // Core quant strategy file (with Chinese + space filename) was prioritized first, so its full formulas appear and it is NOT truncated
  assert.match(body, /\+def core_formula_39/);
  assert.doesNotMatch(body, /策略 因子\.py`[^\n]*Diff部分截断/);
  // Truncated and omitted files are explicitly flagged both in header list and in truncation alert block
  assert.match(body, /src\/aaa_huge_adapter\.py` ✂️\(Diff部分截断-须补读\)/);
  assert.match(body, /src\/bbb_tail_helper\.py` ✂️\(Diff未收入-须补读\)/);
  assert.match(body, /src\/ccc_oversized\.py` ✂️\(Diff未收入-须补读\)/);
  assert.match(body, /\[截断告警\] Diff 超过 80 KiB 上限或存在超大单文件已按文件\/行边界截断/);
  assert.match(body, /部分截断文件\*\*：`src\/aaa_huge_adapter\.py`/);
  assert.match(body, /完全未收入 Diff 的文件\*\*：`src\/bbb_tail_helper\.py`、`src\/ccc_oversized\.py`/);
  assert.match(body, /允许突破 5 次限制定向补读完整定义/);
  assert.match(body, /允许突破常规 5 次读文件限制直接读取工作区完整函数定义核对/);

  // Verify splitRawDiffIntoFileSections handles paths containing " b/" and quoted paths cleanly
  const trickyDiff = [
    'diff --git a/src/a b/c.py b/src/a b/c.py',
    '--- a/src/a b/c.py',
    '+++ b/src/a b/c.py',
    '@@ -1 +1,2 @@',
    '+x = 1',
    'diff --git "a/src/q \\"name\\".py" "b/src/q \\"name\\".py"',
    '--- "a/src/q \\"name\\".py"',
    '+++ "b/src/q \\"name\\".py"',
    '@@ -1 +1,2 @@',
    '+y = 2'
  ].join('\n') + '\n';
  const trickySections = splitRawDiffIntoFileSections(trickyDiff);
  assert.equal(trickySections.length, 2);
  assert.equal(trickySections[0].file, 'src/a b/c.py');
  assert.equal(trickySections[1].file, 'src/q "name".py');

  // Verify buildReviewDiffPacket({ rawDiffText }) prioritizes strategy files ahead of large boilerplate AND uses general wording on non-quant projects
  const reversedRawDiff = [
    'diff --git a/src/aaa_boilerplate.py b/src/aaa_boilerplate.py',
    '--- a/src/aaa_boilerplate.py',
    '+++ b/src/aaa_boilerplate.py',
    '@@ -0,0 +1,20 @@',
    ...Array.from({ length: 20 }, (_, i) => `+boiler_${i} = "${'b'.repeat(40)}"`),
    'diff --git a/src/strategies/core_alpha.py b/src/strategies/core_alpha.py',
    '--- a/src/strategies/core_alpha.py',
    '+++ b/src/strategies/core_alpha.py',
    '@@ -0,0 +1,5 @@',
    '+def exact_alpha_formula(x): return x / 2.0'
  ].join('\n') + '\n';
  const rawPkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { review_category: 'quant' },
    policyPath,
    storageDir,
    rawDiffText: reversedRawDiff,
    maxDiffBytes: 350,
    diffInspector: () => ({
      available: true,
      is_significant: true,
      is_complex: true,
      is_quant_strategy_change: true,
      source_files: ['src/aaa_boilerplate.py', 'src/strategies/core_alpha.py'],
      prod_source_files: ['src/aaa_boilerplate.py', 'src/strategies/core_alpha.py'],
      source_changed_lines: 25,
      added_lines: 25,
      deleted_lines: 0,
      prod_added_lines: 25,
      high_risk_hits: [],
      quant_strategy_hits: ['src/strategies/core_alpha.py'],
      diff_hash: 'rawprio123456789'
    }),
    nowMs: BASE_NOW + 700
  });
  assert.equal(rawPkt.ok, true);
  assert.equal(rawPkt.truncated, true);
  assert.deepEqual(rawPkt.truncated_files, ['src/aaa_boilerplate.py']);
  const rawBody = fs.readFileSync(rawPkt.packet_file, 'utf8');
  assert.match(rawBody, /def exact_alpha_formula/);

  // Non-quant project truncation packet must use general engineering wording (no quant/strategy jargon)
  const generalTruncPkt = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'general' },
    projectPolicy: { review_category: 'general' },
    policyPath,
    storageDir,
    rawDiffText: reversedRawDiff,
    maxDiffBytes: 220,
    diffInspector: () => ({
      available: true,
      is_significant: true,
      is_complex: true,
      is_quant_strategy_change: false,
      source_files: ['src/aaa_boilerplate.py'],
      prod_source_files: ['src/aaa_boilerplate.py'],
      source_changed_lines: 20,
      added_lines: 20,
      deleted_lines: 0,
      prod_added_lines: 20,
      high_risk_hits: [],
      quant_strategy_hits: [],
      diff_hash: 'gentrunc12345678'
    }),
    nowMs: BASE_NOW + 800
  });
  assert.equal(generalTruncPkt.truncated, true);
  const generalTruncBody = fs.readFileSync(generalTruncPkt.packet_file, 'utf8');
  assert.match(generalTruncBody, /核心逻辑函数/);
  assert.doesNotMatch(generalTruncBody, /核心公式、策略计算/);

  // Explicit omitted flag in assembleBoundedDiffSections marks truncated + omittedFiles
  const omittedRes = assembleBoundedDiffSections([
    { file: 'src/small.js', text: '+const ok = 1;\n' },
    { file: 'src/giant_over_2mb.js', text: '', omitted: true }
  ], 1024);
  assert.equal(omittedRes.truncated, true);
  assert.deepEqual(omittedRes.omittedFiles, ['src/giant_over_2mb.js']);
});

test('diff-review reviewer selection prioritizes draining engine (<=24h) and honors Claude pool 24h/6h drain eligibility', t => {
  const { root, project, data, policyPath } = makeGitFixture(t);
  const storageDir = path.join(root, 'handoffs');
  const policyGeneral = {
    review_category: 'general',
    agy_host_models: { standard: 'hydrogen', complex: 'neon', expert: 'carbon' },
    agy_model_pools: {
      claude: { match: 'claude', review_model: 'claude-opus-5-5-high', default_model: 'claude-sonnet-5-5-high' }
    }
  };
  fs.mkdirSync(path.join(project, 'src', 'strategies'), { recursive: true });
  fs.writeFileSync(
    path.join(project, 'src', 'strategies', 'alpha_model.py'),
    Array.from({ length: 45 }, (_, i) => `val_${i} = ${i} * 0.5`).join('\n') + '\n',
    'utf8'
  );

  // 1) AGY in 24h drain (83.1% used, 14.94h left, cap 95%) beats fresh Codex (0% used, 165h left)
  const pktAgyDrain = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'general' },
    projectPolicy: policyGeneral,
    policyPath,
    storageDir,
    modelName: 'gemini-4-neon-high',
    codexExhausted: false,
    codexPacing: { available: true, used_percent: 0, remaining_percent: 100, pacing_delta: -1.59, hours_until_reset: 165.71, band: 'balanced' },
    agyPacing: {
      limited: false,
      caution: false,
      exhausted: false,
      window_5h: { used_percent: 7.24, status: 'ok' },
      window_7d: { available: true, used_percent: 83.1, usable_remaining_percent: 11.9, protect_used_percent: 95, pacing_delta: 1.1, hours_until_reset: 14.94, band: 'agy_drain', drain_window_active: true, buffer_unlock_window_hours: 6 }
    },
    nowMs: BASE_NOW + 2000
  });
  assert.match(pktAgyDrain.recommended_reviewer, /Independent Diff Reviewer/);
  assert.match(pktAgyDrain.recommended_reviewer, /Gemini 处于到期清仓期/);

  // 2) Codex in 24h drain (96% used, 10h left) beats fresh AGY (20% used, 120h left)
  const pktCodexDrain = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'general' },
    projectPolicy: policyGeneral,
    policyPath,
    storageDir,
    modelName: 'gemini-4-neon-high',
    codexExhausted: false,
    codexPacing: { available: true, used_percent: 96, remaining_percent: 4, pacing_delta: 0, hours_until_reset: 10, band: 'codex_drain' },
    agyPacing: {
      limited: false,
      caution: false,
      exhausted: false,
      window_5h: { used_percent: 10, status: 'ok' },
      window_7d: { available: true, used_percent: 20, usable_remaining_percent: 70, protect_used_percent: 90, pacing_delta: -5, hours_until_reset: 120, band: 'agy_priority', buffer_unlock_window_hours: 6 }
    },
    nowMs: BASE_NOW + 2100
  });
  assert.match(pktCodexDrain.recommended_reviewer, /^codex_run\(review_only=true\)/);
  assert.match(pktCodexDrain.recommended_reviewer, /Codex 处于到期清仓期/);

  // 3) Dual drain: AGY in final 3h beats Codex with 20h left
  const pktDualDrainAgy = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'general' },
    projectPolicy: policyGeneral,
    policyPath,
    storageDir,
    modelName: 'gemini-4-neon-high',
    codexExhausted: false,
    codexPacing: { available: true, used_percent: 85, remaining_percent: 15, hours_until_reset: 20, band: 'codex_drain' },
    agyPacing: {
      limited: false,
      caution: false,
      exhausted: false,
      window_5h: { used_percent: 10, status: 'ok' },
      window_7d: { available: true, used_percent: 90, usable_remaining_percent: 10, protect_used_percent: 100, hours_until_reset: 3, band: 'agy_drain', buffer_unlocked: true, buffer_unlock_window_hours: 6 }
    },
    nowMs: BASE_NOW + 2200
  });
  assert.match(pktDualDrainAgy.recommended_reviewer, /Independent Diff Reviewer/);
  assert.match(pktDualDrainAgy.recommended_reviewer, /Gemini 处于到期清仓期/);

  // 4) Quant strategy coding with Claude pool in 24h drain (95% cap, linear_quota_available=true) surfaces drain eligibility note
  const pktClaudeDrain = buildReviewDiffPacket({
    projectRoot: project,
    scope: { project, data, review_category: 'quant' },
    projectPolicy: { ...policyGeneral, review_category: 'quant' },
    policyPath,
    storageDir,
    modelName: 'gemini-4-carbon-high',
    codexExhausted: false,
    agyModelPools: {
      claude: {
        window_active: true,
        weekly_used_percent: 88,
        weekly_protect_used_percent: 95,
        usable_remaining_percent: 7,
        remaining_days: 0.75,
        linear_remaining_percent: 7,
        linear_quota_available: true,
        drain_window_active: true,
        drain_window_hours: 24,
        buffer_unlocked: false,
        stopped: false
      }
    },
    nowMs: BASE_NOW + 2300
  });
  assert.match(pktClaudeDrain.recommended_reviewer, /pool-run --pool claude/);
  assert.match(pktClaudeDrain.recommended_reviewer, /≤24h清仓放宽至95%/);
});

test('only_when_codex_unavailable disables Stop pullback when Codex can review and auto-enables strong subagent when unavailable', t => {
  const { project, data, transcriptPath, policyPath } = makeGitFixture(t);
  const projects = [{ project, data, review_category: 'general' }];
  saveAtomic(policyPath, {
    schema: 1,
    default_mode: 'auto',
    diff_review: {
      mode: 'auto',
      only_when_codex_unavailable: true,
      min_changed_lines: 40,
      min_changed_files: 3,
      max_pullbacks_per_diff: 1,
      prefer_reviewer: 'auto'
    }
  });
  const bigLines = Array.from({ length: 50 }, (_, i) => `export const f${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(project, 'src', 'app.js'), bigLines, 'utf8');
  postToolHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    toolCall: { name: 'edit_file', args: { Path: path.join(project, 'src', 'app.js') } }
  }, projects, { policyPath, nowMs: BASE_NOW });

  // Seed a fresh shared quota-cache.json reporting Codex available (used_percent=20).
  saveAtomic(path.join(data, 'quota-cache.json'), {
    schema: 1,
    fetched_at: new Date(BASE_NOW).toISOString(),
    codex_pacing: { available: true, used_percent: 20, remaining_percent: 80, band: 'balanced' },
    agy_usage: { available: true, buckets: {} }
  });

  // Codex available (codexExhausted=false and cache available=true) -> disabled by policy, no Stop pullback.
  const stopAvailable = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, codexExhausted: false, nowMs: BASE_NOW + 1000 });
  assert.deepEqual(stopAvailable, {});

  const { buildDiffReviewPromptGuidance } = require('../src/diff-review-guard.cjs');
  const ctxStateFile = path.join(path.dirname(policyPath), 'context-guard-state.json');
  const guidanceAvailable = buildDiffReviewPromptGuidance({
    diff_review: { mode: 'auto', only_when_codex_unavailable: true }
  }, CONV_A, { policyPath, scope: { project, data }, contextGuardStateFile: ctxStateFile, codexExhausted: false });
  assert.equal(guidanceAvailable.enabled, false);
  assert.equal(guidanceAvailable.source, 'codex_review_available');
  assert.match(guidanceAvailable.line, /按需关闭/);

  // Codex exhausted (codexExhausted=true) -> auto-enables strong subagent review Stop pullback.
  const stopExhausted = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, codexExhausted: true, nowMs: BASE_NOW + 2000 });
  assert.equal(stopExhausted.decision, 'continue');
  assert.match(stopExhausted.reason, /BRIDGE_DIFF_REVIEW_GUARD/);
  assert.match(stopExhausted.reason, /Independent Diff Reviewer/);

  // Per-conversation explicit override auto_diff_review=true overrides even when Codex is available.
  fs.writeFileSync(path.join(project, 'src', 'app.js'), bigLines + 'export const extra = 1;\n', 'utf8');
  setConversationHandoffPrefs(ctxStateFile, CONV_A, { auto_diff_review: true }, BASE_NOW + 2500);
  const stopForcedOn = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, contextGuardStateFile: ctxStateFile, codexExhausted: false, nowMs: BASE_NOW + 3000 });
  assert.equal(stopForcedOn.decision, 'continue');
  assert.match(stopForcedOn.reason, /BRIDGE_DIFF_REVIEW_GUARD/);
});

test('diff-review-guard skips subagent payloads and tracks edited git worktree root instead of dirty main repo', t => {
  const { root, project, data, transcriptPath, policyPath, git } = makeGitFixture(t);
  const projects = [{ project, data, review_category: 'general' }];
  const stateFile = path.join(path.dirname(policyPath), 'diff-review-state.json');

  // Create a clean subagent transcript (first line SYSTEM_MESSAGE / SYSTEM_SDK).
  const subTranscript = path.join(root, 'sub-transcript.jsonl');
  fs.writeFileSync(subTranscript, [
    JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: 'subagent brief' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'done' })
  ].join('\n') + '\n', 'utf8');

  assert.equal(isSubagentPayload({ parentConversationId: CONV_A }), true);
  assert.equal(isSubagentPayload({ agentId: 'worker-1' }), true);
  assert.equal(isSubagentPayload({ conversationId: 'sub-1', rootConversationId: CONV_A }), true);
  assert.equal(isSubagentPayload({ conversationId: 'sub-1', transcriptPath: subTranscript }), true);
  assert.equal(isSubagentPayload({ conversationId: CONV_A, transcriptPath }), false);

  // Make main repo dirty (>40 lines).
  fs.writeFileSync(path.join(project, 'src', 'app.js'), Array.from({ length: 60 }, (_, i) => `export const dirty${i} = ${i};`).join('\n') + '\n', 'utf8');

  // Subagent writes and stops -> neither records state nor pulls back.
  const subRec = recordDiffReviewActivity({
    conversationId: '66666666-6666-6666-6666-666666666666',
    transcriptPath: subTranscript,
    toolCall: { name: 'edit_file', args: { Path: path.join(project, 'src', 'app.js') } }
  }, { project, data }, {}, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW });
  assert.equal(subRec.recorded, false);
  const subStop = stopHook({
    conversationId: '66666666-6666-6666-6666-666666666666',
    workspacePaths: [project],
    transcriptPath: subTranscript,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW + 100 });
  assert.deepEqual(subStop, {});

  // Real git worktree: create a clean secondary worktree while main repo stays dirty.
  const wtDir = path.join(root, 'wt-clean');
  git('worktree', 'add', '-b', 'feat-wt', wtDir);
  t.after(() => {
    spawnSync('git', ['-C', project, 'worktree', 'remove', '--force', wtDir], { encoding: 'utf8', windowsHide: true });
  });
  const wtFile = path.join(wtDir, 'src', 'app.js');
  fs.writeFileSync(wtFile, 'const a = 1;\nconst smallEdit = 2;\n', 'utf8');

  // Root conversation edits the CLEAN worktree -> last_written_root points to wtDir, so Stop skips dirty main repo!
  const recWt = recordDiffReviewActivity({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    toolCall: { name: 'edit_file', args: { Path: wtFile } }
  }, { project, data }, {}, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW + 200 });
  assert.equal(recWt.recorded, true);
  assert.equal(fs.realpathSync(recWt.last_written_root), fs.realpathSync(wtDir));

  const stopOnCleanWt = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW + 300 });
  assert.deepEqual(stopOnCleanWt, {});

  // Now make the worktree itself exceed threshold -> Stop triggers targeting wtDir, NOT dirty main repo!
  fs.writeFileSync(wtFile, Array.from({ length: 55 }, (_, i) => `export const wt${i} = ${i};`).join('\n') + '\n', 'utf8');
  const stopOnDirtyWt = stopHook({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL'
  }, projects, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW + 400 });
  assert.equal(stopOnDirtyWt.decision, 'continue');
  const wtDirFwd = fs.realpathSync(wtDir).replace(/\\/g, '/');
  assert.ok(stopOnDirtyWt.reason.includes(wtDirFwd), `Expected worktree path ${wtDirFwd} in reason: ${stopOnDirtyWt.reason}`);

  // P1-4: Subagent transcript with >6KB first line must still be recognized as subagent.
  const longSubTranscript = path.join(root, 'sub-long-transcript.jsonl');
  fs.writeFileSync(longSubTranscript, JSON.stringify({
    step_index: 0,
    source: 'SYSTEM_SDK',
    type: 'SYSTEM_MESSAGE',
    content: 'x'.repeat(6500)
  }) + '\n', 'utf8');
  assert.equal(isSubagentPayload({ conversationId: 'sub-long', transcriptPath: longSubTranscript }), true);

  // P1-1: Writing to an unrelated external git repo MUST NOT overwrite last_written_root or mask dirty project.
  const foreignRepo = path.join(root, 'foreign-repo');
  fs.mkdirSync(foreignRepo, { recursive: true });
  spawnSync('git', ['-C', foreignRepo, 'init'], { encoding: 'utf8', windowsHide: true });
  spawnSync('git', ['-C', foreignRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8', windowsHide: true });
  spawnSync('git', ['-C', foreignRepo, 'config', 'user.name', 'Test User'], { encoding: 'utf8', windowsHide: true });
  const foreignFile = path.join(foreignRepo, 'helper.js');
  fs.writeFileSync(foreignFile, 'export const f = 1;\n', 'utf8');
  spawnSync('git', ['-C', foreignRepo, 'add', '.'], { encoding: 'utf8', windowsHide: true });
  spawnSync('git', ['-C', foreignRepo, 'commit', '-m', 'init foreign'], { encoding: 'utf8', windowsHide: true });

  const foreignRec = recordDiffReviewActivity({
    conversationId: CONV_A,
    workspacePaths: [project],
    transcriptPath,
    toolCall: { name: 'edit_file', args: { Path: foreignFile } }
  }, { project, data }, {}, { policyPath, diffReviewStateFile: stateFile, nowMs: BASE_NOW + 500 });
  assert.equal(foreignRec.recorded, false);
  assert.equal(foreignRec.reason, 'foreign_repo_write');

  // Verify CONV_A's last_written_root is still wtDir (not foreignRepo).
  const stateAfterForeign = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(fs.realpathSync(stateAfterForeign.conversations[CONV_A].last_written_root), fs.realpathSync(wtDir));

  // P1-5: When Codex quota is unavailable (available:false) or snapshot throws inside stopHook, only_when_codex_unavailable must fail-safe (stay enabled).
  const p15StateFile = path.join(path.dirname(policyPath), 'diff-review-p15.json');
  saveAtomic(policyPath, {
    schema: 1,
    default_mode: 'auto',
    diff_review: {
      mode: 'auto',
      only_when_codex_unavailable: true,
      min_changed_lines: 40,
      min_changed_files: 3,
      max_pullbacks_per_diff: 1,
      prefer_reviewer: 'auto'
    }
  });
  const p15Conv = '77777777-7777-7777-7777-777777777777';
  recordDiffReviewActivity({
    conversationId: p15Conv,
    workspacePaths: [project],
    transcriptPath,
    toolCall: { name: 'edit_file', args: { Path: path.join(project, 'src', 'app.js') } }
  }, { project, data }, {}, { policyPath, diffReviewStateFile: p15StateFile, nowMs: BASE_NOW + 600 });
  const stopOnUnavailable = evaluateDiffReviewStopGate({
    conversationId: p15Conv,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, projects, {
    review_category: 'general',
    diff_review: { mode: 'auto', only_when_codex_unavailable: true, min_changed_lines: 40, min_changed_files: 3, max_pullbacks_per_diff: 1, prefer_reviewer: 'auto' }
  }, {
    policyPath,
    diffReviewStateFile: p15StateFile,
    codexPacing: { available: false },
    nowMs: BASE_NOW + 700
  });
  assert.equal(stopOnUnavailable.decision, 'continue');
  assert.match(stopOnUnavailable.reason, /BRIDGE_DIFF_REVIEW_GUARD/);

  const p15ThrowConv = '88888888-8888-8888-8888-888888888888';
  recordDiffReviewActivity({
    conversationId: p15ThrowConv,
    workspacePaths: [project],
    transcriptPath,
    toolCall: { name: 'edit_file', args: { Path: path.join(project, 'src', 'app.js') } }
  }, { project, data }, {}, { policyPath, diffReviewStateFile: p15StateFile, nowMs: BASE_NOW + 750 });
  // Passing a non-string cachePath forces resolveSharedQuotaSnapshot to throw inside stopHook's try/catch.
  const stopOnQuotaThrow = stopHook({
    conversationId: p15ThrowConv,
    workspacePaths: [project],
    transcriptPath,
    modelName: 'gemini-4-carbon-high',
    terminationReason: 'NO_TOOL_CALL'
  }, projects, {
    policyPath,
    diffReviewStateFile: p15StateFile,
    cachePath: { invalid: true },
    nowMs: BASE_NOW + 800
  });
  assert.equal(stopOnQuotaThrow.decision, 'continue');
  assert.match(stopOnQuotaThrow.reason, /BRIDGE_DIFF_REVIEW_GUARD/);
});
