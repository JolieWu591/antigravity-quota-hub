/**
 * Pure quota pace prediction, primary-platform recommendation, and GPT reset advice.
 * Zero external dependencies and zero filesystem/network I/O.
 */

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const WINDOW_MS = {
  '5h': 5 * HOUR_MS,
  '7d': 7 * DAY_MS,
  weekly: 7 * DAY_MS,
  monthly: 30 * DAY_MS,
};

export const PACE_TIERS = {
  comfortable: '宽裕',
  borderline: '踩线',
  overload: '过载',
  unknown: '未知',
};

const PACE_SEVERITY = {
  unknown: 0,
  comfortable: 1,
  borderline: 2,
  overload: 3,
};

const PLATFORM_ORDER = {
  AGY: 0,
  GPT: 1,
  OPC: 2,
};

const PICK_PACE_RANK = {
  comfortable: 0,
  borderline: 1,
  unknown: 2,
  overload: 3,
};

function round1(value) {
  return Math.round(value * 10) / 10;
}

function clampPct(value) {
  return Math.min(100, Math.max(0, value));
}

function toMs(value) {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return Date.parse(value);
  }
  return Number.NaN;
}

function isWindowObject(value) {
  return Boolean(value) && typeof value === 'object';
}

function collectWindowList(windows) {
  if (Array.isArray(windows)) {
    return windows.filter(isWindowObject);
  }
  if (windows && typeof windows === 'object') {
    return Object.values(windows).filter(isWindowObject);
  }
  return [];
}

function readWindowPaceTier(win) {
  if (!win || typeof win !== 'object') {
    return 'unknown';
  }
  const tier = win.paceTier;
  if (typeof tier === 'string' && Object.prototype.hasOwnProperty.call(PACE_SEVERITY, tier)) {
    return tier;
  }
  const rem = win.remPct;
  if (typeof rem === 'number' && Number.isFinite(rem)) {
    return rem < 15 ? 'overload' : 'unknown';
  }
  return 'unknown';
}

function readWindowRemPct(win) {
  if (!win || typeof win !== 'object') {
    return null;
  }
  const rem = win.remPct;
  return typeof rem === 'number' && Number.isFinite(rem) ? clampPct(rem) : null;
}

function summarizeWindows(windows) {
  const list = Array.isArray(windows) ? windows : [];
  const tiers = [];
  let minRemPct = null;
  for (const win of list) {
    if (!isWindowObject(win)) {
      continue;
    }
    tiers.push(readWindowPaceTier(win));
    const rem = readWindowRemPct(win);
    if (rem !== null) {
      minRemPct = minRemPct === null ? rem : Math.min(minRemPct, rem);
    }
  }
  return {
    paceTier: tiers.length > 0 ? worstPaceTier(tiers) : 'unknown',
    minRemPct,
  };
}

function getAgyWindows(agy) {
  const pools = agy?.pools && typeof agy.pools === 'object' ? agy.pools : {};
  const geminiWindows = collectWindowList(pools.gemini?.windows);
  if (geminiWindows.length > 0) {
    return geminiWindows;
  }
  const claudeWindows = collectWindowList(pools.claude?.windows);
  if (claudeWindows.length > 0) {
    return claudeWindows;
  }
  const otherWindows = [];
  for (const [name, pool] of Object.entries(pools)) {
    if (name === 'gemini' || name === 'claude') {
      continue;
    }
    otherWindows.push(...collectWindowList(pool?.windows));
  }
  if (otherWindows.length > 0) {
    return otherWindows;
  }
  return collectWindowList(agy?.windows);
}

