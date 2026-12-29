'use strict';

const os = require('node:os');
const path = require('node:path');

const MAX_SAFE_PATH_LENGTH = 260;

function normalizePathForCompare(p) {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getForbiddenTmpRootSet() {
  const forbidden = new Set();
  const add = p => {
    if (typeof p === 'string' && p.trim()) forbidden.add(normalizePathForCompare(p));
  };
  try { add(os.homedir()); } catch {}
  if (process.platform === 'win32') {
    const sysDrive = process.env.SystemDrive || 'C:';
    add(path.join(sysDrive, path.sep, 'Windows'));
    add(path.join(sysDrive, path.sep, 'Users'));
    add(path.join(sysDrive, path.sep, 'Program Files'));
    add(path.join(sysDrive, path.sep, 'Program Files (x86)'));
    add(path.join(sysDrive, path.sep, 'ProgramData'));
  } else {
    for (const p of ['/home', '/Users', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/System', '/Applications']) {
      add(p);
    }
  }
  return forbidden;
}

function validateSafeTmpRoot(rawInput) {
  if (typeof rawInput !== 'string') {
    return { ok: false, reason: 'path must be a string' };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: 'path must be non-empty' };
  }
  if (trimmed.length > MAX_SAFE_PATH_LENGTH) {
    return { ok: false, reason: `path length exceeds ${MAX_SAFE_PATH_LENGTH} characters` };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, reason: 'path must be absolute' };
  }
  const abs = path.resolve(trimmed);
  if (abs.length > MAX_SAFE_PATH_LENGTH) {
    return { ok: false, reason: `resolved path length exceeds ${MAX_SAFE_PATH_LENGTH} characters` };
  }
  const parsed = path.parse(abs);
  if (parsed.root && normalizePathForCompare(abs) === normalizePathForCompare(parsed.root)) {
    return { ok: false, reason: 'filesystem or drive root is not allowed' };
  }
  const forbidden = getForbiddenTmpRootSet();
  if (forbidden.has(normalizePathForCompare(abs))) {
    return { ok: false, reason: 'user home or protected system directory is not allowed' };
  }
  return { ok: true, value: abs };
}

// Single source of truth for all user-tunable runtime parameters in routing-policy.json.
// Standardized naming convention:
//   *_percent  : percentage (0..100)
//   *_hours    : duration in hours
//   *_minutes  : duration in minutes
//   *_seconds  : duration in seconds
//   *_ms       : duration in milliseconds
//   *_days     : duration in days
//   *_tokens   : token budget count
//   *_kb       : size in kibibytes

const DEFAULT_PACING = Object.freeze({
  plan_days: 5,
  target_utilization: 100,
  codex_priority_margin: -3,
  balanced_upper_margin: 5,
  ahead_used_percent: 85,
  agy_priority_used_percent: 92,
  codex_protect_used_percent: 97,
  drain_window_hours: 24,
  drain_min_remaining_percent: 1,
  ahead_max_concurrent: 3,
  high_max_concurrent: 2,
  protect_max_concurrent: 1,
  enforce_codex_priority: 'advisory'
});

const DEFAULT_AGY_PACING = Object.freeze({
  target_utilization: 90,
  window_minutes: 10080,
  window_5h_minutes: 300,
  dual_compare_margin: 5,
  linear_advisory_delta_percent: 10,
  window_5h_caution_percent: 75,
  window_5h_protect_percent: 88,
  weekly_protect_used_percent: 90,
  buffer_unlock_window_hours: 6,
  drain_window_hours: 24,
  drain_protect_used_percent: 95,
  drain_min_remaining_percent: 1,
  emergency_downgrade_enabled: false,
  window_5h_tokens: null,
  window_7d_tokens: null,
  weekly_resets_at: null
});

const DEFAULT_AGY_GUARD = Object.freeze({
  max_same_error_failures: 3,
  max_consecutive_failures: 8,
  review_gate: 'advisory',
  review_valid_hours: 12,
  quota_error_cooldown_minutes: 15
});

const DEFAULT_AGY_TIERS = Object.freeze({
  simple: 'flash_lite',
  standard: 'flash',
  complex: 'pro',
  expert: 'inherit'
});

const DEFAULT_AGY_PROBE = Object.freeze({
  timeout_ms: 65000,
  slow_oauth_threshold_ms: 8000,
  slow_oauth_grace_ms: 25000,
  fast_oauth_grace_ms: 600,
  probe_interval_minutes: 10,
  auth_retry_interval_minutes: 30,
  codex_probe_refresh_minutes: 60,
  retry_delays_ms: Object.freeze([1500, 3000, 5000])
});

const DEFAULT_MAINTENANCE = Object.freeze({
  prune_older_than_days: 7,
  delete_deleted_chat_job_days: 3,
  delete_archived_chat_job_days: 14,
  keep_probe_logs: 10,
  index_wal_compact_kb: 64,
  auto_prune_enabled: true,
  auto_prune_interval_hours: 24,
  auto_prune_missing_projects: true,
  project_tmp_roots: Object.freeze([]),
  project_tmp_expire_days: 7,
  test_fixture_expire_hours: 24
});

const DEFAULT_CONTEXT_GUARD = Object.freeze({
  enabled: true,
  mode: 'advisory',
  warn_tokens: 300000,
  critical_tokens: 420000,
  warn_tool_rounds: 45,
  checkpoint_triggers_critical: true,
  stop_auto_handoff: false
});

const DEFAULT_HANDOFF = Object.freeze({
  archive_old_conversation: true,
  block_on_active_tasks: true,
  storage_dir: null,
  title_suffix_style: 'hash',
  inherit_model: true,
  date_folder: 'day',
  active_retention_days: 14,
  active_keep_min: 20,
  archive_expire_days: 60,
  review_retention_days: 0,
  review_keep_max: 1,
  auto_maintain_interval_hours: 24
});

const DEFAULT_DIFF_REVIEW = Object.freeze({
  mode: 'auto',
  only_when_codex_unavailable: false,
  min_changed_lines: 150,
  min_changed_files: 5,
  complex_min_changed_lines: 200,
  complex_min_changed_files: 6,
  max_pullbacks_per_diff: 1,
  prefer_reviewer: 'auto'
});

const DEFAULT_EXTERNAL_CLAUDE = Object.freeze({
  mode: 'auto',
  allow_direct_cli: true,
  binary: null,
  default_exec_mode: 'plan',
  disable_hooks: true,
  disable_mcp: true,
  default_model: null,
  default_effort: null,
  timeout_ms: 300000,
  use_for_diff_review: false,
  network_cooldown_minutes: 10,
  network_cooldown_threshold: 2,
  rate_limit_initial_seconds: 60,
  rate_limit_escalation_threshold: 3,
  forbidden_block_threshold: 2
});

