import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  appendEffortToModel,
  estimateCallCost,
  formatModelDisplayName,
  getDefaultPricingRegistry,
  normalizeReasoningEffort,
  resolveModelPricing,
} from './pricing.mjs';

function toDisplayModel(rawModel, pricingRegistry) {
  const raw = rawModel === undefined || rawModel === null ? '' : String(rawModel);
  if (!raw.trim()) return '';
  if (pricingRegistry && typeof pricingRegistry.formatModelDisplayName === 'function') {
    return pricingRegistry.formatModelDisplayName(raw);
  }
  return formatModelDisplayName(raw);
}

/**
 * Quota Hub diagnostics & quota-pace engine for Tab 1 (`额度与诊断`).
 *
 * 1:1 port of `chuanban-diag` (`diag-logic.js` + `diagnostics.mjs`) pure math,
 * thresholds, quota cards and per-request diagnostics, scoped to
 * `all | gpt | opc`. Never leaks raw filesystem paths or API keys.
 */

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const DAY_SEC = 86400;
const GMT8_OFFSET_MS = 8 * 3600 * 1000;
const UNKNOWN_PROJECT = '未标注项目';
const MAX_VALID_DATE_MS = 8.64e15;
const DEFAULT_CODEX_DIR = path.join(os.homedir(), '.codex');
const DEFAULT_OPENCODE_DB_PATH = path.join(
  os.homedir(),
  '.local',
  'share',
  'opencode',
  'opencode.db',
);
const CODEX_INDEX_FILE = 'diag-index-codex.json';
const CODEX_INDEX_VERSION = 4;
const MAX_CODEX_SCAN_DEPTH = 8;

