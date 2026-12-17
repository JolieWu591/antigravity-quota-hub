# 统一官方 API 计价引擎、动态目录同步与订阅/供应商分层目录

> 状态：已采纳（已移除单条记录忽略机制）。

为避免 GPT 与 OPC 侧继续使用重复写死的过时估算价（且免费封装渠道归零），我们抽离单一共享计价引擎 `sidecar/lib/pricing.mjs` 统一服务 `hub-diag` 与 `token-analytics`：以 `models.dev/api.json`（24h 本地离线缓存 + 内置基线兜底 + 本地自定义覆盖）为上游权威源，解析时剥离 `-free` 等封装后缀并优先取原厂官方单价（`openai` / `deepseek` / `google` / `anthropic`），叠加 OpenAI `>272k` 长上下文阶梯价与 DeepSeek 按时间戳判定的忙时/闲时（5 折）规则；中国法定节假日与调休补班日按年份动态同步 `NateScarlet/holiday-cn`（jsDelivr CDN 优先 + GitHub Raw 兜底 + 本地磁盘缓存），保证跨年永不过时。

## 决策补充

- **保留全部本机记录**：不再提供「忽略单条记录」能力（移除 `ignored-records.mjs`、`/api/hub/ignored-records*` 路由及诊断明细中的忽略/恢复控件），所有会话与请求记录均原样计入诊断与 Token 统计。
- **发布日排序**：`compactModelsDev` 保留 `release_date` / `last_updated` 为 `YYYY-MM-DD` 的 `releaseDate`；内置基线同步补齐发布日期。`compareModelsNewestFirst` 按发布日期降序、语义版本降序、名称升序排序，所有模型目录（含订阅池与供应商子列表）一律从新到旧展示。
- **动态订阅与供应商分层**：由 `models.dev` 与本地实际观测动态生成 AGY（Google AI Pro）/ GPT（ChatGPT Plus）/ OPC（OpenCode Go / Zen）订阅模型池，并输出 10 家主流供应商摘要（OpenAI、Anthropic、Google、DeepSeek、MiniMax、xAI、Alibaba / Qwen、Moonshot / Kimi、Zhipu / GLM、Xiaomi / MiMo）。渠道模型仅在其规范上游价格可解析且大于 0 时纳入订阅列表，始终按上游官方价计价，绝不落入渠道 `$0`。
- **磁盘缓存版本升级**：价格缓存写入 `version: 2`（`CACHE_SCHEMA_VERSION = 2`），旧版缺少 `releaseDate` / `subscriptions` 的缓存会被自动丢弃并触发一次重新同步。

## Considered Options

- **继续在 `hub-diag.mjs` 与 `token-analytics.mjs` 维护两份静态价目表**：无法跟上新模型发布，且容易出现两页金额口径漂移。
- **直接读取 `models.dev` 中 `opencode` 渠道价**：免费封装模型（如 `deepseek-v4.1-flash-free`）标价为 `0`，违背「所有 Token 均按原厂官方 API 价格测算等效价值」的原则。
- **写死 2026–2027 节假日表或硬编码屏蔽脏记录/模型**：跨年后节假日会过期，屏蔽记录或模型会误伤真实使用与未来新模型。

## Consequences

- 后台静默同步 `models.dev/api.json` 与 `holiday-cn/{year}.json` 并落盘至本机 `sidecar_data`，断网或关闭代理时无感回退本地缓存与内置基线，不阻塞渲染。
- `额度与诊断` 与 `Token 统计` 共享统一 `$ USD / ¥ CNY` 汇率切换；DeepSeek 状态胶囊仅作只读指示（悬停查看详细原因与切换时间），仅「模型单价」按钮打开定价抽屉；DeepSeek 时段统一命名为「忙时 / 闲时 5 折」。
- 定价抽屉提供「常用模型 / 我的订阅 / 全部模型」三栏分层钻取：常用模型持久化在 `localStorage`（`qh-pricing-favorites-v1`，默认 `AGY:gemini-4-neon`、`GPT:gpt-6.3-astra`、`OPC:deepseek-v4.1-flash`）；我的订阅先展示订阅平台卡再下钻；全部模型先展示带内联 SVG 公司标志的供应商卡再下钻；副标题仅显示 `${canonicalId} · ${providerName}`（附发布日期标签），不展示 `(High)`、`Orchestrator (...)` 等原始限定词；搜索框在任意层级即时跨模型检索。
- Tab 2 的联动筛选条与「点击行可联动筛选」提示集中在底部明细卡工具条内，筛选胶囊与清除按钮就近展示。
- `OPC · Zen` 继续独立成卡展示官方 API 等效价值（不污染 `OPC · Go` 周额度反推），同时全量计入本地诊断 KPI 与 `Token 统计` 总和。
