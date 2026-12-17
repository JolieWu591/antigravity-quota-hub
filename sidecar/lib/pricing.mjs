import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const DAY_MS = 24 * 3600 * 1000;
const BJ_OFFSET_MS = 8 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const MODELS_CACHE_TTL_MS = 24 * HOUR_MS;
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

/* ------------------------------------------------------------------ */
/* Built-in official API baseline (USD per 1M tokens)                  */
/* ------------------------------------------------------------------ */

/**
 * @param {Record<string, any>} entry
 * @returns {Record<string, any>}
 */
function deepseekEntry(peak, offPeak) {
  return {
    supportsOffPeak: true,
    peak: { ...peak },
    offPeak: { ...offPeak },
    provider: 'deepseek',
  };
}

export const BUILTIN_PRICING_BASELINE = Object.freeze({
  /* OpenAI */
  'gpt-6.3-astra': {
    in: 8,
    cache: 0.4,
    cacheWrite: 10,
    out: 40,
    longContextThreshold: 272000,
    longContext: { in: 16, cache: 0.8, cacheWrite: 20, out: 60 },
    provider: 'openai',
    displayName: 'GPT-6.3 Astra',
  },
  'gpt-6.2-astra': {
    in: 8,
    cache: 0.4,
    cacheWrite: 10,
    out: 40,
    longContextThreshold: 272000,
    longContext: { in: 16, cache: 0.8, cacheWrite: 20, out: 60 },
    provider: 'openai',
    displayName: 'GPT-6.2 Astra',
  },
  'gpt-6-astra': {
    in: 10,
    cache: 1,
    cacheWrite: 12.5,
    out: 50,
    longContextThreshold: 272000,
    longContext: { in: 20, cache: 2, cacheWrite: 25, out: 75 },
    provider: 'openai',
    displayName: 'GPT-6 Astra',
  },
  'gpt-6.2-sol': {
    in: 2,
    cache: 0.1,
    cacheWrite: 2.5,
    out: 10,
    longContextThreshold: 272000,
    longContext: { in: 4, cache: 0.2, cacheWrite: 5, out: 15 },
    provider: 'openai',
  },
  'gpt-6.1-sol': {
    in: 2,
    cache: 0.1,
    cacheWrite: 2.5,
    out: 10,
    longContextThreshold: 272000,
    longContext: { in: 4, cache: 0.2, cacheWrite: 5, out: 15 },
    provider: 'openai',
  },
  'gpt-6-sol': {
    in: 2,
    cache: 0.1,
    cacheWrite: 2.5,
    out: 10,
    longContextThreshold: 272000,
    longContext: { in: 4, cache: 0.2, cacheWrite: 5, out: 15 },
    provider: 'openai',
  },
  'gpt-6-luna': {
    in: 0.1,
    cache: 0.01,
    cacheWrite: 0.125,
    out: 0.5,
    longContextThreshold: 272000,
    longContext: { in: 0.2, cache: 0.02, cacheWrite: 0.25, out: 0.75 },
    provider: 'openai',
  },
  'gpt-5.4': {
    in: 2.5,
    cache: 0.25,
    out: 15,
    longContextThreshold: 272000,
    longContext: { in: 5, cache: 0.5, out: 22.5 },
    provider: 'openai',
  },
  'gpt-5.4-mini': { in: 0.75, cache: 0.075, out: 4.5, provider: 'openai' },
  'gpt-5.4-nano': { in: 0.2, cache: 0.02, out: 1.25, provider: 'openai' },
  'gpt-5.3-codex': { in: 1.75, cache: 0.175, out: 14, provider: 'openai' },

  /* DeepSeek */
  'deepseek-v4.1-flash': deepseekEntry(
    { in: 0.3, cache: 0.006, out: 1.2 },
    { in: 0.15, cache: 0.003, out: 0.6 },
  ),
  'deepseek-v4-flash': deepseekEntry(
    { in: 0.3, cache: 0.006, out: 1.2 },
    { in: 0.15, cache: 0.003, out: 0.6 },
  ),
  'deepseek-flash': deepseekEntry(
    { in: 0.3, cache: 0.006, out: 1.2 },
    { in: 0.15, cache: 0.003, out: 0.6 },
  ),
  'deepseek-v4-pro': deepseekEntry(
    { in: 0.66, cache: 0.022, out: 1.98 },
    { in: 0.33, cache: 0.011, out: 0.99 },
  ),
  'deepseek-v3': deepseekEntry(
    { in: 0.27, cache: 0.07, out: 1.1 },
    { in: 0.135, cache: 0.035, out: 0.55 },
  ),
  'deepseek-chat': deepseekEntry(
    { in: 0.27, cache: 0.07, out: 1.1 },
    { in: 0.135, cache: 0.035, out: 0.55 },
  ),
  'deepseek-reasoner': deepseekEntry(
    { in: 0.27, cache: 0.07, out: 1.1 },
    { in: 0.135, cache: 0.035, out: 0.55 },
  ),

  /* Google */
  'gemini-4-carbon': { in: 4, cache: 0.2, out: 20, provider: 'google' },
  'gemini-4-argon': { in: 4, cache: 0.2, out: 20, provider: 'google' },
  'gemini-4-neon': { in: 3, cache: 0.15, out: 15, provider: 'google' },
  'gemini-4-hydrogen': { in: 1.5, cache: 0.075, out: 7.5, provider: 'google' },
  'gemini-3.8-flash': { in: 0.75, cache: 0.075, out: 3.75, provider: 'google' },
  'gemini-3-pro': { in: 2, cache: 0.2, out: 12, provider: 'google' },
  'gemini-3.1-pro': { in: 2, cache: 0.2, out: 12, provider: 'google' },
  'gemini-2.5-pro': { in: 1.25, cache: 0.125, out: 10, provider: 'google' },

  /* Anthropic */
  'claude-opus-5-5': { in: 4, cache: 0.2, cacheWrite: 5, out: 20, provider: 'anthropic' },
  'claude-sonnet-5-5': { in: 2, cache: 0.1, cacheWrite: 2.5, out: 10, provider: 'anthropic' },
  'claude-opus-5': { in: 5, cache: 0.5, cacheWrite: 6.25, out: 25, provider: 'anthropic' },
  'claude-sonnet-5': { in: 2, cache: 0.2, cacheWrite: 2.5, out: 10, provider: 'anthropic' },
  'claude-opus-4-6': { in: 5, cache: 0.5, out: 25, provider: 'anthropic' },
  'claude-sonnet-4-6': { in: 3, cache: 0.3, out: 15, provider: 'anthropic' },

  /* MiniMax */
  'minimax-m3.1-flash': { in: 0.15, cache: 0.015, out: 0.6, provider: 'minimax' },
  'minimax-m3': { in: 0.3, cache: 0.03, out: 1.2, provider: 'minimax' },
  'minimax-m2.7': { in: 0.3, cache: 0.03, out: 1.2, provider: 'minimax' },
});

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