function num(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function finiteNumberOrNull(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nonNeg(value) {
  return Math.max(0, num(value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function clampFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function firstPresentValue(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return { present: true, value: v };
  }
  return { present: false, value: undefined };
}

const DIAG_TRAILING_TIER_PAREN_RE =
  /\s*\(\s*(?:free\s*\u00b7\s*)?[a-z][a-z0-9_-]{0,19}\s*\)\s*$/i;

/**
 * Canonical model identity for cache-drop continuity. Strips trailing
 * reasoning-effort parentheticals (e.g. "(High)", "(Free · Ultra)") while
 * keeping the underlying model id distinct across different base models.
 */
function diagBaseModelKey(model) {
  let text = String(model ?? '').trim().toLowerCase();
  if (!text) return '';
  let changed = true;
  while (changed) {
    changed = false;
    const next = text.replace(DIAG_TRAILING_TIER_PAREN_RE, '').trimEnd();
    if (next !== text) {
      text = next;
      changed = true;
    }
  }
  return text.replace(/\s+/g, ' ');
}

function modelSearchMiddleDotVariant(model) {
  const text = String(model ?? '').trim();
  if (!text) return '';
  return text.replace(/\s*\(([^()]+)\)\s*$/, ' \u00b7 $1');
}

function basenameAny(rawPath) {
  const text = String(rawPath ?? '').trim().replace(/[\\/]+$/, '');
  if (!text) return '';
  const parts = text.split(/[\\/]+/);
  return parts[parts.length - 1] || '';
}

function safeProjectName(cwd) {
  return basenameAny(cwd) || UNKNOWN_PROJECT;
}

function makeProjectKey(rawPath, fallbackName) {
  const normalized = String(rawPath ?? '').trim().replace(/[\\/]+$/, '').toLowerCase();
  if (!normalized) {
    return `name:${String(fallbackName || UNKNOWN_PROJECT).toLowerCase()}`;
  }
  const digest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  return `dir:${digest}`;
}

function sanitizeId(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const base = basenameAny(text) || text;
  return base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 128);
}

function safeToIso(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > MAX_VALID_DATE_MS) {
    return null;
  }
  return new Date(ms).toISOString();
}

/**
 * Collapse arbitrary error text into a short ASCII code. Never returns
 * headers, tokens, or filesystem paths.
 */
function sanitizeErrorReason(raw, fallback = 'unavailable') {
  if (typeof raw !== 'string') return fallback;
  const text = raw.trim();
  if (!text) return fallback;
  if (/^[a-z0-9_.:-]{1,64}$/i.test(text) && !/^sk-/i.test(text) && !/^oc_sk_/i.test(text)) {
    return text;
  }
  if (/timeout/i.test(text)) return 'timeout';
  return fallback;
}

function isoToSec(iso) {
  if (typeof iso !== 'string' || !iso.trim()) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function parseJsonLoose(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Ported chuanban-diag pure math & constants                          */
/* ------------------------------------------------------------------ */

export const DEFAULT_DIAG_THRESHOLDS = {
  maxIntervalSec: 300,
  minContextTok: 16000,
  minCacheRate: 0.5,
  maxDropPct: 0.3,
};

export function fmtDurSec(sec, en = false) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
  const diff = Math.max(0, Math.round(sec));
  if (diff < 60) return en ? '<1m' : '<1分钟';
  const m = Math.floor(diff / 60);
  if (m < 60) return en ? `${m}m` : `${m}分钟`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return en ? (rh > 0 ? `${d}d ${rh}h` : `${d}d`) : rh > 0 ? `${d}天 ${rh}h` : `${d}天`;
}

export function computeQuotaPace({
  remainingFraction,
  resetSec,
  windowSec,
  nowSec = Math.floor(Date.now() / 1000),
  blockedByWeekly = false,
} = {}) {
  if (remainingFraction === null || remainingFraction === undefined || remainingFraction === '') {
    return { status: 'unknown', level: 'muted', markerPct: null };
  }
  const r = Number(remainingFraction);
  if (!Number.isFinite(r)) {
    return { status: 'unknown', level: 'muted', markerPct: null };
  }
  const clampedR = Math.max(0, Math.min(1, r));
  const used = 1 - clampedR;
  const usedPct = used > 0 ? Math.max(1, Math.round(used * 100)) : 0;

  if (blockedByWeekly) {
    return {
      status: 'blocked_by_weekly',
      level: 'muted',
      markerPct: null,
      pace: null,
      usedPct,
      exhaustInSec: null,
      earlyBySec: null,
      safePerDayPct: null,
      safePerHourPct: null,
      projectedAtResetPct: Math.round(clampedR * 100),
      elapsedSec: 0,
      timeLeftSec: null,
    };
  }
  if (!resetSec || !Number.isFinite(resetSec) || resetSec <= DAY_SEC) {
    return {
      status: 'idle',
      level: 'muted',
      markerPct: null,
      pace: null,
      usedPct,
      exhaustInSec: null,
      earlyBySec: null,
      safePerDayPct: null,
      safePerHourPct: null,
      projectedAtResetPct: Math.round(clampedR * 100),
      elapsedSec: 0,
      timeLeftSec: null,
    };
  }

  const wSec = Math.max(1, Number(windowSec) || 604800);
  if (resetSec <= nowSec) {
    return {
      status: 'resetting',
      level: 'ok',
      markerPct: 0,
      pace: null,
      usedPct,
      exhaustInSec: null,
      earlyBySec: 0,
      safePerDayPct: null,
      safePerHourPct: null,
      projectedAtResetPct: 100,
      elapsedSec: wSec,
      timeLeftSec: 0,
    };
  }

  const timeLeftSec = Math.max(0, Math.min(wSec, Math.floor(resetSec - nowSec)));
  const elapsedSec = wSec - timeLeftSec;
  const markerPct = Math.round((timeLeftSec / wSec) * 1000) / 10;
  const safePerDayPct =
    timeLeftSec > 0 ? Math.round(((clampedR * 100) / (timeLeftSec / 86400)) * 10) / 10 : null;
  const safePerHourPct =
    timeLeftSec > 0 ? Math.round(((clampedR * 100) / (timeLeftSec / 3600)) * 10) / 10 : null;

  if (clampedR <= 0) {
    return {
      status: 'exhausted',
      level: 'crit',
      markerPct,
      pace: null,
      usedPct: 100,
      exhaustInSec: 0,
      earlyBySec: timeLeftSec,
      safePerDayPct,
      safePerHourPct,
      projectedAtResetPct: 0,
      elapsedSec,
      timeLeftSec,
    };
  }

  const earlySecCutoff = wSec >= DAY_SEC ? 3600 : Math.min(900, Math.round(wSec * 0.03));
  const earlyUsedCutoff = wSec >= DAY_SEC ? 0.02 : 0.015;
  if (elapsedSec < earlySecCutoff && used < earlyUsedCutoff) {
    return {
      status: 'early',
      level: 'ok',
      markerPct,
      pace: null,
      usedPct,
      exhaustInSec: null,
      earlyBySec: null,
      safePerDayPct,
      safePerHourPct,
      projectedAtResetPct: Math.round(clampedR * 100),
      elapsedSec,
      timeLeftSec,
    };
  }

  if (used <= 0.0005) {
    return {
      status: 'healthy',
      level: 'ok',
      markerPct,
      pace: 0,
      usedPct: 0,
      exhaustInSec: null,
      earlyBySec: 0,
      safePerDayPct,
      safePerHourPct,
      projectedAtResetPct: Math.round(clampedR * 100),
      elapsedSec,
      timeLeftSec,
    };
  }

  const burnPerSec = used / Math.max(elapsedSec, 60);
  const paceRaw = used / Math.max(elapsedSec / wSec, 1e-4);
  const pace = Math.round(paceRaw * 10) / 10;
  const exhaustInSec = Math.round(clampedR / burnPerSec);

  if (exhaustInSec < timeLeftSec) {
    const earlyWarn =
      wSec >= DAY_SEC
        ? elapsedSec < 12 * 3600 && clampedR >= 0.5
        : (elapsedSec < 1800 && clampedR >= 0.75) || (clampedR >= 0.35 && exhaustInSec >= 3600);
    return {
      status: 'exhaust',
      level: earlyWarn ? 'warn' : 'crit',
      markerPct,
      pace,
      usedPct,
      exhaustInSec,
      earlyBySec: timeLeftSec - exhaustInSec,
      safePerDayPct,
      safePerHourPct,
      projectedAtResetPct: 0,
      elapsedSec,
      timeLeftSec,
    };
  }

  const projectedAtResetPct = Math.max(
    0,
    Math.round((clampedR - burnPerSec * timeLeftSec) * 100),
  );
  return {
    status: 'healthy',
    level: projectedAtResetPct < 10 ? 'warn' : 'ok',
    markerPct,
    pace,
    usedPct,
    exhaustInSec,
    earlyBySec: 0,
    safePerDayPct,
    safePerHourPct,
    projectedAtResetPct,
    elapsedSec,
    timeLeftSec,
  };
}

export function formatQuotaForecast(paceInfo, { isWeekly = true, en = false, windowLabel = '' } = {}) {
  if (!paceInfo || paceInfo.status === 'unknown') return null;
  if (paceInfo.status === 'blocked_by_weekly') {
    return {
      level: 'muted',
      badge: en ? 'Unavailable' : '暂不可用',
      text: en
        ? 'Weekly quota is 0% · resumes when weekly resets'
        : '本周总额度已用完，需等下方周限额重置后恢复',
    };
  }
  if (paceInfo.status === 'resetting') {
    return {
      level: 'ok',
      badge: en ? 'Resetting' : '即将重置',
      text: en ? 'Reset time reached · click Refresh' : '已到重置时间，点击右上角「刷新」同步新周期',
    };
  }
  if (paceInfo.status === 'idle') {
    return {
      level: 'muted',
      badge: en ? 'Not Started' : '未开始',
      text: en ? 'Full · timer starts on first request' : '当前满额，发送首次请求后开始计时',
    };
  }
  if (paceInfo.status === 'exhausted') {
    return {
      level: 'crit',
      badge: en ? 'Depleted' : '已用完',
      text: isWeekly
        ? en
          ? 'Weekly quota used up · switch model pool until reset'
          : '本周额度已用完，重置前请切换其他模型池'
        : en
          ? '5h quota used up · resumes after countdown'
          : '本轮 5h 额度已用完，倒计时结束后自动恢复',
    };
  }
  if (paceInfo.status === 'early') {
    return {
      level: 'ok',
      badge: en ? 'Just Reset' : '刚重置',
      text: en ? 'New cycle just started · plenty of quota' : '新周期刚开始，当前余量充裕',
    };
  }

  if (paceInfo.status === 'exhaust') {
    if (isWeekly && paceInfo.level === 'warn') {
      return {
        level: 'warn',
        badge: en ? 'Fast Start' : '近期消耗较快',
        text: en
          ? `Used ${paceInfo.usedPct}% in ${fmtDurSec(paceInfo.elapsedSec, true)} · keep ≤${paceInfo.safePerDayPct}%/day to last the week`
          : `开局 ${fmtDurSec(paceInfo.elapsedSec, false)} 已用 ${paceInfo.usedPct}%，后续每天控在 ${paceInfo.safePerDayPct}% 内即可够用整周`,
      };
    }
    if (isWeekly) {
      return {
        level: 'crit',
        badge: en ? 'Runs Out Early' : '预计提前用完',
        text: en
          ? `Runs out in ~${fmtDurSec(paceInfo.exhaustInSec, true)} at current rate · keep ≤${paceInfo.safePerDayPct}%/day`
          : `按当前速度约 ${fmtDurSec(paceInfo.exhaustInSec, false)} 后用完，接下来每天需 ≤${paceInfo.safePerDayPct}% 才够用`,
      };
    }
    return {
      level: paceInfo.level,
      badge:
        paceInfo.level === 'warn'
          ? en
            ? 'Fast Burn'
            : '消耗偏快'
          : en
            ? 'Runs Out Early'
            : '预计提前用完',
      text: en
        ? `Runs out in ~${fmtDurSec(paceInfo.exhaustInSec, true)} (${fmtDurSec(paceInfo.earlyBySec, true)} before reset)`
        : `按当前速度约 ${fmtDurSec(paceInfo.exhaustInSec, false)} 后用完（比重置早 ${fmtDurSec(paceInfo.earlyBySec, false)}）`,
    };
  }

  if (paceInfo.level === 'warn') {
    return {
      level: 'warn',
      badge: en ? 'Tight' : '余量偏紧',
      text: en
        ? `Close to cap (~${paceInfo.projectedAtResetPct}% left at reset)`
        : `按当前速度临近重置仅剩约 ${paceInfo.projectedAtResetPct}%`,
    };
  }

  return {
    level: 'ok',
    badge: en ? 'Plenty' : '额度充裕',
    text: en
      ? `Enough until reset (~${paceInfo.projectedAtResetPct}% est. remaining)`
      : `按当前进度够用，重置时预计还剩 ~${paceInfo.projectedAtResetPct}%`,
  };
}

export function calcBarFillPct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(100, Math.max(2, Math.round(n)));
}

export function classifyDropAdvice(item, en = false) {
  if (!item || typeof item !== 'object') return '';
  if (item.diagStatus === 'cache_drop') {
    switch (item.dropHintCode) {
      case 'near_ttl':
        return en
          ? 'Interval approached prompt-cache TTL (~4-5m), so cached prefix likely expired right before this turn. Continue earlier or compact before pausing.'
          : '请求间隔接近缓存有效期（约 4–5 分钟），旧上下文缓存可能刚过期。建议缩短停顿或提前做一次压缩。';
      case 'prefix_reset':
        return en
          ? 'Entire prefix missed cache (near 0% hit). Check whether system instructions, MCP tools, or pinned rules changed mid-session.'
          : '历史前缀几乎全部未命中，通常是中途修改了系统提示、MCP 工具集或工作区规则导致前缀指纹失效。';
      case 'ctx_shift':
        return en
          ? 'Large context size jump or trim invalidated cached prefix. Avoid repeatedly inserting/removing early files or large blocks.'
          : '上下文长度出现较大幅度跳变，触发前缀重算。建议避免在对话前段反复增删大文件或切换工作区上下文。';
      default:
        return en
          ? 'Partial prefix invalidation within a short interval. Check mid-thread file edits or tool schema changes.'
          : '短间隔内发生部分缓存前缀失效，建议检查本轮是否修改了前序文件内容或工具配置。';
    }
  }
  if (item.diagReason === 'context_expansion') {
    return en
      ? 'Previous cache remained intact (0 lost tokens); lower hit % reflects newly added input rather than a cache drop.'
      : '历史缓存实际已全部命中（0 token 失效），命中率下降是因为本轮新塞入了较多文件或文本内容，并非真正掉缓存。';
  }
  if (item.kind === 'compaction' || item.diagStatus === 'compaction') {
    return en
      ? 'Context compaction step (step_type=23) summarized earlier turns to reclaim context window; the next turn will rebuild cache once.'
      : '上下文压缩步骤（step_type=23）已将早先对话浓缩以释放窗口，紧随其后的首轮会正常重建缓存。';
  }
  if (item.diagStatus === 'post_compaction') {
    return en
      ? 'Expected first-turn cache rebuild immediately following context compaction (not flagged as an anomaly).'
      : '紧接在上下文压缩后的首轮缓存重建，属于预期重置，不计入异常掉缓存。';
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* Pricing & context windows                                           */
/* ------------------------------------------------------------------ */

export function resolveDiagModelPricing(modelName, poolName = '', options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.pricingRegistry || opts.registry || getDefaultPricingRegistry();
  const resolved = resolveModelPricing(modelName, {
    ...opts,
    pool: poolName,
    registry,
  });
  return {
    in: resolved.in,
    cache: resolved.cache,
    out: resolved.out,
    approx: Boolean(resolved.approx),
  };
}

export function estimateDiagCallCost({
  inTok = 0,
  cacheRead = 0,
  cacheWrite = 0,
  outTok = 0,
  model = '',
  pool = '',
  timestampMs,
  contextTokens,
  pricingRegistry,
  registry,
  holidayMap,
  recordTs,
} = {}) {
  const reg = pricingRegistry || registry || getDefaultPricingRegistry();
  const tsMs = Number.isFinite(Number(timestampMs))
    ? Number(timestampMs)
    : Number.isFinite(Number(recordTs)) && Number(recordTs) > 0
      ? Number(recordTs) * 1000
      : undefined;
  const est = estimateCallCost({
    inTok,
    cacheRead,
    cacheWrite,
    outTok,
    model,
    pool,
    timestampMs: tsMs,
    contextTokens,
    registry: reg,
    holidayMap,
  });
  return {
    inCostUsd: est.inCostUsd,
    cacheCostUsd: est.cacheCostUsd,
    outCostUsd: est.outCostUsd,
    costUsd: est.costUsd,
    approx: Boolean(est.approx),
    rate: { in: est.rate.in, cache: est.rate.cache, out: est.rate.out },
    pricingSource: est.pricingSource,
    pricingPeriod: est.pricingPeriod,
    offPeak: Boolean(est.offPeak),
    offPeakReason: est.offPeakReason ?? null,
    holidayName: est.holidayName ?? null,
    longContextApplied: Boolean(est.longContextApplied),
    longContextThreshold: est.longContextThreshold ?? null,
    canonicalModel: est.resolved?.canonicalId || '',
    cacheWriteRate: est.resolved?.cacheWrite ?? est.rate.in,
  };
}

export function estimateCacheWasteUsd(lostCacheTok, rate) {
  if (!rate || !Number.isFinite(lostCacheTok) || lostCacheTok <= 0) return 0;
  const deltaPerMillion = Math.max(0, Number(rate.in || 0) - Number(rate.cache || 0));
  return (lostCacheTok / 1e6) * deltaPerMillion;
}

export function getDiagModelContextWindow(modelName, poolName = '', sessionMeta = null) {
  const s = String(modelName || '').trim().toLowerCase();
  const p = String(poolName || '').trim();
  const metaWindow = Number(sessionMeta?.context_window ?? sessionMeta?.contextWindow);
  const isGpt = /^gpt-(5|6)/i.test(s);
  if (isGpt && Number.isFinite(metaWindow) && metaWindow > 0) {
    return Math.round(metaWindow);
  }
  if (/^gpt-(5|6)/i.test(s)) return 400000;
  if (s.includes('gpt-oss')) return 128000;
  if (s.includes('deepseek')) return 128000;
  if (s.includes('claude') || s.includes('opus') || s.includes('sonnet') || s.includes('haiku') || p === 'Claude') {
    return 200000;
  }
  if (
    s.includes('gemini') ||
    s.includes('hydrogen') ||
    s.includes('carbon') ||
    s.includes('neon') ||
    s.includes('argon') ||
    s.includes('orchestrator')
  ) {
    return 1000000;
  }
  return 128000;
}

/* ------------------------------------------------------------------ */
/* Per-request diagnostics (ported from diagnostics.mjs)               */
/* ------------------------------------------------------------------ */

function computeCallCost(call, pricingOptions = {}) {
  // Always value calls with the unified official API pricing engine, ignoring
  // channel-reported `$0` free-tier costs and stale OpenCode DB cost fields.
  const tsSec = Number(call?.ts);
  return estimateDiagCallCost({
    inTok: call.inTok,
    cacheRead: call.cacheRead,
    cacheWrite: call.cacheWrite,
    outTok: call.outTok,
    model: call.model,
    pool: call.pool,
    timestampMs: Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : undefined,
    contextTokens:
      nonNeg(call.inTok) + nonNeg(call.cacheRead) + nonNeg(call.cacheWrite),
    pricingRegistry: pricingOptions.pricingRegistry || pricingOptions.registry,
    holidayMap: pricingOptions.holidayMap,
  });
}

function toPricingItemFields(cost) {
  return {
    pricingSource: cost.pricingSource || null,
    pricingPeriod: cost.pricingPeriod ?? null,
    offPeak: Boolean(cost.offPeak),
    offPeakReason: cost.offPeakReason ?? null,
    holidayName: cost.holidayName ?? null,
    longContextApplied: Boolean(cost.longContextApplied),
    longContextThreshold: cost.longContextThreshold ?? null,
  };
}

/**
 * Analyze a single conversation's chronological calls and compaction events.
 * Marks short-interval cache drops without false alarms on post-compaction
 * rebuilds or model switches. Ported 1:1 from `chuanban-diag`.
 */
export function analyzeConversationCalls(
  resolvedCalls = [],
  compactionMarkers = [],
  { thresholds = DEFAULT_DIAG_THRESHOLDS, pricingRegistry, registry, holidayMap } = {},
) {
  const pricingOptions = {
    pricingRegistry: pricingRegistry || registry,
    holidayMap,
  };
  const maxIntervalSec = Number(thresholds?.maxIntervalSec ?? 300);
  const minContextTok = Number(thresholds?.minContextTok ?? 16000);
  const minCacheRate = Number(thresholds?.minCacheRate ?? 0.5);
  const maxDropPct = Number(thresholds?.maxDropPct ?? 0.3);

  const timeline = [];
  for (const c of Array.isArray(resolvedCalls) ? resolvedCalls : []) {
    if (!c || typeof c !== 'object') continue;
    timeline.push({
      type: c.kind === 'compaction' ? 'compaction_call' : 'regular_call',
      stepIdx: Number(c.stepIdx) || 0,
      gIdx: Number(c.gIdx ?? -1),
      ts: Number(c.ts) || 0,
      orderWeight: c.kind === 'compaction' ? 1 : 2,
      call: c,
    });
  }
  for (const m of Array.isArray(compactionMarkers) ? compactionMarkers : []) {
    if (!m || typeof m !== 'object') continue;
    timeline.push({
      type: 'compaction_marker',
      stepIdx: Number(m.stepIdx) || 0,
      gIdx: -1,
      ts: Number(m.ts) || 0,
      orderWeight: 1,
      call: null,
    });
  }

  timeline.sort((a, b) => {
    if (a.stepIdx !== b.stepIdx) return a.stepIdx - b.stepIdx;
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.orderWeight !== b.orderWeight) return a.orderWeight - b.orderWeight;
    return a.gIdx - b.gIdx;
  });

  const analyzed = [];
  let prevRegular = null;
  const prevByModel = new Map();
  let prevAnyTs = 0;
  let compactionPending = false;

  for (const ev of timeline) {
    if (ev.type === 'compaction_marker') {
      compactionPending = true;
      prevByModel.clear();
      if (ev.ts > 0) prevAnyTs = ev.ts;
      continue;
    }

    const c = ev.call;
    const inTok = Number(c.inTok) || 0;
    const cacheRead = Number(c.cacheRead) || 0;
    const cacheWrite = nonNeg(c.cacheWrite);
    const outTok = Number(c.outTok) || 0;
    const thinkTok = Number(c.thinkTok) || 0;
    const respTok = Number(c.respTok) || 0;
    const ctxTok = inTok + cacheRead + cacheWrite;
    const totalTok = ctxTok + outTok;
    const cacheRate = ctxTok > 0 ? cacheRead / ctxTok : null;
    const cost = computeCallCost({ ...c, inTok, cacheRead, cacheWrite, outTok, ts: c.ts }, pricingOptions);
    const ctxLimitTok = getDiagModelContextWindow(c.model, c.pool, c.sessionMeta || null);
    const ctxUtilPct = ctxLimitTok ? Math.round((ctxTok / ctxLimitTok) * 1000) / 10 : null;

    if (ev.type === 'compaction_call') {
      const deltaSec = prevAnyTs > 0 && c.ts >= prevAnyTs ? c.ts - prevAnyTs : null;
      const item = {
        kind: 'compaction',
        ts: c.ts,
        stepIdx: c.stepIdx,
        gIdx: c.gIdx,
        durSec: Number(c.durSec) || 0,
        model: c.model,
        effort: c.effort || '',
        pool: c.pool,
        reqId: c.reqId || '',
        inTok,
        cacheRead,
        cacheWrite,
        outTok,
        thinkTok,
        respTok,
        ctxTok,
        ctxLimitTok,
        ctxUtilPct,
        prevCtxTok: null,
        totalTok,
        cacheRate,
        deltaSec,
        diagStatus: 'compaction',
        diagReason: '',
        dropHintCode: '',
        prevCacheRate: null,
        lostCacheTok: 0,
        wasteUsd: 0,
        inCostUsd: cost.inCostUsd,
        cacheCostUsd: cost.cacheCostUsd,
        outCostUsd: cost.outCostUsd,
        costUsd: cost.costUsd,
        approxCost: cost.approx,
        rate: cost.rate,
        ...toPricingItemFields(cost),
      };
      item.adviceZh = classifyDropAdvice(item, false);
      analyzed.push(item);
      compactionPending = true;
      prevByModel.clear();
      if (c.ts > 0) prevAnyTs = c.ts;
      continue;
    }

    const baseModelKey = diagBaseModelKey(c.model);
    const prevSameModel = prevByModel.get(baseModelKey) || null;
    const prevRegularSameBase =
      prevRegular && diagBaseModelKey(prevRegular.model) === baseModelKey ? prevRegular : null;
    const baseline = prevRegularSameBase || prevSameModel;
    const deltaSec =
      baseline && baseline.ts > 0 && c.ts >= baseline.ts
        ? c.ts - baseline.ts
        : prevRegular && prevRegular.ts > 0 && c.ts >= prevRegular.ts
          ? c.ts - prevRegular.ts
          : null;
    let diagStatus = 'normal';
    let diagReason = '';
    let dropHintCode = '';
    let prevCacheRate = null;
    let lostCacheTok = 0;
    let wasteUsd = 0;

    if (compactionPending) {
      diagStatus = 'post_compaction';
      compactionPending = false;
    } else if (!prevRegular) {
      diagStatus = 'cold_start';
    } else if (!baseline) {
      diagStatus = 'model_switch';
    } else if (
      deltaSec !== null &&
      deltaSec <= maxIntervalSec &&
      ctxTok >= minContextTok &&
      cacheRate !== null
    ) {
      const lowHit = cacheRate < minCacheRate;
      const sharpDrop =
        baseline.cacheRate !== null && baseline.cacheRate - cacheRate >= maxDropPct;
      if (lowHit || sharpDrop) {
        const expectedCacheBaseline = Math.min(baseline.ctxTok, ctxTok);
        const candLostCacheTok = Math.min(inTok, Math.max(0, expectedCacheBaseline - cacheRead));
        if (candLostCacheTok > 0) {
          diagStatus = 'cache_drop';
          diagReason = lowHit && sharpDrop ? 'low_and_drop' : sharpDrop ? 'sharp_drop' : 'low_hit';
          prevCacheRate = baseline.cacheRate;
          lostCacheTok = candLostCacheTok;
          wasteUsd = estimateCacheWasteUsd(lostCacheTok, cost.rate);
          if (deltaSec >= Math.max(180, Math.round(maxIntervalSec * 0.75))) {
            dropHintCode = 'near_ttl';
          } else if (cacheRead === 0 || cacheRate < 0.05) {
            dropHintCode = 'prefix_reset';
          } else if (
            baseline.ctxTok > 0 &&
            Math.abs(ctxTok - baseline.ctxTok) / baseline.ctxTok >= 0.25
          ) {
            dropHintCode = 'ctx_shift';
          } else {
            dropHintCode = 'partial_invalidation';
          }
        } else if (lowHit) {
          diagReason = 'context_expansion';
        }
      }
    }

    const item = {
      kind: 'regular',
      ts: c.ts,
      stepIdx: c.stepIdx,
      gIdx: c.gIdx,
      durSec: 0,
      model: c.model,
      effort: c.effort || '',
      pool: c.pool,
      reqId: c.reqId || '',
      inTok,
      cacheRead,
      cacheWrite,
      outTok,
      thinkTok,
      respTok,
      ctxTok,
      ctxLimitTok,
      ctxUtilPct,
      prevCtxTok: baseline ? baseline.ctxTok : prevRegular ? prevRegular.ctxTok : null,
      totalTok,
      cacheRate,
      deltaSec,
      diagStatus,
      diagReason,
      dropHintCode,
      prevCacheRate,
      lostCacheTok,
      wasteUsd,
      inCostUsd: cost.inCostUsd,
      cacheCostUsd: cost.cacheCostUsd,
      outCostUsd: cost.outCostUsd,
      costUsd: cost.costUsd,
      approxCost: cost.approx,
      rate: cost.rate,
      ...toPricingItemFields(cost),
    };
    item.adviceZh = classifyDropAdvice(item, false);
    analyzed.push(item);
    prevRegular = item;
    prevByModel.set(baseModelKey, item);
    if (c.ts > 0) prevAnyTs = c.ts;
  }

  return analyzed;
}

function toDiagEvent(item, conv) {
  return {
    ...item,
    cid: conv.cid,
    title: conv.title,
    projectName: conv.projectName,
    projectKey: conv.projectKey,
    source: conv.source,
    sourceLabel: conv.sourceLabel,
    platform: conv.platform,
    pool: item.pool || conv.pool,
    isSubagent: Boolean(conv.isSubagent),
    adviceZh: item.adviceZh || classifyDropAdvice(item, false),
  };
}

function compareEventsDesc(a, b) {
  if (b.ts !== a.ts) return b.ts - a.ts;
  if (b.stepIdx !== a.stepIdx) return b.stepIdx - a.stepIdx;
  return b.gIdx - a.gIdx;
}

/* ------------------------------------------------------------------ */
/* Local collectors — GPT (Codex .jsonl)                               */
/* ------------------------------------------------------------------ */

function collectJsonlFiles(dir, depth = 0, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_CODEX_SCAN_DEPTH) collectJsonlFiles(fullPath, depth + 1, acc);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) continue;
    try {
      const stat = fs.statSync(fullPath);
      acc.push({ file: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Unreadable file: skip rather than failing the whole scan.
    }
  }
  return acc;
}

function parseTimestampMs(raw, fallbackMs) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text) {
      if (/^\d+(\.\d+)?$/.test(text)) {
        const n = Number(text);
        if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
      }
      const parsed = Date.parse(text);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return fallbackMs;
}

function readUsageNumber(usage, keys) {
  if (!usage || typeof usage !== 'object') return 0;
  for (const key of keys) {
    if (usage[key] !== undefined && usage[key] !== null && usage[key] !== '') {
      return nonNeg(usage[key]);
    }
  }
  return 0;
}

function looksLikeUsage(value) {
  if (!value || typeof value !== 'object') return false;
  return [
    'input_tokens',
    'inputTokens',
    'cached_input_tokens',
    'cachedInputTokens',
    'output_tokens',
    'outputTokens',
    'total_tokens',
    'totalTokens',
  ].some((key) => value[key] !== undefined && value[key] !== null);
}

function normalizeCodexUsage(usage, { lastUsageIncludesReasoning } = {}) {
  const rawInput = readUsageNumber(usage, ['input_tokens', 'inputTokens']);
  const cacheRead = readUsageNumber(usage, ['cached_input_tokens', 'cachedInputTokens']);
  const cacheWrite = readUsageNumber(usage, [
    'cache_write_input_tokens',
    'cacheWriteInputTokens',
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
  ]);
  const rawOutput = readUsageNumber(usage, ['output_tokens', 'outputTokens']);
  const reasoning = readUsageNumber(usage, ['reasoning_output_tokens', 'reasoningOutputTokens']);
  const reportedTotal = readUsageNumber(usage, ['total_tokens', 'totalTokens']);

  let input;
  if (reportedTotal > 0 && rawInput + cacheRead + cacheWrite + rawOutput === reportedTotal) {
    input = rawInput;
  } else if (rawInput >= cacheRead + cacheWrite) {
    input = rawInput - cacheRead - cacheWrite;
  } else {
    input = rawInput;
  }

  const sumWithReasoning = input + cacheRead + cacheWrite + rawOutput + reasoning;
  const sumWithoutReasoning = input + cacheRead + cacheWrite + rawOutput;
  const reasoningSeparate =
    lastUsageIncludesReasoning === false || (reportedTotal > 0 && sumWithReasoning === reportedTotal);

  const output = rawOutput;
  const totalTokens = reasoningSeparate ? sumWithReasoning : sumWithoutReasoning;
  const netTokens = reasoningSeparate ? input + output + reasoning : input + output;

  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    totalTokens,
    netTokens,
    reasoningSeparate,
  };
}

