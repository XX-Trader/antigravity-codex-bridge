# Context Token Monitor

100% 透明、零额外 LLM 调用的 Antigravity 本地侧栏上下文 Token 计数器插件，与 `antigravity-codex-bridge` 的 `src/context-guard.cjs` 采用完全一致的统计口径。

## 核心功能

- **红/黄/绿立体交通信号灯**：实时对照 `routing-policy.json` 中的 `context_guard` 阈值展示当前主窗口健康度（绿灯清醒 / 黄灯偏重建议收口 / 红灯或已发生原生 `CHECKPOINT` 压缩建议换窗）。
- **只统计主窗上下文（不计子代理内部消耗）**：直接读取当前会话 `transcript.jsonl`，提取最新单轮 `input_tokens + cache_read_tokens`、历史峰值、工具往返轮数、原生 `CHECKPOINT` 次数及规划主模型（防 Plan/Execute 切换误降档）。
- **实时增长趋势与一键接力**：纯内联 SVG 折线图展示每轮上下文攀升曲线，并提供一键复制 `Mode.ps1 handoff` 与 `Mode.ps1 recall` 命令。

## 安装位置

复制本目录至 `~/.gemini/config/plugins/context-monitor/` 后，在 Antigravity 插件管理页启用 `Context Token Monitor` 即可从侧边栏打开「Token 水位」面板。
