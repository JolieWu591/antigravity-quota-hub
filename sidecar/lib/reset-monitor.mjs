import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STATE_VERSION = 2;
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const SIX_HOURS_MS = 6 * HOUR_MS;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const EARLY_RESET_MIN_MS = 30 * 60 * 1000;
const STATS_WINDOW_DAYS = 90;
const DEFAULT_REMOTE_TTL_MS = 600000;
const DEFAULT_TIMEOUT_MS = 6000;

const AIHOT_USER_AGENT = 'aihot-api/2.0.0';
const AIHOT_SOURCE_NAME = 'aihot.news';
const AIHOT_ENDPOINTS = {
  codex: 'https://aihot.news/api/v1/codex-resets',
  antigravity: 'https://aihot.news/api/v1/antigravity-resets',
};

const PLATFORMS = ['codex', 'antigravity'];
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const TRUSTED_SOURCE_HOSTS = ['x.com', 'twitter.com', 'aihot.news'];

const FEED_STATUS = {
  live: 'aihot_live',
  cached: 'aihot_cached',
  offline: 'offline_cache',
  empty: 'empty',
};
const FEED_STATUS_VALUES = new Set(Object.values(FEED_STATUS));

const BADGE_LABEL = {
  direct_reset: '额度重置',
  reset_credit: '发重置卡',
  announced: '预告',
  local_verified: '本机实测',
};
const BADGE_ORDER = ['direct_reset', 'reset_credit', 'announced', 'local_verified'];

/**
 * @param {number} statusCode
 * @param {string} message
 * @returns {Error & { statusCode: number }}
 */
function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function toMs(value) {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    return Date.parse(value);
  }
  return Number.NaN;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function toIsoOrNull(value) {
  const ms = toMs(value);
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isMonthKey(value) {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isDateKey(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * Normalize an untrusted platform switch value.
 *
 * @param {unknown} raw
 * @returns {'codex' | 'antigravity'}
 */
export function normalizeResetPlatform(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'antigravity' || value === 'agy') {
    return 'antigravity';
  }
  return 'codex';
}

/**
 * Convert a timestamp to the GMT+8 calendar date key.
 *
 * @param {number | Date | string} ts
 * @returns {string}
 */
export function toGmt8DateKey(ts) {
  const ms = toMs(ts);
  if (!Number.isFinite(ms)) {
    return '';
  }
  return new Date(ms + 8 * HOUR_MS).toISOString().slice(0, 10);
}

/**
 * Convert a timestamp to the GMT+8 calendar month key.
 *
 * @param {number | Date | string} ts
 * @returns {string}
 */
export function toGmt8MonthKey(ts) {
  const ms = toMs(ts);
  if (!Number.isFinite(ms)) {
    return '';
  }
  return new Date(ms + 8 * HOUR_MS).toISOString().slice(0, 7);
}

/**
 * Format deterministic GMT+8 short labels for a future deadline.
 *
 * @param {number} deadlineMs
 * @param {number} nowMs
 * @returns {{ shortLabelZh: string, shortLabelEn: string }}
 */
function formatGmt8ShortLabels(deadlineMs, nowMs) {
  const iso = new Date(deadlineMs + 8 * HOUR_MS).toISOString();
  const hhmm = iso.slice(11, 16);
  const deadlineKey = iso.slice(0, 10);
  if (deadlineKey === toGmt8DateKey(nowMs)) {
    return { shortLabelZh: `今${hhmm}`, shortLabelEn: `Today ${hhmm}` };
  }
  if (deadlineKey === toGmt8DateKey(nowMs + DAY_MS)) {
    return { shortLabelZh: `明${hhmm}`, shortLabelEn: `Tmr ${hhmm}` };
  }
  const mmdd = `${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
  return { shortLabelZh: `${mmdd} ${hhmm}`, shortLabelEn: `${mmdd} ${hhmm}` };
}

function formatGmt8DateTime(ms) {
  const iso = new Date(ms + 8 * HOUR_MS).toISOString();
  return {
    dateKey: iso.slice(0, 10),
    mmdd: `${iso.slice(5, 7)}/${iso.slice(8, 10)}`,
    hhmm: iso.slice(11, 16),
  };
}

function formatGmt8WindowText(fromMs, throughMs) {
  const end = formatGmt8DateTime(throughMs);
  if (Number.isFinite(fromMs) && fromMs > 0 && fromMs < throughMs) {
    const start = formatGmt8DateTime(fromMs);
    if (start.dateKey === end.dateKey) {
      return `北京时间 ${start.mmdd} ${start.hhmm}–${end.hhmm}`;
    }
    return `北京时间 ${start.mmdd} ${start.hhmm}–${end.mmdd} ${end.hhmm}`;
  }
  return `北京时间预计 ${end.mmdd} ${end.hhmm} 前`;
}

const KNOWN_PLAN_TIERS = ['enterprise', 'business', 'team', 'ultra', 'pro', 'plus', 'free'];

/**
 * Determine whether an event scope explicitly conflicts with a known plan tier.
 * Unknown/empty scope or unknown planType degrades conservatively to applicable.
 *
 * @param {string} scope
 * @param {string | null | undefined} audienceZh
 * @param {string | null | undefined} planType
 * @returns {boolean}
 */
export function isScopeApplicableToPlan(scope, audienceZh, planType) {
  const rawScope = String(scope || '').trim();
  const rawAudience = String(audienceZh || '').trim();
  const combined = `${rawScope} ${rawAudience}`.toLowerCase();
  if (!rawScope && !rawAudience) return true;
  if (/(?:^|\b)(?:all|everyone|all users)(?:\b|$)|全部|所有用户|全员/i.test(combined)) {
    return true;
  }
  const mentioned = KNOWN_PLAN_TIERS.filter((tier) => new RegExp(`\\b${tier}\\b`, 'i').test(combined));
  if (mentioned.length === 0) {
    return true;
  }
  const plan = String(planType || '').trim().toLowerCase();
  if (!plan) {
    // Without knowing user's plan, avoid treating enterprise/business/team-only notices as general resets.
    const isOrgOnly = mentioned.every((t) => t === 'business' || t === 'enterprise' || t === 'team');
    return !isOrgOnly;
  }
  return mentioned.some((tier) => new RegExp(`\\b${tier}\\b`, 'i').test(plan));
}

function resolvePairedTimingWindow(record) {
  const sources = [
    { from: record.schedule?.from, through: record.schedule?.through, label: record.schedule?.label },
    { from: record.estimate?.from, through: record.estimate?.through, label: record.estimate?.label },
    { from: null, through: record.eventAt, label: '' },
  ];
  for (const src of sources) {
    const throughMs = toMs(src.through);
    if (Number.isFinite(throughMs)) {
      const fromMs = toMs(src.from);
      return {
        fromMs: Number.isFinite(fromMs) && fromMs <= throughMs ? fromMs : Number.NaN,
        throughMs,
        sourceLabel: typeof src.label === 'string' ? src.label.trim() : '',
      };
    }
  }
  return null;
}

/**
 * Pick the soonest unexpired pending official temporary reset among events.
 *
 * @param {unknown} events
 * @param {number} [nowMs]
 * @param {{ planType?: string | null }} [options]
 * @returns {Record<string, any> | null}
 */
export function selectUpcomingDirectReset(events, nowMs = Date.now(), options = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const planType = typeof options?.planType === 'string' ? options.planType : null;
  if (!Array.isArray(events)) {
    return null;
  }

  let best = null;
  let bestWindow = null;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const record = /** @type {Record<string, any>} */ (event);
    if (record.dismissed === true) continue;
    if (record.type !== 'direct_reset') continue;
    if (record.status !== 'announced') continue;
    if (record.confirmed === true) continue;
    if (record.presentationStatus === 'confirmed' || record.presentationStatus === 'likely_completed') continue;
    if (!isScopeApplicableToPlan(record.scope, record.presentation?.audienceZh, planType)) continue;

    const win = resolvePairedTimingWindow(record);
    if (!win || win.throughMs <= now) continue;
    if (!bestWindow || win.throughMs < bestWindow.throughMs) {
      bestWindow = win;
      best = record;
    }
  }

  if (!best || !bestWindow) {
    return null;
  }

  const bestDeadlineMs = bestWindow.throughMs;
  const labels = formatGmt8ShortLabels(bestDeadlineMs, now);
  const structuredTiming = formatGmt8WindowText(bestWindow.fromMs, bestDeadlineMs);
  return {
    id: best.id,
    platform: typeof best.platform === 'string' ? best.platform : '',
    type: 'direct_reset',
    status: 'announced',
    scope: best.scope || '',
    audienceZh: best.presentation?.audienceZh || null,
    productsZh: best.presentation?.productsZh || null,
    title: best.title || best.summaryZh || '',
    summaryZh: best.summaryZh || best.title || '',
    sourceText: best.sourceText || '',
    sourceUrl: best.sourceUrl || null,
    timingText: best.timingText || bestWindow.sourceLabel || structuredTiming,
    deadlineAt: new Date(bestDeadlineMs).toISOString(),
    windowFromAt: Number.isFinite(bestWindow.fromMs) ? new Date(bestWindow.fromMs).toISOString() : null,
    windowThroughAt: new Date(bestDeadlineMs).toISOString(),
    shortLabelZh: labels.shortLabelZh,
    shortLabelEn: labels.shortLabelEn,
    hoursUntil: Math.max(0, Math.round(((bestDeadlineMs - now) / HOUR_MS) * 10) / 10),
  };
}

/**
 * Remove scraped X chrome/footer noise from source text.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function sanitizeSourceText(text) {
  if (typeof text !== 'string') {
    return '';
  }

  let clean = text;
  clean = clean.replace(
    /\s*\[\d[\d.,KMB]*\]\(https:\/\/x\.com\/compose\/post[\s\S]*$/i,
    '',
  );
  clean = clean.replace(/\s*##\s*Log in or sign up for X[\s\S]*$/i, '');
  clean = clean.replace(/(?:\s*!\[\]\(\)\s*)+$/g, '');
  return clean.trim();
}

/**
 * Validate external URLs: HTTP/HTTPS on trusted X / AIHOT hosts only.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeSourceUrl(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const trusted = TRUSTED_SOURCE_HOSTS.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`),
    );
    return trusted ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} seed
 * @returns {string}
 */