const DELTA_FIELDS = [
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'cache_creation_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
];

function computeTotalDelta(current) {
  if (!current || typeof current !== 'object') return null;
  const cur = {};
  for (const field of DELTA_FIELDS) cur[field] = nonNeg(current[field]);
  return cur;
}

function deltaUsage(current, previous) {
  const delta = {};
  let any = false;
  for (const field of DELTA_FIELDS) {
    const diff = Math.max(0, nonNeg(current[field]) - nonNeg(previous?.[field]));
    delta[field] = diff;
    if (diff > 0) any = true;
  }
  return any ? delta : null;
}

function textFromContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('\n');
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') return value.text;
  return '';
}

export function redactTitleCredentials(title) {
  return title
    .replace(/(?<!\w)["']?Authorization\b["']?[^\S\r\n]*:[^\r\n]*/gi, '[REDACTED]')
    .replace(/(?<!\w)["']?(?:[A-Za-z0-9_-]*(?:api_?key|secret|token|password))["']?[^\S\r\n]*[:=][^\S\r\n]*(?:(["'`])(?:(?!\1)[^\\\r\n]|\\[^\r\n]?)*(?:\1|(?=\r?$))|(?:Bearer[^\S\r\n]+)?[^\s,;'"`<>}\]]+)/gim, '[REDACTED]')
    .replace(/\bBearer[^\S\r\n]+[A-Za-z0-9._~+\/=-]+/gi, '[REDACTED]')
    .replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{8,}|oc_sk_[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{10,})/g, '[REDACTED]');
}

function cleanUserTitle(raw) {
  let text = String(raw || '').replace(/\r\n/g, '\n');
  text = text.replace(
    /<(environment_context|user_instructions|permissions)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ' ',
  );
  text = text.replace(/<\/?(environment_context|user_instructions|permissions)\b[^>]*>/gi, ' ');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines[0] || '';
  return redactTitleCredentials(first).slice(0, 72).trim();
}

function extractCodexUserText(record) {
  const payload =
    record && record.payload && typeof record.payload === 'object' ? record.payload : {};
  if (record?.type === 'event_msg' && payload.type === 'user_message') {
    return textFromContent(firstDefined(payload.message, payload.text, payload.content));
  }
  if (
    record?.type === 'response_item' &&
    payload.type === 'message' &&
    payload.role === 'user'
  ) {
    return textFromContent(payload.content);
  }
  if (payload.role === 'user') {
    return textFromContent(firstDefined(payload.content, payload.message));
  }
  return '';
}

export function isCompactionRecord(record) {
  const payload =
    record && record.payload && typeof record.payload === 'object' ? record.payload : {};
  const type = String(record?.type || '').toLowerCase();
  const payloadType = String(payload.type || payload.kind || '').toLowerCase();
  if (type === 'compaction' || type === 'context_compacted') return true;
  if (payloadType === 'compaction' || payloadType === 'context_compacted') return true;
  if (payload.context_compacted === true) return true;
  if (payload.info && payload.info.context_compacted === true) return true;
  return false;
}

const MAX_CODEX_RECORD_ID_LENGTH = 128;

/**
 * Deterministic, bounded (<=128 chars) Codex record identifier shared by
 * `hub-diag.mjs` and `token-analytics.mjs`, so ignoring a record from Tab 1
 * excludes the exact same record in both diagnostics and token analytics.
 */
export function buildCodexRecordId(sessionId, index, meta = {}) {
  const sid = String(sessionId || 'session');
  const shortId = `${sid}:${index}`;
  if (shortId.length <= MAX_CODEX_RECORD_ID_LENGTH) return shortId;
  const hash = crypto.createHash('sha256').update(sid).digest('hex').slice(0, 16);
  const ts = Math.max(0, Math.floor(Number(meta?.ts) || 0));
  const inTok = Math.max(0, Math.floor(Number(meta?.input) || 0));
  const cacheRead = Math.max(0, Math.floor(Number(meta?.cacheRead) || 0));
  const outTok = Math.max(0, Math.floor(Number(meta?.output) || 0));
  const bounded = `codex:${hash}:${ts}:${inTok}:${cacheRead}:${outTok}:${index}`;
  return bounded.length <= MAX_CODEX_RECORD_ID_LENGTH
    ? bounded
    : bounded.slice(0, MAX_CODEX_RECORD_ID_LENGTH);
}

function parseCodexDiagFile(filePath, fallbackMtimeMs) {
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }

  let currentCwd = '';
  let finalCwd = '';
  let currentModel = '';
  let currentEffort = '';
  let sessionId = '';
  let sessionContextWindow = null;
  let userTitle = '';
  const tokenUsageEntries = [];
  const tokenCountEntries = [];
  const compactionMarkers = [];
  const prevTotalBySeq = { current: null };

  const lines = text.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const trimmed = lines[lineIdx].trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object') continue;
    const type = record.type;
    const payload =
      record.payload && typeof record.payload === 'object' ? record.payload : {};
    const tsMs = parseTimestampMs(
      firstDefined(record.timestamp, payload.timestamp, record.ts, payload.ts),
      fallbackMtimeMs,
    );

    if (type === 'session_meta') {
      const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
      const cwd = firstDefined(payload.cwd, meta.cwd, payload.working_directory);
      if (typeof cwd === 'string' && cwd.trim()) {
        currentCwd = cwd.trim();
        finalCwd = currentCwd;
      }
      const id = firstDefined(payload.id, payload.session_id, meta.id);
      if (typeof id === 'string' && id.trim()) sessionId = sanitizeId(id);
      const model = firstDefined(payload.model, meta.model);
      if (typeof model === 'string' && model.trim()) currentModel = model.trim();
      const ctxWindow = Number(
        firstDefined(payload.context_window, meta.context_window, payload.contextWindow),
      );
      if (Number.isFinite(ctxWindow) && ctxWindow > 0) sessionContextWindow = ctxWindow;
      const effortField = firstPresentValue(
        payload.effort,
        payload.reasoning_effort,
        meta.effort,
        meta.reasoning_effort,
      );
      if (effortField.present) currentEffort = normalizeReasoningEffort(effortField.value);
    } else if (type === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
        currentCwd = payload.cwd.trim();
        finalCwd = currentCwd;
      }
      const model = firstDefined(payload.model, payload.model_name);
      if (typeof model === 'string' && model.trim()) currentModel = model.trim();
      // A fresh turn_context fully defines the turn's effort: missing or null
      // values clear any prior turn's effort instead of inheriting it.
      currentEffort = normalizeReasoningEffort(
        firstDefined(
          payload.effort,
          payload.reasoning_effort,
          payload.collaboration_mode?.settings?.reasoning_effort,
          '',
        ),
      );
    } else if (typeof payload.cwd === 'string' && payload.cwd.trim() && !currentCwd) {
      currentCwd = payload.cwd.trim();
      finalCwd = currentCwd;
    }

    if (!userTitle) {
      const extracted = cleanUserTitle(extractCodexUserText(record));
      if (extracted) userTitle = extracted;
    }

    if (isCompactionRecord(record)) {
      compactionMarkers.push({ ts: Math.floor(tsMs / 1000), stepIdx: lineIdx });
      continue;
    }

    if (type === 'token_usage_record') {
      const usage =
        payload.usage && typeof payload.usage === 'object'
          ? payload.usage
          : payload.token_usage && typeof payload.token_usage === 'object'
            ? payload.token_usage
            : looksLikeUsage(payload)
              ? payload
              : null;
      if (!usage || !looksLikeUsage(usage)) continue;
      const model =
        String(firstDefined(payload.model, payload.modelID, payload.model_id, currentModel, 'unknown')).trim() ||
        'unknown';
      const cwd =
        typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : currentCwd;
      const costRaw = nonNeg(
        firstDefined(
          payload.costUsd,
          payload.cost_usd,
          payload.cost,
          usage.costUsd,
          usage.cost_usd,
          usage.cost,
          0,
        ),
      );
      const includesReasoningFalse =
        payload.last_usage_includes_reasoning === false ||
        usage.last_usage_includes_reasoning === false;
      const effort = normalizeReasoningEffort(
        firstDefined(payload.effort, payload.reasoning_effort, currentEffort, ''),
      );
      tokenUsageEntries.push({
        ts: tsMs,
        stepIdx: lineIdx,
        usage,
        model,
        effort,
        cwd,
        costRaw,
        lastUsageIncludesReasoning: includesReasoningFalse ? false : undefined,
      });
      continue;
    }

    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info && typeof payload.info === 'object' ? payload.info : payload;
      const model = String(firstDefined(payload.model, info.model, currentModel, 'unknown')).trim() || 'unknown';
      const effort = normalizeReasoningEffort(
        firstDefined(payload.effort, payload.reasoning_effort, info.effort, currentEffort, ''),
      );
      const includesReasoningFalse =
        payload.last_usage_includes_reasoning === false ||
        info.last_usage_includes_reasoning === false ||
        info.last_token_usage?.last_usage_includes_reasoning === false;

      const last = info.last_token_usage;
      const curTotal =
        info.total_token_usage && typeof info.total_token_usage === 'object'
          ? computeTotalDelta(info.total_token_usage)
          : null;
      const prevTotal = prevTotalBySeq.current;
      const sameTotal =
        Boolean(curTotal && prevTotal) &&
        DELTA_FIELDS.every((field) => curTotal[field] === prevTotal[field]);

      if (curTotal) prevTotalBySeq.current = curTotal;
      if (sameTotal) continue;

      if (last && typeof last === 'object' && looksLikeUsage(last)) {
        tokenCountEntries.push({
          ts: tsMs,
          stepIdx: lineIdx,
          usage: last,
          model,
          effort,
          cwd: currentCwd,
          lastUsageIncludesReasoning: includesReasoningFalse ? false : undefined,
        });
      } else if (curTotal) {
        const delta = deltaUsage(curTotal, prevTotal);
        if (delta) {
          tokenCountEntries.push({
            ts: tsMs,
            stepIdx: lineIdx,
            usage: delta,
            model,
            effort,
            cwd: currentCwd,
            lastUsageIncludesReasoning: includesReasoningFalse ? false : undefined,
          });
        }
      }
    }
  }

  const chosen = tokenUsageEntries.length > 0 ? tokenUsageEntries : tokenCountEntries;
  const finalProject = safeProjectName(finalCwd || currentCwd);
  const fallbackSessionId = sanitizeId(path.basename(filePath, path.extname(filePath)));
  const resolvedSessionId = sessionId || fallbackSessionId || 'session';

  const resolvedCalls = [];
  for (let i = 0; i < chosen.length; i += 1) {
    const entry = chosen[i];
    const normalized = normalizeCodexUsage(entry.usage, {
      lastUsageIncludesReasoning: entry.lastUsageIncludesReasoning,
    });
    if (
      normalized.totalTokens === 0 &&
      normalized.netTokens === 0 &&
      normalized.input === 0 &&
      normalized.output === 0 &&
      normalized.cacheRead === 0 &&
      normalized.cacheWrite === 0
    ) {
      continue;
    }
    const rawCwd = entry.cwd || finalCwd || currentCwd;
    const projectName = safeProjectName(rawCwd) || finalProject;
    const projectKey = makeProjectKey(rawCwd, projectName);
    const outTok = normalized.output + (normalized.reasoningSeparate ? normalized.reasoning : 0);
    const call = {
      kind: 'regular',
      stepIdx: entry.stepIdx,
      gIdx: i,
      ts: Math.floor(entry.ts / 1000),
      durSec: 0,
      model: appendEffortToModel(entry.model, entry.effort),
      effort: entry.effort || '',
      pool: 'GPT',
      reqId: buildCodexRecordId(resolvedSessionId, i, {
        ts: entry.ts,
        input: normalized.input,
        cacheRead: normalized.cacheRead,
        output: normalized.output,
      }),
      inTok: normalized.input,
      cacheRead: normalized.cacheRead,
      cacheWrite: normalized.cacheWrite,
      outTok,
      respTok: normalized.reasoningSeparate
        ? normalized.output
        : Math.max(0, normalized.output - normalized.reasoning),
      thinkTok: normalized.reasoning,
      projectName,
      projectKey,
    };
    resolvedCalls.push(call);
  }

  if (resolvedCalls.length === 0 && compactionMarkers.length === 0) return null;

  const projectName = safeProjectName(finalCwd || currentCwd);
  return {
    cid: resolvedSessionId,
    title: userTitle || `Codex · ${projectName}`,
    projectName,
    projectKey: makeProjectKey(finalCwd || currentCwd, projectName),
    source: 'codex',
    sourceLabel: 'Codex',
    platform: 'gpt',
    pool: 'GPT',
    isSubagent: false,
    contextWindow: sessionContextWindow,
    resolvedCalls,
    compactionMarkers,
  };
}