function evaluatePlatforms({ agy, gpt, opc } = {}) {
  const candidates = [];

  if (agy?.available) {
    const windows = getAgyWindows(agy);
    const { paceTier, minRemPct } = summarizeWindows(windows);
    candidates.push({
      platform: 'AGY',
      available: true,
      paceTier,
      paceLabel: PACE_TIERS[paceTier],
      minRemPct,
      windowCount: windows.length,
      zenOnly: false,
      zenAvailable: false,
      rateLimited: false,
    });
  } else {
    candidates.push({
      platform: 'AGY',
      available: false,
      paceTier: 'unknown',
      paceLabel: PACE_TIERS.unknown,
      minRemPct: null,
      windowCount: 0,
      zenOnly: false,
      zenAvailable: false,
      rateLimited: false,
    });
  }

  if (gpt?.available) {
    const windows = [gpt?.windows?.['5h'], gpt?.windows?.['7d']].filter(isWindowObject);
    const aggregate = summarizeWindows(windows);
    const rateLimited = gpt?.rateLimitReached === true;
    const paceTier = rateLimited ? 'overload' : aggregate.paceTier;
    candidates.push({
      platform: 'GPT',
      available: true,
      paceTier,
      paceLabel: PACE_TIERS[paceTier],
      minRemPct: aggregate.minRemPct,
      windowCount: windows.length,
      zenOnly: false,
      zenAvailable: false,
      rateLimited,
    });
  } else {
    candidates.push({
      platform: 'GPT',
      available: false,
      paceTier: 'unknown',
      paceLabel: PACE_TIERS.unknown,
      minRemPct: null,
      windowCount: 0,
      zenOnly: false,
      zenAvailable: false,
      rateLimited: false,
    });
  }

  const goAvailable = Boolean(opc?.goAvailable);
  const zenAvailable = Boolean(opc?.zenAvailable);
  if (goAvailable) {
    const windows = [opc?.windows?.['5h'], opc?.windows?.['7d'], opc?.windows?.monthly].filter(
      isWindowObject,
    );
    const aggregate = summarizeWindows(windows);
    candidates.push({
      platform: 'OPC',
      available: true,
      paceTier: aggregate.paceTier,
      paceLabel: PACE_TIERS[aggregate.paceTier],
      minRemPct: aggregate.minRemPct,
      windowCount: windows.length,
      zenOnly: false,
      zenAvailable,
      rateLimited: false,
    });
  } else if (zenAvailable) {
    candidates.push({
      platform: 'OPC',
      available: true,
      paceTier: 'unknown',
      paceLabel: PACE_TIERS.unknown,
      minRemPct: null,
      windowCount: 0,
      zenOnly: true,
      zenAvailable: true,
      rateLimited: false,
    });
  } else {
    candidates.push({
      platform: 'OPC',
      available: false,
      paceTier: 'unknown',
      paceLabel: PACE_TIERS.unknown,
      minRemPct: null,
      windowCount: 0,
      zenOnly: false,
      zenAvailable: false,
      rateLimited: false,
    });
  }

  return candidates;
}

function compareCandidates(a, b) {
  // Zen-only OPC lacks Go quota windows; prefer platforms with healthy known quota
  // (`comfortable` / `borderline`) over Zen-only `unknown`, while still preferring
  // Zen-only over `overload`.
  const paceDiff = PICK_PACE_RANK[a.paceTier] - PICK_PACE_RANK[b.paceTier];
  if (paceDiff !== 0) {
    return paceDiff;
  }
  const aRem = a.minRemPct === null ? -1 : a.minRemPct;
  const bRem = b.minRemPct === null ? -1 : b.minRemPct;
  if (aRem !== bRem) {
    return bRem - aRem;
  }
  return PLATFORM_ORDER[a.platform] - PLATFORM_ORDER[b.platform];
}

function formatPct(value) {
  if (!Number.isFinite(value)) {
    return '未知';
  }
  return String(round1(value));
}

function candidateRemText(candidate) {
  return candidate.minRemPct !== null ? `，最低余量约 ${formatPct(candidate.minRemPct)}%` : '';
}

/**
 * Format a positive duration as concise Chinese text.
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatShortDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0分钟';
  }
  if (ms < 60000) {
    return '<1分钟';
  }
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}小时 ${mins}分` : `${hours}小时`;
  }
  return `${mins}分钟`;
}

/**
 * Return the most severe pace tier from an iterable of tiers.
 * Severity: overload > borderline > comfortable > unknown.
 *
 * @param {Iterable<string>} tiers
 * @returns {'overload' | 'borderline' | 'comfortable' | 'unknown'}
 */
export function worstPaceTier(tiers) {
  let worst = 'unknown';
  if (!tiers) {
    return worst;
  }
  for (const tier of tiers) {
    if (
      typeof tier === 'string' &&
      Object.prototype.hasOwnProperty.call(PACE_SEVERITY, tier) &&
      PACE_SEVERITY[tier] > PACE_SEVERITY[worst]
    ) {
      worst = tier;
    }
  }
  return worst;
}

/**
 * Compute pace prediction for one quota window.
 *
 * @param {{
 *   key?: string,
 *   label?: string,
 *   remPct?: number | null,
 *   usedPct?: number | null,
 *   resetAt?: string | number | null,
 *   windowMs?: number | null,
 *   nowMs?: number,
 * }} [input]
 */
