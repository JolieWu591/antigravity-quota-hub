import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCodexRecordId, isCompactionRecord, redactTitleCredentials } from './hub-diag.mjs';
import {
  appendEffortToModel,
  estimateCallCost,
  formatModelDisplayName,
  getDefaultPricingRegistry,
  normalizeReasoningEffort,
  resolveModelPricing,
  stripModelEffortLabel,
} from './pricing.mjs';

function toDisplayModel(rawModel, pricingRegistry) {
  const raw = rawModel === undefined || rawModel === null ? '' : String(rawModel);
  if (!raw.trim()) return '';
  if (pricingRegistry && typeof pricingRegistry.formatModelDisplayName === 'function') {
    return pricingRegistry.formatModelDisplayName(raw);
  }
  return formatModelDisplayName(raw);
}

let cachedDatabaseSyncPromise = null;

async function loadDatabaseSync() {
  if (!cachedDatabaseSyncPromise) {
    cachedDatabaseSyncPromise = import('node:sqlite')
      .then((mod) => (typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null))
      .catch(() => null);
  }
  return cachedDatabaseSyncPromise;
}

export const VALID_TOKEN_RANGES = Object.freeze(['today', '7d', '30d', '90d', 'all']);
export const VALID_TOKEN_SCOPES = Object.freeze(['all', 'gpt', 'opc']);

export function normalizeTokenScope(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_TOKEN_SCOPES.includes(value) ? value : 'all';
}

export function normalizeDateList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const s = String(item || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  out.sort();
  return out;
}

const GMT8_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const HEATMAP_WEEKS = 26;
const HEATMAP_DAYS = HEATMAP_WEEKS * 7;
const MAX_RECENT_SESSIONS = 30;
const MAX_SCAN_DEPTH = 8;
const CLI_TIMEOUT_MS = 6000;
const CODEX_INDEX_VERSION = 6;
const UNKNOWN_PROJECT = '未标注项目';
export const DEFAULT_OPENCODE_DB_PATH = path.join(
  os.homedir(),
  '.local',
  'share',
  'opencode',
  'opencode.db',
);
const ALL_PLATFORM_KEYS = ['agy', 'gpt', 'opc', 'opc-go', 'opc-zen'];
const EXT_PLATFORM_KEYS = ['gpt', 'opc', 'opc-go', 'opc-zen'];

const PLATFORM_LABELS = {
  agy: 'Antigravity',
  gpt: 'Codex',
  opc: 'OpenCode',
  'opc-go': 'OpenCode · Go',
  'opc-zen': 'OpenCode · Zen',
};

function num(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function nonNeg(value) {
  return Math.max(0, num(value));
}

function roundCost(value) {
  return Math.round(nonNeg(value) * 1e6) / 1e6;
}

function clampRate(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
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
  const base = basenameAny(text);
  return base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 128);
}

