# 额度中枢（Antigravity Quota Hub）& External Quota Bar

面向 **Google Antigravity** 的零冲突多平台配额工作台与左下角悬浮额度条插件：在一个原生 Sidecar 面板内统一聚合 **Antigravity**、**Codex** 与 **OpenCode** 三端额度水位、消耗节奏预测、缓存失效诊断、官方重置监控与 Token 统计。

> 插件目录标识保留为 `external-quota-bar`（兼容既有主题补丁与数据目录），侧边栏与辅窗入口展示为 **「额度中枢」**。

---

## 核心功能

### 1. 左下角悬浮额度条（零冲突伴侣 UI）
- 在左下角 `#ag-sidebar-quota-wrap` 旁无缝挂载 **Codex** 与 **OpenCode** 实时额度条，沿用 Antigravity 宿主主题、进度条 / 圆环 / 紧凑样式与悬停详卡交互。
- 支持 **Antigravity / Codex / OpenCode 三项自由拖拽排序**（持久化到 `localStorage`），支持 24 小时离线缓存回退。
- 通过独立注释块标记（`__AG_PLUGIN_EXTERNAL_QUOTA_START__` / `END`）注入主题 `custom.js` / `custom.css`，**字节级保留既有 `QUOTA_BAR_PRO` 区块**。

### 2. 额度中枢 · 三大主视图
- **额度与诊断**
  - **三端总览 & 节奏**：对称展示 Antigravity / Codex / OpenCode 各窗口余量、燃尽比、耗尽预计时间（ETA）、三档节奏档位（`宽裕` / `踩线` / `过载`）与只读主力切换建议。
  - **托管 Antigravity 原版诊断**：按需懒启动并代理挂载 `chuanban-diag`，零改动保留原版界面、汇率与内置更新能力。
  - **Codex & OpenCode 诊断**：针对 Codex 会话与 OpenCode SQLite 的缓存丢弃（`cache_drop`）、上下文扩展、模型切换与压缩计费诊断。
- **重置监控**
  - 接入 `aihot.news` 双平台（Codex + Antigravity）结构化 API（支持 ETag 协商与离线快照回退），配合月度重置日历与 90 天间隔 KPI。
  - 叠加本机 Codex 会话日志启发式核验（`本机实测提前到账`，支持误报忽略）。
  - 单行 **手牌条**：管理个人 Codex 重置卡（新增、使用、临期提醒，持久化于本地 `reset-cards.json`）。
- **Token 统计**
  - **三端汇总**：总吞吐 Token、净增 Token、缓存命中率、26 周（182 天）活跃热力图，以及平台 / 模型 / 项目多维分布。
  - **托管 Antigravity 原版统计**：按需懒启动并代理挂载 `chuanban-token-analytics`。
  - **Codex & OpenCode 统计**：支持 `OpenCode Go`（订阅付费层）与 `OpenCode Zen`（免费用量层）自动分层统计及凭证脱敏。

---

## 架构亮点

- **零 CDP 纯本地只读**：直接读取本地 Codex JSONL 会话日志尾部与 OpenCode SQLite / CLI 状态，不侵入宿主内部运行态。
- **无侵入 `--standalone` 托管**：仅在打开对应视图或聚合三端数据时按需拉起外部 Chuanban Sidecar 子进程，主进程退出时自动清理，不修改上游插件任何文件。
- **SWR + LKG 离线韧性**：主接口采用 Stale-While-Revalidate 与 Last-Known-Good 磁盘快照，短时断网或代理切换期间依然秒开可用。
- **严格隐私与密钥边界**：仅监听 `127.0.0.1`，对跨站 `Origin` 实施白名单校验；API Key、会话标题敏感凭证与路径信息在响应及校验阶段全链路脱敏拦截。

---

## 环境要求与前置依赖