function fallbackId(seed) {
  return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12);
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizeContextItem(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const author = str(raw.author);
  return {
    id: str(raw.id) || null,
    author,
    authorDisplay: author ? `@${author}` : '',
    relation: str(raw.relation),
    text: str(raw.text),
    originalText: str(raw.originalText),
    url: normalizeSourceUrl(raw.url),
  };
}

/**
 * Normalize one AIHOT post object.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizePost(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const author = str(raw.author);
  return {
    id: str(raw.id) || null,
    author,
    authorDisplay: author ? `@${author}` : '',
    stage: str(raw.stage),
    publishedAt: toIsoOrNull(raw.publishedAt),
    text: str(raw.text),
    fullText: str(raw.fullText),
    originalText: str(raw.originalText),
    fullOriginalText: str(raw.fullOriginalText),
    url: normalizeSourceUrl(raw.url),
    context: (Array.isArray(raw.context) ? raw.context : [])
      .map((item) => normalizeContextItem(item))
      .filter(Boolean),
  };
}

/**
 * Normalize one AIHOT activity object.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const author = str(raw.author);
  return {
    id: str(raw.id) || null,
    author,
    authorDisplay: author ? `@${author}` : '',
    publishedAt: toIsoOrNull(raw.publishedAt),
    eventIds: (Array.isArray(raw.eventIds) ? raw.eventIds : [])
      .map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id) : ''))
      .filter(Boolean),
    kind: str(raw.kind),
    text: str(raw.text),
    originalText: str(raw.originalText),
    context: (Array.isArray(raw.context) ? raw.context : [])
      .map((item) => normalizeContextItem(item))
      .filter(Boolean),
    url: normalizeSourceUrl(raw.url),
  };
}

/**
 * @param {unknown} raw
 * @returns {{ status: string, lastAttemptAt: string | null, lastCollectedAt: string | null, lastVerifiedAt: string | null } | null}
 */