function readCodexDiagIndex(cachePath) {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === CODEX_INDEX_VERSION &&
      parsed.files &&
      typeof parsed.files === 'object'
    ) {
      return parsed;
    }
  } catch {
    // Missing/corrupt cache: rebuild from logs.
  }
  return null;
}

function writeCodexDiagIndex(cachePath, dataDir, payload) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
    try {
      fs.renameSync(tmpPath, cachePath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan `~/.codex/sessions/**\/*.jsonl` into diagnostic conversations.
 * Incremental mtime/size cache lives in `<dataDir>/diag-index-codex.json`
 * when `dataDir` is writable; missing/unwritable dirs degrade silently.
 *
 * @returns {Array<Record<string, any>>} conversation objects
 */
export function collectCodexDiagConversations({ codexDir, dataDir, nowMs } = {}) {
  const dir = codexDir || DEFAULT_CODEX_DIR;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const sessionsDir = path.join(dir, 'sessions');
  const files = collectJsonlFiles(sessionsDir).sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
  );

  const cachePath = dataDir ? path.join(dataDir, CODEX_INDEX_FILE) : null;
  const cached = cachePath ? readCodexDiagIndex(cachePath) : null;
  const cachedFiles = cached && cached.files && typeof cached.files === 'object' ? cached.files : {};
  const nextFiles = {};
  const conversations = [];
  let changed = !cached;

  for (const { file, size, mtimeMs } of files) {
    const prev = cachedFiles[file];
    if (
      prev &&
      Number(prev.size) === size &&
      Number(prev.mtimeMs) === mtimeMs &&
      prev.conversation &&
      typeof prev.conversation === 'object'
    ) {
      nextFiles[file] = prev;
      conversations.push(prev.conversation);
      continue;
    }
    const parsed = parseCodexDiagFile(file, mtimeMs);
    if (parsed) {
      changed = true;
      nextFiles[file] = { size, mtimeMs, conversation: parsed };
      conversations.push(parsed);
    } else if (prev && prev.conversation) {
      nextFiles[file] = prev;
      conversations.push(prev.conversation);
    }
  }

  for (const key of Object.keys(cachedFiles)) {
    if (!Object.prototype.hasOwnProperty.call(nextFiles, key)) {
      changed = true;
      break;
    }
  }

  if (cachePath && changed) {
    writeCodexDiagIndex(cachePath, dataDir, {
      version: CODEX_INDEX_VERSION,
      updatedAt: new Date(now).toISOString(),
      files: nextFiles,
    });
  }

  return conversations;
}

/* ------------------------------------------------------------------ */
/* Local collectors — OPC (OpenCode read-only SQLite)                  */
/* ------------------------------------------------------------------ */

let cachedDatabaseSyncPromise = null;

/**
 * Lazily import `node:sqlite` so older Node versions never crash at module load.
 */
async function loadDatabaseSync() {
  if (!cachedDatabaseSyncPromise) {
    cachedDatabaseSyncPromise = import('node:sqlite')
      .then((mod) => (typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null))
      .catch(() => null);
  }
  return cachedDatabaseSyncPromise;
}

function normalizeOpenCodeTokens(tokens) {
  const t = tokens && typeof tokens === 'object' ? tokens : {};
  const cacheObj = t.cache && typeof t.cache === 'object' ? t.cache : {};
  const scalarCache = typeof t.cache === 'number' ? nonNeg(t.cache) : undefined;
  const input = nonNeg(firstDefined(t.input, t.inputTokens, t.input_tokens));
  const cacheRead = nonNeg(
    firstDefined(
      cacheObj.read,
      cacheObj.cacheRead,
      cacheObj.readTokens,
      scalarCache,
      t.cacheRead,
      t.cache_read,
      t.cachedInputTokens,
      t.cached_input_tokens,
    ),
  );
  const cacheWrite = nonNeg(
    firstDefined(
      cacheObj.write,
      cacheObj.cacheWrite,
      cacheObj.writeTokens,
      t.cacheWrite,
      t.cache_write,
      t.cacheCreationInputTokens,
      t.cache_creation_input_tokens,
    ),
  );
  const output = nonNeg(firstDefined(t.output, t.outputTokens, t.output_tokens));
  const reasoning = nonNeg(firstDefined(t.reasoning, t.reasoningTokens, t.reasoning_tokens));
  return { input, cacheRead, cacheWrite, output, reasoning };
}

function normalizeTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return Number.NaN;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'bigint') {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : Number.NaN;
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return Number.NaN;
    if (/^\d+(\.\d+)?$/.test(text)) {
      const n = Number(text);
      if (!Number.isFinite(n) || n <= 0) return Number.NaN;
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Strict OpenCode provider whitelist. Anything else (e.g. `minimax*`) is dropped.
 */
export function classifyDiagOpenCodeProvider(providerId) {
  const raw = String(providerId ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'opencode-go') {
    return {
      platform: 'opc-go',
      tier: 'opc-go',
      pool: 'OPC · Go',
      source: 'opc-go',
      sourceLabel: 'OpenCode · Go',
    };
  }
  if (raw === 'opencode' || raw === 'opencode-zen') {
    return {
      platform: 'opc-zen',
      tier: 'opc-zen',
      pool: 'OPC · Zen',
      source: 'opc-zen',
      sourceLabel: 'OpenCode · Zen',
    };
  }
  return null;
}

function getTableColumnMap(db, tableName) {
  const map = new Map();
  try {
    const rows = db.prepare(`PRAGMA table_info(${JSON.stringify(tableName)})`).all();
    for (const row of rows) {
      const name = String(row.name ?? row['name'] ?? '');
      if (name) map.set(name.toLowerCase(), name);
    }
  } catch {
    // Ignore missing table or PRAGMA failure.
  }
  return map;
}

function getTableNames(db) {
  const set = new Set();
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const row of rows) {
      const name = row.name ?? row['name'];
      if (name) set.add(String(name));
    }
  } catch {
    // ignore
  }
  return set;
}

function colRef(alias, cols, key) {
  const actual = cols.get(key.toLowerCase());
  if (!actual) return null;
  return `${alias}."${String(actual).replace(/"/g, '""')}"`;
}

function parseSessionModel(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  const text = String(raw).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Not JSON; maybe "provider/model".
  }
  const slash = text.indexOf('/');
  if (slash > 0) return { providerID: text.slice(0, slash), id: text.slice(slash + 1) };
  return { id: text };
}

