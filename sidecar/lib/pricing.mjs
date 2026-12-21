import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const DAY_MS = 24 * 3600 * 1000;
const BJ_OFFSET_MS = 8 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const MODELS_CACHE_TTL_MS = 6 * HOUR_MS;
const LIVE_SUBS_CACHE_TTL_MS = 6 * HOUR_MS;
const LIVE_SUBS_FAIL_BACKOFF_MS = 5 * 60 * 1000;
const DEFAULT_LIVE_SUB_TIMEOUT_MS = 20000;
const HOLIDAY_CACHE_TTL_MS = 7 * DAY_MS;
const HOLIDAY_FAIL_BACKOFF_MS = 15 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const OVERRIDES_CHECK_INTERVAL_MS = 2000;
const DEEPSEEK_FLASH_RE = /^deepseek-(v4(\.\d+)?-)?flash/;

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';
export const CN_HOLIDAY_URLS = (year) => [
  `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
  `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
];

export const UPSTREAM_PROVIDERS = Object.freeze([
  'openai',
  'deepseek',
  'google',
  'anthropic',
  'minimax',
  'xai',
  'moonshotai',
  'zhipuai',
  'alibaba',
  'xiaomi',
]);

const PROVIDER_PREFIXES = Object.freeze([
  ...UPSTREAM_PROVIDERS,
  'opencode-go',
  'opencode-zen',
  'opencode',
]);

export const DEEPSEEK_PEAK_WINDOWS = Object.freeze([
  { startHour: 9, endHour: 12 },
  { startHour: 14, endHour: 18 },
]);

export const DEEPSEEK_PEAK_HOURS = Object.freeze([9, 10, 11, 14, 15, 16, 17]);

/** Bump whenever the on-disk pricing cache schema changes (e.g. releaseDate / subscriptions). */
export const LIVE_SUBS_CACHE_SCHEMA_VERSION = 3;
/** Bump whenever the on-disk pricing cache schema changes (e.g. providerNames / brand logos). */
export const CACHE_SCHEMA_VERSION = 3;

const UNSAFE_STATIC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const PLATFORM_LOGO_URLS = Object.freeze({
  agy: Object.freeze([
    'https://raw.githubusercontent.com/lobehub/lobe-icons/refs/heads/master/packages/static-svg/icons/antigravity-color.svg',
    'https://cdn.jsdelivr.net/gh/lobehub/lobe-icons@master/packages/static-svg/icons/antigravity-color.svg',
  ]),
  gpt: Object.freeze([
    'https://raw.githubusercontent.com/lobehub/lobe-icons/refs/heads/master/packages/static-svg/icons/codex-color.svg',
    'https://cdn.jsdelivr.net/gh/lobehub/lobe-icons@master/packages/static-svg/icons/codex-color.svg',
  ]),
  opc: Object.freeze([
    'https://models.dev/logos/opencode.svg',
    'https://raw.githubusercontent.com/lobehub/lobe-icons/refs/heads/master/packages/static-svg/icons/opencode.svg',
    'https://cdn.jsdelivr.net/gh/lobehub/lobe-icons@master/packages/static-svg/icons/opencode.svg',
  ]),
});

export const PROVIDER_LOGO_URL = (id) =>
  `https://models.dev/logos/${encodeURIComponent(String(id ?? ''))}.svg`;

export const MODELS_DEV_PLACEHOLDER_PROBE_URL =
  'https://models.dev/logos/__nonexistent_placeholder__.svg';

export const KNOWN_PLACEHOLDER_SVG_SHA256 =
  'bd3913bde63608bd82ea5ef4223732d6776d1dfe6bb3366e1587a864ca7f95d1';

export const BRAND_LOGOS_CACHE_SCHEMA_VERSION = 1;
export const BRAND_LOGOS_CACHE_TTL_MS = 24 * HOUR_MS;
export const BRAND_LOGOS_FAIL_BACKOFF_MS = 15 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Brand SVG sanitizer + multicolor detection                          */
/* ------------------------------------------------------------------ */

const SVG_MAX_BYTES = 32768;
const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'polygon',
  'polyline',
  'line',
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'filter',
  'feGaussianBlur',
  'feFlood',
  'feBlend',
  'feColorMatrix',
  'feComposite',
  'feOffset',
  'feMerge',
  'feMergeNode',
]);
const ALLOWED_SVG_ATTRS = new Set([
  'aria-hidden',
  'class',
  'clip-path',
  'clip-rule',
  'color',
  'color-interpolation-filters',
  'cx',
  'cy',
  'd',
  'dx',
  'dy',
  'fill',
  'fill-opacity',
  'fill-rule',
  'filter',
  'filterUnits',
  'flood-color',
  'flood-opacity',
  'fr',
  'fx',
  'fy',
  'gradientTransform',
  'gradientUnits',
  'height',
  'href',
  'id',
  'in',
  'in2',
  'mask',
  'mask-type',
  'maskUnits',
  'mode',
  'offset',
  'opacity',
  'operator',
  'points',
  'preserveAspectRatio',
  'r',
  'result',
  'rx',
  'ry',
  'shape-rendering',
  'spreadMethod',
  'stdDeviation',
  'stop-color',
  'stop-opacity',
  'stroke',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-opacity',
  'stroke-width',
  'transform',
  'type',
  'values',
  'viewBox',
  'width',
  'x',
  'x1',
  'x2',
  'xlink:href',
  'xmlns',
  'xmlns:xlink',
  'y',
  'y1',
  'y2',
]);
const SVG_DANGEROUS_TAG_RE =
  /<\s*(?:script|style|foreignObject|iframe|object|embed|image|audio|video|use|a|animate|set)\b/i;
const SVG_DANGEROUS_VALUE_RE = /(?:javascript:|vbscript:|data:|expression\s*\(|@import)/i;

function decodeHtmlEntitiesForSecurityCheck(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;|&newline;/gi, '');
}

function parseSvgTagAttributes(rawAttrs) {
  const attrs = [];
  let i = 0;
  const s = String(rawAttrs || '');
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const nameMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(s.slice(i));
    if (!nameMatch) return null;
    const name = nameMatch[1];
    i += name.length;
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] !== '=') return null;
    i++;
    while (i < s.length && /\s/.test(s[i])) i++;
    const quote = s[i];
    if (quote !== '"' && quote !== "'") return null;
    i++;
    const end = s.indexOf(quote, i);
    if (end === -1) return null;
    const value = s.slice(i, end);
    i = end + 1;
    attrs.push([name, value]);
  }
  return attrs;
}

function isSafeSvgAttrValue(name, value) {
  const raw = String(value ?? '');
  const decoded = decodeHtmlEntitiesForSecurityCheck(raw);
  const compact = decoded.replace(/[\u0000-\u0020]+/g, '');
  if (SVG_DANGEROUS_VALUE_RE.test(raw) || SVG_DANGEROUS_VALUE_RE.test(decoded) || SVG_DANGEROUS_VALUE_RE.test(compact)) {
    return false;
  }
  if (name === 'xmlns' || name === 'xmlns:xlink') {
    const trimmed = decoded.trim();
    return trimmed === 'http://www.w3.org/2000/svg' || trimmed === 'http://www.w3.org/1999/xlink';
  }
  if (/https?:\/\//i.test(decoded) || /https?:\/\//i.test(compact)) return false;
  const urlRe = /url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi;
  let m;
  while ((m = urlRe.exec(decoded))) {
    const target = String(m[2] || '').trim();
    if (!target.startsWith('#') || /[\s"'()<>]/.test(target)) return false;
  }
  const leftover = decoded.replace(urlRe, '');
  if (/url\s*\(/i.test(leftover)) return false;
  return true;
}

function sanitizeSvgAttributes(rawAttrs, { isRoot = false } = {}) {
  const parsed = parseSvgTagAttributes(rawAttrs);
  if (!parsed) return null;
  const out = [];
  for (const [name, value] of parsed) {
    if (/^on[a-z]+$/i.test(name)) return null;
    if (name === 'style') continue;
    if (isRoot && (name === 'width' || name === 'height')) continue;
    if (!ALLOWED_SVG_ATTRS.has(name)) return null;
    if (name === 'href' || name === 'xlink:href') {
      const target = decodeHtmlEntitiesForSecurityCheck(value).trim();
      if (!target.startsWith('#') || /[\s"'()<>]/.test(target)) return null;
    }
    if (!isSafeSvgAttrValue(name, value)) return null;
    out.push([name, value]);
  }
  return out;
}

/**
 * Whitelist-sanitize an upstream brand SVG for inline injection into the UI.
 * Returns null when the payload is not a safe, well-formed SVG.
 *
 * @param {unknown} rawSvg
 * @returns {string | null}
 */
export function sanitizeBrandSvg(rawSvg) {
  if (typeof rawSvg !== 'string') return null;
  let svg = rawSvg.replace(/^\uFEFF/, '').trim();
  if (!svg || Buffer.byteLength(svg, 'utf8') > SVG_MAX_BYTES) return null;
  if (!/<svg\b/i.test(svg) || !/<\/svg>/i.test(svg)) return null;
  svg = svg
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<title\b[^>]*\/>/gi, '')
    .replace(/<desc\b[^>]*\/>/gi, '')
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<desc\b[^>]*>[\s\S]*?<\/desc>/gi, '')
    .trim();
  if (!svg) return null;
  if (SVG_DANGEROUS_TAG_RE.test(svg)) return null;
  if (SVG_DANGEROUS_VALUE_RE.test(svg)) return null;
  if (/<\?|<!/.test(svg)) return null;
  const withoutNs = svg.replace(
    /\bxmlns(?::xlink)?\s*=\s*["']https?:\/\/(?:www\.w3\.org\/2000\/svg|www\.w3\.org\/1999\/xlink)["']/gi,
    '',
  );
  if (/https?:\/\//i.test(withoutNs)) return null;

  const tagRe = /<\/?([A-Za-z][A-Za-z0-9:.-]*)([^<>]*)>/g;
  let match;
  let rootFound = false;
  let rootClosed = false;
  let svgOpenCount = 0;
  let svgCloseCount = 0;
  let out = '';
  let lastIndex = 0;
  while ((match = tagRe.exec(svg))) {
    const between = svg.slice(lastIndex, match.index);
    if (between.trim()) return null;
    lastIndex = tagRe.lastIndex;
    const full = match[0];
    const isClose = full.startsWith('</');
    const tagName = match[1];
    if (!ALLOWED_SVG_TAGS.has(tagName)) return null;
    if (isClose) {
      if (String(match[2] || '').trim()) return null;
      if (tagName === 'svg') {
        svgCloseCount += 1;
        if (svgCloseCount > 1) return null;
        rootClosed = true;
      }
      out += `</${tagName}>`;
      continue;
    }
    if (rootClosed) return null;
    let attrText = match[2] || '';
    const selfClosing = /\/\s*$/.test(attrText);
    if (selfClosing) attrText = attrText.replace(/\/\s*$/, '');
    if (tagName === 'svg') {
      svgOpenCount += 1;
      if (svgOpenCount > 1 || rootFound) return null;
      const attrs = sanitizeSvgAttributes(attrText, { isRoot: true });
      if (!attrs) return null;
      const viewBoxEntry = attrs.find(([n]) => n === 'viewBox');
      if (!viewBoxEntry) return null;
      const nums = String(viewBoxEntry[1]).trim().split(/[\s,]+/).filter(Boolean).map(Number);
      if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n)) || nums[2] <= 0 || nums[3] <= 0) {
        return null;
      }
      const rest = attrs.filter(([n]) => !['xmlns', 'viewBox', 'aria-hidden'].includes(n));
      const attrString = rest
        .map(([n, v]) => ` ${n}="${String(v).replace(/"/g, '&quot;')}"`)
        .join('');
      out += `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${String(viewBoxEntry[1]).trim().replace(/"/g, '&quot;')}" aria-hidden="true"${attrString}${selfClosing ? '/' : ''}>`;
      rootFound = true;
      continue;
    }
    if (!rootFound) return null;
    const attrs = sanitizeSvgAttributes(attrText, { isRoot: false });
    if (!attrs) return null;
    const attrString = attrs
      .map(([n, v]) => ` ${n}="${String(v).replace(/"/g, '&quot;')}"`)
      .join('');
    out += `<${tagName}${attrString}${selfClosing ? '/' : ''}>`;
  }
  if (!rootFound || !rootClosed) return null;
  if (svg.slice(lastIndex).trim()) return null;
  if (Buffer.byteLength(out, 'utf8') > SVG_MAX_BYTES) return null;
  return out;
}

/**
 * Returns true when an SVG uses gradients or explicit color literals rather
 * than pure currentColor monochrome styling.
 *
 * @param {unknown} svg
 * @returns {boolean}
 */
export function isMulticolorBrandSvg(svg) {
  if (typeof svg !== 'string' || !svg) return false;
  if (/<(?:linearGradient|radialGradient)\b/i.test(svg)) return true;
  return (
    /#[0-9a-f]{3,8}\b/i.test(svg) ||
    /\brgba?\s*\(/i.test(svg) ||
    /\bhsla?\s*\(/i.test(svg)
  );
}

/* ------------------------------------------------------------------ */
/* Pure-data builtin snapshot (models, subscriptions, names, logos)    */
/* ------------------------------------------------------------------ */

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const RAW_BUILTIN_SNAPSHOT = JSON.parse(
  fs.readFileSync(new URL('./builtin-snapshot.json', import.meta.url), 'utf8'),
);

const BUILTIN_PROVIDER_NAMES = (() => {
  const raw = RAW_BUILTIN_SNAPSHOT?.providerNames;
  const out = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, name] of Object.entries(raw)) {
      if (UNSAFE_STATIC_KEYS.has(id)) continue;
      if (typeof name !== 'string' || !name.trim()) continue;
      out[id] = name.trim();
    }
  }
  return out;
})();

const PROVIDER_DISPLAY_ORDER = Object.freeze([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'minimax',
  'xai',
  'alibaba',
  'moonshotai',
  'zhipuai',
  'xiaomi',
]);

const BUILTIN_PROVIDER_NAMES_ORDERED = (() => {
  const out = {};
  for (const id of PROVIDER_DISPLAY_ORDER) {
    if (Object.prototype.hasOwnProperty.call(BUILTIN_PROVIDER_NAMES, id)) {
      out[id] = BUILTIN_PROVIDER_NAMES[id];
    }
  }
  for (const id of Object.keys(BUILTIN_PROVIDER_NAMES).sort()) {
    if (!Object.prototype.hasOwnProperty.call(out, id)) {
      out[id] = BUILTIN_PROVIDER_NAMES[id];
    }
  }
  return out;
})();

export const PROVIDER_DISPLAY_NAMES = deepFreeze({ ...BUILTIN_PROVIDER_NAMES_ORDERED });

export const BUILTIN_PRICING_BASELINE = deepFreeze(
  JSON.parse(JSON.stringify(RAW_BUILTIN_SNAPSHOT?.models || {})),
);

export const BUILTIN_SUBSCRIPTION_MODELS = deepFreeze({
  AGY: Array.isArray(RAW_BUILTIN_SNAPSHOT?.subscriptionModels?.AGY)
    ? [...RAW_BUILTIN_SNAPSHOT.subscriptionModels.AGY]
    : [],
  GPT: Array.isArray(RAW_BUILTIN_SNAPSHOT?.subscriptionModels?.GPT)
    ? [...RAW_BUILTIN_SNAPSHOT.subscriptionModels.GPT]
    : [],
  OPC: Array.isArray(RAW_BUILTIN_SNAPSHOT?.subscriptionModels?.OPC)
    ? [...RAW_BUILTIN_SNAPSHOT.subscriptionModels.OPC]
    : [],
});

export const BUILTIN_BRAND_LOGOS = deepFreeze({
  platforms: {
    agy: RAW_BUILTIN_SNAPSHOT?.logos?.platforms?.agy || '',
    gpt: RAW_BUILTIN_SNAPSHOT?.logos?.platforms?.gpt || '',
    opc: RAW_BUILTIN_SNAPSHOT?.logos?.platforms?.opc || '',
  },
  providers: (() => {
    const raw = RAW_BUILTIN_SNAPSHOT?.logos?.providers;
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, svg] of Object.entries(raw)) {
        if (UNSAFE_STATIC_KEYS.has(id)) continue;
        if (typeof svg === 'string' && svg) out[id] = svg;
      }
    }
    return out;
  })(),
});

/* ------------------------------------------------------------------ */
/* Built-in official API baseline (USD per 1M tokens)                  */
/* ------------------------------------------------------------------ */

const FALLBACK_PRICING = Object.freeze({
  in: 1.0,
  cache: 0.1,
  cacheWrite: 1.0,
  out: 4.0,
  provider: '',
  supportsOffPeak: false,
  approx: true,
});

