/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */
/**
 * external-quota-bar — 1:1 Native Parity Companion UI for GPT & OPC
 * Mounts #ag-ext-quota-gpt & #ag-ext-quota-opc beside #ag-sidebar-quota-wrap
 * with identical styling, copy & interactions + 3-item drag-to-reorder.
 */
;(function (ctx) {
  'use strict';

  try {
    if (typeof window.__ag_teardown_external_quota_fn === 'function') {
      window.__ag_teardown_external_quota_fn();
    }
  } catch (e) {}

  const BRIDGE_BASE = 'http://127.0.0.1:48321';
  const GPT_WRAP_ID = 'ag-ext-quota-gpt';
  const OPC_WRAP_ID = 'ag-ext-quota-opc';
  const AGY_WRAP_ID = 'ag-sidebar-quota-wrap';
  const TOOLTIP_ID = 'ag-ext-quota-tooltip';
  const AGY_TEMP_RESET_PILL_ID = 'ag-ext-agy-temp-reset-pill';
  const UPSTREAM_PREFS_KEY = 'ag-local-ui-quota-prefs-v1';
  const UPSTREAM_COOKIE_KEY = 'ag_local_qb_prefs';
  const ORDER_STORAGE_KEY = 'ag-ext-quota-order-v1';
  const CACHE_STORAGE_KEY = 'ag-ext-quota-cache-v1';
  const DEFAULT_ORDER = ['agy', 'gpt', 'opc'];
  const COMPACT_WIDTH_PX = 130;
  const POLL_INTERVAL_MS = 60_000;
  const FETCH_TIMEOUT_MS = 12_000;
  const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const COLD_BOOT_RETRY_SCHEDULE_MS = [600, 1200, 1800, 2500, 3500, 5000];
  const HOVER_OPEN_DELAY_MS = 240;
  const DRAG_THRESHOLD_PX = 4;
  const GHOST_ID = 'ag-ext-drag-ghost';

  let disposed = false;
  let quotaData = readCachedQuota();
  let isFetching = false;
  let bridgeOk = Boolean(quotaData);
  let bridgeError = '';
  let lastSuccessFetchMs = 0;
  let consecutiveBridgeFailures = 0;
  let coldBootTimer = null;
  let coldBootRetryIdx = 0;
  let tooltipOpen = false;
  let tooltipPinned = false;
  let tooltipProvider = 'gpt'; // 'gpt' | 'opc' | 'agy'
  let tooltipAnchorEl = null;
  let addFormOpen = false;
  let addFormError = '';
  let addFormDraft = null;
  let cardActionError = '';
  let showInactiveCards = false;
  let activeDragCleanup = null;
  let hoverCloseTimer = null;
  let hoverOpenTimer = null;
  let agyHoverWaitTimer = null;
  let pointerPressedInBar = false;
  let postDragLocked = false;
  let postDragMoveListener = null;
  let postDragCleanupTimer = null;
  let pollTimer = null;
  let syncTimer = null;
  let sidebarCompact = false;
  let observedSidebarEl = null;
  let sidebarResizeObserver = null;
  let lastStateSig = '';
  let orderPrefs = readOrderPrefs();
  let dragSuppressUntil = 0;
  let activeDrag = null;
  const dragCleanups = [];
  const boundDragEls = new WeakSet();
  const boundAgyEls = new WeakSet();

  function getCurrentLang() {
    try {
      const attr = String(document.documentElement?.getAttribute('data-ag-lang') || '').trim();
      if (attr) {
        const low = attr.toLowerCase();
        if (low === 'en') return 'en';
        if (low.startsWith('ja')) return 'ja';
        if (low.startsWith('zh')) return 'zh-CN';
      }
    } catch (e) {}
    try {
      const rt = String(window.__ag_runtime_ui_lang || '').trim().toLowerCase();
      if (rt === 'en') return 'en';
      if (rt.startsWith('zh')) return 'zh-CN';
    } catch (e) {}
    if (ctx?.modules?.i18n === false) return 'en';
    const inst = String(ctx?.config?.installedLocale || 'zh-CN').trim().toLowerCase();
    if (inst === 'none') return 'en';
    if (inst.startsWith('ja')) return 'ja';
    return 'zh-CN';
  }

  function isZhLang() {
    return getCurrentLang() === 'zh-CN';
  }

  function normalizeStyle(v) {
    if (v === 'bar' || v === 'ring' || v === 'compact') return v;
    return 'bar';
  }

  function normalizeClick(v) {
    if (v === 'popover' || v === 'refresh' || v === 'settings') return v;
    return 'popover';
  }

  function readUpstreamPrefs() {
    try {
      const raw = window.localStorage.getItem(UPSTREAM_PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            style: normalizeStyle(parsed.style),
            click: normalizeClick(parsed.click),
            reset5h: Boolean(parsed.reset5h),
            upstreamSkin: parsed.upstreamSkin !== undefined ? Boolean(parsed.upstreamSkin) : Boolean(window.__ag_quota_bar_upstream_skin),
            cardFade: parsed.cardFade !== undefined ? Boolean(parsed.cardFade) : Boolean(window.__ag_quota_bar_card_fade)
          };
        }
      }
    } catch (e) {}

    try {
      const cookies = String(document.cookie || '').split(';');
      for (let i = 0; i < cookies.length; i++) {
        const part = cookies[i].trim();
        if (!part.startsWith(UPSTREAM_COOKIE_KEY + '=')) continue;
        const val = decodeURIComponent(part.slice(UPSTREAM_COOKIE_KEY.length + 1));
        const fields = val.split('|');
        return {
          style: normalizeStyle(fields[0]),
          click: normalizeClick(fields[1]),
          reset5h: fields[2] === '1',
          upstreamSkin: fields[4] !== undefined ? fields[4] === '1' : Boolean(window.__ag_quota_bar_upstream_skin),
          cardFade: fields[5] !== undefined ? fields[5] === '1' : Boolean(window.__ag_quota_bar_card_fade)
        };
      }
    } catch (e) {}

    return {
      style: normalizeStyle(window.__ag_quota_bar_style),
      click: normalizeClick(window.__ag_quota_bar_click),
      reset5h: Boolean(window.__ag_quota_bar_reset_5h),
      upstreamSkin: Boolean(window.__ag_quota_bar_upstream_skin),
      cardFade: Boolean(window.__ag_quota_bar_card_fade)
    };
  }

  function normalizeOrder(raw) {
    const valid = new Set(DEFAULT_ORDER);
    const out = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const k = String(raw[i] || '').toLowerCase();
        if (valid.has(k) && !out.includes(k)) out.push(k);
      }
    }
    for (let i = 0; i < DEFAULT_ORDER.length; i++) {
      if (!out.includes(DEFAULT_ORDER[i])) out.push(DEFAULT_ORDER[i]);
    }
    return out;
  }

  function readOrderPrefs() {
    try {
      const raw = window.localStorage.getItem(ORDER_STORAGE_KEY);
      if (raw) return normalizeOrder(JSON.parse(raw));
    } catch (e) {}
    return [...DEFAULT_ORDER];
  }

  function writeOrderPrefs(nextOrder) {
    orderPrefs = normalizeOrder(nextOrder);
    try {
      window.localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(orderPrefs));
    } catch (e) {}
  }

  function isCacheTimestampFresh(isoOrMs, nowMs = Date.now()) {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
    if (!Number.isFinite(ms)) return false;
    const age = nowMs - ms;
    return age <= CACHE_MAX_AGE_MS && age >= -60_000;
  }

  function sanitizeQuotaCacheAge(parsed, nowMs = Date.now()) {
    if (!parsed || typeof parsed !== 'object') return null;
    const topFresh =
      (parsed.cachedAt !== undefined && isCacheTimestampFresh(parsed.cachedAt, nowMs)) ||
      (parsed.fetchedAt && isCacheTimestampFresh(parsed.fetchedAt, nowMs));
    if (!topFresh) return null;
    const baseMs = Number.isFinite(Number(parsed.cachedAt))
      ? Number(parsed.cachedAt)
      : Date.parse(String(parsed.fetchedAt));
    const checkSource = (src) => {
      if (!src || !src.ok) return false;
      return isCacheTimestampFresh(src.staleAt || baseMs, nowMs);
    };
    const next = { ...parsed };
    if (next.gpt && !checkSource(next.gpt)) {
      next.gpt = { ok: false, error: next.gpt.liveError || next.gpt.error || 'expired' };
    }
    if (next.opc && typeof next.opc === 'object') {
      const goOk = checkSource(next.opc.go);
      const zenOk = checkSource(next.opc.zen);
      next.opc = {
        ...next.opc,
        ok: Boolean(goOk || zenOk),
        go: goOk ? next.opc.go : { ok: false, error: next.opc.go?.liveError || next.opc.go?.error || 'expired' },
        zen: zenOk
          ? next.opc.zen
          : { ok: false, dailyRequests: null, weeklyRequests: null, monthlyRequests: null, todaySteps: null, todayTokens: null },
      };
      if (!goOk) {
        next.opc.rem5h = null;
        next.opc.reset5hAt = null;
        next.opc.rem7d = null;
        next.opc.reset7dAt = null;
      }
    }
    return next.gpt?.ok || next.opc?.ok || hasLiveUpcomingResets(next.upcomingResets, nowMs) ? next : null;
  }

  function readCachedQuota() {
    try {
      const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return sanitizeQuotaCacheAge(parsed);
    } catch (e) {
      return null;
    }
  }

  function writeCachedQuota(payload) {
    try {
      const stamped = payload && typeof payload === 'object' ? { ...payload, cachedAt: Date.now() } : payload;
      window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(stamped));
    } catch (e) {}
  }

  function levelOfRemaining(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'muted';
    if (pct <= 15) return 'crit';
    if (pct <= 35) return 'warn';
    return 'ok';
  }

  function formatPctOneDecimal(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '--';
    return `${(Math.round(pct * 10) / 10).toFixed(1)}%`;
  }

  function formatCompactPct(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '--';
    return `${Math.round(pct)}%`;
  }

  function formatCompactCountdown(isoStr, nowMs, isZh) {
    if (!isoStr) return '';
    const target = Date.parse(isoStr);
    if (!Number.isFinite(target)) return '';
    const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
    if (diffSec < 60) return isZh ? '<1min' : '<1m';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isZh ? `${mins}min` : `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hours < 24) {
      if (isZh) return remM > 0 ? `${hours}h ${remM}min` : `${hours}h`;
      return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
    }
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    if (isZh) return remH > 0 ? `${days}天 ${remH}h` : `${days}天`;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function formatResetCountdown(isoStr, nowMs, isZh) {
    if (!isoStr) return '';
    const target = Date.parse(isoStr);
    if (!Number.isFinite(target)) return '';
    const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
    if (diffSec < 60) return isZh ? '<1分钟' : '<1m';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isZh ? `${mins}分钟` : `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hours < 24) {
      if (isZh) return remM > 0 ? `${hours}小时${remM}分` : `${hours}小时`;
      return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
    }
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    if (isZh) return remH > 0 ? `${days}天${remH}小时` : `${days}天`;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function formatClockTime(isoStr) {
    if (!isoStr) return '';
    const ms = Date.parse(isoStr);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `${hh}:${mm}`;
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${m}/${day} ${hh}:${mm}`;
  }

  function formatStaleLabel(staleMin, isZh) {
    if (typeof staleMin !== 'number' || !Number.isFinite(staleMin) || staleMin < 1) return '';
    if (staleMin < 60) return isZh ? `上次使用 ${staleMin}分钟前` : `Used ${staleMin}m ago`;
    const hours = Math.floor(staleMin / 60);
    const remM = staleMin % 60;
    if (hours < 24) {
      if (isZh) return remM > 0 ? `上次使用 ${hours}小时${remM}分前` : `上次使用 ${hours}小时前`;
      return `Used ${hours}h ago`;
    }
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    if (isZh) return remH > 0 ? `上次使用 ${days}天${remH}小时前` : `上次使用 ${days}天前`;
    return remH > 0 ? `Used ${days}d ${remH}h ago` : `Used ${days}d ago`;
  }

  function formatUpdatedClock(isoStr, nowMs, isZh) {
    if (!isoStr) return isZh ? '待同步' : 'Pending';
    const ms = Date.parse(isoStr);
    if (!Number.isFinite(ms)) return '';
    const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
    if (diffSec < 15) return isZh ? '刚刚更新' : 'Updated just now';
    if (diffSec < 60) return isZh ? `${diffSec}秒前更新` : `Updated ${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isZh ? `${mins}分钟前更新` : `Updated ${mins}m ago`;
    const hours = Math.floor(mins / 60);
    return isZh ? `${hours}小时前更新` : `Updated ${hours}h ago`;
  }

  function isHorizontalFlexRow(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return false;
    try {
      const cs = window.getComputedStyle(el);
      return (cs.display === 'flex' || cs.display === 'inline-flex') && String(cs.flexDirection || '').startsWith('row');
    } catch (e) {
      return false;
    }
  }

  function resolveSidebarMountTarget(settingsBtn) {
    if (!settingsBtn || !settingsBtn.parentElement) return null;
    const directParent = settingsBtn.parentElement;
    const bodyEl = document.body;
    const docEl = document.documentElement;
    let anchor = settingsBtn;
    let parent = directParent;
    let hops = 0;
    while (parent && parent !== bodyEl && parent !== docEl && hops < 4 && isHorizontalFlexRow(parent)) {
      const nextParent = parent.parentElement;
      if (!nextParent || nextParent === bodyEl || nextParent === docEl) {
        return { parent: directParent, anchor: settingsBtn };
      }
      anchor = parent;
      parent = nextParent;
      hops += 1;
    }
    return { parent, anchor };
  }

  function buildRingSvg(outerPct, innerPct, sizePx = 16, compactPalette = false) {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', compactPalette ? 'ag-ext-ring-svg ag-ext-compact-ring-svg' : 'ag-ext-ring-svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(sizePx));
    svg.setAttribute('height', String(sizePx));
    svg.setAttribute('aria-hidden', 'true');

    const addRing = (radius, strokeWidth, pct, slot) => {
      const track = document.createElementNS(SVG_NS, 'circle');
      track.setAttribute('class', 'ag-ext-ring-track');
      track.setAttribute('cx', '8');
      track.setAttribute('cy', '8');
      track.setAttribute('r', String(radius));
      track.setAttribute('stroke-width', String(strokeWidth));
      svg.appendChild(track);

      if (typeof pct === 'number' && Number.isFinite(pct) && pct > 0) {
        const C = 2 * Math.PI * radius;
        const offset = C * (1 - Math.max(0, Math.min(100, pct)) / 100);
        const arc = document.createElementNS(SVG_NS, 'circle');
        arc.setAttribute('class', 'ag-ext-ring-arc');
        arc.setAttribute('data-level', levelOfRemaining(pct));
        arc.setAttribute('data-ring-slot', slot);
        arc.setAttribute('cx', '8');
        arc.setAttribute('cy', '8');
        arc.setAttribute('r', String(radius));
        arc.setAttribute('stroke-width', String(strokeWidth));
        arc.setAttribute('stroke-dasharray', C.toFixed(3));
        arc.setAttribute('stroke-dashoffset', offset.toFixed(3));
        arc.setAttribute('transform', 'rotate(-90 8 8)');
        svg.appendChild(arc);
      }
    };

    let effOuter = outerPct;
    let effInner = innerPct;
    if ((effOuter === null || effOuter === undefined) && effInner !== null && effInner !== undefined) {
      effOuter = effInner;
      effInner = null;
    }

    if (effInner === null || effInner === undefined) {
      addRing(compactPalette ? 5.9 : 5.8, compactPalette ? 1.95 : 2.2, effOuter, 'outer');
    } else if (compactPalette) {
      addRing(6.3, 1.85, effOuter, 'outer');
      addRing(3.5, 1.7, effInner, 'inner');
    } else {
      addRing(6.2, 2.0, effOuter, 'outer');
      addRing(3.5, 1.9, effInner, 'inner');
    }
    return svg;
  }

  function buildRefreshIconSvg() {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p1 = document.createElementNS(SVG_NS, 'path');
    p1.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36');
    const p2 = document.createElementNS(SVG_NS, 'polyline');
    p2.setAttribute('points', '21 3 21 9 15 9');
    svg.appendChild(p1);
    svg.appendChild(p2);
    return svg;
  }

  function recomputeCardsLive(rawList, nowMs = Date.now()) {
    const list = Array.isArray(rawList) ? rawList : [];
    const dayMs = 24 * 3600 * 1000;
    return list
      .filter((c) => c && typeof c === 'object')
      .map((c) => {
        const parsed = Date.parse(c.expiresAt);
        const valid = Number.isFinite(parsed);
        const expired = valid ? parsed <= nowMs : true;
        const remainingMs = valid ? Math.max(0, parsed - nowMs) : 0;
        let urgency;
        if (expired || c.status === 'used') urgency = 'none';
        else if (remainingMs <= dayMs) urgency = 'crit';
        else if (remainingMs <= 2 * dayMs) urgency = 'warn';
        else urgency = 'ok';
        return { ...c, expired, remainingMs, urgency };
      })
      .sort((a, b) => {
        const ta = Date.parse(a.expiresAt);
        const tb = Date.parse(b.expiresAt);
        return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
      });
  }

  function getActiveCardsSummary() {
    const list = recomputeCardsLive(quotaData?.resetCards, Date.now());
    const active = list.filter((c) => c.status === 'active' && !c.expired);
    let worstUrgency = 'none';
    for (let i = 0; i < active.length; i++) {
      if (active[i].urgency === 'crit') {
        worstUrgency = 'crit';
        break;
      }
      if (active[i].urgency === 'warn') worstUrgency = 'warn';
      else if (worstUrgency === 'none') worstUrgency = 'ok';
    }
    return { active, count: active.length, worstUrgency };
  }

  function isLiveUpcomingResetItem(item, nowMs) {
    if (!item || typeof item !== 'object') return false;
    if (item.type !== 'direct_reset' || item.status !== 'announced') return false;
    const deadlineMs = Date.parse(item.deadlineAt);
    return Number.isFinite(deadlineMs) && deadlineMs > nowMs;
  }

  function hasLiveUpcomingResets(upcomingResets, nowMs) {
    if (!upcomingResets || typeof upcomingResets !== 'object') return false;
    return isLiveUpcomingResetItem(upcomingResets.gpt, nowMs) || isLiveUpcomingResetItem(upcomingResets.agy, nowMs);
  }

  function getLiveUpcomingReset(provider, nowMs) {
    const item = quotaData?.upcomingResets?.[provider];
    return isLiveUpcomingResetItem(item, nowMs) ? item : null;
  }

  function isSafeTempResetSourceUrl(url) {
    const value = String(url || '').trim();
    return (
      value.startsWith('https://x.com/') ||
      value.startsWith('https://twitter.com/') ||
      value.startsWith('https://aihot.news/')
    );
  }

  function formatGmt8LiveShortLabel(deadlineAt, nowMs, isZh) {
    const deadlineMs = Date.parse(deadlineAt);
    if (!Number.isFinite(deadlineMs)) return '';
    const HOUR_MS = 3600 * 1000;
    const DAY_MS = 24 * HOUR_MS;
    const dIso = new Date(deadlineMs + 8 * HOUR_MS).toISOString();
    const dKey = dIso.slice(0, 10);
    const hhmm = dIso.slice(11, 16);
    const todayKey = new Date(nowMs + 8 * HOUR_MS).toISOString().slice(0, 10);
    const tmrKey = new Date(nowMs + DAY_MS + 8 * HOUR_MS).toISOString().slice(0, 10);
    if (dKey === todayKey) return isZh ? `今${hhmm}` : `Today ${hhmm}`;
    if (dKey === tmrKey) return isZh ? `明${hhmm}` : `Tmr ${hhmm}`;
    const mmdd = `${dIso.slice(5, 7)}/${dIso.slice(8, 10)}`;
    return `${mmdd} ${hhmm}`;
  }

  function formatGmt8StructuredWindow(item, isZh) {
    const HOUR_MS = 3600 * 1000;
    const throughMs = Date.parse(item.windowThroughAt || item.deadlineAt);
    if (!Number.isFinite(throughMs)) return '';
    const endIso = new Date(throughMs + 8 * HOUR_MS).toISOString();
    const endKey = endIso.slice(0, 10);
    const endMmdd = `${endIso.slice(5, 7)}/${endIso.slice(8, 10)}`;
    const endHhmm = endIso.slice(11, 16);
    const fromMs = Date.parse(item.windowFromAt);
    if (Number.isFinite(fromMs) && fromMs < throughMs) {
      const startIso = new Date(fromMs + 8 * HOUR_MS).toISOString();
      const startKey = startIso.slice(0, 10);
      const startMmdd = `${startIso.slice(5, 7)}/${startIso.slice(8, 10)}`;
      const startHhmm = startIso.slice(11, 16);
      if (startKey === endKey) {
        return isZh ? `北京时间 ${startMmdd} ${startHhmm}–${endHhmm}` : `GMT+8 ${startMmdd} ${startHhmm}–${endHhmm}`;
      }
      return isZh
        ? `北京时间 ${startMmdd} ${startHhmm}–${endMmdd} ${endHhmm}`
        : `GMT+8 ${startMmdd} ${startHhmm}–${endMmdd} ${endHhmm}`;
    }
    return isZh ? `北京时间预计 ${endMmdd} ${endHhmm} 前` : `Expected by ${endMmdd} ${endHhmm} GMT+8`;
  }

  function tempResetShortLabel(item, isZh, nowMs = Date.now()) {
    const live = formatGmt8LiveShortLabel(item.deadlineAt, nowMs, isZh);
    if (live) return live;
    return isZh ? String(item.shortLabelZh || '') : String(item.shortLabelEn || item.shortLabelZh || '');
  }

  function tempResetTimingText(item, isZh, nowMs = Date.now()) {
    return String(item.timingText || formatGmt8StructuredWindow(item, isZh) || tempResetShortLabel(item, isZh, nowMs) || '');
  }

  function tempResetSummaryText(item) {
    return String(item.summaryZh || item.title || '');
  }

  function buildTempResetPill(item, isZh, platform, nowMs = Date.now()) {
    const pill = document.createElement('span');
    pill.className = 'ag-ext-temp-reset-dot';
    pill.setAttribute('data-ag-ext-temp-reset', platform);
    pill.textContent = `⚡${tempResetShortLabel(item, isZh, nowMs)}`;
    const timing = tempResetTimingText(item, isZh, nowMs);
    const summary = tempResetSummaryText(item);
    pill.title = [timing, summary].filter(Boolean).join(' · ');
    return pill;
  }

  function buildTempResetCard(item, isZh, titleText, cardAttr, nowMs = Date.now()) {
    const card = document.createElement('div');
    card.className = 'ag-ext-pool-card ag-ext-temp-reset-card';
    card.setAttribute('data-ag-ext-temp-reset-card', cardAttr || item.platform || '');

    const head = document.createElement('div');
    head.className = 'ag-ext-pool-head ag-ext-temp-reset-head';
    head.textContent = titleText;
    card.appendChild(head);

    const timing = tempResetTimingText(item, isZh, nowMs);
    if (timing) {
      const el = document.createElement('div');
      el.className = 'ag-ext-temp-reset-timing';
      el.textContent = timing;
      card.appendChild(el);
    }

    const scopeLabel = String(item.audienceZh || item.scope || '').trim();
    if (scopeLabel) {
      const el = document.createElement('div');
      el.className = 'ag-ext-temp-reset-scope';
      el.textContent = isZh ? `适用范围：${scopeLabel}` : `Scope: ${scopeLabel}`;
      card.appendChild(el);
    }

    const summary = tempResetSummaryText(item);
    if (summary) {
      const el = document.createElement('div');
      el.className = 'ag-ext-temp-reset-summary';
      el.textContent = summary;
      card.appendChild(el);
    }

    const sourceText = String(item.sourceText || '').trim();
    if (sourceText && sourceText !== summary) {
      const el = document.createElement('div');
      el.className = 'ag-ext-temp-reset-source';
      el.textContent = sourceText;
      card.appendChild(el);
    }

    if (isSafeTempResetSourceUrl(item.sourceUrl)) {
      const link = document.createElement('a');
      link.className = 'ag-ext-temp-reset-link';
      link.href = String(item.sourceUrl).trim();
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = isZh ? '查看来源 ↗' : 'View source ↗';
      card.appendChild(link);
    }

    return card;
  }

  function renderAgyTempResetPopoverBody(poolList, isZh, nowMs) {
    const upcoming = getLiveUpcomingReset('agy', nowMs);
    if (!upcoming) {
      const emptyCard = document.createElement('div');
      emptyCard.className = 'ag-ext-pool-card ag-ext-temp-reset-card';
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? '暂无 AGY 官方临时重置预告' : 'No upcoming AGY official reset';
      emptyCard.appendChild(empty);
      poolList.appendChild(emptyCard);
      return;
    }
    poolList.appendChild(
      buildTempResetCard(
        upcoming,
        isZh,
        isZh ? 'AGY 官方临时重置预告' : 'AGY Upcoming Official Reset',
        'agy',
        nowMs,
      ),
    );
  }

  function syncAgyTempResetPill(isZh, nowMs, stylePref = 'compact') {
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    const upcoming = !sidebarCompact ? getLiveUpcomingReset('agy', nowMs) : null;
    let pill = document.getElementById(AGY_TEMP_RESET_PILL_ID);
    if (!agyWrap || !upcoming) {
      pill?.remove();
      if (agyWrap) {
        agyWrap.removeAttribute('data-ag-ext-agy-host');
        agyWrap.removeAttribute('data-ag-ext-agy-style');
      }
      if (tooltipOpen && tooltipProvider === 'agy') {
        closeTooltip();
      }
      return;
    }

    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.id = AGY_TEMP_RESET_PILL_ID;
      pill.className = 'ag-ext-temp-reset-dot ag-ext-agy-companion-pill';
      pill.setAttribute('data-ag-ext-quota-ui', '1');
      pill.setAttribute('data-ag-ext-temp-reset', 'agy');
      pill.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      pill.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const live = getLiveUpcomingReset('agy', Date.now());
        if (!live) {
          syncAgyTempResetPill(isZhLang(), Date.now(), readUpstreamPrefs().style);
          return;
        }
        dismissAgyTooltip();
        tooltipProvider = 'agy';
        tooltipAnchorEl = pill;
        cancelHoverClose();
        tooltipOpen = true;
        tooltipPinned = true;
        renderTooltip();
        positionTooltip(pill);
      });
    }
    if (pill.parentElement !== agyWrap) {
      agyWrap.appendChild(pill);
    }
    agyWrap.setAttribute('data-ag-ext-agy-host', '1');
    agyWrap.setAttribute('data-ag-ext-agy-style', stylePref);
    const label = `⚡${tempResetShortLabel(upcoming, isZh, nowMs)}`;
    if (pill.textContent !== label) pill.textContent = label;
    const timing = tempResetTimingText(upcoming, isZh, nowMs);
    const summary = tempResetSummaryText(upcoming);
    pill.title = [timing, summary].filter(Boolean).join(' · ');
  }

  function getProviderData(provider) {
    if (provider === 'gpt') {
      const g = quotaData?.gpt || {};
      return {
        provider: 'gpt',
        code: 'GPT',
        ok: Boolean(g.ok),
        rem5h: typeof g.rem5h === 'number' ? g.rem5h : null,
        rem7d: typeof g.rem7d === 'number' ? g.rem7d : null,
        reset5hAt: g.reset5hAt || null,
        reset7dAt: g.reset7dAt || null,
        planType: g.planType || 'Plus',
        staleMin: g.staleMin ?? null
      };
    }
    const o = quotaData?.opc || {};
    return {
      provider: 'opc',
      code: 'OPC',
      ok: Boolean(o.ok),
      rem5h: typeof o.rem5h === 'number' ? o.rem5h : null,
      rem7d: typeof o.rem7d === 'number' ? o.rem7d : null,
      reset5hAt: o.reset5hAt || null,
      reset7dAt: o.reset7dAt || null,
      go: o.go || null,
      zen: o.zen || null
    };
  }

  function clearReconnectTimer() {
    if (coldBootTimer) {
      clearTimeout(coldBootTimer);
      coldBootTimer = null;
    }
    coldBootRetryIdx = 0;
  }

  function scheduleReconnect() {
    if (disposed || coldBootTimer) return;
    const delay = COLD_BOOT_RETRY_SCHEDULE_MS[Math.min(coldBootRetryIdx, COLD_BOOT_RETRY_SCHEDULE_MS.length - 1)];
    coldBootRetryIdx += 1;
    coldBootTimer = setTimeout(() => {
      coldBootTimer = null;
      if (!disposed) void fetchQuota(false);
    }, delay);
  }

  function isEditingAddForm() {
    const ttEl = document.getElementById(TOOLTIP_ID);
    return Boolean(
      addFormOpen &&
        ttEl &&
        document.activeElement &&
        typeof ttEl.contains === 'function' &&
        ttEl.contains(document.activeElement)
    );
  }

  async function fetchQuota(force = false) {
    if (disposed || isFetching) return;
    isFetching = true;
    renderAllRows();
    if (tooltipOpen && !isEditingAddForm()) renderTooltip();
    try {
      const url = `${BRIDGE_BASE}/api/quota${force ? '?force=1' : ''}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json && json.ok) {
        const nowMs = Date.now();
        const hasQuotaData = Boolean(json.gpt?.ok || json.opc?.ok);
        const hasUpcomingData = hasLiveUpcomingResets(json.upcomingResets, nowMs);
        const freshPrev = sanitizeQuotaCacheAge(quotaData, nowMs);
        const hadCachedQuota = Boolean(freshPrev && (freshPrev.gpt?.ok || freshPrev.opc?.ok));
        if (hasQuotaData || !hadCachedQuota) {
          quotaData = json;
          if (hasQuotaData || hasUpcomingData) {
            writeCachedQuota(json);
          } else {
            try { window.localStorage.removeItem(CACHE_STORAGE_KEY); } catch (e) {}
          }
        } else {
          quotaData = {
            ...freshPrev,
            ...(Array.isArray(json.resetCards) ? { resetCards: json.resetCards } : {}),
            ...(json.upcomingResets && typeof json.upcomingResets === 'object'
              ? { upcomingResets: json.upcomingResets }
              : {}),
          };
          writeCachedQuota(quotaData);
        }
        lastSuccessFetchMs = Date.now();
        consecutiveBridgeFailures = 0;
        clearReconnectTimer();
        bridgeOk = true;
        bridgeError = '';
      } else {
        consecutiveBridgeFailures += 1;
        bridgeError = json?.error || 'bridge_error';
        if (!quotaData || consecutiveBridgeFailures >= 2) {
          bridgeOk = false;
        }
        scheduleReconnect();
      }
    } catch (e) {
      consecutiveBridgeFailures += 1;
      bridgeError = e?.message || 'offline';
      if (!quotaData || consecutiveBridgeFailures >= 2) {
        bridgeOk = false;
      }
      scheduleReconnect();
    } finally {
      isFetching = false;
      if (!disposed) {
        renderAllRows();
        if (tooltipOpen && !isEditingAddForm()) renderTooltip();
      }
    }
  }

  async function mutateResetCards(method, pathSuffix, bodyObj) {
    const res = await fetch(`${BRIDGE_BASE}${pathSuffix}`, {
      method,
      headers: bodyObj ? { 'Content-Type': 'application/json' } : undefined,
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
      signal: AbortSignal.timeout(6000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    if (!quotaData || typeof quotaData !== 'object') quotaData = {};
    quotaData.resetCards = json.cards || [];
    writeCachedQuota(quotaData);
    renderAllRows();
    if (tooltipOpen) renderTooltip();
  }

  function openModelsSettingsTab() {
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    if (settingsBtn) settingsBtn.click();
    setTimeout(() => {
      const nav =
        document.querySelector('[data-testid="settings-nav-item-Models"]') ||
        document.querySelector('[data-testid="settings-nav-item-models"]') ||
        document.querySelector('[data-testid="settings-nav-item-Appearance"]');
      if (nav) (nav.querySelector('button') || nav).click();
    }, 120);
  }

  function dismissAgyTooltip() {
    const agyTt = document.getElementById('ag-quota-tooltip');
    if (agyTt && (agyTt.getAttribute('data-open') === '1' || agyTt.getAttribute('data-visible') === '1')) {
      agyTt.removeAttribute('data-open');
      agyTt.removeAttribute('data-visible');
    }
    const agyBtn = document.getElementById('ag-sidebar-quota-btn');
    if (agyBtn) {
      if (agyBtn.getAttribute('aria-expanded') === 'true') {
        agyBtn.setAttribute('aria-expanded', 'false');
      }
      try {
        agyBtn.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      } catch (e) {}
    }
  }

  function cancelHoverOpen() {
    if (hoverOpenTimer) {
      clearTimeout(hoverOpenTimer);
      hoverOpenTimer = null;
    }
  }

  function cancelAgyHoverWait() {
    if (agyHoverWaitTimer) {
      clearTimeout(agyHoverWaitTimer);
      agyHoverWaitTimer = null;
    }
    document.body?.removeAttribute('data-ag-ext-agy-hover-wait');
  }

  function isPointerInsideQuotaBars(clientX, clientY) {
    const ids = [AGY_WRAP_ID, GPT_WRAP_ID, OPC_WRAP_ID];
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let any = false;
    for (let i = 0; i < ids.length; i++) {
      const node = document.getElementById(ids[i]);
      if (!node || !node.isConnected) continue;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      any = true;
      if (r.left < left) left = r.left;
      if (r.top < top) top = r.top;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    if (!any) return false;
    const pad = 6;
    return clientX >= left - pad && clientX <= right + pad && clientY >= top - pad && clientY <= bottom + pad;
  }

  function exitPostDragLock() {
    postDragLocked = false;
    document.body?.removeAttribute('data-ag-ext-post-drag');
    if (postDragCleanupTimer) {
      clearTimeout(postDragCleanupTimer);
      postDragCleanupTimer = null;
    }
    if (postDragMoveListener) {
      window.removeEventListener('pointermove', postDragMoveListener, true);
      postDragMoveListener = null;
    }
  }

  function enterPostDragLock() {
    exitPostDragLock();
    postDragLocked = true;
    document.body?.setAttribute('data-ag-ext-post-drag', '1');
    closeTooltip();
    dismissAgyTooltip();
    postDragCleanupTimer = setTimeout(() => {
      postDragCleanupTimer = null;
      if (postDragLocked) {
        closeTooltip();
        dismissAgyTooltip();
      }
    }, 60);
    postDragMoveListener = (moveEv) => {
      if (!postDragLocked) return;
      if (!isPointerInsideQuotaBars(moveEv.clientX, moveEv.clientY)) {
        exitPostDragLock();
      }
    };
    window.addEventListener('pointermove', postDragMoveListener, true);
  }

  function cancelHoverClose() {
    if (hoverCloseTimer) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
  }

  function scheduleHoverClose() {
    cancelHoverClose();
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = null;
      if (!tooltipPinned) closeTooltip();
    }, 180);
  }

  function closeTooltip() {
    cancelHoverClose();
    if (!tooltipOpen) return;
    tooltipOpen = false;
    tooltipPinned = false;
    tooltipAnchorEl = null;
    addFormOpen = false;
    addFormError = '';
    addFormDraft = null;
    cardActionError = '';
    const tt = document.getElementById(TOOLTIP_ID);
    if (tt) {
      tt.removeAttribute('data-open');
      tt.removeAttribute('data-visible');
    }
    [GPT_WRAP_ID, OPC_WRAP_ID].forEach((id) => {
      const w = document.getElementById(id);
      const b = w?.querySelector('.ag-ext-btn');
      if (b) b.setAttribute('aria-expanded', 'false');
    });
  }

  function positionTooltip(anchorEl) {
    const tt = document.getElementById(TOOLTIP_ID);
    if (!tt || !anchorEl) return;
    const ar = anchorEl.getBoundingClientRect();
    if (ar.width <= 0 || ar.height <= 0) return;

    tt.style.visibility = 'hidden';
    tt.setAttribute('data-open', '1');
    tt.setAttribute('data-visible', '1');
    const tr = tt.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;

    let left = sidebarCompact ? ar.right + 10 : ar.left;
    let top = sidebarCompact ? ar.bottom - tr.height : ar.top - tr.height - 8;
    if (!sidebarCompact && top < 10) {
      top = ar.bottom + 8;
    }

    left = Math.max(10, Math.min(left, vw - tr.width - 10));
    top = Math.max(10, Math.min(top, vh - tr.height - 10));
    tt.style.left = `${Math.round(left)}px`;
    tt.style.top = `${Math.round(top)}px`;
    tt.style.visibility = '';
  }

  function openTooltip(provider, anchorEl, pinned) {
    if (activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) return;
    cancelHoverOpen();
    cancelAgyHoverWait();
    dismissAgyTooltip();
    tooltipProvider = provider === 'opc' ? 'opc' : 'gpt';
    tooltipAnchorEl = anchorEl || tooltipAnchorEl;
    cancelHoverClose();
    tooltipOpen = true;
    tooltipPinned = Boolean(pinned);

    [GPT_WRAP_ID, OPC_WRAP_ID].forEach((id) => {
      const w = document.getElementById(id);
      const b = w?.querySelector('.ag-ext-btn');
      if (b) {
        b.setAttribute('aria-expanded', String(tooltipPinned && w.getAttribute('data-ag-ext-provider') === tooltipProvider));
      }
    });

    renderTooltip();
    positionTooltip(tooltipAnchorEl);
    if (!bridgeOk && !isFetching) {
      void fetchQuota(false);
    }
  }

  function handleTriggerClick(provider, btnEl, ev) {
    if (activeDrag || Date.now() < dragSuppressUntil) {
      ev?.preventDefault();
      ev?.stopPropagation();
      return;
    }
    if (postDragLocked) {
      exitPostDragLock();
    }
    cancelHoverOpen();
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    const { click } = readUpstreamPrefs();
    if (click === 'refresh') {
      if (tooltipOpen && tooltipPinned) closeTooltip();
      void fetchQuota(true);
      return;
    }
    if (click === 'settings') {
      closeTooltip();
      openModelsSettingsTab();
      return;
    }
    if (tooltipOpen && tooltipPinned && tooltipProvider === provider) {
      closeTooltip();
    } else {
      openTooltip(provider, btnEl, true);
    }
  }

  function bindBtnInteraction(btnEl, provider) {
    if (btnEl.__ag_ext_bound) return;
    btnEl.__ag_ext_bound = true;
    btnEl.addEventListener('pointerdown', () => {
      cancelHoverOpen();
    });
    btnEl.addEventListener('click', (ev) => {
      if (ev?.target instanceof Element && ev.target.closest('.ag-ext-compact-ring-btn')) return;
      handleTriggerClick(provider, btnEl, ev);
    });
    btnEl.addEventListener('keydown', (ev) => {
      if (ev?.target instanceof Element && ev.target.closest('.ag-ext-compact-ring-btn')) return;
      if (ev.key === 'Enter' || ev.key === ' ') handleTriggerClick(provider, btnEl, ev);
    });
    btnEl.addEventListener('mouseenter', () => {
      if (activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) return;
      if (tooltipOpen && tooltipPinned && tooltipProvider === provider) {
        cancelHoverClose();
        return;
      }
      cancelHoverOpen();
      hoverOpenTimer = setTimeout(() => {
        hoverOpenTimer = null;
        if (disposed || activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) return;
        try {
          if (!btnEl.matches(':hover')) return;
        } catch (e) {}
        const { style, click } = readUpstreamPrefs();
        if (click === 'refresh' || click === 'settings' || style === 'compact' || click === 'popover') {
          openTooltip(provider, btnEl, false);
        }
      }, HOVER_OPEN_DELAY_MS);
    });
    btnEl.addEventListener('mouseleave', () => {
      cancelHoverOpen();
      if (!tooltipPinned) scheduleHoverClose();
    });
  }

  function syncCompactRowGeometry(btn) {
    let iconSize = 16;
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    if (!settingsBtn || typeof window.getComputedStyle !== 'function') return iconSize;
    try {
      const cs = window.getComputedStyle(settingsBtn);
      const sRect = settingsBtn.getBoundingClientRect();
      const iconEl = settingsBtn.querySelector('svg');
      const iconRect = iconEl ? iconEl.getBoundingClientRect() : null;
      const textEl =
        Array.from(settingsBtn.querySelectorAll('span')).find((el) => (el.textContent || '').trim().length > 0) ||
        settingsBtn;
      const tcs = window.getComputedStyle(textEl);

      if (sRect && sRect.height >= 22 && sRect.height <= 44) {
        btn.style.height = `${Math.round(sRect.height)}px`;
      }
      if (cs.paddingLeft) btn.style.paddingLeft = cs.paddingLeft;
      if (cs.paddingRight) btn.style.paddingRight = cs.paddingRight;
      if (cs.borderRadius) btn.style.borderRadius = cs.borderRadius;
      if (tcs.fontSize) {
        const basePx = parseFloat(tcs.fontSize);
        btn.style.fontSize = Number.isFinite(basePx)
          ? `${Math.max(12, Math.min(14, Math.round(basePx - 1)))}px`
          : tcs.fontSize;
      }
      if (tcs.fontWeight) btn.style.fontWeight = tcs.fontWeight;
      btn.style.color = '';

      if (iconRect && iconRect.width >= 12 && iconRect.width <= 22) {
        iconSize = Math.max(15, Math.min(18, Math.round(iconRect.width)));
      }
      const textRect = textEl && textEl !== settingsBtn ? textEl.getBoundingClientRect() : null;
      if (iconRect && textRect && textRect.left > iconRect.right) {
        btn.style.gap = `${Math.max(4, Math.min(16, Math.round(textRect.left - iconRect.right)))}px`;
      } else if (cs.columnGap || cs.gap) {
        btn.style.gap = cs.columnGap || cs.gap;
      }
    } catch (e) {}
    return iconSize;
  }

  function resetBtnInlineStyle(btn) {
    if (!btn?.style) return;
    btn.style.height = '';
    btn.style.paddingLeft = '';
    btn.style.paddingRight = '';
    btn.style.gap = '';
    btn.style.borderRadius = '';
    btn.style.fontSize = '';
    btn.style.fontWeight = '';
    btn.style.color = '';
  }

  function getOrderedWrapperElements() {
    return {
      agy: document.getElementById(AGY_WRAP_ID),
      gpt: document.getElementById(GPT_WRAP_ID),
      opc: document.getElementById(OPC_WRAP_ID)
    };
  }

  function applySlotOrders(parent) {
    const map = getOrderedWrapperElements();
    for (let i = 0; i < orderPrefs.length; i++) {
      const key = orderPrefs[i];
      const el = map[key];
      if (el && (!parent || el.parentElement === parent)) {
        el.setAttribute('data-ag-ext-slot', String(i));
      }
    }
  }

  function createDragGhost(key, el, origRect) {
    document.getElementById(GHOST_ID)?.remove();
    const ghost = el.cloneNode(true);
    ghost.id = GHOST_ID;
    ghost.className = key === 'agy' ? 'ag-ext-drag-ghost' : `${el.className} ag-ext-drag-ghost`;
    ghost.setAttribute('data-ag-ext-ghost-key', key);
    ghost.removeAttribute('data-ag-ext-slot');
    ghost.removeAttribute('data-ag-ext-dragging-placeholder');
    ghost.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));

    // Preserve computed visual shell for AGY clone (whose ID was stripped)
    if (key === 'agy' && el.firstElementChild && ghost.firstElementChild) {
      try {
        const cs = window.getComputedStyle(el.firstElementChild);
        const gb = ghost.firstElementChild;
        [
          'display',
          'flexDirection',
          'alignItems',
          'gap',
          'height',
          'minHeight',
          'paddingTop',
          'paddingRight',
          'paddingBottom',
          'paddingLeft',
          'borderRadius',
          'fontSize',
          'fontWeight',
          'lineHeight',
          'fontVariantNumeric',
          'color',
          'boxSizing'
        ].forEach((prop) => {
          if (cs[prop]) gb.style[prop] = cs[prop];
        });
        gb.style.width = '100%';
        gb.style.border = cs.border || '0';
        gb.style.background = 'transparent';
      } catch (e) {}
    }

    ghost.style.width = `${Math.round(origRect.width)}px`;
    ghost.style.left = `${Math.round(origRect.left)}px`;
    ghost.style.top = `${Math.round(origRect.top)}px`;
    ghost.style.transform = 'translateX(0px) scale(1.02)';
    document.body?.appendChild(ghost);
    return ghost;
  }

  function onItemPointerDown(key, el, ev) {
    if (ev.button !== 0) return;
    if (ev.target instanceof Element && ev.target.closest('.ag-qb-compact-ring-btn, .ag-ext-compact-ring-btn')) return;

    pointerPressedInBar = true;
    cancelHoverOpen();
    cancelAgyHoverWait();

    const startX = ev.clientX;
    const startY = ev.clientY;
    const origRect = el.getBoundingClientRect();
    const grabOffsetY = ev.clientY - origRect.top;
    let dragging = false;
    let ghost = null;

    const cleanupDrag = (wasDragging) => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      activeDragCleanup = null;
      activeDrag = null;
      pointerPressedInBar = false;
      document.body?.removeAttribute('data-ag-ext-dragging');
      if (wasDragging && ghost && ghost.isConnected) {
        const dropRect = el.getBoundingClientRect();
        ghost.style.transition = 'top 120ms ease, transform 120ms ease, opacity 120ms ease';
        ghost.style.top = `${Math.round(dropRect.top)}px`;
        ghost.style.transform = 'translateX(0px) scale(1)';
        ghost.style.opacity = '0.96';
        const gRef = ghost;
        setTimeout(() => {
          gRef.remove();
          el.removeAttribute('data-ag-ext-dragging-placeholder');
        }, 125);
      } else {
        ghost?.remove();
        el.removeAttribute('data-ag-ext-dragging-placeholder');
      }
      if (wasDragging) {
        enterPostDragLock();
        dragSuppressUntil = Date.now() + 320;
        const swallowClick = (clickEv) => {
          const t = clickEv?.target;
          const barIds = [GPT_WRAP_ID, OPC_WRAP_ID, AGY_WRAP_ID];
          const inBars = barIds.some((id) => {
            const w = document.getElementById(id);
            return w && t && typeof w.contains === 'function' && w.contains(t);
          });
          if (!inBars) return;
          clickEv.preventDefault();
          clickEv.stopPropagation();
        };
        document.addEventListener('click', swallowClick, true);
        setTimeout(() => document.removeEventListener('click', swallowClick, true), 320);
      }
    };
    activeDragCleanup = () => cleanupDrag(false);

    const onMove = (moveEv) => {
      const dy = moveEv.clientY - startY;
      const dx = moveEv.clientX - startX;
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        activeDrag = { key };
        cancelHoverOpen();
        cancelAgyHoverWait();
        document.body?.setAttribute('data-ag-ext-dragging', '1');
        closeTooltip();
        dismissAgyTooltip();
        ghost = createDragGhost(key, el, origRect);
        el.setAttribute('data-ag-ext-dragging-placeholder', '1');
      }

      moveEv.preventDefault();
      if (document.getElementById('ag-quota-tooltip')?.getAttribute('data-open') === '1') {
        dismissAgyTooltip();
      }
      const ghostTop = moveEv.clientY - grabOffsetY;
      const clampedDx = Math.max(-10, Math.min(10, dx * 0.25));
      if (ghost) {
        ghost.style.top = `${Math.round(ghostTop)}px`;
        ghost.style.transform = `translateX(${Math.round(clampedDx)}px) scale(1.02)`;
      }

      const ghostCenterY = ghostTop + origRect.height / 2;
      const map = getOrderedWrapperElements();
      const items = orderPrefs
        .map((k) => ({ key: k, node: map[k] }))
        .filter((it) => it.node && it.node.isConnected);

      const others = items
        .filter((it) => it.key !== key)
        .map((it) => {
          const r = it.node.getBoundingClientRect();
          return { key: it.key, mid: r.top + r.height / 2 };
        });

      const nextList = [];
      let inserted = false;
      for (let i = 0; i < others.length; i++) {
        if (!inserted && ghostCenterY < others[i].mid) {
          nextList.push(key);
          inserted = true;
        }
        nextList.push(others[i].key);
      }
      if (!inserted) nextList.push(key);

      const normalized = normalizeOrder(nextList);
      if (normalized.join(',') !== orderPrefs.join(',')) {
        orderPrefs = normalized;
        applySlotOrders(el.parentElement);
      }
    };

    const onUp = () => {
      if (dragging) writeOrderPrefs(orderPrefs);
      cleanupDrag(dragging);
    };

    const onCancel = () => {
      cleanupDrag(dragging);
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  }

  function bindDragHandlers(el, key) {
    if (!el || boundDragEls.has(el)) return;
    boundDragEls.add(el);
    const handler = (ev) => onItemPointerDown(key, el, ev);
    el.addEventListener('pointerdown', handler);
    dragCleanups.push(() => el.removeEventListener('pointerdown', handler));
  }

  function bindAgyHoverGuard(agyWrap) {
    if (!agyWrap || boundAgyEls.has(agyWrap)) return;
    boundAgyEls.add(agyWrap);
    const onEnter = () => {
      if (activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) {
        dismissAgyTooltip();
        return;
      }
      const agyBtn = document.getElementById('ag-sidebar-quota-btn');
      if (agyBtn?.getAttribute('aria-expanded') === 'true') return;
      cancelAgyHoverWait();
      document.body?.setAttribute('data-ag-ext-agy-hover-wait', '1');
      agyHoverWaitTimer = setTimeout(() => {
        agyHoverWaitTimer = null;
        if (!disposed && !activeDrag && !pointerPressedInBar && !postDragLocked) {
          document.body?.removeAttribute('data-ag-ext-agy-hover-wait');
        }
      }, HOVER_OPEN_DELAY_MS);
    };
    const onLeave = () => {
      cancelAgyHoverWait();
    };
    const onPointerDown = () => {
      cancelHoverOpen();
      cancelAgyHoverWait();
    };
    const onClick = () => {
      if (activeDrag || Date.now() < dragSuppressUntil) return;
      cancelAgyHoverWait();
      if (postDragLocked) exitPostDragLock();
    };
    agyWrap.addEventListener('mouseenter', onEnter);
    agyWrap.addEventListener('mouseleave', onLeave);
    agyWrap.addEventListener('pointerdown', onPointerDown);
    agyWrap.addEventListener('click', onClick, true);
    dragCleanups.push(() => {
      agyWrap.removeEventListener('mouseenter', onEnter);
      agyWrap.removeEventListener('mouseleave', onLeave);
      agyWrap.removeEventListener('pointerdown', onPointerDown);
      agyWrap.removeEventListener('click', onClick, true);
    });
  }

  function ensureMountWrappers() {
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    const mountTarget = resolveSidebarMountTarget(settingsBtn);
    if (!mountTarget) {
      document.getElementById(GPT_WRAP_ID)?.remove();
      document.getElementById(OPC_WRAP_ID)?.remove();
      return null;
    }
    const { parent, anchor } = mountTarget;
    if (parent !== observedSidebarEl) {
      if (sidebarResizeObserver) {
        try { sidebarResizeObserver.disconnect(); } catch (e) {}
      }
      observedSidebarEl = parent;
      const w = parent.getBoundingClientRect().width;
      sidebarCompact = w > 0 && w < COMPACT_WIDTH_PX;
      if (typeof ResizeObserver !== 'undefined') {
        sidebarResizeObserver = new ResizeObserver((entries) => {
          const width = entries?.[0]?.contentRect?.width;
          if (typeof width === 'number' && width > 0) {
            const nextCompact = width < COMPACT_WIDTH_PX;
            if (nextCompact !== sidebarCompact) {
              sidebarCompact = nextCompact;
              renderAllRows();
            }
          }
        });
        sidebarResizeObserver.observe(parent);
      }
    }

    anchor.setAttribute('data-ag-ext-qb-settings-anchor', '1');
    try {
      if (!parent.hasAttribute('data-ag-ext-qb-flex')) {
        const pcs = window.getComputedStyle(parent);
        if (pcs.display !== 'flex' && pcs.display !== 'inline-flex') {
          parent.setAttribute('data-ag-ext-qb-flex', '1');
        }
      }
    } catch (e) {}

    // Always insert GPT and OPC in DOM BEFORE #ag-sidebar-quota-wrap (or anchor),
    // keeping QUOTA_BAR_PRO's `agyWrap.nextElementSibling === anchor` guard 100% satisfied.
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    const insertBeforeNode = agyWrap && agyWrap.parentElement === parent ? agyWrap : anchor;

    const ensureOne = (id, provider) => {
      let wrap = document.getElementById(id);
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = id;
        wrap.className = 'ag-ext-wrap';
        wrap.setAttribute('data-ag-ext-quota-ui', '1');
        wrap.setAttribute('data-ag-ext-provider', provider);
      }
      const targetNext =
        provider === 'gpt'
          ? (document.getElementById(OPC_WRAP_ID)?.parentElement === parent ? document.getElementById(OPC_WRAP_ID) : insertBeforeNode)
          : insertBeforeNode;
      if (wrap.parentElement !== parent || wrap.nextElementSibling !== targetNext) {
        parent.insertBefore(wrap, targetNext);
      }
      if (sidebarCompact) wrap.setAttribute('data-compact', '1');
      else wrap.removeAttribute('data-compact');

      let btn = wrap.firstElementChild;
      if (!btn || !btn.classList.contains('ag-ext-btn')) {
        wrap.replaceChildren();
        btn = document.createElement('div');
        btn.className = 'ag-ext-btn';
        btn.setAttribute('role', 'button');
        btn.setAttribute('tabindex', '0');
        btn.setAttribute('aria-expanded', 'false');
        wrap.appendChild(btn);
      }
      bindBtnInteraction(btn, provider);
      bindDragHandlers(wrap, provider);
      return { wrap, btn };
    };

    const gptRefs = ensureOne(GPT_WRAP_ID, 'gpt');
    const opcRefs = ensureOne(OPC_WRAP_ID, 'opc');
    if (agyWrap) {
      bindDragHandlers(agyWrap, 'agy');
      bindAgyHoverGuard(agyWrap);
    }
    applySlotOrders(parent);

    return { gpt: gptRefs, opc: opcRefs, parent };
  }

  function renderOneSidebarRow(refs, data, prefs, isZh, nowMs) {
    const { wrap, btn } = refs;
    const stylePref = prefs.style;
    const upstreamSkin = prefs.upstreamSkin;
    const effectiveFade = upstreamSkin && prefs.cardFade;

    wrap.setAttribute('data-style-mode', stylePref);
    wrap.setAttribute('data-ui-skin', upstreamSkin ? 'upstream' : 'local');
    wrap.setAttribute('data-card-fade', effectiveFade ? '1' : '0');
    btn.setAttribute('data-style', stylePref);
    if (isFetching) btn.setAttribute('data-loading', '1');
    else btn.removeAttribute('data-loading');

    const rcSummary = data.provider === 'gpt' ? getActiveCardsSummary() : null;
    const upcomingTempReset =
      data.provider === 'gpt' ? getLiveUpcomingReset('gpt', nowMs) : null;
    const aria = `${data.code} · 5h ${formatCompactPct(data.rem5h)} · 7d ${formatCompactPct(data.rem7d)}`;
    btn.setAttribute('aria-label', aria);
    if (sidebarCompact) btn.setAttribute('title', aria);
    else btn.removeAttribute('title');

    btn.replaceChildren();

    if (sidebarCompact) {
      resetBtnInlineStyle(btn);
      btn.appendChild(buildRingSvg(data.rem5h, data.rem7d, 16, stylePref === 'compact'));
      return;
    }

    if (stylePref === 'compact') {
      const iconSize = syncCompactRowGeometry(btn);
      const ringBtn = document.createElement('button');
      ringBtn.type = 'button';
      ringBtn.className = isFetching ? 'ag-ext-compact-ring-btn ag-ext-spinning' : 'ag-ext-compact-ring-btn';
      const tip = isZh ? `点击刷新 ${data.code} 配额` : `Click to refresh ${data.code}`;
      ringBtn.setAttribute('aria-label', tip);
      ringBtn.title = tip;
      ringBtn.style.width = `${iconSize}px`;
      ringBtn.style.height = `${iconSize}px`;
      ringBtn.appendChild(buildRingSvg(data.rem5h, data.rem7d, iconSize, true));
      ringBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void fetchQuota(true);
      });

      const textSpan = document.createElement('span');
      textSpan.className = 'ag-ext-compact-text';
      const segs = [
        { k: '5h', pct: data.rem5h },
        { k: '7d', pct: data.rem7d }
      ];
      segs.forEach((item, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'ag-ext-compact-sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '·';
          textSpan.appendChild(sep);
        }
        const seg = document.createElement('span');
        seg.className = 'ag-ext-compact-seg';
        const kEl = document.createElement('span');
        kEl.className = 'ag-ext-compact-k';
        kEl.textContent = item.k;
        const vEl = document.createElement('span');
        vEl.className = 'ag-ext-compact-val';
        vEl.setAttribute('data-level', levelOfRemaining(item.pct));
        vEl.textContent = formatCompactPct(item.pct);
        seg.appendChild(kEl);
        seg.appendChild(vEl);
        textSpan.appendChild(seg);
      });

      const tag = document.createElement('span');
      tag.className = 'ag-ext-provider-tag';
      if (upcomingTempReset) {
        tag.appendChild(buildTempResetPill(upcomingTempReset, isZh, 'gpt', nowMs));
      }
      if (rcSummary && rcSummary.count > 0) {
        const dot = document.createElement('span');
        dot.className = 'ag-ext-rc-mini-dot';
        dot.setAttribute('data-urgency', rcSummary.worstUrgency);
        dot.textContent = `↺${rcSummary.count}`;
        tag.appendChild(dot);
      }
      const codeEl = document.createElement('span');
      codeEl.className = 'ag-ext-code-label';
      codeEl.textContent = data.code;
      tag.appendChild(codeEl);

      btn.appendChild(ringBtn);
      btn.appendChild(textSpan);
      btn.appendChild(tag);
      return;
    }

    resetBtnInlineStyle(btn);

    const cardHead = document.createElement('div');
    cardHead.className = 'ag-ext-card-head';
    const nameEl = document.createElement('span');
    nameEl.textContent = data.code;
    cardHead.appendChild(nameEl);
    if (upcomingTempReset) {
      cardHead.appendChild(buildTempResetPill(upcomingTempReset, isZh, 'gpt', nowMs));
    }
    if (rcSummary && rcSummary.count > 0) {
      const dot = document.createElement('span');
      dot.className = 'ag-ext-rc-mini-dot';
      dot.setAttribute('data-urgency', rcSummary.worstUrgency);
      dot.textContent = isZh ? `重置卡 ${rcSummary.count}` : `Cards ${rcSummary.count}`;
      cardHead.appendChild(dot);
    }
    btn.appendChild(cardHead);

    const appendResetLine = () => {
      const cdW = formatCompactCountdown(data.reset7dAt, nowMs, isZh);
      const cd5 = formatCompactCountdown(data.reset5hAt, nowMs, isZh);
      const showBoth = prefs.reset5h || (typeof data.rem5h === 'number' && data.rem5h <= 25);
      const parts = [];
      if (cdW) {
        parts.push({
          text: isZh ? `周限额 ${cdW}后重置` : `Weekly resets in ${cdW}`,
          level: levelOfRemaining(data.rem7d) === 'ok' ? 'muted' : levelOfRemaining(data.rem7d)
        });
      }
      if (showBoth && cd5) {
        parts.push({
          text: isZh ? `5h限额 ${cd5}后重置` : `5h resets in ${cd5}`,
          level: levelOfRemaining(data.rem5h) === 'ok' ? 'muted' : levelOfRemaining(data.rem5h)
        });
      }
      if (parts.length === 0) return;

      const sub = document.createElement('div');
      sub.className = 'ag-ext-sub-reset';
      parts.forEach((p, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'ag-ext-sub-sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '|';
          sub.appendChild(sep);
        }
        const s = document.createElement('span');
        s.setAttribute('data-level', p.level);
        s.textContent = p.text;
        sub.appendChild(s);
      });
      btn.appendChild(sub);
    };

    if (stylePref === 'ring') {
      const pair = document.createElement('div');
      pair.className = 'ag-ext-ring-pair';
      [
        { label: isZh ? '周限额' : 'Weekly', pct: data.rem7d },
        { label: isZh ? '5h限额' : '5h', pct: data.rem5h }
      ].forEach((m) => {
        const cell = document.createElement('div');
        cell.className = 'ag-ext-ring-cell';
        cell.appendChild(buildRingSvg(m.pct, null, 22, false));
        const meta = document.createElement('div');
        meta.className = 'ag-ext-ring-cell-meta';
        const k = document.createElement('span');
        k.className = 'ag-ext-ring-k';
        k.textContent = m.label;
        const v = document.createElement('span');
        v.className = 'ag-ext-pct-text';
        v.setAttribute('data-level', levelOfRemaining(m.pct));
        v.textContent = formatCompactPct(m.pct);
        meta.appendChild(k);
        meta.appendChild(v);
        cell.appendChild(meta);
        pair.appendChild(cell);
      });
      btn.appendChild(pair);
      appendResetLine();
      return;
    }

    // Bar style (1:1 parity with Figure 2)
    [
      { label: isZh ? '周限额' : 'Weekly', pct: data.rem7d },
      { label: isZh ? '5h限额' : '5h', pct: data.rem5h }
    ].forEach((m) => {
      const row = document.createElement('div');
      row.className = 'ag-ext-row';
      const lbl = document.createElement('span');
      lbl.className = 'ag-ext-label';
      lbl.textContent = m.label;
      const track = document.createElement('div');
      track.className = 'ag-ext-track';
      const fill = document.createElement('div');
      fill.className = 'ag-ext-fill';
      fill.setAttribute('data-level', levelOfRemaining(m.pct));
      fill.style.width = `${typeof m.pct === 'number' ? Math.max(0, Math.min(100, m.pct)) : 0}%`;
      track.appendChild(fill);
      const pctSpan = document.createElement('span');
      pctSpan.className = 'ag-ext-pct';
      pctSpan.setAttribute('data-level', levelOfRemaining(m.pct));
      pctSpan.textContent = formatCompactPct(m.pct);
      row.appendChild(lbl);
      row.appendChild(track);
      row.appendChild(pctSpan);
      btn.appendChild(row);
    });
    appendResetLine();
  }

  function renderAllRows() {
    const refs = ensureMountWrappers();
    if (!refs) return;
    const isZh = isZhLang();
    const prefs = readUpstreamPrefs();
    const nowMs = Date.now();
    renderOneSidebarRow(refs.gpt, getProviderData('gpt'), prefs, isZh, nowMs);
    renderOneSidebarRow(refs.opc, getProviderData('opc'), prefs, isZh, nowMs);
    syncAgyTempResetPill(isZh, nowMs, prefs.style);
  }

  function buildDetailBarRow(label, remPct, resetIso, isZh, nowMs) {
    const row = document.createElement('div');
    row.className = 'ag-ext-detail-row';

    const top = document.createElement('div');
    top.className = 'ag-ext-detail-top';
    const kEl = document.createElement('span');
    kEl.className = 'ag-ext-detail-k';
    kEl.textContent = label;
    const vEl = document.createElement('span');
    vEl.className = 'ag-ext-detail-v';
    vEl.setAttribute('data-level', levelOfRemaining(remPct));
    vEl.textContent = `${isZh ? '剩余' : 'Left'} ${formatPctOneDecimal(remPct)}`;
    top.appendChild(kEl);
    top.appendChild(vEl);
    row.appendChild(top);

    const track = document.createElement('div');
    track.className = 'ag-ext-detail-track';
    const fill = document.createElement('div');
    fill.className = 'ag-ext-fill';
    fill.setAttribute('data-level', levelOfRemaining(remPct));
    fill.style.width = `${typeof remPct === 'number' ? Math.max(0, Math.min(100, remPct)) : 0}%`;
    track.appendChild(fill);
    row.appendChild(track);

    if (resetIso) {
      const cd = formatResetCountdown(resetIso, nowMs, isZh);
      const dt = formatClockTime(resetIso);
      const rst = document.createElement('div');
      rst.className = 'ag-ext-detail-reset';
      rst.textContent = isZh ? `${cd}后重置 (${dt})` : `Resets in ${cd} (${dt})`;
      row.appendChild(rst);
    }
    return row;
  }

  function defaultExpiryLocalInput() {
    const d = new Date(Date.now() + 7 * 86400_000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T12:00`;
  }

  function formatStaleNotice(staleAtIso, liveError, nowMs, isZh) {
    const errText = liveError || 'offline';
    const ms = staleAtIso ? Date.parse(staleAtIso) : NaN;
    if (!Number.isFinite(ms)) {
      return isZh
        ? `实时刷新失败 (${errText})，当前显示缓存数据`
        : `Live refresh failed (${errText}), showing cached data`;
    }
    const diffMin = Math.max(0, Math.floor((nowMs - ms) / 60000));
    const ageStr =
      diffMin < 1
        ? isZh ? '1分钟内' : '<1m ago'
        : diffMin < 60
          ? isZh ? `${diffMin}分钟前` : `${diffMin}m ago`
          : isZh ? `${Math.floor(diffMin / 60)}小时前` : `${Math.floor(diffMin / 60)}h ago`;
    return isZh
      ? `实时刷新失败 (${errText})，显示 ${ageStr}缓存`
      : `Live refresh failed (${errText}), showing cached data (${ageStr})`;
  }

  function renderGptPopoverBody(poolList, isZh, nowMs) {
    const upcomingTempReset = getLiveUpcomingReset('gpt', nowMs);
    if (upcomingTempReset) {
      poolList.appendChild(
        buildTempResetCard(
          upcomingTempReset,
          isZh,
          isZh ? '⚡ 官方临时重置预告' : '⚡ Upcoming Official Reset',
          'gpt',
        ),
      );
    }

    const g = quotaData?.gpt || {};
    const quotaCard = document.createElement('div');
    quotaCard.className = 'ag-ext-pool-card';

    const head = document.createElement('div');
    head.className = 'ag-ext-pool-head';
    head.textContent = 'Codex';
    quotaCard.appendChild(head);

    if (!g.ok) {
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? '暂无 Codex 会话配额数据' : 'No Codex session quota data';
      quotaCard.appendChild(empty);
    } else {
      quotaCard.appendChild(buildDetailBarRow(isZh ? '每周限额' : 'Weekly', g.rem7d, g.reset7dAt, isZh, nowMs));
      quotaCard.appendChild(buildDetailBarRow(isZh ? '5小时窗口' : '5h Window', g.rem5h, g.reset5hAt, isZh, nowMs));
      if (g.stale && g.liveError) {
        const staleNote = document.createElement('div');
        staleNote.className = 'ag-ext-stale-note';
        staleNote.textContent = formatStaleNotice(g.staleAt, g.liveError, nowMs, isZh);
        quotaCard.appendChild(staleNote);
      }
    }
    poolList.appendChild(quotaCard);

    const rcCard = document.createElement('div');
    rcCard.className = 'ag-ext-pool-card';

    const rcHead = document.createElement('div');
    rcHead.className = 'ag-ext-pool-head';
    const rcTitle = document.createElement('span');
    rcTitle.textContent = isZh ? '重置卡' : 'Reset Cards';
    rcHead.appendChild(rcTitle);

    const rcControls = document.createElement('div');
    rcControls.className = 'ag-ext-rc-actions';

    const allCards = recomputeCardsLive(quotaData?.resetCards, nowMs);
    const activeCards = allCards.filter((c) => c.status === 'active' && !c.expired);
    const inactiveCards = allCards.filter((c) => c.status !== 'active' || c.expired);

    if (inactiveCards.length > 0) {
      const histBtn = document.createElement('button');
      histBtn.type = 'button';
      histBtn.className = 'ag-ext-btn-xs';
      histBtn.textContent = showInactiveCards ? (isZh ? '收起历史' : 'Hide') : `${isZh ? '历史' : 'Past'} (${inactiveCards.length})`;
      histBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        showInactiveCards = !showInactiveCards;
        renderTooltip();
      });
      rcControls.appendChild(histBtn);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'ag-ext-btn-xs';
    addBtn.setAttribute('data-primary', '1');
    addBtn.textContent = addFormOpen ? (isZh ? '收起' : 'Close') : isZh ? '+ 添加重置卡' : '+ Add Card';
    addBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      addFormOpen = !addFormOpen;
      addFormError = '';
      if (!addFormOpen) addFormDraft = null;
      renderTooltip();
    });
    rcControls.appendChild(addBtn);
    rcHead.appendChild(rcControls);
    rcCard.appendChild(rcHead);

    if (cardActionError) {
      const actErrEl = document.createElement('div');
      actErrEl.className = 'ag-ext-rc-error';
      actErrEl.textContent = cardActionError;
      rcCard.appendChild(actErrEl);
    }

    if (addFormOpen) {
      const form = document.createElement('div');
      form.className = 'ag-ext-rc-form';

      const typeSel = document.createElement('select');
      typeSel.className = 'ag-ext-select';
      [
        { val: 'full_reset', text: isZh ? '完全重置（每周 + 5 小时）' : 'Full Reset (Weekly + 5h)' },
        { val: 'window_5h', text: isZh ? '5 小时重置卡' : '5h Window Reset' },
        { val: 'custom', text: isZh ? '自定义重置卡' : 'Custom Reset Card' }
      ].forEach((opt) => {
        const o = document.createElement('option');
        o.value = opt.val;
        o.textContent = opt.text;
        typeSel.appendChild(o);
      });
      if (addFormDraft?.type) typeSel.value = addFormDraft.type;

      const labelInp = document.createElement('input');
      labelInp.type = 'text';
      labelInp.className = 'ag-ext-input';
      labelInp.value =
        addFormDraft && typeof addFormDraft.label === 'string'
          ? addFormDraft.label
          : isZh ? '完全重置（每周 + 5 小时）' : 'Full Reset (Weekly + 5h)';
      labelInp.placeholder = isZh ? '卡片名称' : 'Card label';

      const expInp = document.createElement('input');
      expInp.type = 'datetime-local';
      expInp.className = 'ag-ext-input';
      expInp.value = addFormDraft?.expiresAt || defaultExpiryLocalInput();

      const noteInp = document.createElement('input');
      noteInp.type = 'text';
      noteInp.className = 'ag-ext-input';
      noteInp.value = addFormDraft?.note || '';
      noteInp.placeholder = isZh ? '备注（可选）' : 'Note (optional)';

      const syncDraft = () => {
        addFormDraft = {
          type: typeSel.value,
          label: labelInp.value,
          expiresAt: expInp.value,
          note: noteInp.value,
        };
      };

      typeSel.addEventListener('change', () => {
        const chosen = typeSel.options[typeSel.selectedIndex];
        if (typeSel.value !== 'custom' && chosen) labelInp.value = chosen.textContent || '';
        syncDraft();
      });
      labelInp.addEventListener('input', syncDraft);
      expInp.addEventListener('input', syncDraft);
      noteInp.addEventListener('input', syncDraft);

      form.appendChild(typeSel);
      form.appendChild(labelInp);
      form.appendChild(expInp);
      form.appendChild(noteInp);

      if (addFormError) {
        const errEl = document.createElement('div');
        errEl.className = 'ag-ext-rc-error';
        errEl.textContent = addFormError;
        form.appendChild(errEl);
      }

      const btnRow = document.createElement('div');
      btnRow.className = 'ag-ext-form-row';
      const cancelB = document.createElement('button');
      cancelB.type = 'button';
      cancelB.className = 'ag-ext-btn-xs';
      cancelB.textContent = isZh ? '取消' : 'Cancel';
      cancelB.addEventListener('click', (ev) => {
        ev.stopPropagation();
        addFormOpen = false;
        addFormError = '';
        addFormDraft = null;
        renderTooltip();
      });

      const saveB = document.createElement('button');
      saveB.type = 'button';
      saveB.className = 'ag-ext-btn-xs';
      saveB.setAttribute('data-primary', '1');
      saveB.textContent = isZh ? '保存' : 'Save';
      saveB.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        syncDraft();
        const rawDt = expInp.value;
        const lbl = labelInp.value.trim();
        if (!lbl || !rawDt) {
          addFormError = isZh ? '请填写名称与到期时间' : 'Label and expiry required';
          renderTooltip();
          return;
        }
        const draftSnapshot = addFormDraft ? { ...addFormDraft } : null;
        try {
          addFormOpen = false;
          addFormError = '';
          cardActionError = '';
          await mutateResetCards('POST', '/api/reset-cards', {
            type: typeSel.value,
            label: lbl,
            expiresAt: new Date(rawDt).toISOString(),
            note: noteInp.value.trim()
          });
          addFormDraft = null;
        } catch (err) {
          addFormOpen = true;
          addFormDraft = draftSnapshot;
          addFormError = err?.message || 'Save failed';
          renderTooltip();
        }
      });

      btnRow.appendChild(cancelB);
      btnRow.appendChild(saveB);
      form.appendChild(btnRow);
      rcCard.appendChild(form);
    }

    const displayList = showInactiveCards ? [...activeCards, ...inactiveCards] : activeCards;
    if (displayList.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? '暂无可用重置卡' : 'No active reset cards';
      rcCard.appendChild(empty);
    } else {
      const listEl = document.createElement('div');
      listEl.className = 'ag-ext-rc-list';
      displayList.forEach((c) => {
        const item = document.createElement('div');
        item.className = 'ag-ext-rc-item';
        const top = document.createElement('div');
        top.className = 'ag-ext-rc-top';

        const info = document.createElement('div');
        info.className = 'ag-ext-rc-info';
        const t = document.createElement('div');
        t.className = 'ag-ext-rc-title';
        t.textContent = c.label;
        info.appendChild(t);

        const dtStr = formatClockTime(c.expiresAt);
        const usedDtStr = formatClockTime(c.usedAt || c.expiresAt);
        if (c.status === 'used' || c.expired) {
          const exp = document.createElement('div');
          exp.className = 'ag-ext-rc-expiry';
          exp.setAttribute('data-urgency', c.urgency || 'none');
          exp.textContent =
            c.status === 'used'
              ? isZh ? `已使用 (${usedDtStr})` : `Used (${usedDtStr})`
              : isZh ? `已过期 (${dtStr})` : `Expired (${dtStr})`;
          info.appendChild(exp);
        } else {
          const wrap = document.createElement('div');
          wrap.className = 'ag-ext-rc-expiry-wrap';
          const dateLine = document.createElement('div');
          dateLine.className = 'ag-ext-rc-expiry-date';
          dateLine.textContent = isZh ? `将于 ${dtStr} 到期` : `Expires ${dtStr}`;
          const cdLine = document.createElement('div');
          cdLine.className = 'ag-ext-rc-expiry';
          cdLine.setAttribute('data-urgency', c.urgency || 'none');
          const cd = formatResetCountdown(c.expiresAt, nowMs, isZh);
          cdLine.textContent = isZh ? `剩余 ${cd}` : `${cd} left`;
          wrap.appendChild(dateLine);
          wrap.appendChild(cdLine);
          info.appendChild(wrap);
        }

        const acts = document.createElement('div');
        acts.className = 'ag-ext-rc-actions';
        if (c.status === 'active' && !c.expired) {
          const useB = document.createElement('button');
          useB.type = 'button';
          useB.className = 'ag-ext-btn-xs';
          useB.textContent = isZh ? '标记已用' : 'Mark Used';
          useB.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            cardActionError = '';
            try {
              await mutateResetCards('PATCH', `/api/reset-cards/${encodeURIComponent(c.id)}`, { status: 'used' });
            } catch (err) {
              cardActionError = err?.message || 'Update failed';
              renderTooltip();
            }
          });
          acts.appendChild(useB);
        }
        const delB = document.createElement('button');
        delB.type = 'button';
        delB.className = 'ag-ext-btn-xs';
        delB.textContent = isZh ? '删除' : 'Del';
        delB.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          cardActionError = '';
          try {
            await mutateResetCards('DELETE', `/api/reset-cards/${encodeURIComponent(c.id)}`);
          } catch (err) {
            cardActionError = err?.message || 'Delete failed';
            renderTooltip();
          }
        });
        acts.appendChild(delB);

        top.appendChild(info);
        top.appendChild(acts);
        item.appendChild(top);
        listEl.appendChild(item);
      });
      rcCard.appendChild(listEl);
    }

    poolList.appendChild(rcCard);
  }

  function renderOpcPopoverBody(poolList, isZh, nowMs) {
    const o = quotaData?.opc || {};
    const go = o.go || {};
    const goCard = document.createElement('div');
    goCard.className = 'ag-ext-pool-card';

    const head = document.createElement('div');
    head.className = 'ag-ext-pool-head';
    head.textContent = 'OpenCode Go';
    goCard.appendChild(head);

    if (!go.ok) {
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? `Go 配额暂不可达 (${go.error || 'offline'})` : `Go unavailable (${go.error || 'offline'})`;
      goCard.appendChild(empty);
    } else {
      if (go.rolling) goCard.appendChild(buildDetailBarRow(isZh ? '5小时窗口' : '5h Window', go.rolling.remPct, go.rolling.resetsAt, isZh, nowMs));
      if (go.weekly) goCard.appendChild(buildDetailBarRow(isZh ? '每周限额' : 'Weekly', go.weekly.remPct, go.weekly.resetsAt, isZh, nowMs));
      if (go.monthly) goCard.appendChild(buildDetailBarRow(isZh ? '每月限额' : 'Monthly', go.monthly.remPct, go.monthly.resetsAt, isZh, nowMs));
      if (go.stale && go.liveError) {
        const staleNote = document.createElement('div');
        staleNote.className = 'ag-ext-stale-note';
        staleNote.textContent = formatStaleNotice(go.staleAt, go.liveError, nowMs, isZh);
        goCard.appendChild(staleNote);
      }
    }
    poolList.appendChild(goCard);

    const zen = o.zen || {};
    const zenCard = document.createElement('div');
    zenCard.className = 'ag-ext-pool-card';
    const zHead = document.createElement('div');
    zHead.className = 'ag-ext-pool-head';
    zHead.textContent = 'OpenCode Zen';
    zenCard.appendChild(zHead);

    const grid = document.createElement('div');
    grid.className = 'ag-ext-zen-grid';
    [
      { k: isZh ? '今日 Steps' : 'Today Steps', v: typeof zen.todaySteps === 'number' ? zen.todaySteps.toLocaleString() : '—' },
      { k: isZh ? '今日 Tokens' : 'Today Tokens', v: typeof zen.todayTokens === 'number' ? zen.todayTokens.toLocaleString() : '—' }
    ].forEach((cell) => {
      const el = document.createElement('div');
      el.className = 'ag-ext-zen-cell';
      const k = document.createElement('span');
      k.className = 'ag-ext-detail-k';
      k.textContent = cell.k;
      const v = document.createElement('span');
      v.className = 'ag-ext-detail-v';
      v.textContent = String(cell.v);
      el.appendChild(k);
      el.appendChild(v);
      grid.appendChild(el);
    });
    zenCard.appendChild(grid);
    poolList.appendChild(zenCard);
  }

  function renderTooltip() {
    if (!tooltipOpen) return;
    let tt = document.getElementById(TOOLTIP_ID);
    if (!tt) {
      tt = document.createElement('div');
      tt.id = TOOLTIP_ID;
      tt.setAttribute('role', 'dialog');
      tt.setAttribute('data-ag-ext-quota-ui', '1');
      tt.addEventListener('mouseenter', cancelHoverClose);
      tt.addEventListener('mouseleave', () => {
        if (!tooltipPinned) scheduleHoverClose();
      });
      tt.addEventListener('pointerdown', () => {
        tooltipPinned = true;
        cancelHoverClose();
      });
      tt.addEventListener('focusin', () => {
        tooltipPinned = true;
        cancelHoverClose();
      });
      document.body?.appendChild(tt);
    }
    tt.setAttribute('data-open', '1');
    tt.setAttribute('data-visible', '1');
    tt.replaceChildren();

    const isZh = isZhLang();
    const nowMs = Date.now();

    const head = document.createElement('div');
    head.className = 'ag-ext-tt-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'ag-ext-tt-title-wrap';
    const titleEl = document.createElement('span');
    titleEl.className = 'ag-ext-tt-title';
    titleEl.textContent =
      tooltipProvider === 'gpt'
        ? isZh ? 'GPT 配额' : 'GPT Quotas'
        : tooltipProvider === 'agy'
          ? isZh ? 'AGY 配额' : 'AGY Quotas'
          : isZh ? 'OPC 配额' : 'OPC Quotas';
    titleWrap.appendChild(titleEl);

    const badge = document.createElement('span');
    badge.className = 'ag-ext-tier-badge';
    if (tooltipProvider === 'gpt') {
      const plan = String(quotaData?.gpt?.planType || 'Plus');
      badge.textContent = plan.charAt(0).toUpperCase() + plan.slice(1).toLowerCase();
    } else if (tooltipProvider === 'agy') {
      badge.textContent = 'AGY';
    } else {
      badge.textContent = 'Go';
    }
    titleWrap.appendChild(badge);

    if (tooltipProvider === 'gpt' && quotaData?.gpt?.staleMin !== null && quotaData?.gpt?.staleMin !== undefined) {
      const staleStr = formatStaleLabel(quotaData.gpt.staleMin, isZh);
      if (staleStr) {
        const maskEl = document.createElement('span');
        maskEl.className = 'ag-ext-acct-mask';
        maskEl.textContent = staleStr;
        titleWrap.appendChild(maskEl);
      }
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = isFetching ? 'ag-ext-icon-btn ag-ext-spinning' : 'ag-ext-icon-btn';
    refreshBtn.title = isZh ? '刷新配额' : 'Refresh Quotas';
    refreshBtn.setAttribute('aria-label', refreshBtn.title);
    refreshBtn.appendChild(buildRefreshIconSvg());
    refreshBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void fetchQuota(true);
    });

    head.appendChild(titleWrap);
    head.appendChild(refreshBtn);
    tt.appendChild(head);

    const poolList = document.createElement('div');
    poolList.className = 'ag-ext-pool-list';
    if (tooltipProvider === 'gpt') renderGptPopoverBody(poolList, isZh, nowMs);
    else if (tooltipProvider === 'agy') renderAgyTempResetPopoverBody(poolList, isZh, nowMs);
    else renderOpcPopoverBody(poolList, isZh, nowMs);
    tt.appendChild(poolList);

    const foot = document.createElement('div');
    foot.className = 'ag-ext-tt-foot';
    const footText = document.createElement('span');
    footText.textContent = bridgeOk
      ? formatUpdatedClock(quotaData?.fetchedAt, nowMs, isZh)
      : isZh ? `本地数据桥未连接 (${bridgeError || 'offline'})` : `Bridge offline (${bridgeError || 'offline'})`;
    foot.appendChild(footText);
    tt.appendChild(foot);
    if (tooltipOpen && tooltipAnchorEl) {
      positionTooltip(tooltipAnchorEl);
    }
  }

  function handleWindowResize() {
    if (tooltipOpen && tooltipAnchorEl && !disposed) {
      positionTooltip(tooltipAnchorEl);
    }
  }

  function handleDocumentClick(ev) {
    if (!tooltipOpen) return;
    const t = ev?.target;
    if (!(t instanceof Node)) return;
    const tt = document.getElementById(TOOLTIP_ID);
    const gWrap = document.getElementById(GPT_WRAP_ID);
    const oWrap = document.getElementById(OPC_WRAP_ID);
    const agyPill = document.getElementById(AGY_TEMP_RESET_PILL_ID);
    if (
      (tt && tt.contains(t)) ||
      (gWrap && gWrap.contains(t)) ||
      (oWrap && oWrap.contains(t)) ||
      (agyPill && agyPill.contains(t))
    ) {
      return;
    }
    closeTooltip();
  }

  function handleStorageEvent(ev) {
    if (ev?.key === UPSTREAM_PREFS_KEY) {
      renderAllRows();
      if (tooltipOpen) renderTooltip();
    } else if (ev?.key === ORDER_STORAGE_KEY) {
      orderPrefs = readOrderPrefs();
      applySlotOrders();
    }
  }

  function handleVisibilityOrFocus() {
    if (disposed) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (!bridgeOk || Date.now() - lastSuccessFetchMs >= POLL_INTERVAL_MS) {
      void fetchQuota(false);
    }
  }

  function teardown() {
    disposed = true;
    cancelHoverClose();
    cancelHoverOpen();
    cancelAgyHoverWait();
    clearReconnectTimer();
    exitPostDragLock();
    if (typeof activeDragCleanup === 'function') {
      try { activeDragCleanup(); } catch (e) {}
    }
    pointerPressedInBar = false;
    if (pollTimer) clearInterval(pollTimer);
    if (syncTimer) clearInterval(syncTimer);
    if (sidebarResizeObserver) {
      try { sidebarResizeObserver.disconnect(); } catch (e) {}
    }
    document.removeEventListener('click', handleDocumentClick, true);
    document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    window.removeEventListener('focus', handleVisibilityOrFocus);
    window.removeEventListener('storage', handleStorageEvent);
    window.removeEventListener('resize', handleWindowResize);
    while (dragCleanups.length > 0) {
      try { dragCleanups.pop()(); } catch (e) {}
    }
    document.body?.removeAttribute('data-ag-ext-dragging');
    document.body?.removeAttribute('data-ag-ext-post-drag');
    document.body?.removeAttribute('data-ag-ext-agy-hover-wait');
    document.getElementById(GHOST_ID)?.remove();
    document.querySelectorAll('[data-ag-ext-dragging-placeholder]').forEach((el) => el.removeAttribute('data-ag-ext-dragging-placeholder'));
    document.getElementById(AGY_TEMP_RESET_PILL_ID)?.remove();
    document.getElementById(AGY_WRAP_ID)?.removeAttribute('data-ag-ext-agy-host');
    document.getElementById(AGY_WRAP_ID)?.removeAttribute('data-ag-ext-agy-style');
    document.getElementById(GPT_WRAP_ID)?.remove();
    document.getElementById(OPC_WRAP_ID)?.remove();
    document.getElementById(TOOLTIP_ID)?.remove();
    document.getElementById('ag-ext-quota-wrap')?.remove();
    document.querySelectorAll('[data-ag-ext-quota-pos-row="1"]').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-ext-slot]').forEach((el) => el.removeAttribute('data-ag-ext-slot'));
    document.querySelectorAll('[data-ag-ext-qb-flex]').forEach((el) => el.removeAttribute('data-ag-ext-qb-flex'));
    document.querySelectorAll('[data-ag-ext-qb-pos]').forEach((el) => el.removeAttribute('data-ag-ext-qb-pos'));
    document.querySelectorAll('[data-ag-ext-qb-settings-anchor]').forEach((el) => el.removeAttribute('data-ag-ext-qb-settings-anchor'));
  }

  window.__ag_teardown_external_quota_fn = teardown;
  if (ctx && typeof ctx.onCleanup === 'function') {
    ctx.onCleanup(teardown);
  }

  document.addEventListener('click', handleDocumentClick, true);
  document.addEventListener('visibilitychange', handleVisibilityOrFocus);
  window.addEventListener('focus', handleVisibilityOrFocus);
  window.addEventListener('storage', handleStorageEvent);
  window.addEventListener('resize', handleWindowResize);

  // Clean up any leftover legacy Settings row from v1.0.0
  document.querySelectorAll('[data-ag-ext-quota-pos-row="1"]').forEach((el) => el.remove());

  renderAllRows();
  void fetchQuota(false);

  pollTimer = setInterval(() => {
    if (!disposed) void fetchQuota(false);
  }, POLL_INTERVAL_MS);

  syncTimer = setInterval(() => {
    if (disposed) return;
    if (activeDrag || postDragLocked) {
      if (tooltipOpen) closeTooltip();
      if (document.getElementById('ag-quota-tooltip')?.getAttribute('data-open') === '1') {
        dismissAgyTooltip();
      }
    }
    const up = readUpstreamPrefs();
    const lang = getCurrentLang();
    const gWrap = document.getElementById(GPT_WRAP_ID);
    const oWrap = document.getElementById(OPC_WRAP_ID);
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    const agyTooltipOpen = document.getElementById('ag-quota-tooltip')?.getAttribute('data-open') === '1';
    if (agyTooltipOpen && tooltipOpen) closeTooltip();

    const nowMs = Date.now();
    const isZh = lang === 'zh-CN';
    const gptUp = getLiveUpcomingReset('gpt', nowMs);
    const agyUp = getLiveUpcomingReset('agy', nowMs);
    const upSig = `${gptUp ? `${gptUp.id}:${tempResetShortLabel(gptUp, isZh, nowMs)}` : ''}|${agyUp ? `${agyUp.id}:${tempResetShortLabel(agyUp, isZh, nowMs)}` : ''}`;
    const sig = `${up.style}|${up.click}|${up.reset5h}|${up.upstreamSkin}|${up.cardFade}|${lang}|${upSig}`;
    if (
      sig !== lastStateSig ||
      !gWrap ||
      !gWrap.isConnected ||
      !oWrap ||
      !oWrap.isConnected ||
      (agyWrap && !agyWrap.hasAttribute('data-ag-ext-slot'))
    ) {
      lastStateSig = sig;
      renderAllRows();
      if (tooltipOpen) renderTooltip();
    }
    document.querySelectorAll('[data-ag-ext-quota-pos-row="1"]').forEach((el) => el.remove());
  }, 450);
})(typeof ctx !== 'undefined' ? ctx : undefined);
/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */
