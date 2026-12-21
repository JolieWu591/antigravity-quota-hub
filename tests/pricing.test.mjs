import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  BUILTIN_BRAND_LOGOS,
  BUILTIN_PRICING_BASELINE,
  BUILTIN_SUBSCRIPTION_MODELS,
  BRAND_LOGOS_CACHE_SCHEMA_VERSION,
  CACHE_SCHEMA_VERSION,
  CN_HOLIDAY_URLS,
  KNOWN_PLACEHOLDER_SVG_SHA256,
  LIVE_SUBS_CACHE_SCHEMA_VERSION,
  MODELS_DEV_API_URL,
  MODELS_DEV_PLACEHOLDER_PROBE_URL,
  PLATFORM_LOGO_URLS,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_LOGO_URL,
  __internals,
  appendEffortToModel,
  compareModelsNewestFirst,
  createPricingRegistry,
  estimateCallCost,
  formatModelDisplayName,
  getDefaultPricingRegistry,
  isDeepSeekOffPeak,
  isMulticolorBrandSvg,
  normalizePricingModelId,
  normalizeReasoningEffort,
  parseAgyModelsDetailed,
  parseAgyModelsOutput,
  parseOpenCodeModelsOutput,
  readCodexLiveModels,
  readCodexLiveModelsDetailed,
  resolveModelPricing,
  sanitizeBrandSvg,
  stripModelEffortLabel,
} from '../sidecar/lib/pricing.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-pricing-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function textResponse(body, status = 200) {
  const text = String(body ?? '');
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

const NOW = Date.parse('2026-12-15T12:00:00.000Z'); // Beijing 2026-12-15 20:00 (Tue, off-peak)

/* ------------------------------------------------------------------ */
/* Baseline, normalization and standard / long-context rates           */
/* ------------------------------------------------------------------ */

test('baseline table contains official rates for GPT, DeepSeek, Google, Anthropic and MiniMax', () => {
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].in, 8);
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].cache, 0.4);
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].out, 40);
  assert.deepEqual(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].longContext, {
    in: 16,
    cache: 0.8,
    cacheWrite: 20,
    out: 60,
  });
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.2-sol'].in, 2);
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6-luna'].cacheWrite, 0.125);
  assert.equal(BUILTIN_PRICING_BASELINE['deepseek-v4.1-flash'].peak.in, 0.3);
  assert.equal(BUILTIN_PRICING_BASELINE['deepseek-v4.1-flash'].offPeak.in, 0.15);
  assert.equal(BUILTIN_PRICING_BASELINE['gemini-4-neon'].out, 15);
  assert.equal(BUILTIN_PRICING_BASELINE['claude-opus-5-5'].cacheWrite, 5);
  assert.equal(BUILTIN_PRICING_BASELINE['minimax-m3.1-flash'].in, 0.15);
});

test('normalizePricingModelId strips provider prefixes, free suffixes and maps AGY labels', () => {
  assert.equal(normalizePricingModelId('openai/gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(normalizePricingModelId('deepseek/deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash');
  assert.equal(normalizePricingModelId('opencode/deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash');
  assert.equal(normalizePricingModelId('opencode-go/deepseek-v4-flash-free'), 'deepseek-v4-flash');
  assert.equal(normalizePricingModelId('Gemini 4 Neon (High)'), 'gemini-4-neon');
  assert.equal(normalizePricingModelId('Orchestrator (Carbon)'), 'gemini-4-carbon');
  assert.equal(normalizePricingModelId('Orchestrator (Neon)'), 'gemini-4-neon');
  assert.equal(normalizePricingModelId('Orchestrator (Neon · High)'), 'gemini-4-neon');
  assert.equal(normalizePricingModelId('Orchestrator (Argon)'), 'gemini-4-argon');
  assert.equal(normalizePricingModelId('Gemini 4 Hydrogen (Orchestrator)'), 'gemini-4-hydrogen');
  assert.equal(normalizePricingModelId('Claude Opus 5.5 (High)'), 'claude-opus-5-5');
  assert.equal(normalizePricingModelId('Claude Sonnet 5.5 (Medium)'), 'claude-sonnet-5-5');
});

test('gpt-6.3-astra and gpt-6.2-sol apply standard rates <=272k and long-context rates >272k', () => {
  const astraStd = estimateCallCost({
    model: 'gpt-6.3-101',
  });
  assert.equal(astraStd.costUsd, 0);

  const astraBase = resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(astraBase.source, 'baseline');
  assert.equal(astraBase.approx, false);
  assert.equal(astraBase.in, 8);
  assert.equal(astraBase.cache, 0.4);
  assert.equal(astraBase.out, 40);
  assert.equal(astraBase.longContextApplied, false);

  const astraLong = resolveModelPricing('gpt-6.3-astra', {
    timestampMs: NOW,
    contextTokens: 300_000,
  });
  assert.equal(astraLong.longContextApplied, true);
  assert.equal(astraLong.in, 16);
  assert.equal(astraLong.cache, 0.8);
  assert.equal(astraLong.out, 60);

  const baseCost = estimateCallCost({
    model: 'gpt-6.3-astra',
    inTok: 272_000,
    cacheRead: 0,
    outTok: 1000,
    timestampMs: NOW,
  });
  assert.equal(baseCost.longContextApplied, false);
  assert.equal(baseCost.costUsd, 272_000 / 1e6 * 8 + 1000 / 1e6 * 40);

  const longCost = estimateCallCost({
    model: 'gpt-6.3-astra',
    inTok: 272_001,
    outTok: 1000,
    timestampMs: NOW,
  });
  assert.equal(longCost.longContextApplied, true);
  assert.equal(longCost.costUsd, 272_001 / 1e6 * 16 + 1000 / 1e6 * 60);

  const solBase = resolveModelPricing('gpt-6.2-sol', { timestampMs: NOW });
  assert.equal(solBase.in, 2);
  assert.equal(solBase.cache, 0.1);
  assert.equal(solBase.out, 10);
  assert.equal(solBase.longContextApplied, false);
  const solLong = resolveModelPricing('gpt-6.2-sol', { timestampMs: NOW, contextTokens: 500_000 });
  assert.equal(solLong.longContextApplied, true);
  assert.equal(solLong.in, 4);
  assert.equal(solLong.cache, 0.2);
  assert.equal(solLong.out, 15);
});

/* ------------------------------------------------------------------ */
/* DeepSeek peak / off-peak + holidays                                 */
/* ------------------------------------------------------------------ */

test('isDeepSeekOffPeak handles weekday peak/off-peak, weekend, holiday and workday swap', () => {
  const weekdayPeak = isDeepSeekOffPeak(Date.parse('2026-12-15T02:00:00.000Z'));
  assert.equal(weekdayPeak.offPeak, false);
  assert.equal(weekdayPeak.period, 'peak');
  assert.equal(weekdayPeak.reason, 'peak_hour');
  assert.equal(weekdayPeak.dateKey, '2026-12-15');
  assert.equal(weekdayPeak.hour, 10);
  assert.equal(weekdayPeak.nextTransitionAt, '2026-12-15T04:00:00.000Z');
  assert.equal(weekdayPeak.nextOffPeak, true);

  const weekdayPeak2 = isDeepSeekOffPeak(Date.parse('2026-12-15T06:30:00.000Z')); // Beijing 14:30
  assert.equal(weekdayPeak2.offPeak, false);
  assert.equal(weekdayPeak2.reason, 'peak_hour');

  const lunch = isDeepSeekOffPeak(Date.parse('2026-12-15T04:00:00.000Z')); // Beijing 12:00
  assert.equal(lunch.offPeak, true);
  assert.equal(lunch.period, 'off_peak');
  assert.equal(lunch.reason, 'off_peak_hour');

  const evening = isDeepSeekOffPeak(Date.parse('2026-12-15T10:00:00.000Z')); // Beijing 18:00
  assert.equal(evening.offPeak, true);
  assert.equal(evening.reason, 'off_peak_hour');

  const weekend = isDeepSeekOffPeak(Date.parse('2026-12-19T02:00:00.000Z')); // Sat 10:00 Beijing
  assert.equal(weekend.offPeak, true);
  assert.equal(weekend.reason, 'weekend');
  assert.equal(weekend.dateKey, '2026-12-19');

  const holiday = isDeepSeekOffPeak(Date.parse('2026-10-01T02:00:00.000Z')); // Thu 10:00 Beijing
  assert.equal(holiday.offPeak, true);
  assert.equal(holiday.reason, 'holiday');
  assert.equal(holiday.holidayName, '国庆节');

  const swap = isDeepSeekOffPeak(Date.parse('2026-09-20T02:00:00.000Z')); // Sun 10:00 Beijing
  assert.equal(swap.offPeak, false);
  assert.equal(swap.period, 'peak');
  assert.equal(swap.reason, 'workday_swap_peak');
  assert.equal(swap.isWorkdaySwap, true);

  const swapOffPeak = isDeepSeekOffPeak(Date.parse('2026-09-20T04:00:00.000Z')); // Sun 12:00 Beijing
  assert.equal(swapOffPeak.offPeak, true);
  assert.equal(swapOffPeak.reason, 'workday_swap_off_peak');

  // Explicit holiday map overrides built-in snapshots.
  const customMap = new Map([
    ['2026-12-15', { isOffDay: true, name: '公司假日' }],
  ]);
  const customHoliday = isDeepSeekOffPeak(Date.parse('2026-12-15T02:00:00.000Z'), customMap);
  assert.equal(customHoliday.offPeak, true);
  assert.equal(customHoliday.reason, 'holiday');
  assert.equal(customHoliday.holidayName, '公司假日');
});

test('deepseek-v4.1-flash and -free resolve peak/off-peak/holiday/swap official rates', () => {
  const peakTs = Date.parse('2026-12-15T02:00:00.000Z'); // Tue 10:00 Beijing
  const offPeakTs = Date.parse('2026-12-15T12:00:00.000Z'); // Tue 20:00 Beijing
  const weekendTs = Date.parse('2026-12-19T02:00:00.000Z');
  const holidayTs = Date.parse('2026-10-01T02:00:00.000Z');
  const swapTs = Date.parse('2026-09-20T02:00:00.000Z');

  const peak = resolveModelPricing('deepseek-v4.1-flash', { timestampMs: peakTs });
  assert.equal(peak.source, 'baseline');
  assert.equal(peak.supportsOffPeak, true);
  assert.equal(peak.pricingPeriod ?? peak.period, 'peak');
  assert.equal(peak.in, 0.3);
  assert.equal(peak.cache, 0.006);
  assert.equal(peak.out, 1.2);
  assert.deepEqual(peak.peakRate, { in: 0.3, cache: 0.006, out: 1.2 });
  assert.deepEqual(peak.offPeakRate, { in: 0.15, cache: 0.003, out: 0.6 });

  const offPeak = resolveModelPricing('deepseek-v4.1-flash-free', { timestampMs: offPeakTs });
  assert.equal(offPeak.canonicalId, 'deepseek-v4.1-flash');
  assert.equal(offPeak.source, 'baseline');
  assert.equal(offPeak.offPeak, true);
  assert.equal(offPeak.in, 0.15);
  assert.equal(offPeak.cache, 0.003);
  assert.equal(offPeak.out, 0.6);
  assert.equal(offPeak.offPeakReason, 'off_peak_hour');

  const weekendEst = estimateCallCost({
    model: 'deepseek-v4.1-flash-free',
    inTok: 1_000_000,
    cacheRead: 1_000_000,
    outTok: 1_000_000,
    timestampMs: weekendTs,
  });
  assert.equal(weekendEst.costUsd, 0.15 + 0.003 + 0.6);
  assert.equal(weekendEst.offPeak, true);
  assert.equal(weekendEst.offPeakReason, 'weekend');

  const holidayEst = estimateCallCost({
    model: 'deepseek-v4.1-flash',
    inTok: 1_000_000,
    cacheRead: 1_000_000,
    outTok: 1_000_000,
    timestampMs: holidayTs,
  });
  assert.equal(holidayEst.costUsd, 0.15 + 0.003 + 0.6);
  assert.equal(holidayEst.offPeakReason, 'holiday');
  assert.equal(holidayEst.holidayName, '国庆节');

  const swapEst = estimateCallCost({
    model: 'deepseek-v4.1-flash',
    inTok: 1_000_000,
    cacheRead: 1_000_000,
    outTok: 1_000_000,
    timestampMs: swapTs,
  });
  assert.equal(swapEst.costUsd, 0.3 + 0.006 + 1.2);
  assert.equal(swapEst.offPeak, false);
  assert.equal(swapEst.offPeakReason, 'workday_swap_peak');
  assert.equal(swapEst.holidayName, '国庆节');

  const peakEst = estimateCallCost({
    model: 'deepseek-v4.1-flash',
    inTok: 1_000_000,
    cacheRead: 1_000_000,
    outTok: 1_000_000,
    timestampMs: peakTs,
  });
  assert.equal(peakEst.costUsd, 1.506);
  assert.equal(peakEst.pricingPeriod, 'peak');
});

/* ------------------------------------------------------------------ */
/* Dynamic models.dev sync, cache, offline fallback, overrides         */
/* ------------------------------------------------------------------ */

const MODELS_DEV_SAMPLE = {
  openai: {
    models: {
      'gpt-6.3-astra': {
        name: 'GPT-6.3 Astra',
        cost: {
          input: 9,
          output: 45,
          cache_read: 0.45,
          cache_write: 11,
          tiers: [
            {
              type: 'context',
              size: 200_000,
              input: 18,
              output: 54,
              cache_read: 0.9,
              cache_write: 22,
            },
          ],
        },
      },
      'free-openai-model': { name: 'Free', cost: { input: 0, output: 0 } },
    },
  },
  deepseek: {
    models: {
      'deepseek-v4-flash': {
        name: 'DeepSeek V4 Flash',
        // models.dev stores the off-peak rate.
        cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
      },
      'deepseek-v4.1-flash-free': {
        name: 'Free DeepSeek',
        cost: { input: 0, output: 0 },
      },
    },
  },
  opencode: {
    models: {
      'deepseek-v4.1-flash-free': { cost: { input: 0, output: 0 } },
      'gpt-6.3-astra': { cost: { input: 0, output: 0 } },
    },
  },
};

test('models.dev sync persists cache, applies overrides, skips $0 opencode entries and falls back offline', async (t) => {
  const dataDir = makeTempDir(t);
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse(MODELS_DEV_SAMPLE);
    }
    return jsonResponse({}, 404);
  };

  const registry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });

  const refreshed = await registry.refresh({ force: true, nowMs: NOW });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.modelsUpdated, true);
  assert.equal(calls.filter((u) => u === MODELS_DEV_API_URL).length, 1);

  // models.dev beats baseline for gpt-6.3-astra.
  const gpt = registry.resolveModelPricing('openai/gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(gpt.source, 'models.dev');
  assert.equal(gpt.approx, false);
  assert.equal(gpt.in, 9);
  assert.equal(gpt.cache, 0.45);
  assert.equal(gpt.out, 45);
  assert.equal(gpt.longContextThreshold, 200_000);
  assert.deepEqual(gpt.longContextRate, { in: 18, cache: 0.9, cacheWrite: 22, out: 54 });
  assert.equal(gpt.longContextApplied, false);

  const longGpt = registry.estimateCallCost({
    model: 'gpt-6.3-astra',
    inTok: 1_000_000,
    outTok: 1_000_000,
    timestampMs: NOW,
  });
  assert.equal(longGpt.longContextApplied, true);
  assert.equal(longGpt.costUsd, 18 + 54);

  // DeepSeek flash off-peak in models.dev -> peak is doubled.
  const dsPeak = registry.resolveModelPricing('deepseek-v4-flash', {
    timestampMs: Date.parse('2026-12-15T02:00:00.000Z'),
  });
  assert.equal(dsPeak.source, 'models.dev');
  assert.equal(dsPeak.supportsOffPeak, true);
  assert.equal(dsPeak.offPeak, false);
  assert.deepEqual(dsPeak.offPeakRate, { in: 0.15, cache: 0.003, out: 0.6 });
  assert.deepEqual(dsPeak.peakRate, { in: 0.3, cache: 0.006, out: 1.2 });
  assert.equal(dsPeak.in, 0.3);
  const dsOff = registry.resolveModelPricing('deepseek-v4-flash', { timestampMs: NOW });
  assert.equal(dsOff.offPeak, true);
  assert.equal(dsOff.in, 0.15);
  assert.equal(dsOff.out, 0.6);

  // $0 entries are ignored: opencode/$0 never shadows canonical DeepSeek baseline.
  const dsBaseline = registry.resolveModelPricing('opencode/deepseek-v4.1-flash-free', {
    timestampMs: NOW,
  });
  assert.equal(dsBaseline.source, 'baseline');
  assert.equal(dsBaseline.in, 0.15);
  assert.ok(registry.estimateCallCost({
    model: 'deepseek-v4.1-flash-free',
    inTok: 1000,
    outTok: 100,
    timestampMs: NOW,
  }).costUsd > 0);

  // Unknown models use approx fallback.
  const unknown = registry.resolveModelPricing('totally-unknown-x', { timestampMs: NOW });
  assert.equal(unknown.source, 'fallback');
  assert.equal(unknown.approx, true);
  assert.equal(unknown.in, 1.0);
  assert.equal(unknown.cache, 0.1);
  assert.equal(unknown.out, 4.0);

  // Cache persisted atomically.
  const cachePath = path.join(dataDir, 'pricing-registry-cache.json');
  assert.ok(fs.existsSync(cachePath));
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.source, 'models.dev');
  assert.ok(cached.models['gpt-6.3-astra']);
  assert.equal(cached.models['free-openai-model'], undefined);
  assert.equal(cached.models['deepseek-v4.1-flash-free'], undefined);

  // Offline registry reloads the persisted cache and keeps working without network.
  const offlineRegistry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn: async () => {
      throw new Error('network offline');
    },
    disableAutoSync: true,
  });
  const cachedGpt = offlineRegistry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(cachedGpt.source, 'models.dev');
  assert.equal(cachedGpt.in, 9);
  assert.equal(cachedGpt.out, 45);

  const offlineRefresh = await offlineRegistry.refresh({ force: true, nowMs: NOW });
  assert.equal(offlineRefresh.ok, true);
  assert.equal(offlineRefresh.modelsUpdated, false);
  assert.equal(offlineRegistry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW }).in, 9);

  // Local overrides beat models.dev and baseline.
  fs.writeFileSync(
    path.join(dataDir, 'pricing-overrides.json'),
    JSON.stringify({
      models: {
        'gpt-6.3-astra': { in: 3, cache: 0.3, out: 30, provider: 'custom', displayName: 'Custom Astra' },
      },
    }),
  );
  const override = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(override.source, 'override');
  assert.equal(override.in, 3);
  assert.equal(override.cache, 0.3);
  assert.equal(override.out, 30);
  assert.equal(override.displayName, 'Custom Astra');
});

