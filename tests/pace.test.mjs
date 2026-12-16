import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PACE_TIERS,
  WINDOW_MS,
  buildGptResetAdvice,
  computePrimaryRecommendation,
  computeWindowPace,
  formatShortDuration,
  worstPaceTier,
} from '../sidecar/lib/pace.mjs';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-01T12:00:00.000Z');

function iso(ms) {
  return new Date(ms).toISOString();
}

function win(paceTier, remPct) {
  return { paceTier, paceLabel: PACE_TIERS[paceTier], remPct };
}

function agyWith({ available = true, gemini = [], claude = [] } = {}) {
  return {
    available,
    pools: {
      gemini: { windows: gemini },
      claude: { windows: claude },
    },
  };
}

function gptWith({
  available = true,
  w5 = win('comfortable', 80),
  w7 = win('comfortable', 80),
  rateLimitReached = false,
} = {}) {
  return {
    available,
    rateLimitReached,
    windows: { '5h': w5, '7d': w7 },
  };
}

function opcGoWith({
  w5 = win('comfortable', 80),
  w7 = win('comfortable', 80),
  monthly = win('comfortable', 80),
  zenAvailable = false,
} = {}) {
  return {
    goAvailable: true,
    zenAvailable,
    windows: { '5h': w5, '7d': w7, monthly },
  };
}

test('WINDOW_MS and PACE_TIERS expose the contract constants', () => {
  assert.deepEqual(WINDOW_MS, {
    '5h': 5 * HOUR,
    '7d': 7 * DAY,
    weekly: 7 * DAY,
    monthly: 30 * DAY,
  });
  assert.deepEqual(PACE_TIERS, {
    comfortable: '宽裕',
    borderline: '踩线',
    overload: '过载',
    unknown: '未知',
  });
});

test('formatShortDuration formats zero, sub-minute, minutes, hours, and days concisely', () => {
  assert.equal(formatShortDuration(Number.NaN), '0分钟');
  assert.equal(formatShortDuration(-1000), '0分钟');
  assert.equal(formatShortDuration(0), '0分钟');
  assert.equal(formatShortDuration(59_999), '<1分钟');
  assert.equal(formatShortDuration(60_000), '1分钟');
  assert.equal(formatShortDuration(30 * MINUTE), '30分钟');
  assert.equal(formatShortDuration(HOUR), '1小时');
  assert.equal(formatShortDuration(90 * MINUTE), '1小时 30分');
  assert.equal(formatShortDuration(DAY), '1天');
  assert.equal(formatShortDuration(25 * HOUR), '1天 1小时');
  assert.equal(formatShortDuration(36 * HOUR), '1天 12小时');
  assert.equal(formatShortDuration(36 * HOUR + 45 * MINUTE), '1天 12小时');
});

test('worstPaceTier returns the highest severity across iterables', () => {
  assert.equal(worstPaceTier([]), 'unknown');
  assert.equal(worstPaceTier(null), 'unknown');
  assert.equal(worstPaceTier(['nonsense']), 'unknown');
  assert.equal(worstPaceTier(['unknown']), 'unknown');
  assert.equal(worstPaceTier(['unknown', 'comfortable']), 'comfortable');
  assert.equal(worstPaceTier(['comfortable', 'borderline']), 'borderline');
  assert.equal(worstPaceTier(new Set(['borderline', 'overload', 'comfortable'])), 'overload');
  assert.equal(worstPaceTier(['unknown', 'overload']), 'overload');
});

test('computeWindowPace returns the unavailable contract shape when neither percentage is finite', () => {
  const result = computeWindowPace({
    key: '7d',
    label: 'GPT 7d',
    resetAt: iso(NOW + DAY),
    nowMs: NOW,
  });

  assert.deepEqual(result, {
    key: '7d',
    label: 'GPT 7d',
    available: false,
    remPct: null,
    usedPct: null,
    resetAt: null,
    resetInMs: null,
    windowMs: 7 * DAY,
    elapsedPct: null,
    burnRatio: null,
    etaMs: null,
    etaAt: null,
    etaLabel: '未知',
    willExhaustEarly: false,
    sampleInsufficient: false,
    paceTier: 'unknown',
    paceLabel: '未知',
  });

  const custom = computeWindowPace({ key: 'custom', usedPct: '50', nowMs: NOW });
  assert.equal(custom.available, false);
  assert.equal(custom.windowMs, null);
});

