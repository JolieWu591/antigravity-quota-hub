# 统一官方 API 计价引擎、动态目录同步与单条忽略机制

> 状态：已采纳。

为避免 GPT 与 OPC 侧继续使用重复写死的过时估算价（且免费封装渠道归零），我们抽离单一共享计价引擎 `sidecar/lib/pricing.mjs` 统一服务 `hub-diag` 与 `token-analytics`：以 `models.dev/api.json`（24h 本地离线缓存 + 内置基线兜底 + 本地自定义覆盖）为上游权威源，解析时剥离 `-free` 等封装后缀并优先取原厂官方单价（`openai` / `deepseek` / `google` / `anthropic`），叠加 OpenAI `>272k` 长上下文阶梯价与 DeepSeek 按时间戳判定的高峰/错峰（5 折）规则；中国法定节假日与调休补班日按年份动态同步 `NateScarlet/holiday-cn`（jsDelivr CDN 优先 + GitHub Raw 兜底 + 本地磁盘缓存），保证跨年永不过时；对误切模型产生的个别脏记录，通过本机私有 `ignored-records.json` 按单条消息 ID 忽略，而不封禁任何模型家族。

## Considered Options

- **继续在 `hub-diag.mjs` 与 `token-analytics.mjs` 维护两份静态价目表**：无法跟上新模型发布，且容易出现两页金额口径漂移。
- **直接读取 `models.dev` 中 `opencode` 渠道价**：免费封装模型（如 `deepseek-v4.1-flash-free`）标价为 `0`，违背「所有 Token 均按原厂官方 API 价格测算等效价值」的原则。
- **写死 2026–2027 节假日表或硬编码屏蔽 MiniMax 模型**：跨年后节假日会过期，且封禁模型会误伤未来主动启用的新模型。

## Consequences

- 后台静默同步 `models.dev/api.json` 与 `holiday-cn/{year}.json` 并落盘至本机 `sidecar_data`，断网或关闭代理时无感回退本地缓存与内置基线，不阻塞渲染。
- `额度与诊断` 与 `Token 统计` 共享统一 `$ USD / ¥ CNY` 汇率切换与「模型单价」浮层（默认按 AGY / GPT / OPC 展示本地已用模型，支持搜索/查看全部，附 DeepSeek 实时高峰/错峰状态与请求级标签、`>272k` 阶梯标签）。
- `OPC · Zen` 继续独立成卡展示官方 API 等效价值（不污染 `OPC · Go` 周额度反推），同时全量计入本地诊断 KPI 与 `Token 统计` 总和；本机单条忽略列表存放于不入库的本地数据目录，并支持在诊断明细 UI 中单条忽略/恢复。