test('new registry with failing fetch never throws and keeps baseline pricing', async (t) => {
  const dataDir = makeTempDir(t);
  let attempts = 0;
  const registry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn: async () => {
      attempts += 1;
      throw new Error('offline proxy');
    },
    disableAutoSync: true,
  });
  const res = await registry.refresh({ force: true, nowMs: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.modelsUpdated, false);
  assert.equal(res.holidaysUpdated, false);
  assert.ok(attempts > 0);
  const gpt = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(gpt.source, 'baseline');
  assert.equal(gpt.in, 8);
  assert.equal(fs.existsSync(path.join(dataDir, 'pricing-registry-cache.json')), false);
});

/* ------------------------------------------------------------------ */
/* Dynamic multi-year holiday-cn sync, fallback mirror, cache/offline  */
/* ------------------------------------------------------------------ */

test('dynamic holiday sync fetches current+next year, falls back to raw mirror, persists cache and works offline', async (t) => {
  const dataDir = makeTempDir(t);
  const urls = [];
  const fetchFn = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u === MODELS_DEV_API_URL) return jsonResponse({});
    if (u === CN_HOLIDAY_URLS(2026)[0]) {
      return jsonResponse({
        year: 2026,
        days: [
          { name: '临时假', date: '2026-12-15', isOffDay: true },
          { name: '调休', date: '2026-12-20', isOffDay: false },
        ],
      });
    }
    if (u === CN_HOLIDAY_URLS(2027)[0]) {
      return jsonResponse({ error: 'mirror down' }, 502);
    }
    if (u === CN_HOLIDAY_URLS(2027)[1]) {
      return jsonResponse({
        year: 2027,
        days: [{ name: '年末假', date: '2027-12-31', isOffDay: true }],
      });
    }
    return jsonResponse({}, 404);
  };

  const registry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });
  const res = await registry.refresh({ force: true, nowMs: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.holidaysUpdated, true);

  assert.ok(urls.includes(CN_HOLIDAY_URLS(2026)[0]));
  assert.ok(urls.includes(CN_HOLIDAY_URLS(2027)[0]), 'tries jsdelivr first for 2027');
  assert.ok(urls.includes(CN_HOLIDAY_URLS(2027)[1]), 'falls back to raw github mirror for 2027');

  const customHoliday = registry.getDeepSeekStatus(Date.parse('2026-12-15T02:00:00.000Z'));
  assert.equal(customHoliday.offPeak, true);
  assert.equal(customHoliday.reason, 'holiday');
  assert.equal(customHoliday.holidayName, '临时假');

  const nextYearHoliday = registry.getDeepSeekStatus(Date.parse('2027-12-31T02:00:00.000Z'));
  assert.equal(nextYearHoliday.offPeak, true);
  assert.equal(nextYearHoliday.reason, 'holiday');
  assert.equal(nextYearHoliday.holidayName, '年末假');

  const snapshot = registry.getCatalogSnapshot({ nowMs: NOW });
  assert.ok(snapshot.holidayYears.includes(2026));
  assert.ok(snapshot.holidayYears.includes(2027));
  assert.equal(snapshot.deepseekStatus.offPeak, true);

  const holidaysCachePath = path.join(dataDir, 'cn-holidays-cache.json');
  assert.ok(fs.existsSync(holidaysCachePath));
  const cached = JSON.parse(fs.readFileSync(holidaysCachePath, 'utf8'));
  assert.ok(Array.isArray(cached.years['2026']));
  assert.ok(Array.isArray(cached.years['2027']));

  // Persisted multi-year cache works offline in a fresh registry.
  const offlineRegistry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn: async () => {
      throw new Error('offline');
    },
    disableAutoSync: true,
  });
  const persisted = offlineRegistry.getDeepSeekStatus(Date.parse('2027-12-31T02:00:00.000Z'));
  assert.equal(persisted.offPeak, true);
  assert.equal(persisted.holidayName, '年末假');

  // Fresh offline registry still has embedded 2026/2027 snapshots.
  const freshOffline = createPricingRegistry({
    dataDir: makeTempDir(t),
    nowFn: () => NOW,
    fetchFn: async () => {
      throw new Error('offline');
    },
    disableAutoSync: true,
  });
  const builtinHoliday = freshOffline.getDeepSeekStatus(Date.parse('2026-10-01T02:00:00.000Z'));
  assert.equal(builtinHoliday.offPeak, true);
  assert.equal(builtinHoliday.reason, 'holiday');
  assert.equal(builtinHoliday.holidayName, '国庆节');
});

/* ------------------------------------------------------------------ */
/* Catalog snapshot + standalone helpers                               */
/* ------------------------------------------------------------------ */

test('getCatalogSnapshot returns required shape with activeModels and allModels metadata', async (t) => {
  const dataDir = makeTempDir(t);
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, disableAutoSync: true });
  const snapshot = registry.getCatalogSnapshot({
    activeModels: [
      { id: 'gpt-6.3-astra', platform: 'GPT' },
      { id: 'deepseek-v4.1-flash-free', platform: 'OPC · Zen' },
      'gemini-4-neon',
    ],
    nowMs: NOW,
  });

  for (const key of [
    'ok',
    'syncedAt',
    'source',
    'stale',
    'holidaySyncedAt',
    'holidayYears',
    'deepseekStatus',
    'activeModels',
    'allModels',
  ]) {
    assert.ok(key in snapshot, `snapshot should include ${key}`);
  }
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.source, 'baseline');
  assert.equal(snapshot.stale, true);
  assert.ok(Array.isArray(snapshot.allModels));
  assert.ok(snapshot.allModels.some((m) => m.canonicalId === 'gpt-6.3-astra'));

  assert.equal(snapshot.activeModels.length, 3);
  const byId = new Map(snapshot.activeModels.map((m) => [m.canonicalId, m]));
  const gpt = byId.get('gpt-6.3-astra');
  assert.equal(gpt.id, 'gpt-6.3-astra');
  assert.equal(gpt.displayName, 'GPT-6.3 Astra');
  assert.equal(gpt.provider, 'openai');
  assert.equal(gpt.platform, 'GPT');
  assert.equal(gpt.in, 8);
  assert.equal(gpt.cache, 0.4);
  assert.equal(gpt.cacheWrite, 10);
  assert.equal(gpt.out, 40);
  assert.equal(gpt.supportsOffPeak, false);
  assert.equal(gpt.peakRate, null);
  assert.equal(gpt.offPeakRate, null);
  assert.equal(gpt.longContextThreshold, 272000);
  assert.deepEqual(gpt.longContextRate, { in: 16, cache: 0.8, cacheWrite: 20, out: 60 });
  assert.equal(gpt.approx, false);
  assert.equal(gpt.source, 'baseline');

  const ds = byId.get('deepseek-v4.1-flash');
  assert.equal(ds.platform, 'OPC · Zen');
  assert.equal(ds.supportsOffPeak, true);
  assert.deepEqual(ds.peakRate, { in: 0.3, cache: 0.006, out: 1.2 });
  assert.deepEqual(ds.offPeakRate, { in: 0.15, cache: 0.003, out: 0.6 });
  // NOW is Beijing 20:00, so effective catalog rate reflects off-peak.
  assert.equal(ds.in, 0.15);
  assert.equal(ds.out, 0.6);
});

test('standalone helpers work without a registry instance', () => {
  assert.equal(normalizePricingModelId('openai/gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.ok(getDefaultPricingRegistry());
  const resolved = resolveModelPricing('gpt-6.2-sol', { timestampMs: NOW });
  assert.equal(resolved.in, 2);
  assert.equal(resolved.source, 'baseline');
  const cost = estimateCallCost({
    model: 'gpt-6.2-sol',
    inTok: 1_000_000,
    outTok: 1_000_000,
    timestampMs: NOW,
  });
  // 1M context > 272k threshold -> long-context rate 4 / 15.
  assert.equal(cost.longContextApplied, true);
  assert.equal(cost.costUsd, 19);
  assert.equal(cost.pricingSource, 'baseline');
});

/* ------------------------------------------------------------------ */
/* Regression tests for dual-axis review findings                      */
/* ------------------------------------------------------------------ */

test('models.dev field-level merge inherits omitted tiers/cache fields from baseline but keeps explicit zero', async (t) => {
  const dataDir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        openai: {
          models: {
            'gpt-6.3-astra': { name: 'GPT-6.3 Astra', cost: { input: 9, output: 45, cache_read: 0.45 } },
            'gpt-6.2-sol': { name: 'GPT-6.2 Sol', cost: { input: 3, output: 11 } },
            'gpt-6-luna': { name: 'GPT-6 Luna', cost: { input: 0.1, output: 0.5, cache_read: 0 } },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });

  const astra = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(astra.source, 'models.dev');
  assert.equal(astra.in, 9);
  assert.equal(astra.cache, 0.45);
  assert.equal(astra.out, 45);
  // Omitted cache_write and tiers are inherited from the baseline.
  assert.equal(astra.cacheWrite, 10);
  assert.equal(astra.longContextThreshold, 272000);
  assert.deepEqual(astra.longContextRate, { in: 16, cache: 0.8, cacheWrite: 20, out: 60 });

  const longCost = registry.estimateCallCost({
    model: 'gpt-6.3-astra',
    inTok: 300_000,
    outTok: 1_000,
    timestampMs: NOW,
  });
  assert.equal(longCost.longContextApplied, true);
  assert.equal(longCost.costUsd, 300_000 / 1e6 * 16 + 1000 / 1e6 * 60);

  const sol = registry.resolveModelPricing('gpt-6.2-sol', { timestampMs: NOW });
  assert.equal(sol.source, 'models.dev');
  assert.equal(sol.cache, 0.1, 'omitted cache_read must inherit baseline cache, not zero');
  assert.equal(sol.cacheWrite, 2.5);
  assert.equal(sol.longContextThreshold, 272000);

  const luna = registry.resolveModelPricing('gpt-6-luna', { timestampMs: NOW });
  assert.equal(luna.cache, 0, 'explicit cache_read=0 must not be overwritten by baseline');
});

test('DeepSeek models.dev peak/off-peak is derived consistently (Flash off-peak base, Pro standard base, cacheWrite scaled)', async (t) => {
  const dataDir = makeTempDir(t);
  let revision = 1;
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      const pro = revision === 1
        ? { input: 0.66, output: 1.98, cache_read: 0.022, cache_write: 0.1 }
        : { input: 0.8, output: 2.4, cache_read: 0.03, cache_write: 0.12 };
      return jsonResponse({
        deepseek: {
          models: {
            'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', cost: pro },
            'deepseek-v4-flash': {
              name: 'DeepSeek V4 Flash',
              cost: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0.3 },
            },
            'deepseek-chat': {
              name: 'DeepSeek Chat',
              cost: { input: 0.27, output: 1.1, cache_read: 0.07 },
            },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });
  const peakTs = Date.parse('2026-12-15T02:00:00.000Z');
  const offPeakTs = Date.parse('2026-12-15T12:00:00.000Z');

  const proPeak = registry.resolveModelPricing('deepseek-v4-pro', { timestampMs: peakTs });
  assert.equal(proPeak.source, 'models.dev');
  assert.deepEqual(proPeak.peakRate, { in: 0.66, cache: 0.022, out: 1.98, cacheWrite: 0.1 });
  assert.deepEqual(proPeak.offPeakRate, { in: 0.33, cache: 0.011, out: 0.99, cacheWrite: 0.05 });
  assert.equal(proPeak.peak.cacheWrite, 0.1);
  assert.equal(proPeak.peakRate.cacheWrite, 0.1);
  assert.equal(proPeak.offPeakRate.cacheWrite, 0.05);
  assert.equal(proPeak.in, 0.66);
  const proOff = registry.resolveModelPricing('deepseek-v4-pro', { timestampMs: offPeakTs });
  assert.equal(proOff.in, 0.33);
  assert.equal(proOff.out, 0.99);

  const flashPeak = registry.resolveModelPricing('deepseek-v4-flash', { timestampMs: peakTs });
  assert.deepEqual(flashPeak.offPeakRate, { in: 0.15, cache: 0.003, out: 0.6, cacheWrite: 0.3 });
  assert.deepEqual(flashPeak.peakRate, { in: 0.3, cache: 0.006, out: 1.2, cacheWrite: 0.6 });
  assert.equal(flashPeak.offPeakRate.cacheWrite, 0.3);
  assert.equal(flashPeak.peakRate.cacheWrite, 0.6);
  assert.equal(flashPeak.peak.cacheWrite, 0.6);
  assert.equal(flashPeak.in, 0.3);
  const flashOff = registry.resolveModelPricing('deepseek-v4-flash', { timestampMs: offPeakTs });
  assert.equal(flashOff.in, 0.15);
  assert.equal(flashOff.cache, 0.003);
  assert.equal(flashOff.out, 0.6);

  const chatPeak = registry.resolveModelPricing('deepseek-chat', { timestampMs: peakTs });
  assert.deepEqual(chatPeak.peakRate, { in: 0.27, cache: 0.07, out: 1.1 });
  assert.deepEqual(chatPeak.offPeakRate, { in: 0.135, cache: 0.035, out: 0.55 });

  // Partial upstream price update derives fresh consistent rates.
  revision = 2;
  await registry.refresh({ force: true, nowMs: NOW });
  const proUpdated = registry.resolveModelPricing('deepseek-v4-pro', { timestampMs: peakTs });
  assert.deepEqual(proUpdated.peakRate, { in: 0.8, cache: 0.03, out: 2.4, cacheWrite: 0.12 });
  assert.deepEqual(proUpdated.offPeakRate, { in: 0.4, cache: 0.015, out: 1.2, cacheWrite: 0.06 });
  assert.equal(proUpdated.peakRate.cacheWrite, 0.12);
  assert.equal(proUpdated.offPeakRate.cacheWrite, 0.06);
});

test('isDeepSeekOffPeak returns both offPeak and isOffPeak consistently', () => {
  const peak = isDeepSeekOffPeak(Date.parse('2026-12-15T02:00:00.000Z'));
  assert.equal(peak.offPeak, false);
  assert.equal(peak.isOffPeak, false);
  const off = isDeepSeekOffPeak(Date.parse('2026-12-15T12:00:00.000Z'));
  assert.equal(off.offPeak, true);
  assert.equal(off.isOffPeak, true);
});

test('fetch timeout prevents hung pricing/holiday requests from stalling refresh', async (t) => {
  const dataDir = makeTempDir(t);
  const registry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchTimeoutMs: 40,
    fetchFn: () => new Promise(() => {}),
    disableAutoSync: true,
  });
  const started = Date.now();
  const res = await registry.refresh({ force: true, nowMs: NOW });
  const elapsed = Date.now() - started;
  assert.equal(res.ok, true);
  assert.equal(res.modelsUpdated, false);
  assert.equal(res.holidaysUpdated, false);
  assert.ok(elapsed < 1000, `refresh should time out quickly, took ${elapsed}ms`);
});

