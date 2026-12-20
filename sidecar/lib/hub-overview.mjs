import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PACE_TIERS,
  buildGptResetAdvice,
  computePrimaryRecommendation,
  computeWindowPace,
  worstPaceTier,
} from './pace.mjs';

export const DEFAULT_AGY_QUOTA_CACHE_PATH = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'sidecar_data',
  'chuanban-diag',
  'diag_server',
  'data',
  'quota-cache.json',
);

const MAX_VALID_DATE_MS = 8.64e15;

function safeToIso(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > MAX_VALID_DATE_MS) {
    return null;
  }
  return new Date(ms).toISOString();
}

function sanitizeErrorReason(raw, fallback = 'unavailable') {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const text = raw.trim();
  if (!text) {
    return fallback;
  }
  // Allow only safe short ASCII codes (e.g. missing_api_key, http_503, plugin_not_installed);
  // mask free-form exception messages that could contain headers, tokens, or filesystem paths.
  if (/^[a-z0-9_.:-]{1,64}$/i.test(text) && !text.startsWith('sk-')) {
    return text;
  }
  if (/timeout/i.test(text)) {
    return 'timeout';
  }
  if (/bearer|authorization|header|token|sk-|[a-z]:\\|\/users\/|\/home\//i.test(text)) {
    return fallback;
  }
  return fallback;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function readAgyBucketRemPct(bucket) {
  if (!bucket || typeof bucket !== 'object') {
    return null;
  }
  if (typeof bucket.remPct === 'number' && Number.isFinite(bucket.remPct)) {
    return Math.max(0, Math.min(100, round1(bucket.remPct)));
  }
  const rem = bucket.remaining;
  if (rem && typeof rem === 'object') {
    if (rem.case === 'remainingFraction' && typeof rem.value === 'number' && Number.isFinite(rem.value)) {
      return Math.max(0, Math.min(100, round1(rem.value * 100)));
    }
    if (rem.case === 'remainingPercent' && typeof rem.value === 'number' && Number.isFinite(rem.value)) {
      return Math.max(0, Math.min(100, round1(rem.value)));
    }
    if (rem.case === 'isExhausted' && rem.value) {
      return 0;
    }
  }
  const direct =
    bucket.remainingFraction !== undefined
      ? bucket.remainingFraction
      : bucket.remaining_fraction !== undefined
        ? bucket.remaining_fraction
        : null;
  if (direct !== null && direct !== undefined && direct !== '') {
    const num = Number(direct);
    if (Number.isFinite(num)) {
      return Math.max(0, Math.min(100, round1(num * 100)));
    }
  }
  return null;
}

function readAgyBucketResetIso(bucket) {
  if (!bucket || typeof bucket !== 'object') {
    return null;
  }
  const raw =
    bucket.resetAt ??
    bucket.resetSec ??
    bucket.resetTime ??
    bucket.reset_time ??
    null;
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const sec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
    return sec > 86400 ? safeToIso(sec * 1000) : null;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      const sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
      return sec > 86400 ? safeToIso(sec * 1000) : null;
    }
    const ms = Date.parse(s);
    return Number.isFinite(ms) && ms > 86400 * 1000 ? safeToIso(ms) : null;
  }
  if (typeof raw === 'object') {
    const sec = Number(raw.seconds ?? raw.resetSec);
    return Number.isFinite(sec) && sec > 86400 ? safeToIso(Math.floor(sec) * 1000) : null;
  }
  return null;
}

function classifyAgyPool(group) {
  const poolKey = String(group?.poolKey || '').trim().toLowerCase();
  const displayName = String(group?.displayName || group?.name || '').trim().toLowerCase();
  const description = String(group?.description || '').trim().toLowerCase();
  const bucketIds = Array.isArray(group?.buckets)
    ? group.buckets.map((b) => String(b?.bucketId || b?.id || '').toLowerCase()).join(' ')
    : '';
  const hay = `${poolKey} ${displayName} ${description} ${bucketIds}`;
  if (poolKey === 'claude' || /\b(claude|3p|gpt|oss)\b|claude/.test(hay)) {
    return 'claude';
  }
  if (poolKey === 'gemini' || /gemini|orchestrator/.test(hay)) {
    return 'gemini';
  }
  return null;
}

function classifyAgyWindow(bucket) {
  const hay = `${bucket?.window || ''} ${bucket?.bucketId || ''} ${bucket?.id || ''} ${bucket?.name || ''}`.toLowerCase();
  if (/5h|five.?hour|5.?hour/.test(hay)) {
    return '5h';
  }
  if (/week|7d/.test(hay)) {
    return '7d';
  }
  return null;
}