function pickProviderId(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function readSessionRows(db, tables, tableName) {
  const map = new Map();
  if (!tables.has(tableName)) return map;
  const cols = getTableColumnMap(db, tableName);
  const idExpr = colRef('s', cols, 'id');
  if (!idExpr) return map;
  const select = [`${idExpr} AS id`];
  for (const [alias, key] of [
    ['directory', 'directory'],
    ['title', 'title'],
    ['parent_id', 'parent_id'],
    ['parentID', 'parent_id'],
    ['model', 'model'],
    ['provider_id', 'provider_id'],
    ['providerID', 'provider_id'],
    ['model_id', 'model_id'],
    ['modelID', 'model_id'],
  ]) {
    const expr = colRef('s', cols, alias);
    if (expr) select.push(`${expr} AS ${key}`);
  }
  try {
    const rows = db.prepare(`SELECT ${select.join(', ')} FROM ${tableName} s`).all();
    for (const row of rows) {
      const id = row.id !== undefined && row.id !== null ? String(row.id) : '';
      if (!id) continue;
      map.set(id, row);
    }
  } catch {
    // Ignore malformed session tables.
  }
  return map;
}

function buildOpenCodeDiagCall({ d, row, sessionModel, cls, ts, stepIdx, parentEffort = undefined }) {
  const tokens = normalizeOpenCodeTokens(d.tokens);
  const modelID =
    String(
      firstDefined(
        d.model?.id,
        d.model?.modelID,
        d.modelID,
        d.modelId,
        d.model_id,
        sessionModel?.id,
        sessionModel?.modelID,
        'unknown',
      ),
    ).trim() || 'unknown';
  const effort = normalizeReasoningEffort(
    firstPresentValue(
      d.model?.variant,
      d.variant,
      d.effort,
      d.reasoning_effort,
      parentEffort,
      sessionModel?.variant,
    ).value,
  );

  const createdMs = normalizeTimestampMs(d.time?.created);
  const completedMs = normalizeTimestampMs(d.time?.completed);
  const durSec =
    Number.isFinite(createdMs) && Number.isFinite(completedMs) && completedMs >= createdMs
      ? Math.round((completedMs - createdMs) / 1000)
      : 0;

  return {
    kind: 'regular',
    stepIdx,
    gIdx: stepIdx,
    ts,
    durSec,
    model: appendEffortToModel(modelID, effort),
    effort: effort || '',
    pool: cls.pool,
    reqId: row.id !== undefined && row.id !== null ? String(row.id) : '',
    inTok: tokens.input,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
    outTok: tokens.output + tokens.reasoning,
    respTok: tokens.output,
    thinkTok: tokens.reasoning,
  };
}

function readOpenCodeDiagConversations(DatabaseSyncCtor, dbPath, nowMs) {
  const db = new DatabaseSyncCtor(dbPath, { open: true, readOnly: true });
  try {
    const tables = getTableNames(db);
    const hasSessionMessage = tables.has('session_message');
    const hasMessage = tables.has('message');
    if (!hasSessionMessage && !hasMessage) {
      throw new Error('schema_unavailable');
    }

    const sessionV2 = readSessionRows(db, tables, 'session_v2');
    const sessionV1 = readSessionRows(db, tables, 'session');
    const groups = new Map();
    const seenIds = new Set();
    const parentEffortById = new Map();

    // Single SELECT per table: parse each row exactly once, collect user-message
    // explicit variants from the same parsed batch, then process assistant rows.
    const readParsedRows = (tableName) => {
      const cols = getTableColumnMap(db, tableName);
      if (!cols.has('data')) return [];
      const selectParts = [];
      const idExpr = colRef('m', cols, 'id');
      const sessionIdExpr = colRef('m', cols, 'session_id');
      const timeExpr = colRef('m', cols, 'time_created');
      const typeExpr = colRef('m', cols, 'type');
      const parentIdExpr = colRef('m', cols, 'parent_id') || colRef('m', cols, 'parentID');
      if (idExpr) selectParts.push(`${idExpr} AS id`);
      if (sessionIdExpr) selectParts.push(`${sessionIdExpr} AS session_id`);
      if (timeExpr) selectParts.push(`${timeExpr} AS time_created`);
      if (typeExpr) selectParts.push(`${typeExpr} AS type`);
      if (parentIdExpr) selectParts.push(`${parentIdExpr} AS parent_id`);
      selectParts.push(`${colRef('m', cols, 'data')} AS data`);
      try {
        const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM ${tableName} m`).all();
        const entries = [];
        for (const row of rows) {
          const d = parseJsonLoose(row.data);
          if (!d || typeof d !== 'object') continue;
          entries.push({ row, d });
        }
        return entries;
      } catch {
        return [];
      }
    };

    const sessionMessageEntries = hasSessionMessage ? readParsedRows('session_message') : [];
    const messageEntries = hasMessage ? readParsedRows('message') : [];

    const captureUserEffort = (entries, isUserRow) => {
      for (const { row, d } of entries) {
        if (!isUserRow(row, d)) continue;
        const variant = firstPresentValue(
          d.model?.variant,
          d.variant,
          d.effort,
          d.reasoning_effort,
        );
        if (!variant.present) continue;
        const id = row.id !== undefined && row.id !== null ? String(row.id) : '';
        if (id) parentEffortById.set(id, variant.value);
      }
    };
    captureUserEffort(
      sessionMessageEntries,
      (row, d) => String(row.type ?? '').trim().toLowerCase() === 'user' || d.role === 'user',
    );
    captureUserEffort(messageEntries, (_row, d) => d.role === 'user');

    const lookupParentEffort = (d, row) => {
      const parentId = String(
        firstDefined(
          d?.parentID,
          d?.parentId,
          d?.parent_id,
          row?.parent_id,
          row?.parentId,
          '',
        ) || '',
      );
      if (!parentId || !parentEffortById.has(parentId)) return undefined;
      return parentEffortById.get(parentId);
    };

    const resolveSessionModel = (sessionRow) =>
      parseSessionModel(sessionRow?.model) || {
        providerID: sessionRow?.provider_id ?? undefined,
        id: sessionRow?.model_id ?? undefined,
      };

    const ingestRow = ({ row, d, sessionRow, cls, parentEffort = undefined }) => {
      if (!d || typeof d !== 'object') return;
      if (!d.tokens || typeof d.tokens !== 'object') return;
      const id = row.id !== undefined && row.id !== null ? String(row.id) : '';
      if (id && seenIds.has(id)) return;
      const tsMs = normalizeTimestampMs(row.time_created);
      if (!Number.isFinite(tsMs)) return;
      if (id) seenIds.add(id);
      const sessionId = sanitizeId(row.session_id ?? row.sessionId ?? '') || 'session';
      const sessionModel = resolveSessionModel(sessionRow);
      const groupKey = `${sessionId}::${cls.tier}`;
      let group = groups.get(groupKey);
      if (!group) {
        const cwd =
          (typeof sessionRow?.directory === 'string' && sessionRow.directory) ||
          (typeof d.path?.cwd === 'string' && d.path.cwd) ||
          '';
        const projectName = safeProjectName(cwd);
        const title =
          (typeof sessionRow?.title === 'string' && redactTitleCredentials(sessionRow.title.trim())) ||
          `OpenCode \u00b7 ${projectName}`;
        group = {
          cid: sessionId,
          title,
          projectName,
          projectKey: makeProjectKey(cwd, projectName),
          source: cls.source,
          sourceLabel: cls.sourceLabel,
          platform: cls.platform,
          pool: cls.pool,
          isSubagent: Boolean(sessionRow?.parent_id),
          resolvedCalls: [],
          compactionMarkers: [],
        };
        groups.set(groupKey, group);
      }
      const stepIdx = group.resolvedCalls.length;
      const call = buildOpenCodeDiagCall({
        d,
        row,
        sessionModel,
        cls,
        ts: Math.floor(tsMs / 1000),
        stepIdx,
        parentEffort,
      });
      group.resolvedCalls.push(call);
    };

    for (const { row, d } of sessionMessageEntries) {
      const rowType = String(row.type ?? '').trim().toLowerCase();
      if (rowType === 'user' || d.role === 'user') continue;
      if (rowType && rowType !== 'assistant' && d.role !== 'assistant') continue;
      if (!d.tokens || typeof d.tokens !== 'object') continue;
      const sessionRow = sessionV2.get(String(row.session_id ?? ''));
      const sessionModel = resolveSessionModel(sessionRow);
      const providerID = pickProviderId(
        d.model?.providerID,
        d.model?.providerId,
        d.providerID,
        d.providerId,
        sessionModel?.providerID,
        sessionModel?.providerId,
      );
      const cls = classifyDiagOpenCodeProvider(providerID);
      if (!cls) continue;
      ingestRow({ row, d, sessionRow, cls, parentEffort: lookupParentEffort(d, row) });
    }

    for (const { row, d } of messageEntries) {
      if (d.role !== 'assistant') continue;
      if (!d.tokens || typeof d.tokens !== 'object') continue;
      const sessionRow = sessionV1.get(String(row.session_id ?? ''));
      const sessionModel = resolveSessionModel(sessionRow);
      const providerID = pickProviderId(
        d.providerID,
        d.providerId,
        d.model?.providerID,
        d.model?.providerId,
        sessionModel?.providerID,
        sessionModel?.providerId,
      );
      const cls = classifyDiagOpenCodeProvider(providerID);
      if (!cls) continue;
      ingestRow({ row, d, sessionRow, cls, parentEffort: lookupParentEffort(d, row) });
    }

    const conversations = [];
    for (const group of groups.values()) {
      if (group.resolvedCalls.length === 0) continue;
      group.resolvedCalls.sort((a, b) => a.ts - b.ts || a.stepIdx - b.stepIdx);
      group.resolvedCalls.forEach((call, idx) => {
        call.stepIdx = idx;
        call.gIdx = idx;
      });
      conversations.push(group);
    }
    void nowMs;
    return conversations;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Read OpenCode's SQLite DB (read-only) into diagnostic conversations.
 * Strictly keeps `opencode-go` and `opencode` / `opencode-zen`; drops all
 * other providers (e.g. `minimax*`). Never throws.
 *
 * @returns {Promise<Array<Record<string, any>>>}
 */
const openCodeDiagCache = new Map();

function getSqliteFilesSig(dbPath) {
  const parts = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    try {
      const st = fs.statSync(p);
      parts.push(`${suffix}:${Math.floor(st.mtimeMs)}:${st.size}`);
    } catch {
      parts.push(`${suffix}:none`);
    }
  }
  return parts.join('|');
}

export async function collectOpenCodeDiagConversations({
  openCodeDbPath,
  nowMs,
  force = false,
} = {}) {
  const dbPath = openCodeDbPath || DEFAULT_OPENCODE_DB_PATH;
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  const sig = getSqliteFilesSig(dbPath);
  const cached = openCodeDiagCache.get(dbPath);
  if (!force && cached && cached.sig === sig) {
    return cached.conversations;
  }
  const DatabaseSyncCtor = await loadDatabaseSync();
  if (!DatabaseSyncCtor) return [];
  try {
    const conversations = readOpenCodeDiagConversations(
      DatabaseSyncCtor,
      dbPath,
      Number.isFinite(nowMs) ? nowMs : Date.now(),
    );
    openCodeDiagCache.set(dbPath, { sig, conversations });
    return conversations;
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* AGY hosted diagnostics proxy                                        */
/* ------------------------------------------------------------------ */

const FALLBACK_FX = { rate: 7.25, mode: 'fallback', stale: true };
const FX_CACHE_TTL_MS = 5 * 60 * 1000;
const agyFxCache = new WeakMap();
const agyDiagModelAliases = new WeakMap();
let lastKnownFx = null;

function getAgyDiagAliasMap(embedManager) {
  if (!embedManager || (typeof embedManager !== 'object' && typeof embedManager !== 'function')) {
    return null;
  }
  let rawSet = agyDiagModelAliases.get(embedManager);
  if (!rawSet) {
    rawSet = new Set();
    agyDiagModelAliases.set(embedManager, rawSet);
  }
  return rawSet;
}

function registerAgyDiagModelAliases(embedManager, rawNames) {
  const rawSet = getAgyDiagAliasMap(embedManager);
  if (!rawSet) return;
  for (const raw of rawNames) {
    if (raw === undefined || raw === null) continue;
    const rawName = String(raw);
    if (!rawName) continue;
    rawSet.add(rawName);
  }
}

function resolveAgyDiagRawModelNames(embedManager, requestedModel, activeRegistry) {
  const rawSet = getAgyDiagAliasMap(embedManager);
  if (!rawSet || !requestedModel) return [];
  const req = String(requestedModel);
  const reqDisplay = toDisplayModel(req, activeRegistry) || req;
  const matched = new Set();
  for (const rawName of rawSet) {
    const displayName = toDisplayModel(rawName, activeRegistry) || rawName;
    if (rawName === req || displayName === req || displayName === reqDisplay) {
      matched.add(rawName);
    }
  }
  return Array.from(matched);
}

function hasAgyDiagModelAlias(embedManager, requestedModel, activeRegistry) {
  return resolveAgyDiagRawModelNames(embedManager, requestedModel, activeRegistry).length > 0;
}

function normalizeAgyDiagFacets(facets, activeRegistry) {
  if (!facets || typeof facets !== 'object') return null;
  if (!Array.isArray(facets.models)) return { ...facets };
  const models = Array.from(
    new Set(
      facets.models
        .filter((m) => m !== undefined && m !== null && String(m).trim())
        .map((m) => toDisplayModel(String(m), activeRegistry) || String(m)),
    ),
  ).sort((a, b) => String(a).localeCompare(String(b)));
  return { ...facets, models };
}

function parseProxyPayload(proxied) {
  if (!proxied || typeof proxied !== 'object') return { parsed: null, status: null };
  const status = Number.isFinite(Number(proxied.status)) ? Number(proxied.status) : null;
  if (proxied.body !== undefined && proxied.body !== null) {
    const rawText = Buffer.isBuffer(proxied.body)
      ? proxied.body.toString('utf8')
      : String(proxied.body);
    return { parsed: parseJsonLoose(rawText), status };
  }
  return { parsed: proxied, status };
}

function mapAgyDiagItem(item, activeRegistry) {
  if (!item || typeof item !== 'object') return null;
  const rawModel =
    typeof item.rawModel === 'string' && item.rawModel.trim()
      ? item.rawModel
      : String(item.model ?? '');
  const displayModel = rawModel ? toDisplayModel(rawModel, activeRegistry) || rawModel : '';
  return {
    ...item,
    ...(typeof item.title === 'string' && { title: redactTitleCredentials(item.title) }),
    rawModel,
    model: displayModel,
    platform: 'agy',
    poolLabel: item.pool === 'Claude' ? 'Antigravity · Claude & GPT' : 'Antigravity · Gemini',
    sourceLabel:
      item.source === 'cli' ? 'Antigravity CLI' : item.source === 'wsl' ? 'Antigravity WSL2' : 'Antigravity 桌面',
    adviceZh: item.adviceZh || classifyDropAdvice(item, false),
    pricingSource: item.pricingSource || 'agy_upstream',
    pricingPeriod: item.pricingPeriod ?? null,
    offPeak: Boolean(item.offPeak),
    offPeakReason: item.offPeakReason ?? null,
    holidayName: item.holidayName ?? null,
    longContextApplied: Boolean(item.longContextApplied),
    longContextThreshold: item.longContextThreshold ?? null,
    rate: item.rate || null,
  };
}

/**
 * Build `poolWindows` query parameter for upstream `chuanban-diag` `/api/query`
 * so `poolWindowStats` (weekly/5h call counts and spend) matches the standalone AGY view.
 *
 * @param {Record<string, any> | null | undefined} agyOverview
 * @returns {Array<{ key: string, pool: string, sinceSec: number }>}
 */
export function buildAgyPoolWindows(agyOverview) {
  const pools = agyOverview?.pools;
  if (!pools || typeof pools !== 'object') return [];
  const out = [];
  for (const [key, poolKey] of [
    ['gemini', 'Gemini'],
    ['claude', 'Claude'],
  ]) {
    const windows = pools[key]?.windows;
    if (!windows || typeof windows !== 'object') continue;
    const wk = windows['7d'];
    if (wk?.available && wk.resetAt) {
      const resetSec = isoToSec(wk.resetAt);
      if (resetSec > 7 * DAY_SEC) {
        out.push({ key: `${poolKey}:weekly`, pool: poolKey, sinceSec: resetSec - 7 * DAY_SEC });
      }
    }
    const five = windows['5h'];
    if (five?.available && five.resetAt) {
      const resetSec = isoToSec(five.resetAt);
      if (resetSec > 5 * 3600) {
        out.push({ key: `${poolKey}:5h`, pool: poolKey, sinceSec: resetSec - 5 * 3600 });
      }
    }
  }
  return out;
}

function formatAgyChannel(agyOverview) {
  if (!agyOverview?.available) return 'Antigravity';
  const upstream = String(agyOverview.upstreamSource || '').trim().toLowerCase();
  if (upstream === 'cdp') return 'CDP';
  if (upstream === 'agy-cli') return 'agy CLI';
  if (upstream === 'cache' || agyOverview.source === 'local_cache') return 'Cache';
  return 'Antigravity';
}

/**
 * Build unified data-source channel badge + hover tooltip for Tab 1 quota section.
 *
 * @param {{ scope?: string, agyOverview?: Record<string, any> | null }} [options]
 * @returns {{ label: string, tooltip: string }}
 */
export function buildQuotaSourceBadge({ scope = 'all', agyOverview = null } = {}) {
  if (scope === 'gpt') {
    return {
      label: 'JSONL',
      tooltip: '实时配额来源：只读扫描 Codex 本地会话日志（JSONL）',
    };
  }
  if (scope === 'opc') {
    return {
      label: 'API+CLI',
      tooltip: '实时配额来源：OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
    };
  }
  const agyCh = formatAgyChannel(agyOverview);
  return {
    label: `${agyCh} · JSONL · API+CLI`,
    tooltip: `实时配额来源：Antigravity (${agyCh}) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)`,
  };
}

export async function resolveAgyFx(embedManager, { force = false, nowMs = Date.now() } = {}) {
  const cached = agyFxCache.get(embedManager);
  if (!force && cached && nowMs - cached.atMs < FX_CACHE_TTL_MS) {
    return cached.fx;
  }
  let fx = cached?.fx
    ? { ...cached.fx, stale: true }
    : lastKnownFx
      ? { ...lastKnownFx, stale: true }
      : { ...FALLBACK_FX };
  try {
    const fxProxied = await embedManager.proxyApi('diag', '/api/fx', { method: 'GET' });
    const { parsed, status } = parseProxyPayload(fxProxied);
    const rate = Number(parsed?.fx?.rate);
    if ((status === null || (status >= 200 && status < 300)) &&
        Number.isFinite(rate) && rate > 0 && parsed.fx.mode !== 'fallback') {
      fx = {
        rate,
        mode: typeof parsed.fx.mode === 'string' ? parsed.fx.mode : 'auto',
        stale: Boolean(parsed.fx.stale),
      };
      agyFxCache.set(embedManager, { atMs: nowMs, fx });
      lastKnownFx = { ...fx };
    }
  } catch {
    // FX is optional; keep cached/fallback.
  }
  return fx;
}

/**
 * Fetch AGY (`chuanban-diag`) FX + query items through the embed proxy.
 * Degrades gracefully without throwing so GPT/OPC stay intact.
 */
export async function fetchAgyDiagData({
  embedManager,
  rangePreset = '1h',
  sinceSec = 0,
  untilSec = 0,
  pool = 'all',
  project = 'all',
  model = 'all',
  status: filterStatus = 'all',
  search = '',
  sortBy = 'time_desc',
  poolWindows = [],
  page = 1,
  pageSize = 200,
  force = false,
  skipFx = false,
  nowMs = Date.now(),
  pricingRegistry,
} = {}) {
  const activeRegistry = pricingRegistry || getDefaultPricingRegistry();
  const unavailable = (reason) => ({
    available: false,
    reason: sanitizeErrorReason(reason, 'unavailable'),
    fx: { ...FALLBACK_FX },
    items: [],
    summary: null,
    facets: { models: [], pools: [], projects: [], platforms: [] },
    pagination: { page: 1, pageSize: 200, totalItems: 0, totalPages: 1 },
    poolWindowStats: {},
  });

  let diagStatus = null;
  if (embedManager && typeof embedManager.getStatus === 'function') {
    try {
      diagStatus = embedManager.getStatus()?.diag || null;
    } catch {
      return unavailable('proxy_error');
    }
  }
  if (!embedManager || typeof embedManager.proxyApi !== 'function') {
    return unavailable(diagStatus?.installed === false ? 'plugin_not_installed' : 'proxy_unavailable');
  }
  if (diagStatus?.installed === false) {
    return unavailable(sanitizeErrorReason(diagStatus.unavailableReason, 'plugin_not_installed'));
  }

  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safePageSize = Math.min(200, Math.max(1, Math.floor(Number(pageSize) || 200)));
  const qs = new URLSearchParams({
    rangePreset: String(rangePreset || '1h'),
    pageSize: String(safePageSize),
    page: String(safePage),
  });
  if (sinceSec > 0) qs.set('sinceSec', String(Math.floor(sinceSec)));
  if (untilSec > 0) qs.set('untilSec', String(Math.floor(untilSec)));
  if (pool && pool !== 'all') qs.set('pool', String(pool));
  if (project && project !== 'all') qs.set('project', String(project));
  if (model && model !== 'all') qs.set('model', String(model));
  if (filterStatus) qs.set('status', String(filterStatus));
  if (search) qs.set('search', String(search));
  if (sortBy) qs.set('sortBy', String(sortBy));
  if (force) qs.set('force', '1');
  if (Array.isArray(poolWindows) && poolWindows.length > 0) {
    qs.set('poolWindows', JSON.stringify(poolWindows));
  }
  const queryPath = `/api/query?${qs.toString()}`;

  const fxPromise = skipFx
    ? Promise.resolve({ ...FALLBACK_FX })
    : resolveAgyFx(embedManager, { force, nowMs });

  let proxied;
  let fx;
  try {
    [fx, proxied] = await Promise.all([
      fxPromise,
      embedManager.proxyApi('diag', queryPath, { method: 'GET' }),
    ]);
  } catch {
    return unavailable('proxy_error');
  }

  const { parsed, status } = parseProxyPayload(proxied);
  if (status !== null && (status < 200 || status >= 300)) {
    return unavailable(`http_${status}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    return unavailable('invalid_response');
  }
  if (parsed.ok === false || parsed.available === false) {
    return unavailable(parsed.reason || parsed.error);
  }

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const rawFacetModels =
    parsed.facets && typeof parsed.facets === 'object' && Array.isArray(parsed.facets.models)
      ? parsed.facets.models
      : [];
  registerAgyDiagModelAliases(
    embedManager,
    [
      ...rawFacetModels.filter((m) => m !== undefined && m !== null).map((m) => String(m)),
      ...rawItems
        .map((it) => (it && typeof it === 'object' && it.model !== undefined && it.model !== null ? String(it.model) : ''))
        .filter(Boolean),
    ],
  );
  const items = rawItems.map((item) => mapAgyDiagItem(item, activeRegistry)).filter(Boolean);
  const poolWindowStats =
    parsed.poolWindowStats && typeof parsed.poolWindowStats === 'object'
      ? parsed.poolWindowStats
      : {};
  const facets = normalizeAgyDiagFacets(parsed.facets, activeRegistry);

  return {
    available: true,
    reason: null,
    fx,
    items,
    summary: parsed.summary && typeof parsed.summary === 'object' ? parsed.summary : null,
    facets,
    pagination:
      parsed.pagination && typeof parsed.pagination === 'object' ? parsed.pagination : null,
    poolWindowStats,
  };
}

function diagItemDedupeKey(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.reqId) return `req:${item.reqId}`;
  return `evt:${item.cid || ''}\u0000${item.ts || 0}\u0000${item.stepIdx ?? ''}\u0000${item.gIdx ?? ''}\u0000${item.rawModel || item.model || ''}`;
}

function mergeAgyDiagResponses(results, activeRegistry, { rawModels = [], sortBy = 'time_desc' } = {}) {
  const list = Array.isArray(results) ? results.filter(Boolean) : [];
  if (list.length === 0) {
    return {
      available: false,
      reason: 'unavailable',
      fx: { ...FALLBACK_FX },
      items: [],
      summary: null,
      facets: { models: [], pools: [], projects: [], platforms: [] },
      pagination: { page: 1, pageSize: 200, totalItems: 0, totalPages: 1 },
      poolWindowStats: {},
    };
  }
  const failed = list.find((r) => !r.available);
  if (failed) return failed;
  const usable = list;
  if (usable.length === 1) {
    const single = usable[0];
    if (rawModels.length === 1) {
      const rTotal = Math.max(0, finiteNumberOrNull(single.pagination?.totalItems) ?? (single.items?.length || 0));
      const rPageSize = Math.max(1, Number(single.pagination?.pageSize) || 200);
      const rTotalPages = Math.max(1, Number(single.pagination?.totalPages) || Math.ceil(rTotal / rPageSize));
      return {
        ...single,
        _aliasPagination: [{ model: rawModels[0], totalItems: rTotal, pageSize: rPageSize, totalPages: rTotalPages, fetchedItems: single.items?.length || 0 }],
      };
    }
    return single;
  }

  const seenKeys = new Set();
  const items = [];
  for (const res of usable) {
    for (const item of res.items || []) {
      const k = diagItemDedupeKey(item);
      if (k && seenKeys.has(k)) continue;
      if (k) seenKeys.add(k);
      items.push(item);
    }
  }
  sortDiagItems(items, sortBy);

  const summary = emptySummary();
  let cacheRateWeighted = 0;
  let cacheRateCtx = 0;
  let hasSummary = false;
  let maxForkedDup = 0;
  for (const res of usable) {
    if (!res.summary || typeof res.summary !== 'object') continue;
    hasSummary = true;
    maxForkedDup = Math.max(maxForkedDup, nonNeg(res.summary.forkedDuplicatesFolded));
    mergeAgySummaryInto(summary, res.summary);
    const inTok = nonNeg(res.summary.inTok);
    const cacheRead = nonNeg(res.summary.cacheRead);
    const cacheWrite = nonNeg(res.summary.cacheWrite);
    const ctxTok = inTok + cacheRead + cacheWrite;
    const avg = finiteNumberOrNull(res.summary.avgCacheRate);
    if (ctxTok > 0) {
      cacheRateWeighted += (avg === null ? cacheRead : clampFraction(avg) * ctxTok);
      cacheRateCtx += ctxTok;
    }
  }
  summary.forkedDuplicatesFolded = maxForkedDup;
  summary.avgCacheRate = hasSummary && cacheRateCtx > 0 ? cacheRateWeighted / cacheRateCtx : null;

  const modelsSet = new Set();
  const poolsSet = new Set();
  const projectsMap = new Map();
  const platformsSet = new Set();
  for (const res of usable) {
    for (const m of Array.isArray(res.facets?.models) ? res.facets.models : []) {
      if (m) modelsSet.add(toDisplayModel(m, activeRegistry) || String(m));
    }
    for (const p of Array.isArray(res.facets?.pools) ? res.facets.pools : []) {
      if (p) poolsSet.add(p);
    }
    // Upstream project facets are unfiltered by model — take max count per project, never sum.
    for (const proj of Array.isArray(res.facets?.projects) ? res.facets.projects : []) {
      if (!proj || typeof proj !== 'object') continue;
      const key = String(proj.key || proj.name || '').trim();
      if (!key) continue;
      const count = nonNeg(proj.count);
      const prev = projectsMap.get(key);
      if (prev) {
        prev.count = Math.max(prev.count, count);
      } else {
        projectsMap.set(key, {
          key,
          name: String(proj.name || key).trim(),
          count,
        });
      }
    }
    for (const p of Array.isArray(res.facets?.platforms) ? res.facets.platforms : []) {
      if (p) platformsSet.add(p);
    }
  }
  const facets = {
    ...(usable[0].facets && typeof usable[0].facets === 'object' ? usable[0].facets : {}),
    models: [...modelsSet].filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
    pools: [...poolsSet].filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
    projects: [...projectsMap.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    ),
    ...(platformsSet.size > 0
      ? { platforms: [...platformsSet].filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))) }
      : {}),
  };

  let totalItems = 0;
  const aliasPagination = [];
  for (let i = 0; i < usable.length; i += 1) {
    const res = usable[i];
    const resTotal = Math.max(
      0,
      finiteNumberOrNull(res.pagination?.totalItems) ?? (Array.isArray(res.items) ? res.items.length : 0),
    );
    const resPageSize = Math.max(
      1,
      Number(res.pagination?.pageSize) || (Array.isArray(res.items) && res.items.length > 0 ? res.items.length : 200),
    );
    const resTotalPages = Math.max(
      1,
      Number(res.pagination?.totalPages) || Math.ceil(resTotal / resPageSize),
    );
    totalItems += resTotal;
    if (rawModels[i]) {
      aliasPagination.push({
        model: rawModels[i],
        totalItems: resTotal,
        pageSize: resPageSize,
        totalPages: resTotalPages,
        fetchedItems: Array.isArray(res.items) ? res.items.length : 0,
      });
    }
  }
  const pageSize = Math.max(
    1,
    Math.floor(
      Number(usable.find((r) => Number(r.pagination?.pageSize) > 0)?.pagination?.pageSize) || 200,
    ),
  );
  const page = Math.max(1, Math.floor(Number(usable[0].pagination?.page) || 1));
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));

  // Upstream `poolWindowStats` is computed before model filtering — never sum across aliases.
  const poolWindowStats = {};
  for (const res of usable) {
    for (const [key, stat] of Object.entries(res.poolWindowStats || {})) {
      if (!stat || typeof stat !== 'object') continue;
      if (!(key in poolWindowStats)) {
        poolWindowStats[key] = { ...stat };
      }
    }
  }

  const fx = usable.find((r) => r.fx && Number.isFinite(Number(r.fx.rate)))?.fx || { ...FALLBACK_FX };

  return {
    available: true,
    reason: null,
    fx,
    items,
    summary: hasSummary ? summary : null,
    facets,
    pagination: { page, pageSize, totalItems, totalPages },
    poolWindowStats,
    ...(aliasPagination.length > 0 ? { _aliasPagination: aliasPagination } : {}),
  };
}

