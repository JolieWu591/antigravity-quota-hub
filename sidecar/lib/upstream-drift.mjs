/**
 * upstream-drift.mjs — Strictly read-only upstream fingerprint drift detection
 * for external-quota-bar.
 *
 * Watches the 3 local third-party plugins:
 *   - QUOTA_BAR_PRO + theme-patch quota skin
 *   - chuanban-diag (Antigravity native diagnostics)
 *   - chuanban-token-analytics (Antigravity native token analytics)
 *
 * Design invariants:
 *   - collectUpstreamSnapshot() / checkUpstreamDrift() NEVER write anything.
 *   - Only acceptUpstreamBaseline() writes (a single deterministic JSON file,
 *     atomically, and only when the plugins payload actually changed).
 *   - Snapshots store portable relative paths + hashes + compact semantic
 *     signatures only; never file bodies, absolute host paths, or secrets.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const UPSTREAM_DRIFT_SCHEMA_VERSION = 1;
export const QUOTA_BAR_PRO_START = '__AG_PLUGIN_QUOTA_BAR_PRO_START__';
export const QUOTA_BAR_PRO_END = '__AG_PLUGIN_QUOTA_BAR_PRO_END__';
export const DEFAULT_BASELINE_PATH = path.join(__dirname, 'upstream-baseline.json');

const MAX_REPORT_ITEMS = 12;
const QUOTA_SELECTOR_RE = /ag-sidebar-quota|ag-qb-|ag-quota-tooltip/i;
const QUOTA_THEME_VAR_DECL_RE = /^--(?:ag-qb-|ag-quota-)[a-zA-Z0-9_-]*\s*:/;

const ABSOLUTE_USER_PATH_RE = /[A-Za-z]:\\{1,2}Users\\{1,2}|\/Users\/|\/home\//;
const SECRET_RE = /\b(?:oc_sk_|sk-[a-zA-Z0-9._-]{16,}|Bearer\s+[a-zA-Z0-9._-]{16,})/i;
const UNSAFE_STATIC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SANITIZE_PATH_PATTERNS = [
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>]+/g,
  /\/(?:Users|home)\/[^\s"'`<>]+/g,
];
const SANITIZE_SECRET_PATTERNS = [
  { regex: /\boc_sk_[A-Za-z0-9._-]*/gi, replacement: '[REDACTED]' },
  { regex: /\bsk-[A-Za-z0-9._-]+/gi, replacement: '[REDACTED]' },
  { regex: /\bBearer\s+[A-Za-z0-9._-]+/gi, replacement: '[REDACTED]' },
];

/**
 * Redact absolute host/user paths and secret-like tokens from a string so
 * drift snapshots, CLI reports, prompts and HTTP output never leak them.
 */