test('per-year holiday failure backoff never hides another year or overwrites last-known-good data', async (t) => {
  const dataDir = makeTempDir(t);
  const urls = [];
  let fail2027 = false;
  const fetchFn = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u === MODELS_DEV_API_URL) return jsonResponse({});
    if (u === CN_HOLIDAY_URLS(2026)[0]) {
      return jsonResponse({
        days: [{ name: '新假', date: '2026-12-15', isOffDay: true }],
      });
    }
    if (u === CN_HOLIDAY_URLS(2027)[0] || u === CN_HOLIDAY_URLS(2027)[1]) {
      if (fail2027) return jsonResponse({}, 404);
      return jsonResponse({
        days: [{ name: '跨年假', date: '2027-12-31', isOffDay: true }],
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });
  assert.equal(
    registry.getDeepSeekStatus(Date.parse('2027-12-31T02:00:00.000Z')).holidayName,
    '跨年假',
  );

  const later = NOW + 8 * 24 * 3600 * 1000;
  fail2027 = true;
  const refresh2 = await registry.refresh({ force: true, nowMs: later });
  assert.equal(refresh2.holidaysUpdated, true);
  // 2027 failure preserved last-known-good holiday data.
  const stillKnown = registry.getDeepSeekStatus(Date.parse('2027-12-31T02:00:00.000Z'));
  assert.equal(stillKnown.offPeak, true);
  assert.equal(stillKnown.holidayName, '跨年假');

  const cached = JSON.parse(fs.readFileSync(path.join(dataDir, 'cn-holidays-cache.json'), 'utf8'));
  assert.ok(cached.yearMeta?.['2027']?.lastFailedAt);
  assert.ok(Array.isArray(cached.years['2027']));

  // Within backoff, neither year is refetched: 2026 is fresh, 2027 recently failed.
  const holidayUrlsBefore = urls.filter((u) => u.includes('holiday-cn')).length;
  const refresh3 = await registry.refresh({ force: false, nowMs: later + 10 * 60 * 1000 });
  assert.equal(refresh3.holidaysUpdated, false);
  assert.equal(
    urls.filter((u) => u.includes('holiday-cn')).length,
    holidayUrlsBefore,
    'backoff should skip failed year and fresh year',
  );
});

test('pricingVersion increments on models sync and override file changes and appears in snapshot', async (t) => {
  const dataDir = makeTempDir(t);
  let revision = 1;
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        openai: {
          models: {
            'gpt-6.3-astra': { name: 'GPT-6.3 Astra', cost: { input: 9 * revision, output: 45 * revision } },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  const v0 = registry.getPricingVersion();
  await registry.refresh({ force: true, nowMs: NOW });
  const v1 = registry.getPricingVersion();
  assert.ok(v1 > v0, 'models sync should bump pricingVersion');

  revision = 2;
  await registry.refresh({ force: true, nowMs: NOW });
  const v2 = registry.getPricingVersion();
  assert.ok(v2 > v1, 'second models sync should bump pricingVersion');

  fs.writeFileSync(
    path.join(dataDir, 'pricing-overrides.json'),
    JSON.stringify({ models: { 'gpt-6.3-astra': { in: 5, out: 25 } } }),
    'utf8',
  );
  registry.reloadOverrides();
  const v3 = registry.getPricingVersion();
  assert.ok(v3 > v2, 'override update should bump pricingVersion');
  const snapshot = registry.getCatalogSnapshot({ nowMs: NOW });
  assert.equal(snapshot.pricingVersion, v3);
  assert.equal(registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW }).source, 'override');
});

/* ------------------------------------------------------------------ */
/* UX v2: releaseDate ordering, dynamic subscriptions, schema v2 cache */
/* ------------------------------------------------------------------ */

test('baseline carries releaseDate metadata and compareModelsNewestFirst sorts newest-first with version tie-break', () => {
  for (const [id, entry] of Object.entries(BUILTIN_PRICING_BASELINE)) {
    assert.match(String(entry.releaseDate || ''), /^\d{4}-\d{2}-\d{2}$/, `${id} releaseDate must be YYYY-MM-DD`);
  }
  for (const id of [
    'gpt-6.3-astra',
    'gpt-5',
    'o4',
    'o3',
    'deepseek-v4.1-flash',
    'gemini-4-neon',
    'claude-opus-5-5',
    'minimax-m3',
  ]) {
    assert.match(String(BUILTIN_PRICING_BASELINE[id]?.releaseDate || ''), /^\d{4}-\d{2}-\d{2}$/, `${id} releaseDate must be YYYY-MM-DD`);
  }
  assert.equal(CACHE_SCHEMA_VERSION, 3);

  const sorted = [
    { canonicalId: 'deepseek-v3', releaseDate: '2025-03-24' },
    { canonicalId: 'gpt-6.3-astra', releaseDate: '2026-11-18' },
    { canonicalId: 'gpt-6.2-sol', releaseDate: '2026-10-20' },
    { canonicalId: 'no-date-model', releaseDate: '' },
  ].sort(compareModelsNewestFirst);
  assert.deepEqual(sorted.map((x) => x.canonicalId), [
    'gpt-6.3-astra',
    'gpt-6.2-sol',
    'deepseek-v3',
    'no-date-model',
  ]);

  const sameDate = ['gpt-5', 'gpt-6.1-sol', 'claude-opus-5-5', 'gpt-6', 'gpt-6.3-astra', 'gpt-4.8']
    .map((id) => ({ canonicalId: id, releaseDate: '2026-01-01' }))
    .sort(compareModelsNewestFirst);
  assert.deepEqual(sameDate.slice(0, 5).map((x) => x.canonicalId), [
    'gpt-6.3-astra',
    'gpt-6.1-sol',
    'gpt-6',
    'claude-opus-5-5',
    'gpt-5',
  ]);
  assert.equal(sameDate[5].canonicalId, 'gpt-4.8');
  assert.equal(compareModelsNewestFirst({ canonicalId: 'b', releaseDate: '2026-01-01' }, { canonicalId: 'a', releaseDate: '2026-01-01' }) > 0, true);
});

test('compactModelsDev preserves releaseDate (release_date / last_updated) and subscription metadata', () => {
  const compacted = __internals.compactModelsDev({
    openai: {
      models: {
        'gpt-6.3-astra': {
          name: 'GPT-6.3 Astra',
          release_date: '2026-12-09',
          cost: { input: 9, output: 45, cache_read: 0.45 },
        },
      },
    },
    deepseek: {
      models: {
        'deepseek-v4.1-flash': {
          name: 'DeepSeek V4.1 Flash',
          last_updated: '2026-11-20T00:00:00Z',
          cost: { input: 0.15, output: 0.6 },
        },
      },
    },
  });
  assert.equal(compacted['gpt-6.3-astra'].releaseDate, '2026-12-09');
  assert.equal(compacted['deepseek-v4.1-flash'].releaseDate, '2026-11-20');
  assert.ok(compacted.subscriptions);
  assert.ok(Array.isArray(compacted.subscriptions.opc));
  assert.ok(Array.isArray(compacted.subscriptions.gpt));
  assert.ok(Array.isArray(compacted.subscriptions.agy));
  assert.ok(compacted.subscriptions.agy.includes('gemini-4-neon'));
  assert.ok(compacted.subscriptions.opc.includes('deepseek-v4.1-flash'));
  assert.ok(compacted.subscriptions.gpt.includes('gpt-6.3-astra'));
  assert.equal(Object.keys(compacted).includes('subscriptions'), false, 'subscriptions must be non-enumerable');
});

test('schema v1 pricing cache without releaseDate is discarded so a fresh models.dev sync runs', async (t) => {
  const dataDir = makeTempDir(t);
  const cachePath = path.join(dataDir, 'pricing-registry-cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      version: 1,
      syncedAt: new Date(NOW).toISOString(),
      source: 'models.dev',
      models: {
        'gpt-6.3-astra': {
          in: 99,
          cache: 1,
          out: 99,
          provider: 'openai',
          displayName: 'Stale',
          source: 'models.dev',
          approx: false,
        },
      },
    }),
    'utf8',
  );

  const staleRegistry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn: async () => jsonResponse({}, 404),
    disableAutoSync: true,
  });
  const staleGpt = staleRegistry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(staleGpt.source, 'baseline');
  assert.equal(staleGpt.in, 8);

  let fetched = 0;
  const freshRegistry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn: async (url) => {
      if (String(url) === MODELS_DEV_API_URL) {
        fetched += 1;
        return jsonResponse({
          openai: {
            models: {
              'gpt-6.3-astra': {
                name: 'GPT-6.3 Astra',
                release_date: '2026-12-10',
                cost: { input: 9, output: 45, cache_read: 0.45 },
              },
            },
          },
        });
      }
      return jsonResponse({}, 404);
    },
    disableAutoSync: true,
  });
  const refresh = await freshRegistry.refresh({ force: false, nowMs: NOW });
  assert.equal(refresh.modelsUpdated, true);
  assert.equal(fetched, 1);
  const updated = freshRegistry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(updated.source, 'models.dev');
  assert.equal(updated.in, 9);
  assert.equal(updated.releaseDate, '2026-12-10');
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.version, 3);
  assert.equal(cached.models['gpt-6.3-astra'].releaseDate, '2026-12-10');
  assert.ok(cached.subscriptions && Array.isArray(cached.subscriptions.opc));
});

test('getCatalogSnapshot sorts newest-first, exposes dynamic subscriptions and provider summary', async (t) => {
  const dataDir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        openai: {
          models: {
            'gpt-6.3-astra': {
              name: 'GPT-6.3 Astra',
              release_date: '2026-12-09',
              cost: { input: 9, output: 45, cache_read: 0.45 },
            },
            'whisper-1': { name: 'Whisper', release_date: '2026-12-01', cost: { input: 1, output: 2 } },
            'text-embedding-3-large': {
              name: 'Embed',
              release_date: '2026-12-01',
              cost: { input: 0.1, output: 0.1 },
            },
            'gpt-5-codex': {
              name: 'GPT-5 Codex',
              release_date: '2026-12-02',
              cost: { input: 1.25, output: 10 },
            },
          },
        },
        'opencode-go': {
          models: {
            'deepseek-v4.1-flash': { name: 'DS Flash', cost: { input: 0.15, output: 0.6 } },
            'totally-unknown-free': { name: 'Unknown', cost: { input: 0, output: 0 } },
          },
        },
        opencode: {
          models: {
            'deepseek-v4.1-flash-free': { name: 'DS Free', cost: { input: 0, output: 0 } },
            'mystery-zero-only': { name: 'Mystery', cost: { input: 0, output: 0 } },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });
  const snap = registry.getCatalogSnapshot({
    activeModels: [
      { id: 'gemini-4-neon', platform: 'AGY' },
      { id: 'gpt-5-codex', platform: 'GPT' },
      { id: 'deepseek-v4.1-flash', platform: 'OPC · Zen' },
      { id: 'gpt-6.3-astra', platform: 'GPT' },
    ],
    nowMs: NOW,
  });

  assert.deepEqual(Object.keys(snap.subscriptions), ['AGY', 'GPT', 'OPC']);
  assert.equal(snap.subscriptions.AGY.id, 'AGY');
  assert.equal(snap.subscriptions.AGY.name, 'Antigravity');
  assert.equal(snap.subscriptions.AGY.subtitle, 'Google AI Pro');
  assert.equal(snap.subscriptions.GPT.name, 'Codex');
  assert.equal(snap.subscriptions.GPT.subtitle, 'ChatGPT Plus');
  assert.equal(snap.subscriptions.OPC.name, 'OpenCode');
  assert.equal(snap.subscriptions.OPC.subtitle, 'OpenCode Go / Zen');

  const verifySorted = (list, label) => {
    const dates = list.map((m) => m.releaseDate).filter(Boolean);
    for (let i = 1; i < dates.length; i += 1) {
      assert.ok(dates[i - 1] >= dates[i], `${label} must be sorted newest-first (${dates[i - 1]} < ${dates[i]})`);
    }
  };
  verifySorted(snap.allModels, 'allModels');
  verifySorted(snap.activeModels, 'activeModels');
  for (const key of ['AGY', 'GPT', 'OPC']) verifySorted(snap.subscriptions[key].models, `subscriptions.${key}`);

  assert.ok(snap.allModels.every((m) => m.id === m.canonicalId && typeof m.releaseDate === 'string'));
  assert.ok(snap.activeModels.every((m) => m.id === m.canonicalId && typeof m.releaseDate === 'string'));
  assert.equal(snap.allModels[0].releaseDate, '2026-12-18');
  assert.equal(snap.allModels[0].canonicalId, 'gemini-helium');
  assert.equal(snap.allModels[snap.allModels.length - 1].releaseDate, '2025-03-24');

  const gptIds = snap.subscriptions.GPT.models.map((m) => m.canonicalId);
  assert.ok(gptIds.includes('gpt-6.3-astra'));
  assert.ok(gptIds.includes('gpt-5-codex'));
  assert.equal(gptIds.includes('whisper-1'), false);
  assert.equal(gptIds.includes('text-embedding-3-large'), false);

  const opcIds = snap.subscriptions.OPC.models.map((m) => m.canonicalId);
  assert.ok(opcIds.includes('deepseek-v4.1-flash'));
  assert.ok(opcIds.includes('deepseek-v4-flash'));
  assert.ok(opcIds.includes('claude-haiku-5-5'));
  assert.equal(opcIds.includes('totally-unknown-free'), false);
  assert.equal(opcIds.includes('mystery-zero-only'), false);
  const ds = snap.subscriptions.OPC.models.find((m) => m.canonicalId === 'deepseek-v4.1-flash');
  assert.ok(ds.in > 0 && ds.out > 0, 'OPC prices must resolve from canonical upstream, never $0');

  const agyIds = snap.subscriptions.AGY.models.map((m) => m.canonicalId);
  for (const id of [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ]) {
    assert.ok(agyIds.includes(id), `AGY pool missing ${id}`);
  }

  assert.deepEqual(
    snap.providers.slice(0, 10).map((p) => p.id),
    ['openai', 'anthropic', 'google', 'deepseek', 'minimax', 'xai', 'alibaba', 'moonshotai', 'zhipuai', 'xiaomi'],
  );
  const openProvider = snap.providers.find((p) => p.id === 'openai');
  assert.ok(openProvider && openProvider.count >= 1);
  assert.ok(openProvider.name === 'OpenAI');
});

test('models.dev and override entries without release_date inherit baseline releaseDate and stay newest-first', async (t) => {
  const dataDir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        openai: {
          models: {
            'gpt-6.3-astra': {
              name: 'GPT-6.3 Astra',
              cost: { input: 9, output: 45, cache_read: 0.45 },
            },
            'gpt-6-luna': {
              name: 'GPT-6 Luna',
              cost: { input: 0.1, output: 0.5 },
            },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });

  const expectedAstraDate = BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].releaseDate;
  const astra = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(astra.source, 'models.dev');
  assert.equal(astra.releaseDate, expectedAstraDate, 'missing models.dev release_date must inherit baseline');
  const expectedLunaDate = BUILTIN_PRICING_BASELINE['gpt-6-luna'].releaseDate;
  const luna = registry.resolveModelPricing('gpt-6-luna', { timestampMs: NOW });
  assert.equal(luna.releaseDate, expectedLunaDate);

  const snap = registry.getCatalogSnapshot({ nowMs: NOW });
  const astraIdx = snap.allModels.findIndex((m) => m.canonicalId === 'gpt-6.3-astra');
  const lunaIdx = snap.allModels.findIndex((m) => m.canonicalId === 'gpt-6-luna');
  assert.ok(astraIdx >= 0 && lunaIdx >= 0);
  assert.ok(astraIdx < lunaIdx, 'gpt-6.3-astra should remain sorted ahead of older gpt-6-luna');

  fs.writeFileSync(
    path.join(dataDir, 'pricing-overrides.json'),
    JSON.stringify({
      models: {
        'gpt-6.3-astra': { in: 9, cache: 0.45, out: 45 },
      },
    }),
    'utf8',
  );
  registry.reloadOverrides();
  const overridden = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(overridden.source, 'override');
  assert.equal(overridden.releaseDate, expectedAstraDate, 'override without releaseDate must inherit baseline');

  const snap2 = registry.getCatalogSnapshot({ nowMs: NOW });
  const astraEntry = snap2.allModels.find((m) => m.canonicalId === 'gpt-6.3-astra');
  assert.equal(astraEntry.releaseDate, expectedAstraDate);
  const astraIdx2 = snap2.allModels.findIndex((m) => m.canonicalId === 'gpt-6.3-astra');
  const lunaIdx2 = snap2.allModels.findIndex((m) => m.canonicalId === 'gpt-6-luna');
  assert.ok(astraIdx2 < lunaIdx2);
});