async function fetchAgyDiagDataForModels({ models = [], ...opts } = {}) {
  const activeRegistry = opts.pricingRegistry || getDefaultPricingRegistry();
  const rawModels = Array.from(new Set(models.filter((m) => m !== undefined && m !== null && String(m))));
  if (rawModels.length === 0) return fetchAgyDiagData(opts);
  const baseSkipFx = Boolean(opts.skipFx);
  const results = await Promise.all(
    rawModels.map((rawModel, idx) =>
      fetchAgyDiagData({
        ...opts,
        model: rawModel,
        skipFx: idx === 0 ? baseSkipFx : true,
        pricingRegistry: activeRegistry,
      }),
    ),
  );
  return mergeAgyDiagResponses(results, activeRegistry, {
    rawModels,
    sortBy: opts.sortBy || 'time_desc',
  });
}

function buildSkippedAgyDiagData(probeData, activeRegistry) {
  const facets =
    normalizeAgyDiagFacets(probeData?.facets, activeRegistry) || {
      models: [],
      pools: [],
      projects: [],
      platforms: [],
    };
  return {
    available: true,
    reason: null,
    fx:
      probeData?.fx && Number.isFinite(Number(probeData.fx.rate))
        ? probeData.fx
        : { ...FALLBACK_FX },
    items: [],
    summary: emptySummary(),
    facets,
    pagination: { page: 1, pageSize: 200, totalItems: 0, totalPages: 1 },
    poolWindowStats:
      probeData?.poolWindowStats && typeof probeData.poolWindowStats === 'object'
        ? { ...probeData.poolWindowStats }
        : {},
  };
}

/* ------------------------------------------------------------------ */
/* Quota cards                                                         */
/* ------------------------------------------------------------------ */

function readStat(stats, key) {
  const entry = stats && typeof stats === 'object' ? stats[key] : null;
  return {
    costUsd: nonNeg(entry?.costUsd),
    calls: nonNeg(entry?.calls),
  };
}

function computeLocalWindowStats(events, pool, sinceSec, nowSec) {
  let costUsd = 0;
  let calls = 0;
  if (sinceSec <= 0) return { costUsd, calls };
  for (const e of events) {
    if (!e || e.pool !== pool) continue;
    const ts = Number(e.ts) || 0;
    if (ts < sinceSec) continue;
    if (ts > nowSec) continue;
    costUsd += Number(e.costUsd) || 0;
    calls += 1;
  }
  return { costUsd, calls };
}

function barLevel(remPct, locked) {
  if (locked) return 'locked';
  if (remPct === null || remPct === undefined) return 'muted';
  if (remPct <= 10) return 'crit';
  if (remPct <= 25) return 'warn';
  return 'ok';
}

function buildDiagBar({
  windowKey,
  label,
  poolKey,
  pinKey,
  remPct,
  resetSec,
  windowSec,
  isWeekly = false,
  locked = false,
  nowSec,
  windowSpendUsd = 0,
  windowCalls = 0,
}) {
  const fraction = remPct === null || remPct === undefined ? null : clampFraction(Number(remPct) / 100);
  const paceInfo = computeQuotaPace({
    remainingFraction: fraction,
    resetSec: resetSec || 0,
    windowSec,
    nowSec,
    blockedByWeekly: locked,
  });
  const roundedRem = fraction === null ? null : Math.max(0, Math.min(100, Math.round(fraction * 100)));
  return {
    windowKey,
    label,
    poolKey,
    pinKey: pinKey || `${poolKey}:${windowKey}`,
    remPct: roundedRem,
    remainingFraction: fraction,
    resetSec: Number(resetSec) || 0,
    windowSec: Number(windowSec) || 0,
    locked: Boolean(locked),
    level: barLevel(roundedRem, locked),
    markerPct: paceInfo.markerPct ?? null,
    forecast: formatQuotaForecast(paceInfo, { isWeekly, en: false, windowLabel: label }),
    sinceSec: Number(resetSec) > 0 ? Math.max(0, Number(resetSec) - Number(windowSec)) : 0,
    windowSpendUsd: nonNeg(windowSpendUsd),
    windowCalls: nonNeg(windowCalls),
  };
}

function finishBudget(card, weekRemPct, reset7d) {
  const frac = weekRemPct === null || weekRemPct === undefined ? 0 : 1 - clampFraction(weekRemPct / 100);
  const weekUsedFrac = Math.max(0, frac || 0);
  let estTotalUsd = null;
  let estRemainUsd = null;
  if (weekUsedFrac >= 0.05 && card.weekCostUsd > 0 && reset7d > 0) {
    estTotalUsd = card.weekCostUsd / weekUsedFrac;
    estRemainUsd = Math.max(0, estTotalUsd - card.weekCostUsd);
  }
  return { ...card, weekUsedFrac, estRemainUsd, estTotalUsd };
}

function activeResetCards(resetCards) {
  return (Array.isArray(resetCards) ? resetCards : []).filter(
    (card) => card && card.status === 'active' && !card.expired,
  );
}

const CODEX_PLAN_LABELS = Object.freeze({
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  team: 'ChatGPT Team',
  enterprise: 'ChatGPT Enterprise',
  free: 'ChatGPT Free',
  edu: 'ChatGPT Edu',
  go: 'ChatGPT Go',
});

export function formatCodexPlanBadge(planType) {
  if (typeof planType !== 'string') return null;
  const trimmed = planType.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (CODEX_PLAN_LABELS[lower]) {
    return CODEX_PLAN_LABELS[lower];
  }
  const suffix = lower.startsWith('chatgpt ') ? trimmed.slice(8).trim() : trimmed;
  if (!suffix) return null;
  const suffixLower = suffix.toLowerCase();
  if (CODEX_PLAN_LABELS[suffixLower]) {
    return CODEX_PLAN_LABELS[suffixLower];
  }
  return `ChatGPT ${suffix.charAt(0).toUpperCase()}${suffix.slice(1)}`;
}

function buildGptCard({ gptSnapshot, resetCards, events, nowSec }) {
  const ok = Boolean(gptSnapshot?.ok);
  const rem5h = ok ? finiteNumberOrNull(gptSnapshot.rem5h) : null;
  const rem7d = ok ? finiteNumberOrNull(gptSnapshot.rem7d) : null;
  const reset5h = isoToSec(gptSnapshot?.reset5hAt);
  const reset7d = isoToSec(gptSnapshot?.reset7dAt);
  const weeklyExhausted = rem7d !== null && rem7d <= 0;
  const activeCards = activeResetCards(resetCards);

  const weekStats = computeLocalWindowStats(
    events,
    'GPT',
    reset7d > 0 ? reset7d - 604800 : 0,
    nowSec,
  );
  const fiveStats = computeLocalWindowStats(
    events,
    'GPT',
    reset5h > 0 ? reset5h - 18000 : 0,
    nowSec,
  );

  const bars = [
    buildDiagBar({
      windowKey: '5h',
      label: '5h 限额',
      poolKey: 'GPT',
      pinKey: 'GPT:5h',
      remPct: rem5h,
      resetSec: reset5h,
      windowSec: 18000,
      isWeekly: false,
      locked: weeklyExhausted,
      nowSec,
      windowSpendUsd: fiveStats.costUsd,
      windowCalls: fiveStats.calls,
    }),
    buildDiagBar({
      windowKey: '7d',
      label: '周限额',
      poolKey: 'GPT',
      pinKey: 'GPT:7d',
      remPct: rem7d,
      resetSec: reset7d,
      windowSec: 604800,
      isWeekly: true,
      locked: false,
      nowSec,
      windowSpendUsd: weekStats.costUsd,
      windowCalls: weekStats.calls,
    }),
  ];

  const card = {
    id: 'gpt-codex-plus',
    platform: 'gpt',
    poolKey: 'GPT',
    title: 'Codex',
    tierBadge: ok ? formatCodexPlanBadge(gptSnapshot.planType) : null,
    sourceBadge: 'Codex',
    available: ok,
    unavailableReason: ok ? null : sanitizeErrorReason(gptSnapshot?.error, 'no_rate_limits'),
    weekCalls: weekStats.calls,
    weekCostUsd: weekStats.costUsd,
    estRemainUsd: null,
    estTotalUsd: null,
    weekUsedFrac: 0,
    resetCardBadge: activeCards.length > 0 ? `${activeCards.length} 张重置卡` : null,
    bars,
  };
  return finishBudget(card, rem7d, reset7d);
}