function normalizeAgyBankedResets(rawBanked) {
  if (typeof rawBanked === 'number' && Number.isFinite(rawBanked)) {
    const count = Math.max(0, Math.floor(rawBanked));
    return {
      bankedResetsCount: count,
      bankedResets: count > 0 ? [{ resetId: 'banked', remainingCount: count, expiresAt: null }] : [],
    };
  }
  if (!Array.isArray(rawBanked)) {
    return { bankedResetsCount: 0, bankedResets: [] };
  }
  const items = rawBanked
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const count = Math.max(
        0,
        Number(entry.remainingCount ?? entry.remaining_count ?? 1) || 0,
      );
      const rawExp =
        entry.expiresAt ?? entry.expires_at ?? entry.expiresSec ?? entry.expirationTime ?? null;
      let expiresAt = null;
      if (typeof rawExp === 'number' && Number.isFinite(rawExp)) {
        const sec = rawExp > 1e12 ? Math.floor(rawExp / 1000) : Math.floor(rawExp);
        if (sec > 86400) expiresAt = safeToIso(sec * 1000);
      } else if (typeof rawExp === 'string' && Number.isFinite(Date.parse(rawExp))) {
        expiresAt = safeToIso(Date.parse(rawExp));
      }
      return {
        resetId: String(entry.resetId || entry.reset_id || '').trim() || 'banked',
        remainingCount: count,
        expiresAt,
      };
    })
    .filter((entry) => entry.remainingCount > 0 || entry.resetId);

  const totalCount = items.reduce((sum, item) => sum + item.remainingCount, 0);
  return { bankedResetsCount: totalCount, bankedResets: items };
}

/**
 * Normalize an AGY quota payload (either from chuanban-diag `/api/quota` or `quota-cache.json`).
 *
 * @param {Record<string, unknown>} rawPayload
 * @param {{
 *   source: 'proxy' | 'local_cache',
 *   upstreamSource?: string | null,
 *   stale?: boolean,
 *   fallbackReason?: string | null,
 *   nowMs?: number,
 * }} meta
 */
export function normalizeAgyQuota(rawPayload, meta) {
  const nowMs = Number.isFinite(meta?.nowMs) ? meta.nowMs : Date.now();
  const quotaObj =
    rawPayload?.quota && typeof rawPayload.quota === 'object' ? rawPayload.quota : rawPayload;
  const groups = Array.isArray(quotaObj?.groups) ? quotaObj.groups : [];

  const pools = { gemini: null, claude: null };
  const allTiers = [];

  for (const group of groups) {
    const poolKey = classifyAgyPool(group);
    if (!poolKey || pools[poolKey]) {
      continue;
    }

    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const windows = { '5h': null, '7d': null };
    const poolTiers = [];

    for (const bucket of buckets) {
      const winKey = classifyAgyWindow(bucket);
      if (!winKey || windows[winKey]) {
        continue;
      }
      const remPct = readAgyBucketRemPct(bucket);
      const resetAt = readAgyBucketResetIso(bucket);
      const windowSec = Number(bucket?.windowSec);
      const windowMs =
        Number.isFinite(windowSec) && windowSec > 0 ? windowSec * 1000 : undefined;
      const label =
        poolKey === 'gemini'
          ? winKey === '5h'
            ? 'Gemini 5 小时'
            : 'Gemini 7 天'
          : winKey === '5h'
            ? 'Claude/GPT 5 小时'
            : 'Claude/GPT 7 天';
      const pace = computeWindowPace({
        key: winKey,
        label,
        remPct,
        resetAt,
        windowMs,
        nowMs,
      });
      windows[winKey] = pace;
      if (pace.available) {
        poolTiers.push(pace.paceTier);
        allTiers.push(pace.paceTier);
      }
    }

    const poolTier = worstPaceTier(poolTiers);
    pools[poolKey] = {
      displayName:
        String(group?.displayName || '').trim() ||
        (poolKey === 'gemini' ? 'Gemini 池' : 'Claude / GPT 池'),
      poolKey: poolKey === 'gemini' ? 'Gemini' : 'Claude',
      windows,
      paceTier: poolTier,
      paceLabel: PACE_TIERS[poolTier],
    };
  }

  const { bankedResetsCount, bankedResets } = normalizeAgyBankedResets(
    quotaObj?.bankedResets ?? quotaObj?.banked_resets,
  );
  const updatedAtSec = Number(quotaObj?.updatedAtSec);
  const updatedAt =
    Number.isFinite(updatedAtSec) && updatedAtSec > 0 ? safeToIso(updatedAtSec * 1000) : null;

  // Align card-level paceTier with the primary Gemini pool when present (matching recommendation logic),
  // falling back to Claude/other pool windows only when Gemini windows are absent.
  const geminiTiers = pools.gemini
    ? Object.values(pools.gemini.windows || {})
        .filter((w) => w && w.available)
        .map((w) => w.paceTier)
    : [];
  const paceTier = worstPaceTier(geminiTiers.length > 0 ? geminiTiers : allTiers);

  return {
    available: Boolean(pools.gemini || pools.claude),
    source: meta?.source || 'proxy',
    upstreamSource: meta?.upstreamSource ?? quotaObj?.source ?? null,
    stale: Boolean(meta?.stale),
    fallbackReason: meta?.fallbackReason ? sanitizeErrorReason(meta.fallbackReason, 'proxy_unavailable') : null,
    reason: null,
    message: null,
    tier: typeof quotaObj?.tier === 'string' && quotaObj.tier.trim() ? quotaObj.tier.trim() : null,
    updatedAt,
    paceTier,
    paceLabel: PACE_TIERS[paceTier],
    pools,
    bankedResetsCount,
    bankedResets,
  };
}