test('AGY subscription dynamically discovers next-gen Gemini 4 and Claude Opus/Sonnet 5 models from models.dev', async (t) => {
  const compacted = __internals.compactModelsDev({
    google: {
      models: {
        'gemini-4-xenon': {
          name: 'Gemini 4 Xenon',
          release_date: '2026-12-10',
          cost: { input: 4, output: 20, cache_read: 0.2 },
        },
        'gemini-2.5-pro': { name: 'Gemini 2.5 Pro', cost: { input: 1.25, output: 10 } },
      },
    },
    anthropic: {
      models: {
        'claude-opus-5-6': {
          name: 'Claude Opus 5.6',
          release_date: '2026-12-11',
          cost: { input: 4, output: 20, cache_read: 0.2 },
        },
        'claude-sonnet-5-6': {
          name: 'Claude Sonnet 5.6',
          cost: { input: 2, output: 10 },
        },
        'claude-sonnet-4-6': { name: 'Claude Sonnet 4.6', cost: { input: 3, output: 15 } },
        'claude-haiku-5-5': { name: 'Claude Haiku 5.5', cost: { input: 1, output: 5 } },
      },
    },
  });
  assert.ok(compacted.subscriptions.agy.includes('gemini-4-xenon'));
  assert.ok(compacted.subscriptions.agy.includes('claude-opus-5-6'));
  assert.ok(compacted.subscriptions.agy.includes('claude-sonnet-5-6'));
  for (const legacy of ['gemini-2.5-pro', 'claude-sonnet-4-6', 'claude-haiku-5-5']) {
    assert.equal(compacted.subscriptions.agy.includes(legacy), false, `${legacy} must not join AGY dynamically`);
  }

  const dataDir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        google: {
          models: {
            'gemini-4-xenon': {
              name: 'Gemini 4 Xenon',
              release_date: '2026-12-10',
              cost: { input: 4, output: 20, cache_read: 0.2 },
            },
            'gemini-2.5-pro': { name: 'Gemini 2.5 Pro', cost: { input: 1.25, output: 10 } },
          },
        },
        anthropic: {
          models: {
            'claude-opus-5-6': {
              name: 'Claude Opus 5.6',
              release_date: '2026-12-11',
              cost: { input: 4, output: 20, cache_read: 0.2 },
            },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });
  const snap = registry.getCatalogSnapshot({ nowMs: NOW });
  const agyIds = snap.subscriptions.AGY.models.map((m) => m.canonicalId);
  assert.ok(agyIds.includes('gemini-4-xenon'), 'newly synced Gemini 4 model should appear in 我的订阅 AGY');
  assert.ok(agyIds.includes('claude-opus-5-6'), 'newly synced Claude Opus 5 model should appear in 我的订阅 AGY');
  assert.equal(agyIds.includes('gemini-2.5-pro'), false);
});

test('subscriptions stay a subset of allModels and providers counts for offline prefix-fallback models', (t) => {
  const dataDir = makeTempDir(t);
  const registry = createPricingRegistry({
    dataDir,
    nowFn: () => NOW,
    fetchFn: async () => jsonResponse({}, 404),
    disableAutoSync: true,
  });
  const snap = registry.getCatalogSnapshot({
    activeModels: [{ id: 'gpt-5-mini', platform: 'GPT' }],
    nowMs: NOW,
  });
  const allIds = snap.allModels.map((m) => m.canonicalId);
  assert.ok(allIds.includes('gpt-5-mini'), 'observed prefix-fallback model must be present in allModels');
  assert.ok(
    snap.subscriptions.GPT.models.some((m) => m.canonicalId === 'gpt-5-mini'),
    'observed prefix-fallback model should appear in GPT subscription',
  );
  assert.ok(snap.allModels.some((m) => m.canonicalId === 'gpt-5-mini' && m.provider === 'openai'));
  const openaiProvider = snap.providers.find((p) => p.id === 'openai');
  assert.equal(
    openaiProvider.count,
    snap.allModels.filter((m) => m.provider === 'openai').length,
    'providers openai count must include the prefix-fallback model',
  );
  for (const key of ['AGY', 'GPT', 'OPC']) {
    for (const model of snap.subscriptions[key].models) {
      assert.ok(allIds.includes(model.canonicalId), `${key} model ${model.canonicalId} missing from allModels`);
    }
  }
});

test('first-party live subscription parsers parse agy models, codex models_cache.json, and opencode models', (t) => {
  const agyParsed = parseAgyModelsOutput(`
Fetching available models...
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-low\tGemini Neon (Low)
gemini-helium-high\tGemini Helium (High)
gemini-helium-xhigh\tGemini Helium (XHigh)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
`);
  assert.deepEqual(agyParsed, ['gemini-4-neon', 'gemini-helium', 'claude-opus-5-5']);

  const codexDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', visibility: 'list' },
        { slug: 'gpt-6.2-sol', visibility: 'list' },
        { slug: 'gpt-reserve', visibility: 'hide' },
      ],
    }),
    'utf8',
  );
  assert.deepEqual(readCodexLiveModels(codexDir), ['gpt-6.3-astra', 'gpt-6.2-sol']);

  const opcParsed = parseOpenCodeModelsOutput(`
opencode-go/deepseek-v4.1-flash
opencode-go/deepseek-v4.1-flash-fast
opencode-go/minimax-m4
opencode/deepseek-v4.1-flash-free
opencode/big-pickle
anthropic/claude-opus-5-5
`);
  assert.deepEqual(opcParsed, ['deepseek-v4.1-flash', 'minimax-m4', 'big-pickle']);
});

test('parseAgyModelsDetailed extracts live official display names, strips effort qualifiers, keeps first seen label, and supports future renames', () => {
  const detailed = parseAgyModelsDetailed(`
Fetching available models...
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-argon-high\tGemini Argon (High)
gemini-helium-high\tGemini Helium (High)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
gemini-4-neon-xhigh\tGemini Nova (XHigh)
`);
  assert.deepEqual(detailed.models, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-helium',
    'gemini-4-hydrogen',
    'claude-opus-5-5',
  ]);
  assert.equal(detailed.displayNames['gemini-4-neon'], 'Gemini Neon', 'first seen non-empty label wins for canonical ID');
  assert.equal(detailed.displayNames['gemini-4-carbon'], 'Gemini Carbon');
  assert.equal(detailed.displayNames['gemini-4-argon'], 'Gemini Argon');
  assert.equal(detailed.displayNames['gemini-helium'], 'Gemini Helium');
  assert.equal(detailed.displayNames['gemini-4-hydrogen'], 'Gemini Hydrogen');
  assert.equal(detailed.displayNames['claude-opus-5-5'], 'Claude Opus 5.5');
  assert.equal(detailed.displayNames['gemini-pro-orchestrator-neon'], undefined);

  const renamed = parseAgyModelsDetailed('gemini-4-neon-high\tGemini Nova (High)\ngemini-4-neon-low\tGemini Nova (Low)\n');
  assert.deepEqual(renamed.models, ['gemini-4-neon']);
  assert.equal(renamed.displayNames['gemini-4-neon'], 'Gemini Nova');

  const unlabeled = parseAgyModelsDetailed('gemini-4-neon-high\n');
  assert.deepEqual(unlabeled.models, ['gemini-4-neon']);
  assert.equal(unlabeled.displayNames['gemini-4-neon'], undefined);

  assert.deepEqual(parseAgyModelsOutput('gemini-4-neon-high\tGemini Neon (High)\n'), ['gemini-4-neon']);
});

test('readCodexLiveModelsDetailed extracts official Codex display names and ignores slug echoes and hidden entries', (t) => {
  const codexDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', visibility: 'list', display_name: 'GPT-6.3 Astra Live' },
        { slug: 'gpt-6.2-sol', visibility: 'list', name: 'GPT-6.2 Sol' },
        { slug: 'gpt-5', visibility: 'list', display_name: 'gpt-5' },
        { slug: 'gpt-6-luna', visibility: 'list', display_name: '   ' },
        { slug: 'gpt-reserve', visibility: 'hide', display_name: 'GPT Reserve' },
      ],
    }),
    'utf8',
  );
  const detailed = readCodexLiveModelsDetailed(codexDir);
  assert.deepEqual(detailed.models, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-5', 'gpt-6-luna']);
  assert.equal(detailed.displayNames['gpt-6.3-astra'], 'GPT-6.3 Astra Live');
  assert.equal(detailed.displayNames['gpt-6.2-sol'], 'GPT-6.2 Sol');
  assert.equal(detailed.displayNames['gpt-5'], undefined);
  assert.equal(detailed.displayNames['gpt-6-luna'], undefined);
  assert.equal(detailed.displayNames['gpt-reserve'], undefined);
  assert.deepEqual(readCodexLiveModels(codexDir), detailed.models);
  assert.deepEqual(readCodexLiveModelsDetailed(null), { models: [], displayNames: {} });
});

test('createPricingRegistry surfaces live official AGY/Codex display names while preserving exact baseline pricing and persists displayNames across disk reload', async (t) => {
  const dataDir = makeTempDir(t);
  const codexDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', visibility: 'list', display_name: 'GPT-6.3 Astra Live' },
        { slug: 'gpt-6.2-sol', visibility: 'list' },
      ],
    }),
    'utf8',
  );
  const liveSubExec = async (cmd) => {
    if (cmd === 'agy') {
      return {
        stdout: [
          'gemini-4-neon-high\tGemini Neon (High)',
          'gemini-4-carbon-medium\tGemini Carbon (Medium)',
          'gemini-4-argon-high\tGemini Argon (High)',
          'gemini-helium-high\tGemini Helium (High)',
          'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
          'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
        ].join('\n'),
      };
    }
    if (cmd === 'opencode') return { stdout: '' };
    return { stdout: '' };
  };

  const registry = createPricingRegistry({
    dataDir,
    codexDir,
    liveSubExec,
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });
  const snap = registry.getCatalogSnapshot({ nowMs: NOW });
  const byId = new Map(snap.allModels.map((m) => [m.canonicalId, m]));

  const expected = {
    'gemini-4-neon': { displayName: 'Gemini Neon', in: 3, cache: 0.15, out: 15 },
    'gemini-4-carbon': { displayName: 'Gemini Carbon', in: 4, cache: 0.2, out: 20 },
    'gemini-4-argon': { displayName: 'Gemini Argon', in: 4, cache: 0.2, out: 20 },
    'gemini-helium': { displayName: 'Gemini Helium', in: 1.5, cache: 0.075, out: 7.5 },
    'gemini-4-hydrogen': { displayName: 'Gemini Hydrogen', in: 1.5, cache: 0.075, out: 7.5 },
    'claude-opus-5-5': { displayName: 'Claude Opus 5.5', in: 4, cache: 0.2, out: 20 },
  };
  for (const [id, exp] of Object.entries(expected)) {
    const entry = byId.get(id);
    assert.ok(entry, `${id} must exist in allModels`);
    assert.equal(entry.displayName, exp.displayName, `${id} displayName must come from live official agy models`);
    assert.equal(entry.in, exp.in);
    assert.equal(entry.cache, exp.cache);
    assert.equal(entry.out, exp.out);
    assert.equal(entry.approx, false, `${id} must keep exact official pricing (approx: false)`);
    assert.equal(entry.source, 'baseline');
  }
  const agyNeon = snap.subscriptions.AGY.models.find((m) => m.canonicalId === 'gemini-4-neon');
  assert.ok(agyNeon);
  assert.equal(agyNeon.displayName, 'Gemini Neon');

  const gptAstra = byId.get('gpt-6.3-astra');
  assert.ok(gptAstra);
  assert.equal(gptAstra.displayName, 'GPT-6.3 Astra Live');
  assert.equal(gptAstra.in, 8);
  assert.equal(gptAstra.cache, 0.4);
  assert.equal(gptAstra.out, 40);
  assert.equal(gptAstra.approx, false);

  const cachePath = path.join(dataDir, 'subscription-models-cache.json');
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.version, 3);
  assert.equal(cached.displayNames['gemini-4-neon'], 'Gemini Neon');
  assert.equal(cached.displayNames['gpt-6.3-astra'], 'GPT-6.3 Astra Live');

  // Brand-new offline registry restores persisted displayNames without live CLI/cache access.
  const restored = createPricingRegistry({
    dataDir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW + 1000,
    fetchFn: null,
    disableAutoSync: true,
  });
  const restoredSnap = restored.getCatalogSnapshot({ nowMs: NOW + 1000 });
  const restoredById = new Map(restoredSnap.allModels.map((m) => [m.canonicalId, m]));
  for (const [id, exp] of Object.entries(expected)) {
    const entry = restoredById.get(id);
    assert.ok(entry);
    assert.equal(entry.displayName, exp.displayName);
    assert.equal(entry.in, exp.in);
    assert.equal(entry.cache, exp.cache);
    assert.equal(entry.out, exp.out);
    assert.equal(entry.approx, false);
  }
  const restoredAstra = restoredById.get('gpt-6.3-astra');
  assert.ok(restoredAstra);
  assert.equal(restoredAstra.displayName, 'GPT-6.3 Astra Live');
  assert.equal(restoredAstra.in, 8);
  assert.equal(restoredAstra.out, 40);
});

test('live official displayName renames never alter exact models.dev pricing lookup', async (t) => {
  const dataDir = makeTempDir(t);
  const fetchFn = async () =>
    jsonResponse({
      google: {
        models: {
          'gemini-4-neon': {
            id: 'gemini-4-neon',
            name: 'Gemini Neon API Label',
            release_date: '2026-12-01',
            cost: { input: 3.2, output: 16, cache_read: 0.16 },
          },
        },
      },
    });
  const liveSubExec = async (cmd) => {
    if (cmd === 'agy') return { stdout: 'gemini-4-neon-high\tGemini Nova (High)\n' };
    if (cmd === 'opencode') return { stdout: '' };
    return { stdout: '' };
  };
  const registry = createPricingRegistry({
    dataDir,
    codexDir: null,
    liveSubExec,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });
  const snap = registry.getCatalogSnapshot({ nowMs: NOW });
  const neon = snap.allModels.find((m) => m.canonicalId === 'gemini-4-neon');
  assert.ok(neon);
  assert.equal(neon.displayName, 'Gemini Nova', 'live official agy label wins for displayName');
  assert.equal(neon.source, 'models.dev');
  assert.equal(neon.approx, false, 'models.dev pricing must remain exact after live rename');
  assert.equal(neon.in, 3.2);
  assert.equal(neon.cache, 0.16);
  assert.equal(neon.out, 16);
  const agyNeon = snap.subscriptions.AGY.models.find((m) => m.canonicalId === 'gemini-4-neon');
  assert.ok(agyNeon);
  assert.equal(agyNeon.displayName, 'Gemini Nova');
  assert.equal(agyNeon.in, 3.2);
  assert.equal(agyNeon.out, 16);
});