const PREFIX_FALLBACKS = [
  {
    pattern: /^gpt-5(?:\b|[-.])/i,
    provider: 'openai',
    displayName: 'GPT-5',
    rates: { in: 1.25, cache: 0.125, out: 10 },
  },
  {
    pattern: /^(o3|o4)(\b|-|$)/i,
    provider: 'openai',
    displayName: 'OpenAI o-series',
    rates: { in: 2, cache: 0.5, out: 8 },
  },
];

/* ------------------------------------------------------------------ */
/* Built-in CN holiday snapshots (fallback when offline / first run)   */
/* ------------------------------------------------------------------ */

const RAW_BUILTIN_HOLIDAYS = {
  2026: [
    ['2026-01-01', 1, '元旦'],
    ['2026-01-02', 1, '元旦'],
    ['2026-01-03', 1, '元旦'],
    ['2026-01-04', 0, '元旦'],
    ['2026-02-14', 0, '春节'],
    ['2026-02-15', 1, '春节'],
    ['2026-02-16', 1, '春节'],
    ['2026-02-17', 1, '春节'],
    ['2026-02-18', 1, '春节'],
    ['2026-02-19', 1, '春节'],
    ['2026-02-20', 1, '春节'],
    ['2026-02-21', 1, '春节'],
    ['2026-02-22', 1, '春节'],
    ['2026-02-23', 1, '春节'],
    ['2026-02-28', 0, '春节'],
    ['2026-04-04', 1, '清明节'],
    ['2026-04-05', 1, '清明节'],
    ['2026-04-06', 1, '清明节'],
    ['2026-05-01', 1, '劳动节'],
    ['2026-05-02', 1, '劳动节'],
    ['2026-05-03', 1, '劳动节'],
    ['2026-05-04', 1, '劳动节'],
    ['2026-05-05', 1, '劳动节'],
    ['2026-05-09', 0, '劳动节'],
    ['2026-06-19', 1, '端午节'],
    ['2026-06-20', 1, '端午节'],
    ['2026-06-21', 1, '端午节'],
    ['2026-09-20', 0, '国庆节'],
    ['2026-09-25', 1, '中秋节'],
    ['2026-09-26', 1, '中秋节'],
    ['2026-09-27', 1, '中秋节'],
    ['2026-10-01', 1, '国庆节'],
    ['2026-10-02', 1, '国庆节'],
    ['2026-10-03', 1, '国庆节'],
    ['2026-10-04', 1, '国庆节'],
    ['2026-10-05', 1, '国庆节'],
    ['2026-10-06', 1, '国庆节'],
    ['2026-10-07', 1, '国庆节'],
    ['2026-10-10', 0, '国庆节'],
  ],
  2027: [
    ['2027-01-01', 1, '元旦'],
    ['2027-01-02', 1, '元旦'],
    ['2027-01-03', 1, '元旦'],
    ['2027-01-31', 0, '春节'],
    ['2027-02-05', 1, '春节'],
    ['2027-02-06', 1, '春节'],
    ['2027-02-07', 1, '春节'],
    ['2027-02-08', 1, '春节'],
    ['2027-02-09', 1, '春节'],
    ['2027-02-10', 1, '春节'],
    ['2027-02-11', 1, '春节'],
    ['2027-02-12', 1, '春节'],
    ['2027-02-13', 1, '春节'],
    ['2027-02-14', 0, '春节'],
    ['2027-04-03', 1, '清明节'],
    ['2027-04-04', 1, '清明节'],
    ['2027-04-05', 1, '清明节'],
    ['2027-05-01', 1, '劳动节'],
    ['2027-05-02', 1, '劳动节'],
    ['2027-05-03', 1, '劳动节'],
    ['2027-05-04', 1, '劳动节'],
    ['2027-05-05', 1, '劳动节'],
    ['2027-05-08', 0, '劳动节'],
    ['2027-06-09', 1, '端午节'],
    ['2027-09-15', 1, '中秋节'],
    ['2027-09-26', 0, '国庆节'],
    ['2027-10-01', 1, '国庆节'],
    ['2027-10-02', 1, '国庆节'],
    ['2027-10-03', 1, '国庆节'],
    ['2027-10-04', 1, '国庆节'],
    ['2027-10-05', 1, '国庆节'],
    ['2027-10-06', 1, '国庆节'],
    ['2027-10-07', 1, '国庆节'],
    ['2027-10-09', 0, '国庆节'],
  ],
};

