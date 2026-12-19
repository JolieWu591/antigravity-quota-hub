# Repository Engineering & UI Standards (`external-quota-bar` / 额度中枢)

## 1. Custom Tooltips (Antigravity Plugin UI Rule)
- **Never use native browser `title="..."` attributes** for visible user-facing tooltips in the sidebar floating bar or Quota Hub webviews (native OS white/black boxes clash with Antigravity themes).
- All user-facing tooltips MUST be styled as soft rounded, theme-adaptive CSS card tooltips matching `.diag-badge-tip` in `sidecar/ui/hub.css` (inheriting host background, border, foreground, and light elevation shadow).
- Always preserve accessibility semantics via `aria-label`.

## 2. Third-Party Zero-Invasion & Sibling Symmetry
- Never modify files belonging to `QUOTA_BAR_PRO`, `chuanban-diag`, or `chuanban-token-analytics` on disk.
- Mirror third-party sibling visual chrome 1:1:
  - Sidebar compact rows (`Codex` / `OpenCode`) mirror `#ag-sidebar-quota-btn[data-style="compact"]` and `#ag-sidebar-quota-wrap` geometry identically across rows (never narrow one row conditionally).
  - Peer single-platform headers (`#ag-ext-quota-tooltip .ag-ext-tt-title`, `#qh-diag-title`, `#qh-ta-title`, embed wrapper bars) stay text-only without vendor icons to match zero-invasion third-party views.
  - Shared 3-platform chrome (sidebar compact rows & `bar`/`ring` heads, Hub secondary subtabs, 3-platform overview cards/source badges, pricing drawer) uses the unified official vendor SVGs with optically balanced `viewBox`es (`Antigravity`: `2 2 36 36`, `Codex`: `4.5 4.5 31 31`, `OpenCode`: `2.5 2.5 19 19`).

## 3. Canonical Naming Taxonomy (3 Separate Layers)
- **Platform / Tool**: `Antigravity` · `Codex` · `OpenCode` (keep internal API/storage keys `agy`/`gpt`/`opc` backward-compatible).
- **Official Subscription Plan**: `Google AI Pro` · `ChatGPT Plus` / `ChatGPT Pro` · `OpenCode Go` / `OpenCode Zen` (never invent hybrid labels like `Codex Plus`).
- **Model**: Official display names (`Gemini 4 Neon`, `GPT-6.3 Astra`, `DeepSeek V4.1 Flash`).