function safeToIso(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

function sanitizeErrorReason(raw, fallback = 'unavailable') {
  if (typeof raw !== 'string') return fallback;
  const text = raw.trim();
  if (!text) return fallback;
  if (/^[a-z0-9_.:-]{1,64}$/i.test(text) && !/^sk-/i.test(text)) {
    return text;
  }
  if (/timeout/i.test(text)) return 'timeout';
  return fallback;
}

function estimateCostUsd(model, usage, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.pricingRegistry || opts.registry || getDefaultPricingRegistry();
  const input = nonNeg(usage?.input);
  const cacheRead = nonNeg(usage?.cacheRead);
  const cacheWrite = nonNeg(usage?.cacheWrite);
  const output = nonNeg(usage?.output);
  const reasoning = usage?.reasoningSeparate ? nonNeg(usage?.reasoning) : 0;
  const billableOutput = output + reasoning;
  const ctxTokens =
    opts.contextTokens !== undefined && Number.isFinite(Number(opts.contextTokens))
      ? nonNeg(opts.contextTokens)
      : input + cacheRead + cacheWrite;
  const nonTimestamped = opts.nonTimestamped === true;
  const est = estimateCallCost({
    inTok: input,
    cacheRead,
    cacheWrite,
    outTok: billableOutput,
    model,
    timestampMs: nonTimestamped ? undefined : opts.timestampMs,
    nonTimestamped,
    contextTokens: ctxTokens,
    registry,
    holidayMap: opts.holidayMap,
  });
  // Keep full precision while accumulating; callers round only at final output.
  return nonNeg(est.costUsd);
}

function recordCostUsd(record) {
  if (!record || typeof record !== 'object') return 0;
  if (record.costUsdExact !== undefined && Number.isFinite(Number(record.costUsdExact))) {
    return nonNeg(record.costUsdExact);
  }
  return nonNeg(record.costUsd);
}

function buildRateSummary(model, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.pricingRegistry || opts.registry || getDefaultPricingRegistry();
  const resolved = resolveModelPricing(model, {
    timestampMs: opts.timestampMs,
    registry,
    holidayMap: opts.holidayMap,
  });
  return {
    in: resolved.in,
    cache: resolved.cache,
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

export function normalizeTokenRange(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === '1d') return 'today';
  return VALID_TOKEN_RANGES.includes(value) ? value : '30d';
}

export function toGmt8DateKey(ms) {
  let numeric = typeof ms === 'number' ? ms : Number(ms);
  if (!Number.isFinite(numeric)) {
    if (typeof ms === 'string' && ms.trim()) {
      const parsed = Date.parse(ms);
      if (!Number.isFinite(parsed)) return '';
      numeric = parsed;
    } else {
      return '';
    }
  }
  const d = new Date(numeric + GMT8_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dateKeyToStartMs(dateKey) {
  return Date.parse(`${dateKey}T00:00:00+08:00`);
}

function addDaysToKey(dateKey, delta) {
  return toGmt8DateKey(dateKeyToStartMs(dateKey) + delta * DAY_MS);
}

function buildRangeContext(rangeRaw, nowMs, datesRaw = []) {
  const range = normalizeTokenRange(rangeRaw);
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const todayKey = toGmt8DateKey(now);
  const spans = { today: 1, '7d': 7, '30d': 30, '90d': 90, all: null };
  const span = spans[range];
  const startKey = span ? addDaysToKey(todayKey, -(span - 1)) : null;
  const selectedDates = normalizeDateList(datesRaw);
  const selectedDateSet = new Set(selectedDates);
  const hasDateFilter = selectedDateSet.size > 0;
  const inRangeDateKey = (dateKey) => {
    if (!dateKey) return false;
    if (hasDateFilter) return selectedDateSet.has(dateKey);
    if (!startKey) return true;
    return dateKey >= startKey && dateKey <= todayKey;
  };
  return { range, now, todayKey, startKey, span, selectedDates, selectedDateSet, hasDateFilter, inRangeDateKey };
}

export function classifyOpenCodeProvider(providerId) {
  const raw = String(providerId ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'opencode-go') {
    return { platform: 'opc', tier: 'opc-go', label: 'OpenCode · Go' };
  }
  if (raw === 'opencode' || raw === 'opencode-zen') {
    return { platform: 'opc', tier: 'opc-zen', label: 'OpenCode · Zen' };
  }
  return null;
}

export function computeCacheHitRate({ input, cacheRead, cacheWrite } = {}) {
  const i = nonNeg(input);
  const r = nonNeg(cacheRead);
  const w = nonNeg(cacheWrite);
  const inputVolume = i + r + w;
  if (!(inputVolume > 0)) return 0;
  const rate = r / inputVolume;
  if (!Number.isFinite(rate)) return 0;
  return Math.max(0, Math.min(1, rate));
}

function calcWeightedTokens({ input = 0, cacheRead = 0, billableOutput = 0 } = {}) {
  return Math.round(nonNeg(input) + nonNeg(cacheRead) * 0.1 + nonNeg(billableOutput) * 6);
}

function createKpiAccum() {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    billableOutput: 0,
    reasoning: 0,
    weighted: 0,
    totalTokens: 0,
    netTokens: 0,
    calls: 0,
    costUsd: 0,
    fallbackRateWeighted: 0,
    fallbackWeight: 0,
  };
}

function addRecordToAccum(acc, record) {
  const calls = record.calls === undefined ? 1 : nonNeg(record.calls);
  const input = nonNeg(record.input);
  const cacheRead = nonNeg(record.cacheRead);
  const output = nonNeg(record.output);
  const reasoning = nonNeg(record.reasoning);
  const billableOut = nonNeg(firstDefined(record.billableOutput, output + (record.reasoningSeparate ? reasoning : 0)));
  const weighted =
    record.weighted !== undefined && Number.isFinite(Number(record.weighted))
      ? nonNeg(record.weighted)
      : calcWeightedTokens({ input, cacheRead, billableOutput: billableOut });
  acc.input += input;
  acc.cacheRead += cacheRead;
  acc.cacheWrite += nonNeg(record.cacheWrite);
  acc.output += output;
  acc.billableOutput += billableOut;
  acc.reasoning += reasoning;
  acc.weighted += weighted;
  acc.totalTokens += nonNeg(record.totalTokens);
  acc.netTokens += nonNeg(record.netTokens);
  acc.calls += calls;
  acc.costUsd += recordCostUsd(record);
}

function addKpiToAccum(acc, kpi) {
  if (!kpi || typeof kpi !== 'object') return;
  const input = nonNeg(kpi.input);
  const cacheRead = nonNeg(kpi.cacheRead);
  const output = nonNeg(kpi.output);
  const reasoning = nonNeg(kpi.reasoning);
  const billableOut = nonNeg(firstDefined(kpi.billableOutput, output + (kpi.outIncludesThinking ? 0 : reasoning)));
  const weighted =
    kpi.weighted !== undefined && Number.isFinite(Number(kpi.weighted))
      ? nonNeg(kpi.weighted)
      : calcWeightedTokens({ input, cacheRead, billableOutput: billableOut });
  acc.input += input;
  acc.cacheRead += cacheRead;
  acc.cacheWrite += nonNeg(kpi.cacheWrite);
  acc.output += output;
  acc.billableOutput += billableOut;
  acc.reasoning += reasoning;
  acc.weighted += weighted;
  acc.totalTokens += nonNeg(kpi.totalTokens);
  acc.netTokens += nonNeg(kpi.netTokens);
  acc.calls += nonNeg(kpi.calls);
  acc.costUsd += recordCostUsd(kpi);
  const volume = input + cacheRead + nonNeg(kpi.cacheWrite);
  const weight = nonNeg(kpi.totalTokens);
  if (volume <= 0 && weight > 0 && kpi.cacheHitRate !== undefined) {
    acc.fallbackRateWeighted += clampRate(kpi.cacheHitRate) * weight;
    acc.fallbackWeight += weight;
  }
}

function finalizeKpi(acc) {
  const volume = acc.input + acc.cacheRead + acc.cacheWrite;
  const cacheHitRate =
    volume > 0
      ? computeCacheHitRate({ input: acc.input, cacheRead: acc.cacheRead, cacheWrite: acc.cacheWrite })
      : acc.fallbackWeight > 0
        ? clampRate(acc.fallbackRateWeighted / acc.fallbackWeight)
        : 0;
  return {
    weighted: Math.round(acc.weighted),
    total: acc.totalTokens,
    billable: acc.netTokens,
    totalTokens: acc.totalTokens,
    netTokens: acc.netTokens,
    input: acc.input,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    output: acc.output,
    billableOutput: acc.billableOutput,
    outputTokens: acc.billableOutput,
    reasoning: acc.reasoning,
    calls: acc.calls,
    costUsd: roundCost(acc.costUsd),
    cacheHitRate,
  };
}

function zeroKpi() {
  return finalizeKpi(createKpiAccum());
}

function normalizeAgyKpi(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const tokens = src.tokens && typeof src.tokens === 'object' ? src.tokens : {};
  const nestCache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const input = nonNeg(
    firstDefined(src.input, src.inputTokens, src.input_tokens, src.uncachedInput, tokens.input),
  );
  const cacheRead = nonNeg(
    firstDefined(
      src.cacheRead,
      src.cache_read,
      src.cacheReadTokens,
      src.cachedInputTokens,
      src.cached_input_tokens,
      tokens.cacheRead,
      tokens.cache_read,
      nestCache.read,
    ),
  );
  const cacheWrite = nonNeg(
    firstDefined(
      src.cacheWrite,
      src.cache_write,
      src.cacheWriteTokens,
      tokens.cacheWrite,
      tokens.cache_write,
      nestCache.write,
    ),
  );
  const output = nonNeg(firstDefined(src.output, src.outputTokens, src.output_tokens, tokens.output));
  const reasoning = nonNeg(
    firstDefined(
      src.reasoning,
      src.reasoningTokens,
      src.reasoning_tokens,
      src.thinking,
      src.thinkingTokens,
      tokens.reasoning,
    ),
  );
  let totalTokens = nonNeg(
    firstDefined(src.totalTokens, src.total_tokens, src.total, src.totalThroughput, tokens.total),
  );
  let netTokens = nonNeg(
    firstDefined(
      src.netTokens,
      src.net_tokens,
      src.net,
      src.billableTokens,
      src.billable,
      src.activeTokens,
      tokens.net,
    ),
  );
  const outIncludesThinking = src.outIncludesThinking ?? true;
  const billableOutput = nonNeg(firstDefined(src.billableOutput, output + (outIncludesThinking ? 0 : reasoning)));
  const componentTotal = input + cacheRead + cacheWrite + billableOutput;
  if (totalTokens === 0 && componentTotal > 0) totalTokens = componentTotal;
  const componentNet = input + billableOutput;
  if (netTokens === 0 && componentNet > 0) netTokens = componentNet;
  const calls = nonNeg(
    firstDefined(src.calls, src.callCount, src.requests, src.prompts, src.turns, src.sessions, 0),
  );
  const costUsd = roundCost(
    nonNeg(firstDefined(src.costUsd, src.cost_usd, src.cost, src.equivalentCostUsd, 0)),
  );
  const explicitRate = firstDefined(src.cacheHitRate, src.cache_hit_rate, src.cacheHit, src.hitRate);
  const volume = input + cacheRead + cacheWrite;
  let cacheHitRate = 0;
  if (volume > 0) {
    cacheHitRate = computeCacheHitRate({ input, cacheRead, cacheWrite });
  } else if (
    explicitRate !== undefined &&
    Number.isFinite(Number(explicitRate))
  ) {
    let r = Number(explicitRate);
    if (r > 1 && r <= 100) r /= 100;
    cacheHitRate = clampRate(r);
  }
  const explicitWeighted = firstDefined(src.weighted, src.weightedTokens, tokens.weighted);
  const weighted =
    explicitWeighted !== undefined && Number.isFinite(Number(explicitWeighted))
      ? Math.round(nonNeg(explicitWeighted))
      : calcWeightedTokens({ input, cacheRead, billableOutput });
  return {
    weighted,
    total: totalTokens,
    billable: netTokens,
    totalTokens,
    netTokens,
    input,
    cacheRead,
    cacheWrite,
    output,
    billableOutput,
    outputTokens: billableOutput,
    reasoning,
    calls,
    costUsd,
    cacheHitRate,
  };
}

function makePlatformBucket() {
  return { weighted: 0, totalTokens: 0, netTokens: 0, calls: 0 };
}

function makePlatformMap(keys) {
  const out = {};
  for (const key of keys) out[key] = makePlatformBucket();
  return out;
}

function createHeatmapGrid(ctx, keys) {
  const days = [];
  for (let i = HEATMAP_DAYS - 1; i >= 0; i -= 1) {
    const date = addDaysToKey(ctx.todayKey, -i);
    const inRange = ctx.inRangeDateKey(date);
    const month = Number(date.slice(5, 7));
    const dayOfMonth = Number(date.slice(8, 10));
    days.push({
      date,
      month,
      dayOfMonth,
      dayOfWeek: new Date(`${date}T00:00:00Z`).getUTCDay(),
      inRange,
      weighted: 0,
      total: 0,
      billable: 0,
      totalTokens: 0,
      netTokens: 0,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      thinking: 0,
      calls: 0,
      costUsd: 0,
      topProject: '',
      _projTotals: new Map(),
      byPlatform: makePlatformMap(keys),
    });
  }
  return { weeks: HEATMAP_WEEKS, days };
}

function addRecordToHeatmapDay(day, record, platformKeys) {
  const calls = record.calls === undefined ? 1 : nonNeg(record.calls);
  const input = nonNeg(record.input);
  const cacheRead = nonNeg(record.cacheRead);
  const cacheWrite = nonNeg(record.cacheWrite);
  const output = nonNeg(record.output);
  const reasoning = nonNeg(record.reasoning);
  const weighted =
    record.weighted !== undefined && Number.isFinite(Number(record.weighted))
      ? nonNeg(record.weighted)
      : calcWeightedTokens({
          input,
          cacheRead,
          billableOutput: firstDefined(record.billableOutput) !== undefined ? record.billableOutput : output + reasoning,
        });
  day.weighted += weighted;
  day.total += nonNeg(record.totalTokens);
  day.billable += nonNeg(record.netTokens);
  day.totalTokens += nonNeg(record.totalTokens);
  day.netTokens += nonNeg(record.netTokens);
  day.input += input;
  day.cacheRead += cacheRead;
  day.cacheWrite += cacheWrite;
  day.output += output;
  day.thinking += reasoning;
  day.calls += calls;
  day.costUsd += recordCostUsd(record);
  if (record.projectName && record.projectName !== UNKNOWN_PROJECT && day._projTotals) {
    day._projTotals.set(
      record.projectName,
      (day._projTotals.get(record.projectName) || 0) + weighted,
    );
  }
  for (const key of platformKeys) {
    if (!day.byPlatform[key]) day.byPlatform[key] = makePlatformBucket();
    day.byPlatform[key].weighted += weighted;
    day.byPlatform[key].totalTokens += nonNeg(record.totalTokens);
    day.byPlatform[key].netTokens += nonNeg(record.netTokens);
    day.byPlatform[key].calls += calls;
  }
}

/* ------------------------------------------------------------------ */
/* Codex (.jsonl) collector                                            */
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
      if (depth < MAX_SCAN_DEPTH) collectJsonlFiles(fullPath, depth + 1, acc);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) continue;
    try {
      const stat = fs.statSync(fullPath);
      acc.push({ file: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Skip unreadable file.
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
  if (
    reportedTotal > 0 &&
    rawInput + cacheRead + cacheWrite + rawOutput === reportedTotal
  ) {
    input = rawInput;
  } else if (rawInput >= cacheRead + cacheWrite) {
    input = rawInput - cacheRead - cacheWrite;
  } else {
    input = rawInput;
  }

  const sumWithReasoning = input + cacheRead + cacheWrite + rawOutput + reasoning;
  const sumWithoutReasoning = input + cacheRead + cacheWrite + rawOutput;
  const reasoningSeparate =
    lastUsageIncludesReasoning === false ||
    (reportedTotal > 0 && sumWithReasoning === reportedTotal);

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

function cleanCodexTitle(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/<(environment_context|user_instructions|permissions|INSTRUCTIONS|system_reminder)[\s\S]*?<\/\1>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  const firstLine = s
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!firstLine) return '';
  const title = redactTitleCredentials(firstLine);
  return title.length > 72 ? `${title.slice(0, 71)}…` : title;
}

function extractUserTitleFromMessagePayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.message === 'string') return cleanCodexTitle(payload.message);
  if (typeof payload.text === 'string') return cleanCodexTitle(payload.text);
  if (Array.isArray(payload.content)) {
    for (const part of payload.content) {
      const candidate = cleanCodexTitle(part?.text || part?.input_text || '');
      if (candidate) return candidate;
    }
  }
  return '';
}

function parseCodexSessionFile(filePath, fallbackMtimeMs, pricingOptions = {}) {
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return { ok: false, records: [], sessionId: sanitizeId(path.basename(filePath, path.extname(filePath))) };
  }

  let currentCwd = '';
  let currentModel = '';
  let currentEffort = '';
  let finalCwd = '';
  let sessionId = '';
  let sessionTitle = '';
  let hasToolCall = false;
  const tokenUsageEntries = [];
  const tokenCountEntries = [];
  const prevTotalBySeq = { current: null };

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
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

    // Align compaction filtering with hub-diag so both collectors record the
    // exact same token entries (and record ids stay in lockstep).
    if (isCompactionRecord(record)) continue;

    if (type === 'response_item' && (payload.type === 'custom_tool_call' || payload.type === 'function_call')) {
      hasToolCall = true;
    }
    if (!sessionTitle && type === 'event_msg' && payload.type === 'user_message') {
      sessionTitle = extractUserTitleFromMessagePayload(payload);
    }
    if (!sessionTitle && type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      sessionTitle = extractUserTitleFromMessagePayload(payload);
    }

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
      const ts = parseTimestampMs(
        firstDefined(record.timestamp, payload.timestamp, record.ts, payload.ts),
        fallbackMtimeMs,
      );
      const model = String(
        firstDefined(payload.model, payload.modelID, payload.model_id, currentModel, 'unknown'),
      ).trim() || 'unknown';
      const cwd =
        typeof payload.cwd === 'string' && payload.cwd.trim()
          ? payload.cwd.trim()
          : currentCwd;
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
        ts,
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
      const info =
        payload.info && typeof payload.info === 'object' ? payload.info : payload;
      const ts = parseTimestampMs(
        firstDefined(record.timestamp, payload.timestamp, record.ts, payload.ts),
        fallbackMtimeMs,
      );
      const model = String(
        firstDefined(payload.model, info.model, currentModel, 'unknown'),
      ).trim() || 'unknown';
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

      if (curTotal) {
        prevTotalBySeq.current = curTotal;
      }

      if (sameTotal) {
        continue;
      }

      if (last && typeof last === 'object' && looksLikeUsage(last)) {
        tokenCountEntries.push({
          ts,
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
            ts,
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
  const records = [];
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
    const resolvedProjectName =
      projectName === UNKNOWN_PROJECT && finalProject !== UNKNOWN_PROJECT ? finalProject : projectName;
    const billableOutput =
      normalized.output + (normalized.reasoningSeparate ? normalized.reasoning : 0);
    const weighted = calcWeightedTokens({
      input: normalized.input,
      cacheRead: normalized.cacheRead,
      billableOutput,
    });
    const scenario = hasToolCall ? 'tools' : 'chat';
    const recordId = buildCodexRecordId(resolvedSessionId, i, {
      ts: entry.ts,
      input: normalized.input,
      cacheRead: normalized.cacheRead,
      output: normalized.output,
    });
    records.push({
      recordId,
      messageId: recordId,
      ts: entry.ts,
      platform: 'gpt',
      tier: 'gpt',
      pool: 'GPT',
      model: appendEffortToModel(entry.model, entry.effort),
      effort: entry.effort || '',
      projectKey,
      projectName: resolvedProjectName,
      sessionId: resolvedSessionId,
      title: sessionTitle || `Codex · ${resolvedProjectName}`,
      parentId: '',
      isSubagent: false,
      scenario,
      input: normalized.input,
      cacheRead: normalized.cacheRead,
      cacheWrite: normalized.cacheWrite,
      output: normalized.output,
      reasoning: normalized.reasoning,
      reasoningSeparate: normalized.reasoningSeparate,
      billableOutput,
      weighted,
      totalTokens: normalized.totalTokens,
      netTokens: normalized.netTokens,
      // Cost is intentionally NOT frozen into the disk index; it is always
      // recomputed at query time with the active pricingRegistry.
      costUsd: 0,
      costUsdExact: 0,
      calls: 1,
    });
  }

  return { ok: true, records, sessionId: resolvedSessionId };
}

function readCodexCache(cachePath) {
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

function writeCodexCache(cachePath, dataDir, payload) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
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

export function collectCodexTokenAnalytics({
  codexDir,
  dataDir,
  nowMs,
  pricingRegistry,
  registry,
  holidayMap,
} = {}) {
  const reg = pricingRegistry || registry || null;
  const dir = codexDir || path.join(os.homedir(), '.codex');
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const sessionsDir = path.join(dir, 'sessions');
  const files = collectJsonlFiles(sessionsDir).sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
  );

  const cachePath = dataDir ? path.join(dataDir, 'token-index-codex.json') : null;
  const cached = cachePath ? readCodexCache(cachePath) : null;
  const cachedFiles =
    cached && cached.files && typeof cached.files === 'object' ? cached.files : {};
  const nextFiles = {};
  const records = [];
  let parsedFiles = 0;
  let cacheHits = 0;
  let changed = !cached;

  for (const { file, size, mtimeMs } of files) {
    const prev = cachedFiles[file];
    let entry;
    if (
      prev &&
      Number(prev.size) === size &&
      Number(prev.mtimeMs) === mtimeMs &&
      Array.isArray(prev.records)
    ) {
      entry = prev;
      cacheHits += 1;
      nextFiles[file] = entry;
      records.push(...entry.records);
    } else {
      const parsed = parseCodexSessionFile(file, mtimeMs, {
        pricingRegistry: reg,
        holidayMap,
      });
      if (parsed.ok) {
        parsedFiles += 1;
        changed = true;
        entry = {
          size,
          mtimeMs,
          sessionId: parsed.sessionId,
          records: parsed.records,
        };
        nextFiles[file] = entry;
        records.push(...entry.records);
      } else if (prev && Array.isArray(prev.records)) {
        nextFiles[file] = prev;
        records.push(...prev.records);
      }
    }
  }

  for (const key of Object.keys(cachedFiles)) {
    if (!Object.prototype.hasOwnProperty.call(nextFiles, key)) {
      changed = true;
      break;
    }
  }

  let cachePersisted = Boolean(cached);
  if (cachePath && changed) {
    const wrote = writeCodexCache(cachePath, dataDir, {
      version: CODEX_INDEX_VERSION,
      updatedAt: new Date(now).toISOString(),
      files: nextFiles,
    });
    if (wrote) cachePersisted = true;
  }

  const filteredRecords = records;
  // Re-price every record (including incremental cache hits) dynamically so
  // models.dev / override updates take effect immediately.
  for (const record of filteredRecords) {
    const exact = estimateCostUsd(
      record.model,
      {
        input: record.input,
        cacheRead: record.cacheRead,
        cacheWrite: record.cacheWrite,
        output: record.output,
        reasoning: record.reasoning,
        reasoningSeparate: record.reasoningSeparate !== false,
      },
      {
        timestampMs: record.ts,
        pricingRegistry: reg,
        holidayMap,
      },
    );
    record.costUsdExact = exact;
    record.costUsd = roundCost(exact);
  }
  filteredRecords.sort((a, b) => a.ts - b.ts);
  return {
    available: true,
    source: 'codex',
    reason: null,
    parsedFiles,
    cacheHits,
    filesScanned: files.length,
    cachePersisted,
    records: filteredRecords,
  };
}

/* ------------------------------------------------------------------ */
/* OpenCode collector (read-only SQLite + CLI fallback)                */
/* ------------------------------------------------------------------ */

function quoteForCmd(arg) {
  if (/^[A-Za-z0-9_\-./:=]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function defaultExecImpl(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === 'win32';
    const command = isWindows ? process.env.ComSpec || 'cmd.exe' : 'opencode';
    const commandArgs = isWindows
      ? ['/d', '/s', '/c', ['opencode', ...args].map(quoteForCmd).join(' ')]
      : args;
    execFile(
      command,
      commandArgs,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

function parseJsonLoose(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const objStart = text.indexOf('{');
    const objEnd = text.lastIndexOf('}');
    const arrStart = text.indexOf('[');
    const arrEnd = text.lastIndexOf(']');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(text.slice(objStart, objEnd + 1));
      } catch {
        // try array slice below
      }
    }
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(text.slice(arrStart, arrEnd + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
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
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    totalTokens: input + cacheRead + cacheWrite + output + reasoning,
    netTokens: input + output + reasoning,
  };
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
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  for (const row of rows) {
    const name = row.name ?? row['name'];
    if (name) set.add(String(name));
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
  if (slash > 0) {
    return { providerID: text.slice(0, slash), id: text.slice(slash + 1) };
  }
  return { id: text };
}

function pickProviderId(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function classifyOpenCodeScenario(d, isSubagent) {
  if (isSubagent) return 'subagent';
  const mode = String(firstDefined(d?.mode, d?.agent, '')).trim().toLowerCase();
  if (mode.includes('plan') || mode.includes('architect')) return 'planning';
  if (mode.includes('compact') || mode.includes('memory')) return 'memory';
  if (mode.includes('chat') || mode.includes('ask')) return 'chat';
  if (mode.includes('build') || mode.includes('code') || mode.includes('tool')) return 'tools';
  return 'tools';
}

function buildOpenCodeRecord({ d, row, sessionModel, cls, ts, pricingOptions = {}, parentEffort = undefined }) {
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
  const recordModel = appendEffortToModel(modelID, effort);
  const cwd =
    (typeof row.directory === 'string' && row.directory) ||
    (typeof d.path?.cwd === 'string' && d.path.cwd) ||
    '';
  const projectName = safeProjectName(cwd);
  const projectKey = makeProjectKey(cwd, projectName);
  const sessionId = sanitizeId(row.session_id ?? row.sessionId ?? '') || 'session';
  const rawParentId = sanitizeId(row.parent_id ?? row.parentId ?? '');
  const isSubagent = Boolean(rawParentId);
  const rawTitle = typeof row.session_title === 'string' ? redactTitleCredentials(row.session_title.trim()) : '';
  const title = rawTitle ? (rawTitle.length > 80 ? `${rawTitle.slice(0, 79)}…` : rawTitle) : `OpenCode · ${projectName}`;
  const costUsdExact = estimateCostUsd(
    recordModel,
    {
      input: tokens.input,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      output: tokens.output,
      reasoning: tokens.reasoning,
      reasoningSeparate: true,
    },
    {
      timestampMs: ts,
      pricingRegistry: pricingOptions.pricingRegistry || pricingOptions.registry,
      holidayMap: pricingOptions.holidayMap,
    },
  );
  const costUsd = roundCost(costUsdExact);
  const billableOutput = tokens.output + tokens.reasoning;
  const recordId = row.id !== undefined && row.id !== null ? String(row.id) : '';
  const weighted = calcWeightedTokens({
    input: tokens.input,
    cacheRead: tokens.cacheRead,
    billableOutput,
  });
  return {
    recordId,
    messageId: recordId,
    ts,
    platform: 'opc',
    tier: cls.tier,
    pool: cls.tier === 'opc-go' ? 'OPC · Go' : cls.tier === 'opc-zen' ? 'OPC · Zen' : cls.label,
    providerID: String(d.providerID ?? d.model?.providerID ?? d.providerID ?? '').trim().toLowerCase(),
    model: recordModel,
    effort: effort || '',
    projectKey,
    projectName,
    sessionId,
    title,
    parentId: rawParentId,
    isSubagent,
    scenario: classifyOpenCodeScenario(d, isSubagent),
    input: tokens.input,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
    output: tokens.output,
    reasoning: tokens.reasoning,
    billableOutput,
    weighted,
    totalTokens: tokens.totalTokens,
    netTokens: tokens.netTokens,
    costUsd,
    costUsdExact,
    calls: 1,
  };
}

function readOpenCodeSqliteRecords(DatabaseSyncCtor, dbPath, pricingOptions = {}) {
  const db = new DatabaseSyncCtor(dbPath, { open: true, readOnly: true });
  try {
    const tables = getTableNames(db);
    const hasSessionMessage = tables.has('session_message');
    const hasMessage = tables.has('message');
    if (!hasSessionMessage && !hasMessage) {
      throw new Error('schema_unavailable');
    }

    const records = [];
    const seenIds = new Set();
    const parentEffortById = new Map();

    // Single SELECT per table: parse each row exactly once, collect user-message
    // explicit variants from the same parsed batch, then process assistant rows.
    const readParsedRows = (tableName, sessionTable) => {
      const cols = getTableColumnMap(db, tableName);
      if (!cols.has('data')) return [];
      const hasSessionJoin = Boolean(sessionTable && tables.has(sessionTable));
      const sCols = hasSessionJoin ? getTableColumnMap(db, sessionTable) : new Map();
      const selectParts = [];
      const idExpr = colRef('m', cols, 'id');
      const sessionIdExpr = colRef('m', cols, 'session_id');
      const timeExpr = colRef('m', cols, 'time_created');
      const typeExpr = colRef('m', cols, 'type');
      const msgParentExpr = colRef('m', cols, 'parent_id') || colRef('m', cols, 'parentID');
      if (idExpr) selectParts.push(`${idExpr} AS id`);
      if (sessionIdExpr) selectParts.push(`${sessionIdExpr} AS session_id`);
      if (timeExpr) selectParts.push(`${timeExpr} AS time_created`);
      if (typeExpr) selectParts.push(`${typeExpr} AS type`);
      if (msgParentExpr) selectParts.push(`${msgParentExpr} AS msg_parent_id`);
      selectParts.push(`${colRef('m', cols, 'data')} AS data`);
      if (hasSessionJoin) {
        const dirExpr = colRef('s', sCols, 'directory');
        if (dirExpr) selectParts.push(`${dirExpr} AS directory`);
        const titleExpr = colRef('s', sCols, 'title');
        if (titleExpr) selectParts.push(`${titleExpr} AS session_title`);
        const parentExpr = colRef('s', sCols, 'parent_id') || colRef('s', sCols, 'parentId');
        if (parentExpr) selectParts.push(`${parentExpr} AS parent_id`);
        const modelExpr = colRef('s', sCols, 'model');
        if (modelExpr) selectParts.push(`${modelExpr} AS session_model`);
        const providerExpr = colRef('s', sCols, 'provider_id') || colRef('s', sCols, 'providerID');
        if (providerExpr) selectParts.push(`${providerExpr} AS session_provider_id`);
        const sessionModelIdExpr = colRef('s', sCols, 'model_id') || colRef('s', sCols, 'modelID');
        if (sessionModelIdExpr) selectParts.push(`${sessionModelIdExpr} AS session_model_id`);
      }
      const join = hasSessionJoin ? ` LEFT JOIN ${sessionTable} s ON s.id = m.session_id` : '';
      try {
        const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM ${tableName} m${join}`).all();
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

    const sessionMessageEntries = hasSessionMessage
      ? readParsedRows('session_message', 'session_v2')
      : [];
    const messageEntries = hasMessage ? readParsedRows('message', 'session') : [];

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
          row?.msg_parent_id,
          row?.parentId,
          '',
        ) || '',
      );
      if (!parentId || !parentEffortById.has(parentId)) return undefined;
      return parentEffortById.get(parentId);
    };

    const resolveSessionModel = (row) =>
      parseSessionModel(row.session_model) || {
        providerID: row.session_provider_id ?? undefined,
        id: row.session_model_id ?? undefined,
      };

    for (const { row, d } of sessionMessageEntries) {
      const rowType = String(row.type ?? '').trim().toLowerCase();
      if (rowType === 'user' || d.role === 'user') continue;
      if (rowType && rowType !== 'assistant' && d.role !== 'assistant') continue;
      if (!d.tokens || typeof d.tokens !== 'object') continue;
      const id = row.id !== undefined && row.id !== null ? String(row.id) : '';
      if (id && seenIds.has(id)) continue;
      const sessionModel = resolveSessionModel(row);
      const providerID = pickProviderId(
        d.model?.providerID,
        d.model?.providerId,
        d.providerID,
        d.providerId,
        sessionModel?.providerID,
        sessionModel?.providerId,
      );
      const cls = classifyOpenCodeProvider(providerID);
      if (!cls) continue;
      const ts = normalizeTimestampMs(row.time_created);
      if (!Number.isFinite(ts)) continue;
      if (id) seenIds.add(id);
      const record = buildOpenCodeRecord({
        d,
        row,
        sessionModel,
        cls,
        ts,
        pricingOptions,
        parentEffort: lookupParentEffort(d, row),
      });
      record.providerID = providerID.toLowerCase();
      records.push(record);
    }

    for (const { row, d } of messageEntries) {
      if (d.role !== 'assistant') continue;
      if (!d.tokens || typeof d.tokens !== 'object') continue;
      const id = row.id !== undefined && row.id !== null ? String(row.id) : '';
      if (id && seenIds.has(id)) continue;
      const sessionModel = resolveSessionModel(row);
      const providerID = pickProviderId(
        d.providerID,
        d.providerId,
        d.model?.providerID,
        d.model?.providerId,
        sessionModel?.providerID,
        sessionModel?.providerId,
      );
      const cls = classifyOpenCodeProvider(providerID);
      if (!cls) continue;
      const ts = normalizeTimestampMs(row.time_created);
      if (!Number.isFinite(ts)) continue;
      if (id) seenIds.add(id);
      const record = buildOpenCodeRecord({
        d,
        row,
        sessionModel,
        cls,
        ts,
        pricingOptions,
        parentEffort: lookupParentEffort(d, row),
      });
      record.providerID = providerID.toLowerCase();
      records.push(record);
    }

    records.sort((a, b) => a.ts - b.ts);
    return records;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
}

function rangeToCliDays(range) {
  switch (range) {
    case 'today':
      return 0;
    case '7d':
      return 7;
    case '30d':
      return 30;
    case '90d':
      return 90;
    case 'all':
      return 36500;
    default:
      return 30;
  }
}

function parseCliOpenCodeRecords(raw, nowMs, pricingOptions = {}) {
  const parsed = parseJsonLoose(raw);
  if (!parsed) throw new Error('invalid_cli_output');
  const models = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.models)
      ? parsed.models
      : null;
  if (!models) throw new Error('invalid_cli_output');

  const records = [];
  let unidentifiedProviderCount = 0;
  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue;
    const modelObj =
      entry.model && typeof entry.model === 'object' ? entry.model : null;
    let providerRaw =
      firstDefined(
        entry.providerID,
        entry.providerId,
        entry.provider_id,
        typeof entry.provider === 'string' ? entry.provider : undefined,
        modelObj?.providerID,
        modelObj?.providerId,
        modelObj?.provider,
      ) ?? entry.provider;
    if (providerRaw && typeof providerRaw === 'object') {
      providerRaw = firstDefined(
        providerRaw.providerID,
        providerRaw.providerId,
        providerRaw.id,
        providerRaw.name,
        '',
      );
    }
    let modelID =
      firstDefined(
        entry.modelID,
        entry.modelId,
        entry.model_id,
        modelObj?.id,
        modelObj?.modelID,
        typeof entry.model === 'string' ? entry.model : undefined,
        entry.id,
        entry.name,
        '',
      ) || '';
    if ((!providerRaw || String(providerRaw).trim() === '') && typeof modelID === 'string' && modelID.includes('/')) {
      const slash = modelID.indexOf('/');
      providerRaw = modelID.slice(0, slash);
      modelID = modelID.slice(slash + 1);
    }
    if (!providerRaw || String(providerRaw).trim() === '') {
      unidentifiedProviderCount += 1;
      continue;
    }
    const cls = classifyOpenCodeProvider(providerRaw);
    if (!cls) continue;

    let tokens;
    let scalarTokensOnly = false;
    const rawTokens = firstDefined(entry.tokens, entry.token);
    if (rawTokens && typeof rawTokens === 'object') {
      tokens = normalizeOpenCodeTokens(rawTokens);
    } else if (typeof rawTokens === 'number') {
      const total = nonNeg(rawTokens);
      // No input/output split: conservatively price the whole total at the
      // input rate instead of silently reporting $0 for non-zero tokens.
      scalarTokensOnly = true;
      tokens = {
        input: total,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        totalTokens: total,
        netTokens: total,
      };
    } else if (
      entry.input !== undefined ||
      entry.output !== undefined ||
      entry.cacheRead !== undefined ||
      entry.reasoning !== undefined
    ) {
      tokens = normalizeOpenCodeTokens(entry);
    } else {
      tokens = normalizeOpenCodeTokens({});
    }

    const modelName = String(modelID || 'unknown').trim() || 'unknown';
    // CLI rows aggregate multiple requests over a date range: never treat the
    // sum as a single context window (which would falsely enter long-context
    // tiers) and never apply live wall-clock peak/off-peak to multi-day totals.
    const costUsdExact = estimateCostUsd(
      modelName,
      {
        input: tokens.input,
        cacheRead: tokens.cacheRead,
        cacheWrite: tokens.cacheWrite,
        output: tokens.output,
        reasoning: tokens.reasoning,
        reasoningSeparate: true,
      },
      {
        timestampMs: undefined,
        nonTimestamped: true,
        contextTokens: 0,
        pricingRegistry: pricingOptions.pricingRegistry || pricingOptions.registry,
        holidayMap: pricingOptions.holidayMap,
      },
    );
    const costUsd = roundCost(costUsdExact);
    const callsRaw = firstDefined(entry.calls, entry.requests, entry.prompts, entry.steps, entry.count);
    const calls = callsRaw === undefined ? 1 : nonNeg(callsRaw);
    if (tokens.totalTokens === 0 && tokens.netTokens === 0) continue;
    records.push({
      ts: nowMs,
      platform: 'opc',
      tier: cls.tier,
      providerID: String(providerRaw).trim().toLowerCase(),
      model: modelName,
      projectKey: makeProjectKey('', UNKNOWN_PROJECT),
      projectName: UNKNOWN_PROJECT,
      sessionId: 'cli-stats',
      isRangeAggregate: true,
      costApprox: true,
      scalarTokensOnly,
      input: tokens.input,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      output: tokens.output,
      reasoning: tokens.reasoning,
      billableOutput: tokens.output + tokens.reasoning,
      totalTokens: tokens.totalTokens,
      netTokens: tokens.netTokens,
      costUsd,
      costUsdExact,
      calls,
    });
  }
  return { records, unidentifiedProviderCount };
}

export async function collectOpenCodeTokenAnalytics({
  openCodeDbPath,
  execImpl,
  range,
  nowMs,
  pricingRegistry,
  registry,
  holidayMap,
} = {}) {
  const rangeNorm = normalizeTokenRange(range);
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const dbPath = openCodeDbPath || DEFAULT_OPENCODE_DB_PATH;
  const pricingOptions = {
    pricingRegistry: pricingRegistry || registry || null,
    holidayMap,
  };

  let sqliteFailureReason = null;
  if (dbPath && fs.existsSync(dbPath)) {
    const DatabaseSyncCtor = await loadDatabaseSync();
    if (!DatabaseSyncCtor) {
      sqliteFailureReason = 'sqlite_unsupported';
    } else {
      try {
        const records = readOpenCodeSqliteRecords(DatabaseSyncCtor, dbPath, pricingOptions);
        return {
          available: true,
          source: 'sqlite',
          reason: null,
          message: null,
          records,
        };
      } catch (err) {
        sqliteFailureReason = sanitizeErrorReason(
          err?.code === 'ERR_SQLITE_ERROR' || /sqlite|database/i.test(String(err?.message || ''))
            ? 'sqlite_read_failed'
            : String(err?.message || ''),
          /schema_unavailable/.test(String(err?.message || '')) ? 'schema_unavailable' : 'sqlite_read_failed',
        );
      }
    }
  } else {
    sqliteFailureReason = 'db_missing';
  }

  try {
    const runner = typeof execImpl === 'function' ? execImpl : defaultExecImpl;
    const args = ['stats', '--days', String(rangeToCliDays(rangeNorm)), '--models', '--json'];
    const raw = await Promise.resolve().then(() => runner(args, CLI_TIMEOUT_MS));
    const { records, unidentifiedProviderCount } = parseCliOpenCodeRecords(raw, now, pricingOptions);
    const keptRecords = records;
    if (keptRecords.length === 0 && unidentifiedProviderCount > 0) {
      return {
        available: false,
        source: 'unavailable',
        reason: 'cli_provider_missing',
        message: 'OpenCode CLI 输出缺少 providerID，无法安全归类 OpenCode Go / OpenCode Zen。',
        records: [],
      };
    }
    return {
      available: true,
      source: 'cli',
      reason: sqliteFailureReason,
      message: null,
      records: keptRecords,
    };
  } catch (err) {
    const reason = sanitizeErrorReason(
      String(err?.message || err?.name || ''),
      sanitizeErrorReason(sqliteFailureReason, 'cli_unavailable'),
    );
    return {
      available: false,
      source: 'unavailable',
      reason,
      message: 'OpenCode 统计暂不可用（SQLite 与 CLI 均无法读取）。',
      records: [],
    };
  }
}

/* ------------------------------------------------------------------ */
/* AGY hosted token analytics probe                                    */
/* ------------------------------------------------------------------ */

function emptyAgyAnalytics(ctx) {
  return {
    kpi: zeroKpi(),
    heatmap: finalizeHeatmapGrid(createHeatmapGrid(ctx, ALL_PLATFORM_KEYS)),
    daily: [],
    pools: [],
    models: [],
    scenarios: [],
    projects: [],
    topConversations: [],
  };
}

function buildAgyUnavailable(reason, ctx) {
  return {
    available: false,
    source: 'unavailable',
    reason: sanitizeErrorReason(reason, 'unavailable'),
    message: 'Antigravity 托管统计暂不可用，当前展示 Codex 与 OpenCode 数据。',
    ...emptyAgyAnalytics(ctx),
  };
}

function extractAgyHeatmapDays(rawHeatmap) {
  if (Array.isArray(rawHeatmap)) return rawHeatmap;
  if (rawHeatmap && typeof rawHeatmap === 'object') {
    if (Array.isArray(rawHeatmap.days)) return rawHeatmap.days;
    if (Array.isArray(rawHeatmap.items)) return rawHeatmap.items;
    // Object map keyed by date: { '2026-12-15': {...}, ... }
    return Object.entries(rawHeatmap)
      .filter(([, value]) => value && typeof value === 'object')
      .map(([date, value]) => ({ date, ...value }));
  }
  return [];
}

function normalizeAgyDayDate(entry) {
  const raw = firstDefined(entry?.date, entry?.day, entry?.key);
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    return raw.trim();
  }
  if (raw !== undefined && raw !== null && raw !== '') {
    return toGmt8DateKey(raw);
  }
  return '';
}

function normalizeAgyDayMetrics(entry) {
  const tokensObj =
    entry && entry.tokens && typeof entry.tokens === 'object' ? entry.tokens : {};
  const input = nonNeg(firstDefined(entry?.input, entry?.inputTokens, tokensObj.input, 0));
  const cacheRead = nonNeg(firstDefined(entry?.cacheRead, entry?.cacheReadTokens, tokensObj.cacheRead, 0));
  const output = nonNeg(firstDefined(entry?.output, entry?.outputTokens, tokensObj.output, 0));
  const thinking = nonNeg(firstDefined(entry?.thinking, entry?.thinkingTokens, entry?.reasoning, 0));
  const totalTokens = nonNeg(
    firstDefined(
      entry?.totalTokens,
      entry?.total_tokens,
      entry?.total,
      entry?.value,
      tokensObj.total,
    ),
  );
  const netTokens = nonNeg(
    firstDefined(
      entry?.netTokens,
      entry?.net_tokens,
      entry?.net,
      entry?.billableTokens,
      entry?.billable,
      entry?.activeTokens,
      tokensObj.net,
    ),
  );
  const explicitWeighted = firstDefined(entry?.weighted, entry?.weightedTokens, tokensObj.weighted);
  const weighted =
    explicitWeighted !== undefined && Number.isFinite(Number(explicitWeighted))
      ? Math.round(nonNeg(explicitWeighted))
      : calcWeightedTokens({ input, cacheRead, billableOutput: output });
  const calls = nonNeg(firstDefined(entry?.calls, entry?.requests, entry?.count, entry?.prompts, 0));
  const costUsd = roundCost(nonNeg(firstDefined(entry?.costUsd, entry?.cost_usd, entry?.cost, 0)));
  const topProject = typeof entry?.topProject === 'string' ? entry.topProject.trim() : '';
  return { input, cacheRead, output, thinking, weighted, totalTokens, netTokens, calls, costUsd, topProject };
}

function mapAgyHeatmap(rawHeatmap, ctx) {
  const grid = createHeatmapGrid(ctx, ALL_PLATFORM_KEYS);
  const byDate = new Map(grid.days.map((day) => [day.date, day]));
  const daily = [];
  for (const entry of extractAgyHeatmapDays(rawHeatmap)) {
    if (!entry || typeof entry !== 'object') continue;
    const dateKey = normalizeAgyDayDate(entry);
    if (!dateKey) continue;
    const metrics = normalizeAgyDayMetrics(entry);
    if (metrics.calls > 0 || metrics.totalTokens > 0 || metrics.weighted > 0 || metrics.netTokens > 0) {
      daily.push({ date: dateKey, ...metrics });
    }
    const day = byDate.get(dateKey);
    if (!day) continue;
    day.weighted += metrics.weighted;
    day.total += metrics.totalTokens;
    day.billable += metrics.netTokens;
    day.totalTokens += metrics.totalTokens;
    day.netTokens += metrics.netTokens;
    day.input += metrics.input;
    day.cacheRead += metrics.cacheRead;
    day.output += metrics.output;
    day.thinking += metrics.thinking;
    day.calls += metrics.calls;
    day.costUsd += metrics.costUsd;
    if (metrics.topProject && day._projTotals) {
      day._projTotals.set(
        metrics.topProject,
        (day._projTotals.get(metrics.topProject) || 0) + (metrics.weighted || metrics.totalTokens || 1),
      );
    }
    day.byPlatform.agy.weighted += metrics.weighted;
    day.byPlatform.agy.totalTokens += metrics.totalTokens;
    day.byPlatform.agy.netTokens += metrics.netTokens;
    day.byPlatform.agy.calls += metrics.calls;
  }
  return { heatmap: finalizeHeatmapGrid(grid), daily };
}

function finalizeHeatmapGrid(grid) {
  for (const day of grid.days) {
    if (day._projTotals instanceof Map) {
      let bestName = '';
      let bestVal = -1;
      for (const [name, val] of day._projTotals.entries()) {
        if (val > bestVal) {
          bestVal = val;
          bestName = name;
        }
      }
      day.topProject = bestName;
      delete day._projTotals;
    }
    day.costUsd = roundCost(day.costUsd);
  }
  return grid;
}

function normalizeAgyModelEntries(rawModels) {
  if (Array.isArray(rawModels)) return rawModels;
  if (rawModels && typeof rawModels === 'object') {
    return Object.entries(rawModels).map(([name, value]) =>
      value && typeof value === 'object' ? { name, ...value } : { name, totalTokens: value },
    );
  }
  return [];
}

function agyModelEntryName(item) {
  return (
    String(firstDefined(item.model, item.modelID, item.name, item.id, 'unknown')).trim() || 'unknown'
  );
}

function extractAgyRawModelNames(rawModels) {
  const names = new Set();
  for (const item of normalizeAgyModelEntries(rawModels)) {
    if (!item || typeof item !== 'object') continue;
    names.add(agyModelEntryName(item));
  }
  return Array.from(names);
}

function mapAgyModels(rawModels, activeRegistry) {
  const map = new Map();
  for (const item of normalizeAgyModelEntries(rawModels)) {
    if (!item || typeof item !== 'object') continue;
    const rawName = agyModelEntryName(item);
    const name = toDisplayModel(rawName, activeRegistry) || rawName;
    const rawPool = String(item.pool || '').trim();
    const pool = rawPool ? `AGY · ${rawPool}` : 'AGY';
    const kpi = normalizeAgyKpi(item);
    const key = `${name}\u0000${pool}`;
    let acc = map.get(key);
    if (!acc) {
      acc = { model: name, rawModel: rawName, pool, acc: createKpiAccum() };
      map.set(key, acc);
    }
    addKpiToAccum(acc.acc, kpi);
  }
  return Array.from(map.values())
    .map(({ model, rawModel, pool, acc }) => ({
      platform: 'agy',
      tier: 'agy',
      label: PLATFORM_LABELS.agy,
      pool,
      model,
      rawModel,
      ...finalizeKpi(acc),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);
}

function mapAgyScenarios(rawScenarios) {
  if (!Array.isArray(rawScenarios)) return [];
  return rawScenarios
    .filter((item) => item && typeof item === 'object' && item.scenario)
    .map((item) => ({
      scenario: String(item.scenario),
      ...normalizeAgyKpi(item),
    }));
}

function mapAgyPools(rawPools) {
  if (!Array.isArray(rawPools)) return [];
  return rawPools
    .filter((item) => item && typeof item === 'object' && item.pool)
    .map((item) => ({
      pool: `AGY · ${String(item.pool).trim()}`,
      rawPool: String(item.pool).trim(),
      platform: 'agy',
      label: `Antigravity · ${String(item.pool).trim()}`,
      ...normalizeAgyKpi(item),
    }));
}

function mapAgyConversations(rawConversations, activeRegistry) {
  if (!Array.isArray(rawConversations)) return [];
  return rawConversations
    .filter((c) => c && typeof c === 'object')
    .map((c) => {
      const kpi = normalizeAgyKpi(c);
      const subs = Array.isArray(c.subagents)
        ? c.subagents.map((sub) => ({
            id: sanitizeId(sub.id) || 'sub',
            title: redactTitleCredentials(String(sub.title || 'Subagent')).slice(0, 80),
            project: safeProjectName(sub.project),
            platform: 'agy',
            pool: 'AGY',
            topModel: toDisplayModel(String(sub.topModel || ''), activeRegistry),
            lastTs: Number(sub.lastTs) || 0,
            isSubagent: true,
            ...normalizeAgyKpi(sub),
          }))
        : [];
      const totalWithSubagents = nonNeg(c.totalWithSubagents) || kpi.total + subs.reduce((s, x) => s + x.total, 0);
      const weightedWithSubagents = nonNeg(c.weightedWithSubagents) || kpi.weighted + subs.reduce((s, x) => s + x.weighted, 0);
      const billableWithSubagents = nonNeg(c.billableWithSubagents) || kpi.billable + subs.reduce((s, x) => s + x.billable, 0);
      const callsWithSubagents = nonNeg(c.callsWithSubagents) || kpi.calls + subs.reduce((s, x) => s + x.calls, 0);
      const costWithSubagents = roundCost(nonNeg(c.costWithSubagents) || kpi.costUsd + subs.reduce((s, x) => s + x.costUsd, 0));
      const projectName = safeProjectName(c.project);
      const rawKeySource = firstDefined(c.path, c.directory, c.cwd, c.key, c.projectKey, c.rawKey);
      const projectKey =
        rawKeySource && String(rawKeySource).trim() !== '__none__'
          ? makeProjectKey(rawKeySource, projectName)
          : makeProjectKey('', projectName);
      const parentId = sanitizeId(c.parentId || c.parent_id);
      return {
        id: sanitizeId(c.id) || 'agy-conv',
        title: redactTitleCredentials(String(c.title || 'Antigravity 会话')).slice(0, 80),
        project: projectName,
        projectKey,
        ...(parentId ? { parentId } : {}),
        platform: 'agy',
        pool: 'AGY',
        container: String(c.container || ''),
        topModel: toDisplayModel(String(c.topModel || ''), activeRegistry),
        lastTs: Number(c.lastTs) || 0,
        isSubagent: Boolean(c.isSubagent),
        ...kpi,
        totalWithSubagents,
        weightedWithSubagents,
        billableWithSubagents,
        callsWithSubagents,
        costWithSubagents,
        subagents: subs,
      };
    });
}

const agyProjectKeys = new WeakMap();
const agyModelAliases = new WeakMap();
const agyFullCatalogSeeded = new WeakMap();
const AGY_FULL_CATALOG_TTL_MS = 5 * 60 * 1000;

function getAgyModelAliases(embedManager) {
  if (!embedManager || (typeof embedManager !== 'object' && typeof embedManager !== 'function')) {
    return null;
  }
  let rawSet = agyModelAliases.get(embedManager);
  if (!rawSet) {
    rawSet = new Set();
    agyModelAliases.set(embedManager, rawSet);
  }
  return rawSet;
}

function registerAgyModelAliases(rawSet, rawModelNames) {
  if (!rawSet) return;
  for (const rawName of rawModelNames) {
    if (!rawName) continue;
    rawSet.add(String(rawName));
  }
}

function resolveAgyRawModelNames(rawSet, requestedModel, activeRegistry) {
  if (!rawSet || !requestedModel) return [];
  const req = String(requestedModel);
  const reqDisplay = toDisplayModel(req, activeRegistry) || req;
  const reqBase = stripModelEffortLabel(reqDisplay);
  // Only widen an effort-less base-model query (e.g. "Gemini 4 Neon" or
  // "Orchestrator (Neon)") to every raw effort variant. Explicit effort
  // queries such as "Gemini Neon (High)" stay exact.
  const widenToEffortVariants = reqDisplay === reqBase;
  const matched = new Set();
  for (const rawName of rawSet) {
    const displayName = toDisplayModel(rawName, activeRegistry) || rawName;
    if (rawName === req || displayName === req || displayName === reqDisplay) {
      matched.add(rawName);
      continue;
    }
    if (widenToEffortVariants && stripModelEffortLabel(displayName) === reqBase) {
      matched.add(rawName);
    }
  }
  return Array.from(matched);
}

function hasAgyModelAlias(rawSet, requestedModel, activeRegistry) {
  return resolveAgyRawModelNames(rawSet, requestedModel, activeRegistry).length > 0;
}

function mapAgyProjects(rawProjects, upstreamKeys) {
  const map = new Map();
  let entries = [];
  if (Array.isArray(rawProjects)) entries = rawProjects;
  else if (rawProjects && typeof rawProjects === 'object') {
    entries = Object.entries(rawProjects).map(([name, value]) =>
      value && typeof value === 'object' ? { name, ...value } : { name, totalTokens: value },
    );
  }
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rawName = firstDefined(
      item.projectName,
      item.project,
      item.name,
      item.path,
      item.directory,
      item.cwd,
    );
    const projectName = safeProjectName(rawName);
    const upstreamKey = firstDefined(item.key, item.projectKey, item.rawKey, item.directory, item.path, rawName);
    const rawKeySource = firstDefined(item.path, item.directory, item.cwd, item.key, item.projectKey, item.rawKey);
    const projectKey =
      rawKeySource && String(rawKeySource).trim() !== '__none__'
        ? makeProjectKey(rawKeySource, projectName)
        : makeProjectKey('', projectName);
    if (upstreamKey !== undefined) upstreamKeys.set(projectKey, String(upstreamKey));
    const kpi = normalizeAgyKpi(item);
    let entry = map.get(projectKey);
    if (!entry) {
      entry = { projectKey, projectName, conversations: nonNeg(item.conversations), acc: createKpiAccum() };
      map.set(projectKey, entry);
    } else {
      entry.conversations += nonNeg(item.conversations);
    }
    addKpiToAccum(entry.acc, kpi);
  }
  return Array.from(map.values())
    .map(({ projectKey, projectName, conversations, acc }) => ({
      projectKey,
      projectName,
      conversations,
      ...finalizeKpi(acc),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);
}

function addModelTokenWeight(modelWeights, model, weight) {
  const name = String(model || '').trim();
  if (!name) return;
  modelWeights.set(name, (modelWeights.get(name) || 0) + nonNeg(weight));
}

function pickTopModelByWeight(modelWeights, fallback = '') {
  let best = String(fallback || '');
  let bestWeight = -1;
  for (const [model, weight] of modelWeights.entries()) {
    if (weight > bestWeight) {
      bestWeight = weight;
      best = model;
    }
  }
  return best;
}

function mergeModelTokenWeights(target, source) {
  if (!source) return;
  for (const [model, weight] of source.entries()) {
    target.set(model, (target.get(model) || 0) + nonNeg(weight));
  }
}

function mergeAgyProbeResults(results, ctx, queriedRawNames = []) {
  const list = Array.isArray(results) ? results.filter(Boolean) : [];
  if (list.length === 0) return buildAgyUnavailable('unavailable', ctx);
  const failed = list.find((r) => !r.available);
  if (failed) return failed;
  const usable = list;
  if (usable.length === 1) return usable[0];

  const kpiAcc = createKpiAccum();
  let maxConversations = 0;
  let maxSubagentConversations = 0;
  let projectCount = 0;
  let activeDays = 0;
  let streakDays = 0;
  for (const r of usable) {
    addKpiToAccum(kpiAcc, normalizeAgyKpi(r.kpi || {}));
    const k = r.kpi || {};
    maxConversations = Math.max(maxConversations, nonNeg(k.conversations));
    maxSubagentConversations = Math.max(maxSubagentConversations, nonNeg(k.subagentConversations));
    projectCount = Math.max(projectCount, nonNeg(k.projectCount));
    activeDays = Math.max(activeDays, nonNeg(k.activeDays));
    streakDays = Math.max(streakDays, nonNeg(k.streakDays));
  }

  const baseHeatmapSrc = usable[0].heatmap;
  const baseHeatmap = {
    weeks: baseHeatmapSrc?.weeks ?? HEATMAP_WEEKS,
    days: Array.isArray(baseHeatmapSrc?.days)
      ? baseHeatmapSrc.days.map((d) => ({
          ...d,
          _topWeight: d.topProject ? (nonNeg(d.weighted) || nonNeg(d.totalTokens) || 1) : -1,
          byPlatform: Object.fromEntries(
            Object.entries(d.byPlatform || {}).map(([k, v]) => [k, { ...v }]),
          ),
        }))
      : mapAgyHeatmap([], ctx).heatmap.days.map((d) => ({ ...d, _topWeight: -1 })),
  };
  const dayByDate = new Map(baseHeatmap.days.map((d) => [d.date, d]));
  const heatmapTotals = [
    'weighted',
    'total',
    'billable',
    'totalTokens',
    'netTokens',
    'input',
    'cacheRead',
    'cacheWrite',
    'output',
    'thinking',
    'calls',
    'costUsd',
  ];
  for (const r of usable.slice(1)) {
    for (const day of r?.heatmap?.days || []) {
      const target = dayByDate.get(day.date);
      if (!target) continue;
      const dayWeight = nonNeg(day.weighted) || nonNeg(day.totalTokens) || 1;
      for (const field of heatmapTotals) target[field] = nonNeg(target[field]) + nonNeg(day[field]);
      if (day.topProject && dayWeight > (target._topWeight ?? -1)) {
        target.topProject = day.topProject;
        target._topWeight = dayWeight;
      }
      for (const [key, bucket] of Object.entries(day.byPlatform || {})) {
        if (!target.byPlatform[key]) target.byPlatform[key] = makePlatformBucket();
        target.byPlatform[key].weighted += nonNeg(bucket.weighted);
        target.byPlatform[key].totalTokens += nonNeg(bucket.totalTokens);
        target.byPlatform[key].netTokens += nonNeg(bucket.netTokens);
        target.byPlatform[key].calls += nonNeg(bucket.calls);
      }
    }
  }
  baseHeatmap.days = baseHeatmap.days.map(({ _topWeight, ...day }) => ({
    ...day,
    costUsd: roundCost(nonNeg(day.costUsd)),
  }));

  const dailyMap = new Map();
  const dayFields = ['input', 'cacheRead', 'output', 'thinking', 'weighted', 'totalTokens', 'netTokens', 'calls', 'costUsd'];
  for (const r of usable) {
    for (const day of Array.isArray(r.daily) ? r.daily : []) {
      const date = String(day?.date || '');
      if (!date) continue;
      let acc = dailyMap.get(date);
      if (!acc) {
        acc = {
          date,
          input: 0,
          cacheRead: 0,
          output: 0,
          thinking: 0,
          weighted: 0,
          totalTokens: 0,
          netTokens: 0,
          calls: 0,
          costUsd: 0,
          topProject: '',
          _topWeight: -1,
        };
        dailyMap.set(date, acc);
      }
      for (const field of dayFields) acc[field] += nonNeg(day[field]);
      const w = nonNeg(day.weighted) || nonNeg(day.totalTokens) || 1;
      if (day.topProject && w > acc._topWeight) {
        acc.topProject = day.topProject;
        acc._topWeight = w;
      }
    }
  }
  const daily = Array.from(dailyMap.values())
    .map(({ _topWeight, ...day }) => ({ ...day, costUsd: roundCost(day.costUsd) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  // Real upstream chuanban-token-analytics returns UNFILTERED `models` and `pools`
  // on every response regardless of `model` filter. Detect whether responses carry
  // overlapping raw model catalogs or overlapping pool catalogs independently so we
  // NEVER double-count unfiltered models/pools (even when filtered `models` is empty).
  const firstRawModels = new Set(Array.isArray(usable[0].rawModelNames) ? usable[0].rawModelNames : []);
  const queriedList = Array.isArray(queriedRawNames) ? queriedRawNames.filter(Boolean) : [];
  const upstreamReturnedUnfilteredCatalog =
    (queriedList.length >= 2 && queriedList.every((raw) => firstRawModels.has(raw))) ||
    usable.slice(1).some((r) =>
      Array.isArray(r.rawModelNames) && r.rawModelNames.some((raw) => firstRawModels.has(raw)),
    );

  const getPoolKeys = (poolsList) => {
    const keys = new Set();
    for (const p of Array.isArray(poolsList) ? poolsList : []) {
      if (!p || typeof p !== 'object' || !p.pool) continue;
      keys.add(`${String(p.platform || 'agy')}\u0000${String(p.pool)}`);
    }
    return keys;
  };
  const firstNonEmptyPoolsIdx = usable.findIndex(
    (r) => Array.isArray(r.pools) && r.pools.length > 0,
  );
  const firstPoolKeys =
    firstNonEmptyPoolsIdx >= 0 ? getPoolKeys(usable[firstNonEmptyPoolsIdx].pools) : new Set();
  let poolsOverlapAcrossResponses = false;
  if (firstPoolKeys.size > 0 && usable.length >= 2) {
    for (let i = 0; i < usable.length; i += 1) {
      if (i === firstNonEmptyPoolsIdx) continue;
      const keys = getPoolKeys(usable[i].pools);
      if (keys.size === 0) continue;
      for (const key of keys) {
        if (firstPoolKeys.has(key)) {
          poolsOverlapAcrossResponses = true;
          break;
        }
      }
      if (poolsOverlapAcrossResponses) break;
    }
  }
  const upstreamReturnedUnfilteredPools =
    upstreamReturnedUnfilteredCatalog || (usable.length >= 2 && poolsOverlapAcrossResponses);

  let models;
  if (upstreamReturnedUnfilteredCatalog) {
    models = Array.isArray(usable[0].models) ? usable[0].models : [];
  } else {
    const modelMap = new Map();
    for (const r of usable) {
      for (const m of r.models || []) {
        if (!m || typeof m !== 'object') continue;
        const platform = String(m.platform || 'agy');
        const tier = String(m.tier || 'agy');
        const pool = String(m.pool || 'AGY');
        const modelName = String(m.model || 'unknown');
        const key = `${platform}\u0000${tier}\u0000${pool}\u0000${modelName}`;
        let entry = modelMap.get(key);
        if (!entry) {
          entry = {
            platform,
            tier,
            label: m.label || PLATFORM_LABELS[tier] || PLATFORM_LABELS[platform] || platform,
            pool,
            model: modelName,
            ...(m.rawModel ? { rawModel: m.rawModel } : {}),
            acc: createKpiAccum(),
          };
          modelMap.set(key, entry);
        }
        addKpiToAccum(entry.acc, normalizeAgyKpi(m));
      }
    }
    models = Array.from(modelMap.values())
      .map(({ acc, ...meta }) => ({ ...meta, ...finalizeKpi(acc) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);
  }

  let pools;
  if (upstreamReturnedUnfilteredPools) {
    const firstNonEmpty = usable.find((r) => Array.isArray(r.pools) && r.pools.length > 0);
    pools = Array.isArray(firstNonEmpty?.pools) ? firstNonEmpty.pools : [];
  } else {
    const poolMap = new Map();
    for (const r of usable) {
      for (const p of r.pools || []) {
        if (!p || typeof p !== 'object' || !p.pool) continue;
        const poolName = String(p.pool);
        const platform = String(p.platform || 'agy');
        const key = `${platform}\u0000${poolName}`;
        let entry = poolMap.get(key);
        if (!entry) {
          entry = {
            pool: poolName,
            ...(p.rawPool !== undefined ? { rawPool: p.rawPool } : {}),
            platform,
            label: p.label || poolName,
            acc: createKpiAccum(),
          };
          poolMap.set(key, entry);
        }
        addKpiToAccum(entry.acc, normalizeAgyKpi(p));
      }
    }
    pools = Array.from(poolMap.values())
      .map(({ acc, ...meta }) => ({ ...meta, ...finalizeKpi(acc) }))
      .sort((a, b) => b.weighted - a.weighted || b.total - a.total);
  }

  const scenarioMap = new Map();
  for (const r of usable) {
    for (const item of r.scenarios || []) {
      if (!item || typeof item !== 'object' || !item.scenario) continue;
      const key = String(item.scenario);
      let entry = scenarioMap.get(key);
      if (!entry) {
        entry = { scenario: key, acc: createKpiAccum() };
        scenarioMap.set(key, entry);
      }
      addKpiToAccum(entry.acc, normalizeAgyKpi(item));
    }
  }
  const scenarios = Array.from(scenarioMap.values()).map(({ scenario, acc }) => ({
    scenario,
    ...finalizeKpi(acc),
  }));

  const convMap = new Map();
  const subParentById = new Map();
  for (const r of usable) {
    for (const c of r.topConversations || []) {
      if (!c || typeof c !== 'object') continue;
      const platform = String(c.platform || 'agy');
      const id = sanitizeId(c.id) || 'agy-conv';
      const key = `${platform}:${id}`;
      let entry = convMap.get(key);
      if (!entry) {
        const { subagents: _subs, ...base } = c;
        entry = {
          key,
          id,
          platform,
          base,
          acc: createKpiAccum(),
          subs: new Map(),
          modelWeights: new Map(),
          lastTs: Number(c.lastTs) || 0,
        };
        convMap.set(key, entry);
      }
      if ((Number(c.lastTs) || 0) > entry.lastTs) entry.lastTs = Number(c.lastTs) || 0;
      if (!entry.base.topModel && c.topModel) entry.base.topModel = c.topModel;
      if (c.topModel) {
        const convWeight =
          nonNeg(c.totalTokens) || nonNeg(c.weighted) || nonNeg(c.calls) || 1;
        addModelTokenWeight(entry.modelWeights, c.topModel, convWeight);
      }
      addKpiToAccum(entry.acc, normalizeAgyKpi(c));
      for (const sub of Array.isArray(c.subagents) ? c.subagents : []) {
        if (!sub || typeof sub !== 'object') continue;
        const subId = sanitizeId(sub.id) || 'sub';
        subParentById.set(`${platform}:${subId}`, key);
        let subEntry = entry.subs.get(subId);
        if (!subEntry) {
          subEntry = {
            base: { ...sub },
            acc: createKpiAccum(),
            modelWeights: new Map(),
          };
          entry.subs.set(subId, subEntry);
        }
        if (sub.topModel) {
          const subWeight =
            nonNeg(sub.totalTokens) || nonNeg(sub.weighted) || nonNeg(sub.calls) || 1;
          addModelTokenWeight(subEntry.modelWeights, sub.topModel, subWeight);
        }
        addKpiToAccum(subEntry.acc, normalizeAgyKpi(sub));
      }
    }
  }
  // Re-attach any orphaned subagent root back under its parent if another alias returned the parent.
  for (const [key, entry] of Array.from(convMap.entries())) {
    const parentKey =
      subParentById.get(key) ||
      (entry.base?.parentId ? `${entry.platform}:${sanitizeId(entry.base.parentId)}` : null);
    if (parentKey && parentKey !== key && convMap.has(parentKey)) {
      const parent = convMap.get(parentKey);
      let subEntry = parent.subs.get(entry.id);
      if (!subEntry) {
        subEntry = {
          base: { ...entry.base, isSubagent: true },
          acc: createKpiAccum(),
          modelWeights: new Map(),
        };
        parent.subs.set(entry.id, subEntry);
      }
      mergeModelTokenWeights(subEntry.modelWeights, entry.modelWeights);
      addKpiToAccum(subEntry.acc, finalizeKpi(entry.acc));
      convMap.delete(key);
    }
  }
  const uniqueSubIds = new Set();
  const uniqueProjConvs = new Map();
  for (const entry of convMap.values()) {
    const pk = String(entry.base?.projectKey || '');
    if (pk) {
      if (!uniqueProjConvs.has(pk)) uniqueProjConvs.set(pk, new Set());
      uniqueProjConvs.get(pk).add(entry.key);
    }
    for (const subId of entry.subs.keys()) uniqueSubIds.add(`${entry.platform}:${subId}`);
  }

  const projectMap = new Map();
  for (const r of usable) {
    for (const p of r.projects || []) {
      if (!p || typeof p !== 'object') continue;
      const projectKey = String(p.projectKey || p.key || '');
      const projectName = String(p.projectName || p.name || '');
      const key = `${projectKey}\u0000${projectName}`;
      let entry = projectMap.get(key);
      if (!entry) {
        entry = { projectKey, projectName, conversations: 0, acc: createKpiAccum() };
        projectMap.set(key, entry);
      }
      // Take max across aliases rather than summing overlapping shared conversations.
      entry.conversations = Math.max(entry.conversations, nonNeg(p.conversations));
      addKpiToAccum(entry.acc, normalizeAgyKpi(p));
    }
  }
  const projects = Array.from(projectMap.values())
    .map(({ projectKey, projectName, conversations: convCount, acc }) => {
      const observedUnique = uniqueProjConvs.get(projectKey)?.size || 0;
      return {
        projectKey,
        projectName,
        conversations: Math.max(convCount, observedUnique),
        ...finalizeKpi(acc),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);

  const topConversations = Array.from(convMap.values())
    .map(({ base, acc, subs, lastTs, modelWeights }) => {
      const kpiVal = finalizeKpi(acc);
      const subagents = Array.from(subs.values()).map(({ base: subBase, acc: subAcc, modelWeights: subWeights }) => ({
        ...subBase,
        topModel: pickTopModelByWeight(subWeights, subBase.topModel),
        ...finalizeKpi(subAcc),
      }));
      return {
        ...base,
        topModel: pickTopModelByWeight(modelWeights, base.topModel),
        lastTs,
        ...kpiVal,
        totalWithSubagents: kpiVal.total + subagents.reduce((s, x) => s + x.total, 0),
        weightedWithSubagents: kpiVal.weighted + subagents.reduce((s, x) => s + x.weighted, 0),
        billableWithSubagents: kpiVal.billable + subagents.reduce((s, x) => s + x.billable, 0),
        callsWithSubagents: kpiVal.calls + subagents.reduce((s, x) => s + x.calls, 0),
        costWithSubagents: roundCost(
          kpiVal.costUsd + subagents.reduce((s, x) => s + x.costUsd, 0),
        ),
        subagents,
      };
    })
    .sort(
      (a, b) =>
        b.weightedWithSubagents - a.weightedWithSubagents ||
        b.totalWithSubagents - a.totalWithSubagents,
    );

  const kpi = {
    ...finalizeKpi(kpiAcc),
    conversations: Math.max(maxConversations, convMap.size),
    subagentConversations: Math.max(maxSubagentConversations, uniqueSubIds.size),
    projectCount: Math.max(projectCount, projects.length),
    activeDays,
    streakDays,
  };

  const mergedRawNames = Array.from(
    new Set(usable.flatMap((r) => (Array.isArray(r.rawModelNames) ? r.rawModelNames : []))),
  );

  return {
    available: true,
    source: 'proxy',
    reason: null,
    message: null,
    rawModelNames: mergedRawNames,
    kpi,
    heatmap: baseHeatmap,
    daily,
    pools,
    models,
    scenarios,
    projects,
    topConversations,
  };
}

export async function probeAgyTokenAnalytics({
  embedManager,
  range,
  dates = [],
  pool = '',
  model = '',
  project = '',
  force,
  nowMs,
  pricingRegistry,
  skipModelAlias = false,
} = {}) {
  const ctx = buildRangeContext(range, nowMs, dates);
  const rangeNorm = ctx.range;
  const activeRegistry = pricingRegistry || getDefaultPricingRegistry();

  let tokenStatus = null;
  if (embedManager && typeof embedManager.getStatus === 'function') {
    try {
      tokenStatus = embedManager.getStatus()?.token || null;
    } catch {
      return buildAgyUnavailable('proxy_error', ctx);
    }
  }

  if (
    !embedManager ||
    typeof embedManager.proxyApi !== 'function' ||
    tokenStatus?.installed === false
  ) {
    const reason =
      tokenStatus?.installed === false
        ? sanitizeErrorReason(tokenStatus.unavailableReason, 'plugin_not_installed')
        : 'proxy_unavailable';
    return buildAgyUnavailable(reason, ctx);
  }

  const aliases = getAgyModelAliases(embedManager);
  const requestedModelFilter = String(model || '').trim();
  let rawModelFilter = requestedModelFilter;
  if (requestedModelFilter && !skipModelAlias) {
    const requestedDisplay = toDisplayModel(requestedModelFilter, activeRegistry) || requestedModelFilter;
    const requestedBase = stripModelEffortLabel(requestedDisplay);
    const isMergedEffortlessQuery = requestedDisplay === requestedBase;
    if (isMergedEffortlessQuery && rangeNorm !== 'all') {
      const seeded = agyFullCatalogSeeded.get(embedManager);
      const seededFresh =
        seeded && Number.isFinite(seeded.at) && ctx.now - seeded.at < AGY_FULL_CATALOG_TTL_MS;
      if (force || !seededFresh) {
        // The 26-week heatmap spans far beyond a bounded range (e.g. 30d), so an
        // effort-less merged-model query must seed aliases from the full `all`
        // catalog once to discover every historical effort variant.
        const fullCatalog = await probeAgyTokenAnalytics({
          embedManager,
          range: 'all',
          dates: [],
          pool: '',
          model: '',
          project: '',
          force,
          nowMs: ctx.now,
          pricingRegistry: activeRegistry,
          skipModelAlias: true,
        });
        if (!fullCatalog.available) return fullCatalog;
        if (embedManager && (typeof embedManager === 'object' || typeof embedManager === 'function')) {
          agyFullCatalogSeeded.set(embedManager, { at: ctx.now });
        }
      }
    }
    if (!hasAgyModelAlias(aliases, requestedModelFilter, activeRegistry)) {
      const catalog = await probeAgyTokenAnalytics({
        embedManager,
        range: rangeNorm,
        dates: ctx.selectedDates,
        pool,
        model: '',
        project: '',
        force,
        nowMs: ctx.now,
        pricingRegistry: activeRegistry,
        skipModelAlias: true,
      });
      if (!catalog.available) return catalog;
    }
    const matchedRawNames = resolveAgyRawModelNames(aliases, requestedModelFilter, activeRegistry);
    if (matchedRawNames.length === 0) {
      return {
        available: true,
        source: 'proxy',
        reason: null,
        message: null,
        ...emptyAgyAnalytics(ctx),
      };
    }
    const fetchRawNames = async (names) =>
      Promise.all(
        names.map((rawName) =>
          probeAgyTokenAnalytics({
            embedManager,
            range: rangeNorm,
            dates: ctx.selectedDates,
            pool,
            model: rawName,
            project,
            force,
            nowMs: ctx.now,
            pricingRegistry: activeRegistry,
            skipModelAlias: true,
          }),
        ),
      );
    const queriedSet = new Set(matchedRawNames);
    const results = await fetchRawNames(matchedRawNames);
    // Expanding range while a model is selected may expose previously unseen historical
    // raw aliases in the unfiltered `models` list; fetch any newly discovered ones immediately.
    const discoveredAfter = resolveAgyRawModelNames(aliases, requestedModelFilter, activeRegistry);
    const newlyDiscovered = discoveredAfter.filter((rawName) => !queriedSet.has(rawName));
    if (newlyDiscovered.length > 0 && results.every((r) => r && r.available)) {
      const extraResults = await fetchRawNames(newlyDiscovered);
      return mergeAgyProbeResults(
        [...results, ...extraResults],
        ctx,
        [...matchedRawNames, ...newlyDiscovered],
      );
    }
    return mergeAgyProbeResults(results, ctx, matchedRawNames);
  }

  const qs = new URLSearchParams();
  qs.set('scope', 'all');
  qs.set('range', rangeNorm);
  if (rangeNorm === 'all') qs.set('days', '0');
  if (ctx.selectedDates.length > 0) qs.set('dates', ctx.selectedDates.join(','));
  if (pool && String(pool).startsWith('AGY · ')) qs.set('pool', String(pool).slice(6));
  if (rawModelFilter) qs.set('model', rawModelFilter);
  let upstreamKeys = agyProjectKeys.get(embedManager);
  if (!upstreamKeys) {
    upstreamKeys = new Map();
    agyProjectKeys.set(embedManager, upstreamKeys);
  }
  const projectFilter = String(project || '').trim();
  if (/^dir:[a-f0-9]{8}$/.test(projectFilter) && !upstreamKeys.has(projectFilter)) {
    // Discover AGY's identifier using the same range and filters when the mapping is cold.
    const catalog = await probeAgyTokenAnalytics({
      embedManager,
      range: rangeNorm,
      dates: ctx.selectedDates,
      pool,
      model: rawModelFilter,
      force,
      nowMs: ctx.now,
      pricingRegistry: activeRegistry,
      skipModelAlias: true,
    });
    if (!catalog.available) return catalog;
    if (!upstreamKeys.has(projectFilter)) {
      return { available: true, source: 'proxy', reason: null, message: null, ...emptyAgyAnalytics(ctx) };
    }
  }
  if (projectFilter) qs.set('project', upstreamKeys.get(projectFilter) ?? projectFilter);
  if (force) qs.set('force', '1');
  const apiPath = `/api/analytics?${qs.toString()}`;

  let proxied;
  try {
    proxied = await embedManager.proxyApi('token', apiPath, { method: 'GET' });
  } catch {
    return buildAgyUnavailable('proxy_error', ctx);
  }

  let parsed = null;
  if (proxied && typeof proxied === 'object') {
    if (proxied.body !== undefined && proxied.body !== null) {
      const rawText = Buffer.isBuffer(proxied.body)
        ? proxied.body.toString('utf8')
        : String(proxied.body);
      parsed = parseJsonLoose(rawText);
    } else if (
      proxied.kpi ||
      proxied.heatmap ||
      proxied.models ||
      proxied.projects ||
      proxied.data
    ) {
      parsed = proxied;
    }
  }

  const status = Number(proxied?.status);
  const statusOk =
    proxied?.status === undefined ||
    (Number.isFinite(status) && status >= 200 && status < 300);

  if (!statusOk) {
    const reason = sanitizeErrorReason(
      parsed?.reason || parsed?.error || `http_${proxied?.status || 503}`,
      'upstream_error',
    );
    return buildAgyUnavailable(reason, ctx);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return buildAgyUnavailable('invalid_response', ctx);
  }
  if (
    parsed.available === false ||
    parsed.ok === false ||
    parsed.status === 'error' ||
    parsed.status === 'unavailable'
  ) {
    const reason = sanitizeErrorReason(parsed.reason || parsed.error || parsed.status || 'unavailable', 'unavailable');
    return buildAgyUnavailable(reason, ctx);
  }

  const root =
    parsed.data &&
    typeof parsed.data === 'object' &&
    !Array.isArray(parsed.data) &&
    !parsed.kpi &&
    !parsed.heatmap &&
    !parsed.models &&
    !parsed.projects
      ? parsed.data
      : parsed;

  const hasValidShape =
    Boolean(root.kpi && typeof root.kpi === 'object' && !Array.isArray(root.kpi)) ||
    Array.isArray(root.heatmap) ||
    Array.isArray(root.heatmapDays) ||
    Array.isArray(root.models) ||
    Array.isArray(root.projects) ||
    root.totalTokens !== undefined ||
    root.total_tokens !== undefined ||
    root.netTokens !== undefined;
  if (!hasValidShape) {
    return buildAgyUnavailable(
      sanitizeErrorReason(root.reason || root.error || 'invalid_response', 'invalid_response'),
      ctx,
    );
  }

  const rawModelNames = extractAgyRawModelNames(root.models);
  registerAgyModelAliases(aliases, rawModelNames);

  const kpiSource =
    root.kpi && typeof root.kpi === 'object'
      ? root.kpi
      : root.totalTokens !== undefined || root.total_tokens !== undefined || root.netTokens !== undefined
        ? root
        : {};
  const kpi = normalizeAgyKpi(kpiSource);
  const rawHeatmap = firstDefined(root.heatmap, root.heatmapDays);
  const { heatmap, daily } = mapAgyHeatmap(rawHeatmap, ctx);
  const models = mapAgyModels(root.models, activeRegistry);
  const pools = mapAgyPools(root.pools);
  const scenarios = mapAgyScenarios(root.scenarios);
  const projects = mapAgyProjects(root.projects, upstreamKeys);
  const topConversations = mapAgyConversations(root.topConversations, activeRegistry);

  return {
    available: true,
    source: 'proxy',
    reason: null,
    message: null,
    rawModelNames,
    kpi: {
      ...kpi,
      conversations: nonNeg(kpiSource.conversations),
      subagentConversations: nonNeg(kpiSource.subagentConversations),
      projectCount: nonNeg(kpiSource.projectCount),
      activeDays: nonNeg(kpiSource.activeDays),
      streakDays: nonNeg(kpiSource.streakDays),
    },
    heatmap,
    daily,
    pools,
    models,
    scenarios,
    projects,
    topConversations,
  };
}

/* ------------------------------------------------------------------ */
/* Hub aggregation                                                     */
/* ------------------------------------------------------------------ */

function filterRecordsByRange(records, ctx) {
  const out = [];
  const requiresSpecificDates = ctx.hasDateFilter || ctx.range === 'today';
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (record.isRangeAggregate && requiresSpecificDates) continue;
    if (ctx.inRangeDateKey(toGmt8DateKey(record.ts))) out.push(record);
  }
  return out;
}

function aggregateRecords(records) {
  const acc = createKpiAccum();
  for (const record of records) addRecordToAccum(acc, record);
  return finalizeKpi(acc);
}

function buildHeatmapFromRecords(records, ctx, keys, agyHeatmapDays) {
  const grid = createHeatmapGrid(ctx, keys);
  const byDate = new Map(grid.days.map((day) => [day.date, day]));
  const gridStartKey = grid.days[0]?.date || ctx.todayKey;
  const gridEndKey = ctx.todayKey;
  for (const record of records) {
    if (!record || record.isRangeAggregate) continue;
    const dateKey = toGmt8DateKey(record.ts);
    if (!dateKey || dateKey < gridStartKey || dateKey > gridEndKey) continue;
    const day = byDate.get(dateKey);
    if (!day) continue;
    const platformKeys = record.platform === 'opc' ? ['opc', record.tier] : [record.platform];
    const keptKeys = platformKeys.filter((key) => Object.prototype.hasOwnProperty.call(day.byPlatform, key));
    addRecordToHeatmapDay(day, record, keptKeys);
  }
  if (Array.isArray(agyHeatmapDays) && dayHasAgy(keys)) {
    for (const agyDay of agyHeatmapDays) {
      if (!agyDay || typeof agyDay !== 'object') continue;
      const day = byDate.get(agyDay.date);
      if (!day) continue;
      const weighted = nonNeg(agyDay.weighted);
      const totalTokens = nonNeg(agyDay.totalTokens);
      const netTokens = nonNeg(agyDay.netTokens);
      const input = nonNeg(agyDay.input);
      const cacheRead = nonNeg(agyDay.cacheRead);
      const cacheWrite = nonNeg(agyDay.cacheWrite);
      const output = nonNeg(agyDay.output);
      const thinking = nonNeg(agyDay.thinking);
      const calls = nonNeg(agyDay.calls);
      const costUsd = nonNeg(agyDay.costUsd);
      if (totalTokens === 0 && netTokens === 0 && calls === 0 && costUsd === 0 && weighted === 0) continue;
      day.weighted += weighted;
      day.total += totalTokens;
      day.billable += netTokens;
      day.totalTokens += totalTokens;
      day.netTokens += netTokens;
      day.input += input;
      day.cacheRead += cacheRead;
      day.cacheWrite += cacheWrite;
      day.output += output;
      day.thinking += thinking;
      day.calls += calls;
      day.costUsd += costUsd;
      if (agyDay.topProject && day._projTotals) {
        day._projTotals.set(
          agyDay.topProject,
          (day._projTotals.get(agyDay.topProject) || 0) + (weighted || totalTokens || 1),
        );
      }
      const agyBucket = agyDay.byPlatform?.agy || { weighted, totalTokens, netTokens, calls };
      day.byPlatform.agy.weighted += nonNeg(agyBucket.weighted);
      day.byPlatform.agy.totalTokens += nonNeg(agyBucket.totalTokens);
      day.byPlatform.agy.netTokens += nonNeg(agyBucket.netTokens);
      day.byPlatform.agy.calls += nonNeg(agyBucket.calls);
    }
  }
  return finalizeHeatmapGrid(grid);
}

function dayHasAgy(keys) {
  return keys.includes('agy');
}

function buildModelRanking(records, extraModels = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const activeRegistry = opts.pricingRegistry || opts.registry || getDefaultPricingRegistry();
  const normalizeModel = (rawModel, explicitEffort = '') => {
    const raw = String(rawModel || 'unknown');
    if (!opts.normalizeModelNames) return raw;
    const display = toDisplayModel(raw, activeRegistry) || raw;
    if (!opts.mergeEffort) return display;
    return stripModelEffortLabel(display, explicitEffort);
  };
  const map = new Map();
  const ensure = (platform, tier, model, rateModel) => {
    const key = `${platform}\u0000${tier}\u0000${model}`;
    let item = map.get(key);
    if (!item) {
      item = {
        platform,
        tier,
        label: PLATFORM_LABELS[tier] || PLATFORM_LABELS[platform] || platform,
        model,
        rateModel: String(rateModel || model || 'unknown'),
        acc: createKpiAccum(),
      };
      map.set(key, item);
    }
    return item.acc;
  };
  for (const record of records) {
    if (!record) continue;
    const acc = ensure(
      record.platform,
      record.tier,
      normalizeModel(record.model, record.effort),
      record.model,
    );
    addRecordToAccum(acc, record);
  }
  for (const entry of extraModels) {
    if (!entry || typeof entry !== 'object') continue;
    const acc = ensure(
      String(entry.platform || 'agy'),
      String(entry.tier || entry.platform || 'agy'),
      normalizeModel(entry.model, entry.effort || entry.reasoning_effort || ''),
      entry.rawModel || entry.model,
    );
    addKpiToAccum(acc, normalizeAgyKpi(entry));
  }
  return Array.from(map.values())
    .map(({ acc, rateModel, ...meta }) => ({
      ...meta,
      ...finalizeKpi(acc),
      rateSummary: buildRateSummary(opts.normalizeModelNames ? meta.model : rateModel, {
        pricingRegistry: activeRegistry,
        timestampMs: opts.nowMs,
      }),
    }))
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.calls - a.calls ||
        String(a.model).localeCompare(String(b.model)),
    );
}

function buildProjectRanking(records, extraProjects = []) {
  const map = new Map();
  const ensure = (projectKey, projectName) => {
    let item = map.get(projectKey);
    if (!item) {
      item = { projectKey, projectName, acc: createKpiAccum() };
      map.set(projectKey, item);
    }
    return item.acc;
  };
  for (const record of records) {
    if (!record) continue;
    const projectName = safeProjectName(record.projectName);
    const projectKey = record.projectKey || makeProjectKey('', projectName);
    addRecordToAccum(ensure(projectKey, projectName), record);
  }
  for (const entry of extraProjects) {
    if (!entry || typeof entry !== 'object') continue;
    const projectName = safeProjectName(entry.projectName);
    const projectKey = entry.projectKey || makeProjectKey('', projectName);
    addKpiToAccum(ensure(projectKey, projectName), normalizeAgyKpi(entry));
  }
  const items = Array.from(map.values()).map(({ projectKey, projectName, acc }) => ({
    projectKey,
    projectName,
    ...finalizeKpi(acc),
  }));
  const nameCounts = new Map();
  for (const item of items) {
    nameCounts.set(item.projectName, (nameCounts.get(item.projectName) || 0) + 1);
  }
  for (const item of items) {
    if ((nameCounts.get(item.projectName) || 0) > 1 && item.projectKey.startsWith('dir:')) {
      item.projectName = `${item.projectName} · ${item.projectKey.slice(4, 8)}`;
    }
    delete item.projectKey;
  }
  return items.sort(
    (a, b) =>
      b.totalTokens - a.totalTokens ||
      b.calls - a.calls ||
      String(a.projectName).localeCompare(String(b.projectName)),
  );
}

function buildRecentSessions(records) {
  const map = new Map();
  for (const record of records) {
    if (!record || record.isRangeAggregate) continue;
    const sessionId = sanitizeId(record.sessionId) || 'session';
    const tierKey = record.tier || record.platform;
    const key = `${tierKey}:${sessionId}`;
    let item = map.get(key);
    if (!item) {
      item = {
        sessionId,
        platform: record.platform,
        tier: record.tier,
        label: PLATFORM_LABELS[record.tier] || PLATFORM_LABELS[record.platform] || record.platform,
        model: String(record.model || 'unknown'),
        projectName: safeProjectName(record.projectName),
        latestTs: Number.NEGATIVE_INFINITY,
        acc: createKpiAccum(),
      };
      map.set(key, item);
    }
    addRecordToAccum(item.acc, record);
    const ts = Number.isFinite(Number(record.ts)) ? Number(record.ts) : 0;
    if (ts >= item.latestTs) {
      item.latestTs = ts;
      item.model = String(record.model || 'unknown');
      item.tier = record.tier;
      item.label = PLATFORM_LABELS[record.tier] || PLATFORM_LABELS[record.platform] || record.platform;
      item.projectName = safeProjectName(record.projectName);
    }
  }
  return Array.from(map.values())
    .map(({ acc, latestTs, ...rest }) => ({
      ...rest,
      updatedAt: safeToIso(latestTs) || new Date(0).toISOString(),
      ...finalizeKpi(acc),
    }))
    .sort(
      (a, b) =>
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
        b.totalTokens - a.totalTokens ||
        String(a.sessionId).localeCompare(String(b.sessionId)),
    )
    .slice(0, MAX_RECENT_SESSIONS);
}

function withLabel(key, kpi) {
  return {
    key,
    label: PLATFORM_LABELS[key] || key,
    ...kpi,
  };
}

function cloneAgyKpi(agy) {
  const k = agy && typeof agy.kpi === 'object' ? agy.kpi : zeroKpi();
  return {
    weighted: nonNeg(k.weighted),
    total: nonNeg(k.totalTokens),
    billable: nonNeg(k.netTokens),
    totalTokens: nonNeg(k.totalTokens),
    netTokens: nonNeg(k.netTokens),
    input: nonNeg(k.input),
    cacheRead: nonNeg(k.cacheRead),
    cacheWrite: nonNeg(k.cacheWrite),
    output: nonNeg(k.output),
    billableOutput: nonNeg(k.billableOutput),
    outputTokens: nonNeg(k.billableOutput),
    reasoning: nonNeg(k.reasoning),
    calls: nonNeg(k.calls),
    costUsd: roundCost(nonNeg(k.costUsd)),
    cacheHitRate: clampRate(k.cacheHitRate),
  };
}

function recordPoolLabel(record) {
  if (record.pool) return record.pool;
  if (record.platform === 'gpt') return 'GPT';
  if (record.tier === 'opc-go') return 'OPC · Go';
  if (record.tier === 'opc-zen') return 'OPC · Zen';
  return PLATFORM_LABELS[record.tier] || PLATFORM_LABELS[record.platform] || String(record.platform || '');
}

function canonicalPoolDisplayLabel(pool) {
  const raw = String(pool || '');
  if (raw === 'AGY') return PLATFORM_LABELS.agy;
  if (raw === 'GPT') return PLATFORM_LABELS.gpt;
  if (raw === 'OPC') return PLATFORM_LABELS.opc;
  if (raw.startsWith('AGY · ')) return `${PLATFORM_LABELS.agy} · ${raw.slice(6)}`;
  if (raw.startsWith('OPC · ')) return `${PLATFORM_LABELS.opc} · ${raw.slice(6)}`;
  return raw;
}

function buildViewScenarios(records, extraScenarios = []) {
  const map = new Map();
  const ensure = (scenario) => {
    let acc = map.get(scenario);
    if (!acc) {
      acc = createKpiAccum();
      map.set(scenario, acc);
    }
    return acc;
  };
  for (const record of records) {
    if (!record) continue;
    const scenario = record.isSubagent ? 'subagent' : (record.scenario || 'tools');
    addRecordToAccum(ensure(scenario), record);
  }
  for (const entry of extraScenarios) {
    if (!entry || typeof entry !== 'object' || !entry.scenario) continue;
    addKpiToAccum(ensure(String(entry.scenario)), normalizeAgyKpi(entry));
  }
  return Array.from(map.entries())
    .map(([scenario, acc]) => ({ scenario, ...finalizeKpi(acc) }))
    .sort((a, b) => b.weighted - a.weighted || b.total - a.total);
}

function buildViewPools(records, extraPools = []) {
  const map = new Map();
  const ensure = (pool, platform, label = canonicalPoolDisplayLabel(pool)) => {
    let item = map.get(pool);
    if (!item) {
      item = { pool, platform, label, acc: createKpiAccum() };
      map.set(pool, item);
    }
    return item.acc;
  };
  for (const record of records) {
    if (!record) continue;
    addRecordToAccum(ensure(recordPoolLabel(record), record.platform), record);
  }
  for (const entry of extraPools) {
    if (!entry || typeof entry !== 'object' || !entry.pool) continue;
    const poolKey = String(entry.pool);
    const displayLabel = canonicalPoolDisplayLabel(entry.label || poolKey);
    addKpiToAccum(
      ensure(poolKey, String(entry.platform || 'agy'), displayLabel),
      normalizeAgyKpi(entry),
    );
  }
  return Array.from(map.values())
    .map(({ acc, ...meta }) => ({ ...meta, ...finalizeKpi(acc) }))
    .sort((a, b) => b.weighted - a.weighted || b.total - a.total);
}

function buildViewProjects(records, extraProjects = []) {
  const map = new Map();
  const rootSets = new Map();
  const ensure = (projectKey, projectName) => {
    let item = map.get(projectKey);
    if (!item) {
      item = { projectKey, projectName, conversations: 0, acc: createKpiAccum() };
      map.set(projectKey, item);
      rootSets.set(projectKey, new Set());
    }
    return item;
  };
  for (const record of records) {
    if (!record) continue;
    const projectName = safeProjectName(record.projectName);
    const projectKey = record.projectKey || makeProjectKey('', projectName);
    const item = ensure(projectKey, projectName);
    addRecordToAccum(item.acc, record);
    if (!record.isRangeAggregate && record.sessionId) {
      const root = record.parentId || record.sessionId;
      rootSets.get(projectKey).add(`${record.platform || record.tier}:${root}`);
    }
  }
  for (const entry of extraProjects) {
    if (!entry || typeof entry !== 'object') continue;
    const projectName = safeProjectName(entry.projectName);
    const projectKey = entry.projectKey || makeProjectKey('', projectName);
    const item = ensure(projectKey, projectName);
    item.conversations += nonNeg(entry.conversations);
    addKpiToAccum(item.acc, normalizeAgyKpi(entry));
  }
  const items = Array.from(map.values()).map(({ projectKey, projectName, conversations, acc }) => ({
    key: projectKey,
    projectKey,
    name: projectName,
    projectName,
    conversations: conversations + (rootSets.get(projectKey)?.size || 0),
    ...finalizeKpi(acc),
  }));
  const nameCounts = new Map();
  for (const item of items) {
    nameCounts.set(item.name, (nameCounts.get(item.name) || 0) + 1);
  }
  for (const item of items) {
    if ((nameCounts.get(item.name) || 0) > 1 && item.key.startsWith('dir:')) {
      const disambiguated = `${item.name} · ${item.key.slice(4, 8)}`;
      item.name = disambiguated;
      item.projectName = disambiguated;
    }
  }
  return items.sort(
    (a, b) =>
      b.weighted - a.weighted ||
      b.total - a.total ||
      String(a.name).localeCompare(String(b.name)),
  );
}

function buildViewConversations(records, extraConversations = [], activeRegistry = getDefaultPricingRegistry()) {
  const convMap = new Map();
  for (const record of records) {
    if (!record || record.isRangeAggregate) continue;
    const cid = sanitizeId(record.sessionId) || 'session';
    const platformKey = record.platform || record.tier;
    const tierKey = record.tier || record.platform;
    const key = `${platformKey}:${cid}`;
    let item = convMap.get(key);
    if (!item) {
      item = {
        id: cid,
        key,
        parentId: record.parentId ? `${platformKey}:${sanitizeId(record.parentId)}` : '',
        rawParentId: record.parentId || '',
        isSubagent: Boolean(record.isSubagent),
        title: String(record.title || `${PLATFORM_LABELS[tierKey] || tierKey} · ${safeProjectName(record.projectName)}`),
        project: safeProjectName(record.projectName),
        projectKey: record.projectKey || makeProjectKey('', safeProjectName(record.projectName)),
        platform: record.platform,
        pool: recordPoolLabel(record),
        lastTs: 0,
        topModel: '',
        modelCounts: new Map(),
        acc: createKpiAccum(),
      };
      convMap.set(key, item);
    }
    addRecordToAccum(item.acc, record);
    const tsSec = Math.floor((Number(record.ts) || 0) / 1000);
    if (tsSec >= item.lastTs) item.lastTs = tsSec;
    const rawMName = String(record.model || 'unknown');
    const mName = toDisplayModel(rawMName, activeRegistry) || rawMName;
    item.modelCounts.set(mName, (item.modelCounts.get(mName) || 0) + nonNeg(record.totalTokens));
  }

  const finalized = new Map();
  for (const [key, item] of convMap.entries()) {
    let bestModel = '';
    let bestVal = -1;
    for (const [m, v] of item.modelCounts.entries()) {
      if (v > bestVal) {
        bestVal = v;
        bestModel = m;
      }
    }
    const kpi = finalizeKpi(item.acc);
    finalized.set(key, {
      id: item.id,
      _key: key,
      parentId: item.parentId,
      isSubagent: item.isSubagent,
      title: item.title,
      project: item.project,
      projectKey: item.projectKey,
      platform: item.platform,
      pool: item.pool,
      lastTs: item.lastTs,
      topModel: bestModel || 'unknown',
      ...kpi,
    });
  }

  const childrenByParent = new Map();
  for (const rec of finalized.values()) {
    if (rec.parentId && finalized.has(rec.parentId)) {
      let arr = childrenByParent.get(rec.parentId);
      if (!arr) {
        arr = [];
        childrenByParent.set(rec.parentId, arr);
      }
      arr.push(rec);
    }
  }

  const roots = [];
  for (const rec of finalized.values()) {
    if (rec.parentId && finalized.has(rec.parentId)) continue;
    const kids = (childrenByParent.get(rec._key) || [])
      .map(({ _key, ...rest }) => rest)
      .sort((a, b) => b.weighted - a.weighted || b.total - a.total);
    const { _key, ...cleanRec } = rec;
    roots.push({
      ...cleanRec,
      totalWithSubagents: cleanRec.total + kids.reduce((s, k) => s + k.total, 0),
      weightedWithSubagents: cleanRec.weighted + kids.reduce((s, k) => s + k.weighted, 0),
      billableWithSubagents: cleanRec.billable + kids.reduce((s, k) => s + k.billable, 0),
      callsWithSubagents: cleanRec.calls + kids.reduce((s, k) => s + k.calls, 0),
      costWithSubagents: roundCost(cleanRec.costUsd + kids.reduce((s, k) => s + k.costUsd, 0)),
      subagents: kids.slice(0, 25),
    });
  }

  for (const agyConv of extraConversations) {
    if (!agyConv || typeof agyConv !== 'object') continue;
    const normalizeTop = (raw) => {
      const text = String(raw || '');
      if (!text) return '';
      return toDisplayModel(text, activeRegistry) || text;
    };
    roots.push({
      ...agyConv,
      topModel: normalizeTop(agyConv.topModel),
      ...(Array.isArray(agyConv.subagents)
        ? {
            subagents: agyConv.subagents.map((sub) =>
              sub && typeof sub === 'object' ? { ...sub, topModel: normalizeTop(sub.topModel) } : sub,
            ),
          }
        : {}),
    });
  }

  return roots
    .sort((a, b) => b.weightedWithSubagents - a.weightedWithSubagents || b.totalWithSubagents - a.totalWithSubagents)
    .slice(0, 80);
}

function buildTokenView({
  scope,
  ctx,
  filters,
  gptAllRecords,
  opcAllRecords,
  agy,
  pricingRegistry,
  registry,
}) {
  const baseRecords =
    scope === 'gpt'
      ? gptAllRecords
      : scope === 'opc'
        ? opcAllRecords
        : [...gptAllRecords, ...opcAllRecords];

  const filterPool = String(filters.pool || '').trim();
  const filterModel = String(filters.model || '').trim();
  const filterModelPlatform = String(filters.modelPlatform || '').trim().toLowerCase();
  const filterModelTier = String(filters.modelTier || '').trim().toLowerCase();
  const filterProject = String(filters.project || '').trim();
  const filterTier = String(filters.tier || '').trim().toLowerCase();
  const activeRegistry = pricingRegistry || registry || getDefaultPricingRegistry();

  const matchesTier = (r) => !filterTier || filterTier === 'all' || r.tier === filterTier;
  const matchesPool = (r) => !filterPool || recordPoolLabel(r) === filterPool;
  const matchesModel = (r) => {
    if (filterModel) {
      let matched = false;
      if (r.model === filterModel) {
        matched = true;
      } else {
        const displayModel = toDisplayModel(r.model, activeRegistry) || r.model;
        if (displayModel === filterModel) {
          matched = true;
        } else if (scope === 'all' && stripModelEffortLabel(displayModel, r.effort) === filterModel) {
          matched = true;
        }
      }
      if (!matched) return false;
    }
    if (filterModelPlatform && String(r.platform || '').toLowerCase() !== filterModelPlatform) {
      return false;
    }
    if (filterModelTier && String(r.tier || '').toLowerCase() !== filterModelTier) {
      return false;
    }
    return true;
  };
  const matchesProject = (r) =>
    !filterProject || r.projectKey === filterProject || r.projectName === filterProject;

  const tierScopedRecords = baseRecords.filter(matchesTier);
  const nonDateRecords = tierScopedRecords.filter(
    (r) => matchesPool(r) && matchesModel(r) && matchesProject(r),
  );
  const rangeAllRecords = filterRecordsByRange(tierScopedRecords, ctx);
  const poolScopeRecords = rangeAllRecords.filter((r) => matchesProject(r));
  const modelScopeRecords = rangeAllRecords.filter((r) => matchesPool(r) && matchesProject(r));
  const projectScopeRecords = rangeAllRecords.filter((r) => matchesPool(r) && matchesModel(r));
  const matchedRangeRecords = filterRecordsByRange(nonDateRecords, ctx);

  const includeAgy =
    scope === 'all' &&
    Boolean(agy?.available) &&
    (!filterModelPlatform || filterModelPlatform === 'agy') &&
    (!filterTier || filterTier === 'all') &&
    (!filterPool || filterPool.startsWith('AGY'));

  const agyHeatmapDays = includeAgy && Array.isArray(agy?.heatmap?.days) ? agy.heatmap.days : null;
  const heatmapKeys =
    scope === 'gpt'
      ? ['gpt']
      : scope === 'opc'
        ? ['opc', 'opc-go', 'opc-zen']
        : ALL_PLATFORM_KEYS;
  const heatmap = buildHeatmapFromRecords(nonDateRecords, ctx, heatmapKeys, agyHeatmapDays);

  const agyKpi = includeAgy ? cloneAgyKpi(agy) : null;
  const acc = createKpiAccum();
  for (const r of matchedRangeRecords) addRecordToAccum(acc, r);
  if (agyKpi) addKpiToAccum(acc, agyKpi);
  const baseKpi = finalizeKpi(acc);

  const convRootSet = new Set();
  const subConvSet = new Set();
  const projKeySet = new Set();
  const dailyRangeTotals = new Map();
  const addToDay = (date, item) => {
    let day = dailyRangeTotals.get(date);
    if (!day) {
      day = { date, weighted: 0, total: 0, billable: 0, calls: 0, costUsd: 0 };
      dailyRangeTotals.set(date, day);
    }
    day.weighted += nonNeg(item?.weighted);
    day.total += nonNeg(item?.totalTokens);
    day.billable += nonNeg(item?.netTokens);
    day.calls += nonNeg(item?.calls === undefined ? 1 : item.calls);
    day.costUsd += recordCostUsd(item);
  };

  for (const r of matchedRangeRecords) {
    if (r.isRangeAggregate) continue;
    const root = r.parentId || r.sessionId;
    convRootSet.add(`${r.platform || r.tier}:${root}`);
    if (r.isSubagent) subConvSet.add(`${r.platform || r.tier}:${r.sessionId}`);
    if (r.projectKey && r.projectName !== UNKNOWN_PROJECT) {
      projKeySet.add(r.projectKey);
    }
    const date = toGmt8DateKey(r.ts);
    if (date) addToDay(date, r);
  }

  if (includeAgy) {
    for (const day of agy.daily) {
      if (ctx.inRangeDateKey(day.date)) addToDay(day.date, { ...day, calls: day.calls === undefined ? 0 : day.calls });
    }
    for (const project of agy.projects) {
      if (matchesProject(project) && project.projectName !== UNKNOWN_PROJECT &&
          (project.calls > 0 || project.totalTokens > 0 || project.weighted > 0 || project.conversations > 0)) {
        projKeySet.add(project.projectKey);
      }
    }
  }

  const peakByMetric = { weighted: null, total: null, billable: null, calls: null };
  const peakMetrics = Object.keys(peakByMetric);
  let earliestDateKey = null;
  for (const day of dailyRangeTotals.values()) {
    if (!earliestDateKey || day.date < earliestDateKey) earliestDateKey = day.date;
    for (const metric of peakMetrics) {
      const peak = peakByMetric[metric];
      if (!peak || day[metric] > peak[metric] || (day[metric] === peak[metric] && day.total > peak.total)) {
        peakByMetric[metric] = day;
      }
    }
  }

  // Compute streak over the 26w daily array
  const activeAnyDaySet = new Set(
    heatmap.days.filter((d) => d.calls > 0 || d.total > 0 || d.weighted > 0).map((d) => d.date),
  );
  let streakDays = 0;
  let cursorKey = activeAnyDaySet.has(ctx.todayKey) ? ctx.todayKey : addDaysToKey(ctx.todayKey, -1);
  while (streakDays < 365 && activeAnyDaySet.has(cursorKey)) {
    streakDays += 1;
    cursorKey = addDaysToKey(cursorKey, -1);
  }
  if (includeAgy && agy?.kpi?.streakDays > streakDays) {
    streakDays = agy.kpi.streakDays;
  }

  const activeDays = Math.max(dailyRangeTotals.size, includeAgy && !ctx.hasDateFilter ? nonNeg(agy.kpi.activeDays) : 0);
  const historyDays = earliestDateKey
    ? (dateKeyToStartMs(ctx.todayKey) - dateKeyToStartMs(earliestDateKey)) / DAY_MS + 1
    : 1;
  const windowDays = ctx.hasDateFilter
    ? ctx.selectedDates.length
    : ctx.span || Math.max(activeDays, historyDays, 1);

  const pools = buildViewPools(poolScopeRecords, includeAgy ? agy?.pools || [] : []);
  const models = buildModelRanking(
    modelScopeRecords,
    includeAgy ? agy?.models || [] : [],
    {
      pricingRegistry: activeRegistry,
      nowMs: ctx.now,
      normalizeModelNames: true,
      mergeEffort: scope === 'all',
    },
  );
  const scenarios = buildViewScenarios(matchedRangeRecords, includeAgy ? agy?.scenarios || [] : []);
  const projects = buildViewProjects(projectScopeRecords, includeAgy ? agy?.projects || [] : []);
  const topConversations = buildViewConversations(
    matchedRangeRecords,
    includeAgy ? agy?.topConversations || [] : [],
    activeRegistry,
  );

  const conversationsCount =
    convRootSet.size + (includeAgy ? nonNeg(agy?.kpi?.conversations) : 0);
  const subagentConversationsCount =
    subConvSet.size + (includeAgy ? nonNeg(agy?.kpi?.subagentConversations) : 0);

  return {
    scope,
    range: ctx.range,
    filters: {
      dates: ctx.selectedDates,
      pool: filterPool || null,
      model: filterModel || null,
      modelPlatform: filterModelPlatform || null,
      modelTier: filterModelTier || null,
      project: filterProject || null,
      tier: filterTier || null,
    },
    kpi: {
      weighted: baseKpi.weighted,
      total: baseKpi.total,
      billable: baseKpi.billable,
      totalTokens: baseKpi.totalTokens,
      netTokens: baseKpi.netTokens,
      calls: baseKpi.calls,
      inputTokens: baseKpi.input,
      cacheReadTokens: baseKpi.cacheRead,
      cacheWriteTokens: baseKpi.cacheWrite,
      outputTokens: baseKpi.billableOutput,
      thinkingTokens: baseKpi.reasoning,
      costUsd: baseKpi.costUsd,
      cacheHitRate: baseKpi.cacheHitRate,
      activeDays,
      windowDays,
      streakDays,
      peakDay: peakByMetric.weighted,
      peakByMetric,
      conversations: conversationsCount,
      subagentConversations: subagentConversationsCount,
      projectCount: projKeySet.size,
    },
    daily: heatmap.days,
    heatmap,
    pools,
    models,
    scenarios,
    projects,
    topConversations,
  };
}

export async function collectHubTokenAnalytics({
  codexDir,
  dataDir,
  openCodeDbPath,
  embedManager,
  execImpl,
  range,
  scope,
  dates,
  pool,
  model,
  modelPlatform,
  modelTier,
  project,
  tier,
  force,
  nowMs,
  pricingRegistry,
  registry,
} = {}) {
  const scopeNorm = normalizeTokenScope(scope);
  const ctx = buildRangeContext(range, nowMs, dates);
  const now = ctx.now;
  const reg = pricingRegistry || registry || null;
  const filterModelPlatform = String(modelPlatform || '').trim().toLowerCase();
  const shouldProbeAgy =
    scopeNorm === 'all' && (!filterModelPlatform || filterModelPlatform === 'agy');

  const [codex, opc, agy] = await Promise.all([
    scopeNorm !== 'opc'
      ? Promise.resolve().then(() =>
          collectCodexTokenAnalytics({
            codexDir,
            dataDir,
            nowMs: now,
            pricingRegistry: reg,
          }),
        )
      : null,
    scopeNorm !== 'gpt'
      ? collectOpenCodeTokenAnalytics({
          openCodeDbPath,
          execImpl,
          range: ctx.range,
          nowMs: now,
          pricingRegistry: reg,
        })
      : null,
    shouldProbeAgy
      ? probeAgyTokenAnalytics({
          embedManager,
          range: ctx.range,
          dates: ctx.selectedDates,
          pool,
          model,
          project,
          force,
          nowMs: now,
          pricingRegistry: reg || getDefaultPricingRegistry(),
        })
      : null,
  ]);

  const gptRawRecords = Array.isArray(codex?.records) ? codex.records : [];
  const opcRawRecords = Array.isArray(opc?.records) ? opc.records : [];
  const gptAllRecords = gptRawRecords;
  const opcAllRecords = opcRawRecords;
  const allRecords = [...gptAllRecords, ...opcAllRecords];

  const gptRangeRecords = filterRecordsByRange(gptAllRecords, ctx);
  const opcRangeRecords = filterRecordsByRange(opcAllRecords, ctx);
  const extRangeRecords = [...gptRangeRecords, ...opcRangeRecords];

  const agyKpi = cloneAgyKpi(agy);
  const gptKpi = aggregateRecords(gptRangeRecords);
  const opcKpi = aggregateRecords(opcRangeRecords);
  const extAccum = createKpiAccum();
  for (const record of extRangeRecords) addRecordToAccum(extAccum, record);
  const extKpi = finalizeKpi(extAccum);
  const summaryAccum = createKpiAccum();
  for (const record of extRangeRecords) addRecordToAccum(summaryAccum, record);
  addKpiToAccum(summaryAccum, agyKpi);
  const summaryKpi = finalizeKpi(summaryAccum);

  const goRecords = opcRangeRecords.filter((r) => r.tier === 'opc-go');
  const zenRecords = opcRangeRecords.filter((r) => r.tier === 'opc-zen');
  const goKpi = aggregateRecords(goRecords);
  const zenKpi = aggregateRecords(zenRecords);

  const tiers = {
    'opc-go': {
      platform: 'opc',
      tier: 'opc-go',
      label: PLATFORM_LABELS['opc-go'],
      ...goKpi,
    },
    'opc-zen': {
      platform: 'opc',
      tier: 'opc-zen',
      label: PLATFORM_LABELS['opc-zen'],
      ...zenKpi,
    },
  };

  const opcSplit = {
    totalTokens: opcKpi.totalTokens,
    netTokens: opcKpi.netTokens,
    calls: opcKpi.calls,
    costUsd: opcKpi.costUsd,
    cacheHitRate: opcKpi.cacheHitRate,
    go: {
      tier: 'opc-go',
      label: PLATFORM_LABELS['opc-go'],
      ...goKpi,
    },
    zen: {
      tier: 'opc-zen',
      label: PLATFORM_LABELS['opc-zen'],
      ...zenKpi,
    },
  };

  const agyHeatmapDays = Array.isArray(agy?.heatmap?.days) ? agy.heatmap.days : [];
  const summaryHeatmap = buildHeatmapFromRecords(
    allRecords,
    ctx,
    ALL_PLATFORM_KEYS,
    agyHeatmapDays,
  );
  const extHeatmap = buildHeatmapFromRecords(allRecords, ctx, EXT_PLATFORM_KEYS, null);

  const modelRankingOpts = { pricingRegistry: reg, nowMs: now };
  const summaryModels = buildModelRanking(
    extRangeRecords,
    agy?.models || [],
    modelRankingOpts,
  );
  const extModels = buildModelRanking(extRangeRecords, [], modelRankingOpts);
  const summaryProjects = buildProjectRanking(extRangeRecords, agy?.projects || []);
  const extProjects = buildProjectRanking(extRangeRecords, []);
  const recentSessions = buildRecentSessions(extRangeRecords);

  const summaryPlatforms = {
    agy: withLabel('agy', agyKpi),
    gpt: withLabel('gpt', gptKpi),
    opc: withLabel('opc', opcKpi),
  };
  const extPlatforms = {
    gpt: withLabel('gpt', gptKpi),
    opc: withLabel('opc', opcKpi),
  };

  const view = buildTokenView({
    scope: scopeNorm,
    ctx,
    filters: { dates: ctx.selectedDates, pool, model, modelPlatform, modelTier, project, tier },
    gptAllRecords,
    opcAllRecords,
    agy,
    pricingRegistry: reg,
  });

  return {
    ok: true,
    scope: scopeNorm,
    range: ctx.range,
    generatedAt: safeToIso(now) || new Date().toISOString(),
    timezone: 'GMT+8',
    sources: {
      agy: {
        available: Boolean(agy?.available),
        source: agy?.source || 'unavailable',
        reason: agy?.reason ?? null,
        message: agy?.message ?? null,
      },
      gpt: {
        available: Boolean(codex?.available),
        source: codex?.source || 'codex',
        reason: codex?.reason ?? null,
        parsedFiles: codex?.parsedFiles ?? 0,
        cacheHits: codex?.cacheHits ?? 0,
        filesScanned: codex?.filesScanned ?? 0,
        cachePersisted: Boolean(codex?.cachePersisted),
      },
      opc: {
        available: Boolean(opc?.available),
        source: opc?.source || 'unavailable',
        reason: opc?.reason ?? null,
        message: opc?.message ?? null,
      },
    },
    view,
    summary: {
      kpi: summaryKpi,
      platforms: summaryPlatforms,
      tiers,
      heatmap: summaryHeatmap,
      models: summaryModels,
      projects: summaryProjects,
    },
    ext: {
      kpi: extKpi,
      platforms: extPlatforms,
      tiers,
      opcSplit,
      heatmap: extHeatmap,
      models: extModels,
      projects: extProjects,
      recentSessions,
    },
  };
}