export const BUILTIN_CN_HOLIDAYS = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_BUILTIN_HOLIDAYS).map(([year, rows]) => [
      year,
      rows.map(([date, isOffDay, name]) => ({ date, name, isOffDay: isOffDay === 1 })),
    ]),
  ),
);

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function nonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function finiteNum(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundCost(value) {
  return Math.round(nonNeg(value) * 1e6) / 1e6;
}

function humanizeModelId(id) {
  const text = String(id || '')
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'Unknown model';
  return text
    .split(' ')
    .map((part) => {
      if (/^(gpt|ai|api)$/i.test(part)) return part.toUpperCase();
      if (/^o\d+$/i.test(part)) return part.toLowerCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function normalizeReleaseDate(value) {
  const text = String(value ?? '').trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function extractModelVersion(value) {
  const text = String(value ?? '').toLowerCase();
  if (!text) return [];
  const dotted = text.match(/(\d+(?:\.\d+)+)/);
  if (dotted) return dotted[1].split('.').map((n) => Number(n) || 0);
  const claudeMajorMinor = text.match(/claude-(?:opus|sonnet|haiku)-(\d+)-(\d+)/);
  if (claudeMajorMinor) return [Number(claudeMajorMinor[1]) || 0, Number(claudeMajorMinor[2]) || 0];
  const single = text.match(/(\d+)/);
  return single ? [Number(single[1]) || 0] : [];
}

/**
 * Comparator used by the pricing drawer and catalog snapshot: newest release
 * date first, semantic version descending as tie-breaker, then display name /
 * canonical id ascending. Entries without a release date always sort last.
 *
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @returns {number}
 */
export function compareModelsNewestFirst(a, b) {
  const da = normalizeReleaseDate(a?.releaseDate);
  const db = normalizeReleaseDate(b?.releaseDate);
  if (da !== db) {
    if (!da) return 1;
    if (!db) return -1;
    return da < db ? 1 : -1;
  }
  const idA = a?.canonicalId || a?.id || a?.displayName;
  const idB = b?.canonicalId || b?.id || b?.displayName;
  const va = extractModelVersion(idA);
  const vb = extractModelVersion(idB);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i += 1) {
    const x = va[i] || 0;
    const y = vb[i] || 0;
    if (x !== y) return y - x;
  }
  const na = String(a?.displayName || idA || '');
  const nb = String(b?.displayName || idB || '');
  if (na !== nb) return na.localeCompare(nb);
  return String(idA || '').localeCompare(String(idB || ''));
}

/* ------------------------------------------------------------------ */
/* Canonical model normalization                                       */
/* ------------------------------------------------------------------ */

const MODEL_TIER_EFFORT_IDENT = '(?:extra\\s+high|[a-z][a-z0-9_-]{0,19})';
const MODEL_TIER_PAREN_TOKEN = `(?:free\\s*\\u00b7\\s*${MODEL_TIER_EFFORT_IDENT}|${MODEL_TIER_EFFORT_IDENT}(?:\\s*\\u00b7\\s*${MODEL_TIER_EFFORT_IDENT})?)`;
const MODEL_LABEL_TIER_PAREN_RE = new RegExp(
  `\\s*\\(\\s*${MODEL_TIER_PAREN_TOKEN}\\s*\\)\\s*$`,
  'i',
);
const MODEL_TRAILING_TIER_PAREN_CAPTURE_RE = new RegExp(
  `\\s*(\\(\\s*${MODEL_TIER_PAREN_TOKEN}\\s*\\))\\s*$`,
  'i',
);
const MODEL_FREE_SUFFIX_RE = /(?:^|[\s/])[^\s()]*(?:-free|:free)(?:\s*\([^)]*\))?$/i;

const REASONING_EFFORT_ALIASES = Object.freeze({
  xhigh: 'XHigh',
  'x-high': 'XHigh',
  x_high: 'XHigh',
  'extra high': 'XHigh',
  extra_high: 'XHigh',
  'extra-high': 'XHigh',
  high: 'High',
  medium: 'Medium',
  med: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
  min: 'Minimal',
  max: 'Max',
  thinking: 'Thinking',
  think: 'Thinking',
});
const REASONING_EFFORT_EMPTY_VALUES = new Set(['default', 'standard', 'none', 'off']);
const REASONING_EFFORT_IDENTIFIER_RE = /^[a-z][a-z0-9_-]{0,19}$/i;
const RESERVED_NON_EFFORT_QUALIFIERS = new Set([
  'free',
  'preview',
  'beta',
  'alpha',
  'neon',
  'carbon',
  'hydrogen',
  'argon',
  'helium',
  'pro',
  'flash',
  'mini',
  'nano',
  'lite',
  'turbo',
  'plus',
  'ultra',
  'exp',
  'experimental',
  'latest',
]);

/**
 * Normalize a raw reasoning-effort value into its display suffix label.
 * Missing/empty/default/none/off/standard values deliberately return '' so
 * historical records never get a fabricated effort tier.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeReasoningEffort(raw) {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!key) return '';
  if (REASONING_EFFORT_EMPTY_VALUES.has(key)) return '';
  if (Object.prototype.hasOwnProperty.call(REASONING_EFFORT_ALIASES, key)) {
    return REASONING_EFFORT_ALIASES[key];
  }
  if (!REASONING_EFFORT_IDENTIFIER_RE.test(key)) return '';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function isReasoningEffortToken(token, explicitEffort) {
  const key = String(token ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!key) return false;
  if (RESERVED_NON_EFFORT_QUALIFIERS.has(key)) return false;
  if (Object.prototype.hasOwnProperty.call(REASONING_EFFORT_ALIASES, key)) return true;
  if (REASONING_EFFORT_EMPTY_VALUES.has(key)) return true;
  if (explicitEffort && normalizeReasoningEffort(key) === explicitEffort) return true;
  return false;
}

/**
 * Strip ONLY recognized reasoning-effort tokens from trailing parenthetical
 * groups, preserving non-effort qualifiers (`Free`, `Neon`, `Carbon`,
 * `Preview`, version numbers, etc.). Combined groups split on `·` keep the
 * non-effort remainder: `DeepSeek V4.1 Flash (Free · High)` -> `DeepSeek V4.1
 * Flash (Free)`; `Orchestrator (Neon · High)` -> `Orchestrator (Neon)`.
 *
 * @param {unknown} rawModel
 * @param {unknown} [explicitEffort]
 * @returns {string}
 */
export function stripModelEffortLabel(rawModel, explicitEffort = '') {
  let text = String(rawModel ?? '').trim().replace(/\s+/g, ' ');
  if (!text) return '';
  const explicit = normalizeReasoningEffort(explicitEffort);
  for (;;) {
    const match = text.match(/\s*\(([^()]*)\)\s*$/);
    if (!match) break;
    const inner = match[1].trim();
    if (!inner) break;
    const parts = inner
      .split(/\s*·\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) break;
    const kept = parts.filter((part) => !isReasoningEffortToken(part, explicit));
    if (kept.length === parts.length) break;
    const base = text.slice(0, text.length - match[0].length).trimEnd();
    text = kept.length === 0 ? base : `${base} (${kept.join(' · ')})`.trim();
    if (!text) break;
  }
  return text;
}

function parseModelTierParenInner(inner) {
  const raw = String(inner ?? '').trim();
  if (!raw) return { free: false, effort: '' };
  const combined = raw.match(/^free\s*·\s*(.+)$/i);
  if (combined) return { free: true, effort: combined[1].trim() };
  if (/^free$/i.test(raw)) return { free: true, effort: '' };
  return { free: false, effort: raw };
}

function collapseTrailingTierParens(rawText) {
  let base = String(rawText ?? '').trim();
  let free = false;
  let effort = '';
  for (;;) {
    const match = base.match(MODEL_TRAILING_TIER_PAREN_CAPTURE_RE);
    if (!match) break;
    const parsed = parseModelTierParenInner(match[1].slice(1, -1));
    if (parsed.free) free = true;
    if (parsed.effort && !effort) effort = parsed.effort;
    base = base.slice(0, base.length - match[0].length).trimEnd();
  }
  if (free && effort) return `${base} (Free · ${effort})`;
  if (free) return `${base} (Free)`;
  if (effort) return `${base} (${effort})`;
  return base;
}

/**
 * Append a canonical `(Effort)` suffix to a raw model id/label unless the
 * normalized effort is empty or the label already carries an effort suffix.
 * A trailing `(Free)` marker is merged into `(Free · Effort)` instead of
 * creating a second parenthetical group.
 *
 * @param {unknown} rawModel
 * @param {unknown} rawEffort
 * @returns {string}
 */
export function appendEffortToModel(rawModel, rawEffort) {
  const base = String(rawModel ?? '').trim();
  const eff = normalizeReasoningEffort(rawEffort);
  if (!eff) return base;
  const freeOnlyRe = /\(\s*free\s*\)\s*$/i;
  if (freeOnlyRe.test(base)) {
    return base.replace(freeOnlyRe, `(Free · ${eff})`);
  }
  if (MODEL_TRAILING_TIER_PAREN_CAPTURE_RE.test(base)) {
    return base;
  }
  return `${base} (${eff})`;
}

function stripProviderPrefixesLower(text) {
  let out = String(text ?? '').trim().toLowerCase();
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of PROVIDER_PREFIXES) {
      if (out.startsWith(`${prefix}/`)) {
        out = out.slice(prefix.length + 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

function stripFreeSuffixes(text) {
  let out = String(text ?? '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    if (out.endsWith(':free')) {
      out = out.slice(0, -':free'.length).trimEnd();
      changed = true;
    }
    if (out.endsWith('-free')) {
      out = out.slice(0, -'-free'.length).trimEnd();
      changed = true;
    }
  }
  return out;
}

/**
 * Basic catalog key cleaning only (no friendly aliases, no vendor-specific
 * rewrites). Used for real-time models.dev keys so any future raw key is
 * preserved verbatim apart from generic provider-prefix / free-wrapper strip.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeCatalogModelId(raw) {
  let text = stripProviderPrefixesLower(raw);
  if (!text) return '';
  text = stripFreeSuffixes(text).trim();
  return text;
}

/**
 * Normalize a human-readable model label for reverse-index matching.
 * Strips provider prefixes, free suffixes, trailing effort/tier parentheses
 * and collapses whitespace without rewriting the label into an ID.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeModelLabelKey(raw) {
  let text = stripProviderPrefixesLower(raw);
  if (!text) return '';
  let changed = true;
  while (changed) {
    const before = text;
    text = stripFreeSuffixes(text);
    text = text.replace(MODEL_LABEL_TIER_PAREN_RE, '').trim();
    if (text === before) changed = false;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Basic ID candidate for direct catalog lookup: strips prefixes, free
 * suffixes and trailing tier parentheses, then joins whitespace with '-'.
 * Never applies FRIENDLY_MODEL_ALIASES.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeBasicModelId(raw) {
  let text = stripProviderPrefixesLower(raw);
  if (!text) return '';
  let changed = true;
  while (changed) {
    const before = text;
    text = stripFreeSuffixes(text);
    text = text.replace(MODEL_LABEL_TIER_PAREN_RE, '').trim();
    if (text === before) changed = false;
  }
  if (!text) return '';
  return text.replace(/\s+/g, '-');
}

const FRIENDLY_MODEL_ALIASES = Object.freeze({
  'gemini helium': 'gemini-helium',
  'gemini helium (high)': 'gemini-helium',
  'gemini neon': 'gemini-4-neon',
  'gemini neon (high)': 'gemini-4-neon',
  'gemini carbon': 'gemini-4-carbon',
  'gemini carbon (high)': 'gemini-4-carbon',
  'gemini hydrogen': 'gemini-4-hydrogen',
  'gemini hydrogen (high)': 'gemini-4-hydrogen',
  'gemini 4 neon': 'gemini-4-neon',
  'gemini 4 neon (high)': 'gemini-4-neon',
  'gemini 4 carbon': 'gemini-4-carbon',
  'gemini 4 carbon (high)': 'gemini-4-carbon',
  'gemini 4 argon': 'gemini-4-argon',
  'gemini 4 hydrogen': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (orchestrator)': 'gemini-4-hydrogen',
  'orchestrator (carbon)': 'gemini-4-carbon',
  'orchestrator (neon)': 'gemini-4-neon',
  'orchestrator': 'gemini-4-carbon',
  'claude opus 5.5': 'claude-opus-5-5',
  'claude opus 5.5 (high)': 'claude-opus-5-5',
  'claude sonnet 5.5': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (medium)': 'claude-sonnet-5-5',
  'claude opus 5': 'claude-opus-5',
  'claude opus 5 (high)': 'claude-opus-5',
  'claude sonnet 5': 'claude-sonnet-5',
  'claude sonnet 5 (medium)': 'claude-sonnet-5',
});

/**
 * Normalize a model identifier to a canonical pricing key.
 * Strips provider prefixes and free wrapper suffixes (`-free`, `:free`),
 * and maps AGY friendly display labels to canonical IDs.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizePricingModelId(raw) {
  let text = String(raw ?? '').trim().toLowerCase();
  if (!text) return '';

  // Strip provider prefixes (possibly repeated).
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of PROVIDER_PREFIXES) {
      if (text.startsWith(`${prefix}/`)) {
        text = text.slice(prefix.length + 1);
        changed = true;
        break;
      }
    }
  }

  // Orchestrator aliases carry flavor qualifiers in parens (Carbon / Argon /
  // Neon) that must not be mistaken for trailing effort tiers.
  if (text.startsWith('orchestrator')) {
    if (text.includes('neon')) return 'gemini-4-neon';
    if (text.includes('argon')) return 'gemini-4-argon';
    if (text.includes('hydrogen')) return 'gemini-4-hydrogen';
    if (text.includes('carbon')) return 'gemini-4-carbon';
  }

  // Strip trailing parenthetical effort/tier qualifiers (possibly repeated)
  // before friendly-alias or whitespace normalization. Check friendly aliases
  // after each strip so labels like "Orchestrator (Carbon)" stay intact.
  for (;;) {
    if (FRIENDLY_MODEL_ALIASES[text]) return FRIENDLY_MODEL_ALIASES[text];
    const match = text.match(MODEL_TRAILING_TIER_PAREN_CAPTURE_RE);
    if (!match) break;
    text = text.slice(0, text.length - match[0].length).trimEnd();
  }
  if (!text) return '';

  // Strip free wrapper suffixes.
  changed = true;
  while (changed) {
    changed = false;
    if (text.endsWith(':free')) {
      text = text.slice(0, -':free'.length);
      changed = true;
    }
    if (text.endsWith('-free')) {
      text = text.slice(0, -'-free'.length);
      changed = true;
    }
  }

  text = text.trim();
  if (!text) return '';

  // Friendly AGY labels (spaces / parentheses).
  if (FRIENDLY_MODEL_ALIASES[text]) return FRIENDLY_MODEL_ALIASES[text];

  if (text.startsWith('orchestrator')) {
    if (text.includes('neon')) return 'gemini-4-neon';
    if (text.includes('argon')) return 'gemini-4-argon';
    if (text.includes('hydrogen')) return 'gemini-4-hydrogen';
    if (text.includes('carbon')) return 'gemini-4-carbon';
  }

  if (/\s/.test(text)) {
    // "Claude Opus 5.5 (High)" -> strip trailing parenthetical qualifiers.
    const stripped = text.replace(/\s*\([^)]*\)\s*$/g, '').trim();
    if (FRIENDLY_MODEL_ALIASES[stripped]) return FRIENDLY_MODEL_ALIASES[stripped];
    // "Orchestrator (Carbon)" style handled above; generic friendly labels:
    const normalized = stripped.replace(/\s+/g, '-').replace(/\./g, '-');
    if (FRIENDLY_MODEL_ALIASES[normalized]) return FRIENDLY_MODEL_ALIASES[normalized];
    if (normalized) return normalized;
  }

  // Canonical Claude IDs occasionally use dots (claude-opus-5.5).
  if (text.startsWith('claude-')) {
    text = text.replace(/\./g, '-');
  }

  // For non-whitespace IDs (e.g. gpt-6.3-astra, deepseek-v4.1-flash-fast)
  // keep version dots verbatim so model lookup hits the exact catalog key.
  return text;
}

/* ------------------------------------------------------------------ */
/* DeepSeek peak / off-peak + CN holiday calendar                      */
/* ------------------------------------------------------------------ */

function toHolidayLookup(holidayMap) {
  if (!holidayMap) return new Map();
  if (holidayMap instanceof Map) return holidayMap;
  if (Array.isArray(holidayMap)) {
    const map = new Map();
    for (const day of holidayMap) {
      if (!day || typeof day !== 'object' || !day.date) continue;
      map.set(String(day.date), {
        date: String(day.date),
        isOffDay: Boolean(day.isOffDay),
        name: day.name || '',
      });
    }
    return map;
  }
  if (typeof holidayMap === 'object') {
    const map = new Map();
    for (const [key, value] of Object.entries(holidayMap)) {
      if (Array.isArray(value)) {
        for (const day of value) {
          if (day && day.date) {
            map.set(String(day.date), {
              date: String(day.date),
              isOffDay: Boolean(day.isOffDay),
              name: day.name || '',
            });
          }
        }
      } else if (value && typeof value === 'object') {
        map.set(key, value);
      }
    }
    return map;
  }
  return new Map();
}

function beijingParts(timestampMs) {
  const shifted = new Date(timestampMs + BJ_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return {
    dateKey: `${year}-${month}-${day}`,
    year,
    weekday: shifted.getUTCDay(), // 0=Sun..6=Sat
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

function isPeakHour(hour) {
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

function quickDeepSeekStatus(timestampMs, lookup) {
  const parts = beijingParts(timestampMs);
  const holiday = lookup.get(parts.dateKey);
  const inPeak = isPeakHour(parts.hour);
  if (holiday && holiday.isOffDay === true) {
    return {
      ...parts,
      offPeak: true,
      period: 'off_peak',
      reason: 'holiday',
      holidayName: holiday.name || null,
      inPeakHour: inPeak,
    };
  }
  if (holiday && holiday.isOffDay === false) {
    return {
      ...parts,
      offPeak: !inPeak,
      period: inPeak ? 'peak' : 'off_peak',
      reason: inPeak ? 'workday_swap_peak' : 'workday_swap_off_peak',
      holidayName: holiday.name || null,
      inPeakHour: inPeak,
    };
  }
  if (parts.weekday === 0 || parts.weekday === 6) {
    return {
      ...parts,
      offPeak: true,
      period: 'off_peak',
      reason: 'weekend',
      holidayName: null,
      inPeakHour: inPeak,
    };
  }
  return {
    ...parts,
    offPeak: !inPeak,
    period: inPeak ? 'peak' : 'off_peak',
    reason: inPeak ? 'peak_hour' : 'off_peak_hour',
    holidayName: null,
    inPeakHour: inPeak,
  };
}

/**
 * Determine DeepSeek peak / off-peak billing at a given UTC timestamp.
 * All Beijing-time computations are pure UTC+8 math (OS timezone independent).
 *
 * @param {number} timestampMs
 * @param {Map<string, { isOffDay?: boolean, name?: string }> | Record<string, any>} [holidayMap]
 */
let builtinHolidayMapCache = null;

function getBuiltinHolidayMap() {
  if (!builtinHolidayMapCache) {
    builtinHolidayMapCache = new Map();
    for (const days of Object.values(BUILTIN_CN_HOLIDAYS)) {
      for (const day of days) {
        builtinHolidayMapCache.set(day.date, {
          date: day.date,
          isOffDay: Boolean(day.isOffDay),
          name: day.name || '',
        });
      }
    }
  }
  return builtinHolidayMapCache;
}

export function isDeepSeekOffPeak(timestampMs, holidayMap) {
  const ts = Number.isFinite(Number(timestampMs)) ? Number(timestampMs) : Date.now();
  const lookup =
    holidayMap === undefined || holidayMap === null
      ? getBuiltinHolidayMap()
      : toHolidayLookup(holidayMap);
  const status = quickDeepSeekStatus(ts, lookup);

  // Scan forward hour by hour (all transitions happen on the hour).
  let nextTransitionMs = null;
  const startBoundary = Math.floor(ts / HOUR_MS) * HOUR_MS + HOUR_MS;
  const limit = ts + 46 * DAY_MS;
  for (let t = startBoundary; t <= limit; t += HOUR_MS) {
    const probe = quickDeepSeekStatus(t, lookup);
    if (probe.offPeak !== status.offPeak) {
      nextTransitionMs = t;
      break;
    }
  }

  return {
    ts,
    dateKey: status.dateKey,
    weekday: status.weekday,
    hour: status.hour,
    minute: status.minute,
    inPeakHour: status.inPeakHour,
    offPeak: status.offPeak,
    isOffPeak: status.offPeak,
    period: status.period,
    reason: status.reason,
    holidayName: status.holidayName,
    isWorkdaySwap: status.reason === 'workday_swap_peak' || status.reason === 'workday_swap_off_peak',
    nextTransitionAt: nextTransitionMs !== null ? new Date(nextTransitionMs).toISOString() : null,
    nextTransitionMs,
    nextOffPeak: nextTransitionMs !== null ? !status.offPeak : null,
  };
}

/* ------------------------------------------------------------------ */
/* Entry / rate helpers                                                */
/* ------------------------------------------------------------------ */

function pickRate(source) {
  if (!source || typeof source !== 'object') return null;
  return {
    in: nonNeg(source.in),
    cache: nonNeg(source.cache),
    out: nonNeg(source.out),
  };
}

function pickRateWithWrite(source) {
  if (!source || typeof source !== 'object') return null;
  const rateIn = nonNeg(source.in);
  const writeRaw = finiteNum(source.cacheWrite, null);
  return {
    in: rateIn,
    cache: nonNeg(source.cache),
    cacheWrite: writeRaw === null ? rateIn : nonNeg(writeRaw),
    out: nonNeg(source.out),
  };
}

function pickOptionalWriteRate(source) {
  if (!source || typeof source !== 'object') return null;
  const writeRaw = finiteNum(source.cacheWrite, null);
  return {
    in: nonNeg(source.in),
    cache: nonNeg(source.cache),
    out: nonNeg(source.out),
    ...(writeRaw !== null ? { cacheWrite: nonNeg(writeRaw) } : {}),
  };
}

function normalizeBaselineEntry(id, raw) {
  const provider = raw.provider || '';
  const displayName = raw.displayName || humanizeModelId(id);
  const releaseDate = normalizeReleaseDate(raw.releaseDate);
  if (raw.supportsOffPeak && raw.peak && raw.offPeak) {
    return {
      ...raw,
      provider,
      displayName,
      releaseDate,
      source: 'baseline',
      approx: false,
      supportsOffPeak: true,
      peak: { ...raw.peak },
      offPeak: { ...raw.offPeak },
    };
  }
  return {
    ...raw,
    provider,
    displayName,
    releaseDate,
    source: 'baseline',
    approx: false,
    supportsOffPeak: false,
  };
}

const BASELINE_ENTRIES = new Map(
  Object.entries(BUILTIN_PRICING_BASELINE).map(([id, raw]) => [
    id,
    normalizeBaselineEntry(id, raw),
  ]),
);

function fallbackEntry(model, provider = '') {
  return {
    in: FALLBACK_PRICING.in,
    cache: FALLBACK_PRICING.cache,
    cacheWrite: FALLBACK_PRICING.cacheWrite,
    out: FALLBACK_PRICING.out,
    provider,
    displayName: humanizeModelId(model || 'unknown'),
    releaseDate: '',
    supportsOffPeak: false,
    source: 'fallback',
    approx: true,
  };
}

function scaleRates(rate, factor) {
  const out = {
    in: Math.round(nonNeg(rate.in) * factor * 1e6) / 1e6,
    cache: Math.round(nonNeg(rate.cache) * factor * 1e6) / 1e6,
    out: Math.round(nonNeg(rate.out) * factor * 1e6) / 1e6,
  };
  const writeRaw = finiteNum(rate.cacheWrite, null);
  if (writeRaw !== null) {
    out.cacheWrite = Math.round(nonNeg(writeRaw) * factor * 1e6) / 1e6;
  }
  return out;
}

function doubleRates(rate) {
  return scaleRates(rate, 2);
}

function halfRates(rate) {
  return scaleRates(rate, 0.5);
}

function computeEffective(
  entry,
  { timestampMs, contextTokens, holidayMap, nonTimestamped = false } = {},
) {
  const entrySupportsOffPeak = Boolean(entry.supportsOffPeak && entry.peak && entry.offPeak);
  let period = null;
  let offPeak = false;
  let offPeakReason = null;
  let holidayName = null;
  let nextTransitionAt = null;

  let base;
  if (entrySupportsOffPeak) {
    if (nonTimestamped) {
      // Multi-request aggregates carry no single wall-clock timestamp: use the
      // standard (peak) rate instead of guessing the live period.
      base = entry.peak;
    } else {
      const ts = Number.isFinite(Number(timestampMs)) ? Number(timestampMs) : Date.now();
      const ds = isDeepSeekOffPeak(ts, holidayMap);
      offPeak = ds.offPeak;
      period = ds.period;
      offPeakReason = ds.reason;
      holidayName = ds.holidayName;
      nextTransitionAt = ds.nextTransitionAt;
      base = offPeak ? entry.offPeak : entry.peak;
    }
  } else {
    base = entry;
  }

  const baseIn = nonNeg(base.in ?? entry.in);
  const baseCache = nonNeg(base.cache ?? entry.cache);
  const baseWriteRaw = finiteNum(base.cacheWrite ?? entry.cacheWrite, null);
  const baseOut = nonNeg(base.out ?? entry.out);

  let rates = {
    in: baseIn,
    cache: baseCache,
    cacheWrite: baseWriteRaw === null ? baseIn : nonNeg(baseWriteRaw),
    out: baseOut,
  };

  let longContextApplied = false;
  const threshold = finiteNum(entry.longContextThreshold, null);
  const ctx = finiteNum(contextTokens, null);
  if (entry.longContext && threshold !== null && threshold > 0 && ctx !== null && ctx > threshold) {
    longContextApplied = true;
    const lc = entry.longContext;
    const lcIn = nonNeg(lc.in ?? baseIn);
    const lcWriteRaw = finiteNum(lc.cacheWrite, null);
    rates = {
      in: lcIn,
      cache: nonNeg(lc.cache ?? baseCache),
      cacheWrite: lcWriteRaw === null ? lcIn : nonNeg(lcWriteRaw),
      out: nonNeg(lc.out ?? baseOut),
    };
  }

  return {
    ...entry,
    in: rates.in,
    cache: rates.cache,
    cacheWrite: rates.cacheWrite,
    out: rates.out,
    supportsOffPeak: entrySupportsOffPeak,
    peakRate: entrySupportsOffPeak ? pickOptionalWriteRate(entry.peak) : null,
    offPeakRate: entrySupportsOffPeak ? pickOptionalWriteRate(entry.offPeak) : null,
    longContextThreshold: threshold,
    longContextRate: entry.longContext ? pickRateWithWrite(entry.longContext) : null,
    period,
    offPeak,
    offPeakReason,
    holidayName,
    nextTransitionAt,
    longContextApplied,
    nonTimestamped: Boolean(nonTimestamped && entrySupportsOffPeak),
    rate: { in: rates.in, cache: rates.cache, out: rates.out },
  };
}

/* ------------------------------------------------------------------ */
/* Subscription catalogs + models.dev compaction / cache + overrides   */
/* ------------------------------------------------------------------ */

export const SUBSCRIPTION_META = Object.freeze({
  AGY: Object.freeze({ id: 'AGY', name: 'Antigravity', subtitle: 'Google AI Pro' }),
  GPT: Object.freeze({ id: 'GPT', name: 'Codex', subtitle: 'ChatGPT Plus' }),
  OPC: Object.freeze({ id: 'OPC', name: 'OpenCode', subtitle: 'OpenCode Go / Zen' }),
});

const LEGACY_OPENAI_MODEL_RE =
  /(davinci|whisper|tts|embedding|dall-e|dalle|realtime|healthcare|audio|image|transcribe|moderation|search|babbage|curie|ada)/i;
const MODERN_OPENAI_MODEL_RE = /^(gpt-[56]|o[34](\b|-|$)|codex)/i;

function dedupeCanonicalIds(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const id = normalizePricingModelId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeSubscriptionLists(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const pick = (upper, lower) => (Array.isArray(src[upper]) ? src[upper] : Array.isArray(src[lower]) ? src[lower] : []);
  return {
    AGY: dedupeCanonicalIds([...BUILTIN_SUBSCRIPTION_MODELS.AGY, ...pick('AGY', 'agy')]),
    GPT: dedupeCanonicalIds([...BUILTIN_SUBSCRIPTION_MODELS.GPT, ...pick('GPT', 'gpt')]),
    OPC: dedupeCanonicalIds([...BUILTIN_SUBSCRIPTION_MODELS.OPC, ...pick('OPC', 'opc')]),
  };
}

function extractSubscriptionsFromModelsDev(data, compacted) {
  const hasUpstreamPrice = (canonical) => {
    const entry = compacted?.[canonical] || BASELINE_ENTRIES.get(canonical);
    if (!entry) return false;
    const inRate = nonNeg(entry.in ?? entry.peak?.in);
    const outRate = nonNeg(entry.out ?? entry.peak?.out);
    return inRate > 0 || outRate > 0;
  };
  const agy = [...BUILTIN_SUBSCRIPTION_MODELS.AGY];
  const gpt = [...BUILTIN_SUBSCRIPTION_MODELS.GPT];
  const opc = [...BUILTIN_SUBSCRIPTION_MODELS.OPC];

  // AGY dynamically discovers newly published next-gen flagship models from
  // models.dev while keeping the curated baseline above. Restrict to Gemini 4/5/Helium
  // and Claude Opus/Sonnet 5 families so legacy 1.5/2.0/3.x models never leak in.
  for (const [providerId, pattern] of [
    ['google', /^gemini-(?:4-|5-|helium\b)/],
    ['anthropic', /^claude-(?:opus|sonnet)-5/],
  ]) {
    const models = data?.[providerId]?.models;
    if (!models || typeof models !== 'object') continue;
    for (const [rawId, info] of Object.entries(models)) {
      const canonical = normalizePricingModelId(rawId || info?.id);
      if (!canonical) continue;
      if (!pattern.test(canonical)) continue;
      if (hasUpstreamPrice(canonical)) agy.push(canonical);
    }
  }

  // OPC (OpenCode Go / Zen): channel model IDs are only listed when their
  // canonical upstream provider price resolves (never trust channel $0 prices).
  for (const providerId of ['opencode-go', 'opencode', 'opencode-zen']) {
    const models = data?.[providerId]?.models;
    if (!models || typeof models !== 'object') continue;
    for (const [rawId, info] of Object.entries(models)) {
      const canonical = normalizePricingModelId(rawId || info?.id);
      if (!canonical) continue;
      if (hasUpstreamPrice(canonical)) opc.push(canonical);
    }
  }

  // GPT (Codex / ChatGPT Plus): modern OpenAI chat / coding models only.
  const openaiModels = data?.openai?.models;
  if (openaiModels && typeof openaiModels === 'object') {
    for (const [rawId, info] of Object.entries(openaiModels)) {
      const canonical = normalizePricingModelId(rawId || info?.id);
      if (!canonical) continue;
      if (LEGACY_OPENAI_MODEL_RE.test(canonical)) continue;
      if (!MODERN_OPENAI_MODEL_RE.test(canonical)) continue;
      if (hasUpstreamPrice(canonical)) gpt.push(canonical);
    }
  }

  return {
    agy: dedupeCanonicalIds(agy),
    gpt: dedupeCanonicalIds(gpt),
    opc: dedupeCanonicalIds(opc),
  };
}

function compactModelsDev(data) {
  const compacted = {};
  const providerNames = {};
  if (!data || typeof data !== 'object') return compacted;

  for (const providerId of UPSTREAM_PROVIDERS) {
    const provider = data[providerId];
    if (!provider || typeof provider !== 'object') continue;
    const providerName = typeof provider.name === 'string' ? provider.name.trim() : '';
    if (providerName && !UNSAFE_STATIC_KEYS.has(providerId)) {
      providerNames[providerId] = providerName;
    }
    const models = provider.models && typeof provider.models === 'object' ? provider.models : null;
    if (!models) continue;

    for (const [rawId, info] of Object.entries(models)) {
      if (!info || typeof info !== 'object') continue;
      const canonical = normalizeCatalogModelId(rawId || info.id);
      if (!canonical) continue;
      const cost = info.cost && typeof info.cost === 'object' ? info.cost : {};
      const baseline = BASELINE_ENTRIES.get(canonical);
      // For DeepSeek baselines, rates live inside peak/offPeak (Flash publishes
      // offPeak base on models.dev; Pro/Chat publishes peak base). Inherit missing
      // fields from the matching baseline period instead of wiping them to 0.
      const deepseekBaselineRates =
        providerId === 'deepseek' && baseline
          ? DEEPSEEK_FLASH_RE.test(canonical)
            ? baseline.offPeak || baseline.peak || baseline
            : baseline.peak || baseline.offPeak || baseline
          : null;
      const rateFallback = deepseekBaselineRates || baseline || null;
      const inputRaw = finiteNum(cost.input, null);
      const outputRaw = finiteNum(cost.output, null);
      if (inputRaw === null && outputRaw === null) continue;
      const inputN = inputRaw !== null ? nonNeg(inputRaw) : nonNeg(rateFallback?.in ?? 0);
      const outputN = outputRaw !== null ? nonNeg(outputRaw) : nonNeg(rateFallback?.out ?? 0);
      if (inputN === 0 && outputN === 0) continue;
      const releaseDate =
        normalizeReleaseDate(info.release_date || info.last_updated) ||
        normalizeReleaseDate(baseline?.releaseDate);

      // Distinguish missing fields (undefined/null) from explicit zero. When
      // models.dev omits fields for a known baseline model, inherit the rule
      // fields instead of wiping cache_read/cache_write or long-context tiers.
      const cacheRaw = finiteNum(cost.cache_read ?? cost.cacheRead, null);
      const cacheRead =
        cacheRaw !== null
          ? nonNeg(cacheRaw)
          : rateFallback && rateFallback.cache !== undefined
            ? nonNeg(rateFallback.cache)
            : 0;
      const cacheWriteRaw = finiteNum(cost.cache_write ?? cost.cacheWrite, null);
      const cacheWriteVal =
        cacheWriteRaw !== null
          ? nonNeg(cacheWriteRaw)
          : rateFallback && rateFallback.cacheWrite !== undefined
            ? nonNeg(rateFallback.cacheWrite)
            : null;
      const displayName = typeof info.name === 'string' && info.name.trim()
        ? info.name.trim()
        : humanizeModelId(canonical);

      let longContextThreshold = null;
      let longContext = null;
      const tiers = Array.isArray(cost.tiers)
        ? cost.tiers
        : Array.isArray(info.tiers)
          ? info.tiers
          : [];
      for (const tier of tiers) {
        if (!tier || typeof tier !== 'object') continue;
        if (String(tier.type || '').toLowerCase() !== 'context') continue;
        const tierCost = tier.cost && typeof tier.cost === 'object' ? tier.cost : tier;
        const size = finiteNum(tier.size ?? tier.threshold ?? tier.context, null);
        if (size === null || size <= 0) continue;
        const tierIn = finiteNum(tierCost.input ?? tierCost.in, inputN);
        const tierOut = finiteNum(tierCost.output ?? tierCost.out, outputN);
        const tierCache = finiteNum(tierCost.cache_read ?? tierCost.cacheRead ?? tierCost.cache, cacheRead);
        const tierWrite = finiteNum(tierCost.cache_write ?? tierCost.cacheWrite, null);
        longContextThreshold = size;
        longContext = {
          in: nonNeg(tierIn),
          cache: nonNeg(tierCache),
          out: nonNeg(tierOut),
          ...(tierWrite !== null ? { cacheWrite: nonNeg(tierWrite) } : {}),
        };
        break;
      }
      if (!longContext && baseline?.longContext && baseline?.longContextThreshold) {
        longContextThreshold = baseline.longContextThreshold;
        longContext = { ...baseline.longContext };
      }

      let entry;
      if (providerId === 'deepseek') {
        const base = { in: inputN, cache: cacheRead, out: outputN };
        if (cacheWriteVal !== null) base.cacheWrite = cacheWriteVal;
        // models.dev publishes Flash at its Off-Peak base rate and Pro/Chat at
        // its Standard (Peak) rate. Derive both sides from the same base so
        // peak is always exactly 2x offPeak (including cacheWrite).
        const flash = DEEPSEEK_FLASH_RE.test(canonical);
        const offPeakRate = flash ? { ...base } : halfRates(base);
        const peakRate = flash ? doubleRates(base) : { ...base };
        entry = {
          in: base.in,
          cache: base.cache,
          ...(cacheWriteVal !== null ? { cacheWrite: cacheWriteVal } : {}),
          out: base.out,
          supportsOffPeak: true,
          peak: peakRate,
          offPeak: offPeakRate,
          provider: 'deepseek',
          displayName,
          releaseDate,
          source: 'models.dev',
          approx: false,
          ...(longContext ? { longContextThreshold, longContext } : {}),
        };
      } else {
        entry = {
          in: inputN,
          cache: cacheRead,
          ...(cacheWriteVal !== null ? { cacheWrite: cacheWriteVal } : {}),
          out: outputN,
          provider: providerId,
          displayName,
          releaseDate,
          supportsOffPeak: false,
          source: 'models.dev',
          approx: false,
          ...(longContext ? { longContextThreshold, longContext } : {}),
        };
      }
      compacted[canonical] = entry;
    }
  }
  // Attach the dynamic subscription catalog and upstream provider names
  // non-enumerably so callers can still iterate the compacted model map directly.
  try {
    Object.defineProperty(compacted, 'subscriptions', {
      value: extractSubscriptionsFromModelsDev(data, compacted),
      enumerable: false,
      configurable: true,
    });
  } catch {}
  try {
    Object.defineProperty(compacted, 'providerNames', {
      value: providerNames,
      enumerable: false,
      configurable: true,
    });
  } catch {}
  return compacted;
}

function normalizeProviderNameMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!id || UNSAFE_STATIC_KEYS.has(id)) continue;
    if (typeof value !== 'string') continue;
    const name = value.trim();
    if (!name) continue;
    out[id] = name;
  }
  return out;
}

function loadJsonFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, payload) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeOverrideRate(raw, fallbackIn = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const inRate = finiteNum(raw.in ?? raw.input, null);
  const outRate = finiteNum(raw.out ?? raw.output, null);
  if (inRate === null && outRate === null) return null;
  return {
    in: nonNeg(inRate ?? fallbackIn),
    cache: nonNeg(raw.cache ?? raw.cache_read ?? raw.cacheRead ?? 0),
    out: nonNeg(outRate ?? 0),
    ...(raw.cacheWrite !== undefined || raw.cache_write !== undefined
      ? { cacheWrite: nonNeg(raw.cacheWrite ?? raw.cache_write) }
      : {}),
  };
}

function normalizeOverrideEntry(id, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const peakRaw = raw.peak && typeof raw.peak === 'object' ? normalizeOverrideRate(raw.peak) : null;
  const offPeakRaw =
    raw.offPeak && typeof raw.offPeak === 'object'
      ? normalizeOverrideRate(raw.offPeak, peakRaw?.in ?? 0)
      : null;

  const overrideReleaseDate =
    normalizeReleaseDate(raw.releaseDate ?? raw.release_date) ||
    normalizeReleaseDate(BASELINE_ENTRIES.get(id)?.releaseDate);
  const explicitDisplayName =
    typeof raw.displayName === 'string' && raw.displayName.trim()
      ? raw.displayName.trim()
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : '';
  const hasCustomDisplayName = Boolean(explicitDisplayName);
  const resolvedOverrideDisplayName = explicitDisplayName || humanizeModelId(id);

  let base;
  if (peakRaw || offPeakRaw) {
    const peak = peakRaw || doubleRates(offPeakRaw);
    const offPeak = offPeakRaw || halfRates(peakRaw);
    return {
      supportsOffPeak: true,
      peak,
      offPeak,
      in: peak.in,
      cache: peak.cache,
      ...(peak.cacheWrite !== undefined ? { cacheWrite: peak.cacheWrite } : {}),
      out: peak.out,
      provider: typeof raw.provider === 'string' && raw.provider ? raw.provider : 'custom',
      displayName: resolvedOverrideDisplayName,
      hasCustomDisplayName,
      releaseDate: overrideReleaseDate,
      source: 'override',
      approx: false,
    };
  }

  base = normalizeOverrideRate(raw);
  if (!base) return null;
  const threshold = finiteNum(raw.longContextThreshold ?? raw.long_context_threshold, null);
  const lcRaw = raw.longContext ?? raw.long_context;
  const lc = lcRaw && typeof lcRaw === 'object' ? normalizeOverrideRate(lcRaw, base.in) : null;
  return {
    in: base.in,
    cache: base.cache,
    ...(base.cacheWrite !== undefined ? { cacheWrite: base.cacheWrite } : {}),
    out: base.out,
    provider: typeof raw.provider === 'string' && raw.provider ? raw.provider : 'custom',
    displayName: resolvedOverrideDisplayName,
    hasCustomDisplayName,
    releaseDate: overrideReleaseDate,
    supportsOffPeak: false,
    source: 'override',
    approx: false,
    ...(lc && threshold ? { longContextThreshold: threshold, longContext: lc } : {}),
  };
}

function extractOverrideMap(parsed) {
  if (!parsed || typeof parsed !== 'object') return {};
  if (parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)) {
    return parsed.models;
  }
  if (parsed.overrides && typeof parsed.overrides === 'object' && !Array.isArray(parsed.overrides)) {
    return parsed.overrides;
  }
  return parsed;
}

function normalizeOverrideFile(parsed) {
  const map = {};
  for (const [rawId, raw] of Object.entries(extractOverrideMap(parsed))) {
    const canonical = normalizePricingModelId(rawId);
    if (!canonical) continue;
    const entry = normalizeOverrideEntry(canonical, raw);
    if (entry) map[canonical] = entry;
  }
  return map;
}

/* ------------------------------------------------------------------ */
/* Network helpers                                                     */
/* ------------------------------------------------------------------ */

async function fetchJson(fetchFn, url, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FETCH_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort?.();
      } catch {}
      reject(new Error('timeout'));
    }, ms);
  });
  try {
    const init = { headers: { Accept: 'application/json' } };
    if (controller) init.signal = controller.signal;
    const res = await Promise.race([
      Promise.resolve().then(() => fetchFn(url, init)),
      timeoutPromise,
    ]);
    if (!res) throw new Error('no_response');
    if (res.ok === false || (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))) {
      throw new Error(`http_${res.status || 'error'}`);
    }
    if (typeof res.json === 'function') {
      return await Promise.race([Promise.resolve().then(() => res.json()), timeoutPromise]);
    }
    if (typeof res.text === 'function') {
      const text = await Promise.race([Promise.resolve().then(() => res.text()), timeoutPromise]);
      return JSON.parse(text);
    }
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchText(fetchFn, url, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FETCH_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort?.();
      } catch {}
      reject(new Error('timeout'));
    }, ms);
  });
  try {
    const init = { headers: { Accept: 'image/svg+xml,text/plain,*/*' } };
    if (controller) init.signal = controller.signal;
    const res = await Promise.race([
      Promise.resolve().then(() => fetchFn(url, init)),
      timeoutPromise,
    ]);
    if (!res) throw new Error('no_response');
    if (res.ok === false || (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))) {
      throw new Error(`http_${res.status || 'error'}`);
    }
    if (typeof res.text === 'function') {
      return await Promise.race([Promise.resolve().then(() => res.text()), timeoutPromise]);
    }
    return '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeHolidayDays(days) {
  if (!Array.isArray(days)) return null;
  const out = [];
  for (const day of days) {
    if (!day || typeof day !== 'object') continue;
    const date = String(day.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    out.push({
      date,
      name: typeof day.name === 'string' ? day.name : '',
      isOffDay: Boolean(day.isOffDay),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* First-party real-time subscription discovery helpers                */
/* ------------------------------------------------------------------ */

const EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_PAREN_SUFFIX_RE = new RegExp(
  `\\s*\\(\\s*${MODEL_TIER_PAREN_TOKEN}\\s*\\)\\s*$`,
  'i',
);
const AGY_NON_MODEL_LINE_RE =
  /^(?:fetching|error|warn|warning|fatal|failed|usage|help|note|hint|info|available|models?|id|loading|timeout)\b/i;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cleanOfficialDisplayLabel(rawLabel) {
  return String(rawLabel ?? '').trim().replace(EFFORT_PAREN_SUFFIX_RE, '').trim();
}

function sanitizeDisplayNameMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (typeof rawValue !== 'string') continue;
    const name = rawValue.trim();
    if (!name) continue;
    const canonical = normalizePricingModelId(rawKey);
    if (!canonical || UNSAFE_OBJECT_KEYS.has(canonical)) continue;
    if (Object.prototype.hasOwnProperty.call(out, canonical)) continue;
    out[canonical] = name;
  }
  return out;
}

/**
 * Parse `agy models` CLI stdout into canonical AGY model IDs + live official
 * display names (cleaned of trailing effort qualifiers).
 *
 * @param {string} stdout
 * @returns {{ models: string[], displayNames: Record<string, string> }}
 */
export function parseAgyModelsDetailed(stdout) {
  const text = String(stdout ?? '');
  if (!text.trim()) return { models: [], displayNames: {} };
  const models = [];
  const displayNames = {};
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || AGY_NON_MODEL_LINE_RE.test(line)) continue;
    const match = line.match(/^(\S+)(?:\s+(.*))?$/);
    const firstCol = match?.[1]?.trim() || '';
    if (!firstCol || !firstCol.includes('-') || !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(firstCol)) {
      continue;
    }
    if (/orchestrator/i.test(firstCol)) continue;
    const stripped = firstCol.replace(EFFORT_SUFFIX_RE, '');
    const canonical = normalizePricingModelId(stripped);
    if (!canonical) continue;

    const rawLabel = (match?.[2] || '').trim();
    const cleanLabel = cleanOfficialDisplayLabel(rawLabel);
    if (cleanLabel && !Object.prototype.hasOwnProperty.call(displayNames, canonical)) {
      displayNames[canonical] = cleanLabel;
    }

    if (seen.has(canonical)) continue;
    seen.add(canonical);
    models.push(canonical);
  }
  return { models, displayNames };
}