test('createPricingRegistry refreshes real-time AGY/GPT/OPC subscriptions, persists cache, and excludes gateway-only models from OPC', async (t) => {
  const dataDir = makeTempDir(t);
  const codexDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', visibility: 'list' },
        { slug: 'gpt-6.2-sol', visibility: 'list' },
        { slug: 'gpt-reserve', visibility: 'hide' },
      ],
    }),
    'utf8',
  );
  const liveSubExec = async (cmd) => {
    if (cmd === 'agy') {
      return {
        stdout: 'gemini-helium-high\tGemini Helium (High)\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n',
      };
    }
    if (cmd === 'opencode') {
      return {
        stdout: 'opencode-go/deepseek-v4.1-flash\nopencode/deepseek-v4.1-flash-free\nopencode/big-pickle\n',
      };
    }
    return { stdout: '' };
  };

  const registry = createPricingRegistry({
    dataDir,
    codexDir,
    liveSubExec,
    nowFn: () => NOW,
    fetchFn: async () => jsonResponse({}, 404),
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });
  const snap = registry.getCatalogSnapshot({ nowMs: NOW });

  assert.equal(snap.subscriptions.AGY.source, 'cli');
  assert.deepEqual(
    snap.subscriptions.AGY.models.map((m) => m.canonicalId),
    ['gemini-helium', 'gemini-4-neon', 'claude-opus-5-5'],
  );
  assert.equal(snap.subscriptions.GPT.source, 'codex_cache');
  assert.deepEqual(
    snap.subscriptions.GPT.models.map((m) => m.canonicalId),
    ['gpt-6.3-astra', 'gpt-6.2-sol'],
  );
  assert.equal(snap.subscriptions.OPC.source, 'cli');
  assert.deepEqual(
    snap.subscriptions.OPC.models.map((m) => m.canonicalId),
    ['deepseek-v4.1-flash'],
    'OPC live list must keep priced Go/Zen models and drop unpriced placeholders & gateway-only Astra',
  );
  assert.ok(snap.subscriptionsSyncedAt);
  assert.ok(fs.existsSync(path.join(dataDir, 'subscription-models-cache.json')));

  // Reloading a brand-new offline registry from disk must restore all 3 live subscription lists & sources.
  const restored = createPricingRegistry({
    dataDir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW + 1000,
    fetchFn: null,
    disableAutoSync: true,
  });
  const restoredSnap = restored.getCatalogSnapshot({ nowMs: NOW + 1000 });
  assert.equal(restoredSnap.subscriptions.AGY.source, 'cli');
  assert.deepEqual(
    restoredSnap.subscriptions.AGY.models.map((m) => m.canonicalId),
    ['gemini-helium', 'gemini-4-neon', 'claude-opus-5-5'],
  );
  assert.equal(restoredSnap.subscriptions.GPT.source, 'codex_cache');
  assert.deepEqual(
    restoredSnap.subscriptions.GPT.models.map((m) => m.canonicalId),
    ['gpt-6.3-astra', 'gpt-6.2-sol'],
  );
  assert.equal(restoredSnap.subscriptions.OPC.source, 'cli');
  assert.deepEqual(
    restoredSnap.subscriptions.OPC.models.map((m) => m.canonicalId),
    ['deepseek-v4.1-flash'],
  );
});

test('pricing handles -fast/-ultra-fast suffixes consistently, rejects CLI error text, isolates per-platform TTL/backoff, and guards concurrent refresh order', async (t) => {
  // 1. -fast / -ultra-fast pricing consistency with catalog parsing (while preserving exact -fast models if upstream defines them).
  const priceReg = createPricingRegistry({
    dataDir: makeTempDir(t),
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  const peakTs = Date.parse('2026-12-17T02:00:00.000Z'); // 10:00 BJ weekday (peak)
  const offPeakTs = Date.parse('2026-12-17T14:00:00.000Z'); // 22:00 BJ weekday (off-peak)
  const fastPeak = priceReg.estimateCallCost({
    model: 'opencode-go/deepseek-v4.1-flash-fast',
    inTok: 1_000_000,
    timestampMs: peakTs,
  });
  const ultraOff = priceReg.estimateCallCost({
    model: 'opencode-go/deepseek-v4.1-flash-ultra-fast',
    inTok: 1_000_000,
    timestampMs: offPeakTs,
  });
  assert.equal(fastPeak.rate.in, 0.3);
  assert.equal(fastPeak.pricingSource, 'baseline');
  assert.equal(ultraOff.rate.in, 0.15);
  assert.equal(ultraOff.offPeak, true);

  // 2. parseAgyModelsOutput must ignore plain English error lines.
  assert.deepEqual(
    parseAgyModelsOutput('Error fetching models\nWarning: proxy unreachable\nUsage: agy models\n'),
    [],
  );

  // 3. Per-platform TTL & failure backoff: GPT succeeding must NOT renew failed AGY/OPC TTL,
  // and failed CLIs must preserve prior cached list + wait 5m backoff before retrying.
  const dataDir = makeTempDir(t);
  const codexDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'gpt-6.3-astra', visibility: 'list' }] }),
    'utf8',
  );
  let failClis = false;
  const cliCalls = [];
  const reg = createPricingRegistry({
    dataDir,
    codexDir,
    liveSubExec: async (cmd) => {
      cliCalls.push(cmd);
      if (failClis) throw new Error('cli failed');
      if (cmd === 'agy') return { stdout: 'gemini-helium-high\tGemini Helium\n' };
      if (cmd === 'opencode') return { stdout: 'opencode-go/deepseek-v4.1-flash\n' };
      return { stdout: '' };
    },
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: false,
  });

  // Initial sync succeeds for all 3 platforms.
  await reg.ensureFresh({ nowMs: NOW });
  assert.deepEqual(cliCalls, ['agy', 'opencode']);

  // After 6h+1ms, AGY & OPC fail while GPT succeeds -> prior AGY/OPC lists preserved, backoff active.
  failClis = true;
  const t6h = NOW + 6 * 3600 * 1000 + 1000;
  await reg.ensureFresh({ nowMs: t6h });
  assert.equal(cliCalls.length, 4);
  const snapAfterFail = reg.getCatalogSnapshot({ nowMs: t6h });
  assert.deepEqual(
    snapAfterFail.subscriptions.AGY.models.map((m) => m.canonicalId),
    ['gemini-helium'],
    'failed CLI refresh must preserve prior valid cached list',
  );

  // 1 minute later (inside 5m failure backoff): must NOT hammer failed CLIs.
  await reg.ensureFresh({ nowMs: t6h + 60 * 1000 });
  assert.equal(cliCalls.length, 4, 'within 5m failure backoff, failed CLIs must not be retried');

  // 6 minutes later (past 5m backoff): failed AGY & OPC retry even though GPT succeeded at t6h!
  failClis = false;
  await reg.ensureFresh({ nowMs: t6h + 6 * 60 * 1000 });
  assert.equal(cliCalls.length, 6, 'failed AGY/OPC must retry after backoff without waiting 6h for GPT');

  // 4. disableAutoSync: true must prevent ensureFresh() from calling fetchFn or liveSubExec.
  let autoCalled = 0;
  const disabledReg = createPricingRegistry({
    dataDir: makeTempDir(t),
    codexDir,
    fetchFn: async () => {
      autoCalled += 1;
      return jsonResponse({}, 404);
    },
    liveSubExec: async () => {
      autoCalled += 1;
      return { stdout: '' };
    },
    disableAutoSync: true,
    nowFn: () => NOW,
  });
  const autoRes = await disabledReg.ensureFresh({ nowMs: NOW });
  assert.equal(autoRes, null);
  assert.equal(autoCalled, 0, 'disableAutoSync: true must reliably disable ensureFresh()');

  // 5. Concurrent refresh ordering: slower background refresh must NOT overwrite newer force refresh.
  let resolveSlowAgy;
  let callIndex = 0;
  const raceReg = createPricingRegistry({
    dataDir: makeTempDir(t),
    codexDir: null,
    fetchFn: null,
    disableAutoSync: true,
    nowFn: () => NOW,
    liveSubExec: async (cmd) => {
      if (cmd !== 'agy') return { stdout: '' };
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise((resolve) => {
          resolveSlowAgy = () => resolve({ stdout: 'gemini-4-neon-high\tOld\n' });
        });
      }
      return { stdout: 'gemini-helium-high\tNew\n' };
    },
  });
  const bgPromise = raceReg.refresh({ force: false, nowMs: NOW });
  const forcePromise = raceReg.refresh({ force: true, nowMs: NOW + 5000 });
  await forcePromise;
  resolveSlowAgy();
  await bgPromise;
  const raceSnap = raceReg.getCatalogSnapshot({ nowMs: NOW + 5000 });
  assert.deepEqual(
    raceSnap.subscriptions.AGY.models.map((m) => m.canonicalId),
    ['gemini-helium'],
    'earlier background refresh resolving late must not overwrite newer force refresh',
  );
});

test('liveDisplayNames prunes stale entries on subsequent successful sync and honors explicit user override displayName', async (t) => {
  const NOW = Date.parse('2026-12-20T05:00:00Z');
  const dataDir = makeTempDir(t);
  let agyStdout = 'gemini-4-neon-high\tGemini TempName (High)\ngemini-4-carbon-high\tGemini Carbon Live (High)\n';

  const reg = createPricingRegistry({
    dataDir,
    codexDir: null,
    fetchFn: null,
    disableAutoSync: true,
    nowFn: () => NOW,
    liveSubExec: async (cmd) => (cmd === 'agy' ? { stdout: agyStdout } : { stdout: '' }),
  });

  await reg.refresh({ force: true, nowMs: NOW });
  let snap = reg.getCatalogSnapshot({ nowMs: NOW });
  assert.equal(snap.allModels.find((m) => m.canonicalId === 'gemini-4-neon')?.displayName, 'Gemini TempName');
  assert.equal(snap.allModels.find((m) => m.canonicalId === 'gemini-4-carbon')?.displayName, 'Gemini Carbon Live');

  // Next successful AGY sync drops gemini-4-carbon and stops providing a custom label for gemini-4-neon:
  // stale liveDisplayNames must be pruned rather than lingering forever.
  agyStdout = 'gemini-4-neon-high\n';
  await reg.refresh({ force: true, nowMs: NOW + 60_000 });
  snap = reg.getCatalogSnapshot({ nowMs: NOW + 60_000 });
  assert.equal(snap.allModels.find((m) => m.canonicalId === 'gemini-4-neon')?.displayName, 'Gemini Neon');
  assert.equal(snap.allModels.find((m) => m.canonicalId === 'gemini-4-carbon')?.displayName, 'Gemini Carbon');

  // Explicit user override displayName matching humanizeModelId ("Gemini 4 Neon") must still win over live name.
  agyStdout = 'gemini-4-neon-high\tGemini Neon (High)\n';
  await reg.refresh({ force: true, nowMs: NOW + 120_000 });
  fs.writeFileSync(
    path.join(dataDir, 'pricing-overrides.json'),
    JSON.stringify({
      models: {
        'gemini-4-neon': { in: 3, cache: 0.15, out: 15, displayName: 'Gemini 4 Neon' },
      },
    }),
    'utf8',
  );
  reg.reloadOverrides();
  snap = reg.getCatalogSnapshot({ nowMs: NOW + 120_000 });
  assert.equal(
    snap.allModels.find((m) => m.canonicalId === 'gemini-4-neon')?.displayName,
    'Gemini 4 Neon',
    'explicit override displayName equal to humanizeModelId must not be overwritten by liveDisplayNames',
  );
});

/* ------------------------------------------------------------------ */
/* Dynamic bidirectional model lookup + formatModelDisplayName         */
/* ------------------------------------------------------------------ */