/* ------------------------------------------------------------------ */
/* Canonical model normalization                                       */
/* ------------------------------------------------------------------ */

const FRIENDLY_MODEL_ALIASES = Object.freeze({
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
  if (raw.supportsOffPeak && raw.peak && raw.offPeak) {
    return {
      ...raw,
      provider,
      displayName,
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
/* models.dev compaction / cache + overrides                           */
/* ------------------------------------------------------------------ */

function compactModelsDev(data) {
  const compacted = {};
  if (!data || typeof data !== 'object') return compacted;

  for (const providerId of UPSTREAM_PROVIDERS) {
    const provider = data[providerId];
    if (!provider || typeof provider !== 'object') continue;
    const models = provider.models && typeof provider.models === 'object' ? provider.models : null;
    if (!models) continue;

    for (const [rawId, info] of Object.entries(models)) {
      if (!info || typeof info !== 'object') continue;
      const canonical = normalizePricingModelId(rawId || info.id);
      if (!canonical) continue;
      const cost = info.cost && typeof info.cost === 'object' ? info.cost : {};
      const baseline = BASELINE_ENTRIES.get(canonical);
      const inputRaw = finiteNum(cost.input, null);
      const outputRaw = finiteNum(cost.output, null);
      if (inputRaw === null && outputRaw === null) continue;
      const inputN = inputRaw !== null ? nonNeg(inputRaw) : nonNeg(baseline?.in ?? 0);
      const outputN = outputRaw !== null ? nonNeg(outputRaw) : nonNeg(baseline?.out ?? 0);
      if (inputN === 0 && outputN === 0) continue;

      // Distinguish missing fields (undefined/null) from explicit zero. When
      // models.dev omits fields for a known baseline model, inherit the rule
      // fields instead of wiping cache_read/cache_write or long-context tiers.
      const cacheRaw = finiteNum(cost.cache_read ?? cost.cacheRead, null);
      const cacheRead =
        cacheRaw !== null
          ? nonNeg(cacheRaw)
          : baseline && baseline.cache !== undefined
            ? nonNeg(baseline.cache)
            : 0;
      const cacheWriteRaw = finiteNum(cost.cache_write ?? cost.cacheWrite, null);
      const cacheWriteVal =
        cacheWriteRaw !== null
          ? nonNeg(cacheWriteRaw)
          : baseline && baseline.cacheWrite !== undefined
            ? nonNeg(baseline.cacheWrite)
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
          supportsOffPeak: false,
          source: 'models.dev',
          approx: false,
          ...(longContext ? { longContextThreshold, longContext } : {}),
        };
      }
      compacted[canonical] = entry;
    }
  }
  return compacted;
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
      displayName:
        typeof raw.displayName === 'string' && raw.displayName.trim()
          ? raw.displayName.trim()
          : typeof raw.name === 'string' && raw.name.trim()
            ? raw.name.trim()
            : humanizeModelId(id),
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
    displayName:
      typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName.trim()
        : typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim()
          : humanizeModelId(id),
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
  const fetchTimeoutMs =
    Number.isFinite(opts.fetchTimeoutMs) && opts.fetchTimeoutMs > 0
      ? opts.fetchTimeoutMs
      : DEFAULT_FETCH_TIMEOUT_MS;

  let pricingVersion = 0;
  let modelsEntries = new Map();
  let modelsSyncedAtMs = null;
  let modelsSource = 'baseline';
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
      if (
        cached &&
        typeof cached === 'object' &&
        cached.models &&
        typeof cached.models === 'object'
      ) {
        const map = new Map();
        for (const [id, raw] of Object.entries(cached.models)) {
          if (!raw || typeof raw !== 'object') continue;
          map.set(id, { ...raw, source: 'models.dev', approx: false });
        }
        if (map.size > 0) {
          modelsEntries = map;
          const synced = Date.parse(String(cached.syncedAt || ''));
          modelsSyncedAtMs = Number.isFinite(synced) ? synced : null;
          modelsSource = 'models.dev';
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
    if (canonicalId && overridesEntries.has(canonicalId)) {
      return overridesEntries.get(canonicalId);
    }
    if (canonicalId && modelsEntries.has(canonicalId)) {
      return modelsEntries.get(canonicalId);
    }
    if (canonicalId && BASELINE_ENTRIES.has(canonicalId)) {
      return BASELINE_ENTRIES.get(canonicalId);
    }
    for (const fallback of PREFIX_FALLBACKS) {
      if (canonicalId && fallback.pattern.test(canonicalId)) {
        return {
          ...fallback.rates,
          provider: fallback.provider,
          displayName: fallback.displayName,
          supportsOffPeak: false,
          source: 'baseline',
          approx: false,
        };
      }
    }
    return fallbackEntry(rawModel || canonicalId);
  }

  function resolveModelPricing(model, resolveOptions = {}) {
    const ropt = resolveOptions && typeof resolveOptions === 'object' ? resolveOptions : {};
    const canonicalId = normalizePricingModelId(model);
    const entry = resolveEntryCanonical(canonicalId, String(model || ''));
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
    try {
      const data = await fetchJson(fetchFn, modelsUrl, fetchTimeoutMs);
      const compacted = compactModelsDev(data);
      if (!Object.keys(compacted).length) return false;
      const next = new Map();
      for (const [id, raw] of Object.entries(compacted)) {
        next.set(id, { ...raw, source: 'models.dev', approx: false });
      }
      modelsEntries = next;
      modelsSyncedAtMs = now;
      modelsSource = 'models.dev';
      bumpPricingVersion();
      if (modelsCachePath) {
        writeJsonAtomic(modelsCachePath, {
          version: 1,
          syncedAt: new Date(now).toISOString(),
          source: 'models.dev',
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

  async function refresh({ force = false, nowMs } = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    const result = {
      ok: true,
      modelsUpdated: false,
      holidaysUpdated: false,
      syncedAt: modelsSyncedAtMs ? new Date(modelsSyncedAtMs).toISOString() : null,
      holidaySyncedAt: holidaySyncedAtMs ? new Date(holidaySyncedAtMs).toISOString() : null,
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
      await Promise.all(tasks.map((p) => Promise.resolve(p).catch(() => false)));
      loadOverridesFromDisk();
      result.syncedAt = modelsSyncedAtMs ? new Date(modelsSyncedAtMs).toISOString() : null;
      result.holidaySyncedAt = holidaySyncedAtMs ? new Date(holidaySyncedAtMs).toISOString() : null;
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
    if (disableAutoSync || !fetchFn) return null;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    if (!modelsNeedFetch(now, false) && !needsHolidayFetch(now, false)) return null;
    try {
      return await refresh({ force: false, nowMs: now });
    } catch {
      return null;
    }
  }

  function buildCatalogEntry(rawId, canonicalId, resolved, platformOverride) {
    return {
      id: rawId,
      canonicalId,
      displayName: resolved.displayName || humanizeModelId(canonicalId),
      provider: resolved.provider || '',
      platform: platformOverride || resolved.provider || '',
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

  function getCatalogSnapshot({ activeModels = [], nowMs } = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    refreshOverridesIfChanged();

    let allModels = [];
    let activeEntries = [];
    overridesBatchDepth += 1;
    try {
      const knownCanonical = new Set();
      for (const id of BASELINE_ENTRIES.keys()) knownCanonical.add(id);
      for (const id of modelsEntries.keys()) knownCanonical.add(id);
      for (const id of overridesEntries.keys()) knownCanonical.add(id);

      for (const canonicalId of [...knownCanonical].sort((a, b) => a.localeCompare(b))) {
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
        const canonicalId = normalizePricingModelId(rawId);
        if (!canonicalId) continue;
        const dedupeKey = `${rawId}\u0000${platform || ''}`;
        if (seenActive.has(dedupeKey)) continue;
        seenActive.add(dedupeKey);
        const resolved = resolveModelPricing(rawId, { timestampMs: now });
        activeEntries.push(buildCatalogEntry(rawId, canonicalId, resolved, platform));
      }
    } finally {
      overridesBatchDepth -= 1;
    }

    const nowFresh = modelsSyncedAtMs !== null && now - modelsSyncedAtMs <= MODELS_CACHE_TTL_MS;
    const stale = modelsSource !== 'models.dev' || !nowFresh;

    return {
      ok: true,
      syncedAt: modelsSyncedAtMs ? new Date(modelsSyncedAtMs).toISOString() : null,
      source: modelsSource,
      stale,
      pricingVersion,
      holidaySyncedAt: holidaySyncedAtMs ? new Date(holidaySyncedAtMs).toISOString() : null,
      holidayYears: getHolidayYears(),
      deepseekStatus: getDeepSeekStatus(now),
      activeModels: activeEntries,
      allModels,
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
    getHolidayMap,
    getDeepSeekStatus,
    getCatalogSnapshot,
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

// Exposed for tests / potential diagnostics.
export const __internals = Object.freeze({
  compactModelsDev,
  normalizeOverrideFile,
  buildHolidayMapFromYears,
  roundCost,
});