export function sanitizeDriftString(value) {
  let out = String(value ?? '');
  for (const pattern of SANITIZE_PATH_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const { regex, replacement } of SANITIZE_SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

function sanitizeDriftValue(value) {
  if (typeof value === 'string') return sanitizeDriftString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDriftValue(item));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = sanitizeDriftValue(val);
    }
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Watched surface specifications                                      */
/* ------------------------------------------------------------------ */

export const UPSTREAM_PLUGIN_SPECS = Object.freeze({
  quota_bar_pro: {
    id: 'quota_bar_pro',
    displayName: 'QUOTA_BAR_PRO / 主题配额皮肤',
    surfaces: [
      {
        id: 'qbp_custom_js',
        kind: 'js',
        relativePath: 'theme-patch/user/custom.js#QUOTA_BAR_PRO',
        alignmentTargets: ['frontend/external-quota-bar.js'],
        alignmentAdvice:
          '核对左下角悬浮额度条紧凑行几何镜像、拖拽槽位/鬼影、悬停走廊与三槽详卡头部逻辑是否需要 1:1 同步。',
      },
      {
        id: 'qbp_custom_css',
        kind: 'css',
        relativePath: 'theme-patch/user/custom.css#QUOTA_BAR_PRO',
        alignmentTargets: ['frontend/external-quota-bar.css'],
        alignmentAdvice:
          '核对悬浮额度条紧凑/进度条/圆环样式、hover/fade 状态、警告色字重与详卡视觉令牌是否需要 1:1 对齐。',
      },
      {
        id: 'theme_css_quota_slice',
        kind: 'css',
        relativePath: 'theme-patch/core/theme.css#ag-qb',
        alignmentTargets: ['frontend/external-quota-bar.css', 'frontend/external-quota-bar.js'],
        alignmentAdvice:
          '核对 theme.css 上游主题皮肤对 .ag-qb-* / #ag-sidebar-quota-* 的最新覆盖规则（如 card-fade、窄屏断点、warn/crit 字重）并按需同步。',
      },
    ],
  },
  chuanban_diag: {
    id: 'chuanban_diag',
    displayName: 'chuanban-diag（Antigravity 原版诊断）',
    surfaces: [
      {
        id: 'diag_ui_html',
        kind: 'html',
        relativePath: 'chuanban-diag/sidecars/diag_server/ui/index.html',
        alignmentTargets: ['sidecar/ui/index.html', 'sidecar/ui/hub.js', 'sidecar/lib/embed-proxy.mjs'],
        alignmentAdvice: '核对「额度与诊断」单平台页头、顶栏控件、筛选项结构与静态资源白名单（EMBED_TARGETS.diag.staticAssets）是否需要同步。',
      },
      {
        id: 'diag_ui_css',
        kind: 'css',
        relativePath: 'chuanban-diag/sidecars/diag_server/ui/app.css',
        alignmentTargets: ['sidecar/ui/hub.css', 'sidecar/lib/embed-proxy.mjs'],
        alignmentAdvice: '核对诊断页顶栏几何、徽章样式、气泡与无痕托管 seam CSS 覆盖规则是否需要同步。',
      },
      {
        id: 'diag_ui_js',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/ui/app.js',
        alignmentTargets: ['sidecar/ui/hub.js', 'sidecar/lib/embed-proxy.mjs'],
        alignmentAdvice: '核对诊断前端交互、请求行思考强度格式与托管 preload 桥接逻辑。',
      },
      {
        id: 'diag_logic_js',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/ui/diag-logic.js',
        alignmentTargets: ['sidecar/ui/hub.js', 'sidecar/lib/hub-diag.mjs'],
        alignmentAdvice: '核对诊断展示逻辑与提示文案是否需要同步。',
      },
      {
        id: 'diag_server',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/server.mjs',
        alignmentTargets: ['sidecar/lib/embed-proxy.mjs', 'sidecar/server.mjs'],
        alignmentAdvice: '核对 EMBED_TARGETS.diag 的 apiRoutes 与 staticAssets 白名单，避免托管原版诊断页新路由被拦截。',
      },
      {
        id: 'diag_lib_diagnostics',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/lib/diagnostics.mjs',
        alignmentTargets: ['sidecar/lib/hub-diag.mjs'],
        alignmentAdvice: '核对缓存丢弃/压缩损耗等诊断判定规则是否需要同步到 Codex / OpenCode 原生诊断。',
      },
      {
        id: 'diag_lib_parser',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/lib/parser.mjs',
        alignmentTargets: ['sidecar/lib/hub-diag.mjs'],
        alignmentAdvice: '核对请求解析与模型/思考强度提取逻辑是否需要同步。',
      },
      {
        id: 'diag_lib_pricing',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/lib/pricing.mjs',
        alignmentTargets: ['sidecar/lib/pricing.mjs', 'sidecar/lib/hub-diag.mjs'],
        alignmentAdvice: '核对模型单价、缓存折算与汇率计算规则是否需要同步。',
      },
      {
        id: 'diag_lib_quota',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/lib/quota.mjs',
        alignmentTargets: ['sidecar/lib/hub-overview.mjs', 'sidecar/lib/hub-diag.mjs'],
        alignmentAdvice: '核对 Antigravity 配额池归一化、时间窗口与剩余额度字段映射是否需要同步。',
      },
      {
        id: 'diag_lib_quota_cli',
        kind: 'js',
        relativePath: 'chuanban-diag/sidecars/diag_server/lib/quota-cli.mjs',
        alignmentTargets: ['sidecar/lib/hub-overview.mjs', 'sidecar/lib/hub-diag.mjs'],
        alignmentAdvice: '核对 agy CLI 配额采集与字段解析逻辑是否需要同步。',
      },
    ],
  },
  chuanban_token_analytics: {
    id: 'chuanban_token_analytics',
    displayName: 'chuanban-token-analytics（Antigravity 原版统计）',
    surfaces: [
      {
        id: 'token_ui_html',
        kind: 'html',
        relativePath: 'chuanban-token-analytics/sidecars/token_analytics/index.html',
        alignmentTargets: ['sidecar/ui/index.html', 'sidecar/ui/hub.js', 'sidecar/lib/embed-proxy.mjs'],
        alignmentAdvice: '核对「Token 统计」三列控制栏、折叠实时配额条、筛选标签、热力图 DOM 结构与静态资源白名单（EMBED_TARGETS.token.staticAssets）是否需要同步。',
      },
      {
        id: 'token_ui_css',
        kind: 'css',
        relativePath: 'chuanban-token-analytics/sidecars/token_analytics/styles.css',
        alignmentTargets: ['sidecar/ui/hub.css', 'sidecar/lib/embed-proxy.mjs'],
        alignmentAdvice: '核对 .cursor-tip 悬浮气泡规范（.tt-title/.tt-formula/.tt-desc）、顶栏/配额条样式与托管防裁切样式。',
      },
      {
        id: 'token_ui_js',
        kind: 'js',
        relativePath: 'chuanban-token-analytics/sidecars/token_analytics/app.js',
        alignmentTargets: ['sidecar/ui/hub.js', 'sidecar/lib/embed-proxy.mjs'],
        alignmentAdvice: '核对 KPI/热力图悬浮提示、按需实时配额交互与模型/配额池联动筛选逻辑。',
      },
      {
        id: 'token_server',
        kind: 'js',
        relativePath: 'chuanban-token-analytics/sidecars/token_analytics/main.mjs',
        alignmentTargets: ['sidecar/lib/embed-proxy.mjs', 'sidecar/server.mjs'],
        alignmentAdvice: '核对 EMBED_TARGETS.token 的 apiRoutes 与 staticAssets 白名单，确保托管原版统计页新接口放行。',
      },
      {
        id: 'token_sqlite_reader',
        kind: 'js',
        relativePath: 'chuanban-token-analytics/sidecars/token_analytics/sqlite_reader.mjs',
        alignmentTargets: ['sidecar/lib/token-analytics.mjs', 'sidecar/lib/pricing.mjs'],
        alignmentAdvice: '核对模型/思考强度归并、配额池统计与去重聚合逻辑是否需要同步。',
      },
      {
        id: 'token_quota_cli',
        kind: 'js',
        relativePath: 'chuanban-token-analytics/sidecars/token_analytics/quota_cli.mjs',
        alignmentTargets: ['sidecar/lib/hub-overview.mjs', 'sidecar/lib/token-analytics.mjs'],
        alignmentAdvice: '核对实时配额 CLI 探测与字段结构是否需要同步。',
      },
    ],
  },
});

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function uniqueSorted(items) {
  return Array.from(new Set(items.map((item) => String(item)))).sort();
}

function normalizeLineEndings(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

function normalizeMarkedText(text) {
  return normalizeLineEndings(text).trim();
}

function normalizeWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function safeReadText(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readJsonFile(filePath) {
  const text = safeReadText(filePath);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonVersion(filePath) {
  const parsed = readJsonFile(filePath);
  if (!parsed) return null;
  const raw = parsed.version;
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  return text ? text : null;
}

function extractMarkedBlock(text, startMarker, endMarker) {
  if (typeof text !== 'string' || !startMarker || !endMarker) return null;
  const startIdx = text.indexOf(startMarker);
  if (startIdx < 0) return null;
  const endIdx = text.indexOf(endMarker, startIdx + startMarker.length);
  if (endIdx < 0) return null;
  return text.slice(startIdx, endIdx + endMarker.length);
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (UNSAFE_STATIC_KEYS.has(key)) continue;
      out[key] = sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

function resolveNow(nowFn) {
  const raw = typeof nowFn === 'function' ? nowFn() : new Date();
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw).toISOString();
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ */
/* CSS scanning helpers                                                */
/* ------------------------------------------------------------------ */

function skipString(text, startIdx) {
  const quote = text[startIdx];
  let i = startIdx + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function stripCssComments(cssText) {
  const s = String(cssText ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' ';
      i = end + 2;
    } else if (ch === '"' || ch === "'") {
      const next = skipString(s, i);
      out += s.slice(i, next);
      i = next;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function findBlockEnd(text, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Scan a CSS source into top-level blocks and invoke onBlock(prelude, body).
 * At-rule statements ending with ';' and stray tokens are skipped.
 */
function forEachCssBlock(css, onBlock) {
  const text = String(css ?? '');
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s;}]/.test(text[i])) i += 1;
    if (i >= text.length) break;
    const start = i;
    let j = i;
    let paren = 0;
    let bracket = 0;
    let found = null;
    while (j < text.length) {
      const ch = text[j];
      if (ch === '"' || ch === "'") {
        j = skipString(text, j);
        continue;
      }
      if (ch === '(') paren += 1;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '[') bracket += 1;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      else if (paren === 0 && bracket === 0) {
        if (ch === '{' || ch === ';' || ch === '}') {
          found = ch;
          break;
        }
      }
      j += 1;
    }
    if (found === null) break;
    if (found !== '{') {
      i = j + 1;
      continue;
    }
    const close = findBlockEnd(text, j);
    if (close < 0) break;
    const prelude = text.slice(start, j).trim();
    const body = text.slice(j + 1, close);
    if (prelude) onBlock(prelude, body);
    i = close + 1;
  }
}

function splitTopLevelCommas(text) {
  const parts = [];
  let current = '';
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const next = skipString(text, i);
      current += text.slice(i, next);
      i = next - 1;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    if (ch === ',' && paren === 0 && bracket === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function normalizeSelectorList(prelude) {
  return splitTopLevelCommas(prelude)
    .map((part) => normalizeWhitespace(part))
    .filter(Boolean)
    .join(', ');
}

function normalizeCssBodyLines(body) {
  return normalizeLineEndings(stripCssComments(body))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function indentLines(lines, prefix) {
  return lines.map((line) => prefix + line);
}

const WRAPPING_AT_RULES_RE = /^@(?:media|supports)\b/i;
const KEYFRAME_TOKEN_RE = /^(?:from|to|\d+(?:\.\d+)?%)$/i;

function splitCssDeclarations(body) {
  const text = normalizeLineEndings(body);
  const decls = [];
  let current = '';
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const next = skipString(text, i);
      current += text.slice(i, next);
      i = next - 1;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    if (ch === ';' && paren === 0 && bracket === 0) {
      decls.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  decls.push(current);
  return decls;
}

function extractQuotaThemeVarDecls(body) {
  const out = [];
  for (const rawDecl of splitCssDeclarations(body)) {
    const decl = normalizeWhitespace(rawDecl);
    if (!decl) continue;
    if (!QUOTA_THEME_VAR_DECL_RE.test(decl)) continue;
    out.push(`${decl};`);
  }
  return out;
}

function collectQuotaThemeRules(css, out, depth) {
  if (depth > 8) return;
  forEachCssBlock(css, (prelude, body) => {
    const normalizedPrelude = normalizeWhitespace(prelude);
    if (WRAPPING_AT_RULES_RE.test(normalizedPrelude)) {
      const inner = [];
      collectQuotaThemeRules(body, inner, depth + 1);
      if (inner.length > 0) {
        out.push(`${normalizedPrelude} {\n${indentLines(inner.join('\n').split('\n'), '  ').join('\n')}\n}`);
      }
      return;
    }
    if (normalizedPrelude.startsWith('@')) return;
    const selector = normalizeSelectorList(normalizedPrelude);
    if (!selector) return;
    if (QUOTA_SELECTOR_RE.test(normalizedPrelude)) {
      const bodyLines = normalizeCssBodyLines(body);
      if (bodyLines.length === 0) {
        out.push(`${selector} {}`);
      } else {
        out.push(`${selector} {\n${indentLines(bodyLines, '  ').join('\n')}\n}`);
      }
      return;
    }
    // Non-quota selectors (e.g. :root / [data-theme]) contribute ONLY their
    // --ag-qb-* / --ag-quota-* custom property declarations; unrelated theme
    // variables (--chat-bg, --wallpaper-*) are discarded.
    const quotaVarDecls = extractQuotaThemeVarDecls(body);
    if (quotaVarDecls.length === 0) return;
    out.push(`${selector} {\n${indentLines(quotaVarDecls, '  ').join('\n')}\n}`);
  });
}

/**
 * Extract ONLY the CSS rules from theme.css whose selector prelude references
 * ag-sidebar-quota / ag-qb- / ag-quota-tooltip, plus --ag-qb-* / --ag-quota-*
 * custom property declarations from any selector block (e.g. :root), preserving
 * @media / @supports wrappers. Comments are stripped and formatting is
 * normalized so unrelated rules/variables never leak in.
 */
export function extractQuotaBarThemeRules(cssText) {
  const stripped = stripCssComments(cssText);
  const rules = [];
  collectQuotaThemeRules(stripped, rules, 0);
  return rules.join('\n').trim();
}

function collectCssSelectors(css, set, depth) {
  if (depth > 8) return;
  forEachCssBlock(css, (prelude, body) => {
    const normalizedPrelude = normalizeWhitespace(prelude);
    if (normalizedPrelude.startsWith('@')) {
      if (/^@(?:media|supports|layer|container|document)\b/i.test(normalizedPrelude)) {
        collectCssSelectors(body, set, depth + 1);
      }
      return;
    }
    for (const part of splitTopLevelCommas(normalizedPrelude)) {
      const selector = normalizeWhitespace(part);
      if (!selector) continue;
      if (KEYFRAME_TOKEN_RE.test(selector)) continue;
      set.add(selector);
    }
  });
}

/**
 * Compact semantic CSS signature: sorted unique selectors + custom properties.
 */
export function extractCssSignature(cssText) {
  const stripped = stripCssComments(cssText);
  const selectorSet = new Set();
  collectCssSelectors(stripped, selectorSet, 0);
  const cssVarSet = new Set();
  for (const match of stripped.matchAll(/--[a-zA-Z0-9_-]+/g)) {
    cssVarSet.add(match[0]);
  }
  return {
    selectors: Array.from(selectorSet).sort(),
    cssVars: Array.from(cssVarSet).sort(),
  };
}

/**
 * Compact semantic HTML signature: ids, data-* attribute names, local assets.
 */
export function extractHtmlSignature(htmlText) {
  const stripped = String(htmlText ?? '').replace(/<!--[\s\S]*?-->/g, ' ');
  const ids = new Set();
  const dataAttrs = new Set();
  const assets = new Set();

  const idRe = /(?:^|[\s<])id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of stripped.matchAll(idRe)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (value) ids.add(value);
  }

  for (const match of stripped.matchAll(/\bdata-[a-zA-Z0-9_-]+/g)) {
    dataAttrs.add(match[0]);
  }

  const tagRe = /<(link|script|img)\b[^>]*>/gi;
  for (const tagMatch of stripped.matchAll(tagRe)) {
    const tagName = tagMatch[1].toLowerCase();
    const tagText = tagMatch[0];
    const attrName = tagName === 'link' ? 'href' : 'src';
    const attrRe = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
    const attrMatch = tagText.match(attrRe);
    if (!attrMatch) continue;
    let value = (attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '').trim();
    if (!value) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) continue;
    // Strip query strings / hashes so cache-busters or tokens never leak in.
    value = value.replace(/[?#][\s\S]*$/, '').trim();
    if (!value) continue;
    assets.add(value);
  }

  return {
    ids: Array.from(ids).sort(),
    dataAttrs: Array.from(dataAttrs).sort(),
    assets: Array.from(assets).sort(),
  };
}

/**
 * Compact semantic JS signature: api routes, exported symbols, DOM hooks.
 */
export function extractJsSignature(jsText) {
  const text = String(jsText ?? '');
  const apiRoutes = new Set();
  const exportsSet = new Set();
  const domHooks = new Set();

  for (const match of text.matchAll(/\/api\/[a-zA-Z0-9/_-]+/g)) {
    apiRoutes.add(match[0]);
  }
  for (const match of text.matchAll(/\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
    exportsSet.add(match[1]);
  }
  for (const match of text.matchAll(/\bexport\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) {
    exportsSet.add(match[1]);
  }
  for (const match of text.matchAll(
    /(?<![a-zA-Z0-9_-])(#?(?:ag-sidebar-quota|ag-qb-|ag-quota-tooltip|diag-|ta-|cursor-tip)[a-zA-Z0-9_-]*)/g,
  )) {
    domHooks.add(match[0]);
  }

  return {
    apiRoutes: Array.from(apiRoutes).sort(),
    exports: Array.from(exportsSet).sort(),
    domHooks: Array.from(domHooks).sort(),
  };
}

/* ------------------------------------------------------------------ */
/* Snapshot collection (strictly read-only)                            */
/* ------------------------------------------------------------------ */

function resolveEnv(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const geminiDir = options.geminiDir || path.join(homeDir, '.gemini');
  const pluginsRoot = options.pluginsRoot || path.join(geminiDir, 'config', 'plugins');
  const themePatchDir = options.themePatchDir || path.join(geminiDir, 'antigravity', 'theme-patch');
  const themeUserDir = options.themeUserDir || path.join(themePatchDir, 'user');
  return { homeDir, geminiDir, pluginsRoot, themePatchDir, themeUserDir };
}

function buildSurfaceEntry(spec, normalizedText) {
  const text = normalizeLineEndings(normalizedText);
  let signature = null;
  if (spec.kind === 'css') signature = extractCssSignature(text);
  else if (spec.kind === 'html') signature = extractHtmlSignature(text);
  else if (spec.kind === 'js') signature = extractJsSignature(text);
  return {
    id: spec.id,
    kind: spec.kind,
    relativePath: spec.relativePath,
    present: true,
    hash: sha256Hex(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    signature,
  };
}

function buildMissingSurfaceEntry(spec) {
  return {
    id: spec.id,
    kind: spec.kind,
    relativePath: spec.relativePath,
    present: false,
    hash: null,
    bytes: 0,
    signature: null,
  };
}

function extractQuotaBarMarkedBody(text) {
  const block = extractMarkedBlock(text, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END);
  if (block === null) return null;
  let body = block.slice(QUOTA_BAR_PRO_START.length, block.length - QUOTA_BAR_PRO_END.length);
  // Real markers sit inside /* ... */ comments; slicing from token to token
  // leaves dangling comment delimiters at the edges — strip them cleanly.
  body = body.replace(/^\s*\*\/\s*/, '').replace(/\s*\/\*\s*$/, '');
  return normalizeMarkedText(body);
}

function readMarkedSurface(spec, filePath) {
  const raw = safeReadText(filePath);
  if (raw === null) return buildMissingSurfaceEntry(spec);
  const body = extractQuotaBarMarkedBody(raw);
  if (body === null) return buildMissingSurfaceEntry(spec);
  return buildSurfaceEntry(spec, body);
}

function readThemeQuotaSliceSurface(spec, filePath) {
  const raw = safeReadText(filePath);
  if (raw === null) return buildMissingSurfaceEntry(spec);
  const rules = extractQuotaBarThemeRules(raw);
  if (!rules.trim()) return buildMissingSurfaceEntry(spec);
  return buildSurfaceEntry(spec, rules);
}

function readFullFileSurface(spec, filePath) {
  const raw = safeReadText(filePath);
  if (raw === null) return buildMissingSurfaceEntry(spec);
  return buildSurfaceEntry(spec, raw);
}

function collectQuotaBarPro(options) {
  const spec = UPSTREAM_PLUGIN_SPECS.quota_bar_pro;
  const { env } = options;
  const customJsPath = path.join(env.themeUserDir, 'custom.js');
  const customCssPath = path.join(env.themeUserDir, 'custom.css');
  const themeCssPath = path.join(env.themePatchDir, 'core', 'theme.css');
  const manifestPath = path.join(env.themePatchDir, 'core', 'manifest.json');
  const themesPluginPath = path.join(env.pluginsRoot, 'chuanban-antigravity-themes', 'plugin.json');

  const customJsText = safeReadText(customJsPath);
  const customCssText = safeReadText(customCssPath);
  const manifestVersion = readJsonVersion(manifestPath);
  const themesPluginVersion = readJsonVersion(themesPluginPath);
  const version = manifestVersion ?? themesPluginVersion ?? null;

  const installed =
    (customJsText !== null && extractMarkedBlock(customJsText, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END) !== null) ||
    (customCssText !== null && extractMarkedBlock(customCssText, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END) !== null) ||
    fileExists(themeCssPath) ||
    fileExists(manifestPath);

  const [customJsSpec, customCssSpec, themeSliceSpec] = spec.surfaces;
  const surfaces = {
    [customJsSpec.id]: readMarkedSurface(customJsSpec, customJsPath),
    [customCssSpec.id]: readMarkedSurface(customCssSpec, customCssPath),
    [themeSliceSpec.id]: readThemeQuotaSliceSurface(themeSliceSpec, themeCssPath),
  };

  return {
    id: spec.id,
    displayName: spec.displayName,
    installed,
    version,
    themesPluginVersion,
    surfaces,
  };
}

function collectSimplePlugin(pluginId, options, pluginFolder, entryFiles) {
  const spec = UPSTREAM_PLUGIN_SPECS[pluginId];
  const { env } = options;
  const pluginRoot = path.join(env.pluginsRoot, pluginFolder);
  const pluginJsonPath = path.join(pluginRoot, 'plugin.json');
  const version = readJsonVersion(pluginJsonPath);
  const installed =
    fileExists(pluginJsonPath) || entryFiles.some((rel) => fileExists(path.join(pluginRoot, ...rel)));
  const surfaces = {};
  for (const surfaceSpec of spec.surfaces) {
    const relAfterPlugin = surfaceSpec.relativePath.slice(pluginFolder.length + 1);
    const filePath = path.join(pluginRoot, ...relAfterPlugin.split('/'));
    surfaces[surfaceSpec.id] = readFullFileSurface(surfaceSpec, filePath);
  }
  return {
    id: spec.id,
    displayName: spec.displayName,
    installed,
    version,
    surfaces,
  };
}

/**
 * Collect a strictly read-only fingerprint snapshot of the 3 upstream plugins.
 * Never creates, modifies, or deletes any file or directory.
 */
export function collectUpstreamSnapshot(options = {}) {
  const env = resolveEnv(options);
  const ctx = { env };
  const quotaBarPro = collectQuotaBarPro(ctx);

  const diag = collectSimplePlugin('chuanban_diag', ctx, 'chuanban-diag', [
    ['sidecars', 'diag_server', 'server.mjs'],
  ]);
  diag.displayName = 'chuanban-diag（Antigravity 原版诊断）';

  const token = collectSimplePlugin('chuanban_token_analytics', ctx, 'chuanban-token-analytics', [
    ['sidecars', 'token_analytics', 'main.mjs'],
  ]);
  token.displayName = 'chuanban-token-analytics（Antigravity 原版统计）';

  return {
    schemaVersion: UPSTREAM_DRIFT_SCHEMA_VERSION,
    plugins: {
      quota_bar_pro: quotaBarPro,
      chuanban_diag: diag,
      chuanban_token_analytics: token,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Drift comparison                                                    */
/* ------------------------------------------------------------------ */

const SIGNATURE_FIELD_LABELS = Object.freeze({
  selectors: '选择器',
  cssVars: 'CSS 变量',
  ids: 'ID',
  dataAttrs: 'data 属性',
  assets: '静态资源',
  apiRoutes: 'API 路由',
  exports: '导出符号',
  domHooks: 'DOM 钩子',
});

function capitalizeField(field) {
  return field.charAt(0).toUpperCase() + field.slice(1);
}

function getSurfaceFromPlugin(plugin, surfaceId) {
  if (!isPlainObject(plugin) || !plugin.surfaces) return null;
  if (Array.isArray(plugin.surfaces)) {
    const hit = plugin.surfaces.find((entry) => isPlainObject(entry) && entry.id === surfaceId);
    return hit || null;
  }
  const surf = plugin.surfaces[surfaceId];
  return isPlainObject(surf) ? surf : null;
}

function diffSignatures(beforeSig, afterSig) {
  const before = isPlainObject(beforeSig) ? beforeSig : {};
  const after = isPlainObject(afterSig) ? afterSig : {};
  const fields = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  const signatureChanges = [];
  const convenience = {};
  for (const field of fields) {
    const beforeArr = Array.isArray(before[field]) ? before[field].map(String) : [];
    const afterArr = Array.isArray(after[field]) ? after[field].map(String) : [];
    const beforeSet = new Set(beforeArr);
    const afterSet = new Set(afterArr);
    const added = uniqueSorted(afterArr.filter((item) => !beforeSet.has(item)));
    const removed = uniqueSorted(beforeArr.filter((item) => !afterSet.has(item)));
    if (added.length === 0 && removed.length === 0) continue;
    const cap = capitalizeField(field);
    convenience[`added${cap}`] = added;
    convenience[`removed${cap}`] = removed;
    signatureChanges.push({ field, added, removed });
  }
  return { signatureChanges, ...convenience };
}

function normalizeVersion(version) {
  return version === null || version === undefined ? '' : String(version).trim();
}

function buildPluginComparison(spec, baselinePlugin, currentPlugin) {
  const installed = Boolean(currentPlugin && currentPlugin.installed);
  const versionBefore = baselinePlugin && baselinePlugin.version !== undefined ? baselinePlugin.version : null;
  const versionAfter = currentPlugin && currentPlugin.version !== undefined ? currentPlugin.version : null;

  if (!installed) {
    return {
      id: spec.id,
      displayName: spec.displayName,
      installed: false,
      status: 'not_installed',
      versionBefore,
      versionAfter: null,
      versionChanged: false,
      changedSurfaces: [],
      alignmentPlan: [],
      surfaces: {},
    };
  }

  const versionChanged = normalizeVersion(versionBefore) !== normalizeVersion(versionAfter);
  const changedSurfaces = [];
  const surfaceResults = {};
  const planMap = new Map();

  for (const surfaceSpec of spec.surfaces) {
    const baseSurf = getSurfaceFromPlugin(baselinePlugin, surfaceSpec.id);
    const curSurf = getSurfaceFromPlugin(currentPlugin, surfaceSpec.id);
    const beforePresent = Boolean(baseSurf && baseSurf.present);
    const afterPresent = Boolean(curSurf && curSurf.present);
    const beforeHash = beforePresent && baseSurf.hash ? baseSurf.hash : null;
    const afterHash = afterPresent && curSurf.hash ? curSurf.hash : null;
    const presentChanged = beforePresent !== afterPresent;
    const hashChanged = beforePresent && afterPresent && beforeHash !== afterHash;
    const changed = presentChanged || hashChanged;

    let diff = { signatureChanges: [] };
    if (changed) {
      const beforeSig = beforePresent && isPlainObject(baseSurf.signature) ? baseSurf.signature : null;
      const afterSig = afterPresent && isPlainObject(curSurf.signature) ? curSurf.signature : null;
      diff = diffSignatures(beforeSig, afterSig);
    }

    const surfaceResult = {
      id: surfaceSpec.id,
      kind: surfaceSpec.kind,
      relativePath: surfaceSpec.relativePath,
      presentBefore: beforePresent,
      presentAfter: afterPresent,
      hashBefore: beforeHash,
      hashAfter: afterHash,
      presentChanged,
      hashChanged,
      changed,
      signatureChanges: diff.signatureChanges,
    };
    for (const [key, value] of Object.entries(diff)) {
      if (key !== 'signatureChanges') surfaceResult[key] = value;
    }
    surfaceResults[surfaceSpec.id] = surfaceResult;

    if (changed) {
      changedSurfaces.push(surfaceResult);
      for (const targetFile of surfaceSpec.alignmentTargets || []) {
        if (!planMap.has(targetFile)) {
          planMap.set(targetFile, { targetFile, reasons: [], advices: [] });
        }
        const planEntry = planMap.get(targetFile);
        if (!planEntry.reasons.includes(surfaceSpec.relativePath)) {
          planEntry.reasons.push(surfaceSpec.relativePath);
        }
        if (surfaceSpec.alignmentAdvice && !planEntry.advices.includes(surfaceSpec.alignmentAdvice)) {
          planEntry.advices.push(surfaceSpec.alignmentAdvice);
        }
      }
    }
  }

  const alignmentPlan = Array.from(planMap.values());
  const status = versionChanged || changedSurfaces.length > 0 ? 'drifted' : 'clean';

  return {
    id: spec.id,
    displayName: spec.displayName,
    installed: true,
    status,
    versionBefore,
    versionAfter,
    versionChanged,
    ...(spec.id === 'quota_bar_pro'
      ? { themesPluginVersion: currentPlugin.themesPluginVersion ?? null }
      : {}),
    changedSurfaces,
    alignmentPlan,
    surfaces: surfaceResults,
  };
}

function buildPluginListing(spec, currentPlugin) {
  const installed = Boolean(currentPlugin && currentPlugin.installed);
  const surfaces = {};
  if (currentPlugin && isPlainObject(currentPlugin.surfaces)) {
    for (const surfaceId of Object.keys(currentPlugin.surfaces)) {
      const surf = currentPlugin.surfaces[surfaceId];
      if (!isPlainObject(surf)) continue;
      surfaces[surfaceId] = {
        id: surf.id,
        kind: surf.kind,
        relativePath: surf.relativePath,
        present: Boolean(surf.present),
        hash: surf.present ? surf.hash : null,
        bytes: surf.bytes ?? 0,
      };
    }
  }
  return {
    id: spec.id,
    displayName: spec.displayName,
    installed,
    status: installed ? 'no_baseline' : 'not_installed',
    versionBefore: null,
    versionAfter: installed ? (currentPlugin.version ?? null) : null,
    versionChanged: false,
    ...(spec.id === 'quota_bar_pro'
      ? { themesPluginVersion: installed ? (currentPlugin.themesPluginVersion ?? null) : null }
      : {}),
    changedSurfaces: [],
    alignmentPlan: [],
    surfaces,
  };
}

function buildSummary(plugins) {
  const list = Object.values(plugins);
  let installedCount = 0;
  let cleanCount = 0;
  let driftedCount = 0;
  let notInstalledCount = 0;
  for (const plugin of list) {
    if (!plugin.installed) {
      notInstalledCount += 1;
      continue;
    }
    installedCount += 1;
    if (plugin.status === 'drifted') driftedCount += 1;
    else if (plugin.status === 'clean') cleanCount += 1;
  }
  return {
    totalPlugins: list.length,
    installedCount,
    cleanCount,
    driftedCount,
    notInstalledCount,
  };
}

/**
 * Compare a saved baseline snapshot against a freshly collected current snapshot.
 */
export function compareUpstreamDrift(baseline, current, { nowFn } = {}) {
  const checkedAt = resolveNow(nowFn);
  const currentPlugins = isPlainObject(current) && isPlainObject(current.plugins) ? current.plugins : {};
  const hasBaseline = isPlainObject(baseline) && isPlainObject(baseline.plugins);

  if (!hasBaseline) {
    const plugins = {};
    for (const spec of Object.values(UPSTREAM_PLUGIN_SPECS)) {
      plugins[spec.id] = buildPluginListing(spec, currentPlugins[spec.id]);
    }
    return sanitizeDriftValue({
      ok: true,
      readOnly: true,
      schemaVersion: UPSTREAM_DRIFT_SCHEMA_VERSION,
      status: 'no_baseline',
      baselineUpdatedAt: null,
      checkedAt,
      summary: buildSummary(plugins),
      plugins,
    });
  }

  const plugins = {};
  for (const spec of Object.values(UPSTREAM_PLUGIN_SPECS)) {
    const baselinePlugin = isPlainObject(baseline.plugins[spec.id]) ? baseline.plugins[spec.id] : null;
    const currentPlugin = isPlainObject(currentPlugins[spec.id]) ? currentPlugins[spec.id] : null;
    plugins[spec.id] = buildPluginComparison(spec, baselinePlugin, currentPlugin);
  }
  const summary = buildSummary(plugins);
  return sanitizeDriftValue({
    ok: true,
    readOnly: true,
    schemaVersion: UPSTREAM_DRIFT_SCHEMA_VERSION,
    status: summary.driftedCount > 0 ? 'drifted' : 'clean',
    baselineUpdatedAt: baseline.updatedAt ?? null,
    checkedAt,
    summary,
    plugins,
  });
}

/* ------------------------------------------------------------------ */
/* Report + prompt formatting                                          */
/* ------------------------------------------------------------------ */

function formatVersion(version) {
  const text = normalizeVersion(version);
  return text ? `v${text}` : '未知版本';
}

function formatItems(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length <= MAX_REPORT_ITEMS) return list.join(', ');
  return `${list.slice(0, MAX_REPORT_ITEMS).join(', ')} … 共 ${list.length} 项`;
}

function formatSurfaceDiff(surface) {
  const lines = [];
  if (surface.presentChanged) {
    lines.push(surface.presentAfter ? '      + 表面新增' : '      - 表面已移除');
    return lines;
  }
  const changes = Array.isArray(surface.signatureChanges) ? surface.signatureChanges : [];
  for (const change of changes) {
    const label = SIGNATURE_FIELD_LABELS[change.field] || change.field;
    if (Array.isArray(change.added) && change.added.length > 0) {
      lines.push(`      + 新增${label}：${formatItems(change.added)}`);
    }
    if (Array.isArray(change.removed) && change.removed.length > 0) {
      lines.push(`      - 移除${label}：${formatItems(change.removed)}`);
    }
  }
  if (lines.length === 0) {
    lines.push('      ~ 内容哈希变化（选择器/变量等语义签名未变，可能是样式值或实现细节变化）');
  }
  return lines;
}

function formatDriftedPlugin(plugin) {
  const lines = [];
  lines.push(`【${plugin.displayName}】${plugin.id}`);
  if (plugin.versionChanged) {
    lines.push(`  版本变化：${formatVersion(plugin.versionBefore)} → ${formatVersion(plugin.versionAfter)}`);
  } else {
    lines.push(`  版本未变（${formatVersion(plugin.versionBefore)}），局部内容变化`);
  }

  lines.push('  第三方改了哪里：');
  const changedSurfaces = Array.isArray(plugin.changedSurfaces) ? plugin.changedSurfaces : [];
  if (changedSurfaces.length === 0) {
    lines.push('    - 仅版本号变化，受监控表面内容指纹未变');
  } else {
    for (const surface of changedSurfaces) {
      lines.push(`    - ${surface.relativePath}`);
      for (const diffLine of formatSurfaceDiff(surface)) lines.push(diffLine);
    }
  }

  const plan = Array.isArray(plugin.alignmentPlan) ? plugin.alignmentPlan : [];
  if (plan.length > 0) {
    lines.push('  自有插件若要对齐，建议检查 / 修改哪里：');
    for (const entry of plan) {
      lines.push(`    - ${entry.targetFile}`);
      if (Array.isArray(entry.reasons) && entry.reasons.length > 0) {
        lines.push(`      涉及上游：${entry.reasons.join('；')}`);
      }
      for (const advice of entry.advices || []) {
        lines.push(`      建议：${advice}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Render a concise, human-readable Chinese drift report.
 */
export function formatDriftReport(result) {
  if (!isPlainObject(result)) return '上游变化检测未返回有效结果；本次检查严格只读，未修改任何文件。';
  if (result.status === 'clean') {
    const installed = result.summary?.installedCount ?? 0;
    return `上游第三方插件与基准指纹一致（已安装 ${installed} 个，全部匹配）；本次检查严格只读，未修改任何文件。`;
  }
  if (result.status === 'no_baseline') {
    return '尚未建立上游基准指纹；请在上游对齐完成后运行 node install.mjs drift --accept-baseline 保存基准（本次检查严格只读，未修改任何文件）。';
  }
  if (result.status !== 'drifted') {
    return sanitizeDriftString(
      `上游变化检测状态：${String(result.status ?? 'unknown')}（严格只读，未修改任何文件）。`,
    );
  }

  const plugins = isPlainObject(result.plugins) ? result.plugins : {};
  const drifted = Object.values(plugins).filter((plugin) => plugin && plugin.status === 'drifted');
  const lines = [
    `检测到上游第三方插件变化（${drifted.map((p) => p.id).join('、')}）；本次检测严格只读，未修改任何文件：`,
  ];
  for (const plugin of drifted) {
    lines.push('');
    lines.push(formatDriftedPlugin(plugin));
  }
  lines.push('');
  lines.push('只读提示：本次检测未修改任何文件，也未改动第三方插件；确认对齐后请手动运行：node install.mjs drift --accept-baseline');
  return sanitizeDriftString(lines.join('\n'));
}

/**
 * Build a paste-ready Chinese prompt for an AI assistant when drift is detected.
 */
export function buildAlignmentPrompt(result) {
  if (!isPlainObject(result) || result.status !== 'drifted') return '';
  const report = formatDriftReport(result);
  return sanitizeDriftString(
    [
      '以下是上游第三方插件变化检测报告：',
      '',
      report,
      '',
      '请先逐项帮我核对上面哪些上游改动需要同步到 external-quota-bar、给出具体修改方案等我确认后再动手，绝不要未经我同意直接改代码或更新基准指纹。',
    ].join('\n'),
  );
}

/* ------------------------------------------------------------------ */
/* Public check + baseline acceptance                                  */
/* ------------------------------------------------------------------ */

function readBaselineFile(baselinePath) {
  const text = safeReadText(baselinePath);
  if (text === null) return { baseline: null, raw: null };
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed) || !isPlainObject(parsed.plugins)) {
      return { baseline: null, raw: text };
    }
    return { baseline: parsed, raw: text };
  } catch {
    return { baseline: null, raw: text };
  }
}

/**
 * Run a strictly read-only drift check against the local baseline file.
 * NEVER creates or writes any file or directory.
 */
export function checkUpstreamDrift(options = {}) {
  const baselinePath = options.baselinePath || DEFAULT_BASELINE_PATH;
  const { baseline } = readBaselineFile(baselinePath);
  const current = collectUpstreamSnapshot(options);
  const result = sanitizeDriftValue(compareUpstreamDrift(baseline, current, { nowFn: options.nowFn }));
  const reportText = sanitizeDriftString(formatDriftReport(result));
  const copyPrompt = sanitizeDriftString(buildAlignmentPrompt(result));
  return {
    ...result,
    baselinePath,
    reportText,
    copyPrompt,
  };
}

function snapshotSummary(snapshot) {
  const plugins = isPlainObject(snapshot?.plugins) ? Object.values(snapshot.plugins) : [];
  const installedCount = plugins.filter((plugin) => plugin && plugin.installed).length;
  return {
    totalPlugins: plugins.length,
    installedCount,
    cleanCount: installedCount,
    driftedCount: 0,
    notInstalledCount: plugins.length - installedCount,
  };
}

function normalizePathForContainment(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveCanonicalRealPath(targetPath) {
  const resolved = path.resolve(String(targetPath));
  const realpathFn = fs.realpathSync?.native || fs.realpathSync;
  const suffix = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathFn(cursor);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isPathWithinDir(parentDir, targetPath) {
  if (typeof parentDir !== 'string' || !parentDir) return false;
  const parent = normalizePathForContainment(parentDir);
  const target = normalizePathForContainment(targetPath);
  const rel = path.relative(parent, target);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Guard the baseline write target: only a JSON file outside the theme-patch
 * tree, never inside a third-party plugin, never a symlink/junction escape,
 * and never overwriting an existing unrelated JSON/config file.
 */
export function assertSafeBaselineWritePath(resolvedPath, { pluginsRoot, themePatchDir } = {}) {
  const target = path.resolve(String(resolvedPath));
  if (!/\.json$/i.test(target)) {
    return { ok: false, reason: 'baseline_path_must_end_with_json' };
  }
  let exists = false;
  try {
    const lstat = fs.lstatSync(target);
    if (lstat.isSymbolicLink()) {
      return { ok: false, reason: 'baseline_path_is_symlink' };
    }
    exists = true;
  } catch {
    exists = false;
  }
  const canonicalTarget = resolveCanonicalRealPath(target);
  const canonicalThemePatchDir = themePatchDir ? resolveCanonicalRealPath(themePatchDir) : null;
  const canonicalPluginsRoot = pluginsRoot ? resolveCanonicalRealPath(pluginsRoot) : null;
  const candidateTargets = [target, canonicalTarget];

  for (const cand of candidateTargets) {
    if (
      (themePatchDir && isPathWithinDir(themePatchDir, cand)) ||
      (canonicalThemePatchDir && isPathWithinDir(canonicalThemePatchDir, cand))
    ) {
      return { ok: false, reason: 'baseline_path_inside_theme_patch' };
    }
    if (
      (pluginsRoot && isPathWithinDir(pluginsRoot, cand)) ||
      (canonicalPluginsRoot && isPathWithinDir(canonicalPluginsRoot, cand))
    ) {
      const allowedLexical = pluginsRoot
        ? path.resolve(
            pluginsRoot,
            'external-quota-bar',
            'sidecars',
            'quota_bridge',
            'lib',
            'upstream-baseline.json',
          )
        : null;
      const allowedCanonical = canonicalPluginsRoot
        ? path.resolve(
            canonicalPluginsRoot,
            'external-quota-bar',
            'sidecars',
            'quota_bridge',
            'lib',
            'upstream-baseline.json',
          )
        : null;
      const candNorm = normalizePathForContainment(cand);
      const matchesAllowed =
        (allowedLexical && candNorm === normalizePathForContainment(allowedLexical)) ||
        (allowedCanonical && candNorm === normalizePathForContainment(allowedCanonical));
      if (!matchesAllowed) {
        return { ok: false, reason: 'baseline_path_inside_plugins_root' };
      }
    }
  }
  if (exists && path.basename(target) !== 'upstream-baseline.json') {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
      parsed = null;
    }
    const isBaselineShape =
      isPlainObject(parsed) &&
      typeof parsed.schemaVersion === 'number' &&
      isPlainObject(parsed.plugins);
    if (!isBaselineShape) {
      return { ok: false, reason: 'existing_file_is_not_upstream_baseline' };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Accept the live snapshot as the new baseline. Writes a single deterministic
 * sorted-key JSON file atomically, and performs 0 disk writes when unchanged.
 */
export function acceptUpstreamBaseline(options = {}) {
  const baselinePath = options.baselinePath || DEFAULT_BASELINE_PATH;
  const env = resolveEnv(options);
  const safety = assertSafeBaselineWritePath(baselinePath, {
    pluginsRoot: env.pluginsRoot,
    themePatchDir: env.themePatchDir,
  });
  if (!safety.ok) {
    return {
      ok: false,
      changed: false,
      baselinePath,
      error: 'unsafe_baseline_path',
      reason: safety.reason,
    };
  }
  const current = collectUpstreamSnapshot(options);
  const updatedAt = resolveNow(options.nowFn);
  const summary = snapshotSummary(current);
  const payload = sortKeysDeep({
    schemaVersion: UPSTREAM_DRIFT_SCHEMA_VERSION,
    updatedAt,
    plugins: current.plugins,
  });

  const { baseline: existing } = readBaselineFile(baselinePath);
  if (existing) {
    const existingCanonical = JSON.stringify(sortKeysDeep(existing.plugins));
    const currentCanonical = JSON.stringify(sortKeysDeep(current.plugins));
    if (existingCanonical === currentCanonical) {
      return { ok: true, changed: false, baselinePath, summary };
    }
  }

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (ABSOLUTE_USER_PATH_RE.test(serialized)) {
    return {
      ok: false,
      changed: false,
      baselinePath,
      summary,
      reason: 'absolute_user_path_in_baseline',
      error: '拒绝写入基准：序列化内容包含绝对用户目录路径。',
    };
  }
  if (SECRET_RE.test(serialized)) {
    return {
      ok: false,
      changed: false,
      baselinePath,
      summary,
      reason: 'secret_pattern_in_baseline',
      error: '拒绝写入基准：序列化内容疑似包含密钥/token 模式。',
    };
  }

  const dir = path.dirname(baselinePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${baselinePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, serialized, 'utf8');
    fs.renameSync(tempPath, baselinePath);
  } catch (err) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }

  return { ok: true, changed: true, baselinePath, updatedAt, summary };
}