test('dynamic lookup rank 1: new models.dev IDs win immediately over legacy static aliases', async (t) => {
  const dataDir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        google: {
          models: {
            'gemini-neon': {
              name: 'Gemini Neon',
              release_date: '2027-01-05',
              cost: { input: 7, output: 35, cache_read: 0.7 },
            },
            'gemini-5-neon': {
              name: 'Gemini 5 Neon',
              release_date: '2027-02-05',
              cost: { input: 9, output: 45, cache_read: 0.9 },
            },
          },
        },
        xai: {
          models: {
            'grok-next': {
              name: 'Grok Next',
              release_date: '2027-01-15',
              cost: { input: 5, output: 25 },
            },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({
    dataDir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });

  const compacted = __internals.compactModelsDev({
    google: {
      models: {
        'gemini-neon': { name: 'Gemini Neon', cost: { input: 7, output: 35 } },
      },
    },
  });
  assert.ok(compacted['gemini-neon'], 'new models.dev key must be stored as-is, never rewritten by legacy aliases');

  const rawNewId = registry.resolveModelPricing('gemini-neon', { timestampMs: NOW });
  assert.equal(rawNewId.source, 'models.dev');
  assert.equal(rawNewId.canonicalId, 'gemini-neon');
  assert.equal(rawNewId.id, 'gemini-neon');
  assert.equal(rawNewId.in, 7);
  assert.equal(rawNewId.out, 35);

  const friendlyNewLabel = registry.resolveModelPricing('Gemini Neon (High)', { timestampMs: NOW });
  assert.equal(friendlyNewLabel.source, 'models.dev');
  assert.equal(friendlyNewLabel.canonicalId, 'gemini-neon', 'friendly label must not be locked to legacy gemini-4-neon');
  assert.equal(friendlyNewLabel.in, 7);
  assert.equal(friendlyNewLabel.out, 35);

  const prefixedNewId = registry.resolveModelPricing('google/gemini-5-neon', { timestampMs: NOW });
  assert.equal(prefixedNewId.source, 'models.dev');
  assert.equal(prefixedNewId.canonicalId, 'gemini-5-neon');
  assert.equal(prefixedNewId.in, 9);
  assert.equal(prefixedNewId.out, 45);

  const otherVendor = registry.resolveModelPricing('xai/grok-next', { timestampMs: NOW });
  assert.equal(otherVendor.source, 'models.dev');
  assert.equal(otherVendor.canonicalId, 'grok-next');
  assert.equal(otherVendor.in, 5);
  assert.equal(otherVendor.out, 25);
});

test('dynamic lookup rank 2: models.dev renamed official display name resolves via modelsDevNameToId', async (t) => {
  const dataDir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        google: {
          models: {
            'gemini-4-neon': {
              name: 'Gemini Nova',
              release_date: '2026-12-20',
              cost: { input: 6, output: 30, cache_read: 0.6 },
            },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({
    dataDir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });

  const renamed = registry.resolveModelPricing('Gemini Nova (High)', { timestampMs: NOW });
  assert.equal(renamed.source, 'models.dev');
  assert.equal(renamed.canonicalId, 'gemini-4-neon');
  assert.equal(renamed.in, 6);
  assert.equal(renamed.out, 30);
  assert.equal(renamed.displayName, 'Gemini Nova');
});

test('dynamic lookup rank 3: agy live display rename resolves via liveCliNameToId', async (t) => {
  const dataDir = makeTempDir(t);
  const liveSubExec = async (cmd) => {
    if (cmd === 'agy') {
      return {
        stdout: [
          'gemini-4-neon-high\tGemini Nova (High)',
          'gemini-4-hydrogen-high\tGemini Oxygen (High)',
        ].join('\n'),
      };
    }
    return { stdout: '' };
  };
  const registry = createPricingRegistry({
    dataDir,
    codexDir: null,
    liveSubExec,
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });

  const neon = registry.resolveModelPricing('Gemini Nova (High)', { timestampMs: NOW });
  assert.equal(neon.source, 'baseline');
  assert.equal(neon.canonicalId, 'gemini-4-neon');
  assert.equal(neon.in, 3);
  assert.equal(neon.out, 15);
  assert.equal(neon.displayName, 'Gemini Nova');

  const hydrogen = registry.resolveModelPricing('gemini oxygen (medium)', { timestampMs: NOW });
  assert.equal(hydrogen.canonicalId, 'gemini-4-hydrogen');
  assert.equal(hydrogen.in, 1.5);
  assert.equal(hydrogen.out, 7.5);
  assert.equal(hydrogen.displayName, 'Gemini Oxygen');
});

test('formatModelDisplayName handles legacy labels, bare IDs, free suffixes, Orchestrator and unknown models', () => {
  assert.equal(formatModelDisplayName(''), '');
  assert.equal(formatModelDisplayName(null), '');
  assert.equal(formatModelDisplayName('   '), '');
  assert.equal(formatModelDisplayName('Gemini 4 Neon (High)'), 'Gemini Neon (High)');
  assert.equal(formatModelDisplayName('Gemini 4 Hydrogen (High)'), 'Gemini Hydrogen (High)');
  assert.equal(formatModelDisplayName('gpt-6.3-astra'), 'GPT-6.3 Astra');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash-free'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(formatModelDisplayName('opencode/deepseek-v4.1-flash:free'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(formatModelDisplayName('Orchestrator (Neon · High)'), 'Orchestrator (Neon · High)');
  assert.equal(formatModelDisplayName('Orchestrator (Carbon)'), 'Orchestrator (Carbon)');
  assert.equal(formatModelDisplayName('gemini-3-pro'), 'gemini-3-pro');
  assert.equal(formatModelDisplayName('custom-unknown-model'), 'custom-unknown-model');
});

test('formatModelDisplayName follows live CLI and models.dev official renames in real time', async (t) => {
  const liveDir = makeTempDir(t);
  const liveRegistry = createPricingRegistry({
    dataDir: liveDir,
    codexDir: null,
    liveSubExec: async (cmd) =>
      cmd === 'agy' ? { stdout: 'gemini-4-neon-high\tGemini Nova (High)\n' } : { stdout: '' },
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  await liveRegistry.refresh({ force: true, nowMs: NOW });
  assert.equal(liveRegistry.formatModelDisplayName('gemini-4-neon'), 'Gemini Nova');
  assert.equal(liveRegistry.formatModelDisplayName('Gemini 4 Neon (High)'), 'Gemini Nova (High)');

  const modelsDir = makeTempDir(t);
  const modelsRegistry = createPricingRegistry({
    dataDir: modelsDir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW,
    fetchFn: async (url) => {
      if (String(url) === MODELS_DEV_API_URL) {
        return jsonResponse({
          google: {
            models: {
              'gemini-4-neon': {
                name: 'Gemini Nova API',
                release_date: '2026-12-20',
                cost: { input: 6, output: 30 },
              },
              'gemini-5-neon': {
                name: 'Gemini Future',
                release_date: '2027-01-20',
                cost: { input: 9, output: 45 },
              },
            },
          },
        });
      }
      return jsonResponse({}, 404);
    },
    disableAutoSync: true,
  });
  await modelsRegistry.refresh({ force: true, nowMs: NOW });
  assert.equal(modelsRegistry.formatModelDisplayName('gemini-4-neon'), 'Gemini Nova API');
  assert.equal(modelsRegistry.formatModelDisplayName('Gemini 4 Neon (High)'), 'Gemini Nova API (High)');
  assert.equal(modelsRegistry.formatModelDisplayName('gemini-5-neon (XHigh)'), 'Gemini Future (XHigh)');
});


test('Codex review regressions: verbatim dotted models.dev keys, no prefix-fallback collapse, unpriced CLI names, and unified snapshot canonicalId', async (t) => {
  const dir = makeTempDir(t);
  const registry = createPricingRegistry({
    dataDir: dir,
    fetchImpl: async (url) => {
      if (String(url).includes('models.dev')) {
        return jsonResponse({
          anthropic: {
            models: {
              'claude-opus-5.5': {
                id: 'claude-opus-5.5',
                name: 'Claude Opus 5.5 Dot',
                release_date: '2026-12-19',
                cost: { input: 6, output: 24, cache_read: 0.6 },
              },
              'claude-opus-5-5': {
                id: 'claude-opus-5-5',
                name: 'Claude Opus 5.5 Dash',
                release_date: '2026-12-18',
                cost: { input: 4, output: 20, cache_read: 0.2 },
              },
            },
          },
          google: {
            models: {
              'gemini-neon': {
                id: 'gemini-neon',
                name: 'Gemini Neon',
                release_date: '2026-12-20',
                cost: { input: 2.5, output: 15, cache_read: 0.25 },
              },
            },
          },
        });
      }
      return jsonResponse({}, 404);
    },
    execImpl: (cmd) => {
      if (cmd === 'agy') return 'brand-new-unpriced-high\tGemini Unpriced Nova (High)\n';
      if (cmd === 'opencode') return 'opencode-go/opc-unpriced\tOpenCode Unpriced Nova\n';
      return '';
    },
    disableAutoSync: true,
  });

  await registry.refresh({ force: true, nowMs: NOW });

  // Finding #10: dotted & hyphenated Claude IDs coexist verbatim in models.dev
  const dot = registry.resolveModelPricing('claude-opus-5.5', { timestampMs: NOW });
  const dash = registry.resolveModelPricing('claude-opus-5-5', { timestampMs: NOW });
  assert.equal(dot.canonicalId, 'claude-opus-5.5');
  assert.equal(dot.in, 6);
  assert.equal(dash.canonicalId, 'claude-opus-5-5');
  assert.equal(dash.in, 4);

  // Finding #11: unknown prefix-fallback models never collapse to family labels; known baseline free appends (Free)
  assert.equal(registry.formatModelDisplayName('gpt-5-mini'), 'gpt-5-mini');
  assert.equal(registry.formatModelDisplayName('o3-mini'), 'o3-mini');
  assert.equal(registry.formatModelDisplayName('claude-haiku-5-5-free'), 'Claude Haiku 5.5 (Free)');

  // Finding #9: unpriced AGY & OpenCode CLI models still resolve official display names
  assert.equal(registry.formatModelDisplayName('brand-new-unpriced (High)'), 'Gemini Unpriced Nova (High)');
  assert.equal(registry.formatModelDisplayName('opc-unpriced'), 'OpenCode Unpriced Nova');

  // Finding #8: getCatalogSnapshot uses the same live canonicalId as resolveModelPricing
  const snap = registry.getCatalogSnapshot({
    activeModels: [{ id: 'Gemini Neon (High)', platform: 'AGY' }],
    nowMs: NOW,
  });
  const activeNeon = snap.activeModels.find((m) => m.displayName === 'Gemini Neon');
  assert.ok(activeNeon);
  assert.equal(activeNeon.canonicalId, 'gemini-neon');
  assert.equal(activeNeon.in, 2.5);
});

/* ------------------------------------------------------------------ */
/* Slice A: pure-data builtin snapshot, cache v3, provider names/logos */
/* ------------------------------------------------------------------ */

test('builtin-snapshot.json is the deterministic pure-data SSOT for baseline, subscriptions, providers and logos', () => {
  const snapshotPath = new URL('../sidecar/lib/builtin-snapshot.json', import.meta.url);
  const raw = fs.readFileSync(snapshotPath, 'utf8');
  const snapshot = JSON.parse(raw);
  assert.equal(snapshot.schemaVersion, 1);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    'logos',
    'models',
    'providerNames',
    'schemaVersion',
    'subscriptionModels',
  ]);

  assert.deepEqual(
    Object.keys(snapshot),
    ['schemaVersion', 'providerNames', 'models', 'subscriptionModels', 'logos'],
  );
  const assertSortedKeys = (value, p = 'root') => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const keys = Object.keys(value);
    assert.deepEqual(keys, [...keys].sort(), `${p} keys must be deterministic sorted`);
    for (const key of keys) assertSortedKeys(value[key], `${p}.${key}`);
  };
  for (const section of ['providerNames', 'models', 'subscriptionModels', 'logos']) {
    assertSortedKeys(snapshot[section], section);
  }

  assert.deepEqual(snapshot.models, JSON.parse(JSON.stringify(BUILTIN_PRICING_BASELINE)));
  assert.deepEqual(
    snapshot.subscriptionModels,
    JSON.parse(JSON.stringify(BUILTIN_SUBSCRIPTION_MODELS)),
  );
  assert.deepEqual(PROVIDER_DISPLAY_NAMES, snapshot.providerNames);
  assert.equal(PROVIDER_DISPLAY_NAMES.openai, 'OpenAI');
  assert.equal(PROVIDER_DISPLAY_NAMES.alibaba, 'Alibaba');
  assert.equal(PROVIDER_DISPLAY_NAMES.xai, 'SpaceXSI');
  for (const name of Object.values(PROVIDER_DISPLAY_NAMES)) {
    assert.equal(name.includes(' / '), false, `provider name must not be slash-concatenated: ${name}`);
  }
  assert.ok(Object.isFrozen(PROVIDER_DISPLAY_NAMES));
  assert.ok(Object.isFrozen(BUILTIN_BRAND_LOGOS));
  assert.ok(Object.isFrozen(BUILTIN_BRAND_LOGOS.platforms));
  assert.ok(Object.isFrozen(BUILTIN_BRAND_LOGOS.platforms.agy));
  assert.ok(Object.isFrozen(BUILTIN_BRAND_LOGOS.providers));
  assert.ok(Object.isFrozen(BUILTIN_BRAND_LOGOS.providers.openai));
  assert.deepEqual(snapshot.logos, JSON.parse(JSON.stringify(BUILTIN_BRAND_LOGOS)));
  for (const key of ['agy', 'gpt', 'opc']) {
    const svg = BUILTIN_BRAND_LOGOS.platforms[key];
    assert.equal(typeof svg, 'string', `builtin platform logo ${key}`);
    assert.equal(sanitizeBrandSvg(svg), svg, `builtin platform logo ${key} must already be sanitized`);
    assert.equal(/<title/i.test(svg), false);
  }
  for (const id of [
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
  ]) {
    const svg = BUILTIN_BRAND_LOGOS.providers[id];
    assert.equal(typeof svg, 'string', `builtin provider logo ${id}`);
    assert.equal(sanitizeBrandSvg(svg), svg, `builtin provider logo ${id} must already be sanitized`);
  }
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].in, 8);
  assert.equal(BUILTIN_PRICING_BASELINE['deepseek-v4.1-flash'].supportsOffPeak, true);
  assert.equal(BUILTIN_PRICING_BASELINE['deepseek-v4.1-flash'].peak.in, 0.3);
  assert.equal(BUILTIN_PRICING_BASELINE['deepseek-v4.1-flash'].offPeak.in, 0.15);
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].longContextThreshold, 272000);
  assert.equal(BUILTIN_PRICING_BASELINE['gpt-6.3-astra'].longContext.in, 16);
});

test('sanitizeBrandSvg normalizes legitimate SVGs and rejects unsafe or malformed payloads', () => {
  const raw = `<?xml version="1.0"?><!-- comment --><!DOCTYPE svg><svg width="24" height="24" style="flex:none;line-height:1" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>Brand</title><desc>Desc</desc><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient><radialGradient id="r"><stop offset="0" stop-color="rgb(1,2,3)"/></radialGradient></defs><mask id="m"><path d="M0 0h24v24z" fill="#fff"/></mask><g mask="url(#m)" filter="url(#f)"><path d="M0 0h24v24z" fill="url(#g)" style="fill:red"/></g></svg>`;
  const clean = sanitizeBrandSvg(raw);
  assert.ok(clean);
  assert.match(clean, /^<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(clean, /aria-hidden="true"/);
  assert.match(clean, /viewBox="0 0 24 24"/);
  assert.equal(
    /\swidth=|\sheight=|\sstyle=|onclick|<title|<desc|<!--|<\?xml|<!DOCTYPE/i.test(clean),
    false,
  );
  assert.match(clean, /<linearGradient/);
  assert.match(clean, /<radialGradient/);
  assert.match(clean, /<mask/);
  assert.match(clean, /<stop/);
  assert.match(clean, /url\(#g\)/);
  assert.equal(sanitizeBrandSvg(clean), clean);

  // Strict fail-closed whitelist: event handlers, unknown attrs, and entity-encoded URLs are rejected.
  assert.equal(
    sanitizeBrandSvg('<svg viewBox="0 0 24 24" onload="alert(1)"><path d="M0 0"/></svg>'),
    null,
  );
  assert.equal(
    sanitizeBrandSvg('<svg viewBox="0 0 24 24"><path d="M0 0" onmouseover="x()"/></svg>'),
    null,
  );
  assert.equal(
    sanitizeBrandSvg('<svg viewBox="0 0 24 24"><path d="M0 0" href="&#x6a;avascript:alert(1)"/></svg>'),
    null,
  );
  assert.equal(
    sanitizeBrandSvg('<svg viewBox="0 0 24 24"><path d="M0 0" data-x="1"/></svg>'),
    null,
  );

  const localHref = sanitizeBrandSvg(
    '<svg viewBox="0 0 24 24" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0" href="#local"/></svg>',
  );
  assert.ok(localHref);
  assert.match(localHref, /href="#local"/);

  const rejects = [
    'not svg',
    '<svg viewBox="0 0 24 24"></svg>extra<script>alert(1)</script>',
    '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 24 24"><foreignObject><div/></foreignObject></svg>',
    '<svg viewBox="0 0 24 24"><iframe/></svg>',
    '<svg viewBox="0 0 24 24"><object/></svg>',
    '<svg viewBox="0 0 24 24"><embed/></svg>',
    '<svg viewBox="0 0 24 24"><image href="https://evil.example/x.png"/></svg>',
    '<svg viewBox="0 0 24 24"><audio/></svg>',
    '<svg viewBox="0 0 24 24"><video/></svg>',
    '<svg viewBox="0 0 24 24"><use href="#x"/></svg>',
    '<svg viewBox="0 0 24 24"><a href="#x"><path d="M0 0"/></a></svg>',
    '<svg viewBox="0 0 24 24"><animate attributeName="x"/></svg>',
    '<svg viewBox="0 0 24 24"><set attributeName="x"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="javascript:alert(1)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="vbscript:msgbox"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="data:image/png;base64,abc"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill:@import url(x)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="width:expression(alert(1))"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="url(https://evil.example/x)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="url(//evil.example/x)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" href="https://evil.example/x"/></svg>',
    '<svg viewBox="0 0 24 24"><blink/></svg>',
    '<svg xmlns="http://evil.example/x" viewBox="0 0 24 24"><path d="M0 0"/></svg>',
    '<svg><path d="M0 0"/></svg>',
    '<svg viewBox="0 0 foo"></svg>',
    '<svg viewBox="0 0 24 24">' + '<path d="M0 0"/>'.repeat(2200) + '</svg>',
    null,
    123,
    '',
  ];
  for (const bad of rejects) {
    assert.equal(sanitizeBrandSvg(bad), null, `must reject: ${String(bad).slice(0, 80)}`);
  }
});

test('isMulticolorBrandSvg distinguishes gradient/color-literal logos from currentColor monochrome ones', () => {
  assert.equal(
    isMulticolorBrandSvg('<svg viewBox="0 0 24 24"><defs><linearGradient id="g"/></defs></svg>'),
    true,
  );
  assert.equal(
    isMulticolorBrandSvg('<svg viewBox="0 0 24 24"><defs><radialGradient id="g"/></defs></svg>'),
    true,
  );
  assert.equal(isMulticolorBrandSvg('<svg viewBox="0 0 24 24"><path fill="#ff0000"/></svg>'), true);
  assert.equal(isMulticolorBrandSvg('<svg viewBox="0 0 24 24"><path fill="rgb(1,2,3)"/></svg>'), true);
  assert.equal(isMulticolorBrandSvg('<svg viewBox="0 0 24 24"><path fill="hsl(10,20%,30%)"/></svg>'), true);
  assert.equal(
    isMulticolorBrandSvg('<svg viewBox="0 0 24 24"><path fill="currentColor"/></svg>'),
    false,
  );
  assert.equal(isMulticolorBrandSvg(''), false);
  assert.equal(isMulticolorBrandSvg(null), false);
});

test('compactModelsDev extracts upstream provider names non-enumerably; fetchModels persists them for catalog providers', async (t) => {
  const compacted = __internals.compactModelsDev({
    openai: {
      name: ' OpenAI Live ',
      models: {
        'gpt-6.3-astra': { name: 'Astra', cost: { input: 9, output: 45 } },
      },
    },
    alibaba: {
      name: 'Alibaba',
      models: {
        'qwen-unit': { name: 'Qwen', cost: { input: 1, output: 2 } },
      },
    },
    anthropic: {
      name: '   ',
      models: {
        'claude-opus-5-5': { name: 'Claude', cost: { input: 4, output: 20 } },
      },
    },
  });
  assert.equal(compacted.providerNames.openai, 'OpenAI Live');
  assert.equal(compacted.providerNames.alibaba, 'Alibaba');
  assert.equal('anthropic' in compacted.providerNames, false);
  assert.equal(Object.keys(compacted).includes('providerNames'), false);
  assert.equal(Object.keys(compacted).includes('subscriptions'), false);

  const dir = makeTempDir(t);
  const fetchFn = async (url) => {
    if (String(url) === MODELS_DEV_API_URL) {
      return jsonResponse({
        openai: {
          name: 'OpenAI Live',
          models: {
            'gpt-6.3-astra': {
              name: 'Astra Live',
              release_date: '2026-12-01',
              cost: { input: 9, output: 45 },
            },
          },
        },
        xai: {
          name: 'SpaceXSI',
          models: {
            'grok-unit': {
              name: 'Grok',
              release_date: '2026-01-01',
              cost: { input: 3, output: 15 },
            },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  };
  const registry = createPricingRegistry({
    dataDir: dir,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });
  const cachePath = path.join(dir, 'pricing-registry-cache.json');
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.version, 3);
  assert.equal(cached.providerNames.openai, 'OpenAI Live');
  assert.equal(cached.providerNames.xai, 'SpaceXSI');

  const snap = registry.getCatalogSnapshot({ nowMs: NOW });
  const byId = new Map(snap.providers.map((p) => [p.id, p]));
  assert.equal(byId.get('openai').name, 'OpenAI Live');
  assert.equal(byId.get('xai').name, 'SpaceXSI');
  assert.equal(byId.get('alibaba').name, 'Alibaba');

  // Offline reload uses cached providerNames and includes newly discovered upstream providers.
  const dir2 = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir2, 'pricing-registry-cache.json'),
    JSON.stringify({
      version: 3,
      syncedAt: new Date(NOW).toISOString(),
      source: 'models.dev',
      providerNames: { openai: 'OpenAI Cached', newvendor: 'NewVendor Live' },
      models: {
        'gpt-6.3-astra': {
          in: 9,
          cache: 0.45,
          out: 45,
          provider: 'openai',
          displayName: 'Astra Cached',
          releaseDate: '2026-12-01',
          source: 'models.dev',
          approx: false,
        },
      },
      subscriptions: { agy: [], gpt: [], opc: [] },
    }),
  );
  const cachedRegistry = createPricingRegistry({
    dataDir: dir2,
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  const cachedSnap = cachedRegistry.getCatalogSnapshot({ nowMs: NOW });
  const cachedById = new Map(cachedSnap.providers.map((p) => [p.id, p]));
  assert.equal(cachedById.get('openai').name, 'OpenAI Cached');
  assert.equal(cachedById.get('newvendor').name, 'NewVendor Live');
  assert.equal(cachedById.get('newvendor').count, 0);
});

test('pricing cache v2 without providerNames loads cold-start but refreshes models immediately', async (t) => {
  const dir = makeTempDir(t);
  const cachePath = path.join(dir, 'pricing-registry-cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      version: 2,
      syncedAt: new Date(NOW).toISOString(),
      source: 'models.dev',
      models: {
        'gpt-6.3-astra': {
          in: 11,
          cache: 0.5,
          out: 55,
          provider: 'openai',
          displayName: 'Astra Stale',
          releaseDate: '2026-11-18',
          source: 'models.dev',
          approx: false,
        },
      },
      subscriptions: { agy: [], gpt: ['gpt-6.3-astra'], opc: [] },
    }),
  );
  let fetched = 0;
  const registry = createPricingRegistry({
    dataDir: dir,
    nowFn: () => NOW,
    disableAutoSync: true,
    fetchFn: async (url) => {
      if (String(url) === MODELS_DEV_API_URL) {
        fetched += 1;
        return jsonResponse({
          openai: {
            name: 'OpenAI Live',
            models: {
              'gpt-6.3-astra': {
                name: 'Astra Live',
                release_date: '2026-12-01',
                cost: { input: 9, output: 45 },
              },
            },
          },
        });
      }
      return jsonResponse({}, 404);
    },
  });

  // Cold-start keeps cached pricing and subscriptions, but marks models stale.
  const cold = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(cold.in, 11);
  assert.equal(cold.source, 'models.dev');
  const snap0 = registry.getCatalogSnapshot({ nowMs: NOW });
  assert.equal(snap0.stale, true);
  assert.equal(snap0.syncedAt, null);

  const res = await registry.refresh({ force: false, nowMs: NOW });
  assert.equal(res.modelsUpdated, true);
  assert.equal(fetched, 1);
  const updated = registry.resolveModelPricing('gpt-6.3-astra', { timestampMs: NOW });
  assert.equal(updated.in, 9);
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.version, 3);
  assert.equal(cached.providerNames.openai, 'OpenAI Live');
});

test('subscription cache v2 is a cold-start fallback but never locks out instant live CLI refresh; v3 TTL honored', async (t) => {
  const dir = makeTempDir(t);
  const cachePath = path.join(dir, 'subscription-models-cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      version: 2,
      syncedAt: new Date(NOW).toISOString(),
      subscriptions: {
        AGY: ['gemini-4-neon'],
        GPT: null,
        OPC: ['deepseek-v4.1-flash'],
      },
      sources: { AGY: 'cli', OPC: 'cli' },
      displayNames: { 'gemini-4-neon': 'Gemini Neon Cached' },
      displayNamesByPlatform: {
        AGY: { 'gemini-4-neon': 'Gemini Neon Cached' },
        GPT: {},
        OPC: {},
      },
      meta: {
        AGY: { syncedAt: new Date(NOW).toISOString() },
        GPT: { syncedAt: new Date(NOW).toISOString() },
        OPC: { syncedAt: new Date(NOW).toISOString() },
      },
    }),
  );
  const calls = [];
  const liveSubExec = async (cmd) => {
    calls.push(cmd);
    if (cmd === 'agy') return { stdout: 'gemini-helium-high\tGemini Helium (High)\n' };
    if (cmd === 'opencode') return { stdout: 'opencode-go/deepseek-v4.1-flash\n' };
    return { stdout: '' };
  };
  const registry = createPricingRegistry({
    dataDir: dir,
    codexDir: null,
    liveSubExec,
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });

  // Cold-start fallback list + cached display name available before refresh.
  const coldSnap = registry.getCatalogSnapshot({ nowMs: NOW });
  assert.ok(coldSnap.subscriptions.AGY.models.some((m) => m.canonicalId === 'gemini-4-neon'));
  const coldNeon = coldSnap.subscriptions.AGY.models.find((m) => m.canonicalId === 'gemini-4-neon');
  assert.equal(coldNeon.displayName, 'Gemini Neon Cached');

  const res = await registry.refresh({ force: false, nowMs: NOW });
  assert.equal(res.subscriptionsUpdated, true, 'v2 cache must not lock out live refresh within 6h TTL');
  assert.ok(calls.includes('agy'));
  assert.ok(calls.includes('opencode'));
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.version, 3);
  assert.equal(cached.version, LIVE_SUBS_CACHE_SCHEMA_VERSION);

  // Fresh v3 cache restores syncedAt so a new registry within 6h TTL skips CLI.
  const calls2 = [];
  const restored = createPricingRegistry({
    dataDir: dir,
    codexDir: null,
    liveSubExec: async (cmd) => {
      calls2.push(cmd);
      return { stdout: '' };
    },
    nowFn: () => NOW + 1000,
    fetchFn: null,
    disableAutoSync: true,
  });
  const res2 = await restored.refresh({ force: false, nowMs: NOW + 1000 });
  assert.equal(res2.subscriptionsUpdated, false);
  assert.deepEqual(calls2, []);

  // v3 cache missing displayNamesByPlatform also forces immediate CLI refresh.
  const dir2 = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir2, 'subscription-models-cache.json'),
    JSON.stringify({
      version: 3,
      syncedAt: new Date(NOW).toISOString(),
      subscriptions: { AGY: ['gemini-4-neon'], GPT: null, OPC: [] },
      sources: { AGY: 'cli', OPC: 'cli' },
      meta: { AGY: { syncedAt: new Date(NOW).toISOString() } },
    }),
  );
  const calls3 = [];
  const broken = createPricingRegistry({
    dataDir: dir2,
    codexDir: null,
    liveSubExec: async (cmd) => {
      calls3.push(cmd);
      if (cmd === 'agy') return { stdout: 'gemini-helium-high\tGemini Helium (High)\n' };
      return { stdout: '' };
    },
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  const res3 = await broken.refresh({ force: false, nowMs: NOW });
  assert.equal(res3.subscriptionsUpdated, true);
  assert.ok(calls3.includes('agy'));
});

test('fetchBrandLogos caches real-time SVGs, rejects placeholders/dangerous payloads, and falls back to builtin', async (t) => {
  const dir = makeTempDir(t);
  const fetchedUrls = [];
  const PLACEHOLDER =
    '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect width="24" height="24" fill="#e5e7eb"/></svg>';
  const GOOD_AGY =
    '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs><path d="M0 0h24v24z" fill="url(#g)"/></svg>';
  const GOOD_OPENAI =
    '<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="10" fill="currentColor"/></svg>';
  const EVIL = '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>';
  const fetchFn = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u === MODELS_DEV_PLACEHOLDER_PROBE_URL) return textResponse(PLACEHOLDER);
    if (u === MODELS_DEV_API_URL) return jsonResponse({});
    if (u === PLATFORM_LOGO_URLS.agy[0]) return textResponse(GOOD_AGY);
    if (u === PLATFORM_LOGO_URLS.gpt[0]) return textResponse('', 500);
    if (u === PLATFORM_LOGO_URLS.gpt[1]) return textResponse(EVIL);
    if (PLATFORM_LOGO_URLS.opc.includes(u)) return textResponse(PLACEHOLDER);
    if (u === PROVIDER_LOGO_URL('openai')) return textResponse(GOOD_OPENAI);
    return textResponse('', 404);
  };
  const registry = createPricingRegistry({
    dataDir: dir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: true,
  });

  assert.equal(
    await registry.fetchBrandLogos(NOW, false),
    false,
    'disableAutoSync blocks non-forced logo fetch',
  );
  assert.equal(fetchedUrls.length, 0);

  const refreshed = await registry.refresh({ force: true, nowMs: NOW });
  assert.equal(refreshed.brandLogosUpdated, true);
  assert.ok(fetchedUrls.includes(MODELS_DEV_PLACEHOLDER_PROBE_URL));
  assert.ok(fetchedUrls.includes(PLATFORM_LOGO_URLS.gpt[1]), 'must try second mirror after first fails');
  assert.ok(fetchedUrls.includes(PROVIDER_LOGO_URL('openai')));

  const logos = registry.getBrandLogos();
  assert.equal(logos.source, 'upstream');
  // Partial platform success (gpt failed & opc returned placeholder) keeps syncedAt null so missing logos retry after backoff.
  assert.equal(logos.syncedAt, null);
  assert.equal(logos.platforms.agy.svg, sanitizeBrandSvg(GOOD_AGY));
  assert.equal(logos.platforms.agy.multicolor, true);
  assert.equal(logos.platforms.gpt.svg, BUILTIN_BRAND_LOGOS.platforms.gpt);
  assert.equal(logos.platforms.gpt.multicolor, true);
  assert.equal(logos.platforms.opc.svg, BUILTIN_BRAND_LOGOS.platforms.opc);
  assert.equal(logos.platforms.opc.multicolor, false);
  assert.equal(logos.providers.openai.svg, sanitizeBrandSvg(GOOD_OPENAI));
  assert.equal(logos.providers.openai.multicolor, false);
  assert.equal(logos.providers.anthropic.svg, BUILTIN_BRAND_LOGOS.providers.anthropic);
  assert.equal(logos.providers.anthropic.multicolor, false);

  const snap = registry.getCatalogSnapshot({ nowMs: NOW });
  assert.deepEqual(snap.brandLogos, logos);

  const cachePath = path.join(dir, 'brand-logos-cache.json');
  assert.ok(fs.existsSync(cachePath));
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cached.version, BRAND_LOGOS_CACHE_SCHEMA_VERSION);
  assert.equal(cached.version, 1);
  assert.equal(cached.platforms.agy, sanitizeBrandSvg(GOOD_AGY));
  assert.equal(cached.platforms.gpt, undefined, 'invalid/evil platform may not be cached as upstream');
  assert.equal(cached.providers.openai, sanitizeBrandSvg(GOOD_OPENAI));
  assert.equal(JSON.stringify(cached).includes('<script'), false);
  assert.equal(JSON.stringify(cached).includes('e5e7eb'), false, 'placeholder SVG must not be cached');

  // Reload offline: valid cached logos restored, tampered unsafe SVG re-validated & rejected.
  const tampered = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  tampered.platforms.gpt = EVIL;
  tampered.platforms.opc = '<svg viewBox="0 0 24 24"><use href="#x"/></svg>';
  tampered.providers.evil = 'not svg';
  fs.writeFileSync(cachePath, JSON.stringify(tampered));
  const restored = createPricingRegistry({
    dataDir: dir,
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  const restoredLogos = restored.getBrandLogos();
  assert.equal(restoredLogos.source, 'upstream');
  assert.equal(restoredLogos.syncedAt, null, 'partial platform cache keeps syncedAt null so missing logos retry');
  assert.equal(restoredLogos.platforms.agy.svg, sanitizeBrandSvg(GOOD_AGY));
  assert.equal(restoredLogos.platforms.gpt.svg, BUILTIN_BRAND_LOGOS.platforms.gpt);
  assert.equal(restoredLogos.platforms.opc.svg, BUILTIN_BRAND_LOGOS.platforms.opc);
  assert.equal(restoredLogos.providers.openai.svg, sanitizeBrandSvg(GOOD_OPENAI));
  assert.equal(restoredLogos.providers.evil, undefined);
});

test('fetchBrandLogos honors 24h TTL, 15m failure backoff, placeholder hash fallback and exports official URL constants', async (t) => {
  assert.deepEqual(PLATFORM_LOGO_URLS.agy, [
    'https://raw.githubusercontent.com/lobehub/lobe-icons/refs/heads/master/packages/static-svg/icons/antigravity-color.svg',
    'https://cdn.jsdelivr.net/gh/lobehub/lobe-icons@master/packages/static-svg/icons/antigravity-color.svg',
  ]);
  assert.deepEqual(PLATFORM_LOGO_URLS.gpt, [
    'https://raw.githubusercontent.com/lobehub/lobe-icons/refs/heads/master/packages/static-svg/icons/codex-color.svg',
    'https://cdn.jsdelivr.net/gh/lobehub/lobe-icons@master/packages/static-svg/icons/codex-color.svg',
  ]);
  assert.equal(PLATFORM_LOGO_URLS.opc[0], 'https://models.dev/logos/opencode.svg');
  assert.equal(PLATFORM_LOGO_URLS.opc.length, 3);
  assert.equal(PROVIDER_LOGO_URL('openai'), 'https://models.dev/logos/openai.svg');
  assert.equal(
    MODELS_DEV_PLACEHOLDER_PROBE_URL,
    'https://models.dev/logos/__nonexistent_placeholder__.svg',
  );
  assert.equal(
    KNOWN_PLACEHOLDER_SVG_SHA256,
    'bd3913bde63608bd82ea5ef4223732d6776d1dfe6bb3366e1587a864ca7f95d1',
  );

  const dir = makeTempDir(t);
  const GOOD = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M0 0h24v24z" fill="#123456"/></svg>';
  let calls = 0;
  const fetchFn = async (url) => {
    calls += 1;
    const u = String(url);
    if (u === MODELS_DEV_PLACEHOLDER_PROBE_URL) return textResponse('', 500);
    if (u === MODELS_DEV_API_URL) return jsonResponse({});
    if (u.startsWith('https://raw.githubusercontent.com/') || u.startsWith('https://cdn.jsdelivr.net/')) {
      return textResponse(GOOD);
    }
    if (u.startsWith('https://models.dev/logos/')) return textResponse(GOOD);
    return textResponse('', 404);
  };
  const registry = createPricingRegistry({
    dataDir: dir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW,
    fetchFn,
    disableAutoSync: false,
  });
  assert.equal(await registry.fetchBrandLogos(NOW, false), true);
  const callsAfterFirst = calls;
  assert.equal(await registry.fetchBrandLogos(NOW + 1000, false), false);
  assert.equal(calls, callsAfterFirst, 'fresh cache within 24h TTL must skip network');
  assert.equal(await registry.fetchBrandLogos(NOW + 24 * 3600 * 1000 + 1, false), true);
  assert.ok(calls > callsAfterFirst);

  // Failure backoff: when all logo fetches fail, retry only after 15 minutes.
  const failDir = makeTempDir(t);
  let failCalls = 0;
  const failingRegistry = createPricingRegistry({
    dataDir: failDir,
    codexDir: null,
    liveSubExec: null,
    nowFn: () => NOW,
    fetchFn: async () => {
      failCalls += 1;
      return textResponse('', 500);
    },
    disableAutoSync: false,
  });
  const failCallsStart = failCalls;
  assert.equal(await failingRegistry.fetchBrandLogos(NOW, false), false);
  const afterFail = failCalls;
  assert.ok(afterFail > failCallsStart);
  assert.equal(await failingRegistry.fetchBrandLogos(NOW + 1000, false), false);
  assert.equal(failCalls, afterFail, 'failure backoff must suppress immediate retries');
  assert.equal(
    await failingRegistry.fetchBrandLogos(NOW + 15 * 60 * 1000 + 1, false),
    false,
  );
  assert.ok(failCalls > afterFail, 'retry allowed after backoff elapsed');
});