- **系统与宿主**：Windows + Antigravity（支持 Sidecar Web UI 与 `/global` / `/pane` 入口）
- **运行时**：Node.js（建议 v22+，支持内置 `node:sqlite` 与 `node:test`）
- **可选联动插件**：
  - `chuanban-antigravity-themes`（提供左下角原生 `QUOTA_BAR_PRO` 与用户 `custom.js` / `custom.css` 挂载点）
  - `chuanban-diag` 与 `chuanban-token-analytics`（安装于 `~/.gemini/config/plugins/` 时，额度中枢会自动托管其原版 Antigravity 视图；**无需保持其独立入口启用**）
- **数据源**：本地 Codex 会话目录（`~/.codex/sessions`）与 OpenCode 本地数据库/CLI（按需自动发现）

---

## 快速开始

### 1. 克隆仓库并运行全量测试

```bash
git clone https://github.com/JolieWu591/antigravity-quota-hub.git
cd antigravity-quota-hub
npm test
```

### 2. 部署到本机 Antigravity 并完成自检

```bash
# 幂等部署插件文件、静态资源，并在备份后注入左下角额度条
node install.mjs install

# 端到端校验 manifest、Sidecar 接口、前端资源与零密钥泄露
node install.mjs verify
```

### 3. 日常维护与安全卸载

```bash
# 查看部署状态、Sidecar 健康度与 Chuanban 共存状态
node install.mjs status

# 安全卸载：仅移除 EXTERNAL_QUOTA 注入块并将插件目录移入 Windows 回收站
node install.mjs uninstall
```

> **提示**：首次部署或更新 manifest / 图标后，请重载（Reload）或重启一次 Antigravity 窗口，使侧边栏的「额度中枢」入口与图标生效。

---

## 可选配置：OpenCode Go API Key

如需查询 **OpenCode Go** 实时 5 小时 / 周 / 月剩余额度，请在已安装插件的数据目录创建本地密钥文件（默认路径为 `~/.gemini/config/plugins/external-quota-bar/data/secrets.local.json`，已被 `.gitignore` 忽略）：

```json
{
  "opencodeGoApiKey": "your-opencode-go-api-key"
}
```

该密钥仅用于 Sidecar 本机服务端向官方 usage 接口发起只读查询，**绝不会**出现在 `/api/*` 响应、前端页面或日志中。

---

## 平滑隐藏重复的旧侧边栏入口

确认「额度中枢」内的 **Antigravity 原版诊断** 与 **Antigravity 原版统计** 数据显示正常后，可停用独立入口以避免侧边栏重复并节省后台常驻内存：

```bash
agy plugin disable chuanban-diag
agy plugin disable chuanban-token-analytics
```

> **注意**：请仅停用开关，**切勿删除** `~/.gemini/config/plugins/chuanban-diag` 与 `chuanban-token-analytics` 文件夹。保留目录后，「额度中枢」仍可按需懒启动它们，且上游插件仍可通过更新工具正常升级。

---

## 隐私与安全边界

- 全部诊断与统计计算均在本机完成，除主动请求官方/公开配额与重置日历接口外，不向任何第三方上传本地对话内容。
- 对话标题与错误原因在索引和缓存前均会清洗常见 Token（`Bearer`、`sk-*`、`ghp_*`、`oc_sk_*`、`AIza*` 等）与本机绝对路径。
- `install.mjs uninstall` 使用 Windows 回收站移除插件目录，并在修改 `custom.js` / `custom.css` 前后自动保存 `-pre` / `-post` 双备份。

---

## 致谢与协议

- 致谢 Chuanban 生态插件与主题体系（`chuanban-diag`、`chuanban-token-analytics`、`chuanban-antigravity-themes`）提供的原生 Antigravity 诊断标准、视觉规范与 `--standalone` 托管能力。
- 致谢 [aihot.news](https://aihot.news/) 提供的 Codex / Antigravity 重置日历结构化数据接口。
- 本项目基于 [MIT License](LICENSE) 开源。