function buildOpcCards({ opcSnapshot, events, nowSec }) {
  const go = opcSnapshot?.go || null;
  const zen = opcSnapshot?.zen || null;
  const goOk = Boolean(go?.ok);
  const zenOk = Boolean(zen?.ok);

  const readWin = (win) => {
    if (!goOk || !win || typeof win !== 'object') return { remPct: null, resetSec: 0 };
    const rem = finiteNumberOrNull(win.remPct);
    return {
      remPct: rem === null ? null : Math.max(0, Math.min(100, rem)),
      resetSec: isoToSec(win.resetsAt),
    };
  };

  const rolling = readWin(go?.rolling);
  const weekly = readWin(go?.weekly);
  const monthly = readWin(go?.monthly);
  const weeklyExhausted = weekly.remPct !== null && weekly.remPct <= 0;

  const weekStats = computeLocalWindowStats(
    events,
    'OPC · Go',
    weekly.resetSec > 0 ? weekly.resetSec - 604800 : 0,
    nowSec,
  );
  const fiveStats = computeLocalWindowStats(
    events,
    'OPC · Go',
    rolling.resetSec > 0 ? rolling.resetSec - 18000 : 0,
    nowSec,
  );
  const monthStats = computeLocalWindowStats(
    events,
    'OPC · Go',
    monthly.resetSec > 0 ? monthly.resetSec - 2592000 : 0,
    nowSec,
  );

  const goBars = [
    buildDiagBar({
      windowKey: '5h',
      label: '5h 限额',
      poolKey: 'OPC · Go',
      pinKey: 'OPC · Go:5h',
      remPct: rolling.remPct,
      resetSec: rolling.resetSec,
      windowSec: 18000,
      isWeekly: false,
      locked: weeklyExhausted,
      nowSec,
      windowSpendUsd: fiveStats.costUsd,
      windowCalls: fiveStats.calls,
    }),
    buildDiagBar({
      windowKey: '7d',
      label: '周限额',
      poolKey: 'OPC · Go',
      pinKey: 'OPC · Go:7d',
      remPct: weekly.remPct,
      resetSec: weekly.resetSec,
      windowSec: 604800,
      isWeekly: true,
      locked: false,
      nowSec,
      windowSpendUsd: weekStats.costUsd,
      windowCalls: weekStats.calls,
    }),
    buildDiagBar({
      windowKey: 'monthly',
      label: '月限额',
      poolKey: 'OPC · Go',
      pinKey: 'OPC · Go:monthly',
      remPct: monthly.remPct,
      resetSec: monthly.resetSec,
      windowSec: 2592000,
      isWeekly: false,
      locked: weeklyExhausted,
      nowSec,
      windowSpendUsd: monthStats.costUsd,
      windowCalls: monthStats.calls,
    }),
  ];

  const goCard = finishBudget(
    {
      id: 'opc-go',
      platform: 'opc',
      poolKey: 'OPC · Go',
      title: 'OpenCode · Go',
      tierBadge: goOk ? 'OpenCode Go' : null,
      sourceBadge: 'Go',
      available: goOk,
      unavailableReason: goOk ? null : sanitizeErrorReason(go?.error, 'request_failed'),
      weekCalls: weekStats.calls,
      weekCostUsd: weekStats.costUsd,
      estRemainUsd: null,
      estTotalUsd: null,
      weekUsedFrac: 0,
      resetCardBadge: null,
      bars: goBars,
    },
    weekly.remPct,
    weekly.resetSec,
  );

  const zenEvents = events.filter((e) => e && e.pool === 'OPC · Zen');
  const zenCost = zenEvents.reduce((sum, e) => sum + (Number(e.costUsd) || 0), 0);
  const zenCard = {
    id: 'opc-zen',
    platform: 'opc',
    poolKey: 'OPC · Zen',
    title: 'OpenCode · Zen',
    tierBadge: zenOk ? 'OpenCode Zen' : null,
    sourceBadge: 'Zen',
    available: zenOk,
    unavailableReason: zenOk ? null : sanitizeErrorReason(zen?.error, 'request_failed'),
    weekCalls: zenEvents.length,
    weekCostUsd: zenCost,
    estRemainUsd: null,
    estTotalUsd: null,
    weekUsedFrac: 0,
    resetCardBadge: null,
    bars: [],
    zenSummary: {
      ok: zenOk,
      stale: Boolean(zen?.stale),
      staleAt: zen?.staleAt || null,
      dailyRequests: zen?.dailyRequests ?? null,
      weeklyRequests: zen?.weeklyRequests ?? null,
      monthlyRequests: zen?.monthlyRequests ?? null,
      todayTokens: zen?.todayTokens ?? null,
      todaySteps: zen?.todaySteps ?? null,
      weeklySteps: zen?.weeklySteps ?? null,
      monthlySteps: zen?.monthlySteps ?? null,
      weeklyTokens: zen?.weeklyTokens ?? null,
      monthlyTokens: zen?.monthlyTokens ?? null,
      localCalls: zenEvents.length,
      savedCostUsd: zenCost,
    },
  };

  return [goCard, zenCard];
}

function buildAgyCards({ agyOverview, agyData, nowSec }) {
  const overviewOk = Boolean(agyOverview?.available);
  const pools = agyOverview?.pools || {};
  const stats = agyData?.poolWindowStats || {};
  const reason = sanitizeErrorReason(
    agyOverview?.reason || agyOverview?.fallbackReason || agyData?.reason,
    'unavailable',
  );

  const buildOne = (poolKey, title, pool) => {
    const win5h = pool?.windows?.['5h'] || null;
    const win7d = pool?.windows?.['7d'] || null;
    const readWin = (win) => {
      if (!win || !win.available) return { remPct: null, resetSec: 0 };
      const rem = finiteNumberOrNull(win.remPct);
      return {
        remPct: rem === null ? null : Math.max(0, Math.min(100, rem)),
        resetSec: isoToSec(win.resetAt),
      };
    };
    const w5 = readWin(win5h);
    const w7 = readWin(win7d);
    const weeklyExhausted = w7.remPct !== null && w7.remPct <= 0;
    const weekStat = readStat(stats, `${poolKey}:weekly`);
    const fiveStat = readStat(stats, `${poolKey}:5h`);

    const bars = [];
    if (pool) {
      bars.push(
        buildDiagBar({
          windowKey: '5h',
          label: '5h 限额',
          poolKey,
          pinKey: `${poolKey}:5h`,
          remPct: w5.remPct,
          resetSec: w5.resetSec,
          windowSec: 18000,
          isWeekly: false,
          locked: weeklyExhausted,
          nowSec,
          windowSpendUsd: fiveStat.costUsd,
          windowCalls: fiveStat.calls,
        }),
        buildDiagBar({
          windowKey: 'weekly',
          label: '周限额',
          poolKey,
          pinKey: `${poolKey}:weekly`,
          remPct: w7.remPct,
          resetSec: w7.resetSec,
          windowSec: 604800,
          isWeekly: true,
          locked: false,
          nowSec,
          windowSpendUsd: weekStat.costUsd,
          windowCalls: weekStat.calls,
        }),
      );
    }

    const card = {
      id: `agy-${poolKey.toLowerCase()}`,
      platform: 'agy',
      poolKey,
      title,
      tierBadge: overviewOk ? agyOverview?.tier ?? null : null,
      sourceBadge: 'Antigravity',
      available: Boolean(pool),
      unavailableReason: pool ? null : reason,
      weekCalls: weekStat.calls,
      weekCostUsd: weekStat.costUsd,
      estRemainUsd: null,
      estTotalUsd: null,
      weekUsedFrac: 0,
      resetCardBadge: null,
      bars,
    };
    return finishBudget(card, w7.remPct, w7.resetSec);
  };

  return [
    buildOne('Gemini', 'Antigravity · Gemini', pools.gemini || null),
    buildOne('Claude', 'Antigravity · Claude & GPT', pools.claude || null),
  ];
}

function buildQuotaCards({
  scope,
  gptSnapshot,
  opcSnapshot,
  agyOverview,
  agyData,
  resetCards,
  events,
  nowSec,
}) {
  const cards = [];
  if (scope === 'all') {
    cards.push(...buildAgyCards({ agyOverview, agyData, nowSec }));
  }
  if (scope === 'all' || scope === 'gpt') {
    cards.push(buildGptCard({ gptSnapshot, resetCards, events, nowSec }));
  }
  if (scope === 'all' || scope === 'opc') {
    cards.push(...buildOpcCards({ opcSnapshot, events, nowSec }));
  }
  return cards;
}

/* ------------------------------------------------------------------ */
/* Query entry point                                                   */
/* ------------------------------------------------------------------ */

export const VALID_DIAG_SCOPES = Object.freeze(['all', 'gpt', 'opc']);
export const VALID_DIAG_RANGES = Object.freeze(['1h', 'today', '7d', '30d', 'all']);

export function normalizeDiagScope(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_DIAG_SCOPES.includes(value) ? value : 'all';
}

export function normalizeDiagRangePreset(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_DIAG_RANGES.includes(value) ? value : '1h';
}

function computeSinceSec(rangePreset, nowMs) {
  const nowSec = Math.floor(nowMs / 1000);
  switch (rangePreset) {
    case '1h':
      return nowSec - 3600;
    case 'today': {
      const shifted = nowMs + GMT8_OFFSET_MS;
      const midnightMs = Math.floor(shifted / 86400000) * 86400000 - GMT8_OFFSET_MS;
      return Math.floor(midnightMs / 1000);
    }
    case '7d':
      return nowSec - 7 * DAY_SEC;
    case '30d':
      return nowSec - 30 * DAY_SEC;
    case 'all':
    default:
      return 0;
  }
}

function hasCodexSessions(codexDir) {
  try {
    return fs.existsSync(path.join(codexDir || DEFAULT_CODEX_DIR, 'sessions'));
  } catch {
    return false;
  }
}

function hasOpenCodeDb(openCodeDbPath) {
  try {
    return fs.existsSync(openCodeDbPath || DEFAULT_OPENCODE_DB_PATH);
  } catch {
    return false;
  }
}

function buildConversationEvents(conversations, thresholds, pricingOptions = {}) {
  const events = [];
  const seen = new Set();
  for (const conv of conversations) {
    if (!conv || typeof conv !== 'object') continue;
    const analyzed = analyzeConversationCalls(conv.resolvedCalls || [], conv.compactionMarkers || [], {
      thresholds,
      pricingRegistry: pricingOptions.pricingRegistry,
      holidayMap: pricingOptions.holidayMap,
    });
    for (const item of analyzed) {
      const ev = toDiagEvent(item, conv);
      const dedupeKey = ev.reqId ? `${ev.cid}:${ev.reqId}` : '';
      if (dedupeKey) {
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
      }
      events.push(ev);
    }
  }
  events.sort(compareEventsDesc);
  return events;
}

function emptySummary() {
  return {
    totalCalls: 0,
    regularCalls: 0,
    compactionCalls: 0,
    compactionCostUsd: 0,
    compactionTok: 0,
    cacheDropCalls: 0,
    cacheDropWasteUsd: 0,
    cacheDropLostTok: 0,
    postCompactionCalls: 0,
    totalCostUsd: 0,
    inTok: 0,
    cacheRead: 0,
    cacheWrite: 0,
    outTok: 0,
    thinkTok: 0,
    avgCacheRate: null,
    bySource: { desktop: 0, cli: 0, wsl: 0 },
    forkedDuplicatesFolded: 0,
  };
}

function addEventToSummary(summary, e) {
  summary.totalCalls += 1;
  summary.totalCostUsd += Number(e.costUsd) || 0;
  summary.inTok += Number(e.inTok) || 0;
  summary.cacheRead += Number(e.cacheRead) || 0;
  summary.cacheWrite += Number(e.cacheWrite) || 0;
  summary.outTok += Number(e.outTok) || 0;
  summary.thinkTok += Number(e.thinkTok) || 0;
  summary.bySource[e.source] = (summary.bySource[e.source] || 0) + 1;
  if (e.kind === 'compaction') {
    summary.compactionCalls += 1;
    summary.compactionCostUsd += Number(e.costUsd) || 0;
    summary.compactionTok += Number(e.totalTok) || 0;
  } else {
    summary.regularCalls += 1;
    if (e.diagStatus === 'cache_drop') {
      summary.cacheDropCalls += 1;
      summary.cacheDropWasteUsd += Number(e.wasteUsd) || 0;
      summary.cacheDropLostTok += Number(e.lostCacheTok) || 0;
    } else if (e.diagStatus === 'post_compaction') {
      summary.postCompactionCalls += 1;
    }
  }
}

function sortDiagItems(list, sortBy) {
  if (sortBy === 'cost_desc') {
    list.sort((a, b) => b.costUsd - a.costUsd || compareEventsDesc(a, b));
  } else if (sortBy === 'waste_desc') {
    list.sort(
      (a, b) =>
        (Number(b.wasteUsd) || 0) - (Number(a.wasteUsd) || 0) ||
        b.costUsd - a.costUsd ||
        compareEventsDesc(a, b),
    );
  } else if (sortBy === 'cache_asc') {
    list.sort((a, b) => {
      const ra = a.cacheRate === null || a.cacheRate === undefined ? 2 : a.cacheRate;
      const rb = b.cacheRate === null || b.cacheRate === undefined ? 2 : b.cacheRate;
      if (ra !== rb) return ra - rb;
      if (b.ctxTok !== a.ctxTok) return b.ctxTok - a.ctxTok;
      return compareEventsDesc(a, b);
    });
  } else {
    list.sort(compareEventsDesc);
  }
  return list;
}

function matchesPlatformFilter(eventPlatform, filterPlatform) {
  if (!filterPlatform || filterPlatform === 'all') return true;
  if (filterPlatform === 'opc') {
    return eventPlatform === 'opc-go' || eventPlatform === 'opc-zen' || eventPlatform === 'opc';
  }
  return eventPlatform === filterPlatform;
}

function mergeAgySummaryInto(summary, agySummary) {
  const numericFields = [
    'totalCalls',
    'regularCalls',
    'compactionCalls',
    'compactionCostUsd',
    'compactionTok',
    'cacheDropCalls',
    'cacheDropWasteUsd',
    'cacheDropLostTok',
    'postCompactionCalls',
    'totalCostUsd',
    'inTok',
    'cacheRead',
    'cacheWrite',
    'outTok',
    'thinkTok',
    'forkedDuplicatesFolded',
  ];
  for (const field of numericFields) {
    summary[field] = (summary[field] || 0) + nonNeg(agySummary[field]);
  }
  if (agySummary.bySource && typeof agySummary.bySource === 'object') {
    for (const [src, cnt] of Object.entries(agySummary.bySource)) {
      summary.bySource[src] = (summary.bySource[src] || 0) + nonNeg(cnt);
    }
  }
}

function mergeAgyFacetsInto({ agyFacets, modelsSet, poolsSet, projectsMap, pricingRegistry }) {
  if (!agyFacets || typeof agyFacets !== 'object') return;
  const activeRegistry = pricingRegistry || getDefaultPricingRegistry();
  for (const m of Array.isArray(agyFacets.models) ? agyFacets.models : []) {
    if (!m) continue;
    const raw = String(m);
    modelsSet.add(toDisplayModel(raw, activeRegistry) || raw);
  }
  for (const p of Array.isArray(agyFacets.pools) ? agyFacets.pools : []) {
    if (p) poolsSet.add(p);
  }
  for (const proj of Array.isArray(agyFacets.projects) ? agyFacets.projects : []) {
    if (!proj || typeof proj !== 'object') continue;
    const key = String(proj.key || proj.name || '').trim();
    if (!key) continue;
    const count = nonNeg(proj.count);
    const acc = projectsMap.get(key);
    if (acc) {
      acc.count += count;
    } else {
      projectsMap.set(key, {
        key,
        name: String(proj.name || key),
        count,
      });
    }
  }
}

/**
 * Main query entry for Tab 1 (`额度与诊断`).
 *
 * @param {Record<string, any>} [options]
 */
