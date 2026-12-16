# 采用 AIHOT v1 双平台 API 与 1:1 原生诊断/统计中枢（Quota Hub v2）

> 状态：已采纳（取代 ADR 0002 的单平台双源方案）。

在 Quota Hub v2 演进中，`aihot.news` 提供了正式的结构化 JSON 接口（`https://aihot.news/api/v1/codex-resets` 与 `https://aihot.news/api/v1/antigravity-resets`，配合 `aihot-api/2.0.0` 请求头与 `If-None-Match` ETag 协商），同时中枢 UI 升级为与 Chuanban 1:1 对齐的诊断（`hub-diag`）与多维度 Token 分析（`token-analytics`）视图。

## Considered Options

- **继续仅维护 `codexresets.net` + `codex.markets`**：缺少 Antigravity 官方重置动态与原帖翻译上下文。
- **采用 `aihot.news/api/v1` 双平台结构化 API + ETag + 离线缓存 + 本机 Codex 提前重置核验**：兼顾 Codex 与 Antigravity 双平台重置日历、X 原帖引述与离线兜底，并保留 v1 缓存平滑迁移。

## Consequences

- `sidecar/lib/reset-monitor.mjs` 以 schema v2 分别缓存 `codex` 与 `antigravity` 平台状态，支持离线回退与按平台切换日历。
- `sidecar/ui/hub.js` 主视图以 `/api/hub/diag` 与 `/api/hub/tokens` 驱动，同时保留 `/api/hub/overview` 供健康探测与外部只读集成。