test('getCatalogSnapshot applies live planSubtitles overrides and falls back to default subtitles', (t) => {
  const registry = createPricingRegistry({
    dataDir: makeTempDir(t),
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  const snap1 = registry.getCatalogSnapshot({
    nowMs: NOW,
    planSubtitles: {
      GPT: 'ChatGPT Pro',
      AGY: 'Google AI Ultra',
      OPC: 'OpenCode Zen',
    },
  });
  assert.equal(snap1.subscriptions.GPT.subtitle, 'ChatGPT Pro');
  assert.equal(snap1.subscriptions.AGY.subtitle, 'Google AI Ultra');
  assert.equal(snap1.subscriptions.OPC.subtitle, 'OpenCode Zen');

  const snap2 = registry.getCatalogSnapshot({
    nowMs: NOW,
    planSubtitles: { GPT: '   ', AGY: null, OPC: '' },
  });
  assert.equal(snap2.subscriptions.GPT.subtitle, 'ChatGPT Plus');
  assert.equal(snap2.subscriptions.AGY.subtitle, 'Google AI Pro');
  assert.equal(snap2.subscriptions.OPC.subtitle, 'OpenCode Go / Zen');
});

test('Codex review regressions: DeepSeek missing cache_read inherits baseline, v3 partial failure does not lock AGY, disk placeholder SVG is rejected', async (t) => {
  // 1. DeepSeek Flash with omitted cache_read on models.dev inherits offPeak baseline cache (0.003), never wipes to 0.
  const compacted = __internals.compactModelsDev({
    deepseek: {
      name: 'DeepSeek',
      models: {
        'deepseek-v4.1-flash': {
          name: 'DeepSeek V4.1 Flash',
          cost: { input: 0.15, output: 0.6 },
        },
      },
    },
  });
  assert.equal(compacted['deepseek-v4.1-flash'].offPeak.cache, 0.003);
  assert.equal(compacted['deepseek-v4.1-flash'].peak.cache, 0.006);

  // 2. v3 subscription cache with partial platform failure (AGY syncedAt=null, OPC synced) must re-fetch AGY after restart.
  const dir = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir, 'subscription-models-cache.json'),
    JSON.stringify({
      version: 3,
      syncedAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
      subscriptions: { AGY: ['gemini-4-neon'], OPC: ['deepseek-v4.1-flash'] },
      sources: { AGY: 'cli', OPC: 'cli' },
      displayNamesByPlatform: { AGY: {}, GPT: {}, OPC: {} },
      meta: {
        AGY: { syncedAt: null },
        GPT: { syncedAt: null },
        OPC: { syncedAt: new Date(NOW - 5 * 60 * 1000).toISOString() },
      },
    }),
  );
  const cliCalls = [];
  const reg = createPricingRegistry({
    dataDir: dir,
    codexDir: null,
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: false,
    liveSubExec: async (cmd, args) => {
      cliCalls.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'agy') return 'gemini-4-neon-high\tGemini Neon (High)\n';
      return '';
    },
  });
  await reg.ensureFresh({ nowMs: NOW });
  assert.ok(cliCalls.includes('agy models'), 'AGY with meta.AGY.syncedAt=null must not inherit top-level syncedAt');
  assert.equal(reg.formatModelDisplayName('Gemini 4 Neon (High)'), 'Gemini Neon (High)');

  // 3. Disk brand-logos-cache containing KNOWN_PLACEHOLDER_SVG_SHA256 is rejected on reload.
  const dir2 = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir2, 'brand-logos-cache.json'),
    JSON.stringify({
      version: 1,
      syncedAt: new Date(NOW).toISOString(),
      source: 'upstream',
      platforms: { agy: BUILTIN_BRAND_LOGOS.platforms.agy },
      providers: {},
    }),
  );
  const reg2 = createPricingRegistry({ dataDir: dir2, nowFn: () => NOW, fetchFn: null, disableAutoSync: true });
  assert.equal(reg2.getBrandLogos().syncedAt, null, 'incomplete platform logo cache must not lock 24h TTL');
});

/* ------------------------------------------------------------------ */
/* Reasoning effort normalization & pricing compatibility              */
/* ------------------------------------------------------------------ */

test('normalizeReasoningEffort canonicalizes aliases and never fabricates effort for empty/default/none', () => {
  assert.equal(normalizeReasoningEffort('high'), 'High');
  assert.equal(normalizeReasoningEffort('  HIGH  '), 'High');
  assert.equal(normalizeReasoningEffort('xhigh'), 'XHigh');
  assert.equal(normalizeReasoningEffort('x-high'), 'XHigh');
  assert.equal(normalizeReasoningEffort('x_high'), 'XHigh');
  assert.equal(normalizeReasoningEffort('extra_high'), 'XHigh');
  assert.equal(normalizeReasoningEffort('extra-high'), 'XHigh');
  assert.equal(normalizeReasoningEffort('extra high'), 'XHigh');
  assert.equal(normalizeReasoningEffort('  Extra   High  '), 'XHigh');
  assert.equal(normalizeReasoningEffort('medium'), 'Medium');
  assert.equal(normalizeReasoningEffort('med'), 'Medium');
  assert.equal(normalizeReasoningEffort('low'), 'Low');
  assert.equal(normalizeReasoningEffort('minimal'), 'Minimal');
  assert.equal(normalizeReasoningEffort('min'), 'Minimal');
  assert.equal(normalizeReasoningEffort('max'), 'Max');
  assert.equal(normalizeReasoningEffort('thinking'), 'Thinking');
  assert.equal(normalizeReasoningEffort('think'), 'Thinking');
  assert.equal(normalizeReasoningEffort('ultra'), 'Ultra');
  assert.equal(normalizeReasoningEffort('ULTRA_FAST'), 'Ultra_fast');
  for (const blank of [undefined, null, '', '   ', 42, {}, 'default', 'DEFAULT', 'standard', 'none', 'off', 'high effort']) {
    assert.equal(normalizeReasoningEffort(blank), '', `expected blank effort for ${JSON.stringify(blank)}`);
  }
});

test('appendEffortToModel appends canonical effort once and is idempotent', () => {
  assert.equal(appendEffortToModel('gpt-6.3-astra', 'high'), 'gpt-6.3-astra (High)');
  assert.equal(appendEffortToModel('  gpt-6.3-astra  ', 'xhigh'), 'gpt-6.3-astra (XHigh)');
  assert.equal(appendEffortToModel('deepseek-v4.1-flash', 'thinking'), 'deepseek-v4.1-flash (Thinking)');
  assert.equal(appendEffortToModel('gpt-6.3-astra', 'default'), 'gpt-6.3-astra');
  assert.equal(appendEffortToModel('gpt-6.3-astra', 'none'), 'gpt-6.3-astra');
  assert.equal(appendEffortToModel('gpt-6.3-astra', ''), 'gpt-6.3-astra');
  assert.equal(appendEffortToModel('gpt-6.3-astra (High)', 'high'), 'gpt-6.3-astra (High)');
  assert.equal(appendEffortToModel('gpt-6.3-astra (High)', 'xhigh'), 'gpt-6.3-astra (High)');
  assert.equal(appendEffortToModel('gpt-6.3-astra (Thinking)', 'high'), 'gpt-6.3-astra (Thinking)');
  assert.equal(appendEffortToModel('gpt-6.3-astra (Free · High)', 'xhigh'), 'gpt-6.3-astra (Free · High)');
  assert.equal(appendEffortToModel('deepseek-v4.1-flash-free (Free · High)', 'high'), 'deepseek-v4.1-flash-free (Free · High)');
  assert.equal(appendEffortToModel('deepseek-v4.1-flash-free (High)', 'xhigh'), 'deepseek-v4.1-flash-free (High)');
  assert.equal(appendEffortToModel('DeepSeek V4.1 Flash (Free)', 'high'), 'DeepSeek V4.1 Flash (Free · High)');
  assert.equal(appendEffortToModel('DeepSeek V4.1 Flash (Free)', 'default'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(appendEffortToModel('Model', 'extra high'), 'Model (XHigh)');
  assert.equal(appendEffortToModel('Model (Extra High)', 'xhigh'), 'Model (Extra High)');
});

test('stripModelEffortLabel strips only recognized reasoning effort tokens from trailing parens', () => {
  assert.equal(stripModelEffortLabel('DeepSeek V4.1 Flash (Free · High)'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(stripModelEffortLabel('Orchestrator (Neon · High)'), 'Orchestrator (Neon)');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (High)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (Medium)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (Low)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (XHigh)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (Thinking)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (Minimal)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (Max)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('GPT-6.3-Astra (Default)'), 'GPT-6.3-Astra');
  assert.equal(stripModelEffortLabel('DeepSeek V4.1 Flash (Free)'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(stripModelEffortLabel('Orchestrator (Neon)'), 'Orchestrator (Neon)');
  // Multiple trailing parens: only effort groups are removed.
  assert.equal(stripModelEffortLabel('Model (Free) (High)'), 'Model (Free)');
  assert.equal(stripModelEffortLabel('Model (High) (Free)'), 'Model (High) (Free)');
  // Non-effort qualifiers, preview tags, version numbers and unknown tiers stay intact.
  assert.equal(stripModelEffortLabel('Model (Neon · High)'), 'Model (Neon)');
  assert.equal(stripModelEffortLabel('Gemini 4 Carbon (Preview)'), 'Gemini 4 Carbon (Preview)');
  assert.equal(stripModelEffortLabel('Gemini 4.1 (Free)'), 'Gemini 4.1 (Free)');
  assert.equal(stripModelEffortLabel('Model (Ultra)'), 'Model (Ultra)');
  // Space-separated "Extra High" is recognized standalone and in composites.
  assert.equal(stripModelEffortLabel('Gemini 4 Neon (Extra High)'), 'Gemini 4 Neon');
  assert.equal(stripModelEffortLabel('Orchestrator (Hydrogen · Extra High)'), 'Orchestrator (Hydrogen)');
  assert.equal(stripModelEffortLabel('DeepSeek V4.1 Flash (Free · Extra High)'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(stripModelEffortLabel('Orchestrator (Hydrogen · High)'), 'Orchestrator (Hydrogen)');
  // Explicit effort enables stripping custom tiers (e.g. record.effort = 'Warp'), but
  // reserved non-effort qualifiers are never stripped even when explicitly passed.
  assert.equal(stripModelEffortLabel('Model (Warp)', 'warp'), 'Model');
  assert.equal(stripModelEffortLabel('Model (Free · ultra_fast)', 'ULTRA_FAST'), 'Model (Free)');
  assert.equal(stripModelEffortLabel('Model (Free)', 'free'), 'Model (Free)');
  assert.equal(stripModelEffortLabel('Model (Preview)', 'preview'), 'Model (Preview)');
  assert.equal(stripModelEffortLabel('Model (Neon)', 'neon'), 'Model (Neon)');
  assert.equal(stripModelEffortLabel('Model (Hydrogen)', 'hydrogen'), 'Model (Hydrogen)');
  assert.equal(stripModelEffortLabel('Model (Ultra)', 'ultra'), 'Model (Ultra)');
  assert.equal(stripModelEffortLabel('Model (Free · Warp)', 'free'), 'Model (Free · Warp)');
  assert.equal(stripModelEffortLabel('  ', ''), '');
});

test('formatModelDisplayName merges free and effort suffixes and formats reasoning models cleanly', () => {
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash-free (High)'), 'DeepSeek V4.1 Flash (Free · High)');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash-free'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash (High)'), 'DeepSeek V4.1 Flash (High)');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash (Thinking)'), 'DeepSeek V4.1 Flash (Thinking)');
  assert.equal(formatModelDisplayName('DeepSeek V4.1 Flash (Free · High)'), 'DeepSeek V4.1 Flash (Free · High)');
  assert.equal(formatModelDisplayName('DeepSeek V4.1 Flash (Thinking)'), 'DeepSeek V4.1 Flash (Thinking)');
  assert.equal(formatModelDisplayName('gpt-6.3-astra (High)'), 'GPT-6.3 Astra (High)');
  assert.equal(formatModelDisplayName('GPT-6.3-Astra (XHigh)'), 'GPT-6.3 Astra (XHigh)');
  // Custom effort tiers and dirty double-parenthetical historical labels.
  assert.equal(formatModelDisplayName('gpt-6.3-astra (Ultra)'), 'GPT-6.3 Astra (Ultra)');
  assert.equal(formatModelDisplayName('GPT-6.3 Astra (Ultra)'), 'GPT-6.3 Astra (Ultra)');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash-fast (High)'), 'DeepSeek V4.1 Flash (High)');
  assert.equal(formatModelDisplayName('DeepSeek V4.1 Flash (Free) (High)'), 'DeepSeek V4.1 Flash (Free · High)');
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash (Free) (High)'), 'DeepSeek V4.1 Flash (Free · High)');
});

test('resolveModelPricing and estimateCallCost match official rates for reasoning-effort model labels', () => {
  for (const model of [
    'gpt-6.3-astra (High)',
    'GPT-6.3-Astra (High)',
    'GPT-6.3-Astra (XHigh)',
    'gpt-6.3-astra (Ultra)',
    'GPT-6.3 Astra (High)',
    'GPT-6.3 Astra (Ultra)',
  ]) {
    const resolved = resolveModelPricing(model, { timestampMs: NOW });
    assert.equal(resolved.canonicalId, 'gpt-6.3-astra', `${model} canonicalId`);
    assert.equal(resolved.in, 8, `${model} in`);
    assert.equal(resolved.out, 40, `${model} out`);
    assert.notEqual(resolved.source, 'fallback', `${model} source`);
    const cost = estimateCallCost({
      model,
      inTok: 1000,
      outTok: 1000,
      timestampMs: NOW,
    });
    assert.equal(cost.costUsd, 0.048, `${model} cost`);
  }
  for (const model of [
    'deepseek-v4.1-flash (High)',
    'DeepSeek V4.1 Flash (High)',
    'DeepSeek V4.1 Flash (Free · High)',
    'DeepSeek V4.1 Flash (Thinking)',
    'deepseek-v4.1-flash-free (High)',
    'deepseek-v4.1-flash (Thinking)',
  ]) {
    const resolved = resolveModelPricing(model, { timestampMs: NOW });
    assert.equal(resolved.canonicalId, 'deepseek-v4.1-flash', `${model} canonicalId`);
    assert.ok(resolved.in > 0, `${model} in should be non-zero`);
    assert.ok(resolved.out > 0, `${model} out should be non-zero`);
    assert.notEqual(resolved.source, 'fallback', `${model} source`);
    const cost = estimateCallCost({
      model,
      inTok: 1000,
      outTok: 1000,
      timestampMs: NOW,
    });
    assert.ok(cost.costUsd > 0, `${model} cost should be > 0`);
  }
  // Dotted -fast variant must keep its dot, hit official DeepSeek rates and
  // preserve off-peak/peak time-of-day discounts.
  assert.equal(normalizePricingModelId('gpt-6.3-astra (Ultra)'), 'gpt-6.3-astra');
  assert.equal(normalizePricingModelId('deepseek-v4.1-flash-fast (High)'), 'deepseek-v4.1-flash-fast');
  for (const model of ['deepseek-v4.1-flash-fast (High)', 'deepseek-v4.1-flash-fast (Ultra)']) {
    const offPeak = resolveModelPricing(model, { timestampMs: NOW });
    assert.notEqual(offPeak.source, 'fallback', `${model} off-peak source`);
    assert.equal(offPeak.in, 0.15, `${model} off-peak in`);
    assert.equal(offPeak.out, 0.6, `${model} off-peak out`);
    assert.equal(offPeak.offPeak, true, `${model} off-peak flag`);
    const offPeakCost = estimateCallCost({
      model,
      inTok: 1000,
      outTok: 1000,
      timestampMs: NOW,
    });
    assert.equal(offPeakCost.offPeak, true, `${model} cost off-peak flag`);
    assert.ok(Math.abs(offPeakCost.costUsd - 0.00075) < 1e-12, `${model} off-peak cost`);

    const peakTs = Date.parse('2026-12-15T02:00:00.000Z');
    const peak = resolveModelPricing(model, { timestampMs: peakTs });
    assert.equal(peak.in, 0.3, `${model} peak in`);
    assert.equal(peak.out, 1.2, `${model} peak out`);
    assert.equal(peak.offPeak, false, `${model} peak flag`);
    const peakCost = estimateCallCost({
      model,
      inTok: 1000,
      outTok: 1000,
      timestampMs: peakTs,
    });
    assert.equal(peakCost.offPeak, false, `${model} cost peak flag`);
    assert.ok(Math.abs(peakCost.costUsd - 0.0015) < 1e-12, `${model} peak cost`);
  }
});