function readLocalAgyQuotaCache(cachePath) {
  try {
    if (!cachePath || !fs.existsSync(cachePath)) {
      return null;
    }
    const raw = fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const quotaObj = parsed?.quota && typeof parsed.quota === 'object' ? parsed.quota : parsed;
    if (!quotaObj || !Array.isArray(quotaObj.groups) || quotaObj.groups.length === 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Probe AGY quota from hosted chuanban-diag proxy first, falling back to read-only local cache.
 *
 * @param {{
 *   embedManager?: { getStatus?: () => any, proxyApi?: (targetId: string, path: string, opts?: any) => Promise<any> } | null,
 *   agyQuotaCachePath?: string,
 *   nowMs?: number,
 *   force?: boolean,
 * }} [options]
 */
export async function probeAgyOverview({
  embedManager = null,
  agyQuotaCachePath,
  nowMs = Date.now(),
  force = false,
} = {}) {
  let proxyReason = null;
  const diagStatus = embedManager?.getStatus?.()?.diag || null;

  if (embedManager && typeof embedManager.proxyApi === 'function' && diagStatus?.installed !== false) {
    try {
      const proxied = await embedManager.proxyApi(
        'diag',
        force ? '/api/quota?force=1' : '/api/quota',
        { method: 'GET' },
      );
      const rawText = Buffer.isBuffer(proxied?.body)
        ? proxied.body.toString('utf8')
        : String(proxied?.body || '');
      let parsed = null;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = null;
      }

      if (proxied && proxied.status >= 200 && proxied.status < 300 && parsed) {
        const quotaObj = parsed?.quota && typeof parsed.quota === 'object' ? parsed.quota : parsed;
        if (Array.isArray(quotaObj?.groups) && quotaObj.groups.length > 0) {
          return normalizeAgyQuota(parsed, {
            source: 'proxy',
            upstreamSource: quotaObj.source || parsed.source || 'proxy',
            stale: parsed.status === 'stale',
            fallbackReason: parsed.reason || null,
            nowMs,
          });
        }
        proxyReason = sanitizeErrorReason(parsed.reason || parsed.status, 'empty_quota');
      } else {
        proxyReason = sanitizeErrorReason(
          parsed?.reason || parsed?.error,
          `http_${proxied?.status || 503}`,
        );
      }
    } catch {
      proxyReason = 'proxy_error';
    }
  } else if (diagStatus?.installed === false) {
    proxyReason = sanitizeErrorReason(diagStatus.unavailableReason, 'plugin_not_installed');
  } else {
    proxyReason = 'proxy_unavailable';
  }

  const cachePath = agyQuotaCachePath === undefined ? DEFAULT_AGY_QUOTA_CACHE_PATH : agyQuotaCachePath;
  const cached = readLocalAgyQuotaCache(cachePath);
  if (cached) {
    try {
      return normalizeAgyQuota(cached, {
        source: 'local_cache',
        upstreamSource: cached.source || cached.quota?.source || 'cache',
        stale: true,
        fallbackReason: proxyReason || 'proxy_unavailable',
        nowMs,
      });
    } catch {
      proxyReason = proxyReason || 'invalid_local_cache';
    }
  }

  const safeReason = sanitizeErrorReason(proxyReason, 'unavailable');
  return {
    available: false,
    source: 'unavailable',
    upstreamSource: null,
    stale: false,
    fallbackReason: safeReason,
    reason: safeReason,
    message: 'Antigravity 托管代理与本地缓存均暂不可用，其余平台正常展示。',
    tier: null,
    updatedAt: null,
    paceTier: 'unknown',
    paceLabel: PACE_TIERS.unknown,
    pools: { gemini: null, claude: null },
    bankedResetsCount: 0,
    bankedResets: [],
  };
}

/**
 * Assemble the complete `/api/hub/overview` response payload.
 *
 * @param {{
 *   agy: ReturnType<typeof normalizeAgyQuota>,
 *   gpt: Record<string, any> | null,
 *   opc: Record<string, any> | null,
 *   recentCodexSessions?: Array<Record<string, any>>,
 *   resetCards?: Array<Record<string, any>>,
 *   resetMonitor?: Record<string, any> | null,
 *   hasOpenCodeKey?: boolean,
 *   nowMs?: number,
 * }} input
 */
export function buildHubOverview({
  agy,
  gpt,
  opc,
  recentCodexSessions = [],
  resetCards = [],
  resetMonitor = null,
  hasOpenCodeKey = false,
  nowMs = Date.now(),
}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();

  const activeCards = (Array.isArray(resetCards) ? resetCards : [])
    .filter((card) => card && card.status === 'active' && !card.expired)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));

  const gptOk = Boolean(gpt?.ok);
  const gptWindows = {
    '5h': gptOk
      ? computeWindowPace({
          key: '5h',
          label: '5 小时窗口',
          remPct: gpt.rem5h,
          resetAt: gpt.reset5hAt,
          nowMs: now,
        })
      : computeWindowPace({ key: '5h', label: '5 小时窗口', nowMs: now }),
    '7d': gptOk
      ? computeWindowPace({
          key: '7d',
          label: '7 天窗口',
          remPct: gpt.rem7d,
          resetAt: gpt.reset7dAt,
          nowMs: now,
        })
      : computeWindowPace({ key: '7d', label: '7 天窗口', nowMs: now }),
  };

  const gptPaceTier = !gptOk
    ? 'unknown'
    : gpt.rateLimitReached
      ? 'overload'
      : worstPaceTier([gptWindows['5h'].paceTier, gptWindows['7d'].paceTier]);

  const resetAdvice = buildGptResetAdvice({
    gpt7dWindow: gptWindows['7d'],
    resetStats: resetMonitor?.stats || null,
    activeCards,
    nowMs: now,
  });

  const gptPlatform = {
    available: gptOk,
    error: gptOk ? null : (gpt?.error || 'no_rate_limits'),
    message: gptOk ? null : '未读取到 Codex 本地会话配额记录，其余平台正常展示。',
    planType: gptOk ? (gpt.planType ?? null) : null,
    creditsBalance: gptOk ? (gpt.creditsBalance ?? null) : null,
    rateLimitReached: gptOk ? Boolean(gpt.rateLimitReached) : false,
    observedAt: gptOk ? (gpt.observedAt ?? null) : null,
    stale: gptOk ? Boolean(gpt.stale) : false,
    staleAt: gptOk ? (gpt.staleAt ?? null) : null,
    staleMin: gptOk ? (gpt.staleMin ?? null) : null,
    paceTier: gptPaceTier,
    paceLabel: PACE_TIERS[gptPaceTier],
    windows: gptWindows,
    resetCards: {
      activeCount: activeCards.length,
      nearestCard: resetAdvice.nearestCard,
      activeCards: activeCards.map((card) => ({
        id: card.id,
        label: card.label,
        type: card.type,
        expiresAt: card.expiresAt,
        remainingMs: card.remainingMs,
        urgency: card.urgency,
      })),
    },
    resetAdvice,
  };

  const goOk = Boolean(opc?.go?.ok);
  const zenOk = Boolean(opc?.zen?.ok);
  const opcWindows = {
    '5h': goOk
      ? computeWindowPace({
          key: '5h',
          label: 'OpenCode Go 5 小时',
          remPct: opc.go.rolling?.remPct,
          resetAt: opc.go.rolling?.resetsAt,
          nowMs: now,
        })
      : computeWindowPace({ key: '5h', label: 'OpenCode Go 5 小时', nowMs: now }),
    '7d': goOk
      ? computeWindowPace({
          key: '7d',
          label: 'OpenCode Go 周度',
          remPct: opc.go.weekly?.remPct,
          resetAt: opc.go.weekly?.resetsAt,
          nowMs: now,
        })
      : computeWindowPace({ key: '7d', label: 'OpenCode Go 周度', nowMs: now }),
    monthly: goOk
      ? computeWindowPace({
          key: 'monthly',
          label: 'OpenCode Go 月度',
          remPct: opc.go.monthly?.remPct,
          resetAt: opc.go.monthly?.resetsAt,
          nowMs: now,
        })
      : computeWindowPace({ key: 'monthly', label: 'OpenCode Go 月度', nowMs: now }),
  };

  const opcPaceTier = goOk
    ? worstPaceTier([
        opcWindows['5h'].paceTier,
        opcWindows['7d'].paceTier,
        opcWindows.monthly.paceTier,
      ])
    : zenOk
      ? 'comfortable'
      : 'unknown';

  const goSafeError = goOk ? null : sanitizeErrorReason(opc?.go?.error, 'request_failed');
  const opcPlatform = {
    available: Boolean(goOk || zenOk),
    goAvailable: goOk,
    zenAvailable: zenOk,
    goStale: goOk ? Boolean(opc?.go?.stale) : false,
    zenStale: zenOk ? Boolean(opc?.zen?.stale) : false,
    goError: goSafeError,
    message:
      goOk || zenOk
        ? goOk
          ? null
          : 'OpenCode Go 暂不可用（当前由 OpenCode Zen 提供用量统计）。'
        : 'OpenCode Go 与 OpenCode Zen 均暂不可用，其余平台正常展示。',
    paceTier: opcPaceTier,
    paceLabel: PACE_TIERS[opcPaceTier],
    windows: opcWindows,
    zen: {
      ok: zenOk,
      dailyRequests: opc?.zen?.dailyRequests ?? null,
      weeklyRequests: opc?.zen?.weeklyRequests ?? null,
      monthlyRequests: opc?.zen?.monthlyRequests ?? null,
      todayTokens: opc?.zen?.todayTokens ?? null,
      todaySteps: opc?.zen?.todaySteps ?? null,
      weeklySteps: opc?.zen?.weeklySteps ?? null,
      monthlySteps: opc?.zen?.monthlySteps ?? null,
      weeklyTokens: opc?.zen?.weeklyTokens ?? null,
      monthlyTokens: opc?.zen?.monthlyTokens ?? null,
    },
  };

  const recommendation = computePrimaryRecommendation({
    agy,
    gpt: gptPlatform,
    opc: opcPlatform,
  });

  return {
    ok: true,
    fetchedAt: safeToIso(now) || new Date().toISOString(),
    recommendation,
    platforms: {
      agy,
      gpt: gptPlatform,
      opc: opcPlatform,
    },
    diagnostics: {
      gpt: {
        ok: gptOk,
        error: gptOk ? null : sanitizeErrorReason(gpt?.error, 'no_rate_limits'),
        planType: gptOk ? (gpt.planType ?? null) : null,
        creditsBalance: gptOk ? (gpt.creditsBalance ?? null) : null,
        rateLimitReached: gptOk ? Boolean(gpt.rateLimitReached) : false,
        observedAt: gptOk ? (gpt.observedAt ?? null) : null,
        staleMin: gptOk ? (gpt.staleMin ?? null) : null,
        recentSessions: Array.isArray(recentCodexSessions) ? recentCodexSessions : [],
      },
      opc: {
        ok: Boolean(opc?.ok),
        hasOpenCodeKey: Boolean(hasOpenCodeKey),
        go: {
          ok: goOk,
          statusCode: opc?.go?.statusCode ?? null,
          error: goSafeError,
          windows: {
            rollingStatus: opc?.go?.rolling?.status ?? null,
            weeklyStatus: opc?.go?.weekly?.status ?? null,
            monthlyStatus: opc?.go?.monthly?.status ?? null,
          },
        },
        zen: {
          ok: zenOk,
          dailyRequests: opc?.zen?.dailyRequests ?? null,
          weeklyRequests: opc?.zen?.weeklyRequests ?? null,
          monthlyRequests: opc?.zen?.monthlyRequests ?? null,
          todayTokens: opc?.zen?.todayTokens ?? null,
          todaySteps: opc?.zen?.todaySteps ?? null,
          weeklySteps: opc?.zen?.weeklySteps ?? null,
          monthlySteps: opc?.zen?.monthlySteps ?? null,
          weeklyTokens: opc?.zen?.weeklyTokens ?? null,
          monthlyTokens: opc?.zen?.monthlyTokens ?? null,
        },
      },
    },
  };
}