test('computeWindowPace: comfortable pace with no early exhaustion', () => {
  const resetInMs = 3.5 * DAY;
  const result = computeWindowPace({
    key: '7d',
    label: 'GPT 7d',
    usedPct: 30,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  assert.equal(result.available, true);
  assert.equal(result.remPct, 70);
  assert.equal(result.usedPct, 30);
  assert.equal(result.windowMs, 7 * DAY);
  assert.equal(result.resetAt, iso(NOW + resetInMs));
  assert.equal(result.resetInMs, resetInMs);
  assert.equal(result.elapsedPct, 50);
  assert.equal(result.burnRatio, 0.6);
  assert.equal(result.etaMs, null);
  assert.equal(result.etaAt, null);
  assert.equal(result.etaLabel, '不会提前耗尽');
  assert.equal(result.willExhaustEarly, false);
  assert.equal(result.sampleInsufficient, false);
  assert.equal(result.paceTier, 'comfortable');
  assert.equal(result.paceLabel, '宽裕');
});

test('computeWindowPace: borderline is inclusive at burnRatio 0.85 and 1.15', () => {
  const resetInMs = 3.5 * DAY;

  const lower = computeWindowPace({
    key: '7d',
    usedPct: 42.5,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });
  assert.equal(lower.burnRatio, 0.85);
  assert.equal(lower.remPct, 57.5);
  assert.equal(lower.paceTier, 'borderline');
  assert.equal(lower.paceLabel, '踩线');
  assert.equal(lower.willExhaustEarly, false);
  assert.equal(lower.etaMs, null);
  assert.equal(lower.etaLabel, '不会提前耗尽');

  const upper = computeWindowPace({
    key: '7d',
    usedPct: 57.5,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });
  const expectedEtaMs = Math.round(42.5 / (57.5 / (3.5 * DAY)));
  assert.equal(upper.burnRatio, 1.15);
  assert.equal(upper.paceTier, 'borderline');
  assert.equal(upper.paceLabel, '踩线');
  assert.equal(upper.willExhaustEarly, true);
  assert.equal(upper.etaMs, expectedEtaMs);
  assert.equal(upper.etaAt, iso(NOW + expectedEtaMs));
  assert.equal(upper.etaLabel, `约 ${formatShortDuration(expectedEtaMs)}后耗尽`);
});

test('computeWindowPace: overload when burnRatio exceeds 1.15', () => {
  const resetInMs = 3.5 * DAY;
  const result = computeWindowPace({
    key: '7d',
    usedPct: 58,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  assert.equal(result.burnRatio, 1.16);
  assert.equal(result.paceTier, 'overload');
  assert.equal(result.paceLabel, '过载');
  assert.equal(result.willExhaustEarly, true);
  assert.ok(result.etaMs > 0 && result.etaMs < resetInMs);
  assert.equal(result.etaAt, iso(NOW + result.etaMs));
});

test('computeWindowPace: overload when remPct < 15 even if burnRatio is under 0.85', () => {
  const resetInMs = 0.2 * 7 * DAY;
  const result = computeWindowPace({
    key: '7d',
    usedPct: 88,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  const expectedEtaMs = Math.round(12 / (88 / (0.8 * 7 * DAY)));
  assert.equal(result.remPct, 12);
  assert.equal(result.elapsedPct, 80);
  assert.equal(result.burnRatio, 1.1);
  assert.ok(result.burnRatio < 1.15);
  assert.equal(result.paceTier, 'overload');
  assert.equal(result.paceLabel, '过载');
  assert.equal(result.willExhaustEarly, true);
  assert.equal(result.etaMs, expectedEtaMs);
  assert.equal(result.etaAt, iso(NOW + expectedEtaMs));
});

test('computeWindowPace: classifies pace before 2-decimal rounding near 0.85 and 1.15 boundaries', () => {
  const resetInMs = 3.5 * DAY;
  // 57.6% used at 50% elapsed => rawBurnRatio = 1.152 (rounds to 1.15), must be overload (> 1.15)
  const justOver = computeWindowPace({
    key: '7d',
    usedPct: 57.6,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });
  assert.equal(justOver.burnRatio, 1.15);
  assert.equal(justOver.paceTier, 'overload');

  // 42.4% used at 50% elapsed => rawBurnRatio = 0.848 (rounds to 0.85), must be comfortable (< 0.85)
  const justUnder = computeWindowPace({
    key: '7d',
    usedPct: 42.4,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });
  assert.equal(justUnder.burnRatio, 0.85);
  assert.equal(justUnder.paceTier, 'comfortable');
});

test('computeWindowPace: freshly reset at elapsedMs 0 returns insufficient sample without divide-by-zero', () => {
  const result = computeWindowPace({
    key: '7d',
    usedPct: 4,
    resetAt: iso(NOW + 7 * DAY),
    nowMs: NOW,
  });

  assert.equal(result.elapsedPct, 0);
  assert.equal(result.burnRatio, null);
  assert.equal(result.etaMs, null);
  assert.equal(result.etaAt, null);
  assert.equal(result.etaLabel, '刚刷新 · 样本不足');
  assert.equal(result.willExhaustEarly, false);
  assert.equal(result.sampleInsufficient, true);
  assert.equal(result.paceTier, 'comfortable');
  assert.equal(result.paceLabel, '宽裕');
});

test('computeWindowPace: elapsedFraction 0.01 is treated as insufficient sample and not a false alarm', () => {
  const resetInMs = Math.round(0.99 * 7 * DAY);
  const result = computeWindowPace({
    key: '7d',
    usedPct: 20,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  assert.equal(result.elapsedPct, 1);
  assert.equal(result.burnRatio, null);
  assert.equal(result.etaMs, null);
  assert.equal(result.etaAt, null);
  assert.equal(result.etaLabel, '刚刷新 · 样本不足');
  assert.equal(result.willExhaustEarly, false);
  assert.equal(result.sampleInsufficient, true);
  assert.equal(result.paceTier, 'comfortable');

  const lowRem = computeWindowPace({
    key: '7d',
    usedPct: 90,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });
  assert.equal(lowRem.remPct, 10);
  assert.equal(lowRem.sampleInsufficient, true);
  assert.equal(lowRem.burnRatio, null);
  assert.equal(lowRem.etaMs, null);
  assert.equal(lowRem.etaLabel, '刚刷新 · 样本不足');
  assert.equal(lowRem.paceTier, 'overload');
  assert.equal(lowRem.paceLabel, '过载');
});

test('computeWindowPace: usedPct 0 with an active reset is comfortable with zero burn', () => {
  const resetInMs = 2 * HOUR;
  const result = computeWindowPace({
    key: '5h',
    remPct: 100,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  assert.equal(result.remPct, 100);
  assert.equal(result.usedPct, 0);
  assert.equal(result.elapsedPct, 60);
  assert.equal(result.burnRatio, 0);
  assert.equal(result.etaMs, null);
  assert.equal(result.etaAt, null);
  assert.equal(result.etaLabel, '不会提前耗尽');
  assert.equal(result.willExhaustEarly, false);
  assert.equal(result.sampleInsufficient, false);
  assert.equal(result.paceTier, 'comfortable');
  assert.equal(result.paceLabel, '宽裕');
});

test('computeWindowPace: remPct 0 with an active reset reports exhausted immediately', () => {
  const resetInMs = 2.5 * HOUR;
  const result = computeWindowPace({
    key: '5h',
    remPct: 0,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  assert.equal(result.remPct, 0);
  assert.equal(result.usedPct, 100);
  assert.equal(result.elapsedPct, 50);
  assert.equal(result.burnRatio, 2);
  assert.equal(result.etaMs, 0);
  assert.equal(result.etaAt, iso(NOW));
  assert.equal(result.etaLabel, '已耗尽');
  assert.equal(result.willExhaustEarly, true);
  assert.equal(result.sampleInsufficient, false);
  assert.equal(result.paceTier, 'overload');
  assert.equal(result.paceLabel, '过载');

  const freshExhausted = computeWindowPace({
    key: '5h',
    remPct: 0,
    resetAt: iso(NOW + Math.round(0.99 * 5 * HOUR)),
    nowMs: NOW,
  });
  assert.equal(freshExhausted.elapsedPct, 1);
  assert.equal(freshExhausted.burnRatio, null);
  assert.equal(freshExhausted.etaMs, 0);
  assert.equal(freshExhausted.etaAt, iso(NOW));
  assert.equal(freshExhausted.etaLabel, '已耗尽');
  assert.equal(freshExhausted.willExhaustEarly, true);
  assert.equal(freshExhausted.sampleInsufficient, true);
  assert.equal(freshExhausted.paceTier, 'overload');
});

test('computeWindowPace: early ETA computes exact etaMs, etaAt, and label', () => {
  const resetInMs = 2.5 * HOUR;
  const result = computeWindowPace({
    key: '5h',
    usedPct: 80,
    resetAt: iso(NOW + resetInMs),
    nowMs: NOW,
  });

  assert.equal(result.elapsedPct, 50);
  assert.equal(result.burnRatio, 1.6);
  assert.equal(result.willExhaustEarly, true);
  assert.equal(result.etaMs, 37.5 * MINUTE);
  assert.equal(result.etaAt, iso(NOW + 37.5 * MINUTE));
  assert.equal(result.etaLabel, '约 37分钟后耗尽');
  assert.equal(result.paceTier, 'overload');
});

test('computeWindowPace: missing resetAt yields unknown pace and never falsely predicts early exhaustion', () => {
  const mid = computeWindowPace({ key: '7d', usedPct: 50, nowMs: NOW });
  assert.equal(mid.available, true);
  assert.equal(mid.resetAt, null);
  assert.equal(mid.resetInMs, null);
  assert.equal(mid.elapsedPct, null);
  assert.equal(mid.burnRatio, null);
  assert.equal(mid.etaMs, null);
  assert.equal(mid.etaAt, null);
  assert.equal(mid.etaLabel, '重置时间未知');
  assert.equal(mid.willExhaustEarly, false);
  assert.equal(mid.paceTier, 'unknown');
  assert.equal(mid.paceLabel, '未知');

  const low = computeWindowPace({ key: '7d', usedPct: 90, nowMs: NOW });
  assert.equal(low.remPct, 10);
  assert.equal(low.etaLabel, '重置时间未知');
  assert.equal(low.willExhaustEarly, false);
  assert.equal(low.paceTier, 'overload');
  assert.equal(low.paceLabel, '过载');

  const exhausted = computeWindowPace({ key: '7d', usedPct: 100, nowMs: NOW });
  assert.equal(exhausted.remPct, 0);
  assert.equal(exhausted.etaLabel, '已耗尽');
  assert.equal(exhausted.willExhaustEarly, true);
  assert.equal(exhausted.paceTier, 'overload');

  const empty = computeWindowPace({ key: '7d', usedPct: 0, nowMs: NOW });
  assert.equal(empty.elapsedPct, 0);
  assert.equal(empty.burnRatio, 0);
  assert.equal(empty.etaLabel, '不会提前耗尽');
  assert.equal(empty.willExhaustEarly, false);
  assert.equal(empty.paceTier, 'comfortable');
  assert.equal(empty.paceLabel, '宽裕');
});

test('computeWindowPace: past resetAt keeps parsed ISO in legacy fallback without ETA', () => {
  const pastIso = iso(NOW - HOUR);
  const result = computeWindowPace({
    key: '5h',
    usedPct: 30,
    resetAt: pastIso,
    nowMs: NOW,
  });

  assert.equal(result.available, true);
  assert.equal(result.resetAt, pastIso);
  assert.equal(result.resetInMs, null);
  assert.equal(result.elapsedPct, null);
  assert.equal(result.burnRatio, null);
  assert.equal(result.etaLabel, '重置时间未知');
  assert.equal(result.willExhaustEarly, false);
  assert.equal(result.paceTier, 'unknown');
});

test('computeWindowPace: window resolution supports monthly, explicit overrides, remPct precedence, and clamping', () => {
  const monthly = computeWindowPace({
    key: 'monthly',
    usedPct: 50,
    resetAt: iso(NOW + 15 * DAY),
    nowMs: NOW,
  });
  assert.equal(monthly.windowMs, 30 * DAY);
  assert.equal(monthly.elapsedPct, 50);
  assert.equal(monthly.burnRatio, 1);
  assert.equal(monthly.paceTier, 'borderline');
  assert.equal(monthly.paceLabel, '踩线');

  const overridden = computeWindowPace({
    key: '7d',
    windowMs: 12 * HOUR,
    usedPct: 30,
    resetAt: iso(NOW + 6 * HOUR),
    nowMs: NOW,
  });
  assert.equal(overridden.windowMs, 12 * HOUR);
  assert.equal(overridden.elapsedPct, 50);
  assert.equal(overridden.burnRatio, 0.6);
  assert.equal(overridden.paceTier, 'comfortable');

  const remPrecedence = computeWindowPace({
    key: '7d',
    remPct: 90,
    usedPct: 80,
    resetAt: iso(NOW + 3.5 * DAY),
    nowMs: NOW,
  });
  assert.equal(remPrecedence.remPct, 90);
  assert.equal(remPrecedence.usedPct, 10);
  assert.equal(remPrecedence.burnRatio, 0.2);
  assert.equal(remPrecedence.paceTier, 'comfortable');

  const clampedHigh = computeWindowPace({
    key: '7d',
    remPct: 150,
    resetAt: iso(NOW + 3.5 * DAY),
    nowMs: NOW,
  });
  assert.equal(clampedHigh.remPct, 100);
  assert.equal(clampedHigh.usedPct, 0);
  assert.equal(clampedHigh.burnRatio, 0);
  assert.equal(clampedHigh.paceTier, 'comfortable');

  const clampedLow = computeWindowPace({
    key: '7d',
    usedPct: -10,
    resetAt: iso(NOW + 3.5 * DAY),
    nowMs: NOW,
  });
  assert.equal(clampedLow.remPct, 100);
  assert.equal(clampedLow.usedPct, 0);
});

test('computePrimaryRecommendation: balanced platforms picks the best pace then highest minRemPct, preferring Gemini windows', () => {
  const result = computePrimaryRecommendation({
    agy: agyWith({
      gemini: [win('comfortable', 80)],
      claude: [win('overload', 5)],
    }),
    gpt: gptWith({ w5: win('comfortable', 90), w7: win('comfortable', 70) }),
    opc: opcGoWith({
      w5: win('comfortable', 90),
      w7: win('comfortable', 85),
      monthly: win('comfortable', 80),
    }),
  });

  assert.equal(result.readOnly, true);
  assert.equal(result.recommendedPlatform, 'AGY');
  assert.equal(result.tone, 'ok');
  assert.match(result.headline, /AGY/);
  assert.match(result.summary, /宽裕/);
  assert.ok(Array.isArray(result.reasons) && result.reasons.length > 0);
  assert.ok(result.reasons.every((reason) => typeof reason === 'string'));
});

test('computePrimaryRecommendation: single overloaded platform is avoided when healthier ones exist', () => {
  const result = computePrimaryRecommendation({
    agy: agyWith({ gemini: [win('comfortable', 70)] }),
    gpt: gptWith({ w5: win('comfortable', 80), w7: win('overload', 20) }),
    opc: opcGoWith({
      w5: win('comfortable', 60),
      w7: win('comfortable', 60),
      monthly: win('comfortable', 60),
    }),
  });

  assert.equal(result.readOnly, true);
  assert.equal(result.recommendedPlatform, 'AGY');
  assert.equal(result.tone, 'ok');
  assert.match(result.summary, /GPT/);
  assert.match(result.summary, /过载/);
  assert.match(result.summary, /避开/);
});

test('computePrimaryRecommendation: GPT rateLimitReached forces overload even when windows look comfortable', () => {
  const result = computePrimaryRecommendation({
    agy: agyWith({ gemini: [win('comfortable', 60)] }),
    gpt: gptWith({
      w5: win('comfortable', 95),
      w7: win('comfortable', 90),
      rateLimitReached: true,
    }),
    opc: opcGoWith({
      w5: win('borderline', 55),
      w7: win('comfortable', 90),
      monthly: win('comfortable', 90),
    }),
  });

  assert.equal(result.readOnly, true);
  assert.equal(result.recommendedPlatform, 'AGY');
  assert.equal(result.tone, 'ok');
  assert.match(result.reasons.join('\n'), /GPT.*限流/);
  assert.match(result.summary, /GPT 处于过载/);
});

test('computePrimaryRecommendation: Zen-only OPC yields to healthy quota-bearing platforms and acts as fallback', () => {
  const onlyZen = computePrimaryRecommendation({
    agy: { available: false, pools: {} },
    gpt: { available: false, windows: {} },
    opc: { goAvailable: false, zenAvailable: true, windows: {} },
  });

  assert.equal(onlyZen.readOnly, true);
  assert.equal(onlyZen.recommendedPlatform, 'OPC');
  assert.equal(onlyZen.tone, 'ok');
  assert.match(onlyZen.headline, /OPC · Zen/);
  assert.match(onlyZen.summary, /OPC · Zen/);
  assert.match(onlyZen.reasons.join('\n'), /OPC · Zen/);

  const withHealthyGpt = computePrimaryRecommendation({
    agy: { available: false, pools: {} },
    gpt: gptWith({ w5: win('comfortable', 70), w7: win('comfortable', 70) }),
    opc: { goAvailable: false, zenAvailable: true, windows: {} },
  });
  assert.equal(withHealthyGpt.recommendedPlatform, 'GPT');
  assert.match(withHealthyGpt.summary, /OPC · Zen/);
});

test('computePrimaryRecommendation: partial-unavailable overload uses scoped copy instead of claiming all three overloaded', () => {
  const result = computePrimaryRecommendation({
    agy: { available: false, pools: {} },
    gpt: gptWith({ w5: win('overload', 10), w7: win('overload', 20) }),
    opc: { goAvailable: false, zenAvailable: false, windows: {} },
  });
  assert.equal(result.recommendedPlatform, 'GPT');
  assert.equal(result.tone, 'err');
  assert.match(result.headline, /当前可用平台均过载/);
  assert.match(result.summary, /当前可用平台当前均处于过载状态/);
  assert.doesNotMatch(result.summary, /三端当前均处于过载状态/);
  assert.doesNotMatch(result.reasons.join('\n'), /三端均过载/);
});

test('computePrimaryRecommendation: all overloaded still ranks by highest remaining quota with cautionary copy', () => {
  const result = computePrimaryRecommendation({
    agy: agyWith({
      gemini: [win('overload', 10)],
      claude: [win('comfortable', 90)],
    }),
    gpt: gptWith({ w5: win('overload', 20), w7: win('overload', 20) }),
    opc: opcGoWith({
      w5: win('overload', 15),
      w7: win('overload', 15),
      monthly: win('overload', 15),
    }),
  });

  assert.equal(result.readOnly, true);
  assert.equal(result.recommendedPlatform, 'GPT');
  assert.equal(result.tone, 'err');
  assert.match(result.headline, /过载/);
  assert.match(result.summary, /过载/);
  assert.match(result.summary, /暂缓|暂停/);
  assert.ok(Array.isArray(result.reasons) && result.reasons.length > 0);
});

test('computePrimaryRecommendation: all unavailable returns null recommendation and neutral guidance', () => {
  const result = computePrimaryRecommendation({
    agy: { available: false, pools: {} },
    gpt: { available: false, windows: {} },
    opc: { goAvailable: false, zenAvailable: false, windows: {} },
  });

  assert.equal(result.readOnly, true);
  assert.equal(result.recommendedPlatform, null);
  assert.equal(result.tone, 'neutral');
  assert.match(result.headline, /暂无可用平台/);
  assert.match(result.summary, /不可用|缺少/);
  assert.ok(result.reasons.length >= 3);
});

test('computePrimaryRecommendation: AGY falls back to Claude pool windows when Gemini windows are absent', () => {
  const result = computePrimaryRecommendation({
    agy: agyWith({
      gemini: [],
      claude: [win('comfortable', 88)],
    }),
    gpt: gptWith({ w5: win('comfortable', 80), w7: win('comfortable', 80) }),
    opc: opcGoWith({
      w5: win('comfortable', 70),
      w7: win('comfortable', 70),
      monthly: win('comfortable', 70),
    }),
  });

  assert.equal(result.recommendedPlatform, 'AGY');
  assert.equal(result.tone, 'ok');
});

test('computePrimaryRecommendation: OPC considers the monthly window when aggregating pace', () => {
  const result = computePrimaryRecommendation({
    agy: { available: false, pools: {} },
    gpt: { available: false, windows: {} },
    opc: opcGoWith({
      w5: win('comfortable', 90),
      w7: win('comfortable', 90),
      monthly: win('overload', 10),
    }),
  });

  assert.equal(result.recommendedPlatform, 'OPC');
  assert.equal(result.tone, 'err');
  assert.match(result.summary, /过载/);
});

test('computePrimaryRecommendation: OPC Zen mention appears when Go is active and Zen is online', () => {
  const result = computePrimaryRecommendation({
    agy: agyWith({ gemini: [win('comfortable', 90)] }),
    gpt: { available: false, windows: {} },
    opc: opcGoWith({
      w5: win('comfortable', 50),
      w7: win('comfortable', 50),
      monthly: win('comfortable', 50),
      zenAvailable: true,
    }),
  });

  assert.equal(result.recommendedPlatform, 'AGY');
  assert.match(result.summary, /OPC · Zen/);
  assert.match(result.reasons.join('\n'), /OPC · Zen/);
});

test('buildGptResetAdvice: inactive window returns extracted reset fields with no trigger', () => {
  const result = buildGptResetAdvice({
    gpt7dWindow: { paceTier: 'comfortable', paceLabel: '宽裕', remPct: 80 },
    resetStats: {
      officialResetCount90d: 3,
      typicalIntervalDays: { median: 7, average: 8, scope: '90d' },
      lastReset: { daysAgo: 2, dateKey: '2026-05-30' },
    },
    activeCards: [],
    nowMs: NOW,
  });

  assert.equal(result.active, false);
  assert.equal(result.paceTier, 'comfortable');
  assert.equal(result.paceLabel, '宽裕');
  assert.equal(result.daysSinceLastReset, 2);
  assert.equal(result.lastResetDate, '2026-05-30');
  assert.equal(result.typicalIntervalMedianDays, 7);
  assert.equal(result.typicalIntervalAvgDays, 8);
  assert.equal(result.intervalScope, '90d');
  assert.equal(result.officialResetCount90d, 3);
  assert.equal(result.activeCardCount, 0);
  assert.equal(result.nearestCard, null);
  assert.equal(typeof result.summary, 'string');
  assert.equal(typeof result.suggestion, 'string');
  assert.match(result.summary, /宽裕/);
  assert.match(result.summary, /无需触发/);
  assert.match(result.suggestion, /无需消耗/);
});

test('buildGptResetAdvice: inactive with no window defaults to unknown gracefully', () => {
  const result = buildGptResetAdvice({ nowMs: NOW });

  assert.equal(result.active, false);
  assert.equal(result.paceTier, 'unknown');
  assert.equal(result.paceLabel, '未知');
  assert.equal(result.daysSinceLastReset, null);
  assert.equal(result.lastResetDate, null);
  assert.equal(result.typicalIntervalMedianDays, null);
  assert.equal(result.typicalIntervalAvgDays, null);
  assert.equal(result.intervalScope, '90d');
  assert.equal(result.officialResetCount90d, 0);
  assert.equal(result.activeCardCount, 0);
  assert.equal(result.nearestCard, null);
  assert.match(result.summary, /无需触发/);
});

test('buildGptResetAdvice: active borderline combines reset history and nearest active card', () => {
  const cards = [
    { id: 'used', status: 'used', type: 'full_reset', label: 'Used', expiresAt: iso(NOW + 5 * HOUR) },
    { id: 'expired', status: 'active', type: 'custom', label: 'Expired', expiresAt: iso(NOW - 1) },
    { id: 'edge', status: 'active', type: 'custom', label: 'AtNow', expiresAt: iso(NOW) },
    { id: 'later', status: 'active', type: 'window_5h', label: 'Later', expiresAt: iso(NOW + 3 * DAY) },
    {
      id: 'nearest',
      status: 'active',
      type: 'full_reset',
      label: 'Nearest',
      expiresAt: iso(NOW + 12 * HOUR),
    },
    { id: 'bad', status: 'active', type: 'custom', label: 'BadDate', expiresAt: 'not-a-date' },
    { id: 'nostatus', type: 'custom', label: 'NoStatus', expiresAt: iso(NOW + HOUR) },
  ];
  const snapshot = JSON.stringify(cards);

  const result = buildGptResetAdvice({
    gpt7dWindow: { paceTier: 'borderline', paceLabel: '踩线' },
    resetStats: {
      officialResetCount90d: 4,
      typicalIntervalDays: {
        median: 6.5,
        average: 7.25,
        sampleCount: 5,
        scope: '90d',
      },
      lastReset: {
        id: 'reset-1',
        eventAt: iso(NOW - 5 * DAY),
        dateKey: '2026-05-27',
        daysAgo: 5,
      },
    },
    activeCards: cards,
    nowMs: NOW,
  });

  assert.equal(result.active, true);
  assert.equal(result.paceTier, 'borderline');
  assert.equal(result.paceLabel, '踩线');
  assert.equal(result.daysSinceLastReset, 5);
  assert.equal(result.lastResetDate, '2026-05-27');
  assert.equal(result.typicalIntervalMedianDays, 6.5);
  assert.equal(result.typicalIntervalAvgDays, 7.25);
  assert.equal(result.intervalScope, '90d');
  assert.equal(result.officialResetCount90d, 4);
  assert.equal(result.activeCardCount, 2);
  assert.deepEqual(result.nearestCard, {
    id: 'nearest',
    label: 'Nearest',
    type: 'full_reset',
    expiresAt: iso(NOW + 12 * HOUR),
    remainingMs: 12 * HOUR,
    urgency: 'crit',
  });
  assert.match(result.summary, /踩线/);
  assert.match(result.summary, /5 天/);
  assert.match(result.summary, /2026-05-27/);
  assert.match(result.summary, /6\.5 天/);
  assert.match(result.summary, /7\.3 天/);
  assert.match(result.summary, /4 次/);
  assert.match(result.summary, /2 张/);
  assert.match(result.summary, /Nearest/);
  assert.match(result.suggestion, /踩线/);
  assert.match(result.suggestion, /短于常见间隔/);
  assert.match(result.suggestion, /Nearest/);
  assert.match(result.suggestion, /12小时/);
  assert.equal(JSON.stringify(cards), snapshot);
});

test('buildGptResetAdvice: active overload without reset history or cards stays graceful', () => {
  const result = buildGptResetAdvice({
    gpt7dWindow: { paceTier: 'overload', paceLabel: '过载' },
    resetStats: null,
    activeCards: [],
    nowMs: NOW,
  });

  assert.equal(result.active, true);
  assert.equal(result.paceTier, 'overload');
  assert.equal(result.paceLabel, '过载');
  assert.equal(result.daysSinceLastReset, null);
  assert.equal(result.lastResetDate, null);
  assert.equal(result.typicalIntervalMedianDays, null);
  assert.equal(result.typicalIntervalAvgDays, null);
  assert.equal(result.intervalScope, '90d');
  assert.equal(result.officialResetCount90d, 0);
  assert.equal(result.activeCardCount, 0);
  assert.equal(result.nearestCard, null);
  assert.match(result.summary, /过载/);
  assert.match(result.summary, /暂无官方临时重置记录/);
  assert.match(result.summary, /当前没有可用的个人重置卡/);
  assert.match(result.suggestion, /过载/);
  assert.match(result.suggestion, /暂无历史重置记录/);
  assert.match(result.suggestion, /无可用个人重置卡/);
});

test('buildGptResetAdvice: overloaded when days since reset exceed typical interval and card is warn-level', () => {
  const result = buildGptResetAdvice({
    gpt7dWindow: { paceTier: 'overload', paceLabel: '过载' },
    resetStats: {
      officialResetCount90d: 2,
      typicalIntervalDays: { median: 7, average: 8.4, scope: 'all' },
      lastReset: { daysAgo: 10, dateKey: '2026-05-22' },
    },
    activeCards: [
      { id: 'warn', status: 'active', type: 'full_reset', label: 'WarnCard', expiresAt: iso(NOW + 36 * HOUR) },
    ],
    nowMs: NOW,
  });

  assert.equal(result.active, true);
  assert.equal(result.intervalScope, 'all');
  assert.equal(result.officialResetCount90d, 2);
  assert.equal(result.activeCardCount, 1);
  assert.deepEqual(result.nearestCard, {
    id: 'warn',
    label: 'WarnCard',
    type: 'full_reset',
    expiresAt: iso(NOW + 36 * HOUR),
    remainingMs: 36 * HOUR,
    urgency: 'warn',
  });
  assert.match(result.summary, /历史常见间隔中位数约 7 天/);
  assert.match(result.summary, /10 天/);
  assert.match(result.suggestion, /已达到或超过常见间隔/);
  assert.match(result.suggestion, /结合消耗节奏/);
});

test('buildGptResetAdvice: far-future active card is ok urgency and selected as nearest when alone', () => {
  const result = buildGptResetAdvice({
    gpt7dWindow: { paceTier: 'overload', paceLabel: '过载' },
    resetStats: null,
    activeCards: [
      { id: 'ok', status: 'active', type: 'custom', label: 'FarCard', expiresAt: iso(NOW + 3 * DAY) },
    ],
    nowMs: NOW,
  });

  assert.equal(result.activeCardCount, 1);
  assert.equal(result.nearestCard.urgency, 'ok');
  assert.equal(result.nearestCard.remainingMs, 3 * DAY);
  assert.match(result.suggestion, /可考虑消耗手牌「FarCard」/);
});