const DEFAULT_CODEX_SPRINT = Object.freeze({
  enabled: false,
  model: null,
  reasoning_effort: 'max',
  speed_tier: 'fast',
  slowdown_remaining_percent: 20,
  usage_drop_reset_percent: 10,
  allow_review_only_model: true,
  override_locked_agy: false,
  ttl_hours: 24,
  enabled_at: null,
  expires_at: null,
  baseline_resets_at: null,
  opened_used_percent: null,
  peak_used_percent: null,
  auto_disabled_at: null,
  auto_disabled_reason: null
});

const PARAM_CATALOG = Object.freeze([
  // 1. Global routing
  { key: 'default_mode', group: 'routing', type: 'enum', values: ['auto', 'agy', 'codex'], default: 'auto', unit: '', desc: '默认全局执行模式（auto 双引擎均衡 / agy 仅本地 / codex 仅 Codex）' },
  { key: 'apply_to_unregistered_projects', group: 'routing', type: 'boolean', default: false, unit: '', desc: '是否对未登记 Codex 执行根的项目启用本机 AGY 灵活护栏（桥接仓库自身始终豁免）' },
  { key: 'enforce_subagent_low_cost', group: 'routing', type: 'boolean', default: true, unit: '', desc: '未显式指定子代理档位时是否自动应用低成本默认档' },
  { key: 'cache_ttl_seconds', group: 'routing', type: 'integer', min: 0, max: 3600, default: 300, unit: 's', desc: '共享配额快照缓存有效期（秒）' },
  { key: 'policy_reload_interval_seconds', group: 'routing', type: 'integer', min: 0, max: 3600, default: 1200, unit: 's', desc: '后台定时轮询循环检查 routing-policy.json 文件变更的最小间隔（秒，默认 1200=20 分钟；间隔内零 IO，到期先 stat 校验；Hook IPC 与交互式 codex_quota 每次轻量 stat 校验以保证外部改盘即时生效，文件未变不重读）' },
  { key: 'agy_quota_hint', group: 'routing', type: 'enum', values: ['plenty', 'normal', 'low'], default: 'normal', unit: '', desc: '无官方探针时的 AGY 额度人工水位提示' },

  // 2. Codex pacing & concurrency
  { key: 'pacing.plan_days', group: 'pacing', type: 'number', nullable: true, min: 0.1, max: 30, default: DEFAULT_PACING.plan_days, unit: 'days', desc: 'Codex 额度计划消化天数（支持小数如 0.5=12 小时，null 表示按整周 7 天线性）' },
  { key: 'pacing.target_utilization', group: 'pacing', type: 'number', min: 10, max: 100, default: DEFAULT_PACING.target_utilization, unit: '%', desc: 'Codex 周期目标利用率上限（%）' },
  { key: 'pacing.codex_priority_margin', group: 'pacing', type: 'number', min: -50, max: 20, default: DEFAULT_PACING.codex_priority_margin, unit: '%', desc: 'Codex 落后线性目标达到该偏差时优先路由 Codex（%）' },
  { key: 'pacing.balanced_upper_margin', group: 'pacing', type: 'number', min: -10, max: 50, default: DEFAULT_PACING.balanced_upper_margin, unit: '%', desc: 'Codex 超前线性目标超过该偏差时进入超前控速（%）' },
  { key: 'pacing.ahead_used_percent', group: 'pacing', type: 'number', min: 50, max: 100, default: DEFAULT_PACING.ahead_used_percent, unit: '%', desc: 'Codex 达到该已用比例时同样启用超前并发上限（%）' },
  { key: 'pacing.agy_priority_used_percent', group: 'pacing', type: 'number', min: 50, max: 100, default: DEFAULT_PACING.agy_priority_used_percent, unit: '%', desc: 'Codex 高水位阈值：优先分流 AGY 并收紧并发（%）' },
  { key: 'pacing.codex_protect_used_percent', group: 'pacing', type: 'number', min: 60, max: 100, default: DEFAULT_PACING.codex_protect_used_percent, unit: '%', desc: 'Codex 保护线阈值：保护最后余量（%）' },
  { key: 'pacing.drain_window_hours', group: 'pacing', type: 'number', min: 0, max: 72, default: DEFAULT_PACING.drain_window_hours, unit: 'h', desc: 'Codex 重置前最后 N 小时进入清仓优先消化窗口并解锁至 100%（默认 24h）' },
  { key: 'pacing.drain_min_remaining_percent', group: 'pacing', type: 'number', min: 1, max: 80, default: DEFAULT_PACING.drain_min_remaining_percent, unit: '%', desc: 'Codex 触发重置前清仓所需的最小剩余比例（默认 1%）' },
  { key: 'pacing.ahead_max_concurrent', group: 'pacing', type: 'integer', nullable: true, min: 1, max: 50, default: DEFAULT_PACING.ahead_max_concurrent, unit: 'tasks', desc: 'Codex 超前进度时的全局在途并发上限（null 为不限）' },
  { key: 'pacing.high_max_concurrent', group: 'pacing', type: 'integer', nullable: true, min: 1, max: 50, default: DEFAULT_PACING.high_max_concurrent, unit: 'tasks', desc: 'Codex 高水位（>=92%）时的全局在途并发上限（null 为不限）' },
  { key: 'pacing.protect_max_concurrent', group: 'pacing', type: 'integer', nullable: true, min: 1, max: 50, default: DEFAULT_PACING.protect_max_concurrent, unit: 'tasks', desc: 'Codex 保护线（>=97%）时的全局在途并发上限（null 为不限）' },
  { key: 'pacing.enforce_codex_priority', group: 'pacing', type: 'enum', values: ['off', 'advisory', 'writes', 'strict'], default: DEFAULT_PACING.enforce_codex_priority, unit: '', desc: 'auto 模式路由为【优先 Codex】时对 AGY 写入/编码工具的导流强度（advisory 默认仅提醒不硬拦 / off 完全关闭提醒与拦截 / writes 硬拦截写文件与编码子代理 / strict 同时拦截非只读命令）' },

  // 3. AGY pacing & buffer
  { key: 'agy_pacing.target_utilization', group: 'agy_pacing', type: 'number', min: 10, max: 100, default: DEFAULT_AGY_PACING.target_utilization, unit: '%', desc: 'AGY 平时 7 天线性消耗上限（默认 90%，留 10% 缓冲）' },
  { key: 'agy_pacing.window_minutes', group: 'agy_pacing', type: 'integer', min: 60, max: 43200, default: DEFAULT_AGY_PACING.window_minutes, unit: 'min', desc: 'AGY 周额度窗口长度（分钟，默认 10080 = 7 天）' },
  { key: 'agy_pacing.window_5h_minutes', group: 'agy_pacing', type: 'integer', min: 30, max: 1440, default: DEFAULT_AGY_PACING.window_5h_minutes, unit: 'min', desc: 'AGY 5 小时滚动窗口长度（分钟）' },
  { key: 'agy_pacing.dual_compare_margin', group: 'agy_pacing', type: 'number', min: 0, max: 40, default: DEFAULT_AGY_PACING.dual_compare_margin, unit: '%', desc: '双引擎线性偏差差值在该范围内视为均衡（%）' },
  { key: 'agy_pacing.linear_advisory_delta_percent', group: 'agy_pacing', type: 'number', min: 0, max: 50, default: DEFAULT_AGY_PACING.linear_advisory_delta_percent, unit: '%', desc: 'AGY 线性超前超过该百分比时附带引导提醒（不硬拦截）' },
  { key: 'agy_pacing.window_5h_caution_percent', group: 'agy_pacing', type: 'number', min: 30, max: 99, default: DEFAULT_AGY_PACING.window_5h_caution_percent, unit: '%', desc: 'AGY 5h 窗口警戒线（%）' },
  { key: 'agy_pacing.window_5h_protect_percent', group: 'agy_pacing', type: 'number', min: 40, max: 100, default: DEFAULT_AGY_PACING.window_5h_protect_percent, unit: '%', desc: 'AGY 5h 窗口保护线（达到且 Codex 可用时切 Codex 兜底）' },
  { key: 'agy_pacing.weekly_protect_used_percent', group: 'agy_pacing', type: 'number', min: 60, max: 100, default: DEFAULT_AGY_PACING.weekly_protect_used_percent, unit: '%', desc: 'AGY 常规期 7 天缓冲保护线（默认 90%，保留最后 10% 缓冲）' },
  { key: 'agy_pacing.buffer_unlock_window_hours', group: 'agy_pacing', type: 'number', min: 0, max: 72, default: DEFAULT_AGY_PACING.buffer_unlock_window_hours, unit: 'h', desc: '距周重置 <= N 小时时彻底解锁全部缓冲升至 100% 上限（默认 6h）' },
  { key: 'agy_pacing.drain_window_hours', group: 'agy_pacing', type: 'number', min: 0, max: 72, default: DEFAULT_AGY_PACING.drain_window_hours, unit: 'h', desc: 'AGY 及其独立模型池距周重置 <= N 小时进入全面清仓窗口（默认 24h）' },
  { key: 'agy_pacing.drain_protect_used_percent', group: 'agy_pacing', type: 'number', min: 60, max: 100, default: DEFAULT_AGY_PACING.drain_protect_used_percent, unit: '%', desc: 'AGY 及其独立模型池在清仓窗口（24h~6h）内放宽后的 7 天保护线（默认 95%，留 5% 缓冲至最后 6h 再解锁 100%）' },
  { key: 'agy_pacing.drain_min_remaining_percent', group: 'agy_pacing', type: 'number', min: 1, max: 80, default: DEFAULT_AGY_PACING.drain_min_remaining_percent, unit: '%', desc: 'AGY 触发重置前清仓所需的最小可用余量（默认 1%）' },
  { key: 'agy_pacing.emergency_downgrade_enabled', group: 'agy_pacing', type: 'boolean', default: DEFAULT_AGY_PACING.emergency_downgrade_enabled, unit: '', desc: 'Codex 耗尽且使用 AGY 最后 10% 缓冲时是否强制降档 flash_lite/拦扇出（默认 false 保质量）' },
  { key: 'agy_pacing.window_5h_tokens', group: 'agy_pacing', type: 'integer', nullable: true, min: 1, max: 1e12, default: null, unit: 'tokens', desc: '本地转录 5h token 标定上限（可选）' },
  { key: 'agy_pacing.window_7d_tokens', group: 'agy_pacing', type: 'integer', nullable: true, min: 1, max: 1e13, default: null, unit: 'tokens', desc: '本地转录 7d token 标定上限（可选）' },

  // 4. AGY guard
  { key: 'agy_guard.review_gate', group: 'agy_guard', type: 'enum', values: ['off', 'advisory', 'strict'], default: DEFAULT_AGY_GUARD.review_gate, unit: '', desc: 'AGY 先审后做门禁级别（off / advisory / strict）' },
  { key: 'agy_guard.review_valid_hours', group: 'agy_guard', type: 'number', min: 1, max: 168, default: DEFAULT_AGY_GUARD.review_valid_hours, unit: 'h', desc: 'Codex review_only 审核回执有效时长（小时）' },
  { key: 'agy_guard.max_same_error_failures', group: 'agy_guard', type: 'integer', min: 0, max: 20, default: DEFAULT_AGY_GUARD.max_same_error_failures, unit: 'times', desc: '同一归一化错误连续失败 N 次触发防死循环熔断（0 关闭）' },
  { key: 'agy_guard.max_consecutive_failures', group: 'agy_guard', type: 'integer', min: 0, max: 50, default: DEFAULT_AGY_GUARD.max_consecutive_failures, unit: 'times', desc: '无成功进展连续失败 N 次触发防死循环熔断（0 关闭）' },
  { key: 'agy_guard.quota_error_cooldown_minutes', group: 'agy_guard', type: 'integer', min: 1, max: 300, default: DEFAULT_AGY_GUARD.quota_error_cooldown_minutes, unit: 'min', desc: '捕获 AGY 429 限流错误后的自动冷却时长（分钟）' },

  // 5. AGY subagent tiers
  { key: 'agy_tiers.simple', group: 'agy_tiers', type: 'enum', values: ['flash_lite', 'flash', 'pro', 'inherit'], default: DEFAULT_AGY_TIERS.simple, unit: '', desc: 'AGY simple/research 子代理默认档位' },
  { key: 'agy_tiers.standard', group: 'agy_tiers', type: 'enum', values: ['flash_lite', 'flash', 'pro', 'inherit'], default: DEFAULT_AGY_TIERS.standard, unit: '', desc: 'AGY standard 子代理默认档位' },
  { key: 'agy_tiers.complex', group: 'agy_tiers', type: 'enum', values: ['flash_lite', 'flash', 'pro', 'inherit'], default: DEFAULT_AGY_TIERS.complex, unit: '', desc: 'AGY complex 子代理默认档位' },
  { key: 'agy_tiers.expert', group: 'agy_tiers', type: 'enum', values: ['flash_lite', 'flash', 'pro', 'inherit'], default: DEFAULT_AGY_TIERS.expert, unit: '', desc: 'AGY expert 审核/复杂决策子代理默认档位' },

  // 6. AGY host models
  { key: 'agy_host_models.standard', group: 'agy_host_models', type: 'string', nullable: true, default: null, unit: '', desc: 'AGY 本机主窗口常规档位模型名' },
  { key: 'agy_host_models.complex', group: 'agy_host_models', type: 'string', nullable: true, default: null, unit: '', desc: 'AGY 本机主窗口复杂档位模型名' },
  { key: 'agy_host_models.expert', group: 'agy_host_models', type: 'string', nullable: true, default: null, unit: '', desc: 'AGY 本机主窗口顶配思考模型名' },

  // 7. Official AGY probe & silent OAuth refresh
  { key: 'agy_probe.timeout_ms', group: 'agy_probe', type: 'integer', min: 5000, max: 180000, default: DEFAULT_AGY_PROBE.timeout_ms, unit: 'ms', desc: '单次官方 agy /usage 探针总超时上限（毫秒）' },
  { key: 'agy_probe.slow_oauth_threshold_ms', group: 'agy_probe', type: 'integer', min: 1000, max: 60000, default: DEFAULT_AGY_PROBE.slow_oauth_threshold_ms, unit: 'ms', desc: '判定为“慢速静默 OAuth 刷新”而非立即掉线的耗时门槛（毫秒）' },
  { key: 'agy_probe.slow_oauth_grace_ms', group: 'agy_probe', type: 'integer', min: 1000, max: 90000, default: DEFAULT_AGY_PROBE.slow_oauth_grace_ms, unit: 'ms', desc: '慢刷新拦截弹窗后等待后台写回新令牌的无弹窗宽限窗（毫秒，默认 25000）' },
  { key: 'agy_probe.fast_oauth_grace_ms', group: 'agy_probe', type: 'integer', min: 100, max: 10000, default: DEFAULT_AGY_PROBE.fast_oauth_grace_ms, unit: 'ms', desc: '快速掉线拦截弹窗后的快停等待窗（毫秒，默认 600）' },
  { key: 'agy_probe.probe_interval_minutes', group: 'agy_probe', type: 'number', min: 1, max: 120, default: DEFAULT_AGY_PROBE.probe_interval_minutes, unit: 'min', desc: '正常状态下官方 AGY 额度探针轮询间隔（分钟）' },
  { key: 'agy_probe.auth_retry_interval_minutes', group: 'agy_probe', type: 'number', min: 5, max: 240, default: DEFAULT_AGY_PROBE.auth_retry_interval_minutes, unit: 'min', desc: 'AGY 确认为 auth_required 掉线后的低频重试间隔（分钟）' },
  { key: 'agy_probe.codex_probe_refresh_minutes', group: 'agy_probe', type: 'number', min: 5, max: 360, default: DEFAULT_AGY_PROBE.codex_probe_refresh_minutes, unit: 'min', desc: 'Codex 实时配额缓存每 N 分钟强制刷新一次（分钟）' },
  { key: 'agy_probe.retry_delays_ms', group: 'agy_probe', type: 'int_array', min: 0, max: 60000, maxLength: 6, default: DEFAULT_AGY_PROBE.retry_delays_ms, unit: 'ms', desc: '探针遇到可重试瞬时错误/慢刷新时的退避延迟数组（毫秒，逗号分隔）' },

  // 8. Maintenance & storage
  { key: 'maintenance.prune_older_than_days', group: 'maintenance', type: 'number', min: 1, max: 365, default: DEFAULT_MAINTENANCE.prune_older_than_days, unit: 'days', desc: 'prune-cache 默认清理多少天前的终态冗余日志（天）' },
  { key: 'maintenance.delete_deleted_chat_job_days', group: 'maintenance', type: 'integer', min: 0, max: 365, default: DEFAULT_MAINTENANCE.delete_deleted_chat_job_days, unit: 'days', desc: '对应 Antigravity 聊天窗已彻底删除的终态任务目录保留天数（超过则整目录删除并联动清索引，0 表示不自动删目录）' },
  { key: 'maintenance.delete_archived_chat_job_days', group: 'maintenance', type: 'integer', min: 0, max: 365, default: DEFAULT_MAINTENANCE.delete_archived_chat_job_days, unit: 'days', desc: '对应 Antigravity 聊天窗已归档的终态任务目录保留天数（超过则整目录删除并联动清索引，0 表示不自动删目录）' },
  { key: 'maintenance.keep_probe_logs', group: 'maintenance', type: 'integer', min: 1, max: 100, default: DEFAULT_MAINTENANCE.keep_probe_logs, unit: 'files', desc: '探针 CLI 日志轮转保留最新文件数' },
  { key: 'maintenance.index_wal_compact_kb', group: 'maintenance', type: 'integer', min: 8, max: 4096, default: DEFAULT_MAINTENANCE.index_wal_compact_kb, unit: 'KB', desc: '任务增量索引 WAL 触发压缩合并到快照的体积阈值（KB）' },
  { key: 'maintenance.auto_prune_enabled', group: 'maintenance', type: 'boolean', default: DEFAULT_MAINTENANCE.auto_prune_enabled, unit: '', desc: '宿主单例后台是否定期自动运行全项目安全自清理（桥接日志、超期交接单/审查包、已登记项目 .tmp）' },
  { key: 'maintenance.auto_prune_interval_hours', group: 'maintenance', type: 'number', min: 1, max: 720, default: DEFAULT_MAINTENANCE.auto_prune_interval_hours, unit: 'h', desc: '宿主后台自动自清理的最小运行间隔（小时，默认 24）' },
  { key: 'maintenance.auto_prune_missing_projects', group: 'maintenance', type: 'boolean', default: DEFAULT_MAINTENANCE.auto_prune_missing_projects, unit: '', desc: '定期自维护时是否自动从配置清理盘符在线但目录已删除的失效项目登记（离线盘项目与历史数据目录始终保留）' },
  { key: 'maintenance.project_tmp_roots', group: 'maintenance', type: 'string_array', pathMode: 'safe_tmp_root', maxLength: 16, default: DEFAULT_MAINTENANCE.project_tmp_roots, unit: '', desc: '参与自动清理超期 .tmp/ 临时文件的外部产物根目录列表（逗号分隔，仅限安全的绝对目录路径；仅清理 .tmp 内普通文件，高危后缀永不删）' },
  { key: 'maintenance.project_tmp_expire_days', group: 'maintenance', type: 'integer', min: 1, max: 365, default: DEFAULT_MAINTENANCE.project_tmp_expire_days, unit: 'days', desc: '已登记 project_tmp_roots 下 .tmp/ 普通临时文件保留天数（默认 7 天）' },
  { key: 'maintenance.test_fixture_expire_hours', group: 'maintenance', type: 'integer', min: 1, max: 720, default: DEFAULT_MAINTENANCE.test_fixture_expire_hours, unit: 'h', desc: '本仓库 npm test 启动时自动回收超过 N 小时的旧 run-* 失败夹具（默认 24 小时）' },

  // 9. Context guard
  { key: 'context_guard.enabled', group: 'context_guard', type: 'boolean', default: DEFAULT_CONTEXT_GUARD.enabled, unit: '', desc: '是否启用单窗上下文膨胀监控与提醒' },
  { key: 'context_guard.mode', group: 'context_guard', type: 'enum', values: ['off', 'advisory', 'strict'], default: DEFAULT_CONTEXT_GUARD.mode, unit: '', desc: '单窗上下文水位守卫模式（off 关闭 / advisory 跨线提醒 / strict 红灯软拦主窗直接写源码）' },
  { key: 'context_guard.warn_tokens', group: 'context_guard', type: 'integer', min: 20000, max: 2000000, default: DEFAULT_CONTEXT_GUARD.warn_tokens, unit: 'tokens', desc: '单轮上下文黄灯提醒阈值（input+cache_read tokens）' },
  { key: 'context_guard.critical_tokens', group: 'context_guard', type: 'integer', min: 40000, max: 3000000, default: DEFAULT_CONTEXT_GUARD.critical_tokens, unit: 'tokens', desc: '单轮上下文红灯换窗阈值（input+cache_read tokens）' },
  { key: 'context_guard.warn_tool_rounds', group: 'context_guard', type: 'integer', min: 0, max: 500, default: DEFAULT_CONTEXT_GUARD.warn_tool_rounds, unit: 'rounds', desc: '单窗工具调用轮数黄灯阈值（0 为不按轮数触发）' },
  { key: 'context_guard.checkpoint_triggers_critical', group: 'context_guard', type: 'boolean', default: DEFAULT_CONTEXT_GUARD.checkpoint_triggers_critical, unit: '', desc: '触发 Antigravity 原生 CHECKPOINT 压缩后是否直接升级为红灯建议换窗' },
  { key: 'context_guard.stop_auto_handoff', group: 'context_guard', type: 'boolean', default: DEFAULT_CONTEXT_GUARD.stop_auto_handoff, unit: '', desc: '全局默认是否开启红灯 Stop 自动换窗（默认关闭；每个聊天窗可在面板独立开启「换窗」（自动归档旧窗）与「审核」，并在真实换窗时自动继承给新窗）' },

  // 10. Handoff & recall
  { key: 'handoff.archive_old_conversation', group: 'handoff', type: 'boolean', default: DEFAULT_HANDOFF.archive_old_conversation, unit: '', desc: '换窗接力完成后是否自动归档旧聊天窗（防误入旧窗）' },
  { key: 'handoff.block_on_active_tasks', group: 'handoff', type: 'boolean', default: DEFAULT_HANDOFF.block_on_active_tasks, unit: '', desc: '存在未完成 Codex 后台任务或运行中子代理时是否阻断换窗切换' },
  { key: 'handoff.storage_dir', group: 'handoff', type: 'string', nullable: true, default: DEFAULT_HANDOFF.storage_dir, unit: '', desc: '结构化交接单与温记忆索引的外部存储根目录（null 则回退至运行数据目录）' },
  { key: 'handoff.title_suffix_style', group: 'handoff', type: 'enum', values: ['hash', 'parens'], default: DEFAULT_HANDOFF.title_suffix_style, unit: '', desc: '接力新窗标题序号样式（hash: #2/#3；parens: (2)/(3)）' },
  { key: 'handoff.inherit_model', group: 'handoff', type: 'boolean', default: DEFAULT_HANDOFF.inherit_model, unit: '', desc: '换窗时是否自动继承当前规划主模型与思考强度' },
  { key: 'handoff.date_folder', group: 'handoff', type: 'enum', values: ['day', 'month'], default: DEFAULT_HANDOFF.date_folder, unit: '', desc: '交接单与审查包的本地日期子目录粒度（day: YYYY-MM-DD；month: YYYY-MM）' },
  { key: 'handoff.active_retention_days', group: 'handoff', type: 'integer', min: 1, max: 365, default: DEFAULT_HANDOFF.active_retention_days, unit: 'days', desc: '活跃交接单保留在 active/ 的天数（超出且不在最近 N 份内自动移入 archive/）' },
  { key: 'handoff.active_keep_min', group: 'handoff', type: 'integer', min: 1, max: 200, default: DEFAULT_HANDOFF.active_keep_min, unit: 'files', desc: '无论是否超期，至少保留在 active/ 中的最新交接单份数' },
  { key: 'handoff.archive_expire_days', group: 'handoff', type: 'integer', min: 0, max: 3650, default: DEFAULT_HANDOFF.archive_expire_days, unit: 'days', desc: '超过活跃保底份数且距创建满 N 天的旧/已归档交接单自动删除（默认 60 天，设 0 表示仅归档不自动删除）' },
  { key: 'handoff.review_retention_days', group: 'handoff', type: 'integer', min: 0, max: 365, default: DEFAULT_HANDOFF.review_retention_days, unit: 'days', desc: '独立 Diff 审查包（reviews/）保留天数（默认 0=用完即删，仅保留 15 分钟异步读取宽限期）' },
  { key: 'handoff.review_keep_max', group: 'handoff', type: 'integer', min: 0, max: 200, default: DEFAULT_HANDOFF.review_keep_max, unit: 'files', desc: '每个项目在 reviews/ 最多同时保留的审查包份数（默认 1，超出立即清理最旧包）' },
  { key: 'handoff.auto_maintain_interval_hours', group: 'handoff', type: 'number', min: 0, max: 720, default: DEFAULT_HANDOFF.auto_maintain_interval_hours, unit: 'h', desc: '写入交接单或审查包时顺带执行自动归档与清理的最小节流间隔（小时，0 关闭自动触发）' },

  // 11. Independent diff review
  { key: 'diff_review.mode', group: 'diff_review', type: 'enum', values: ['off', 'advisory', 'auto'], default: DEFAULT_DIFF_REVIEW.mode, unit: '', desc: '重要代码改动收口独立零历史 Diff 审查门禁（off 关闭 / advisory 仅记录 / auto 自动拉回 1 次）' },
  { key: 'diff_review.only_when_codex_unavailable', group: 'diff_review', type: 'boolean', default: DEFAULT_DIFF_REVIEW.only_when_codex_unavailable, unit: '', desc: '仅在无法使用 Codex 审核时（Codex 耗尽、未登记项目或桥接自身仓库）自动开启 AGY 强子代理 Diff 审查门禁；Codex 可用时默认不强制拉回（底栏「审核」单窗覆盖仍优先）' },
  { key: 'diff_review.min_changed_lines', group: 'diff_review', type: 'integer', min: 5, max: 2000, default: DEFAULT_DIFF_REVIEW.min_changed_lines, unit: 'lines', desc: '触发独立 Diff 审查的新增业务源码行数门槛（排除纯删除、文档与纯测试）' },
  { key: 'diff_review.min_changed_files', group: 'diff_review', type: 'integer', min: 1, max: 50, default: DEFAULT_DIFF_REVIEW.min_changed_files, unit: 'files', desc: '触发独立 Diff 审查的含新增代码业务源码文件数门槛' },
  { key: 'diff_review.complex_min_changed_lines', group: 'diff_review', type: 'integer', min: 20, max: 5000, default: DEFAULT_DIFF_REVIEW.complex_min_changed_lines, unit: 'lines', desc: '升级为复杂/高风险大改（优先异构强模型审查）的新增业务源码行数门槛' },
  { key: 'diff_review.complex_min_changed_files', group: 'diff_review', type: 'integer', min: 2, max: 100, default: DEFAULT_DIFF_REVIEW.complex_min_changed_files, unit: 'files', desc: '升级为复杂/高风险大改（优先异构强模型审查）的含新增代码业务源码文件数门槛' },
  { key: 'diff_review.max_pullbacks_per_diff', group: 'diff_review', type: 'integer', min: 1, max: 5, default: DEFAULT_DIFF_REVIEW.max_pullbacks_per_diff, unit: 'times', desc: '同一 diff 指纹在 Stop 钩子最多触发拉回审查的次数' },
  { key: 'diff_review.prefer_reviewer', group: 'diff_review', type: 'enum', values: ['auto', 'codex', 'subagent', 'pool', 'external_claude'], default: DEFAULT_DIFF_REVIEW.prefer_reviewer, unit: '', desc: '推荐使用的零历史独立审查通道（auto 按改动复杂度与双端额度自动选择强模型）' },

  // 12. External Claude CLI delegation (custom provider / cc-switch models)
  { key: 'external_claude.mode', group: 'external_claude', type: 'enum', values: ['auto', 'enabled', 'disabled'], default: DEFAULT_EXTERNAL_CLAUDE.mode, unit: '', desc: '外部 Claude CLI 调用策略（auto 检测到外部配置即放行 / enabled 强制允许 / disabled 禁用）' },
  { key: 'external_claude.allow_direct_cli', group: 'external_claude', type: 'boolean', default: DEFAULT_EXTERNAL_CLAUDE.allow_direct_cli, unit: '', desc: '在存在本地 claude 池时，是否同时允许在 Antigravity 中直接调用外部已配置的 claude CLI' },
  { key: 'external_claude.binary', group: 'external_claude', type: 'string', nullable: true, default: DEFAULT_EXTERNAL_CLAUDE.binary, unit: '', desc: '可选手动指定外部 Claude CLI 可执行文件路径（null 为自动探测原生 claude.exe）' },
  { key: 'external_claude.default_exec_mode', group: 'external_claude', type: 'enum', values: ['plan', 'accept-edits', 'dont-ask', 'auto', 'bypass'], default: DEFAULT_EXTERNAL_CLAUDE.default_exec_mode, unit: '', desc: 'Mode.ps1 claude-run 默认权限模式（默认 plan 只读）' },
  { key: 'external_claude.disable_hooks', group: 'external_claude', type: 'boolean', default: DEFAULT_EXTERNAL_CLAUDE.disable_hooks, unit: '', desc: '无头调用外部 Claude CLI 时是否默认禁用用户交互 hooks（防语音通知/自动路由注入干扰）' },
  { key: 'external_claude.disable_mcp', group: 'external_claude', type: 'boolean', default: DEFAULT_EXTERNAL_CLAUDE.disable_mcp, unit: '', desc: '无头调用外部 Claude CLI 时是否传 --strict-mcp-config 跳过多余 MCP 启动以加快响应' },
  { key: 'external_claude.default_model', group: 'external_claude', type: 'string', nullable: true, default: DEFAULT_EXTERNAL_CLAUDE.default_model, unit: '', desc: '可选覆盖外部 Claude CLI 默认模型（null 表示继承 ~/.claude/settings.json 当前配置）' },
  { key: 'external_claude.default_effort', group: 'external_claude', type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max'], nullable: true, default: DEFAULT_EXTERNAL_CLAUDE.default_effort, unit: '', desc: '可选覆盖外部 Claude CLI 推理强度（null 表示继承外部 CLI 设置）' },
  { key: 'external_claude.timeout_ms', group: 'external_claude', type: 'integer', min: 5000, max: 1800000, default: DEFAULT_EXTERNAL_CLAUDE.timeout_ms, unit: 'ms', desc: '单次无头外部 Claude CLI 调用超时上限（毫秒）' },
  { key: 'external_claude.use_for_diff_review', group: 'external_claude', type: 'boolean', default: DEFAULT_EXTERNAL_CLAUDE.use_for_diff_review, unit: '', desc: '是否在自动 Diff 审查推荐通道中优先纳入外部 Claude CLI 省额通道' },
  { key: 'external_claude.network_cooldown_minutes', group: 'external_claude', type: 'integer', min: 1, max: 240, default: DEFAULT_EXTERNAL_CLAUDE.network_cooldown_minutes, unit: 'min', desc: '外部 Claude CLI 连续命中 5xx/超时/网络故障后触发自动冷却的时长（分钟，默认 10）' },
  { key: 'external_claude.network_cooldown_threshold', group: 'external_claude', type: 'integer', min: 1, max: 10, default: DEFAULT_EXTERNAL_CLAUDE.network_cooldown_threshold, unit: 'times', desc: '触发外部 Claude CLI 网络冷却所需的连续瞬时故障次数（默认 2，防单路并发偶发抖动误杀整通道）' },
  { key: 'external_claude.rate_limit_initial_seconds', group: 'external_claude', type: 'integer', min: 10, max: 1800, default: DEFAULT_EXTERNAL_CLAUDE.rate_limit_initial_seconds, unit: 's', desc: '外部 Claude CLI 首次触发 429 限流后的短退避秒数（默认 60s，适配合并高并发探顶）' },
  { key: 'external_claude.rate_limit_escalation_threshold', group: 'external_claude', type: 'integer', min: 2, max: 20, default: DEFAULT_EXTERNAL_CLAUDE.rate_limit_escalation_threshold, unit: 'times', desc: '连续跨冷却波次触发 429 达该次数后升级为 5m→10m→15m（上限 30m）长退避（默认 3）' },
  { key: 'external_claude.forbidden_block_threshold', group: 'external_claude', type: 'integer', min: 1, max: 10, default: DEFAULT_EXTERNAL_CLAUDE.forbidden_block_threshold, unit: 'times', desc: '通用 HTTP 403 连续触发达该次数后自动升级为熔断屏蔽（默认 2；明确欠费/401/402/吊销立即屏蔽）' },

  // 13. Codex end-of-cycle sprint mode (default off, auto-resets on reset/exhaustion/TTL)
  { key: 'codex_sprint.enabled', group: 'codex_sprint', type: 'boolean', default: DEFAULT_CODEX_SPRINT.enabled, unit: '', desc: '是否启用 Codex 一次性全力冲刺模式（默认关闭；建议通过 Mode.ps1 codex-sprint --on 开启以记录重置基准与兜底 TTL）' },
  { key: 'codex_sprint.model', group: 'codex_sprint', type: 'string', nullable: true, default: DEFAULT_CODEX_SPRINT.model, unit: '', desc: '冲刺期覆盖的新任务执行模型或别名（null 表示自动选择本机配置的最高模型）' },
  { key: 'codex_sprint.reasoning_effort', group: 'codex_sprint', type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default: DEFAULT_CODEX_SPRINT.reasoning_effort, unit: '', desc: '冲刺期使用的推理强度（默认 max）' },
  { key: 'codex_sprint.speed_tier', group: 'codex_sprint', type: 'enum', values: ['default', 'fast'], default: DEFAULT_CODEX_SPRINT.speed_tier, unit: '', desc: '冲刺期初始速度档位（fast 为快速模式；剩余额度降到阈值以下时自动降回 default）' },
  { key: 'codex_sprint.slowdown_remaining_percent', group: 'codex_sprint', type: 'number', min: 0, max: 99, default: DEFAULT_CODEX_SPRINT.slowdown_remaining_percent, unit: '%', desc: '冲刺期 Codex 周剩余额度 <= N% 时自动把速度降回 default（默认 20%，保留高模型与高推理）' },
  { key: 'codex_sprint.usage_drop_reset_percent', group: 'codex_sprint', type: 'number', min: 1, max: 99, default: DEFAULT_CODEX_SPRINT.usage_drop_reset_percent, unit: '%', desc: 'Codex 已用比例相对峰值回落 >= N% 或归零时判定为外部周期重置并自动关闭冲刺（默认 10%）' },
  { key: 'codex_sprint.allow_review_only_model', group: 'codex_sprint', type: 'boolean', default: DEFAULT_CODEX_SPRINT.allow_review_only_model, unit: '', desc: '仅冲刺激活期间是否允许已配置的 review_only 顶级模型参与执行（审核阶段仍强锁 read-only）' },
  { key: 'codex_sprint.override_locked_agy', group: 'codex_sprint', type: 'boolean', default: DEFAULT_CODEX_SPRINT.override_locked_agy, unit: '', desc: '冲刺激活期间是否临时覆盖项目级 agy 锁定优先走 Codex（默认 false，关闭冲刺后自动还原）' },
  { key: 'codex_sprint.ttl_hours', group: 'codex_sprint', type: 'number', min: 1, max: 72, default: DEFAULT_CODEX_SPRINT.ttl_hours, unit: 'h', desc: '冲刺模式最长兜底存活小时数，到期自动关闭（默认 24h）' }
]);

const PARAM_BY_KEY = Object.freeze(Object.fromEntries(PARAM_CATALOG.map(spec => [spec.key, spec])));
const PARAM_GROUPS = Object.freeze([...new Set(PARAM_CATALOG.map(spec => spec.group))]);

function getParamValue(policy, key) {
  const parts = String(key || '').split('.');
  let cur = policy;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function coerceParamValue(spec, rawInput) {
  if (rawInput === null || rawInput === undefined || (typeof rawInput === 'string' && rawInput.trim().toLowerCase() === 'null')) {
    if (spec.nullable) return null;
    throw new Error(`Parameter "${spec.key}" does not accept null`);
  }
  if (spec.type === 'boolean') {
    if (typeof rawInput === 'boolean') return rawInput;
    const s = String(rawInput).trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off'].includes(s)) return false;
    throw new Error(`Parameter "${spec.key}" must be boolean (true/false)`);
  }
  if (spec.type === 'enum') {
    const s = String(rawInput).trim().toLowerCase();
    const matched = spec.values.find(v => v.toLowerCase() === s);
    if (!matched) throw new Error(`Parameter "${spec.key}" must be one of: ${spec.values.join(', ')}`);
    return matched;
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    const num = typeof rawInput === 'number' ? rawInput : Number(String(rawInput).trim());
    if (!Number.isFinite(num)) throw new Error(`Parameter "${spec.key}" must be a valid number`);
    const val = spec.type === 'integer' ? Math.floor(num) : Math.round(num * 100) / 100;
    if (spec.type === 'integer' && num !== val) throw new Error(`Parameter "${spec.key}" must be an integer`);
    if (spec.min !== undefined && val < spec.min) throw new Error(`Parameter "${spec.key}" must be >= ${spec.min}`);
    if (spec.max !== undefined && val > spec.max) throw new Error(`Parameter "${spec.key}" must be <= ${spec.max}`);
    return val;
  }
  if (spec.type === 'string') {
    const s = String(rawInput).trim();
    if (!s) {
      if (spec.nullable) return null;
      throw new Error(`Parameter "${spec.key}" must be a non-empty string`);
    }
    return s.slice(0, 260);
  }
  if (spec.type === 'int_array') {
    let arr;
    if (Array.isArray(rawInput)) {
      arr = rawInput;
    } else {
      const s = String(rawInput).trim();
      if (s.startsWith('[')) {
        try { arr = JSON.parse(s); } catch { throw new Error(`Parameter "${spec.key}" must be a JSON array or comma-separated integers`); }
      } else {
        arr = s ? s.split(',').map(v => Number(v.trim())) : [];
      }
    }
    if (!Array.isArray(arr) || arr.length > (spec.maxLength || 8)) {
      throw new Error(`Parameter "${spec.key}" must be an integer array of length 0..${spec.maxLength || 8}`);
    }
    const out = [];
    for (const item of arr) {
      const n = Number(item);
      if (!Number.isInteger(n) || (spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) {
        throw new Error(`Parameter "${spec.key}" items must be integers in ${spec.min}..${spec.max}`);
      }
      out.push(n);
    }
    return out;
  }
  if (spec.type === 'string_array') {
    let arr;
    if (Array.isArray(rawInput)) {
      arr = rawInput;
    } else {
      const s = String(rawInput).trim();
      if (!s) {
        arr = [];
      } else if (s.startsWith('[')) {
        try { arr = JSON.parse(s); } catch { throw new Error(`Parameter "${spec.key}" must be a JSON array or comma-separated strings`); }
      } else {
        arr = s.split(/[,;]/).map(v => v.trim()).filter(Boolean);
      }
    }
    if (!Array.isArray(arr) || arr.length > (spec.maxLength || 16)) {
      throw new Error(`Parameter "${spec.key}" must be a string array of length 0..${spec.maxLength || 16}`);
    }
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      if (typeof item !== 'string') throw new Error(`Parameter "${spec.key}" items must be strings`);
      const trimmed = item.trim();
      if (!trimmed) continue;
      let val;
      if (spec.pathMode === 'safe_tmp_root') {
        const checked = validateSafeTmpRoot(trimmed);
        if (!checked.ok) {
          throw new Error(`Parameter "${spec.key}" has invalid root "${trimmed}": ${checked.reason}`);
        }
        val = checked.value;
      } else {
        if (trimmed.length > MAX_SAFE_PATH_LENGTH) {
          throw new Error(`Parameter "${spec.key}" item length exceeds ${MAX_SAFE_PATH_LENGTH} characters`);
        }
        val = path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed;
      }
      const dedupKey = process.platform === 'win32' ? val.toLowerCase() : val;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push(val);
    }
    return out;
  }
  throw new Error(`Unsupported parameter type "${spec.type}" for "${spec.key}"`);
}

function setParamValue(policy, key, rawInput) {
  const spec = PARAM_BY_KEY[key];
  if (!spec) throw new Error(`Unknown parameter "${key}". Run "Mode.ps1 params list" to inspect valid keys.`);
  const value = coerceParamValue(spec, rawInput);
  const next = structuredClone(policy);
  const parts = key.split('.');
  let cur = next;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  // Keep legacy mirror fields in sync when agy_tiers.standard/simple is updated
  if (key === 'agy_tiers.standard') next.subagent_default_model = value;
  if (key === 'agy_tiers.simple') next.subagent_research_model = value;
  return { policy: next, spec, value };
}

function resetParamValue(policy, key) {
  const spec = PARAM_BY_KEY[key];
  if (!spec) throw new Error(`Unknown parameter "${key}". Run "Mode.ps1 params list" to inspect valid keys.`);
  const defaultVal = Array.isArray(spec.default) ? [...spec.default] : spec.default;
  return setParamValue(policy, key, defaultVal);
}

function listParams(policy, group = null) {
  if (group && !PARAM_GROUPS.includes(group)) {
    throw new Error(`Unknown parameter group "${group}". Valid groups: ${PARAM_GROUPS.join(', ')}`);
  }
  return PARAM_CATALOG
    .filter(spec => !group || spec.group === group)
    .map(spec => {
      const currentVal = getParamValue(policy, spec.key);
      const defaultVal = Array.isArray(spec.default) ? [...spec.default] : spec.default;
      const modified = JSON.stringify(currentVal) !== JSON.stringify(defaultVal);
      return {
        key: spec.key,
        group: spec.group,
        value: currentVal,
        default: defaultVal,
        modified,
        type: spec.type,
        ...(spec.values ? { values: spec.values } : {}),
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
        ...(spec.nullable ? { nullable: true } : {}),
        unit: spec.unit,
        desc: spec.desc
      };
    });
}

function buildDefaultTemplate() {
  return {
    schema: 1,
    default_mode: 'auto',
    apply_to_unregistered_projects: false,
    enforce_subagent_low_cost: true,
    cache_ttl_seconds: 300,
    policy_reload_interval_seconds: 1200,
    agy_quota_hint: 'normal',
    pacing: { ...DEFAULT_PACING },
    agy_pacing: { ...DEFAULT_AGY_PACING },
    agy_guard: { ...DEFAULT_AGY_GUARD },
    agy_tiers: { ...DEFAULT_AGY_TIERS },
    agy_host_models: { standard: null, complex: null, expert: null },
    agy_probe: { ...DEFAULT_AGY_PROBE, retry_delays_ms: [...DEFAULT_AGY_PROBE.retry_delays_ms] },
    maintenance: { ...DEFAULT_MAINTENANCE, project_tmp_roots: [...DEFAULT_MAINTENANCE.project_tmp_roots] },
    context_guard: { ...DEFAULT_CONTEXT_GUARD },
    handoff: { ...DEFAULT_HANDOFF },
    diff_review: { ...DEFAULT_DIFF_REVIEW },
    external_claude: { ...DEFAULT_EXTERNAL_CLAUDE },
    codex_sprint: { ...DEFAULT_CODEX_SPRINT },
    agy_model_pools: {},
    thinking_models: { general: null, quant: null, backups: [] },
    projects: {}
  };
}

module.exports = {
  DEFAULT_PACING,
  DEFAULT_AGY_PACING,
  DEFAULT_AGY_GUARD,
  DEFAULT_AGY_TIERS,
  DEFAULT_AGY_PROBE,
  DEFAULT_MAINTENANCE,
  DEFAULT_CONTEXT_GUARD,
  DEFAULT_HANDOFF,
  DEFAULT_DIFF_REVIEW,
  DEFAULT_EXTERNAL_CLAUDE,
  DEFAULT_CODEX_SPRINT,
  PARAM_CATALOG,
  PARAM_BY_KEY,
  PARAM_GROUPS,
  getParamValue,
  coerceParamValue,
  setParamValue,
  resetParamValue,
  listParams,
  buildDefaultTemplate,
  validateSafeTmpRoot
};