export function computeWindowPace({
  key = '',
  label = '',
  remPct = null,
  usedPct = null,
  resetAt = null,
  windowMs = null,
  nowMs = Date.now(),
} = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const effectiveWindowMs =
    typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs > 0
      ? windowMs
      : Object.prototype.hasOwnProperty.call(WINDOW_MS, key)
        ? WINDOW_MS[key]
        : null;

  const hasRem = typeof remPct === 'number' && Number.isFinite(remPct);
  const hasUsed = typeof usedPct === 'number' && Number.isFinite(usedPct);

  if (!hasRem && !hasUsed) {
    return {
      key,
      label,
      available: false,
      remPct: null,
      usedPct: null,
      resetAt: null,
      resetInMs: null,
      windowMs: effectiveWindowMs,
      elapsedPct: null,
      burnRatio: null,
      etaMs: null,
      etaAt: null,
      etaLabel: '未知',
      willExhaustEarly: false,
      sampleInsufficient: false,
      paceTier: 'unknown',
      paceLabel: PACE_TIERS.unknown,
    };
  }

  let normRem;
  let normUsed;
  if (hasRem) {
    normRem = round1(clampPct(remPct));
    normUsed = round1(100 - normRem);
  } else {
    normUsed = round1(clampPct(usedPct));
    normRem = round1(100 - normUsed);
  }

  const resetAtMs = toMs(resetAt);
  const parsedResetIso = Number.isFinite(resetAtMs) ? new Date(resetAtMs).toISOString() : null;
  const hasActiveFutureReset =
    Number.isFinite(resetAtMs) &&
    resetAtMs > now &&
    Number.isFinite(effectiveWindowMs) &&
    effectiveWindowMs > 0;

  if (!hasActiveFutureReset) {
    if (normUsed <= 0) {
      return {
        key,
        label,
        available: true,
        remPct: normRem,
        usedPct: normUsed,
        resetAt: null,
        resetInMs: null,
        windowMs: effectiveWindowMs,
        elapsedPct: 0,
        burnRatio: 0,
        etaMs: null,
        etaAt: null,
        etaLabel: '不会提前耗尽',
        willExhaustEarly: false,
        sampleInsufficient: false,
        paceTier: 'comfortable',
        paceLabel: PACE_TIERS.comfortable,
      };
    }
    const lowRem = normRem < 15;
    return {
      key,
      label,
      available: true,
      remPct: normRem,
      usedPct: normUsed,
      resetAt: parsedResetIso,
      resetInMs: null,
      windowMs: effectiveWindowMs,
      elapsedPct: null,
      burnRatio: null,
      etaMs: null,
      etaAt: null,
      etaLabel: normRem <= 0 ? '已耗尽' : '重置时间未知',
      willExhaustEarly: normRem <= 0,
      sampleInsufficient: false,
      paceTier: lowRem ? 'overload' : 'unknown',
      paceLabel: lowRem ? PACE_TIERS.overload : PACE_TIERS.unknown,
    };
  }

  const resetAtIso = new Date(resetAtMs).toISOString();
  const resetInMs = Math.max(0, resetAtMs - now);
  const elapsedMs = Math.max(0, Math.min(effectiveWindowMs, effectiveWindowMs - resetInMs));
  const elapsedFraction = elapsedMs / effectiveWindowMs;
  const elapsedPct = Math.round(elapsedFraction * 1000) / 10;

  if (normUsed <= 0) {
    return {
      key,
      label,
      available: true,
      remPct: normRem,
      usedPct: normUsed,
      resetAt: resetAtIso,
      resetInMs,
      windowMs: effectiveWindowMs,
      elapsedPct,
      burnRatio: 0,
      etaMs: null,
      etaAt: null,
      etaLabel: '不会提前耗尽',
      willExhaustEarly: false,
      sampleInsufficient: false,
      paceTier: 'comfortable',
      paceLabel: PACE_TIERS.comfortable,
    };
  }

  if (normRem <= 0) {
    return {
      key,
      label,
      available: true,
      remPct: normRem,
      usedPct: normUsed,
      resetAt: resetAtIso,
      resetInMs,
      windowMs: effectiveWindowMs,
      elapsedPct,
      burnRatio:
        elapsedFraction >= 0.02 ? Math.round((1 / elapsedFraction) * 100) / 100 : null,
      etaMs: 0,
      etaAt: new Date(now).toISOString(),
      etaLabel: '已耗尽',
      willExhaustEarly: true,
      sampleInsufficient: elapsedFraction < 0.02,
      paceTier: 'overload',
      paceLabel: PACE_TIERS.overload,
    };
  }

  if (elapsedFraction < 0.02) {
    const lowRem = normRem < 15;
    return {
      key,
      label,
      available: true,
      remPct: normRem,
      usedPct: normUsed,
      resetAt: resetAtIso,
      resetInMs,
      windowMs: effectiveWindowMs,
      elapsedPct,
      burnRatio: null,
      etaMs: null,
      etaAt: null,
      etaLabel: '刚刷新 · 样本不足',
      willExhaustEarly: false,
      sampleInsufficient: true,
      paceTier: lowRem ? 'overload' : 'comfortable',
      paceLabel: lowRem ? PACE_TIERS.overload : PACE_TIERS.comfortable,
    };
  }

  const rawBurnRatio = normUsed / 100 / elapsedFraction;
  const burnRatio = Math.round(rawBurnRatio * 100) / 100;
  const rawEtaMs = Math.round(normRem / (normUsed / elapsedMs));
  const willExhaustEarly = rawEtaMs < resetInMs;
  const etaMs = willExhaustEarly ? rawEtaMs : null;
  const etaAt = willExhaustEarly ? new Date(now + rawEtaMs).toISOString() : null;
  const etaLabel = willExhaustEarly
    ? `约 ${formatShortDuration(rawEtaMs)}后耗尽`
    : '不会提前耗尽';

  let paceTier = 'comfortable';
  if (normRem < 15 || rawBurnRatio > 1.15 + 1e-9) {
    paceTier = 'overload';
  } else if (rawBurnRatio >= 0.85 - 1e-9) {
    paceTier = 'borderline';
  }

  return {
    key,
    label,
    available: true,
    remPct: normRem,
    usedPct: normUsed,
    resetAt: resetAtIso,
    resetInMs,
    windowMs: effectiveWindowMs,
    elapsedPct,
    burnRatio,
    etaMs,
    etaAt,
    etaLabel,
    willExhaustEarly,
    sampleInsufficient: false,
    paceTier,
    paceLabel: PACE_TIERS[paceTier],
  };
}