/**
 * Parse `agy models` CLI stdout into canonical AGY model IDs.
 *
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseAgyModelsOutput(stdout) {
  return parseAgyModelsDetailed(stdout).models;
}

/**
 * Read visible Codex models + live official display names from
 * `~/.codex/models_cache.json`.
 *
 * @param {string | null | undefined} codexDir
 * @returns {{ models: string[], displayNames: Record<string, string> }}
 */
export function readCodexLiveModelsDetailed(codexDir) {
  if (!codexDir || typeof codexDir !== 'string') return { models: [], displayNames: {} };
  const cacheFile = path.join(codexDir, 'models_cache.json');
  const parsed = loadJsonFile(cacheFile);
  const models = Array.isArray(parsed?.models) ? parsed.models : [];
  if (models.length === 0) return { models: [], displayNames: {} };
  const out = [];
  const displayNames = {};
  const seen = new Set();
  for (const item of models) {
    if (!item || typeof item !== 'object') continue;
    if (String(item.visibility || '').toLowerCase() === 'hide') continue;
    const rawId = String(item.slug || item.id || '').trim();
    if (!rawId) continue;
    const canonical = normalizePricingModelId(rawId);
    if (!canonical) continue;
    const cleanName =
      [item.display_name, item.name]
        .filter((value) => typeof value === 'string')
        .map((value) => cleanOfficialDisplayLabel(value))
        .find(
          (value) =>
            value &&
            value !== rawId &&
            value !== humanizeModelId(canonical),
        ) || '';
    if (
      cleanName &&
      !UNSAFE_OBJECT_KEYS.has(canonical) &&
      !Object.prototype.hasOwnProperty.call(displayNames, canonical)
    ) {
      displayNames[canonical] = cleanName;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return { models: out, displayNames };
}

/**
 * Read visible Codex models from `~/.codex/models_cache.json`.
 *
 * @param {string | null | undefined} codexDir
 * @returns {string[]}
 */
export function readCodexLiveModels(codexDir) {
  return readCodexLiveModelsDetailed(codexDir).models;
}

/**
 * Parse `opencode models` CLI stdout into canonical OPC (Go + Zen) model IDs
 * plus optional live official display names when present in a second column.
 *
 * @param {string} stdout
 * @returns {{ models: string[], displayNames: Record<string, string> }}
 */
export function parseOpenCodeModelsDetailed(stdout) {
  const text = String(stdout ?? '');
  if (!text.trim()) return { models: [], displayNames: {} };
  const out = [];
  const displayNames = {};
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+/);
    const firstCol = (parts[0] || '').trim().split(/\s+/)[0]?.trim() || '';
    if (!/^(?:opencode-go|opencode|opencode-zen)\//i.test(firstCol)) continue;
    let canonical = normalizeCatalogModelId(firstCol) || normalizePricingModelId(firstCol);
    if (!canonical) continue;
    if (/(?:-ultra-fast|-fast)$/i.test(canonical)) {
      const base = canonical.replace(/(?:-ultra-fast|-fast)$/i, '');
      if (base) canonical = base;
    }
    const labelCol = parts.length > 1 ? parts.slice(1).join(' ').trim() : '';
    const cleanedLabel = labelCol
      ? labelCol.replace(MODEL_LABEL_TIER_PAREN_RE, '').replace(/\s+/g, ' ').trim()
      : '';
    if (cleanedLabel && cleanedLabel.toLowerCase() !== canonical && !displayNames[canonical]) {
      displayNames[canonical] = cleanedLabel;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return { models: out, displayNames };
}

/**
 * Parse `opencode models` CLI stdout into canonical OPC (Go + Zen) model IDs.
 *
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseOpenCodeModelsOutput(stdout) {
  return parseOpenCodeModelsDetailed(stdout).models;
}

function killChildTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {}
}

function defaultExecCommand(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const file = isWin ? 'cmd.exe' : cmd;
    const fileArgs = isWin ? ['/d', '/s', '/c', `${cmd} ${args.join(' ')}`] : args;
    const maxBuffer = 2 * 1024 * 1024;
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let child;
    try {
      child = spawn(file, fileArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            killChildTree(child);
            finish(new Error(`${cmd} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        killChildTree(child);
        finish(new Error(`${cmd} stdout exceeded maxBuffer`));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        killChildTree(child);
        finish(new Error(`${cmd} stderr exceeded maxBuffer`));
        return;
      }
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      killChildTree(child);
      finish(err);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(`${cmd} exited with code ${code}`));
        return;
      }
      finish(null, { stdout, stderr });
    });
  });
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

function buildHolidayMapFromYears(yearsData) {
  const map = new Map();
  for (const days of Object.values(yearsData)) {
    if (!Array.isArray(days)) continue;
    for (const day of days) {
      if (!day || !day.date) continue;
      map.set(day.date, {
        date: day.date,
        isOffDay: Boolean(day.isOffDay),
        name: day.name || '',
      });
    }
  }
  return map;
}

export function createPricingRegistry(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const dataDir = typeof opts.dataDir === 'string' && opts.dataDir.trim() ? opts.dataDir.trim() : null;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const fetchFn =
    typeof opts.fetchFn === 'function'
      ? opts.fetchFn
      : typeof opts.fetchImpl === 'function'
        ? opts.fetchImpl
        : null;
  const disableAutoSync = opts.disableAutoSync === true;
  const modelsUrl = typeof opts.modelsUrl === 'string' && opts.modelsUrl ? opts.modelsUrl : MODELS_DEV_API_URL;
  const overridesPath = opts.overridesPath || (dataDir ? path.join(dataDir, 'pricing-overrides.json') : null);
  const modelsCachePath = opts.modelsCachePath || (dataDir ? path.join(dataDir, 'pricing-registry-cache.json') : null);
  const holidaysCachePath =
    opts.holidaysCachePath || (dataDir ? path.join(dataDir, 'cn-holidays-cache.json') : null);
  const liveSubsCachePath =
    opts.liveSubsCachePath || (dataDir ? path.join(dataDir, 'subscription-models-cache.json') : null);
  const brandLogosCachePath =
    opts.brandLogosCachePath || (dataDir ? path.join(dataDir, 'brand-logos-cache.json') : null);
  const codexDir =
    typeof opts.codexDir === 'string' && opts.codexDir.trim()
      ? opts.codexDir.trim()
      : disableAutoSync
        ? null
        : path.join(os.homedir(), '.codex');
  const liveSubExec =
    opts.liveSubExec === null
      ? null
      : typeof opts.liveSubExec === 'function'
        ? opts.liveSubExec
        : typeof opts.execImpl === 'function'
          ? opts.execImpl
          : disableAutoSync
            ? null
            : defaultExecCommand;
  const liveSubTimeoutMs =
    Number.isFinite(opts.liveSubTimeoutMs) && opts.liveSubTimeoutMs > 0
      ? opts.liveSubTimeoutMs
      : DEFAULT_LIVE_SUB_TIMEOUT_MS;
  const fetchTimeoutMs =
    Number.isFinite(opts.fetchTimeoutMs) && opts.fetchTimeoutMs > 0
      ? opts.fetchTimeoutMs
      : DEFAULT_FETCH_TIMEOUT_MS;

  let pricingVersion = 0;
  let modelsEntries = new Map();
  let modelsSubscriptions = normalizeSubscriptionLists(null);
  let modelsProviderNames = {};
  let modelsSyncedAtMs = null;
  let modelsSource = 'baseline';
  let brandLogosPlatforms = { agy: null, gpt: null, opc: null };
  let brandLogosProviders = {};
  let brandLogosSyncedAtMs = null;
  let brandLogosLastFailedAtMs = null;
  let brandLogosSource = 'builtin';
  let brandLogosRefreshGen = 0;
  let liveSubscriptions = { AGY: null, GPT: null, OPC: null };
  let liveDisplayNamesByPlatform = { AGY: {}, GPT: {}, OPC: {}, legacy: {} };
  let liveDisplayNames = {};
  let liveCliNameToId = new Map();
  let modelsDevNameToId = new Map();
  let liveSubSources = { AGY: null, GPT: null, OPC: null };
  let liveSubMeta = {
    AGY: { syncedAtMs: null, lastFailedAtMs: null },
    GPT: { syncedAtMs: null, lastFailedAtMs: null },
    OPC: { syncedAtMs: null, lastFailedAtMs: null },
  };
  let modelsRefreshGen = 0;
  let liveSubsRefreshGen = 0;
  let overridesEntries = new Map();
  let overridesSignature = null;
  let lastOverrideCheckAt = 0;
  let overridesBatchDepth = 0;
  let holidayYearsCache = {};
  let holidayYearMeta = {};
  let holidaySyncedAtMs = null;
  const observedYears = new Set();
  let inflightRefresh = null;

  let mergedHolidayMapCache = null;
  let holidayStateVersion = 0;

  function bumpPricingVersion() {
    pricingVersion += 1;
  }

  function rebuildLiveDisplayNames() {
    const merged = {};
    for (const bucket of ['legacy', 'OPC', 'GPT', 'AGY']) {
      const map = liveDisplayNamesByPlatform[bucket];
      if (!map || typeof map !== 'object') continue;
      for (const [k, v] of Object.entries(map)) {
        if (typeof v === 'string' && v.trim() && !UNSAFE_OBJECT_KEYS.has(k)) {
          merged[k] = v.trim();
        }
      }
    }
    liveDisplayNames = merged;
    const nextLiveIndex = new Map();
    for (const [id, name] of Object.entries(merged)) {
      const key = normalizeModelLabelKey(name);
      if (!key || UNSAFE_OBJECT_KEYS.has(key)) continue;
      if (!nextLiveIndex.has(key)) nextLiveIndex.set(key, id);
    }
    liveCliNameToId = nextLiveIndex;
  }

  function rebuildModelsDevNameIndex() {
    const nextIndex = new Map();
    const releaseDates = new Map();
    for (const [id, entry] of modelsEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const key = normalizeModelLabelKey(entry.displayName);
      if (!key || UNSAFE_OBJECT_KEYS.has(key)) continue;
      const releaseDate = normalizeReleaseDate(entry.releaseDate) || '';
      if (!nextIndex.has(key)) {
        nextIndex.set(key, id);
        releaseDates.set(key, releaseDate);
        continue;
      }
      const prevDate = releaseDates.get(key) || '';
      if (releaseDate && releaseDate > prevDate) {
        nextIndex.set(key, id);
        releaseDates.set(key, releaseDate);
      }
    }
    modelsDevNameToId = nextIndex;
  }

  function replacePlatformLiveDisplayNames(platformKey, map, activeModels = null) {
    const prevModels = Array.isArray(liveSubscriptions[platformKey]) ? liveSubscriptions[platformKey] : [];
    const nextModels = Array.isArray(activeModels) ? activeModels : prevModels;
    const sanitized = sanitizeDisplayNameMap(map);
    const activeSet = Array.isArray(nextModels) && nextModels.length > 0 ? new Set(nextModels) : null;
    const filtered = {};
    for (const [k, v] of Object.entries(sanitized)) {
      if (!activeSet || activeSet.has(k)) filtered[k] = v;
    }
    if (liveDisplayNamesByPlatform.legacy && typeof liveDisplayNamesByPlatform.legacy === 'object') {
      for (const id of [...prevModels, ...nextModels]) {
        delete liveDisplayNamesByPlatform.legacy[id];
      }
    }
    liveDisplayNamesByPlatform[platformKey] = filtered;
    rebuildLiveDisplayNames();
  }

  function recomputeHolidayMap() {
    const yearsData = {};
    for (const [year, days] of Object.entries(BUILTIN_CN_HOLIDAYS)) {
      yearsData[year] = days;
    }
    for (const [year, days] of Object.entries(holidayYearsCache)) {
      if (Array.isArray(days)) yearsData[year] = days;
    }
    mergedHolidayMapCache = buildHolidayMapFromYears(yearsData);
    holidayStateVersion += 1;
    return yearsData;
  }

  function loadOverridesFromDisk() {
    if (!overridesPath) {
      if (overridesEntries.size > 0) {
        overridesEntries = new Map();
        overridesSignature = null;
        bumpPricingVersion();
      }
      return false;
    }
    let stat = null;
    try {
      stat = fs.statSync(overridesPath);
    } catch {
      stat = null;
    }
    const sig = stat ? `${Math.floor(stat.mtimeMs)}:${stat.size}` : null;
    if (sig === overridesSignature) return false;
    const hadPrevious = overridesSignature !== null || overridesEntries.size > 0;
    overridesSignature = sig;
    const parsed = sig ? loadJsonFile(overridesPath) : null;
    const map = normalizeOverrideFile(parsed);
    overridesEntries = new Map(Object.entries(map));
    if (hadPrevious || sig !== null) bumpPricingVersion();
    return true;
  }

  function loadFromDisk() {
    if (modelsCachePath) {
      const cached = loadJsonFile(modelsCachePath);
      const cacheVersion = Number(cached?.version);
      // v1 lacked releaseDate metadata and is discarded; v2+ entries stay usable
      // as cold-start data, but stale schemas refresh immediately.
      const cacheBaseValid = Number.isFinite(cacheVersion) && cacheVersion >= 2;
      if (
        cached &&
        typeof cached === 'object' &&
        cacheBaseValid &&
        cached.models &&
        typeof cached.models === 'object'
      ) {
        const map = new Map();
        for (const [id, raw] of Object.entries(cached.models)) {
          if (!raw || typeof raw !== 'object') continue;
          map.set(id, {
            ...raw,
            releaseDate: normalizeReleaseDate(raw.releaseDate),
            source: 'models.dev',
            approx: false,
          });
        }
        if (map.size > 0) {
          modelsEntries = map;
          rebuildModelsDevNameIndex();
          modelsSubscriptions = normalizeSubscriptionLists(cached.subscriptions);
          modelsProviderNames = normalizeProviderNameMap(cached.providerNames);
          modelsSource = 'models.dev';
          const hasProviderNames =
            cached.providerNames &&
            typeof cached.providerNames === 'object' &&
            !Array.isArray(cached.providerNames);
          const schemaCurrent = cacheVersion === CACHE_SCHEMA_VERSION && Boolean(hasProviderNames);
          const synced = Date.parse(String(cached.syncedAt || ''));
          modelsSyncedAtMs = schemaCurrent && Number.isFinite(synced) ? synced : null;
        }
      }
    }
    if (holidaysCachePath) {
      const cached = loadJsonFile(holidaysCachePath);
      if (cached && typeof cached === 'object') {
        const years =
          cached.years && typeof cached.years === 'object' ? cached.years : null;
        if (years) {
          const clean = {};
          for (const [year, days] of Object.entries(years)) {
            const normalized = normalizeHolidayDays(days);
            if (normalized && normalized.length > 0) clean[String(year)] = normalized;
          }
          holidayYearsCache = clean;
        }
        const synced = Date.parse(String(cached.syncedAt || ''));
        holidaySyncedAtMs = Number.isFinite(synced) ? synced : null;
        if (cached.yearMeta && typeof cached.yearMeta === 'object') {
          const meta = {};
          for (const [year, rawMeta] of Object.entries(cached.yearMeta)) {
            if (!rawMeta || typeof rawMeta !== 'object') continue;
            const fetched = Date.parse(String(rawMeta.fetchedAt || ''));
            const failed = Date.parse(String(rawMeta.lastFailedAt || ''));
            meta[String(year)] = {
              fetchedAt: Number.isFinite(fetched) ? fetched : null,
              lastFailedAt: Number.isFinite(failed) ? failed : null,
            };
          }
          holidayYearMeta = meta;
        } else if (holidaySyncedAtMs !== null) {
          const meta = {};
          for (const year of Object.keys(holidayYearsCache)) {
            meta[year] = { fetchedAt: holidaySyncedAtMs, lastFailedAt: null };
          }
          holidayYearMeta = meta;
        }
      }
    }
    if (liveSubsCachePath) {
      const cached = loadJsonFile(liveSubsCachePath);
      if (cached && typeof cached === 'object') {
        const liveCacheVersion = Number(cached.version);
        const hasDisplayNamesByPlatform =
          cached.displayNamesByPlatform &&
          typeof cached.displayNamesByPlatform === 'object' &&
          !Array.isArray(cached.displayNamesByPlatform);
        const liveSchemaCurrent =
          Number.isFinite(liveCacheVersion) &&
          liveCacheVersion >= LIVE_SUBS_CACHE_SCHEMA_VERSION &&
          Boolean(hasDisplayNamesByPlatform);
        if (hasDisplayNamesByPlatform) {
          for (const key of ['AGY', 'GPT', 'OPC']) {
            liveDisplayNamesByPlatform[key] = sanitizeDisplayNameMap(cached.displayNamesByPlatform[key]);
          }
          liveDisplayNamesByPlatform.legacy = {};
        } else if (cached.displayNames !== undefined) {
          liveDisplayNamesByPlatform.legacy = sanitizeDisplayNameMap(cached.displayNames);
        }
        if (cached.subscriptions && typeof cached.subscriptions === 'object') {
          const topSynced = Date.parse(String(cached.syncedAt || ''));
          for (const key of ['AGY', 'GPT', 'OPC']) {
            const list = cached.subscriptions[key];
            if (Array.isArray(list) && list.length > 0) {
              liveSubscriptions[key] = dedupeCanonicalIds(list);
              liveSubSources[key] = typeof cached.sources?.[key] === 'string' ? cached.sources[key] : 'cache';
              if (liveSchemaCurrent) {
                const hasPerMeta =
                  cached.meta &&
                  typeof cached.meta === 'object' &&
                  Object.prototype.hasOwnProperty.call(cached.meta, key);
                const perSynced = Date.parse(String(cached.meta?.[key]?.syncedAt || ''));
                liveSubMeta[key].syncedAtMs = Number.isFinite(perSynced)
                  ? perSynced
                  : hasPerMeta
                    ? null
                    : Number.isFinite(topSynced)
                      ? topSynced
                      : null;
              } else {
                liveSubMeta[key].syncedAtMs = null;
                liveSubMeta[key].lastFailedAtMs = null;
              }
            }
          }
        }
        // Legacy/outdated subscription caches are cold-start fallbacks only:
        // never let their old syncedAt lock out immediate live CLI refresh.
        if (!liveSchemaCurrent) {
          for (const key of ['AGY', 'GPT', 'OPC']) {
            liveSubMeta[key].syncedAtMs = null;
            liveSubMeta[key].lastFailedAtMs = null;
          }
        }
        rebuildLiveDisplayNames();
      }
    }
    if (brandLogosCachePath) {
      const cached = loadJsonFile(brandLogosCachePath);
      if (cached && typeof cached === 'object') {
        const versionOk = Number(cached.version) === BRAND_LOGOS_CACHE_SCHEMA_VERSION;
        if (versionOk) {
          const nextPlatforms = { agy: null, gpt: null, opc: null };
          const nextProviders = {};
          let any = false;
          if (cached.platforms && typeof cached.platforms === 'object') {
            for (const key of ['agy', 'gpt', 'opc']) {
              const raw = cached.platforms[key];
              if (typeof raw !== 'string') continue;
              if (hashSvgText(raw) === KNOWN_PLACEHOLDER_SVG_SHA256) continue;
              const clean = sanitizeBrandSvg(raw);
              if (clean) {
                nextPlatforms[key] = clean;
                any = true;
              }
            }
          }
          if (cached.providers && typeof cached.providers === 'object' && !Array.isArray(cached.providers)) {
            for (const [id, raw] of Object.entries(cached.providers)) {
              if (!id || UNSAFE_OBJECT_KEYS.has(id) || typeof raw !== 'string') continue;
              if (hashSvgText(raw) === KNOWN_PLACEHOLDER_SVG_SHA256) continue;
              const clean = sanitizeBrandSvg(raw);
              if (clean) {
                nextProviders[id] = clean;
                any = true;
              }
            }
          }
          if (any) {
            brandLogosPlatforms = nextPlatforms;
            brandLogosProviders = nextProviders;
            const synced = Date.parse(String(cached.syncedAt || ''));
            const allPlatformsLoaded = ['agy', 'gpt', 'opc'].every(
              (k) => typeof nextPlatforms[k] === 'string' && nextPlatforms[k].length > 0,
            );
            brandLogosSyncedAtMs = allPlatformsLoaded && Number.isFinite(synced) ? synced : null;
            brandLogosSource = 'upstream';
          }
        }
      }
    }
    if (codexDir) {
      const codexLive = readCodexLiveModelsDetailed(codexDir);
      if (codexLive.models.length > 0) {
        liveSubscriptions.GPT = codexLive.models;
        liveSubSources.GPT = 'codex_cache';
        replacePlatformLiveDisplayNames('GPT', codexLive.displayNames, codexLive.models);
      }
    }
    loadOverridesFromDisk();
    recomputeHolidayMap();
  }

  loadFromDisk();

  function refreshOverridesIfChanged(force = false) {
    if (!overridesPath) return;
    if (force) {
      lastOverrideCheckAt = Date.now();
      loadOverridesFromDisk();
      return;
    }
    const nowReal = Date.now();
    if (lastOverrideCheckAt && nowReal - lastOverrideCheckAt < OVERRIDES_CHECK_INTERVAL_MS) {
      // If the override file has never been observed, keep cheaply detecting
      // its creation so a newly added override takes effect immediately.
      if (overridesSignature !== null) return;
      try {
        if (!fs.existsSync(overridesPath)) return;
      } catch {
        return;
      }
    }
    lastOverrideCheckAt = nowReal;
    loadOverridesFromDisk();
  }

  function resolveEntryCanonical(canonicalId, rawModel = '') {
    if (overridesBatchDepth === 0) refreshOverridesIfChanged();
    const lookupExact = (id) => {
      if (!id) return null;
      if (overridesEntries.has(id)) return overridesEntries.get(id);
      if (modelsEntries.has(id)) return modelsEntries.get(id);
      if (BASELINE_ENTRIES.has(id)) return BASELINE_ENTRIES.get(id);
      return null;
    };
    const exact = lookupExact(canonicalId);
    if (exact) return exact;
    if (canonicalId && /(?:-ultra-fast|-fast)$/i.test(canonicalId)) {
      const baseId = canonicalId.replace(/(?:-ultra-fast|-fast)$/i, '');
      const baseMatch = lookupExact(baseId);
      if (baseMatch) return baseMatch;
    }
    for (const fallback of PREFIX_FALLBACKS) {
      if (canonicalId && fallback.pattern.test(canonicalId)) {
        return {
          ...fallback.rates,
          provider: fallback.provider,
          displayName: fallback.displayName,
          releaseDate: '',
          supportsOffPeak: false,
          source: 'baseline',
          approx: false,
          isPrefixFallback: true,
        };
      }
    }
    return fallbackEntry(rawModel || canonicalId);
  }

  function applyLiveDisplayName(entry, matchedId) {
    if (!entry || typeof entry !== 'object') return entry;
    if (entry.source === 'fallback') return entry;
    if (entry.hasCustomDisplayName) return entry;
    const liveName =
      matchedId && typeof liveDisplayNames[matchedId] === 'string'
        ? liveDisplayNames[matchedId].trim()
        : '';
    if (!liveName) return entry;
    return { ...entry, displayName: liveName };
  }

  function resolveEntryForInput(rawModel) {
    if (overridesBatchDepth === 0) refreshOverridesIfChanged();
    const raw = String(rawModel ?? '');
    const basicId = normalizeBasicModelId(raw);
    const cleanLabel = normalizeModelLabelKey(raw);

    // Rank 1: direct catalog key — real-time upstream keys always win over
    // legacy static aliases.
    if (basicId) {
      if (overridesEntries.has(basicId)) {
        return {
          canonicalId: basicId,
          entry: applyLiveDisplayName(overridesEntries.get(basicId), basicId),
        };
      }
      if (modelsEntries.has(basicId)) {
        return {
          canonicalId: basicId,
          entry: applyLiveDisplayName(modelsEntries.get(basicId), basicId),
        };
      }
    }

    // Rank 2: models.dev official display-name reverse index.
    if (cleanLabel) {
      const modelsDevId = modelsDevNameToId.get(cleanLabel);
      if (modelsDevId) {
        const entry = overridesEntries.get(modelsDevId) || modelsEntries.get(modelsDevId);
        if (entry) {
          return {
            canonicalId: modelsDevId,
            entry: applyLiveDisplayName(entry, modelsDevId),
          };
        }
      }
    }

    // Rank 3: live CLI official display-name reverse index.
    if (cleanLabel) {
      const liveId = liveCliNameToId.get(cleanLabel);
      if (liveId) {
        const entry =
          overridesEntries.get(liveId) ||
          modelsEntries.get(liveId) ||
          BASELINE_ENTRIES.get(liveId);
        if (entry) {
          return {
            canonicalId: liveId,
            entry: applyLiveDisplayName(entry, liveId),
          };
        }
      }
    }

    // Rank 3.5: direct baseline hit by basicId (handles dot-versioned labels like
    // "DeepSeek V4.1 Flash (Free)" / "GPT-6.3 Astra" cleanly before legacy dot->hyphen rewrite).
    if (basicId && BASELINE_ENTRIES.has(basicId)) {
      return {
        canonicalId: basicId,
        entry: applyLiveDisplayName(BASELINE_ENTRIES.get(basicId), basicId),
      };
    }

    // Rank 4: legacy normalization + lookup chain (kept for compatibility).
    const fallbackCanonical = normalizePricingModelId(raw);
    const fallbackEntryMatch = resolveEntryCanonical(fallbackCanonical, raw);
    let liveKey = fallbackCanonical;
    if (
      fallbackEntryMatch &&
      fallbackEntryMatch.source !== 'fallback' &&
      !overridesEntries.has(fallbackCanonical) &&
      !modelsEntries.has(fallbackCanonical) &&
      !BASELINE_ENTRIES.has(fallbackCanonical) &&
      /(?:-ultra-fast|-fast)$/i.test(fallbackCanonical)
    ) {
      const baseId = fallbackCanonical.replace(/(?:-ultra-fast|-fast)$/i, '');
      if (overridesEntries.has(baseId) || modelsEntries.has(baseId) || BASELINE_ENTRIES.has(baseId)) {
        liveKey = baseId;
      }
    }
    return {
      canonicalId: fallbackCanonical,
      entry: applyLiveDisplayName(fallbackEntryMatch, liveKey),
    };
  }

  const BASELINE_EXPLICIT_DISPLAY_NAME_IDS = new Set(
    Object.entries(BUILTIN_PRICING_BASELINE)
      .filter(([, raw]) => typeof raw?.displayName === 'string' && raw.displayName.trim())
      .map(([id]) => id),
  );

  function formatModelDisplayName(rawModel) {
    const rawText = String(rawModel ?? '').trim();
    if (!rawText) return '';
    if (/^orchestrator\b/i.test(rawText) && /\([^)]*\)/.test(rawText)) {
      return rawText;
    }

    const normalizedText = collapseTrailingTierParens(rawText);
    const tierMatch = normalizedText.match(MODEL_TRAILING_TIER_PAREN_CAPTURE_RE);
    const tierSuffix = tierMatch ? ` (${tierMatch[1].slice(1, -1).trim()})` : '';
    const withoutTier = tierMatch
      ? normalizedText.slice(0, normalizedText.length - tierMatch[0].length).trimEnd()
      : normalizedText;
    const hasFreeSuffix =
      MODEL_FREE_SUFFIX_RE.test(normalizedText) || MODEL_FREE_SUFFIX_RE.test(withoutTier);

    const basicId = normalizeBasicModelId(withoutTier);
    const cleanLabel = normalizeModelLabelKey(normalizedText);
    const { canonicalId, entry } = resolveEntryForInput(normalizedText);

    // Check unpriced live CLI models first when pricing fell back to fallback/prefix.
    let directLiveName = '';
    if (basicId && typeof liveDisplayNames[basicId] === 'string' && liveDisplayNames[basicId].trim()) {
      directLiveName = liveDisplayNames[basicId].trim();
    } else if (cleanLabel) {
      const liveId = liveCliNameToId.get(cleanLabel);
      if (liveId && typeof liveDisplayNames[liveId] === 'string' && liveDisplayNames[liveId].trim()) {
        directLiveName = liveDisplayNames[liveId].trim();
      }
    }

    let baseName = '';
    if (entry && entry.source !== 'fallback' && !entry.isPrefixFallback) {
      const liveName =
        !entry.hasCustomDisplayName && canonicalId && typeof liveDisplayNames[canonicalId] === 'string'
          ? liveDisplayNames[canonicalId].trim()
          : '';
      const hasOfficialName =
        Boolean(entry.hasCustomDisplayName) ||
        Boolean(liveName) ||
        entry.source === 'models.dev' ||
        entry.source === 'override' ||
        (entry.source === 'baseline' &&
          (BASELINE_EXPLICIT_DISPLAY_NAME_IDS.has(canonicalId) ||
            BASELINE_EXPLICIT_DISPLAY_NAME_IDS.has(
              String(canonicalId || '').replace(/(?:-ultra-fast|-fast)$/i, ''),
            )));
      if (hasOfficialName) {
        baseName = String(
          entry.hasCustomDisplayName ? entry.displayName : liveName || entry.displayName || '',
        ).trim();
      }
    } else if (directLiveName) {
      baseName = directLiveName;
    }

    if (!baseName) return normalizedText;

    let out = baseName;
    const tierRaw = tierMatch ? tierMatch[1].slice(1, -1).trim() : '';
    const tierParsed = parseModelTierParenInner(tierRaw);
    const tierIsFreeOnly = tierParsed.free && !tierParsed.effort;
    const tierCombinedMatch = tierRaw.match(/^free\s*·\s*(.+)$/i);
    const tierEffort = tierParsed.effort;
    const tierParen = tierRaw
      ? tierParsed.free
        ? tierEffort
          ? `(Free · ${tierEffort})`
          : '(Free)'
        : `(${tierEffort})`
      : '';
    const hasEffortTier = Boolean(tierEffort);
    const hasFreeAlready = /free/i.test(baseName) || /free/i.test(tierRaw);
    const baseEndsWithFreeParen = /\(\s*free\s*\)\s*$/i.test(out);
    let tierEmitted = false;
    if (hasFreeSuffix && !hasFreeAlready && !tierCombinedMatch) {
      if (hasEffortTier) {
        out += ` (Free · ${tierEffort})`;
        tierEmitted = true;
      } else {
        out += ' (Free)';
      }
    }
    if (tierParen) {
      if (tierEmitted) {
        // Free + effort suffix was already merged into one canonical paren.
      } else if (tierCombinedMatch) {
        const cleaned = out.replace(/\s*\(\s*free\s*\)\s*$/i, '');
        if (!/free/i.test(cleaned)) out = `${cleaned} ${tierParen}`;
      } else if (tierIsFreeOnly) {
        if (!baseEndsWithFreeParen) out += ` ${tierParen}`;
      } else if (baseEndsWithFreeParen) {
        out = out.replace(/\s*\(\s*free\s*\)\s*$/i, ` (Free · ${tierEffort})`);
      } else {
        out += ` ${tierParen}`;
      }
    }
    return out;
  }

  function resolveModelPricing(model, resolveOptions = {}) {
    const ropt = resolveOptions && typeof resolveOptions === 'object' ? resolveOptions : {};
    const { canonicalId, entry } = resolveEntryForInput(model);
    const rawTs = ropt.timestampMs;
    const ts = Number.isFinite(Number(rawTs)) ? Number(rawTs) : null;
    const nonTimestamped = ropt.nonTimestamped === true;
    if (ts !== null && !nonTimestamped) {
      const year = beijingParts(ts).year;
      if (Number.isFinite(year)) observedYears.add(year);
    }
    const holidayMap = ropt.holidayMap !== undefined ? ropt.holidayMap : mergedHolidayMapCache;
    const effective = computeEffective(entry, {
      timestampMs: ts !== null ? ts : nowFn(),
      contextTokens: ropt.contextTokens,
      holidayMap,
      nonTimestamped,
    });
    return {
      ...effective,
      canonicalId,
      id: canonicalId,
      pool: ropt.pool || '',
    };
  }

  function estimateCallCost(params = {}) {
    const p = params && typeof params === 'object' ? params : {};
    const inTok = nonNeg(p.inTok ?? p.inputTokens ?? p.input_tokens ?? p.input ?? p.in);
    const cacheRead = nonNeg(
      p.cacheRead ?? p.cache_read ?? p.cachedInputTokens ?? p.cached_input_tokens ?? p.cache,
    );
    const cacheWrite = nonNeg(p.cacheWrite ?? p.cache_write ?? p.cacheCreationInputTokens);
    const outTok = nonNeg(
      p.outTok ?? p.outputTokens ?? p.output_tokens ?? p.output ?? p.out,
    );
    const contextTokens =
      p.contextTokens !== undefined && Number.isFinite(Number(p.contextTokens))
        ? nonNeg(p.contextTokens)
        : inTok + cacheRead + cacheWrite;
    const resolved = resolveModelPricing(p.model, {
      timestampMs: p.timestampMs,
      contextTokens,
      holidayMap: p.holidayMap,
      pool: p.pool,
      nonTimestamped: p.nonTimestamped === true,
    });
    const writeRate = resolved.cacheWrite ?? resolved.in;
    const inCostUsd = (inTok / 1e6) * resolved.in + (cacheWrite / 1e6) * writeRate;
    const cacheCostUsd = (cacheRead / 1e6) * resolved.cache;
    const outCostUsd = (outTok / 1e6) * resolved.out;
    return {
      inCostUsd,
      cacheCostUsd,
      outCostUsd,
      costUsd: inCostUsd + cacheCostUsd + outCostUsd,
      approx: Boolean(resolved.approx || resolved.nonTimestamped),
      nonTimestamped: Boolean(resolved.nonTimestamped),
      rate: { in: resolved.in, cache: resolved.cache, out: resolved.out },
      pricingSource: resolved.source,
      pricingPeriod: resolved.period,
      offPeak: Boolean(resolved.offPeak),
      offPeakReason: resolved.offPeakReason,
      holidayName: resolved.holidayName,
      longContextApplied: Boolean(resolved.longContextApplied),
      longContextThreshold: resolved.longContextThreshold,
      resolved,
    };
  }

  function getHolidayYears() {
    const yearsData = recomputeHolidayMap();
    return Object.keys(yearsData)
      .map((y) => Number(y))
      .filter((y) => Number.isFinite(y))
      .sort((a, b) => a - b);
  }

  function getHolidayMap() {
    if (!mergedHolidayMapCache) recomputeHolidayMap();
    return mergedHolidayMapCache;
  }

  function getDeepSeekStatus(nowMs) {
    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    return isDeepSeekOffPeak(ts, getHolidayMap());
  }

  async function fetchModels(now) {
    if (!fetchFn) return false;
    const gen = ++modelsRefreshGen;
    try {
      const data = await fetchJson(fetchFn, modelsUrl, fetchTimeoutMs);
      if (gen !== modelsRefreshGen) return false;
      const compacted = compactModelsDev(data);
      if (!Object.keys(compacted).length) return false;
      const next = new Map();
      for (const [id, raw] of Object.entries(compacted)) {
        next.set(id, { ...raw, source: 'models.dev', approx: false });
      }
      const subscriptions = normalizeSubscriptionLists(compacted.subscriptions);
      const rawSubscriptions =
        compacted.subscriptions && typeof compacted.subscriptions === 'object'
          ? compacted.subscriptions
          : {
              agy: subscriptions.AGY,
              gpt: subscriptions.GPT,
              opc: subscriptions.OPC,
            };
      const providerNames = normalizeProviderNameMap(compacted.providerNames);
      if (gen !== modelsRefreshGen) return false;
      modelsEntries = next;
      rebuildModelsDevNameIndex();
      modelsSubscriptions = subscriptions;
      modelsProviderNames = providerNames;
      modelsSyncedAtMs = now;
      modelsSource = 'models.dev';
      bumpPricingVersion();
      if (modelsCachePath) {
        writeJsonAtomic(modelsCachePath, {
          version: CACHE_SCHEMA_VERSION,
          syncedAt: new Date(now).toISOString(),
          source: 'models.dev',
          providerNames,
          subscriptions: rawSubscriptions,
          models: compacted,
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  function requiredHolidayYears(now) {
    const years = new Set();
    const currentYear = beijingParts(now).year;
    if (Number.isFinite(currentYear)) {
      years.add(currentYear);
      years.add(currentYear + 1);
    }
    for (const y of observedYears) {
      if (Number.isFinite(y)) years.add(y);
    }
    return [...years].sort((a, b) => a - b);
  }

  function yearNeedsFetch(year, now, force) {
    if (force) return true;
    const yKey = String(year);
    const hasData = Array.isArray(holidayYearsCache[yKey]);
    const meta = holidayYearMeta[yKey] || {};
    const fetchedAt = Number.isFinite(meta.fetchedAt)
      ? meta.fetchedAt
      : hasData && Number.isFinite(holidaySyncedAtMs)
        ? holidaySyncedAtMs
        : null;
    const fresh = fetchedAt !== null && now - fetchedAt <= HOLIDAY_CACHE_TTL_MS;
    if (hasData && fresh) return false;
    if (Number.isFinite(meta.lastFailedAt) && now - meta.lastFailedAt < HOLIDAY_FAIL_BACKOFF_MS) {
      return false;
    }
    return true;
  }

  function needsHolidayFetch(now, force) {
    if (force) return true;
    for (const year of requiredHolidayYears(now)) {
      if (yearNeedsFetch(year, now, false)) return true;
    }
    return false;
  }

  function serializeHolidayMeta() {
    const out = {};
    for (const [year, meta] of Object.entries(holidayYearMeta)) {
      if (!meta || typeof meta !== 'object') continue;
      out[year] = {
        ...(Number.isFinite(meta.fetchedAt) ? { fetchedAt: new Date(meta.fetchedAt).toISOString() } : {}),
        ...(Number.isFinite(meta.lastFailedAt)
          ? { lastFailedAt: new Date(meta.lastFailedAt).toISOString() }
          : {}),
      };
    }
    return out;
  }

  async function fetchHolidays(now, force = false) {
    if (!fetchFn) return false;
    const years = requiredHolidayYears(now);
    const toFetch = force ? years : years.filter((year) => yearNeedsFetch(year, now, false));
    if (toFetch.length === 0) return false;
    let any = false;
    let metaChanged = false;
    for (const year of toFetch) {
      const yKey = String(year);
      let days = null;
      for (const url of CN_HOLIDAY_URLS(year)) {
        try {
          const data = await fetchJson(fetchFn, url, fetchTimeoutMs);
          const parsed = normalizeHolidayDays(data?.days ?? data);
          if (parsed && parsed.length > 0) {
            days = parsed;
            break;
          }
        } catch {
          // Try next mirror.
        }
      }
      if (days) {
        holidayYearsCache[yKey] = days;
        holidayYearMeta[yKey] = { fetchedAt: now, lastFailedAt: null };
        any = true;
        metaChanged = true;
      } else {
        // Keep last-known-good data; record per-year failure for backoff.
        const prev = holidayYearMeta[yKey] || {};
        holidayYearMeta[yKey] = {
          fetchedAt: Number.isFinite(prev.fetchedAt) ? prev.fetchedAt : null,
          lastFailedAt: now,
        };
        metaChanged = true;
      }
    }
    if (any) {
      holidaySyncedAtMs = now;
      recomputeHolidayMap();
      bumpPricingVersion();
    }
    if (metaChanged && holidaysCachePath) {
      writeJsonAtomic(holidaysCachePath, {
        version: 2,
        syncedAt: new Date(holidaySyncedAtMs ?? now).toISOString(),
        years: holidayYearsCache,
        yearMeta: serializeHolidayMeta(),
      });
    }
    return any;
  }

  function modelsNeedFetch(now, force) {
    if (force) return true;
    if (modelsSource !== 'models.dev' || !modelsSyncedAtMs) return true;
    return now - modelsSyncedAtMs > MODELS_CACHE_TTL_MS;
  }

  function getLiveSubsSyncedAtMs() {
    let latest = null;
    for (const key of ['AGY', 'GPT', 'OPC']) {
      const ts = liveSubMeta[key]?.syncedAtMs;
      if (Number.isFinite(ts) && (latest === null || ts > latest)) latest = ts;
    }
    return latest;
  }

  function platformLiveNeedsFetch(key, now, force) {
    if (key === 'GPT') {
      if (!codexDir) return false;
    } else if (!liveSubExec) {
      return false;
    }
    if (force) return true;
    const meta = liveSubMeta[key];
    if (meta.lastFailedAtMs !== null && now - meta.lastFailedAtMs < LIVE_SUBS_FAIL_BACKOFF_MS) {
      return false;
    }
    if (!meta.syncedAtMs) return true;
    return now - meta.syncedAtMs > LIVE_SUBS_CACHE_TTL_MS;
  }

  function liveSubsNeedFetch(now, force) {
    return ['AGY', 'GPT', 'OPC'].some((key) => platformLiveNeedsFetch(key, now, force));
  }

  async function runLiveCli(cmd, args) {
    if (!liveSubExec) return null;
    try {
      const out = await liveSubExec(cmd, args, liveSubTimeoutMs);
      if (typeof out === 'string') return out;
      if (out && typeof out.stdout === 'string') return out.stdout;
      return '';
    } catch {
      return null;
    }
  }

  async function refreshLiveSubscriptions(now, force = false) {
    const gen = ++liveSubsRefreshGen;
    const batch = {};
    const tasks = [];

    if (platformLiveNeedsFetch('GPT', now, force)) {
      const codexLive = readCodexLiveModelsDetailed(codexDir);
      batch.GPT =
        codexLive.models.length > 0
          ? {
              ok: true,
              models: codexLive.models,
              displayNames: codexLive.displayNames,
              source: 'codex_cache',
            }
          : { ok: false };
    }

    if (platformLiveNeedsFetch('AGY', now, force)) {
      tasks.push(
        runLiveCli('agy', ['models']).then((stdout) => {
          const agy = stdout === null ? { models: [], displayNames: {} } : parseAgyModelsDetailed(stdout);
          batch.AGY =
            agy.models.length > 0
              ? { ok: true, models: agy.models, displayNames: agy.displayNames, source: 'cli' }
              : { ok: false };
        }),
      );
    }

    if (platformLiveNeedsFetch('OPC', now, force)) {
      tasks.push(
        runLiveCli('opencode', ['models']).then((stdout) => {
          const opc =
            stdout === null ? { models: [], displayNames: {} } : parseOpenCodeModelsDetailed(stdout);
          batch.OPC =
            opc.models.length > 0
              ? { ok: true, models: opc.models, displayNames: opc.displayNames, source: 'cli' }
              : { ok: false };
        }),
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks.map((p) => Promise.resolve(p).catch(() => {})));
    }

    if (gen !== liveSubsRefreshGen) return false;

    let anyUpdated = false;
    for (const key of ['AGY', 'GPT', 'OPC']) {
      const res = batch[key];
      if (!res) continue;
      if (res.ok) {
        replacePlatformLiveDisplayNames(key, res.displayNames, res.models);
        liveSubscriptions[key] = res.models;
        liveSubSources[key] = res.source;
        liveSubMeta[key].syncedAtMs = now;
        liveSubMeta[key].lastFailedAtMs = null;
        anyUpdated = true;
      } else {
        liveSubMeta[key].lastFailedAtMs = now;
      }
    }

    if (anyUpdated) {
      bumpPricingVersion();
      if (liveSubsCachePath) {
        const latestSynced = getLiveSubsSyncedAtMs();
        writeJsonAtomic(liveSubsCachePath, {
          version: LIVE_SUBS_CACHE_SCHEMA_VERSION,
          syncedAt: latestSynced ? new Date(latestSynced).toISOString() : null,
          subscriptions: liveSubscriptions,
          sources: liveSubSources,
          displayNames: liveDisplayNames,
          displayNamesByPlatform: {
            AGY: liveDisplayNamesByPlatform.AGY,
            GPT: liveDisplayNamesByPlatform.GPT,
            OPC: liveDisplayNamesByPlatform.OPC,
          },
          meta: {
            AGY: { syncedAt: liveSubMeta.AGY.syncedAtMs ? new Date(liveSubMeta.AGY.syncedAtMs).toISOString() : null },
            GPT: { syncedAt: liveSubMeta.GPT.syncedAtMs ? new Date(liveSubMeta.GPT.syncedAtMs).toISOString() : null },
            OPC: { syncedAt: liveSubMeta.OPC.syncedAtMs ? new Date(liveSubMeta.OPC.syncedAtMs).toISOString() : null },
          },
        });
      }
    }
    return anyUpdated;
  }

  function brandLogosNeedFetch(now, force) {
    if (force) return true;
    if (
      brandLogosLastFailedAtMs !== null &&
      now - brandLogosLastFailedAtMs < BRAND_LOGOS_FAIL_BACKOFF_MS
    ) {
      return false;
    }
    if (
      brandLogosSyncedAtMs !== null &&
      now - brandLogosSyncedAtMs <= BRAND_LOGOS_CACHE_TTL_MS
    ) {
      return false;
    }
    return true;
  }

  function collectActiveProviderIds() {
    const ids = [];
    const seen = new Set();
    const add = (id) => {
      const value = String(id ?? '').trim();
      if (!value || UNSAFE_OBJECT_KEYS.has(value) || seen.has(value)) return;
      seen.add(value);
      ids.push(value);
    };
    for (const id of UPSTREAM_PROVIDERS) add(id);
    for (const id of Object.keys(modelsProviderNames).sort()) add(id);
    for (const entry of modelsEntries.values()) {
      if (entry && typeof entry === 'object' && entry.provider) add(entry.provider);
    }
    for (const raw of Object.values(BUILTIN_PRICING_BASELINE)) {
      if (raw && typeof raw === 'object' && raw.provider) add(raw.provider);
    }
    return ids;
  }

  function hashSvgText(text) {
    return crypto.createHash('sha256').update(String(text ?? '').trim(), 'utf8').digest('hex');
  }

  let inflightBrandLogosRefresh = null;

  async function fetchBrandLogos(now, force = false) {
    if (!fetchFn) return false;
    if (disableAutoSync && !force) return false;
    if (!force && !brandLogosNeedFetch(now, false)) return false;
    if (inflightBrandLogosRefresh && !force) return inflightBrandLogosRefresh;
    const gen = ++brandLogosRefreshGen;
    const perReqTimeoutMs = Math.min(fetchTimeoutMs, 4000);
    const run = (async () => {
      try {
        let placeholderHash = KNOWN_PLACEHOLDER_SVG_SHA256;
        try {
          const probe = await fetchText(fetchFn, MODELS_DEV_PLACEHOLDER_PROBE_URL, perReqTimeoutMs);
          if (typeof probe === 'string' && probe.trim()) {
            placeholderHash = hashSvgText(probe);
          }
        } catch {
          // Keep the known upstream placeholder hash as fallback.
        }
        if (gen !== brandLogosRefreshGen) return false;

        const isPlaceholder = (text) => {
          const hash = hashSvgText(text);
          return hash === placeholderHash || hash === KNOWN_PLACEHOLDER_SVG_SHA256;
        };

        const nextPlatforms = { ...brandLogosPlatforms };
        const nextProviders = { ...brandLogosProviders };
        let anyValid = false;
        let changed = false;

        const fetchOnePlatform = async (key) => {
          const urls = PLATFORM_LOGO_URLS[key] || [];
          for (const url of urls) {
            try {
              const text = await fetchText(fetchFn, url, perReqTimeoutMs);
              if (typeof text !== 'string' || !text.trim()) continue;
              if (isPlaceholder(text)) continue;
              const clean = sanitizeBrandSvg(text);
              if (!clean) continue;
              if (nextPlatforms[key] !== clean) {
                nextPlatforms[key] = clean;
                changed = true;
              }
              anyValid = true;
              return true;
            } catch {
              // Try next mirror.
            }
          }
          return false;
        };

        const fetchOneProvider = async (id) => {
          try {
            const text = await fetchText(fetchFn, PROVIDER_LOGO_URL(id), perReqTimeoutMs);
            if (typeof text !== 'string' || !text.trim()) return false;
            if (isPlaceholder(text)) return false;
            const clean = sanitizeBrandSvg(text);
            if (!clean) return false;
            if (nextProviders[id] !== clean) {
              nextProviders[id] = clean;
              changed = true;
            }
            anyValid = true;
            return true;
          } catch {
            // Keep last-known-good or builtin fallback for this provider.
            return false;
          }
        };

        const activeProviderIds = collectActiveProviderIds();
        await Promise.all([
          ...['agy', 'gpt', 'opc'].map((key) => fetchOnePlatform(key)),
          ...activeProviderIds.map((id) => fetchOneProvider(id)),
        ]);
        if (gen !== brandLogosRefreshGen) return false;

        if (!anyValid) {
          brandLogosLastFailedAtMs = now;
          return false;
        }
        brandLogosPlatforms = nextPlatforms;
        brandLogosProviders = nextProviders;
        const allPlatformsPresent = ['agy', 'gpt', 'opc'].every(
          (k) => typeof brandLogosPlatforms[k] === 'string' && brandLogosPlatforms[k].length > 0,
        );
        if (allPlatformsPresent) {
          brandLogosSyncedAtMs = now;
          brandLogosLastFailedAtMs = null;
        } else {
          // Partial platform failure: persist what succeeded, but retry after backoff.
          brandLogosSyncedAtMs = null;
          brandLogosLastFailedAtMs = now;
        }
        brandLogosSource = 'upstream';
        if (changed) bumpPricingVersion();
        if (brandLogosCachePath) {
          const platformsPayload = {};
          for (const key of ['agy', 'gpt', 'opc']) {
            if (typeof brandLogosPlatforms[key] === 'string' && brandLogosPlatforms[key]) {
              platformsPayload[key] = brandLogosPlatforms[key];
            }
          }
          writeJsonAtomic(brandLogosCachePath, {
            version: BRAND_LOGOS_CACHE_SCHEMA_VERSION,
            syncedAt: allPlatformsPresent ? new Date(now).toISOString() : null,
            source: 'upstream',
            platforms: platformsPayload,
            providers: brandLogosProviders,
          });
        }
        return true;
      } catch {
        brandLogosLastFailedAtMs = now;
        return false;
      } finally {
        if (inflightBrandLogosRefresh === run) inflightBrandLogosRefresh = null;
      }
    })();
    inflightBrandLogosRefresh = run;
    return run;
  }

  async function ensureBrandLogosFresh({ nowMs, force = false } = {}) {
    if (!fetchFn) return false;
    if (disableAutoSync && !force) return false;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    if (!force && !brandLogosNeedFetch(now, false)) return false;
    try {
      return await fetchBrandLogos(now, force);
    } catch {
      return false;
    }
  }

  function getBrandLogos() {
    const platformEntry = (key) => {
      const live = brandLogosPlatforms[key];
      const svg =
        typeof live === 'string' && live ? live : BUILTIN_BRAND_LOGOS.platforms[key] || '';
      return { svg, multicolor: isMulticolorBrandSvg(svg) };
    };
    const ids = [];
    const seen = new Set();
    const add = (id) => {
      if (!id || UNSAFE_OBJECT_KEYS.has(id) || seen.has(id)) return;
      seen.add(id);
      ids.push(id);
    };
    for (const id of Object.keys(BUILTIN_BRAND_LOGOS.providers).sort()) add(id);
    for (const id of Object.keys(brandLogosProviders).sort()) add(id);
    for (const id of Object.keys(modelsProviderNames).sort()) add(id);
    const providers = {};
    for (const id of ids) {
      const svg =
        (typeof brandLogosProviders[id] === 'string' && brandLogosProviders[id]) ||
        BUILTIN_BRAND_LOGOS.providers[id] ||
        '';
      if (!svg) continue;
      providers[id] = { svg, multicolor: isMulticolorBrandSvg(svg) };
    }
    return {
      syncedAt: brandLogosSyncedAtMs ? new Date(brandLogosSyncedAtMs).toISOString() : null,
      source: brandLogosSource === 'upstream' ? 'upstream' : 'builtin',
      platforms: {
        agy: platformEntry('agy'),
        gpt: platformEntry('gpt'),
        opc: platformEntry('opc'),
      },
      providers,
    };
  }

  async function refresh({ force = false, nowMs } = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    const initialSubsSynced = getLiveSubsSyncedAtMs();
    const result = {
      ok: true,
      modelsUpdated: false,
      holidaysUpdated: false,
      subscriptionsUpdated: false,
      brandLogosUpdated: false,
      syncedAt: modelsSyncedAtMs ? new Date(modelsSyncedAtMs).toISOString() : null,
      holidaySyncedAt: holidaySyncedAtMs ? new Date(holidaySyncedAtMs).toISOString() : null,
      subscriptionsSyncedAt: initialSubsSynced ? new Date(initialSubsSynced).toISOString() : null,
      brandLogosSyncedAt: brandLogosSyncedAtMs
        ? new Date(brandLogosSyncedAtMs).toISOString()
        : null,
    };
    if (inflightRefresh && !force) return inflightRefresh;
    const run = (async () => {
      const tasks = [];
      if (modelsNeedFetch(now, force)) {
        tasks.push(
          fetchModels(now).then((updated) => {
            result.modelsUpdated = updated;
          }),
        );
      }
      if (needsHolidayFetch(now, force)) {
        tasks.push(
          fetchHolidays(now, force).then((updated) => {
            result.holidaysUpdated = updated;
          }),
        );
      }
      if (liveSubsNeedFetch(now, force)) {
        tasks.push(
          refreshLiveSubscriptions(now, force).then((updated) => {
            result.subscriptionsUpdated = updated;
          }),
        );
      }
      if (
        Boolean(fetchFn) &&
        (!disableAutoSync || force) &&
        brandLogosNeedFetch(now, force)
      ) {
        tasks.push(
          fetchBrandLogos(now, force).then((updated) => {
            result.brandLogosUpdated = updated;
          }),
        );
      }
      await Promise.all(tasks.map((p) => Promise.resolve(p).catch(() => false)));
      loadOverridesFromDisk();
      const latestSubsSynced = getLiveSubsSyncedAtMs();
      result.syncedAt = modelsSyncedAtMs ? new Date(modelsSyncedAtMs).toISOString() : null;
      result.holidaySyncedAt = holidaySyncedAtMs ? new Date(holidaySyncedAtMs).toISOString() : null;
      result.subscriptionsSyncedAt = latestSubsSynced ? new Date(latestSubsSynced).toISOString() : null;
      result.brandLogosSyncedAt = brandLogosSyncedAtMs
        ? new Date(brandLogosSyncedAtMs).toISOString()
        : null;
      return result;
    })();
    inflightRefresh = run;
    try {
      return await run;
    } catch {
      return result;
    } finally {
      if (inflightRefresh === run) inflightRefresh = null;
    }
  }

  async function ensureFresh({ nowMs } = {}) {
    if (disableAutoSync) return null;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    const needModels = Boolean(fetchFn) && modelsNeedFetch(now, false);
    const needHolidays = Boolean(fetchFn) && needsHolidayFetch(now, false);
    const needSubs = liveSubsNeedFetch(now, false);
    const needBrandLogos = Boolean(fetchFn) && brandLogosNeedFetch(now, false);
    if (!needModels && !needHolidays && !needSubs && !needBrandLogos) return null;
    try {
      return await refresh({ force: false, nowMs: now });
    } catch {
      return null;
    }
  }

  function buildCatalogEntry(rawId, canonicalId, resolved, platformOverride) {
    const fallbackName = humanizeModelId(canonicalId);
    const resolvedName = typeof resolved.displayName === 'string' ? resolved.displayName.trim() : '';
    const hasCustomOverrideName =
      resolved.source === 'override' && Boolean(resolved.hasCustomDisplayName) && Boolean(resolvedName);
    const liveName =
      typeof liveDisplayNames[canonicalId] === 'string' ? liveDisplayNames[canonicalId].trim() : '';
    return {
      // Drawer / snapshot entries always expose the clean canonical ID, never
      // raw friendly labels like "Gemini 4 Neon (High)" or "Orchestrator (...)".
      id: canonicalId,
      canonicalId,
      displayName: hasCustomOverrideName ? resolvedName : liveName || resolvedName || fallbackName,
      provider: resolved.provider || '',
      platform: platformOverride || resolved.provider || '',
      releaseDate: normalizeReleaseDate(resolved.releaseDate),
      in: resolved.in,
      cache: resolved.cache,
      cacheWrite: resolved.cacheWrite ?? resolved.in,
      out: resolved.out,
      supportsOffPeak: Boolean(resolved.supportsOffPeak),
      peakRate: resolved.peakRate || null,
      offPeakRate: resolved.offPeakRate || null,
      longContextThreshold: resolved.longContextThreshold ?? null,
      longContextRate: resolved.longContextRate || null,
      approx: Boolean(resolved.approx),
      source: resolved.source || 'fallback',
    };
  }

  function getCatalogSnapshot({ activeModels = [], nowMs, planSubtitles } = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    refreshOverridesIfChanged();

    // Refresh fast local Codex models_cache.json on demand before building entries
    // so live official display names apply to every catalog/subscription entry.
    if (codexDir) {
      const liveCodex = readCodexLiveModelsDetailed(codexDir);
      if (liveCodex.models.length > 0) {
        replacePlatformLiveDisplayNames('GPT', liveCodex.displayNames, liveCodex.models);
        liveSubscriptions.GPT = liveCodex.models;
        liveSubSources.GPT = 'codex_cache';
      }
    }

    const allModels = [];
    const activeEntries = [];
    overridesBatchDepth += 1;
    try {
      const knownCanonical = new Set();
      for (const id of BASELINE_ENTRIES.keys()) knownCanonical.add(id);
      for (const id of modelsEntries.keys()) knownCanonical.add(id);
      for (const id of overridesEntries.keys()) knownCanonical.add(id);

      for (const canonicalId of knownCanonical) {
        const resolved = resolveModelPricing(canonicalId, { timestampMs: now });
        allModels.push(buildCatalogEntry(canonicalId, canonicalId, resolved, null));
      }

      const seenActive = new Set();
      const activeList = Array.isArray(activeModels) ? activeModels : [];
      for (const item of activeList) {
        let rawId = '';
        let platform = null;
        if (typeof item === 'string') {
          rawId = item.trim();
        } else if (item && typeof item === 'object') {
          rawId = String(item.id ?? item.model ?? item.modelId ?? '').trim();
          const p = item.platform ?? item.pool ?? item.tier;
          if (typeof p === 'string' && p.trim()) platform = p.trim();
        }
        if (!rawId) continue;
        const resolved = resolveModelPricing(rawId, { timestampMs: now });
        const canonicalId = resolved?.canonicalId || normalizePricingModelId(rawId);
        if (!canonicalId) continue;
        const dedupeKey = `${canonicalId}\u0000${platform || ''}`;
        if (seenActive.has(dedupeKey)) continue;
        seenActive.add(dedupeKey);
        activeEntries.push(buildCatalogEntry(rawId, canonicalId, resolved, platform));
      }
    } finally {
      overridesBatchDepth -= 1;
    }

    activeEntries.sort(compareModelsNewestFirst);

    const allModelCanonicals = new Set();
    const lookupByCanonical = new Map();
    for (const entry of allModels) {
      allModelCanonicals.add(entry.canonicalId);
      lookupByCanonical.set(entry.canonicalId, entry);
    }
    for (const entry of activeEntries) {
      if (!lookupByCanonical.has(entry.canonicalId)) lookupByCanonical.set(entry.canonicalId, entry);
    }

    const observed = { AGY: [], GPT: [], OPC: [] };
    for (const entry of activeEntries) {
      const plat = String(entry.platform || '').toLowerCase();
      if (!plat) continue;
      if (/agy|antigravity/.test(plat)) observed.AGY.push(entry.canonicalId);
      else if (/gpt|codex|openai/.test(plat)) observed.GPT.push(entry.canonicalId);
      else if (/opc|zen|open/.test(plat)) observed.OPC.push(entry.canonicalId);
    }

    const buildSubscription = (key) => {
      const meta = SUBSCRIPTION_META[key];
      const liveList = Array.isArray(liveSubscriptions[key]) && liveSubscriptions[key].length > 0
        ? liveSubscriptions[key]
        : null;
      const source = liveList
        ? liveSubSources[key] || 'cli'
        : modelsSource === 'models.dev'
          ? 'models.dev'
          : 'baseline';
      const ids = liveList
        ? dedupeCanonicalIds(liveList)
        : dedupeCanonicalIds([
            ...modelsSubscriptions[key],
            ...BUILTIN_SUBSCRIPTION_MODELS[key],
            ...observed[key],
          ]);
      const selected = [];
      for (const canonicalId of ids) {
        let entry = lookupByCanonical.get(canonicalId);
        if (!entry) {
          const resolved = resolveModelPricing(canonicalId, { timestampMs: now });
          entry = buildCatalogEntry(canonicalId, canonicalId, resolved, null);
        }
        // For first-party live AGY/GPT lists, include every real model even if day-0 (approx).
        // For OPC or fallback lists, require a real upstream official price (excludes anonymous $0 test slugs).
        const allowApproxLive = Boolean(liveList && (key === 'AGY' || key === 'GPT'));
        if (!allowApproxLive && (entry.source === 'fallback' || entry.approx)) continue;
        if (!(Number(entry.in) > 0 || Number(entry.out) > 0)) continue;
        // Keep allModels / providers as a strict superset of subscriptions.
        if (!allModelCanonicals.has(canonicalId)) {
          allModels.push(entry);
          allModelCanonicals.add(canonicalId);
          lookupByCanonical.set(canonicalId, entry);
        }
        selected.push({ ...lookupByCanonical.get(canonicalId), platform: key });
      }
      selected.sort(compareModelsNewestFirst);
      const customSubtitle =
        planSubtitles && typeof planSubtitles === 'object' && typeof planSubtitles[key] === 'string'
          ? planSubtitles[key].trim()
          : '';
      return {
        id: meta.id,
        name: meta.name,
        subtitle: customSubtitle || meta.subtitle,
        source,
        models: selected,
      };
    };

    const subscriptions = {
      AGY: buildSubscription('AGY'),
      GPT: buildSubscription('GPT'),
      OPC: buildSubscription('OPC'),
    };
    allModels.sort(compareModelsNewestFirst);

    const providerCounts = new Map();
    for (const entry of allModels) {
      const prov = String(entry.provider || '').trim();
      if (!prov) continue;
      providerCounts.set(prov, (providerCounts.get(prov) || 0) + 1);
    }
    const majorOrder = Object.keys(PROVIDER_DISPLAY_NAMES);
    const providers = majorOrder.map((id) => ({
      id,
      name: modelsProviderNames[id] || PROVIDER_DISPLAY_NAMES[id],
      count: providerCounts.get(id) || 0,
    }));
    const extraProviderIds = new Set([
      ...providerCounts.keys(),
      ...Object.keys(modelsProviderNames),
    ]);
    for (const id of [...extraProviderIds].sort((a, b) => a.localeCompare(b))) {
      if (majorOrder.includes(id)) continue;
      providers.push({
        id,
        name: modelsProviderNames[id] || id.charAt(0).toUpperCase() + id.slice(1),
        count: providerCounts.get(id) || 0,
      });
    }

    const nowFresh = modelsSyncedAtMs !== null && now - modelsSyncedAtMs <= MODELS_CACHE_TTL_MS;
    const stale = modelsSource !== 'models.dev' || !nowFresh;

    const latestSubsSynced = getLiveSubsSyncedAtMs();

    return {
      ok: true,
      syncedAt: modelsSyncedAtMs ? new Date(modelsSyncedAtMs).toISOString() : null,
      source: modelsSource,
      stale,
      pricingVersion,
      holidaySyncedAt: holidaySyncedAtMs ? new Date(holidaySyncedAtMs).toISOString() : null,
      holidayYears: getHolidayYears(),
      subscriptionsSyncedAt: latestSubsSynced ? new Date(latestSubsSynced).toISOString() : null,
      brandLogos: getBrandLogos(),
      deepseekStatus: getDeepSeekStatus(now),
      activeModels: activeEntries,
      allModels,
      subscriptions,
      providers,
    };
  }

  function getPricingVersion() {
    refreshOverridesIfChanged();
    return pricingVersion;
  }

  return {
    dataDir,
    disableAutoSync,
    resolveModelPricing,
    estimateCallCost,
    formatModelDisplayName,
    getHolidayMap,
    getDeepSeekStatus,
    getCatalogSnapshot,
    getBrandLogos,
    fetchBrandLogos,
    ensureBrandLogosFresh,
    getPricingVersion,
    get pricingVersion() {
      return pricingVersion;
    },
    refresh,
    ensureFresh,
    reloadOverrides: () => {
      lastOverrideCheckAt = Date.now();
      return loadOverridesFromDisk();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Default registry + standalone helper exports                        */
/* ------------------------------------------------------------------ */

let defaultRegistry = null;

export function getDefaultPricingRegistry() {
  if (!defaultRegistry) {
    defaultRegistry = createPricingRegistry({ disableAutoSync: true });
  }
  return defaultRegistry;
}

/**
 * Resolve effective pricing for a model.
 *
 * @param {unknown} model
 * @param {Record<string, any>} [options]
 */
export function resolveModelPricing(model, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.registry || opts.pricingRegistry || getDefaultPricingRegistry();
  return registry.resolveModelPricing(model, opts);
}

/**
 * Estimate USD cost for a single call using official API pricing.
 *
 * @param {Record<string, any>} [params]
 */
export function estimateCallCost(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const registry = p.registry || p.pricingRegistry || getDefaultPricingRegistry();
  return registry.estimateCallCost(p);
}

/**
 * Format a raw model identifier/label into its official display name.
 *
 * @param {unknown} rawModel
 * @param {Record<string, any>} [options]
 */
export function formatModelDisplayName(rawModel, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.registry || opts.pricingRegistry || getDefaultPricingRegistry();
  return registry.formatModelDisplayName(rawModel, opts);
}

// Exposed for tests / potential diagnostics.
export const __internals = Object.freeze({
  compactModelsDev,
  normalizeOverrideFile,
  buildHolidayMapFromYears,
  roundCost,
});
