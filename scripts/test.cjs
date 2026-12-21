'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function resolveTestFixtureExpireHours({ env = process.env, policyPath = null } = {}) {
  const rawEnv = env?.CODEX_EXECUTOR_TEST_EXPIRE_HOURS;
  if (rawEnv !== undefined && String(rawEnv).trim() !== '') {
    const parsedEnv = Number(rawEnv);
    if (Number.isFinite(parsedEnv) && parsedEnv >= 1) return Math.floor(parsedEnv);
  }
  try {
    const { defaultPolicyPath, loadRoutingPolicy } = require('../src/routing-policy.cjs');
    const targetPolicyPath = policyPath || defaultPolicyPath(null);
    if (targetPolicyPath && fs.existsSync(targetPolicyPath)) {
      const policy = loadRoutingPolicy(targetPolicyPath);
      const fromPolicy = Number(policy?.maintenance?.test_fixture_expire_hours);
      if (Number.isFinite(fromPolicy) && fromPolicy >= 1) return Math.floor(fromPolicy);
    }
  } catch {}
  return 24;
}

function pruneStaleTestRuns(baseDir, expireHours, nowMs = Date.now()) {
  const hours = Number.isFinite(expireHours) && expireHours >= 1 ? expireHours : 24;
  const cutoffMs = nowMs - hours * 3600 * 1000;
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    if (!/^run-[A-Za-z0-9_-]{6,12}$/.test(e.name)) continue;
    const fp = path.join(baseDir, e.name);
    try {
      const st = fs.lstatSync(fp);
      if (st.isSymbolicLink() || !st.isDirectory() || st.mtimeMs > cutoffMs) continue;
      fs.rmSync(fp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      removed += 1;
    } catch {}
  }
  return removed;
}

function runTestSuite() {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ is required');
  if (process.platform !== 'win32') throw new Error('The execution integration tests currently require native Windows and PowerShell 7');
  const base = path.resolve(process.env.CODEX_EXECUTOR_TEST_ROOT || path.join(os.tmpdir(), 'antigravity-codex-tests'));
  fs.mkdirSync(base, { recursive: true });
  pruneStaleTestRuns(base, resolveTestFixtureExpireHours());
  const root = fs.mkdtempSync(path.join(base, 'run-'));
  // Fixtures use fake executables, not recursive model delegation. A real bridge
  // child may run npm test; do not let its admission sentinel poison mock tests.
  // Production project registrations and model caches must not leak into fixtures.
  const testEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CODEX_EXECUTOR_')));
  const result = spawnSync(process.execPath, ['--test', 'test/usage.test.cjs', 'test/model-policy.test.cjs', 'test/project-registry.test.cjs', 'test/routing-policy.test.cjs', 'test/external-claude.test.cjs', 'test/stop-guard.test.cjs', 'test/context-guard.test.cjs', 'test/handoff.test.cjs', 'test/diff-review-guard.test.cjs', 'test/subagent-cleanup-guard.test.cjs', 'test/orphan-task-guard.test.cjs', 'test/context-monitor-plugin.test.cjs', 'test/fast-transport.test.cjs', 'test/server.test.cjs', 'test/setup.test.cjs', 'test/notifications.test.cjs', 'test/concurrency.test.cjs', 'test/loop-guard.test.cjs', 'test/background.test.cjs', 'test/process-query.test.cjs'], { cwd: path.resolve(__dirname, '..'), windowsHide: true, env: { ...testEnv, CODEX_EXECUTOR_CHILD: '0', CODEX_EXECUTOR_TEST_ROOT: root, CODEX_EXECUTOR_PWSH: process.env.CODEX_EXECUTOR_PWSH || 'pwsh.exe' }, encoding: 'utf8', timeout: 1200000 });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  if (result.error) process.stderr.write(result.error.stack + '\n');
  if (result.status === 0) {
    const resolved = fs.realpathSync(root), parent = fs.realpathSync(base);
    if (!resolved.startsWith(parent + path.sep)) throw new Error('Refusing cleanup outside test root');
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } else process.stderr.write('Failed test fixture retained for inspection: ' + root + '\n');
  process.exitCode = result.status === 0 ? 0 : 1;
}

module.exports = { resolveTestFixtureExpireHours, pruneStaleTestRuns };
if (require.main === module) {
  runTestSuite();
}