/**
 * Produce a read-only primary platform recommendation across AGY, GPT, and OPC.
 *
 * @param {{ agy?: Record<string, unknown>, gpt?: Record<string, unknown>, opc?: Record<string, unknown> }} [input]
 */
export function computePrimaryRecommendation({ agy, gpt, opc } = {}) {
  const candidates = evaluatePlatforms({ agy, gpt, opc });
  const available = candidates.filter((candidate) => candidate.available);
  const reasons = candidates.map((candidate) => {
    if (!candidate.available) {
      return `${candidate.platform} 当前不可用，已排除。`;
    }
    if (candidate.platform === 'OPC' && candidate.zenOnly) {
      return 'OPC · Go 不可用，OPC · Zen 统计可用（无固定百分比配额窗口）。';
    }
    const details = [];
    if (candidate.platform === 'GPT' && candidate.rateLimited) {
      details.push('触发限流标记，按过载处理');
    }
    details.push(`节奏${candidate.paceLabel}`);
    if (candidate.minRemPct !== null) {
      details.push(`最低余量约 ${formatPct(candidate.minRemPct)}%`);
    }
    let line = `${candidate.platform}：${details.join('，')}。`;
    if (candidate.platform === 'OPC' && candidate.zenAvailable && !candidate.zenOnly) {
      line += 'OPC · Zen 同时在线，可分担轻量请求。';
    }
    return line;
  });

  if (available.length === 0) {
    reasons.push('三端均不可用，无法给出主力平台。');
    return {
      readOnly: true,
      recommendedPlatform: null,
      tone: 'neutral',
      headline: '主力建议：暂无可用平台',
      summary:
        '三端当前均不可用或缺少有效额度数据，请等待探针恢复后再查看；本建议仅供参考，不会修改任何配置。',
      reasons,
    };
  }

  const ranked = [...available].sort(compareCandidates);
  const best = ranked[0];
  const others = candidates.filter((candidate) => candidate.platform !== best.platform);
  const allOverload = best.paceTier === 'overload';
  const overloadScope = available.length >= 3 ? '三端' : '当前可用平台';
  const bestLabel = best.zenOnly ? 'OPC · Zen' : best.platform;

  let headline;
  let tone;
  if (best.zenOnly) {
    headline = '主力建议：优先使用 OPC · Zen';
    tone = 'ok';
  } else if (allOverload) {
    headline = `主力建议：${overloadScope}均过载，建议暂缓消耗`;
    tone = 'err';
  } else if (best.paceTier === 'comfortable') {
    headline = `主力建议：优先使用 ${best.platform}`;
    tone = 'ok';
  } else if (best.paceTier === 'borderline') {
    headline = `主力建议：优先使用 ${best.platform}（踩线）`;
    tone = 'warn';
  } else {
    headline = `主力建议：优先使用 ${best.platform}（节奏未知）`;
    tone = 'neutral';
  }

  let summary;
  if (best.zenOnly) {
    summary = 'OPC · Go 当前不可用，OPC · Zen 统计可用（不占 Go 配额），可优先使用 OPC · Zen 处理轻量任务。';
  } else if (allOverload) {
    summary = `${overloadScope}当前均处于过载状态，建议尽量暂停消耗并等待重置；其中 ${best.platform} 余量相对最高${candidateRemText(best)}，如必须使用请严格控制用量。`;
  } else if (best.paceTier === 'borderline') {
    summary = `建议优先使用 ${best.platform}：节奏踩线${candidateRemText(best)}，可正常使用但需留意消耗速度。`;
  } else if (best.paceTier === 'comfortable') {
    summary = `建议优先使用 ${best.platform}：节奏宽裕${candidateRemText(best)}。`;
  } else {
    summary = `建议优先使用 ${best.platform}：当前缺少足够节奏数据${candidateRemText(best)}，请结合实际水位谨慎使用。`;
  }

  if (!allOverload) {
    const overloadedOthers = others
      .filter((candidate) => candidate.available && candidate.paceTier === 'overload')
      .map((candidate) => candidate.platform);
    const unavailableOthers = others
      .filter((candidate) => !candidate.available)
      .map((candidate) => candidate.platform);
    const notes = [];
    if (overloadedOthers.length > 0) {
      notes.push(`${overloadedOthers.join('、')} 处于过载，建议暂时避开`);
    }
    if (unavailableOthers.length > 0) {
      notes.push(`${unavailableOthers.join('、')} 当前不可用`);
    }
    if (notes.length > 0) {
      summary += `${notes.join('；')}。`;
    }
  }

  if (opc?.zenAvailable && !best.zenOnly) {
    summary += 'OPC · Zen 统计可用，可作为轻量任务补充。';
  }

  reasons.push(
    allOverload
      ? `${overloadScope}均过载，其中 ${bestLabel} 余量相对最高，仅作为减少损耗的参考。`
      : `综合节奏档位、最低余量与平台顺序，推荐 ${bestLabel}。`,
  );

  return {
    readOnly: true,
    recommendedPlatform: best.platform,
    tone,
    headline,
    summary,
    reasons,
  };
}

function formatDayCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '';
  }
  const rounded = round1(value);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Build GPT 7d reset-linked advice without modifying cards or external state.
 *
 * @param {{
 *   gpt7dWindow?: Record<string, unknown> | null,
 *   resetStats?: Record<string, unknown> | null,
 *   activeCards?: Array<Record<string, unknown>>,
 *   nowMs?: number,
 * }} [input]
 */
export function buildGptResetAdvice({
  gpt7dWindow,
  resetStats,
  activeCards = [],
  nowMs = Date.now(),
} = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();

  const cards = (Array.isArray(activeCards) ? activeCards : [])
    .filter((card) => card && typeof card === 'object' && card.status === 'active')
    .map((card) => {
      const expiresMs = toMs(card.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= now) {
        return null;
      }
      const remainingMs = expiresMs - now;
      let urgency = 'ok';
      if (remainingMs <= DAY_MS) {
        urgency = 'crit';
      } else if (remainingMs <= 2 * DAY_MS) {
        urgency = 'warn';
      }
      return {
        id: card.id ?? null,
        label: typeof card.label === 'string' ? card.label : card.label == null ? '' : String(card.label),
        type: card.type ?? 'custom',
        expiresAt: new Date(expiresMs).toISOString(),
        remainingMs,
        urgency,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.remainingMs - b.remainingMs);

  const activeCardCount = cards.length;
  const nearestCard = cards[0] ?? null;

  const paceTier = gpt7dWindow?.paceTier || 'unknown';
  const paceLabel = gpt7dWindow?.paceLabel || '未知';
  const active = Boolean(gpt7dWindow && (paceTier === 'borderline' || paceTier === 'overload'));

  const daysSinceLastReset = resetStats?.lastReset?.daysAgo ?? null;
  const lastResetDate = resetStats?.lastReset?.dateKey ?? null;
  const typicalIntervalMedianDays = resetStats?.typicalIntervalDays?.median ?? null;
  const typicalIntervalAvgDays = resetStats?.typicalIntervalDays?.average ?? null;
  const intervalScope = resetStats?.typicalIntervalDays?.scope ?? '90d';
  const officialResetCount90d = resetStats?.officialResetCount90d ?? 0;

  let summary;
  let suggestion;

  if (!active) {
    const labelText = gpt7dWindow ? paceLabel : '未知';
    summary = `GPT 7 天窗口当前节奏${labelText}，无需触发官方重置联动提示。`;
    suggestion =
      activeCardCount > 0
        ? `当前无需消耗个人重置卡；手头 ${activeCardCount} 张可用手牌请留意过期时间。`
        : '当前无需消耗个人重置卡，保持正常节奏即可。';
  } else {
    const parts = [`GPT 7 天窗口${paceLabel}`];
    if (Number.isFinite(daysSinceLastReset)) {
      const dateText = lastResetDate ? `（${lastResetDate}）` : '';
      parts.push(`距上次官方临时重置 ${formatDayCount(daysSinceLastReset)} 天${dateText}`);
    } else {
      parts.push('暂无官方临时重置记录');
    }
    if (Number.isFinite(typicalIntervalMedianDays)) {
      const scopeText = intervalScope === '90d' ? '近 90 天' : '历史';
      const avgText = Number.isFinite(typicalIntervalAvgDays)
        ? `（均值 ${formatDayCount(typicalIntervalAvgDays)} 天）`
        : '';
      parts.push(`常见间隔中位数约 ${formatDayCount(typicalIntervalMedianDays)} 天${avgText}`);
      if (scopeText) {
        parts[parts.length - 1] = `${scopeText}${parts[parts.length - 1]}`;
      }
    }
    parts.push(`近 90 天官方临时重置 ${officialResetCount90d} 次`);
    summary = `${parts.join('；')}。`;
    if (nearestCard) {
      summary += `手头有 ${activeCardCount} 张可用个人重置卡，最近一张「${nearestCard.label}」剩余 ${formatShortDuration(nearestCard.remainingMs)}（${nearestCard.expiresAt} 过期）。`;
    } else {
      summary += '当前没有可用的个人重置卡。';
    }

    const tips = [];
    if (paceTier === 'overload') {
      tips.push('当前 7 天窗口已过载，建议优先放缓非必要请求');
    } else {
      tips.push('当前 7 天窗口踩线，建议控制消耗速度');
    }

    if (Number.isFinite(daysSinceLastReset) && Number.isFinite(typicalIntervalMedianDays)) {
      if (daysSinceLastReset >= typicalIntervalMedianDays) {
        tips.push(
          `距上次官方重置 ${formatDayCount(daysSinceLastReset)} 天已达到或超过常见间隔 ${formatDayCount(typicalIntervalMedianDays)} 天，可关注官方重置预告`,
        );
      } else {
        tips.push(
          `距上次官方重置 ${formatDayCount(daysSinceLastReset)} 天仍短于常见间隔 ${formatDayCount(typicalIntervalMedianDays)} 天，短期再遇官方重置的概率相对有限`,
        );
      }
    } else if (!Number.isFinite(daysSinceLastReset)) {
      tips.push('暂无历史重置记录可参考，请以官方预告为准');
    }

    if (nearestCard) {
      if (nearestCard.urgency === 'crit') {
        tips.push(
          `最近一张手牌「${nearestCard.label}」将在 ${formatShortDuration(nearestCard.remainingMs)} 内过期，若额度告急可考虑及时使用`,
        );
      } else if (nearestCard.urgency === 'warn') {
        tips.push(
          `最近一张手牌「${nearestCard.label}」将在 ${formatShortDuration(nearestCard.remainingMs)} 内过期，可结合消耗节奏决定是否动用`,
        );
      } else {
        tips.push(`如 7 天窗口接近耗尽，可考虑消耗手牌「${nearestCard.label}」恢复额度`);
      }
    } else {
      tips.push('手头无可用个人重置卡，建议控制消耗或等待官方重置');
    }

    suggestion = `${tips.join('；')}。`;
  }

  return {
    active,
    paceTier,
    paceLabel,
    daysSinceLastReset,
    lastResetDate,
    typicalIntervalMedianDays,
    typicalIntervalAvgDays,
    intervalScope,
    officialResetCount90d,
    activeCardCount,
    nearestCard,
    summary,
    suggestion,
  };
}
