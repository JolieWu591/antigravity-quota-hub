# Repository Engineering & UI Standards (`external-quota-bar` / 额度中枢)

## 1. Custom Tooltips (Antigravity Plugin UI Rule)
- **Never use native browser `title="..."` attributes** for visible user-facing tooltips in the sidebar floating bar or Quota Hub webviews (native OS white/black boxes clash with Antigravity themes).
- All user-facing tooltips MUST adopt the exact third-party `chuanban-token-analytics` `.cursor-tip` design tokens as the single source of truth:
  - Container: `max-width: 280px; padding: 8px 10px; border-radius: 8px; background: var(--*-card); color: var(--*-fg); border: 1px solid var(--*-border); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16); font-size: 11.5px; line-height: 1.45; white-space: normal; pointer-events: none;`
  - Structured inner typography: `.tt-title` (`font-weight: 600; color: var(--*-fg); margin-bottom: 2px;`), `.tt-formula` (`font-size: 11px; color: var(--*-primary); margin-bottom: 3px;`), `.tt-desc` (`font-size: 11px; color: var(--*-muted-fg);`).
  - Positioning stratification: Peer single-platform views (`Codex` / `OpenCode`) mirror third-party `.cursor-tip` positioning 1:1; enhanced views (`三端总览` / global pricing drawer) clamp & flip cleanly near the right viewport edge to prevent width squishing.
- Pure icon/action controls without rich tooltip copy keep `aria-label` only.

## 2. Third-Party Zero-Invasion & Sibling Symmetry
- Never modify files belonging to `QUOTA_BAR_PRO`, `chuanban-diag`, or `chuanban-token-analytics` on disk.
- Mirror third-party sibling visual chrome & layout logic 1:1:
  - Sidebar compact rows (`Codex` / `OpenCode`) mirror `#ag-sidebar-quota-btn[data-style="compact"]`, `#ag-sidebar-quota-wrap`, and `.ag-qb-compact-text` (`gap: 5px`, natural inline-flex flow) identically across rows, with equal vertical spacing across all drag slots (`data-ag-ext-slot`).
  - Peer single-platform headers (`#ag-ext-quota-tooltip .ag-ext-tt-title`, `#qh-diag-title`, `#qh-ta-title`, embed wrapper bars) stay text-only without vendor icons to match zero-invasion third-party views.
  - Shared 3-platform chrome (sidebar compact rows & `bar`/`ring` heads, Hub secondary subtabs, 3-platform overview cards/source badges, pricing drawer) uses the unified official vendor SVGs with optically balanced `viewBox`es (`Antigravity`: `2 2 36 36`, `Codex`: `4.5 4.5 31 31`, `OpenCode`: `2.5 2.5 19 19`).
  - Token Analytics native views (`三端总览` / `Codex` / `OpenCode`) match `chuanban-token-analytics` layout 1:1 (`#qh-ta-active-filters` under `.ta-topbar`, `点击行可联动筛选` right-aligned beside `按模型 | 按配额池`, KPI `?` hover tooltips, heatmap `.cursor-tip` without redundant bottom bar, model row pricing inside `.cursor-tip`).
  - DeepSeek off-peak/peak status badges appear ONLY in views that actually include DeepSeek (`三端总览`, `OpenCode`, global/DeepSeek pricing drawer views) — always hidden on single-platform `Codex` and non-DeepSeek pricing drilldowns.

## 3. Canonical Naming Taxonomy (3 Separate Layers)
- **Platform / Tool**: `Antigravity` · `Codex` · `OpenCode` (keep internal API/storage keys `agy`/`gpt`/`opc` backward-compatible).
- **Official Subscription Plan**: `Google AI Pro` · `ChatGPT Plus` / `ChatGPT Pro` · `OpenCode Go` / `OpenCode Zen` (never invent hybrid labels like `Codex Plus`).
- **Model**: Always sync live official display names from official public sources (`agy usage --json` / `agy models` / `models.dev`), e.g. `Gemini Neon`, `GPT-6.3 Astra`, `DeepSeek V4.1 Flash` (never rely on private chat history or stale hardcoded numbers).
- **Chinese UI Terminology (Singular Technical Nouns)**: Mirror third-party `chuanban-token-analytics` — use singular English technical nouns in Chinese copy (`Token`, `Step`, e.g., `今日 Step`, `今日 Token`, `7 天 Step`, `30 天 Token`), and plural only in English copy (`Today Steps`, `Today Tokens`).
- **Data-Driven Model Resolution**: Resolve model pricing and live official display names via generic live bidirectional catalog indexes (`models.dev` + local official CLI catalogs) instead of vendor-specific naming heuristics (e.g., hardcoded digit-stripping rules).