export async function queryHubDiagnostics(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const force = opts.force === true || opts.force === '1' || opts.force === 'true';
  const scope = normalizeDiagScope(opts.scope);
  const rangePreset = normalizeDiagRangePreset(opts.rangePreset);
  let sinceSec = Number(opts.sinceSec) || 0;
  const untilSec = Number(opts.untilSec) || 0;
  if (!sinceSec) sinceSec = computeSinceSec(rangePreset, nowMs);

  const pool = typeof opts.pool === 'string' && opts.pool.trim() ? opts.pool.trim() : 'all';
  const platform =
    typeof opts.platform === 'string' && opts.platform.trim() ? opts.platform.trim() : 'all';
  const status = typeof opts.status === 'string' && opts.status.trim() ? opts.status.trim() : 'all';
  const project =
    typeof opts.project === 'string' && opts.project.trim() ? opts.project.trim() : 'all';
  const model = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : 'all';
  const search = typeof opts.search === 'string' ? opts.search : '';
  const sortBy =
    typeof opts.sortBy === 'string' && opts.sortBy.trim() ? opts.sortBy.trim() : 'time_desc';
  const page = Number(opts.page) || 1;
  const pageSize = Number(opts.pageSize) || 20;
  const thresholds = opts.thresholds && typeof opts.thresholds === 'object'
    ? { ...DEFAULT_DIAG_THRESHOLDS, ...opts.thresholds }
    : DEFAULT_DIAG_THRESHOLDS;
  const pricingRegistry = opts.pricingRegistry || opts.registry || null;

  const activeRegistry = pricingRegistry || getDefaultPricingRegistry();

  const degraded = new Set();
  let fx = { ...(lastKnownFx ?? FALLBACK_FX) };

  const wantGpt = scope === 'all' || scope === 'gpt';
  const wantOpc = scope === 'all' || scope === 'opc';
  const wantAgy = scope === 'all';
  const includeAgyInResults = wantAgy && (platform === 'all' || platform === 'agy');

  const codexPromise = wantGpt
    ? Promise.resolve().then(() =>
        collectCodexDiagConversations({
          codexDir: opts.codexDir,
          dataDir: opts.dataDir,
          nowMs,
        }),
      )
    : Promise.resolve([]);
  const opcPromise = wantOpc
    ? collectOpenCodeDiagConversations({
        openCodeDbPath: opts.openCodeDbPath,
        nowMs,
        force,
      })
    : Promise.resolve([]);
  const agyPoolWindows = wantAgy ? buildAgyPoolWindows(opts.agyOverview) : [];
  let agyResolvedRawModels = [];
  const agyPromise = wantAgy
    ? (async () => {
        if (model === 'all') {
          agyResolvedRawModels = [];
          return fetchAgyDiagData({
            embedManager: opts.embedManager,
            rangePreset,
            sinceSec,
            untilSec,
            pool,
            project,
            model: 'all',
            status,
            search,
            sortBy,
            poolWindows: agyPoolWindows,
            page: 1,
            pageSize: includeAgyInResults ? 200 : 1,
            force,
            nowMs,
            pricingRegistry: activeRegistry,
          });
        }
        let probeData = null;
        if (!hasAgyDiagModelAlias(opts.embedManager, model, activeRegistry)) {
          probeData = await fetchAgyDiagData({
            embedManager: opts.embedManager,
            rangePreset,
            sinceSec,
            untilSec,
            pool: 'all',
            project: 'all',
            model: 'all',
            status: 'all',
            search: '',
            sortBy,
            poolWindows: agyPoolWindows,
            page: 1,
            pageSize: 1,
            force,
            nowMs,
            pricingRegistry: activeRegistry,
          });
          if (!probeData?.available) return probeData;
        }
        let rawModels = resolveAgyDiagRawModelNames(opts.embedManager, model, activeRegistry);
        if (rawModels.length === 0) {
          if (!probeData) {
            probeData = await fetchAgyDiagData({
              embedManager: opts.embedManager,
              rangePreset,
              sinceSec,
              untilSec,
              pool: 'all',
              project: 'all',
              model: 'all',
              status: 'all',
              search: '',
              sortBy,
              poolWindows: agyPoolWindows,
              page: 1,
              pageSize: 1,
              force,
              nowMs,
              pricingRegistry: activeRegistry,
            });
            if (!probeData?.available) return probeData;
            rawModels = resolveAgyDiagRawModelNames(opts.embedManager, model, activeRegistry);
          }
          if (rawModels.length === 0) {
            agyResolvedRawModels = [];
            return buildSkippedAgyDiagData(probeData, activeRegistry);
          }
        }
        agyResolvedRawModels = rawModels;
        const firstPass = await fetchAgyDiagDataForModels({
          models: rawModels,
          embedManager: opts.embedManager,
          rangePreset,
          sinceSec,
          untilSec,
          pool,
          project,
          status,
          search,
          sortBy,
          poolWindows: agyPoolWindows,
          page: 1,
          pageSize: includeAgyInResults ? 200 : 1,
          force,
          nowMs,
          pricingRegistry: activeRegistry,
        });
        if (!firstPass?.available) return firstPass;
        // Expanding time range while a model is selected may reveal older raw aliases in facets.
        const discoveredAfter = resolveAgyDiagRawModelNames(opts.embedManager, model, activeRegistry);
        const queriedSet = new Set(rawModels);
        const newlyDiscovered = discoveredAfter.filter((m) => !queriedSet.has(m));
        if (newlyDiscovered.length > 0) {
          agyResolvedRawModels = [...rawModels, ...newlyDiscovered];
          const extraPass = await fetchAgyDiagDataForModels({
            models: newlyDiscovered,
            embedManager: opts.embedManager,
            rangePreset,
            sinceSec,
            untilSec,
            pool,
            project,
            status,
            search,
            sortBy,
            poolWindows: agyPoolWindows,
            page: 1,
            pageSize: includeAgyInResults ? 200 : 1,
            force,
            skipFx: true,
            nowMs,
            pricingRegistry: activeRegistry,
          });
          if (!extraPass?.available) return extraPass;
          const merged = mergeAgyDiagResponses([firstPass, extraPass], activeRegistry, {
            rawModels: [],
            sortBy,
          });
          return {
            ...merged,
            _aliasPagination: [
              ...(firstPass._aliasPagination || []),
              ...(extraPass._aliasPagination || []),
            ],
          };
        }
        return firstPass;
      })()
    : Promise.resolve(null);

  const [codexConvs, opcConvs, agyData] = await Promise.all([
    codexPromise,
    opcPromise,
    agyPromise,
  ]);

  if (wantGpt && !hasCodexSessions(opts.codexDir)) degraded.add('gpt');
  if (wantOpc && !hasOpenCodeDb(opts.openCodeDbPath)) degraded.add('opc');

  if (wantAgy) {
    if (agyData?.available) {
      if (agyData.fx && Number.isFinite(Number(agyData.fx.rate))) fx = agyData.fx;
    } else {
      degraded.add('agy');
    }
  }

  const localConversations = [
    ...(Array.isArray(codexConvs) ? codexConvs : []),
    ...(Array.isArray(opcConvs) ? opcConvs : []),
  ];
  const localEvents = buildConversationEvents(localConversations, thresholds, {
    pricingRegistry: activeRegistry,
  }).map((event) => {
    const rawModel = typeof event.rawModel === 'string' ? event.rawModel : String(event.model ?? '');
    const displayModel = rawModel ? toDisplayModel(rawModel, activeRegistry) || rawModel : '';
    return { ...event, rawModel, model: displayModel };
  });
  const agyItems =
    includeAgyInResults && Array.isArray(agyData?.items)
      ? [...agyData.items]
      : [];
  const hasAgyFullSummary = Boolean(
    includeAgyInResults && agyData?.available && agyData.summary && typeof agyData.summary === 'object',
  );

  const modelsSet = new Set();
  const poolsSet = new Set();
  const platformsSet = new Set();
  const projectsMap = new Map();
  const summary = emptySummary();
  const filtered = [];
  const searchLow = String(search || '').trim().toLowerCase();

  const streamToProcess = hasAgyFullSummary
    ? localEvents
    : [...agyItems, ...localEvents].sort(compareEventsDesc);

  for (const e of streamToProcess) {
    if (!e || typeof e !== 'object') continue;
    const ts = Number(e.ts) || 0;
    if (sinceSec > 0 && ts < sinceSec) continue;
    if (untilSec > 0 && ts > untilSec) continue;
    if (!matchesPlatformFilter(e.platform, platform)) continue;

    modelsSet.add(e.model);
    poolsSet.add(e.pool);
    platformsSet.add(e.platform);
    if (e.projectKey) {
      const acc = projectsMap.get(e.projectKey);
      if (acc) acc.count += 1;
      else
        projectsMap.set(e.projectKey, {
          key: e.projectKey,
          name: e.projectName || e.projectKey,
          count: 1,
        });
    }

    if (project !== 'all' && e.projectKey !== project) continue;
    if (pool !== 'all' && e.pool !== pool) continue;
    if (model !== 'all' && e.model !== model && e.rawModel !== model) continue;
    if (searchLow) {
      const hay = `${e.title || ''}\n${e.projectName || ''}\n${e.cid || ''}\n${e.model || ''}\n${e.rawModel || ''}\n${modelSearchMiddleDotVariant(e.model)}\n${modelSearchMiddleDotVariant(e.rawModel)}\n${e.reqId || ''}`.toLowerCase();
      if (!hay.includes(searchLow)) continue;
    }

    addEventToSummary(summary, e);

    if (status === 'all' || e.diagStatus === status) {
      filtered.push(e);
    }
  }

  const safePageSize = Math.min(200, Math.max(10, Math.floor(Number(pageSize) || 20)));
  const requestedPage = Math.max(1, Math.floor(page));
  let totalItems = filtered.length;
  let cacheReadForRate = summary.cacheRead;

  if (hasAgyFullSummary) {
    const filteredLocalLength = filtered.length;
    const agySummary = agyData.summary;
    const agyCacheRead = nonNeg(agySummary.cacheRead);
    const agyCtx = nonNeg(agySummary.inTok) + agyCacheRead + nonNeg(agySummary.cacheWrite);
    const agyCacheRate = finiteNumberOrNull(agySummary.avgCacheRate);
    cacheReadForRate += agyCacheRate === null ? agyCacheRead : clampFraction(agyCacheRate) * agyCtx;
    mergeAgySummaryInto(summary, agySummary);
    mergeAgyFacetsInto({
      agyFacets: agyData.facets,
      modelsSet,
      poolsSet,
      projectsMap,
      pricingRegistry: activeRegistry,
    });
    if ((Number(agySummary.totalCalls) || 0) > 0 || agyItems.length > 0) {
      platformsSet.add('agy');
    }

    const agyTotalItems = Math.max(0, finiteNumberOrNull(agyData.pagination?.totalItems) ?? agyItems.length);
    totalItems = agyTotalItems + filteredLocalLength;
    const needEnd = Math.min(requestedPage, Math.ceil(totalItems / safePageSize)) * safePageSize;

    const agyTotalPages = Math.max(1, Number(agyData.pagination?.totalPages) || 1);
    const aliasPages = Array.isArray(agyData._aliasPagination) && agyData._aliasPagination.length > 1
      ? agyData._aliasPagination
      : null;
    if (aliasPages) {
      // Multi-alias streams have independent page depths: fetch each alias up to its
      // own needed page cap without exceeding its totalPages (avoids upstream clamping dupes).
      const seenAgyKeys = new Set(agyItems.map(diagItemDedupeKey).filter(Boolean));
      const tasks = [];
      for (const ap of aliasPages) {
        if (ap.fetchedItems >= ap.totalItems || ap.totalPages <= 1) continue;
        const perAliasPageSize = Math.max(1, ap.fetchedItems || ap.pageSize || 200);
        const maxPageForAlias = Math.min(
          ap.totalPages,
          Math.ceil(Math.min(ap.totalItems, needEnd) / perAliasPageSize),
        );
        for (let p = 2; p <= maxPageForAlias; p += 1) {
          tasks.push({ rawModel: ap.model, page: p });
        }
      }
      const batchSize = 4;
      for (let i = 0; i < tasks.length; i += batchSize) {
        const chunk = tasks.slice(i, i + batchSize);
        const batchResults = await Promise.all(
          chunk.map(({ rawModel, page: p }) =>
            fetchAgyDiagData({
              embedManager: opts.embedManager,
              rangePreset,
              sinceSec,
              untilSec,
              pool,
              project,
              model: rawModel,
              status,
              search,
              sortBy,
              poolWindows: [],
              page: p,
              pageSize: 200,
              force: false,
              skipFx: true,
              nowMs,
              pricingRegistry: activeRegistry,
            }),
          ),
        );
        for (const pageRes of batchResults) {
          if (!pageRes?.available) {
            degraded.add('agy');
          } else {
            for (const item of pageRes.items) {
              const k = diagItemDedupeKey(item);
              if (k && seenAgyKeys.has(k)) continue;
              if (k) seenAgyKeys.add(k);
              agyItems.push(item);
            }
          }
        }
      }
    } else {
      const agyPageSize = agyTotalPages > 1 && agyItems.length > 0
        ? agyItems.length
        : Number(agyData.pagination?.pageSize) || 200;
      if (needEnd > agyItems.length && agyItems.length < agyTotalItems && agyTotalPages > 1) {
        const maxPageNeeded = Math.min(
          agyTotalPages,
          Math.ceil(Math.min(agyTotalItems, needEnd) / agyPageSize),
        );
        const batchSize = 4;
        for (let startP = 2; startP <= maxPageNeeded; startP += batchSize) {
          const endP = Math.min(maxPageNeeded, startP + batchSize - 1);
          const batchPromises = [];
          for (let p = startP; p <= endP; p += 1) {
            const pageOptions = {
              embedManager: opts.embedManager,
              rangePreset,
              sinceSec,
              untilSec,
              pool,
              project,
              status,
              search,
              sortBy,
              poolWindows: [],
              page: p,
              pageSize: 200,
              force: false,
              skipFx: true,
              nowMs,
              pricingRegistry: activeRegistry,
            };
            batchPromises.push(
              agyResolvedRawModels.length === 1
                ? fetchAgyDiagData({ ...pageOptions, model: agyResolvedRawModels[0] })
                : fetchAgyDiagData({ ...pageOptions, model }),
            );
          }
          const batchResults = await Promise.all(batchPromises);
          for (const pageRes of batchResults) {
            if (!pageRes?.available) {
              degraded.add('agy');
            } else {
              agyItems.push(...pageRes.items);
            }
          }
        }
      }
    }

    if (degraded.has('agy')) totalItems = agyItems.length + filteredLocalLength;
    filtered.push(...agyItems);
  }

  const totalCtx = summary.inTok + summary.cacheRead + summary.cacheWrite;
  summary.avgCacheRate = totalCtx > 0 ? cacheReadForRate / totalCtx : null;

  sortDiagItems(filtered, sortBy);
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const safePage = Math.min(totalPages, requestedPage);
  const offset = (safePage - 1) * safePageSize;

  const quotaCards = buildQuotaCards({
    scope,
    gptSnapshot: opts.gptSnapshot || null,
    opcSnapshot: opts.opcSnapshot || null,
    agyOverview: opts.agyOverview || null,
    agyData,
    resetCards: opts.resetCards || [],
    events: localEvents,
    nowSec,
  });

  const quotaSourceBadge = buildQuotaSourceBadge({
    scope,
    agyOverview: opts.agyOverview || null,
  });

  return {
    ok: true,
    scope,
    rangePreset,
    fetchedAt: safeToIso(nowMs) || new Date(nowMs).toISOString(),
    fx,
    quotaSourceBadge,
    quotaCards,
    summary,
    facets: {
      models: [...modelsSet].filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
      pools: [...poolsSet].filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
      platforms: [...platformsSet].filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
      projects: [...projectsMap.values()].sort(
        (a, b) => b.count - a.count || a.name.localeCompare(b.name),
      ),
    },
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      totalItems,
      totalPages,
    },
    items: filtered.slice(offset, offset + safePageSize),
    degradedSources: [...degraded].sort(),
  };
}

