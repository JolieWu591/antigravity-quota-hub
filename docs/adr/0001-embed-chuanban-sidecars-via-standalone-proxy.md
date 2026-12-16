# 通过本地 Standalone 代理原样托管 Chuanban 侧边栏插件

为了将左上角原本分散的「额度与诊断」（`chuanban-diag`）、「Token 统计」（`chuanban-token-analytics`）与新增的 GPT/OPC 能力收拢为单一入口「额度中枢」，我们决定由本插件的 Sidecar 按需懒启动这两个外部插件原生自带的 `--standalone --port 0` 本地进程，并将其前端页面与 API 原样代理挂载到「额度中枢」的子路由下，仅通过极薄的 `preload.js` 桥接路由与宿主主题变量，绝不修改外部插件磁盘上的任何文件。数据验收与原版完全对齐后，再由用户停用那两个旧插件的独立开关（保留目录不卸载）。

## Considered Options

-   **重写 AGY 诊断与 Token 统计逻辑**：维护成本极高，且 Antigravity 模型枚举、Proto/SQLite 解析与计费规则更新频繁，极易与 Chuanban 脱节。
-   **直接动态** `import()` **外部插件内部模块**：虽然省去子进程，但强耦合上游内部函数签名，Chuanban 任意一次重构都可能导致主页面报错，且无法原样保留其 UI 与内置更新按钮。
-   **后台保活旧插件 + CSS 隐藏左上角入口**：依赖宿主 DOM 选择器，Antigravity 界面升级容易失效，且后台多常驻 2 个无按需管理的 Node 进程。

## Consequences

-   外部插件升级（无论是通过 Chuanban 主题升级器还是 `chuanban-diag` 内部更新按钮）后，本插件刷新即可自动生效，零侵入、零同步成本。
-   仅在用户点进原版 AGY 视图或拉取三端汇总数据时按需拉起对应 `--standalone` 子进程，并随主 Sidecar 退出一并清理，避免孤儿进程。
-   若 Antigravity Webview CSP 限制同源嵌套 `<iframe>`，则退化为在同源 Sidecar 页面内直接代理渲染并注入统一顶栏导航，仍保持外部插件原文件一字不改。