function normalizeMonitor(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    status: str(raw.status) || 'unknown',
    lastAttemptAt: toIsoOrNull(raw.lastAttemptAt),
    lastCollectedAt: toIsoOrNull(raw.lastCollectedAt),
    lastVerifiedAt: toIsoOrNull(raw.lastVerifiedAt),
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizeOutage(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    status: str(raw.status) || 'outage',
    message: str(raw.message) || str(raw.detail) || '',
    since: toIsoOrNull(raw.since ?? raw.from),
    until: toIsoOrNull(raw.until ?? raw.through),
    url: normalizeSourceUrl(raw.url),
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizePresentation(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    status: str(raw.status) || null,
    scopeKnown: raw.scopeKnown === true,
    scopeLabel: str(raw.scopeLabel) || null,
    kindExplicit: raw.kindExplicit === true,
    timeInferred: raw.timeInferred === true,
    audienceZh: str(raw.audienceZh) || null,
    productsZh: str(raw.productsZh) || null,
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizeSchedule(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const from = toIsoOrNull(raw.from);
  const through = toIsoOrNull(raw.through);
  const label = str(raw.label);
  if (!from && !through && !label) {
    return null;
  }
  return {
    precision: str(raw.precision) || null,
    from,
    through,
    label,
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizeEstimate(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const from = toIsoOrNull(raw.from);
  const through = toIsoOrNull(raw.through);
  const label = str(raw.label);
  if (!from && !through && !label) {
    return null;
  }
  return {
    from,
    through,
    basis: str(raw.basis) || null,
    label,
    reason: str(raw.reason) || null,
  };
}

/**
 * Resolve the best available timestamp for an AIHOT event.
 *
 * @param {Record<string, any>} raw
 * @returns {number}
 */
function resolveEventMs(raw) {
  const candidates = [
    raw.confirmedAt,
    raw.schedule?.from,
    raw.estimate?.from,
    raw.updatedAt,
    raw.createdAt,
  ];
  for (const candidate of candidates) {
    const ms = toMs(candidate);
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  if (isDateKey(raw.occurredOn)) {
    const ms = toMs(`${raw.occurredOn}T00:00:00+08:00`);
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  return Number.NaN;
}

/**
 * Map an AIHOT event onto the calendar badge taxonomy.
 *
 * @param {Record<string, any>} raw
 * @returns {{ kind: string, label: string, confirmed: boolean }}
 */
function resolveEventBadge(raw) {
  const kind = str(raw.kind);
  const type = str(raw.type);
  const status = str(raw.status).toLowerCase();
  const presentationStatus = str(raw.presentation?.status).toLowerCase();

  if (kind === 'local_verified_reset' || type === 'local_verified') {
    return { kind: 'local_verified', label: BADGE_LABEL.local_verified, confirmed: true };
  }
  if (status === 'confirmed') {
    if (type === 'reset_credit') {
      return { kind: 'reset_credit', label: BADGE_LABEL.reset_credit, confirmed: true };
    }
    if (type === 'direct_reset') {
      return { kind: 'direct_reset', label: BADGE_LABEL.direct_reset, confirmed: true };
    }
  }
  const label =
    presentationStatus === 'likely_completed' ? '推算' : BADGE_LABEL.announced;
  return { kind: 'announced', label, confirmed: false };
}

/**
 * Effective event type, independent of the badge shown on the calendar.
 *
 * @param {Record<string, any>} event
 * @returns {'direct_reset' | 'reset_credit' | null}
 */
function effectiveType(event) {
  if (!event || typeof event !== 'object') {
    return null;
  }
  for (const key of ['type', 'kind', 'badgeKind']) {
    if (event[key] === 'direct_reset' || event[key] === 'reset_credit') {
      return event[key];
    }
  }
  return null;
}

/**
 * Normalize a single AIHOT v1 event.
 *
 * @param {unknown} raw
 * @param {'codex' | 'antigravity'} platform
 * @returns {Record<string, any> | null}
 */
function normalizeAihotEvent(raw, platform) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const source = /** @type {Record<string, any>} */ (raw);
  const eventMs = resolveEventMs(source);
  if (!Number.isFinite(eventMs)) {
    return null;
  }

  const badge = resolveEventBadge(source);
  const posts = (Array.isArray(source.posts) ? source.posts : [])
    .map((post) => normalizePost(post))
    .filter(Boolean);
  const presentation = normalizePresentation(source.presentation);
  const schedule = normalizeSchedule(source.schedule);
  const estimate = normalizeEstimate(source.estimate);
  const type =
    source.type === 'reset_credit' || source.type === 'direct_reset' ? source.type : null;
  const dateKey = isDateKey(source.occurredOn)
    ? source.occurredOn
    : toGmt8DateKey(eventMs);
  const eventAt = new Date(eventMs).toISOString();
  const title = str(source.title);
  const scope = str(source.scope);
  const displayLabel = str(source.displayLabel) || str(source.label);
  const id =
    str(source.id) ||
    `aihot:${platform}:${fallbackId(`${eventAt}|${type ?? ''}|${title}|${scope}`)}`;
  const firstPost = posts[0] ?? null;
  const sourceUrl =
    normalizeSourceUrl(firstPost?.url) ||
    normalizeSourceUrl(source.sourceUrl) ||
    normalizeSourceUrl(source.url);

  return {
    id,
    platform,
    type,
    status: str(source.status).toLowerCase() || null,
    presentationStatus: presentation?.status ?? null,
    label: str(source.label),
    displayLabel,
    title,
    scope,
    kind: badge.kind,
    badgeKind: badge.kind,
    badgeLabel: badge.label,
    confirmed: badge.confirmed,
    eventAt,
    dateKey,
    occurredOn: isDateKey(source.occurredOn) ? source.occurredOn : null,
    createdAt: toIsoOrNull(source.createdAt),
    updatedAt: toIsoOrNull(source.updatedAt),
    confirmedAt: toIsoOrNull(source.confirmedAt),
    confirmationBasis: str(source.confirmationBasis) || null,
    summaryZh: title || scope || displayLabel || BADGE_LABEL[badge.kind],
    sourceText: sanitizeSourceText(firstPost?.text ?? (source.sourceText || scope || '')),
    sourceUrl,
    sourceName: AIHOT_SOURCE_NAME,
    timingText: schedule?.label || estimate?.label || '',
    presentation,
    schedule,
    estimate,
    posts,
    url: normalizeSourceUrl(source.url),
    dismissed: source.dismissed === true,
  };
}

/**
 * Normalize a persisted local Codex early-reset event.
 *
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
function normalizeLocalEvent(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const source = /** @type {Record<string, any>} */ (raw);
  const eventMs = toMs(source.eventAt);
  if (!Number.isFinite(eventMs)) {
    return null;
  }
  const eventAt = new Date(eventMs).toISOString();
  const windowKey = source.windowKey === '7d' ? '7d' : '5h';
  return {
    ...source,
    id: str(source.id) || `local:${fallbackId(eventAt)}`,
    platform: 'codex',
    type: 'local_verified',
    provider: 'gpt',
    kind: 'local_verified_reset',
    badgeKind: 'local_verified',
    badgeLabel: BADGE_LABEL.local_verified,
    confirmed: true,
    status: 'verified_local',
    eventAt,
    dateKey: isDateKey(source.dateKey) ? source.dateKey : toGmt8DateKey(eventMs),
    summaryZh: str(source.summaryZh) || '本机实测提前到账',
    sourceText: sanitizeSourceText(source.sourceText ?? ''),
    sourceName: str(source.sourceName) || 'local_codex_log',
    sourceUrl: normalizeSourceUrl(source.sourceUrl),
    timingText: str(source.timingText),
    dismissed: source.dismissed === true,
    windowKey,
  };
}

/**
 * Migrate a v1 (codexresets.net / codex.markets) cached event into the v2 shape.
 *
 * @param {unknown} raw
 * @param {'codex' | 'antigravity'} platform
 * @returns {Record<string, any> | null}
 */
function normalizeLegacyEvent(raw, platform) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const source = /** @type {Record<string, any>} */ (raw);
  if (source.kind === 'local_verified_reset') {
    return normalizeLocalEvent(source);
  }
  let type = null;
  if (source.kind === 'official_card_drop') {
    type = 'reset_credit';
  } else if (source.kind === 'official_reset' || source.kind === 'announced') {
    type = 'direct_reset';
  }
  return normalizeAihotEvent(
    {
      id: source.id,
      type,
      status: source.status === 'completed' ? 'confirmed' : 'announced',
      title: source.summaryZh,
      scope: '',
      posts: [],
      createdAt: source.eventAt,
      confirmationBasis: null,
      dismissed: source.dismissed,
      url: source.url ?? null,
      sourceUrl: source.sourceUrl ?? source.url ?? null,
      sourceText: source.sourceText ?? '',
    },
    platform,
  );
}

/**
 * @param {unknown} raw
 * @param {'codex' | 'antigravity'} platform
 * @returns {Record<string, any> | null}
 */
function normalizeStoredEvent(raw, platform) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const source = /** @type {Record<string, any>} */ (raw);
  if (source.kind === 'local_verified_reset' || source.type === 'local_verified') {
    return normalizeLocalEvent(source);
  }
  if (typeof source.type === 'string' || typeof source.badgeKind === 'string') {
    return normalizeAihotEvent(source, platform);
  }
  return normalizeLegacyEvent(source, platform);
}

/**
 * @returns {Record<string, any>}
 */
function createEmptyRemoteCache() {
  return {
    events: [],
    activities: [],
    monitor: null,
    outage: null,
    etag: null,
    checkedAt: null,
    lastSyncedAt: null,
    feedStatus: FEED_STATUS.empty,
    lastSyncFailed: false,
  };
}

/**
 * @returns {Record<string, any>}
 */
function createInitialState() {
  return {
    version: STATE_VERSION,
    platforms: {
      codex: createEmptyRemoteCache(),
      antigravity: createEmptyRemoteCache(),
    },
    codexBaseline: { '5h': null, '7d': null },
    localEvents: [],
  };
}

/**
 * @param {unknown} raw
 * @param {'codex' | 'antigravity'} platform
 * @returns {Record<string, any>}
 */
function sanitizeRemoteCache(raw, platform) {
  const cache = createEmptyRemoteCache();
  if (!raw || typeof raw !== 'object') {
    return cache;
  }
  const source = /** @type {Record<string, any>} */ (raw);

  cache.events = Array.isArray(source.events)
    ? source.events
        .map((event) => normalizeStoredEvent(event, platform))
        .filter(Boolean)
    : [];
  cache.activities = Array.isArray(source.activities)
    ? source.activities.map((activity) => normalizeActivity(activity)).filter(Boolean)
    : [];
  cache.monitor = normalizeMonitor(source.monitor);
  cache.outage = normalizeOutage(source.outage);
  cache.etag = str(source.etag) || null;
  cache.checkedAt = toIsoOrNull(source.checkedAt);
  cache.lastSyncedAt = toIsoOrNull(source.lastSyncedAt);
  cache.feedStatus = FEED_STATUS_VALUES.has(source.feedStatus)
    ? source.feedStatus
    : FEED_STATUS.empty;
  cache.lastSyncFailed = source.lastSyncFailed === true;
  return cache;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
function sanitizeState(raw) {
  const state = createInitialState();
  if (!raw || typeof raw !== 'object') {
    return state;
  }
  const source = /** @type {Record<string, any>} */ (raw);

  if (source.platforms && typeof source.platforms === 'object') {
    for (const platform of PLATFORMS) {
      state.platforms[platform] = sanitizeRemoteCache(source.platforms[platform], platform);
    }
  } else if (source.remoteCache && typeof source.remoteCache === 'object') {
    // v1 -> v2 migration: keep cached events + pendingAnnouncement as offline fallback, force AIHOT sync.
    state.platforms.codex = sanitizeRemoteCache(source.remoteCache, 'codex');
    const migrated = state.platforms.codex;
    if (
      source.remoteCache.pendingAnnouncement &&
      typeof source.remoteCache.pendingAnnouncement === 'object'
    ) {
      const pendingEv = normalizeLegacyEvent(source.remoteCache.pendingAnnouncement, 'codex');
      if (pendingEv && !migrated.events.some((e) => e?.id === pendingEv.id)) {
        migrated.events.push(pendingEv);
      }
    }
    migrated.etag = null;
    migrated.checkedAt = null;
    migrated.lastSyncedAt = null;
    migrated.feedStatus = migrated.events.length ? FEED_STATUS.offline : FEED_STATUS.empty;
  }

  const baseline = source.codexBaseline;
  if (baseline && typeof baseline === 'object') {
    for (const windowKey of ['5h', '7d']) {
      const entry = baseline[windowKey];
      if (
        entry &&
        typeof entry === 'object' &&
        Number.isFinite(entry.observedMs) &&
        Number.isFinite(entry.usedPct)
      ) {
        state.codexBaseline[windowKey] = {
          observedMs: entry.observedMs,
          usedPct: entry.usedPct,
          resetsAtMs: Number.isFinite(entry.resetsAtMs) ? entry.resetsAtMs : null,
        };
      }
    }
  }

  state.localEvents = Array.isArray(source.localEvents)
    ? source.localEvents.map((event) => normalizeLocalEvent(event)).filter(Boolean)
    : [];

  return state;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function monthDays(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * @param {Record<string, any>} event
 * @returns {string}
 */
function eventDateKey(event) {
  if (isDateKey(event?.dateKey)) {
    return event.dateKey;
  }
  return toGmt8DateKey(event?.eventAt);
}

/**
 * @param {Record<string, any>} event
 * @returns {{ kind: string, label: string, confirmed: boolean }}
 */
function eventBadge(event) {
  const kind = str(event?.badgeKind) || str(event?.kind);
  if (kind === 'local_verified' || kind === 'local_verified_reset') {
    return { kind: 'local_verified', label: BADGE_LABEL.local_verified, confirmed: true };
  }
  if (kind === 'direct_reset' || kind === 'reset_credit') {
    return {
      kind,
      label: str(event?.badgeLabel) || BADGE_LABEL[kind],
      confirmed: event?.confirmed !== false,
    };
  }
  return {
    kind: 'announced',
    label: str(event?.badgeLabel) || BADGE_LABEL.announced,
    confirmed: false,
  };
}

/**
 * @param {Array<Record<string, any>>} events
 * @returns {string}
 */
function latestEventDateKeyOf(events) {
  let latestKey = '';
  for (const event of events) {
    if (!event || typeof event !== 'object' || event.dismissed === true) {
      continue;
    }
    const key = eventDateKey(event);
    if (key && key > latestKey) {
      latestKey = key;
    }
  }
  return latestKey;
}

/**
 * Build a Monday-first calendar grid for a GMT+8 month.
 *
 * @param {number} year
 * @param {number} month 1..12
 * @param {Array<Record<string, any>>} events
 * @param {{ nowMs?: number, allEvents?: Array<Record<string, any>> }} [options]
 * @returns {Record<string, any>}
 */
export function buildResetCalendarGrid(year, month, events, { nowMs, allEvents } = {}) {
  if (!Number.isInteger(year)) {
    throw new Error('invalid_year');
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('invalid_month');
  }

  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const todayKey = toGmt8DateKey(now);
  const monthKey = `${year}-${String(month).padStart(2, '0')}`;

  const prevMonthDate = new Date(Date.UTC(year, month - 2, 1));
  const nextMonthDate = new Date(Date.UTC(year, month, 1));
  const prevMonthKey = `${prevMonthDate.getUTCFullYear()}-${String(
    prevMonthDate.getUTCMonth() + 1,
  ).padStart(2, '0')}`;
  const nextMonthKey = `${nextMonthDate.getUTCFullYear()}-${String(
    nextMonthDate.getUTCMonth() + 1,
  ).padStart(2, '0')}`;

  const firstWeekday = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const totalDays = monthDays(year, month);
  const cellCount = firstWeekday + totalDays <= 35 ? 35 : 42;
  const startDay = 1 - firstWeekday;

  const list = Array.isArray(events) ? events : [];

  const buckets = new Map();
  for (const event of list) {
    if (!event || typeof event !== 'object') {
      continue;
    }
    const key = eventDateKey(event);
    if (!key) {
      continue;
    }
    if (!buckets.has(key)) {
      buckets.set(key, { events: [], dismissedEvents: [] });
    }
    const bucket = buckets.get(key);
    if (event.dismissed === true) {
      bucket.dismissedEvents.push(event);
    } else {
      bucket.events.push(event);
    }
  }

  const days = [];
  for (let offset = 0; offset < cellCount; offset += 1) {
    const dayNumber = startDay + offset;
    const cellDate = new Date(Date.UTC(year, month - 1, dayNumber));
    const dateKey = cellDate.toISOString().slice(0, 10);
    const bucket = buckets.get(dateKey) ?? { events: [], dismissedEvents: [] };
    const cellEvents = bucket.events
      .slice()
      .sort((a, b) => toMs(b.eventAt) - toMs(a.eventAt));

    const badgeKinds = new Set(cellEvents.map((event) => eventBadge(event).kind));
    const badges = [];
    for (const kind of BADGE_ORDER) {
      if (!badgeKinds.has(kind)) {
        continue;
      }
      const match = cellEvents.find((event) => eventBadge(event).kind === kind);
      badges.push(eventBadge(match));
    }

    const inMonth =
      cellDate.getUTCFullYear() === year && cellDate.getUTCMonth() === month - 1;

    days.push({
      dateKey,
      day: cellDate.getUTCDate(),
      inMonth,
      inCurrentMonth: inMonth,
      isToday: dateKey === todayKey,
      events: cellEvents,
      dismissedEvents: bucket.dismissedEvents.slice(),
      badges,
      eventCount: cellEvents.length,
      hasReset: badgeKinds.has('direct_reset'),
      hasCardDrop: badgeKinds.has('reset_credit'),
      hasAnnounced: badgeKinds.has('announced'),
      hasLocalVerified: badgeKinds.has('local_verified'),
    });
  }

  let directResetCount = 0;
  let cardDropCount = 0;
  let pendingCount = 0;
  for (const event of list) {
    if (!event || typeof event !== 'object' || event.dismissed === true) {
      continue;
    }
    const key = eventDateKey(event);
    if (!key || key.slice(0, 7) !== monthKey) {
      continue;
    }
    const badge = eventBadge(event);
    if (badge.kind === 'direct_reset') {
      directResetCount += 1;
    } else if (badge.kind === 'reset_credit') {
      cardDropCount += 1;
    } else if (badge.kind === 'announced') {
      pendingCount += 1;
    }
  }

  const allList = Array.isArray(allEvents) ? allEvents : list;
  const latestEventDateKey = latestEventDateKeyOf(allList) || null;

  return {
    year,
    month,
    monthKey,
    prevMonthKey,
    nextMonthKey,
    todayKey,
    weekdays: WEEKDAYS.slice(),
    days,
    monthSummary: { directResetCount, cardDropCount, pendingCount },
    latestEventDateKey,
    latestEventMonth: latestEventDateKey ? latestEventDateKey.slice(0, 7) : null,
  };
}

/**
 * @param {number[]} points
 * @returns {number[]}
 */
function dedupeCloseTimestamps(points) {
  const sorted = points.slice().sort((a, b) => a - b);
  const kept = [];
  for (const point of sorted) {
    if (kept.length === 0 || point - kept[kept.length - 1] >= SIX_HOURS_MS) {
      kept.push(point);
    }
  }
  return kept;
}

/**
 * @param {number} value
 * @returns {number}
 */
function round1(value) {
  return Math.round(value * 10) / 10;
}

/**
 * @param {number[]} intervalsMs
 * @returns {{ median: number | null, average: number | null }}
 */
function intervalSummary(intervalsMs) {
  if (intervalsMs.length === 0) {
    return { median: null, average: null };
  }

  const sorted = intervalsMs.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const medianMs =
    sorted.length % 2 === 1
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  const averageMs = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;

  return {
    median: round1(medianMs / DAY_MS),
    average: round1(averageMs / DAY_MS),
  };
}

/**
 * Start of a GMT+8 calendar day.
 *
 * @param {string} dateKey
 * @returns {number}
 */
function gmt8DayStartMs(dateKey) {
  return Date.parse(`${dateKey}T00:00:00+08:00`);
}

/**
 * @param {string} dateKey
 * @param {number} deltaDays
 * @returns {string}
 */
function shiftDateKey(dateKey, deltaDays) {
  return toGmt8DateKey(gmt8DayStartMs(dateKey) + deltaDays * DAY_MS);
}

/**
 * @param {Array<Record<string, any>>} events
 * @returns {Record<string, any> | null}
 */
function pickLatestDirectReset(events) {
  let confirmed = null;
  let estimated = null;
  for (const event of events) {
    if (effectiveType(event) !== 'direct_reset') {
      continue;
    }
    const ts = toMs(event.eventAt);
    if (!Number.isFinite(ts)) {
      continue;
    }
    if (event.confirmed === true) {
      if (!confirmed || ts > confirmed.ts) {
        confirmed = { event, ts };
      }
    } else if (!estimated || ts > estimated.ts) {
      estimated = { event, ts };
    }
  }
  return confirmed?.event ?? estimated?.event ?? null;
}

/**
 * Compute the 90-day counters, interval stats and the latest reset.
 *
 * @param {Array<Record<string, any>>} events
 * @param {number} nowMs
 * @returns {Record<string, any>}
 */
export function computeResetStats(events, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const todayKey = toGmt8DateKey(now);
  const windowStartMs = gmt8DayStartMs(shiftDateKey(todayKey, -(STATS_WINDOW_DAYS - 1)));
  const windowEndMs = gmt8DayStartMs(todayKey) + DAY_MS - 1;

  const activeEvents = (Array.isArray(events) ? events : []).filter(
    (event) => event && typeof event === 'object' && event.dismissed !== true,
  );

  let officialResetCount90d = 0;
  const resetPointsInWindow = [];
  let officialCardDropCount90d = 0;
  const allResetPoints = [];

  for (const event of activeEvents) {
    const type = effectiveType(event);
    if (!type) {
      continue;
    }
    const ts = toMs(event.eventAt);
    if (!Number.isFinite(ts)) {
      continue;
    }
    if (type === 'direct_reset') {
      allResetPoints.push(ts);
    }
    if (ts < windowStartMs || ts > windowEndMs) {
      continue;
    }
    if (type === 'direct_reset') {
      officialResetCount90d += 1;
      resetPointsInWindow.push(ts);
    } else {
      officialCardDropCount90d += 1;
    }
  }

  let scope = '90d';
  let rawPoints = resetPointsInWindow;
  if (rawPoints.length < 2) {
    scope = 'all';
    rawPoints = allResetPoints;
  }

  const points = dedupeCloseTimestamps(rawPoints);
  const intervals = [];
  for (let index = 1; index < points.length; index += 1) {
    intervals.push(points[index] - points[index - 1]);
  }
  const { median, average } = intervalSummary(intervals);

  const latestReset = pickLatestDirectReset(activeEvents);
  const lastReset = latestReset
    ? {
        id: latestReset.id,
        eventAt: latestReset.eventAt,
        dateKey: eventDateKey(latestReset),
        daysAgo: Math.max(
          0,
          Math.floor((now - toMs(latestReset.eventAt)) / DAY_MS),
        ),
        label:
          str(latestReset.displayLabel) || str(latestReset.label) || BADGE_LABEL.direct_reset,
        confirmationBasis: latestReset.confirmationBasis ?? null,
        summaryZh: latestReset.summaryZh ?? '',
        sourceText: latestReset.sourceText ?? '',
        sourceUrl: latestReset.sourceUrl ?? null,
      }
    : null;

  return {
    officialResetCount90d,
    officialCardDropCount90d,
    directResetCount: officialResetCount90d,
    cardDropCount: officialCardDropCount90d,
    typicalIntervalDays: {
      median,
      average,
      sampleCount: intervals.length,
      scope,
    },
    lastReset,
  };
}

/**
 * @param {Record<string, any>} event
 * @returns {string}
 */
function bannerScopeText(event, platform) {
  const audience = str(event?.presentation?.audienceZh);
  const scope = str(event?.scope);
  const fallback = platform === 'antigravity' ? '所有人 · Gemini' : '全部用户';
  return `适用范围：${audience || scope || fallback}`;
}

/**
 * @param {Record<string, any> | null | undefined} event
 * @returns {Record<string, any> | null}
 */
function bannerLatestPost(event) {
  const posts = Array.isArray(event?.posts) ? event.posts : [];
  return posts.length > 0 ? posts[0] : null;
}

/**
 * @param {Array<Record<string, any>>} activeEvents
 * @param {'codex' | 'antigravity'} platform
 * @returns {Record<string, any>}
 */
function buildResetBanner(activeEvents, platform) {
  const pendingEvents = activeEvents
    .filter((event) => {
      const status = str(event.status).toLowerCase();
      const presentationStatus = str(event.presentation?.status).toLowerCase();
      if (status !== 'announced' && status !== 'in_progress') {
        return false;
      }
      if (presentationStatus === 'likely_completed') {
        return false;
      }
      return Number.isFinite(toMs(event.eventAt));
    })
    .sort((a, b) => toMs(b.eventAt) - toMs(a.eventAt));

  if (pendingEvents.length > 0) {
    const event = pendingEvents[0];
    const scheduleLabel =
      str(event.schedule?.label) || str(event.estimate?.label) || '';
    return {
      state: 'pending',
      mode: 'announced',
      pill: '待生效预告',
      headline: event.title || event.summaryZh || '官方已发布重置预告',
      scopeText: bannerScopeText(event, platform),
      noteText: '官方已宣布重置，生效时间以原帖与后续更新为准。',
      scheduleLabel,
      latestPost: bannerLatestPost(event),
      event,
    };
  }

  const latest = pickLatestDirectReset(activeEvents);
  if (latest) {
    const dateKey = eventDateKey(latest);
    const monthNumber = Number(dateKey.slice(5, 7));
    const dayNumber = Number(dateKey.slice(8, 10));
    const suffix = latest.confirmationBasis === 'receipt_review' ? '到账' : '确认';
    let noteText = '';
    if (latest.confirmationBasis === 'receipt_review') {
      noteText =
        '已核实部分账户到账，但暂无官方确认帖，具体到账时间以你的账户显示为准。';
    } else if (latest.confirmationBasis === 'source_post') {
      noteText =
        '确认时间不代表精确执行时间，不预测尚未宣布的下一次重置。官方宣布后，这里会第一时间更新预计时间与原帖。';
    }
    return {
      state: 'idle',
      mode: 'recent',
      pill: '暂无新的待生效预告',
      headline: `上一次额度重置：${monthNumber}月${dayNumber}日${suffix}`,
      scopeText: bannerScopeText(latest, platform),
      noteText,
      latestPost: bannerLatestPost(latest),
      event: latest,
    };
  }

  return {
    state: 'empty',
    mode: 'empty',
    pill: '暂无重置记录',
    headline: '暂无公开重置记录',
    scopeText: '',
    noteText: '',
    latestPost: null,
    event: null,
  };
}

/**
 * @param {Record<string, any>} cache
 * @param {{ fromCache: boolean }} options
 * @returns {string}
 */
function resolveFeedStatus(cache, { fromCache }) {
  if (cache.lastSyncFailed) {
    return FEED_STATUS.offline;
  }
  if (!cache.lastSyncedAt) {
    return FEED_STATUS.empty;
  }
  if (cache.events.length === 0) {
    return FEED_STATUS.empty;
  }
  return fromCache ? FEED_STATUS.cached : FEED_STATUS.live;
}

/**
 * @param {unknown} payload
 * @param {number} status
 * @returns {boolean}
 */
function isValidAihotPayload(payload, status) {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  if (status === 304) {
    return true;
  }
  const body = /** @type {Record<string, any>} */ (payload);
  if (!Array.isArray(body.events)) {
    return false;
  }
  if (body.activities !== undefined && body.activities !== null && !Array.isArray(body.activities)) {
    return false;
  }
  return true;
}

/**
 * @param {unknown} response
 * @returns {string | null}
 */
function readEtag(response) {
  try {
    const value = response?.headers?.get?.('etag');
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} response
 * @returns {number}
 */
function readStatus(response) {
  try {
    return typeof response?.status === 'number' ? response.status : 0;
  } catch {
    return 0;
  }
}

/**
 * Perform one AIHOT v1 request with ETag revalidation.
 *
 * @param {'codex' | 'antigravity'} platform
 * @param {string | null} etag
 * @param {{ timeoutMs: number, fetchImpl: Function }} options
 * @returns {Promise<{ notModified: boolean, payload: unknown, etag: string | null }>}
 */
async function requestAihotFeed(platform, etag, { timeoutMs, fetchImpl }) {
  const url = AIHOT_ENDPOINTS[platform];
  const headers = {
    'User-Agent': AIHOT_USER_AGENT,
    Accept: 'application/json',
  };
  if (etag) {
    headers['If-None-Match'] = etag;
  }

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });

  const request = Promise.resolve().then(() =>
    fetchImpl(url, { signal: controller.signal, headers }),
  );
  // Avoid an unhandled rejection if the timeout wins the race.
  request.catch(() => {});

  let response;
  let payload;
  try {
    response = await Promise.race([request, timeout]);
    const status = readStatus(response);
    const nextEtag = readEtag(response) || etag || null;

    if (status === 304) {
      return { notModified: true, payload: null, etag: nextEtag };
    }
    if (!response || response.ok === false || (status && (status < 200 || status >= 300))) {
      throw new Error(`http_error:${status || 'unknown'}`);
    }

    const jsonPromise = Promise.resolve().then(() => response.json());
    jsonPromise.catch(() => {});
    payload = await Promise.race([jsonPromise, timeout]);
    if (!isValidAihotPayload(payload, status)) {
      throw new Error('invalid_aihot_payload');
    }
    if (Array.isArray(payload.events) && payload.events.length > 0) {
      const validEvents = payload.events
        .map((event) => normalizeAihotEvent(event, platform))
        .filter(Boolean);
      if (validEvents.length === 0) {
        throw new Error('invalid_aihot_payload');
      }
    }
    return { notModified: false, payload, etag: readEtag(response) || null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {unknown} payload
 * @param {{ platform: 'codex' | 'antigravity', etag: string | null, nowIso: string }} options
 * @returns {Record<string, any>}
 */
function buildRemoteCache(payload, { platform, etag, nowIso }) {
  const body = /** @type {Record<string, any>} */ (payload ?? {});
  const events = (Array.isArray(body.events) ? body.events : [])
    .map((event) => normalizeAihotEvent(event, platform))
    .filter(Boolean);
  const activities = (Array.isArray(body.activities) ? body.activities : [])
    .map((activity) => normalizeActivity(activity))
    .filter(Boolean);

  return {
    events,
    activities,
    monitor: normalizeMonitor(body.monitor),
    outage: normalizeOutage(body.outage),
    etag: etag || null,
    checkedAt: toIsoOrNull(body.checkedAt) || nowIso,
    lastSyncedAt: nowIso,
    feedStatus: events.length > 0 ? FEED_STATUS.live : FEED_STATUS.empty,
    lastSyncFailed: false,
  };
}

/**
 * Create the persisted reset monitor.
 *
 * @param {{
 *   filePath: string,
 *   fetchImpl?: Function,
 *   nowFn?: () => number,
 *   remoteTtlMs?: number,
 *   timeoutMs?: number
 * }} options
 * @returns {Record<string, any>}
 */
export function createResetMonitor({
  filePath,
  fetchImpl = fetch,
  nowFn = Date.now,
  remoteTtlMs = DEFAULT_REMOTE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof filePath !== 'string' || !filePath) {
    throw new Error('filePath_required');
  }

  const lockPath = `${filePath}.lock`;
  const ttlMs = Number.isFinite(remoteTtlMs) && remoteTtlMs >= 0 ? remoteTtlMs : DEFAULT_REMOTE_TTL_MS;
  const requestTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  let dirtyPending = false;
  const dirtyPlatforms = new Set();
  const syncEpoch = { codex: 0, antigravity: 0 };

  function readStateFromDisk() {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return sanitizeState(parsed);
    } catch {
      return null;
    }
  }

  let state = readStateFromDisk() || createInitialState();

  function refreshStateFromDisk() {
    const disk = readStateFromDisk();
    if (!disk) {
      return state;
    }
    if (dirtyPending) {
      // Merge unsaved local events & newer Codex baseline onto disk state instead of overwriting newer disk changes.
      const diskIds = new Set(disk.localEvents.map((e) => e?.id).filter(Boolean));
      for (const ev of state.localEvents) {
        if (ev?.id && !diskIds.has(ev.id)) {
          disk.localEvents.push(ev);
          diskIds.add(ev.id);
        }
      }
      for (const windowKey of ['5h', '7d']) {
        const memBase = state.codexBaseline[windowKey];
        const diskBase = disk.codexBaseline[windowKey];
        if (memBase && (!diskBase || memBase.observedMs > diskBase.observedMs)) {
          disk.codexBaseline[windowKey] = memBase;
        }
      }
      for (const plat of dirtyPlatforms) {
        const memPlat = state.platforms[plat];
        const diskPlat = disk.platforms[plat];
        const memTs = Math.max(
          Date.parse(memPlat?.checkedAt || '') || 0,
          Date.parse(memPlat?.lastSyncedAt || '') || 0,
        );
        const diskTs = Math.max(
          Date.parse(diskPlat?.checkedAt || '') || 0,
          Date.parse(diskPlat?.lastSyncedAt || '') || 0,
        );
        if (memPlat && (!diskPlat || memTs >= diskTs)) {
          disk.platforms[plat] = memPlat;
        }
      }
    }
    state = disk;
    return state;
  }

  function withFileLock(fn) {
    const dir = path.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}

    let acquired = false;
    const deadline = Date.now() + 300;
    while (!acquired && Date.now() < deadline) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.closeSync(fd);
        acquired = true;
      } catch (err) {
        if (err?.code === 'EEXIST') {
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > 5000) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {}
        } else {
          break;
        }
      }
    }

    if (!acquired) {
      throw httpError(503, 'reset_monitor_locked');
    }

    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }

  function persist({ ignoreErrors = false } = {}) {
    const dir = path.dirname(filePath);
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, filePath);
      dirtyPending = false;
      dirtyPlatforms.clear();
      return true;
    } catch (error) {
      dirtyPending = true;
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      if (!ignoreErrors) {
        throw error;
      }
      return false;
    }
  }

  /**
   * @param {Record<string, any>} codexSnapshot
   * @param {number} [nowMs]
   * @returns {Array<Record<string, any>>}
   */
  function observeCodexSnapshot(codexSnapshot, nowMs = Number(nowFn())) {
    if (!codexSnapshot?.ok) {
      return [];
    }

    const fallbackNow = Number.isFinite(nowMs) ? nowMs : Number(nowFn());
    const parsedObserved = Date.parse(codexSnapshot.observedAt);
    const observedMs = Number.isFinite(parsedObserved) ? parsedObserved : fallbackNow;
    const rawWindows =
      codexSnapshot.rawWindows && typeof codexSnapshot.rawWindows === 'object'
        ? codexSnapshot.rawWindows
        : null;

    const windows = [
      { windowKey: '5h', remKey: 'rem5h', resetKey: 'reset5hAt' },
      { windowKey: '7d', remKey: 'rem7d', resetKey: 'reset7dAt' },
    ];

    return withFileLock(() => {
      refreshStateFromDisk();

      const newEvents = [];
      let changed = dirtyPending;

      for (const { windowKey, remKey, resetKey } of windows) {
        let nextUsedPct = null;
        let nextResetsAtMs = null;

        if (rawWindows && Object.prototype.hasOwnProperty.call(rawWindows, windowKey)) {
          const rawEntry = rawWindows[windowKey];
          nextUsedPct =
            typeof rawEntry?.usedPct === 'number' && Number.isFinite(rawEntry.usedPct)
              ? rawEntry.usedPct
              : null;
          nextResetsAtMs =
            typeof rawEntry?.resetsAtMs === 'number' && Number.isFinite(rawEntry.resetsAtMs)
              ? rawEntry.resetsAtMs
              : null;
        } else {
          const rem = codexSnapshot[remKey];
          const resetAt = codexSnapshot[resetKey];
          nextUsedPct =
            typeof rem === 'number' && Number.isFinite(rem)
              ? Math.round((100 - rem) * 10) / 10
              : null;
          const parsedReset = resetAt ? Date.parse(resetAt) : Number.NaN;
          nextResetsAtMs = Number.isFinite(parsedReset) ? parsedReset : null;
        }

        const baseline = state.codexBaseline[windowKey];

        if (
          baseline &&
          observedMs > baseline.observedMs &&
          baseline.resetsAtMs !== null &&
          baseline.usedPct > 0 &&
          nextUsedPct !== null
        ) {
          const remainingBeforeResetMs = baseline.resetsAtMs - observedMs;
          const dropPct = Math.round((baseline.usedPct - nextUsedPct) * 10) / 10;
          const shouldTrigger =
            remainingBeforeResetMs > EARLY_RESET_MIN_MS &&
            (dropPct >= 20 || nextUsedPct === 0);

          if (shouldTrigger) {
            const duplicate = state.localEvents.some(
              (event) =>
                event?.windowKey === windowKey &&
                Number.isFinite(Date.parse(event.eventAt)) &&
                Math.abs(Date.parse(event.eventAt) - observedMs) <= TEN_MINUTES_MS,
            );

            if (!duplicate) {
              const remainingBeforeResetMin = Math.round(remainingBeforeResetMs / 60000);
              const event = {
                id: `local:${crypto.randomUUID()}`,
                platform: 'codex',
                provider: 'gpt',
                type: 'local_verified',
                kind: 'local_verified_reset',
                badgeKind: 'local_verified',
                badgeLabel: BADGE_LABEL.local_verified,
                confirmed: true,
                status: 'verified_local',
                eventAt: new Date(observedMs).toISOString(),
                dateKey: toGmt8DateKey(observedMs),
                summaryZh: `本机实测提前到账（${windowKey} 窗口下降 ${dropPct} 个百分点）`,
                sourceText: `本机 Codex 日志显示 ${windowKey} 窗口已用额度从 ${baseline.usedPct}% 降至 ${nextUsedPct}%，距原定重置时间约 ${remainingBeforeResetMin} 分钟。`,
                sourceName: 'local_codex_log',
                sourceUrl: null,
                timingText: '',
                dismissed: false,
                windowKey,
                delta: {
                  prevUsedPct: baseline.usedPct,
                  nextUsedPct,
                  dropPct,
                  prevResetsAt: new Date(baseline.resetsAtMs).toISOString(),
                  remainingBeforeResetMin,
                },
              };
              state.localEvents.push(event);
              newEvents.push(event);
              changed = true;
            }
          }
        }

        if (observedMs >= (baseline?.observedMs ?? -1) && nextUsedPct !== null) {
          const nextBaseline = {
            observedMs,
            usedPct: nextUsedPct,
            resetsAtMs: nextResetsAtMs,
          };
          if (
            !baseline ||
            baseline.observedMs !== nextBaseline.observedMs ||
            baseline.usedPct !== nextBaseline.usedPct ||
            baseline.resetsAtMs !== nextBaseline.resetsAtMs
          ) {
            state.codexBaseline[windowKey] = nextBaseline;
            changed = true;
          }
        }
      }

      if (changed) {
        persist({ ignoreErrors: true });
      }
      return newEvents;
    });
  }

  /**
   * @param {string} id
   * @param {boolean} dismissed
   * @returns {Record<string, any>}
   */
  function setLocalEventDismissed(id, dismissed) {
    if (typeof dismissed !== 'boolean') {
      throw httpError(400, 'invalid_dismissed');
    }
    return withFileLock(() => {
      refreshStateFromDisk();
      const event = state.localEvents.find((entry) => entry?.id === id);
      if (!event) {
        throw httpError(404, 'local_event_not_found');
      }
      event.dismissed = dismissed;
      persist({ ignoreErrors: false });
      return { ...event };
    });
  }

  /**
   * Sync one platform's AIHOT feed, honoring TTL, force and ETag revalidation.
   *
   * @param {'codex' | 'antigravity'} platform
   * @param {{ force: boolean, now: number, nowIso: string }} options
   * @returns {Promise<{ fromCache: boolean }>}
   */
  async function syncPlatform(platform, { force, now, nowIso }) {
    const snapshotCache = state.platforms[platform];
    const cachedAtMs = Date.parse(snapshotCache.lastSyncedAt);
    const cacheFresh =
      Number.isFinite(cachedAtMs) && now >= cachedAtMs && now - cachedAtMs < ttlMs;

    if (!force && cacheFresh) {
      return { fromCache: true };
    }

    const myEpoch = ++syncEpoch[platform];
    const syncStartedMs = Number.isFinite(now) ? now : Date.now();
    let outcome;
    try {
      outcome = await requestAihotFeed(platform, snapshotCache.etag, {
        timeoutMs: requestTimeoutMs,
        fetchImpl,
      });
    } catch {
      withFileLock(() => {
        if (myEpoch !== syncEpoch[platform]) {
          return;
        }
        refreshStateFromDisk();
        const current = state.platforms[platform];
        const diskSyncedMs = Date.parse(current?.lastSyncedAt || current?.checkedAt || '');
        if (Number.isFinite(diskSyncedMs) && diskSyncedMs > syncStartedMs) {
          return;
        }
        current.lastSyncFailed = true;
        current.feedStatus =
          current.events.length > 0 || current.lastSyncedAt
            ? FEED_STATUS.offline
            : FEED_STATUS.empty;
        if (!persist({ ignoreErrors: true })) {
          dirtyPlatforms.add(platform);
        }
      });
      return { fromCache: false };
    }

    withFileLock(() => {
      if (myEpoch !== syncEpoch[platform]) {
        return;
      }
      refreshStateFromDisk();
      const current = state.platforms[platform];
      const diskSyncedMs = Date.parse(current?.lastSyncedAt || current?.checkedAt || '');
      if (Number.isFinite(diskSyncedMs) && diskSyncedMs > syncStartedMs) {
        return;
      }

      if (outcome.notModified) {
        if (!current.lastSyncedAt) {
          current.lastSyncFailed = true;
          current.feedStatus = FEED_STATUS.empty;
        } else {
          current.etag = outcome.etag || current.etag;
          current.checkedAt = nowIso;
          current.lastSyncedAt = nowIso;
          current.lastSyncFailed = false;
          current.feedStatus =
            current.events.length > 0 ? FEED_STATUS.live : FEED_STATUS.empty;
        }
        if (!persist({ ignoreErrors: true })) {
          dirtyPlatforms.add(platform);
        }
        return;
      }

      state.platforms[platform] = buildRemoteCache(outcome.payload, {
        platform,
        etag: outcome.etag,
        nowIso,
      });
      if (!persist({ ignoreErrors: true })) {
        dirtyPlatforms.add(platform);
      }
    });

    return { fromCache: false };
  }

  /**
   * @param {{ platform?: string, force?: boolean, month?: string | null, nowMs?: number }} [options]
   * @returns {Promise<Record<string, any>>}
   */
  async function getSnapshot({
    platform = 'codex',
    force = false,
    month = null,
    nowMs = Number(nowFn()),
  } = {}) {
    const platformKey = normalizeResetPlatform(platform);
    const now = Number.isFinite(nowMs) ? nowMs : Number(nowFn());
    const nowIso = new Date(now).toISOString();

    withFileLock(() => {
      refreshStateFromDisk();
    });

    const { fromCache } = await syncPlatform(platformKey, {
      force: force === true,
      now,
      nowIso,
    });

    withFileLock(() => {
      refreshStateFromDisk();
    });

    const cache = state.platforms[platformKey];
    const feedStatus = resolveFeedStatus(cache, { fromCache });
    const offlineFallback = feedStatus === FEED_STATUS.offline;
    const remoteEvents = cache.events.slice();

    const localEventsForPlatform =
      platformKey === 'codex' ? state.localEvents.slice() : [];

    const allEvents = [...remoteEvents, ...localEventsForPlatform]
      .filter((event) => event && typeof event === 'object')
      .sort((a, b) => {
        const aTs = toMs(a.eventAt);
        const bTs = toMs(b.eventAt);
        return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0);
      });

    const activeEvents = allEvents.filter((event) => event.dismissed !== true);

    let calendarYear;
    let calendarMonth;
    if (isMonthKey(month)) {
      calendarYear = Number(month.slice(0, 4));
      calendarMonth = Number(month.slice(5, 7));
    } else {
      const currentMonthKey = toGmt8MonthKey(now);
      calendarYear = Number(currentMonthKey.slice(0, 4));
      calendarMonth = Number(currentMonthKey.slice(5, 7));
    }

    const stats = computeResetStats(allEvents, now);
    const banner = buildResetBanner(activeEvents, platformKey);
    const calendar = buildResetCalendarGrid(calendarYear, calendarMonth, allEvents, {
      nowMs: now,
      allEvents,
    });

    return {
      ok: true,
      platform: platformKey,
      timezone: 'Asia/Shanghai',
      today: toGmt8DateKey(now),
      fetchedAt: nowIso,
      sync: {
        feedStatus,
        stale: offlineFallback,
        offlineFallback,
        lastSyncedAt: cache.lastSyncedAt || null,
        checkedAt: cache.checkedAt || null,
        activeSources:
          feedStatus === FEED_STATUS.live || feedStatus === FEED_STATUS.cached
            ? [AIHOT_SOURCE_NAME]
            : [],
      },
      banner,
      stats,
      calendar,
      monitor: cache.monitor,
      outage: cache.outage || null,
      activities: cache.activities.slice(),
      events: activeEvents,
      localEvents: localEventsForPlatform
        .slice()
        .sort((a, b) => toMs(b.eventAt) - toMs(a.eventAt)),
    };
  }

  /**
   * Read upcoming official temporary resets from local state only (non-blocking, never network).
   *
   * @param {{ nowMs?: number, planTypes?: { gpt?: string | null, agy?: string | null } }} [options]
   * @returns {{ gpt: Record<string, any> | null, agy: Record<string, any> | null }}
   */
  function getUpcomingDirectResets({ nowMs, planTypes } = {}) {
    const now = Number.isFinite(nowMs) ? nowMs : Number(nowFn());
    try {
      refreshStateFromDisk();
    } catch {
      // Non-blocking fallback to in-memory state if disk read races or fails.
    }
    const codexEvents = state.platforms.codex.events.slice();
    const agyEvents = state.platforms.antigravity.events.slice();
    return {
      gpt: selectUpcomingDirectReset(codexEvents, now, { planType: planTypes?.gpt ?? null }),
      agy: selectUpcomingDirectReset(agyEvents, now, { planType: planTypes?.agy ?? null }),
    };
  }

  return {
    filePath,
    observeCodexSnapshot,
    setLocalEventDismissed,
    getSnapshot,
    getUpcomingDirectResets,
  };
}
