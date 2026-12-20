import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const UI_DIR = path.join(REPO_ROOT, 'sidecar', 'ui');
const BUILTIN_SNAPSHOT_PATH = path.join(REPO_ROOT, 'sidecar', 'lib', 'builtin-snapshot.json');

function readBuiltinSnapshot() {
  return JSON.parse(fs.readFileSync(BUILTIN_SNAPSHOT_PATH, 'utf8'));
}

function readUi() {
  return {
    html: fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8'),
    css: fs.readFileSync(path.join(UI_DIR, 'hub.css'), 'utf8'),
    js: fs.readFileSync(path.join(UI_DIR, 'hub.js'), 'utf8'),
  };
}

test('Task Package D UI assets: 3-tab pricing drawer, read-only DeepSeek pills, relocated active filters and no ignored-records UI', () => {
  const { html, css, js } = readUi();

  // Entry buttons for pricing drawer + DeepSeek pill (single diag entry; Token tab carries no duplicate billing controls)
  for (const marker of [
    'id="qh-diag-curr-sw"',
    'id="qh-diag-fx-pill"',
    'id="qh-diag-ds-pill"',
    'id="qh-diag-pricing-btn"',
    'id="qh-ta-quota-toggle"',
    'id="qh-ta-quota-section"',
    'id="qh-ta-refresh"',
    '模型单价',
  ]) {
    assert.ok(html.includes(marker), `index.html must include ${marker}`);
  }
  for (const removed of [
    'id="qh-ta-curr-sw"',
    'id="qh-ta-fx-pill"',
    'id="qh-ta-ds-pill"',
    'id="qh-ta-pricing-btn"',
  ]) {
    assert.equal(html.includes(removed), false, `index.html must remove duplicate Token control ${removed}`);
  }

  // Pricing drawer: symmetrical 3 tabs + cards/breadcrumb/table containers
  for (const marker of [
    'id="qh-pricing-backdrop"',
    'id="qh-pricing-drawer"',
    'role="dialog"',
    'aria-modal="true"',
    '官方 API 模型单价',
    'id="qh-pricing-curr-sw"',
    'id="qh-pricing-fx-pill"',
    'id="qh-pricing-refresh"',
    'id="qh-pricing-close"',
    'id="qh-pricing-status"',
    'id="qh-pricing-tabs"',
    'data-pricing-tab="favorites"',
    'data-pricing-tab="subscriptions"',
    'data-pricing-tab="all"',
    '常用模型',
    '我的订阅',
    '全部模型',
    'id="qh-pricing-search"',
    'placeholder="搜索模型名称、ID 或厂商…"',
    'id="qh-pricing-breadcrumb"',
    'id="qh-pricing-cards"',
    'id="qh-pricing-table-wrap"',
    'id="qh-pricing-unit"',
    '每百万 Token（USD）',
    'id="qh-pricing-tbody"',
  ]) {
    assert.ok(html.includes(marker), `index.html pricing drawer missing ${marker}`);
  }
  for (const removed of ['qh-pricing-view-sw', 'data-pricing-view', '在用模型', '全部已收录模型']) {
    assert.equal(html.includes(removed), false, `index.html should not contain old view switch marker ${removed}`);
  }

  // Ignored-records UI completely removed
  for (const gone of ['qh-diag-ignored-bar', 'qh-diag-ignored-toggle', 'qh-diag-ignored-list']) {
    assert.equal(html.includes(gone), false, `index.html must no longer contain ${gone}`);
  }

  // Active filters moved into .ta-topbar right after .ta-controls-row (1:1 chuanban-token-analytics),
  // and the legacy .ta-sub-toolbar / permanent #qh-ta-day-detail bar are removed.
  const topbarIdx = html.indexOf('class="ta-topbar"');
  const trendCardIdx = html.indexOf('class="qh-card ta-trend-card"');
  const breakdownIdx = html.indexOf('class="qh-card ta-breakdown-card"');
  const controlsIdx = html.indexOf('class="ta-controls-row"');
  const activeFiltersIdx = html.indexOf('id="qh-ta-active-filters"');
  assert.ok(topbarIdx > 0 && controlsIdx > topbarIdx, 'ta-topbar and ta-controls-row must exist');
  assert.ok(
    activeFiltersIdx > controlsIdx && activeFiltersIdx < trendCardIdx,
    'active filters must live inside .ta-topbar right after .ta-controls-row',
  );
  const breakdownChunk = html.slice(breakdownIdx);
  assert.equal(breakdownChunk.includes('qh-ta-active-filters'), false, 'active filters must not stay inside breakdown card');
  assert.equal(html.includes('ta-sub-toolbar'), false, 'index.html must drop the redundant .ta-sub-toolbar wrapper');
  assert.equal(html.includes('qh-ta-day-detail'), false, 'index.html must drop the permanent #qh-ta-day-detail bar');
  assert.equal(html.includes('qh-ta-cursor-tip'), false, 'legacy .ta-cursor-tip must be replaced by shared #qh-cursor-tip');

  // JS wiring & labels
  for (const marker of [
    '/api/hub/pricing',
    'force=1',
    'qh-diag-currency-v1',
    'qh-pricing-favorites-v1',
    "'gemini-4-neon'",
    "'gpt-6.3-astra'",
    "'deepseek-v4.1-flash'",
    'matchPricingSearch',
    'data-fav-id',
    'id="qh-pricing-back-btn"',
    "window.addEventListener('storage'",
    'data-pricing-tab',
    'data-pricing-fav-toggle',
    'data-pricing-platform',
    'data-pricing-provider',
    'data-pricing-back',
    'BUILTIN_BRAND_LOGOS',
    'brandLogosState',
    'qh_brand_logos_v1',
    'isSafeBrandSvg',
    'renderBrandLogoMarkup',
    'hydrateStaticBrandLogos',
    'platformBaseKey',
    'platformBaseDisplayName',
    'platformSubPoolTag',
    'qh-pricing-logo-svg',
    '← 返回订阅平台',
    '← 返回模型原厂',
    '该模型原厂下暂无已收录模型',
    '家模型原厂 · 实时同步自 models.dev',
    'DeepSeek 闲时 5 折',
    'DeepSeek 忙时',
    '非忙时时段',
    '忙时时段',
    '周末闲时',
    '法定节假日（',
    '周末调休补班（忙时）',
    '周末调休补班（闲时）',
    '忙时：工作日 09-12 / 14-18（北京时间，含法定调休补班）；其余时段及周末/节假日为闲时 5 折',
    '闲时 5 折',
    '忙时',
    '闲时 ${offStr}',
    '当前 DeepSeek 闲时 5 折',
    '当前 DeepSeek 忙时',
    '中国节假日',
    'models.dev',
    '内置基线',
    'rateSummary',
    'pricingPeriod',
    'longContextApplied',
    'longContextRate',
    '>272k',
    '每 1M',
    'Escape',
    'fmtUnitPrice',
    'fmtMoney',
    'syncCurrencyControls',
    'renderPricingDrawer',
    'buildRateSummaryTag',
    'taRenderActiveFilters',
    'qh-ta-filter-hint',
  ]) {
    assert.ok(js.includes(marker), `hub.js missing ${marker}`);
  }
  for (const gone of [
    '/api/hub/ignored-records',
    'ignored-records',
    'ignoredRecords',
    'data-ignore-req',
    'data-restore-ignored',
    'qh-diag-ignored-toggle',
    'refreshAfterIgnoredChange',
    '错峰',
    '高峰',
  ]) {
    assert.equal(js.includes(gone), false, `hub.js must not contain ${gone}`);
  }
  assert.equal(
    /getElementById\(['"]qh-(?:diag|ta)-ds-pill['"]\)\?\.addEventListener\(\s*['"]click['"]/.test(js),
    false,
    'DeepSeek pills must not open the pricing drawer',
  );
  assert.equal(
    js.includes("'qh-diag-pricing-btn', 'qh-ta-pricing-btn', 'qh-diag-ds-pill'"),
    false,
    'DeepSeek pills must not be registered as pricing drawer entry points',
  );
  for (const dead of ['qh-ta-ds-pill', 'qh-ta-curr-sw', 'qh-ta-fx-pill', 'qh-ta-pricing-btn', 'data-ta-cur']) {
    assert.equal(js.includes(dead), false, `hub.js must not retain dead Token control reference ${dead}`);
  }
  assert.equal(js.includes('OPC · Zen 等效参考'), false, 'OPC Zen card must use 官方 API 等效价值 label');
  assert.equal(js.includes('免费层'), false, 'hub.js must avoid 免费层 per GLOSSARY.md');
  assert.equal(
    (js.match(/fmtUsdExact\(/g) || []).length,
    0,
    'monetary displays must use shared currency formatter, not fmtUsdExact',
  );

  // CSS classes
  for (const selector of [
    '.qh-ds-pill',
    '.qh-ds-pill.is-offpeak',
    '.qh-ds-pill.is-peak',
    '.qh-pricing-backdrop',
    '.qh-pricing-drawer',
    '.qh-pricing-ds-banner',
    '.qh-pricing-tier-row',
    '.qh-pricing-badge',
    '.qh-pricing-empty',
    '.qh-pricing-breadcrumb',
    '.qh-pricing-cards',
    '.qh-pricing-sub-card',
    '.qh-pricing-provider-card',
    '.qh-pricing-logo',
    '.qh-pricing-star-btn',
    '.qh-pricing-date-tag',
    '.qh-pricing-back-btn',
    '.ta-filters-bar',
    '.qh-cursor-tip',
    '.qh-tt-title',
    '.qh-tt-formula',
    '.qh-tt-desc',
    '.qh-tt-row',
    '.ta-kpi-help-dot',
    '.diag-price-pill',
    '.diag-price-pill--tier',
    '.ta-tier-tag',
    '.qh-brand-img',
    '.ta-topbar-actions',
  ]) {
    assert.ok(css.includes(selector), `hub.css missing ${selector}`);
  }
  for (const gone of ['.diag-ignore-btn', '.diag-ignored-bar', '.diag-ignored-toggle', '.diag-ignored-list', '.ta-sub-toolbar', '.ta-rate-tag', '.ta-cursor-tip', '.qh-tok-hm-detail']) {
    assert.equal(css.includes(gone), false, `hub.css must not contain legacy selector ${gone}`);
  }
  const dsPillBlock = (css.match(/\.qh-ds-pill\s*\{[^}]*\}/) || [''])[0];
  assert.ok(dsPillBlock.length > 0, 'qh-ds-pill CSS block must exist');
  assert.equal(/cursor:\s*pointer/.test(dsPillBlock), false, '.qh-ds-pill must not have cursor: pointer');
  assert.equal(css.includes('.qh-ds-pill:hover'), false, '.qh-ds-pill must not have button-like hover affordance');
});

test('fmtUnitPrice keeps sub-cent DeepSeek cache rates precise in USD and CNY', () => {
  const { js } = readUi();
  const fnMatch = js.match(/function fmtUnitPrice\([\s\S]*?\n  \}\n/);
  assert.ok(fnMatch, 'could not extract fmtUnitPrice from hub.js');

  const context = {};
  vm.runInNewContext(`${fnMatch[0]}\nthis.fmtUnitPrice = fmtUnitPrice;`, context);
  const fmt = context.fmtUnitPrice;
  assert.equal(typeof fmt, 'function');

  // Sub-cent cache rates never round to 0.00 / 0.01
  assert.equal(fmt(0.003, 'USD', 7.25), '$0.003');
  assert.equal(fmt(0.006, 'USD', 7.25), '$0.006');
  assert.equal(fmt(0.011, 'USD', 7.25), '$0.011');
  assert.equal(fmt(0.0004, 'USD', 7.25), '$0.0004');
  assert.notEqual(fmt(0.003, 'USD', 7.25), '$0.00');
  assert.notEqual(fmt(0.003, 'USD', 7.25), '$0.01');
  assert.equal(fmt(0.003, 'CNY', 6.71), '¥0.020');
  assert.equal(fmt(0.006, 'CNY', 6.71), '¥0.040');
  assert.equal(fmt(0.003 * 6.71, 'USD', 7.25), '$0.020');

  // Two decimals for >= 0.1
  assert.equal(fmt(0.15, 'USD', 7.25), '$0.15');
  assert.equal(fmt(8, 'USD', 7.25), '$8.00');
  assert.equal(fmt(16, 'CNY', 6.71), '¥107.36');
  assert.equal(fmt(0, 'USD', 7.25), '$0');
});

test('node --check sidecar/ui/hub.js passes', () => {
  const result = spawnSync(process.execPath, ['--check', path.join(UI_DIR, 'hub.js')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || 'syntax check failed');
});

function makeFakeHubEnv({
  html,
  pricingPayload,
  diagPayload,
  tokensPayload,
  initialStorage = {},
  resetMonitorPayload = null,
}) {
  const elementsById = new Map();
  const docListeners = new Map();
  const windowListeners = new Map();
  const intervals = [];
  const resizeObservers = [];
  const scrollToCalls = [];
  const localStorageMap = new Map(Object.entries(initialStorage));

  function makeEl(id = '', dataset = {}) {
    const attrs = new Map();
    const listeners = new Map();
    const classSet = new Set();
    const el = {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      value: '',
      checked: false,
      title: '',
      dataset: { ...dataset },
      style: {},
      className: '',
      classList: {
        add: (...c) => c.forEach((x) => classSet.add(x)),
        remove: (...c) => c.forEach((x) => classSet.delete(x)),
        toggle: (c, force) =>
          force === undefined
            ? classSet.has(c)
              ? classSet.delete(c)
              : classSet.add(c)
            : force
              ? classSet.add(c)
              : classSet.delete(c),
        contains: (c) => classSet.has(c),
      },
      children: [],
      set innerHTML(v) {
        this._innerHTML = String(v || '');
      },
      get innerHTML() {
        return this._innerHTML;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatch(t, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of [...(listeners.get(t) || [])]) fn(event);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      closest(sel) {
        for (const part of String(sel || '').split(',')) {
          const m = part.trim().match(/^\[data-([a-z-]+)\]$/);
          if (!m) continue;
          const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (Object.prototype.hasOwnProperty.call(el.dataset, key)) return el;
        }
        return null;
      },
      reset() {},
      scrollIntoView() {},
      focus() {},
    };
    return el;
  }

  for (const m of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const el = makeEl(m[1]);
    if (/\shidden(?=[\s>])/.test(m[0])) el.hidden = true;
    elementsById.set(m[1], el);
  }

  const panelDiag = makeEl('p-diag', { panel: 'quota:diag-native' });
  const panelTokens = makeEl('p-tokens', { panel: 'tokens:native' });
  const panelReset = makeEl('p-reset', { panel: 'reset:main' });
  const panels = [panelDiag, panelTokens, panelReset];

  const currencyButtons = [
    makeEl('', { diagCur: 'USD' }),
    makeEl('', { diagCur: 'CNY' }),
    makeEl('', { pricingCur: 'USD' }),
    makeEl('', { pricingCur: 'CNY' }),
  ];
  const pricingTabButtons = [
    makeEl('', { pricingTab: 'favorites' }),
    makeEl('', { pricingTab: 'subscriptions' }),
    makeEl('', { pricingTab: 'all' }),
  ];
  const tabButtons = [
    makeEl('', { tab: 'quota' }),
    makeEl('', { tab: 'tokens' }),
    makeEl('', { tab: 'reset' }),
  ];
  const primaryTabsEl = elementsById.get('qh-primary-tabs');
  primaryTabsEl.querySelectorAll = (sel) => (sel === '[data-tab]' ? tabButtons : []);
  const subTabButtons = {
    quota: ['all', 'agy-diag', 'gpt', 'opc'].map((subtab) => makeEl('', { subtab })),
    tokens: ['all', 'agy-token', 'gpt', 'opc'].map((subtab) => makeEl('', { subtab })),
    reset: ['codex', 'antigravity'].map((subtab) => makeEl('', { subtab })),
  };
  for (const [groupKey, btns] of Object.entries(subTabButtons)) {
    elementsById.get(`qh-subtabs-${groupKey}`).querySelectorAll = (sel) =>
      sel === '[data-subtab]' ? btns : [];
  }

  const brandLogoEls = [];
  for (const m of html.matchAll(/<span\b[^>]*\bdata-brand-logo="([^"]+)"[^>]*>/g)) {
    const el = makeEl('', { brandLogo: m[1] });
    brandLogoEls.push(el);
    elementsById.set(`brand-logo-${brandLogoEls.length}`, el);
  }

  function docQuerySelectorAll(sel) {
    if (sel === '.qh-panel') return panels;
    if (sel === '[data-diag-cur]') return currencyButtons.filter((b) => b.dataset.diagCur !== undefined);
    if (sel === '[data-pricing-cur]') return currencyButtons.filter((b) => b.dataset.pricingCur !== undefined);
    if (sel === '[data-pricing-tab]') return pricingTabButtons;
    if (sel === '[data-brand-logo]') return brandLogoEls;
    return [];
  }

  function docQuerySelector(sel) {
    if (sel === '[data-panel="quota:diag-native"]') return panelDiag;
    if (sel === '[data-panel="tokens:native"]') return panelTokens;
    if (sel === '[data-panel="reset:main"]') return panelReset;
    return null;
  }

  const documentObj = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    activeElement: null,
    visibilityState: 'visible',
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: docQuerySelector,
    querySelectorAll: docQuerySelectorAll,
    createElement: (tag) => makeEl(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const windowObj = {
    location: { search: '', pathname: '/global' },
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: (t, fn) => {
      if (!windowListeners.has(t)) windowListeners.set(t, []);
      windowListeners.get(t).push(fn);
    },
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => localStorageMap.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    scrollTo: (...args) => {
      scrollToCalls.push(args);
    },
  };

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      resizeObservers.push(this);
    }
    observe(target) {
      this.targets.push(target);
    }
    unobserve() {}
    disconnect() {}
  }

  function jsonResponse(obj) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(obj),
    };
  }

  const fetchCalls = [];
  const context = {
    window: windowObj,
    document: documentObj,
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Date,
    URLSearchParams,
    AbortController,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval: () => {},
    fetch: async (url) => {
      const s = String(url);
      fetchCalls.push(s);
      if (s.includes('/api/health')) return jsonResponse({ ok: true, version: '1.0.0' });
      if (s.includes('/api/hub/pricing')) return jsonResponse(pricingPayload);
      if (s.includes('/api/hub/tokens')) return jsonResponse(tokensPayload);
      if (s.includes('/api/hub/diag')) return jsonResponse(diagPayload);
      if (s.includes('/api/reset-monitor')) {
        const payload =
          typeof resetMonitorPayload === 'function' ? resetMonitorPayload(s) : resetMonitorPayload;
        if (payload) return jsonResponse(payload);
      }
      return jsonResponse({ ok: true, quotaCards: [], summary: {}, items: [] });
    },
  };

  return {
    context,
    documentObj,
    docListeners,
    windowListeners,
    elementsById,
    localStorageMap,
    currencyButtons,
    pricingTabButtons,
    tabButtons,
    subTabButtons,
    brandLogoEls,
    primaryTabsEl,
    resizeObservers,
    scrollToCalls,
    fetchCalls,
  };
}

function samplePricingPayload() {
  const base = (extra) => ({
    approx: false,
    source: 'baseline',
    supportsOffPeak: false,
    peakRate: null,
    offPeakRate: null,
    longContextThreshold: null,
    longContextRate: null,
    ...extra,
  });
  const agyModels = [
    base({ id: 'gemini-4-carbon', canonicalId: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', provider: 'google', platform: 'AGY', releaseDate: '2026-11-12', in: 4, cache: 0.2, cacheWrite: 4, out: 20 }),
    base({ id: 'gemini-4-neon', canonicalId: 'gemini-4-neon', displayName: 'Gemini 4 Neon (High)', provider: 'google', platform: 'AGY', releaseDate: '2026-12-01', in: 3, cache: 0.15, cacheWrite: 3, out: 15 }),
    base({ id: 'claude-opus-5-5', canonicalId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5 (High)', provider: 'anthropic', platform: 'AGY', releaseDate: '2026-11-05', in: 4, cache: 0.2, cacheWrite: 5, out: 20 }),
    base({ id: 'gemini-4-argon', canonicalId: 'gemini-4-argon', displayName: 'Orchestrator (Argon)', provider: 'google', platform: 'AGY', releaseDate: '2026-11-12', in: 4, cache: 0.2, cacheWrite: 4, out: 20 }),
  ];
  const gptModels = [
    base({ id: 'gpt-6.3-astra', canonicalId: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'openai', platform: 'GPT', releaseDate: '2026-11-18', in: 8, cache: 0.4, cacheWrite: 10, out: 40, longContextThreshold: 272000, longContextRate: { in: 16, cache: 0.8, cacheWrite: 20, out: 60 } }),
    base({ id: 'gpt-6.2-sol', canonicalId: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'openai', platform: 'GPT', releaseDate: '2026-10-20', in: 2, cache: 0.1, cacheWrite: 2.5, out: 10 }),
    base({ id: 'gpt-5-codex', canonicalId: 'gpt-5-codex', displayName: 'GPT-5 Codex', provider: 'openai', platform: 'GPT', releaseDate: '2026-12-05', in: 1.25, cache: 0.125, cacheWrite: 0.125, out: 10 }),
  ];
  const opcModels = [
    { id: 'minimax-m3', canonicalId: 'minimax-m3', displayName: 'MiniMax M3', provider: 'minimax', platform: 'OPC', releaseDate: '2026-07-15', in: 0.3, cache: 0.03, cacheWrite: 0.3, out: 1.2, supportsOffPeak: false, peakRate: null, offPeakRate: null, longContextThreshold: null, longContextRate: null, approx: false, source: 'baseline' },
    { id: 'deepseek-v4.1-flash', canonicalId: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash', provider: 'deepseek', platform: 'OPC', releaseDate: '2026-11-25', in: 0.15, cache: 0.003, cacheWrite: 0.15, out: 0.6, supportsOffPeak: true, peakRate: { in: 0.3, cache: 0.006, out: 1.2 }, offPeakRate: { in: 0.15, cache: 0.003, out: 0.6 }, longContextThreshold: null, longContextRate: null, approx: false, source: 'baseline' },
    { id: 'deepseek-v4-flash', canonicalId: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash', provider: 'deepseek', platform: 'OPC', releaseDate: '2026-09-15', in: 0.15, cache: 0.003, cacheWrite: 0.15, out: 0.6, supportsOffPeak: true, peakRate: { in: 0.3, cache: 0.006, out: 1.2 }, offPeakRate: { in: 0.15, cache: 0.003, out: 0.6 }, longContextThreshold: null, longContextRate: null, approx: false, source: 'baseline' },
    base({ id: 'gpt-6-luna', canonicalId: 'gpt-6-luna', displayName: 'GPT-6 Luna', provider: 'openai', platform: 'OPC', releaseDate: '2026-08-15', in: 0.1, cache: 0.01, cacheWrite: 0.125, out: 0.5 }),
  ];
  const deepseekModels = [
    { id: 'deepseek-v3', canonicalId: 'deepseek-v3', displayName: 'DeepSeek V3', provider: 'deepseek', platform: 'DeepSeek', releaseDate: '2025-03-24', in: 0.27, cache: 0.07, cacheWrite: 0.27, out: 1.1, supportsOffPeak: true, peakRate: { in: 0.27, cache: 0.07, out: 1.1 }, offPeakRate: { in: 0.135, cache: 0.035, out: 0.55 }, longContextThreshold: null, longContextRate: null, approx: false, source: 'baseline' },
    ...opcModels.filter((m) => m.provider === 'deepseek'),
  ];
  // Intentionally unsorted to prove the drawer sorts newest-first itself.
  const allModels = [
    ...deepseekModels,
    ...gptModels,
    ...agyModels,
    opcModels.find((m) => m.id === 'minimax-m3'),
  ];
  return {
    ok: true,
    syncedAt: '2026-12-17T02:00:00.000Z',
    source: 'models.dev',
    stale: false,
    holidaySyncedAt: '2026-12-17T02:00:00.000Z',
    holidayYears: ['2026', '2027'],
    deepseekStatus: {
      offPeak: true,
      period: 'off_peak',
      reason: 'off_peak_hour',
      holidayName: null,
      nextTransitionAt: '2026-12-17T01:00:00.000Z',
    },
    fx: { rate: 6.71, mode: 'live', stale: false },
    activeModels: [],
    allModels,
    subscriptions: {
      AGY: { id: 'AGY', name: 'Antigravity', subtitle: 'Google AI Pro', models: agyModels },
      GPT: { id: 'GPT', name: 'Codex', subtitle: 'ChatGPT Plus', models: gptModels },
      OPC: { id: 'OPC', name: 'OpenCode', subtitle: 'OpenCode Go / Zen', models: opcModels },
    },
    providers: [
      { id: 'openai', name: 'OpenAI', count: 5 },
      { id: 'anthropic', name: 'Anthropic', count: 1 },
      { id: 'google', name: 'Google', count: 3 },
      { id: 'deepseek', name: 'DeepSeek', count: 3 },
      { id: 'minimax', name: 'MiniMax (minimax.io)', count: 1 },
      { id: 'xai', name: 'SpaceXSI', count: 0 },
      { id: 'alibaba', name: 'Alibaba', count: 0 },
      { id: 'moonshotai', name: 'Moonshot AI', count: 0 },
      { id: 'zhipuai', name: 'Zhipu AI', count: 0 },
      { id: 'xiaomi', name: 'Xiaomi', count: 0 },
    ],
  };
}

function sampleDiagPayload() {
  return {
    ok: true,
    scope: 'all',
    rangePreset: 'all',
    quotaCards: [],
    summary: {
      totalCalls: 2,
      totalCostUsd: 0.05,
      compactionCalls: 0,
      compactionCostUsd: 0,
      cacheDropCalls: 0,
      cacheDropWasteUsd: 0,
      cacheDropLostTok: 0,
      avgCacheRate: 0.5,
      inTok: 1000,
      cacheRead: 1000,
      outTok: 500,
      compactionTok: 0,
      postCompactionCalls: 0,
      bySource: {},
    },
    facets: { projects: [], models: [] },
    pagination: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
    items: [
      {
        platform: 'opc',
        model: 'deepseek-v4.1-flash',
        reqId: 'msg-rec-1',
        stepIdx: 0,
        ts: 1797470000,
        cid: 'c1',
        title: '测试会话',
        projectName: '测试项目',
        inTok: 1000,
        cacheRead: 1000,
        outTok: 500,
        cacheRate: 0.5,
        deltaSec: 12,
        inCostUsd: 0.0002,
        cacheCostUsd: 0.00001,
        outCostUsd: 0.0004,
        costUsd: 0.00061,
        diagStatus: 'ok',
        kind: 'chat',
        pricingPeriod: 'off_peak',
        offPeak: true,
        offPeakReason: 'off_peak_hour',
        holidayName: null,
        longContextApplied: true,
        longContextThreshold: 272000,
        rate: { in: 0.15, cache: 0.003, out: 0.6 },
      },
      {
        platform: 'opc',
        model: 'deepseek-v4-pro',
        reqId: 'msg-rec-2',
        stepIdx: 1,
        ts: 1797470100,
        cid: 'c2',
        title: '长上下文测试会话',
        projectName: '测试项目',
        inTok: 250000,
        cacheRead: 0,
        outTok: 100,
        cacheRate: 0,
        deltaSec: 12,
        inCostUsd: 0.4,
        cacheCostUsd: 0,
        outCostUsd: 0.0002,
        costUsd: 0.4002,
        diagStatus: 'ok',
        kind: 'chat',
        pricingPeriod: 'peak',
        offPeak: false,
        offPeakReason: 'peak_hour',
        holidayName: null,
        longContextApplied: true,
        longContextThreshold: 200000,
        rate: { in: 0.66, cache: 0.022, out: 1.98 },
      },
    ],
    fx: { rate: 6.71, mode: 'live', stale: false },
  };
}

function sampleTokensPayload() {
  const baseRate = {
    in: 0.15,
    cache: 0.003,
    out: 0.6,
    supportsOffPeak: true,
    peakRate: { in: 0.3, cache: 0.006, out: 1.2 },
    offPeakRate: { in: 0.15, cache: 0.003, out: 0.6 },
    longContextThreshold: null,
    longContextRate: null,
    approx: false,
    source: 'models.dev',
  };
  return {
    ok: true,
    generatedAt: '2026-12-17T02:00:00.000Z',
    view: {
      kpi: {
        weighted: 15,
        total: 15,
        billable: 15,
        calls: 1,
        inputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 5,
        thinkingTokens: 0,
        cacheHitRate: 0,
        activeDays: 1,
        windowDays: 1,
        peakByMetric: null,
        peakDay: null,
        conversations: 1,
        projectCount: 1,
        subagentConversations: 0,
        costUsd: 0.0123,
      },
      daily: [
        {
          date: '2026-12-15',
          dayOfWeek: 2,
          month: 12,
          dayOfMonth: 15,
          inRange: true,
          calls: 1,
          weighted: 15,
          total: 15,
          billable: 15,
          costUsd: 0.0123,
          topProject: '测试项目',
        },
      ],
      pools: [],
      models: [
        {
          model: 'deepseek-v4.1-flash',
          pool: 'OPC · Zen',
          calls: 1,
          input: 10,
          cacheRead: 0,
          output: 5,
          total: 15,
          billable: 15,
          weighted: 15,
          costUsd: 0.0123,
          rateSummary: baseRate,
        },
      ],
      scenarios: [],
      projects: [],
      topConversations: [],
    },
  };
}

function clickDataset(env, containerId, dataset) {
  const btn = env.context.document.createElement('button');
  Object.assign(btn.dataset, dataset);
  env.elementsById.get(containerId).dispatch('click', { target: btn });
}

function setSearch(env, value) {
  const input = env.elementsById.get('qh-pricing-search');
  input.value = value;
  input.dispatch('input', { target: input });
}

function dispatchDocEvent(env, type, ev = {}) {
  for (const fn of env.docListeners.get(type) || []) fn(ev);
}

test('hub.js runtime: read-only DeepSeek pill, 3-tab pricing drill-down, favorites persistence, logos and search', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await new Promise((r) => setTimeout(r, 40));

  // DeepSeek live status pill reflects off-peak with 忙时/闲时 labels and rich tooltip.
  const diagDsPill = env.elementsById.get('qh-diag-ds-pill');
  assert.equal(diagDsPill.textContent, 'DeepSeek 闲时 5 折');
  assert.ok(diagDsPill.className.includes('is-offpeak'));
  assert.ok(diagDsPill.className.includes('diag-badge-tip'));
  assert.ok(diagDsPill.className.includes('qh-ds-tip'));
  assert.equal(diagDsPill.getAttribute('title'), null, 'DeepSeek pill must use themed data-tip popover instead of native title');
  const dsTip = diagDsPill.getAttribute('data-tip') || '';
  assert.ok(dsTip.includes('忙时：工作日 09-12 / 14-18（北京时间，含法定调休补班）'));
  assert.ok(dsTip.includes('原因：非忙时时段'));

  // Clicking the status pill must NOT open the pricing drawer.
  diagDsPill.dispatch('click');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true, 'DeepSeek pill must be read-only');

  // Tab 1 diag rows use 闲时 5 折 / 忙时 badges and no ignore controls.
  const diagTbody = env.elementsById.get('qh-diag-tbody').innerHTML;
  assert.ok(diagTbody.includes('闲时 5 折'));
  assert.ok(diagTbody.includes('>忙时<'));
  assert.ok(diagTbody.includes('>272k'));
  assert.ok(diagTbody.includes('>200k'));
  assert.equal(diagTbody.includes('错峰'), false);
  assert.equal(diagTbody.includes('高峰'), false);
  assert.equal(diagTbody.includes('data-ignore-req'), false);
  assert.ok(diagTbody.includes('单价：入 $0.15 / 缓 $0.003 / 出 $0.60 每 1M'));
  assert.equal(env.elementsById.has('qh-diag-ignored-bar'), false);
  assert.equal(env.elementsById.has('qh-diag-ignored-toggle'), false);

  // Open pricing drawer via the 模型单价 button.
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await new Promise((r) => setTimeout(r, 30));
  const drawer = env.elementsById.get('qh-pricing-drawer');
  const tbody = env.elementsById.get('qh-pricing-tbody');
  const cards = env.elementsById.get('qh-pricing-cards');
  const breadcrumb = env.elementsById.get('qh-pricing-breadcrumb');
  const tableWrap = env.elementsById.get('qh-pricing-table-wrap');
  assert.equal(drawer.hidden, false);
  assert.equal(env.elementsById.get('qh-pricing-unit').textContent, '每百万 Token（USD）');

  // Status banner uses 闲时/忙时 wording.
  const statusHtml = env.elementsById.get('qh-pricing-status').innerHTML;
  assert.ok(statusHtml.includes('models.dev · 同步于'));
  assert.ok(statusHtml.includes('中国节假日 2026–2027 · 已同步'));
  assert.ok(statusHtml.includes('当前 DeepSeek 闲时 5 折'));
  assert.ok(statusHtml.includes('非忙时时段'));
  assert.ok(statusHtml.includes('忙时：工作日 09-12 / 14-18（北京时间，含法定调休补班）；其余时段及周末/节假日为闲时 5 折'));

  // Default tab: 常用模型 with 3 default favorites sorted newest-first.
  for (const tab of env.pricingTabButtons) {
    const active = tab.dataset.pricingTab === 'favorites';
    assert.equal(tab.classList.contains('active'), active);
  }
  assert.equal(cards.hidden, true);
  assert.equal(tableWrap.hidden, false);
  assert.equal(breadcrumb.hidden, true);
  const favBody = tbody.innerHTML;
  assert.ok(favBody.includes('data-fav-id="AGY:gemini-4-neon"'));
  assert.ok(favBody.includes('data-fav-id="GPT:gpt-6.3-astra"'));
  assert.ok(favBody.includes('data-fav-id="OPC:deepseek-v4.1-flash"'));
  assert.ok(favBody.includes('★'), 'favorited rows show a filled star');
  const neonIdx = favBody.indexOf('data-fav-id="AGY:gemini-4-neon"');
  const dsIdx = favBody.indexOf('data-fav-id="OPC:deepseek-v4.1-flash"');
  const astraIdx = favBody.indexOf('data-fav-id="GPT:gpt-6.3-astra"');
  assert.ok(neonIdx < dsIdx && dsIdx < astraIdx, 'favorites must be sorted newest-to-oldest (2026-12-01 > 2026-11-25 > 2026-11-18)');
  assert.ok(favBody.includes('gemini-4-neon · Google'));
  assert.ok(favBody.includes('2026-12-01'));
  assert.ok(favBody.includes('deepseek-v4.1-flash · DeepSeek'));
  assert.ok(favBody.includes('gpt-6.3-astra · OpenAI'));
  assert.equal(favBody.includes('(High)'), false, 'drawer must not show (High) qualifiers');
  assert.equal(favBody.includes('Orchestrator'), false, 'drawer must not show Orchestrator labels');
  assert.ok(favBody.includes('闲时 5 折'));
  assert.ok(favBody.includes('>忙时<'));
  assert.ok(favBody.includes('当前'));
  assert.ok(favBody.includes('$0.003'));
  assert.ok(favBody.includes('$0.006'));
  assert.ok(favBody.includes('>272k'));
  assert.ok(favBody.includes('入 $16.00 / 缓 $0.80 / 出 $60.00'));
  assert.equal(env.elementsById.get('qh-pricing-foot').textContent.includes('共 3 个常用模型'), true);

  // Toggle favorite in 常用模型 -> persists channel-scoped key and removes row immediately.
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'AGY:gemini-4-neon' });
  assert.deepEqual(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')), [
    'GPT:gpt-6.3-astra',
    'OPC:deepseek-v4.1-flash',
  ]);
  assert.equal(tbody.innerHTML.includes('gemini-4-neon'), false);
  assert.equal(env.elementsById.get('qh-pricing-foot').textContent.includes('共 2 个常用模型'), true);
  // Restore default favorite.
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'AGY:gemini-4-neon' });
  assert.equal(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')).length, 3);

  // 我的订阅 tab without platform selected: exactly 3 platform cards, ZERO model rows.
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  assert.equal(tbody.innerHTML, '', 'subscription card grid must render zero model rows');
  assert.equal(cards.hidden, false);
  assert.equal(tableWrap.hidden, true);
  assert.equal(breadcrumb.hidden, true);
  const subCards = cards.innerHTML;
  assert.ok(subCards.includes('data-pricing-platform="AGY"'));
  assert.ok(subCards.includes('data-pricing-platform="GPT"'));
  assert.ok(subCards.includes('data-pricing-platform="OPC"'));
  assert.equal((subCards.match(/data-pricing-platform=/g) || []).length, 3);
  assert.ok(subCards.includes('>Antigravity<'));
  assert.ok(subCards.includes('>Codex<'));
  assert.ok(subCards.includes('>OpenCode<'));
  assert.ok(subCards.includes('Google AI Pro'));
  assert.ok(subCards.includes('ChatGPT Plus'));
  assert.ok(subCards.includes('OpenCode Go / Zen'));
  const snapshot = readBuiltinSnapshot();
  const agyDataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(snapshot.logos.platforms.agy)}`;
  const gptDataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(snapshot.logos.platforms.gpt)}`;
  assert.equal(
    (subCards.match(/<img class="qh-brand-img" alt="" aria-hidden="true"/g) || []).length,
    2,
    'multicolor AGY/Codex platform logos must render as <img> data URIs',
  );
  assert.ok(subCards.includes(`src="${agyDataUri}"`), 'Antigravity card must use official builtin-snapshot arch data URI');
  assert.ok(subCards.includes(`src="${gptDataUri}"`), 'Codex card must use official builtin-snapshot mark data URI');
  assert.equal(
    (subCards.match(/<svg class="qh-brand-svg"/g) || []).length,
    1,
    'monochrome OpenCode platform logo must render inline as .qh-brand-svg',
  );
  assert.ok(subCards.includes('M15.6 6.6H8.4V17.4H15.6V6.6Z'), 'OpenCode card must use official builtin-snapshot vector');
  assert.equal(/https?:\/\//.test(subCards), false, 'platform cards must not reference network resources');

  // Drill into OPC subscription: breadcrumb + all OPC models newest-first + star toggles.
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  assert.equal(cards.hidden, true);
  assert.equal(tableWrap.hidden, false);
  assert.equal(breadcrumb.hidden, false);
  assert.ok(breadcrumb.innerHTML.includes('← 返回订阅平台'));
  assert.ok(breadcrumb.innerHTML.includes('OpenCode'));
  assert.ok(breadcrumb.innerHTML.includes('OpenCode Go / Zen'));
  assert.ok(breadcrumb.innerHTML.includes('4 个模型'));
  const opcBody = tbody.innerHTML;
  assert.ok(opcBody.includes('deepseek-v4.1-flash · DeepSeek'));
  assert.ok(opcBody.includes('minimax-m3 · MiniMax'));
  assert.ok(opcBody.includes('gpt-6-luna · OpenAI'));
  const dscOrder = ['2026-11-25', '2026-09-15', '2026-08-15', '2026-07-15'].map((d) => opcBody.indexOf(d));
  assert.ok(dscOrder.every((idx) => idx >= 0), 'release date tags must be shown in every row');
  for (let i = 1; i < dscOrder.length; i += 1) {
    assert.ok(dscOrder[i - 1] < dscOrder[i], 'OPC models must sort newest-to-oldest');
  }
  assert.ok(
    /data-pricing-fav-toggle="OPC:deepseek-v4\.1-flash"[^>]*>★</.test(opcBody),
    'already-starred model must show filled star in place',
  );
  assert.ok(/data-pricing-fav-toggle="OPC:minimax-m3"[^>]*>☆</.test(opcBody));
  // Toggle an OPC favorite right inside the subscription drill-down.
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'OPC:deepseek-v4.1-flash' });
  assert.deepEqual(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')).sort(), [
    'AGY:gemini-4-neon',
    'GPT:gpt-6.3-astra',
  ]);
  assert.ok(tbody.innerHTML.includes('data-pricing-fav-toggle="OPC:deepseek-v4.1-flash"'));
  assert.ok(/data-pricing-fav-toggle="OPC:deepseek-v4\.1-flash"[^>]*>☆</.test(tbody.innerHTML));
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'OPC:deepseek-v4.1-flash' });
  assert.equal(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')).includes('OPC:deepseek-v4.1-flash'), true);

  // Back to platform cards.
  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'subscriptions' });
  assert.equal(cards.hidden, false);
  assert.equal(tbody.innerHTML, '');
  assert.equal(breadcrumb.hidden, true);

  // Search works while on card grid view, sorted newest-first; clearing restores cards.
  setSearch(env, 'gemini');
  assert.equal(cards.hidden, true);
  assert.equal(tableWrap.hidden, false);
  const gemBody = tbody.innerHTML;
  assert.ok(gemBody.includes('gemini-4-neon'));
  assert.ok(gemBody.includes('gemini-4-carbon'));
  assert.ok(gemBody.includes('gemini-4-argon'));
  assert.equal(gemBody.includes('claude-opus-5-5'), false);
  assert.ok(gemBody.indexOf('2026-12-01') < gemBody.indexOf('2026-11-12'));
  env.elementsById.get('qh-pricing-search-clear').dispatch('click');
  assert.equal(cards.hidden, false);
  assert.equal(tbody.innerHTML, '');

  // 全部模型 tab without provider selected: 10 provider cards with inline SVG logos, ZERO model rows.
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  assert.equal(tbody.innerHTML, '', 'provider card grid must render zero model rows');
  assert.equal(cards.hidden, false);
  assert.equal(tableWrap.hidden, true);
  const providerCards = cards.innerHTML;
  for (const label of [
    'OpenAI',
    'Anthropic',
    'Google',
    'DeepSeek',
    'MiniMax (minimax.io)',
    'SpaceXSI',
    'Alibaba',
    'Moonshot AI',
    'Zhipu AI',
    'Xiaomi',
  ]) {
    assert.ok(providerCards.includes(label), `provider card grid missing ${label}`);
  }
  for (const oldLabel of ['Alibaba / Qwen', 'Moonshot / Kimi', 'Zhipu / GLM', 'Xiaomi / MiMo']) {
    assert.equal(providerCards.includes(oldLabel), false, `provider card grid must not show handmade label ${oldLabel}`);
  }
  assert.equal((providerCards.match(/data-pricing-provider=/g) || []).length, 10);
  assert.equal((providerCards.match(/<svg class="qh-brand-svg"/g) || []).length, 10, 'each provider card needs its own inline SVG logo');
  assert.equal(providerCards.includes('<img'), false, 'monochrome provider logos must stay inline SVG');
  assert.ok(providerCards.includes('viewBox="0 0 40 40"'), 'provider logo must use builtin-snapshot 40x40 viewBox');
  assert.equal(/https?:\/\//.test(providerCards), false);
  assert.ok(
    env.elementsById.get('qh-pricing-foot').textContent.includes('共 10 家模型原厂 · 实时同步自 models.dev'),
    'all-models provider grid footer must use 模型原厂 terminology',
  );

  // Drill into DeepSeek provider: breadcrumb + models newest-to-oldest.
  clickDataset(env, 'qh-pricing-cards', { pricingProvider: 'deepseek' });
  assert.equal(cards.hidden, true);
  assert.equal(tableWrap.hidden, false);
  assert.ok(breadcrumb.innerHTML.includes('← 返回模型原厂'));
  assert.ok(breadcrumb.innerHTML.includes('DeepSeek'));
  assert.ok(breadcrumb.innerHTML.includes('3 个模型'));
  assert.ok(breadcrumb.innerHTML.includes('<svg class="qh-brand-svg"'), 'provider breadcrumb must reuse provider logo');
  const provBody = tbody.innerHTML;
  assert.ok(provBody.includes('deepseek-v4.1-flash · DeepSeek'));
  assert.ok(provBody.includes('deepseek-v3 · DeepSeek'));
  assert.ok(provBody.indexOf('2026-11-25') < provBody.indexOf('2025-03-24'));
  assert.equal(provBody.includes('gpt-6.3-astra'), false);
  assert.equal(provBody.includes('(High)'), false);
  assert.equal(provBody.includes('Orchestrator'), false);

  // Back to provider grid, then search across all models from the card grid.
  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'all' });
  assert.equal(cards.hidden, false);
  assert.equal(tbody.innerHTML, '');
  setSearch(env, 'gpt-6.3');
  assert.equal(cards.hidden, true);
  assert.ok(tbody.innerHTML.includes('gpt-6.3-astra'));
  assert.equal(tbody.innerHTML.includes('deepseek'), false);
  env.elementsById.get('qh-pricing-search-clear').dispatch('click');
  assert.equal(cards.hidden, false);
  assert.equal(tbody.innerHTML, '');

  // Shared currency toggle in drawer syncs diagnostics + drawer + localStorage (Token tab is locked to USD).
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'favorites' });
  const sw = env.elementsById.get('qh-pricing-curr-sw');
  const cnyBtn = env.currencyButtons.find((b) => b.dataset.pricingCur === 'CNY');
  sw.dispatch('click', { target: cnyBtn });
  assert.equal(env.localStorageMap.get('qh-diag-currency-v1'), 'CNY');
  assert.equal(env.elementsById.get('qh-pricing-unit').textContent, '每百万 Token（CNY）');
  const favBodyCny = tbody.innerHTML;
  assert.ok(favBodyCny.includes('¥0.020'), 'CNY cache rate should render ¥0.020');
  assert.equal(env.elementsById.has('qh-ta-curr-sw'), false, 'Token tab must not expose a currency switcher');
  const diagCnyBtn = env.currencyButtons.find((b) => b.dataset.diagCur === 'CNY');
  assert.equal(diagCnyBtn.classList.contains('active'), true);

  // Switch to Tab 2: deduped topbar (实时配额 + refresh) and USD-locked cost/tooltips even while diagnostics is CNY.
  const tokensTabBtn = env.tabButtons.find((b) => b.dataset.tab === 'tokens');
  env.primaryTabsEl.dispatch('click', { target: tokensTabBtn });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(env.elementsById.has('qh-ta-ds-pill'), false, 'Token tab must not render a duplicate DeepSeek pill');
  assert.ok(env.elementsById.get('qh-ta-quota-toggle'), 'Token tab keeps the 实时配额 toggle');
  const taPanel = env.elementsById.get('qh-ta-tab-panel').innerHTML;
  assert.equal(taPanel.includes('ta-rate-tag'), false, 'Tab 2 model rows must not render verbose inline rate tags');
  assert.ok(taPanel.includes('data-tip-kind="ta-model"'), 'Tab 2 model rows expose the unified cursor-tip hook');
  assert.equal(taPanel.includes('错峰'), false);
  assert.equal(taPanel.includes('高峰'), false);
  const taKpiHtml = env.elementsById.get('qh-ta-kpi-grid').innerHTML;
  assert.ok(taKpiHtml.includes('≈ $0.01'), 'Tab 2 KPI cost pill must stay USD ($0.01)');
  assert.equal(taKpiHtml.includes('¥'), false, 'Tab 2 KPI cost pill must never render CNY');

  // Hovering a model row shows official unit price + token breakdown in the shared cursor tooltip (USD).
  const modelHover = env.context.document.createElement('div');
  modelHover.dataset.tipKind = 'ta-model';
  modelHover.dataset.filterModel = 'deepseek-v4.1-flash';
  dispatchDocEvent(env, 'mouseover', { target: modelHover, clientX: 300, clientY: 200 });
  const tipEl = env.elementsById.get('qh-cursor-tip');
  assert.equal(tipEl.hidden, false, 'hovering a model row shows #qh-cursor-tip');
  assert.ok(tipEl.innerHTML.includes('qh-tt-title'), 'model tooltip uses structured .qh-tt-title');
  assert.ok(
    tipEl.innerHTML.includes('官方 API 单价（每 1M Token · USD）'),
    `model tooltip source label must lock USD in ${tipEl.innerHTML}`,
  );
  assert.ok(
    tipEl.innerHTML.includes('闲时 $0.15/$0.003/$0.60 · 忙时 2×'),
    `model tooltip should contain USD rate summary in ${tipEl.innerHTML}`,
  );
  assert.equal(tipEl.innerHTML.includes('¥'), false, 'model tooltip must never render CNY');
  assert.ok(tipEl.innerHTML.includes('新输入'), 'model tooltip includes token breakdown rows');
  dispatchDocEvent(env, 'mouseout', { target: modelHover, relatedTarget: null });
  assert.equal(tipEl.hidden, true, 'mouseout hides #qh-cursor-tip');

  // Hovered heatmap cell tooltip also renders in fixed USD for Token analytics.
  const hmCell = env.context.document.createElement('i');
  hmCell.dataset.hmDate = '2026-12-15';
  dispatchDocEvent(env, 'mouseover', { target: hmCell, clientX: 220, clientY: 180 });
  assert.equal(tipEl.hidden, false, 'heatmap hover shows cursor tip');
  assert.ok(tipEl.innerHTML.includes('2026-12-15') && tipEl.innerHTML.includes('$'), 'day tooltip should render hovered day in USD');
  assert.equal(tipEl.innerHTML.includes('¥'), false, 'day tooltip must never render CNY');
  dispatchDocEvent(env, 'mouseout', { target: hmCell, relatedTarget: null });

  // Refresh catalog (force=1) also reloads loaded diag/tokens views.
  const diagCallsBefore = env.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length;
  const tokensCallsBefore = env.fetchCalls.filter((u) => u.includes('/api/hub/tokens')).length;
  env.elementsById.get('qh-pricing-refresh').dispatch('click');
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(env.fetchCalls.some((u) => u.includes('/api/hub/pricing?force=1')));
  assert.ok(
    env.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length > diagCallsBefore,
    'force pricing refresh should reload loaded diag view',
  );
  assert.ok(
    env.fetchCalls.filter((u) => u.includes('/api/hub/tokens')).length > tokensCallsBefore,
    'force pricing refresh should reload loaded tokens view',
  );
});

test('pricing drawer restores persisted favorites, shows empty state when none, and DeepSeek pill text for peak hours', async () => {
  const { html, js } = readUi();
  const pricingPayload = {
    ok: true,
    deepseekStatus: { offPeak: false, period: 'peak', reason: 'peak_hour', holidayName: null },
    activeModels: [],
    allModels: samplePricingPayload().allModels,
    subscriptions: samplePricingPayload().subscriptions,
    providers: samplePricingPayload().providers,
    fx: { rate: 7.25 },
  };
  const env = makeFakeHubEnv({
    html,
    pricingPayload,
    diagPayload: { ok: true, summary: {}, items: [], quotaCards: [], facets: { models: [], projects: [] } },
    tokensPayload: { ok: true, view: { kpi: {}, daily: [], models: [] } },
    initialStorage: {
      'qh-pricing-favorites-v1': JSON.stringify(['OPC:deepseek-v4.1-flash', 'GPT:gpt-6.3-astra']),
    },
  });
  vm.runInNewContext(js, env.context);
  await new Promise((r) => setTimeout(r, 30));

  // Peak hours show 忙时 everywhere; pill remains read-only.
  const diagPill = env.elementsById.get('qh-diag-ds-pill');
  assert.equal(diagPill.textContent, 'DeepSeek 忙时');
  diagPill.dispatch('click');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true);

  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  const tbody = env.elementsById.get('qh-pricing-tbody');
  // Persisted PLATFORM:canonicalId favorites are kept intact, sorted newest-first.
  assert.deepEqual(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')), [
    'OPC:deepseek-v4.1-flash',
    'GPT:gpt-6.3-astra',
  ]);
  assert.ok(tbody.innerHTML.includes('data-fav-id="OPC:deepseek-v4.1-flash"'));
  assert.ok(tbody.innerHTML.includes('data-fav-id="GPT:gpt-6.3-astra"'));
  assert.equal(tbody.innerHTML.includes('gemini-4-neon'), false);
  assert.ok(tbody.innerHTML.indexOf('2026-11-25') < tbody.innerHTML.indexOf('2026-11-18'));
  const statusHtml = env.elementsById.get('qh-pricing-status').innerHTML;
  assert.ok(statusHtml.includes('当前 DeepSeek 忙时'));
  assert.ok(statusHtml.includes('忙时时段'));

  // Unstar all favorites -> friendly empty state with jump button to 我的订阅.
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'OPC:deepseek-v4.1-flash' });
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'GPT:gpt-6.3-astra' });
  assert.deepEqual(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')), []);
  assert.ok(tbody.innerHTML.includes('data-pricing-goto="subscriptions"'));
  assert.equal(tbody.innerHTML.includes('gemini-4-neon'), false);

  // Jump button switches to 我的订阅 card grid.
  clickDataset(env, 'qh-pricing-tbody', { pricingGoto: 'subscriptions' });
  assert.equal(env.elementsById.get('qh-pricing-cards').hidden, false);
  assert.equal(tbody.innerHTML, '');
  assert.equal(
    (env.elementsById.get('qh-pricing-cards').innerHTML.match(/data-pricing-platform=/g) || []).length,
    3,
  );
});

test('pricing drawer traps focus, restores focus, and refreshes DeepSeek status on visibilitychange', async () => {
  const { html, js } = readUi();
  const pricingPayload = {
    ok: true,
    deepseekStatus: { offPeak: false, period: 'peak', reason: 'peak_hour' },
    activeModels: [],
    allModels: [],
    subscriptions: {},
    providers: [],
    fx: { rate: 7.25 },
  };
  const env = makeFakeHubEnv({
    html,
    pricingPayload,
    diagPayload: { ok: true, summary: {}, items: [], quotaCards: [], facets: { models: [], projects: [] } },
    tokensPayload: { ok: true, view: { kpi: {}, daily: [], models: [] } },
  });
  vm.runInNewContext(js, env.context);
  await new Promise((r) => setTimeout(r, 30));

  // Clicking the DeepSeek pill must not open the drawer.
  env.elementsById.get('qh-diag-ds-pill').dispatch('click');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true);

  const opener = env.elementsById.get('qh-diag-pricing-btn');
  opener.focus = () => {
    env.documentObj.activeElement = opener;
  };
  env.documentObj.activeElement = opener;
  env.elementsById.get('qh-pricing-drawer').querySelectorAll = () => [];
  opener.dispatch('click');
  await new Promise((r) => setTimeout(r, 20));

  const shell = env.elementsById.get('qh-shell');
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, false);
  assert.equal(shell.inert, true);
  assert.equal(shell.getAttribute('inert'), '');
  assert.equal(env.elementsById.get('qh-diag-ds-pill').textContent, 'DeepSeek 忙时');

  // Tab is trapped within the drawer's focusable elements.
  const firstFocusable = env.context.document.createElement('button');
  const lastFocusable = env.context.document.createElement('button');
  firstFocusable.focus = () => {
    env.documentObj.activeElement = firstFocusable;
  };
  lastFocusable.focus = () => {
    env.documentObj.activeElement = lastFocusable;
  };
  env.elementsById.get('qh-pricing-drawer').querySelectorAll = () => [firstFocusable, lastFocusable];
  env.documentObj.activeElement = lastFocusable;
  let prevented = false;
  for (const fn of env.docListeners.get('keydown') || []) {
    fn({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
  }
  assert.equal(prevented, true, 'Tab at the last drawer control must be intercepted');
  assert.equal(env.documentObj.activeElement, firstFocusable, 'Tab should wrap to the first drawer control');

  // Visibility change refreshes pricing status.
  const before = env.fetchCalls.filter((u) => u.includes('/api/hub/pricing')).length;
  env.documentObj.visibilityState = 'visible';
  for (const fn of env.docListeners.get('visibilitychange') || []) fn({});
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(env.fetchCalls.filter((u) => u.includes('/api/hub/pricing')).length > before);

  env.elementsById.get('qh-pricing-close').dispatch('click');
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true);
  assert.equal(shell.inert, false);
  assert.equal(env.documentObj.activeElement, opener, 'focus should restore to the opener control');
});

function waitMs(ms = 30) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeFocusProbe(env, name) {
  const el = env.context.document.createElement('button');
  el._name = name;
  el.focusCalls = 0;
  el.focus = () => {
    el.focusCalls += 1;
    env.documentObj.activeElement = el;
  };
  return el;
}

test('pricing favorites are isolated per subscription channel, 全部模型 hides stars, and re-entry resets drill-down', async () => {
  const { html, js } = readUi();
  const payload = samplePricingPayload();
  const luna = payload.subscriptions.OPC.models.find((m) => m.canonicalId === 'gpt-6-luna');
  assert.ok(luna, 'sample payload should contain gpt-6-luna in OPC');
  payload.subscriptions.GPT.models.push({ ...luna, platform: 'GPT' });
  payload.allModels.push({ ...luna, platform: 'OPC' });

  const env = makeFakeHubEnv({
    html,
    pricingPayload: payload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    initialStorage: {
      // Bare legacy entries migrate transparently to SUBSCRIPTION:canonicalId.
      'qh-pricing-favorites-v1': JSON.stringify(['gemini-4-neon', 'gpt-6.3-astra', 'deepseek-v4.1-flash']),
    },
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  const tbody = env.elementsById.get('qh-pricing-tbody');
  const cards = env.elementsById.get('qh-pricing-cards');

  // Legacy bare keys migrated to scoped channel keys.
  assert.deepEqual(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')), [
    'AGY:gemini-4-neon',
    'GPT:gpt-6.3-astra',
    'OPC:deepseek-v4.1-flash',
  ]);

  // Star gpt-6-luna in OPC -> ONLY OPC:gpt-6-luna is starred, GPT:gpt-6-luna remains unstarred!
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  assert.ok(/data-fav-id="OPC:gpt-6-luna"[^>]*aria-pressed="false"/.test(tbody.innerHTML));
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'OPC:gpt-6-luna' });
  assert.ok(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')).includes('OPC:gpt-6-luna'));
  assert.ok(/data-fav-id="OPC:gpt-6-luna"[^>]*aria-pressed="true"/.test(tbody.innerHTML));

  // Clicking 我的订阅 tab again resets directly to the 3-platform card grid!
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  assert.equal(cards.hidden, false, 're-clicking 我的订阅 must reset to platform card grid');
  assert.equal(tbody.innerHTML, '');

  // Drill into GPT: gpt-6-luna must NOT show a filled star because only OPC:gpt-6-luna was starred!
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'GPT' });
  assert.ok(/data-fav-id="GPT:gpt-6-luna"[^>]*aria-pressed="false"/.test(tbody.innerHTML));

  // Close & reopen drawer -> always returns to the original default 常用模型 tab with drill-down & search cleared.
  env.elementsById.get('qh-pricing-close').dispatch('click');
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(20);
  assert.equal(cards.hidden, true, 'reopening drawer must return to default 常用模型 table, not the last visited tab');
  assert.equal(env.elementsById.get('qh-pricing-table-wrap').hidden, false, 'reopening drawer shows the 常用模型 table');
  assert.equal(env.elementsById.get('qh-pricing-breadcrumb').hidden, true, 'reopening drawer clears subscription drill-down');
  assert.deepEqual(
    env.pricingTabButtons.filter((t) => t.classList.contains('active')).map((t) => t.dataset.pricingTab),
    ['favorites'],
    'reopening drawer must reset pricingState.tab back to favorites',
  );
  assert.ok(tbody.innerHTML.includes('data-fav-id="OPC:gpt-6-luna"'), 'favorites tab is shown after reopen');

  // 全部模型 (pure provider catalog) renders NO subscription star buttons, and re-entry resets to provider cards.
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  clickDataset(env, 'qh-pricing-cards', { pricingProvider: 'openai' });
  assert.equal(tbody.innerHTML.includes('data-pricing-fav-toggle'), false, '全部模型 must not show channel-ambiguous stars');
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'favorites' });
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  assert.equal(cards.hidden, false, 're-entering 全部模型 must always start at provider card grid');
});

test('multi-tab favorites/currency storage sync and latest-read toggles prevent clobbering', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  const tbody = env.elementsById.get('qh-pricing-tbody');
  assert.equal(env.elementsById.get('qh-pricing-foot').textContent.includes('共 3 个常用模型'), true);

  // Another tab writes favorites -> storage event updates the open drawer immediately.
  const favStorageId = 'qh-pricing-favorites-v1';
  const curStorageId = 'qh-diag-currency-v1';
  const remoteFavs = ['GPT:gpt-6.3-astra', 'AGY:gemini-4-argon'];
  env.localStorageMap.set(favStorageId, JSON.stringify(remoteFavs));
  for (const fn of env.windowListeners.get('storage') || []) {
    fn({ key: favStorageId, newValue: JSON.stringify(remoteFavs) });
  }
  assert.ok(tbody.innerHTML.includes('data-fav-id="AGY:gemini-4-argon"'));
  assert.equal(tbody.innerHTML.includes('data-fav-id="AGY:gemini-4-neon"'), false);
  assert.equal(env.elementsById.get('qh-pricing-foot').textContent.includes('共 2 个常用模型'), true);

  // External edit without a storage event: toggle must re-read latest before writing.
  env.localStorageMap.set(favStorageId, JSON.stringify(['AGY:gemini-4-neon']));
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'GPT:gpt-6.3-astra' });
  assert.deepEqual(JSON.parse(env.localStorageMap.get(favStorageId)), [
    'AGY:gemini-4-neon',
    'GPT:gpt-6.3-astra',
  ]);
  assert.ok(tbody.innerHTML.includes('data-fav-id="AGY:gemini-4-neon"'));
  assert.ok(tbody.innerHTML.includes('data-fav-id="GPT:gpt-6.3-astra"'));

  // Currency change in another tab syncs the drawer and shared controls.
  env.localStorageMap.set(curStorageId, 'CNY');
  for (const fn of env.windowListeners.get('storage') || []) {
    fn({ key: curStorageId, newValue: 'CNY' });
  }
  assert.equal(env.elementsById.get('qh-pricing-unit').textContent, '每百万 Token（CNY）');
  assert.equal(env.currencyButtons.find((b) => b.dataset.pricingCur === 'CNY').classList.contains('active'), true);
  assert.equal(env.currencyButtons.find((b) => b.dataset.diagCur === 'CNY').classList.contains('active'), true);
});

test('pricing drawer preserves keyboard focus across drill-down, back, and star toggles', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  const tbody = env.elementsById.get('qh-pricing-tbody');
  const cards = env.elementsById.get('qh-pricing-cards');
  const breadcrumb = env.elementsById.get('qh-pricing-breadcrumb');

  const backProbe = makeFocusProbe(env, 'back');
  breadcrumb.querySelector = (sel) => (sel === '#qh-pricing-back-btn' ? backProbe : null);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  assert.ok(breadcrumb.innerHTML.includes('id="qh-pricing-back-btn"'));
  assert.equal(env.documentObj.activeElement, backProbe, 'drilling into a card focuses the back button');

  const opcCardProbe = makeFocusProbe(env, 'opc-card');
  cards.querySelector = (sel) => (sel === '[data-pricing-platform="OPC"]' ? opcCardProbe : null);
  const backTarget = env.context.document.createElement('button');
  backTarget.dataset.pricingBack = 'subscriptions';
  env.elementsById.get('qh-pricing-breadcrumb').dispatch('click', { target: backTarget });
  assert.equal(env.documentObj.activeElement, opcCardProbe, 'back restores focus to the previously clicked card');

  // Fallback to first card if the previous card cannot be resolved.
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'AGY' });
  assert.equal(env.documentObj.activeElement, backProbe);
  const firstCardProbe = makeFocusProbe(env, 'first-card');
  cards.querySelector = (sel) => (sel === '[data-pricing-platform]' ? firstCardProbe : null);
  env.elementsById.get('qh-pricing-breadcrumb').dispatch('click', { target: backTarget });
  assert.equal(env.documentObj.activeElement, firstCardProbe, 'back falls back to the first card');

  // Star toggle inside subscription drill-down keeps focus on the same model star.
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  const starProbe = makeFocusProbe(env, 'star');
  tbody.querySelector = (sel) => (sel === '[data-fav-id="OPC:deepseek-v4.1-flash"]' ? starProbe : null);
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'OPC:deepseek-v4.1-flash' });
  assert.equal(env.documentObj.activeElement, starProbe, 'star toggle keeps focus on same model star');

  // Unstarring from 常用模型 removes the row: fallback to the next focusable row star.
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'favorites' });
  const fallbackProbe = makeFocusProbe(env, 'fallback-star');
  tbody.querySelector = (sel) => {
    if (sel === '[data-fav-id="AGY:gemini-4-neon"]') return null;
    if (sel === '[data-fav-id]') return fallbackProbe;
    return null;
  };
  clickDataset(env, 'qh-pricing-tbody', { pricingFavToggle: 'AGY:gemini-4-neon' });
  assert.equal(env.documentObj.activeElement, fallbackProbe, 'removed favorite row falls back to next star');
});

test('token breakdown renders filter hint inside #qh-ta-tab-toolbar only on models/projects and active filters live in topbar', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  const tokensTabBtn = env.tabButtons.find((b) => b.dataset.tab === 'tokens');
  env.primaryTabsEl.dispatch('click', { target: tokensTabBtn });
  await waitMs(40);

  const toolbar = env.elementsById.get('qh-ta-tab-toolbar');
  const bar = env.elementsById.get('qh-ta-active-filters');
  assert.equal(toolbar.hidden, false);
  assert.ok(toolbar.innerHTML.includes('data-mgroup="models"') && toolbar.innerHTML.includes('data-mgroup="pools"'));
  assert.ok(toolbar.innerHTML.includes('id="qh-ta-filter-hint"'), 'models toolbar carries the filter hint');
  assert.ok(
    toolbar.innerHTML.includes('点击行可联动筛选 · 悬停查看单价与构成'),
    'models tab hint mentions row filtering and unit-price hover',
  );
  assert.ok(
    toolbar.innerHTML.indexOf('data-mgroup="pools"') < toolbar.innerHTML.indexOf('id="qh-ta-filter-hint"'),
    'filter hint sits on the right side of the 按模型 | 按配额池 segmented control',
  );
  assert.equal(bar.hidden, true);

  const panel = env.documentObj.querySelector('[data-panel="tokens:native"]');
  const modelRow = env.context.document.createElement('div');
  modelRow.dataset.filterModel = 'deepseek-v4.1-flash';
  panel.dispatch('click', { target: modelRow });
  await waitMs(40);
  assert.equal(bar.hidden, false, 'active filter chips should render after clicking a row');
  assert.ok(bar.innerHTML.includes('模型：deepseek-v4.1-flash'));

  for (const [tab, hintVisible, hintText] of [
    ['scenarios', false, ''],
    ['projects', true, '点击行可联动筛选'],
    ['conversations', false, ''],
  ]) {
    const tabTarget = env.context.document.createElement('button');
    tabTarget.dataset.tatab = tab;
    panel.dispatch('click', { target: tabTarget });
    assert.equal(toolbar.innerHTML.includes('id="qh-ta-filter-hint"'), hintVisible, `${tab} tab hint visibility`);
    if (hintVisible) {
      assert.ok(toolbar.innerHTML.includes(hintText), `${tab} tab hint text`);
      assert.ok(toolbar.innerHTML.indexOf('id="qh-ta-sort-select"') < toolbar.innerHTML.indexOf('id="qh-ta-filter-hint"'));
    }
    assert.equal(bar.hidden, false, `${tab} tab keeps active filter chips visible in topbar`);
  }
  assert.equal(bar.innerHTML.includes('模型：deepseek-v4.1-flash'), true);
});

test('provider display-name search matches consistently across all three pricing drawer tabs', async () => {
  const { html, js } = readUi();
  const payload = samplePricingPayload();
  const template = payload.subscriptions.OPC.models[0];
  const addSub = (id, displayName, provider) => {
    const model = {
      ...template,
      id,
      canonicalId: id,
      displayName,
      provider,
      platform: 'OPC',
      releaseDate: '2026-10-01',
    };
    payload.subscriptions.OPC.models.push(model);
    payload.allModels.push({ ...model });
  };
  addSub('kimi-k3', 'Kimi K3', 'moonshotai');
  addSub('qwen-4-max', 'Qwen 4 Max', 'alibaba');
  addSub('glm-5', 'GLM-5', 'zhipuai');
  addSub('mimo-2', 'MiMo 2', 'xiaomi');

  const env = makeFakeHubEnv({
    html,
    pricingPayload: payload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    initialStorage: {
      'qh-pricing-favorites-v1': JSON.stringify(['OPC:kimi-k3', 'OPC:qwen-4-max', 'OPC:glm-5', 'OPC:mimo-2']),
    },
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  const tbody = env.elementsById.get('qh-pricing-tbody');
  const clearSearch = () => env.elementsById.get('qh-pricing-search-clear').dispatch('click');

  const cases = [
    { id: 'kimi-k3', other: 'qwen-4-max', queries: ['Moonshot AI', 'moonshotai', 'Kimi K3', 'kimi-k3'] },
    { id: 'qwen-4-max', other: 'glm-5', queries: ['Alibaba', 'alibaba', 'Qwen 4 Max', 'qwen-4-max'] },
    { id: 'glm-5', other: 'mimo-2', queries: ['Zhipu AI', 'zhipuai', 'GLM-5', 'glm-5'] },
    { id: 'mimo-2', other: 'kimi-k3', queries: ['Xiaomi', 'xiaomi', 'MiMo 2', 'mimo-2'] },
  ];

  // 常用模型 tab
  for (const { id, other, queries } of cases) {
    for (const query of queries) {
      setSearch(env, query);
      assert.ok(tbody.innerHTML.includes(`data-fav-id="OPC:${id}"`), `常用模型 search "${query}" should match ${id}`);
      assert.equal(tbody.innerHTML.includes(`data-fav-id="OPC:${other}"`), false, `常用模型 search "${query}" should not match ${other}`);
    }
  }
  clearSearch();

  // 我的订阅 tab
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  for (const { id, other, queries } of cases) {
    for (const query of queries) {
      setSearch(env, query);
      assert.ok(tbody.innerHTML.includes(`data-fav-id="OPC:${id}"`), `我的订阅 search "${query}" should match ${id}`);
      assert.equal(tbody.innerHTML.includes(`data-fav-id="OPC:${other}"`), false, `我的订阅 search "${query}" should not match ${other}`);
    }
  }
  clearSearch();

  // 全部模型 tab (no stars, verify canonical IDs directly)
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  for (const { id, other, queries } of cases) {
    for (const query of queries) {
      setSearch(env, query);
      assert.ok(tbody.innerHTML.includes(id), `全部模型 search "${query}" should match ${id}`);
      assert.equal(tbody.innerHTML.includes(other), false, `全部模型 search "${query}" should not match ${other}`);
    }
  }
  clearSearch();
});

test('CSS fixes: low-quota [data-lvl=crit] red styling, scrollbar-gutter stability, themed DS tooltip and official models.dev SVGs', () => {
  const { html, css, js } = readUi();
  assert.ok(css.includes(".diag-q-fill[data-lvl='crit']"), 'low quota <=10% fill bar must style data-lvl=crit in red');
  assert.ok(css.includes(".diag-q-pct[data-lvl='crit']"), 'low quota <=10% percentage must style data-lvl=crit in red');
  assert.ok(css.includes(".diag-q-fbadge[data-lvl='crit']"), 'critical forecast badge must style data-lvl=crit in red');
  assert.ok(css.includes('scrollbar-gutter: stable'), 'html must reserve scrollbar gutter to stop tab-switch horizontal jitter');
  assert.ok(css.includes('.qh-ds-tip::after'), 'DeepSeek status pill must use right-aligned themed popover');
  assert.ok(html.includes('id="qh-diag-ds-pill" class="qh-ds-pill diag-badge-tip qh-ds-tip"'));
  assert.equal(html.includes('id="qh-ta-ds-pill"'), false, 'Token tab must not carry a duplicate DeepSeek status pill');
  assert.ok(html.includes('id="qh-ta-quota-toggle" class="ta-quota-pill-btn"'), 'Token tab mirrors the 实时配额 pill');
  assert.ok(js.includes('M32.8377 17.282'), 'OpenAI logo must use authentic official models.dev vector SVG path');
  assert.ok(js.includes('M35.6638 9.91965'), 'DeepSeek logo must use authentic official models.dev vector SVG path');
  assert.ok(js.includes('M26.9568 9.88184'), 'Anthropic logo must use authentic official models.dev vector SVG path');
  assert.ok(css.includes('.qh-ds-tip.tip-align-left::after'), 'DeepSeek popover must support left-aligned fallback on narrow viewports');
});

test('legacy OPC-only favorites migrate to OPC, explicit empty subscription arrays stay empty, and tab clicks clear search to show card grid', async () => {
  const { html, js } = readUi();
  const payload = samplePricingPayload();
  const haiku = {
    id: 'claude-haiku-5-5',
    canonicalId: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    provider: 'anthropic',
    platform: 'OPC',
    releaseDate: '2026-10-15',
    in: 0.1,
    cache: 0.01,
    out: 0.5,
    source: 'models.dev',
  };
  payload.subscriptions.OPC.models.push(haiku);
  payload.allModels.push({ ...haiku });

  const env = makeFakeHubEnv({
    html,
    pricingPayload: payload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    initialStorage: {
      'qh-pricing-favorites-v1': JSON.stringify(['claude-haiku-5-5']),
    },
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  // Bare legacy OPC-only Claude model must migrate to OPC:claude-haiku-5-5, NOT AGY:claude-haiku-5-5.
  assert.deepEqual(
    JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')),
    ['OPC:claude-haiku-5-5'],
  );

  // Open drawer, switch to 我的订阅, type a search query, then click 全部模型 -> search must clear & show provider cards!
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(20);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  setSearch(env, 'gemini');
  assert.equal(env.elementsById.get('qh-pricing-cards').hidden, true);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  assert.equal(env.elementsById.get('qh-pricing-search').value, '');
  assert.equal(env.elementsById.get('qh-pricing-cards').hidden, false, 'switching tabs must clear search and show provider cards');

  // Re-test explicit empty OPC subscription array: must NOT fall back to listing unrelated allModels providers.
  const emptyOpcPayload = samplePricingPayload();
  emptyOpcPayload.subscriptions.OPC = {
    id: 'OPC',
    name: 'OPC',
    subtitle: 'OpenCode Go / Zen',
    source: 'cli',
    models: [],
  };
  const env2 = makeFakeHubEnv({
    html,
    pricingPayload: emptyOpcPayload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env2.context);
  await waitMs(40);
  env2.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(20);
  clickDataset(env2, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  const cardsHtml = env2.elementsById.get('qh-pricing-cards').innerHTML;
  assert.ok(cardsHtml.includes('0 个模型'), 'explicit empty OPC subscription list must display 0 个模型 rather than inventing models');
});

/* ---------------------------------------------------------------------- */
/* Full-plugin default initial state reset (re-entry / tab switch / drawer) */
/* ---------------------------------------------------------------------- */

function sampleResetMonitorPayload(platform = 'codex') {
  const monthKey = '2026-12';
  return {
    ok: true,
    platform,
    stats: {},
    activities: [],
    events: [],
    localEvents: [],
    banner: null,
    sync: {},
    calendar: {
      monthKey,
      year: 2026,
      month: 12,
      prevMonthKey: '2026-11',
      nextMonthKey: '2027-01',
      latestEventDateKey: '2026-12-15',
      latestEventMonth: monthKey,
      monthSummary: { directResetCount: 0, cardDropCount: 0, pendingCount: 0 },
      weekdays: ['一', '二', '三', '四', '五', '六', '日'],
      days: [
        {
          dateKey: '2026-12-15',
          day: 15,
          inMonth: true,
          isToday: false,
          badges: [],
          events: [],
          dismissedEvents: [{ id: 'ev-15', summaryZh: '旧忽略事件', sourceText: 'src' }],
        },
        {
          dateKey: '2026-12-17',
          day: 17,
          inMonth: true,
          isToday: true,
          badges: [],
          events: [],
          dismissedEvents: [{ id: 'ev-17', summaryZh: '今日忽略事件', sourceText: 'src' }],
        },
      ],
    },
  };
}

function clickPanelDataset(env, panelKey, dataset) {
  const panel = env.documentObj.querySelector(`[data-panel="${panelKey}"]`);
  assert.ok(panel, `panel ${panelKey} should exist`);
  const btn = env.context.document.createElement('button');
  Object.assign(btn.dataset, dataset);
  panel.dispatch('click', { target: btn });
}

function clickResetPanelId(env, id) {
  const panel = env.documentObj.querySelector('[data-panel="reset:main"]');
  const target = env.elementsById.get(id);
  assert.ok(target, `element #${id} should exist`);
  panel.dispatch('click', { target });
}

function fireVisibility(env, state) {
  env.documentObj.visibilityState = state;
  for (const fn of env.docListeners.get('visibilitychange') || []) fn({});
}

function fireResize(env, width, height) {
  assert.ok(env.resizeObservers.length > 0, 'ResizeObserver should be registered on #qh-shell');
  for (const ro of env.resizeObservers) {
    ro.callback([{ contentRect: { width, height }, target: ro.targets[0] || null }]);
  }
}

function lastFetchUrl(env, fragment) {
  const matches = env.fetchCalls.filter((u) => u.includes(fragment));
  return matches.length ? matches[matches.length - 1] : '';
}

function urlParam(url, key) {
  return new URL(url, 'http://localhost').searchParams.get(key);
}

function activeTabs(env) {
  return env.tabButtons.filter((b) => b.classList.contains('active')).map((b) => b.dataset.tab);
}

function activeSubTabs(env, groupKey) {
  return env.subTabButtons[groupKey]
    .filter((b) => b.classList.contains('active'))
    .map((b) => b.dataset.subtab);
}

test('hide -> show re-entry resets entire hub to quota/all defaults, closes drawers, resets RM state, keeps preferences', async () => {
  const { html, js } = readUi();
  const initialFavorites = JSON.stringify(['AGY:gemini-4-neon', 'OPC:deepseek-v4.1-flash']);
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    resetMonitorPayload: (url) => sampleResetMonitorPayload(url.includes('platform=antigravity') ? 'antigravity' : 'codex'),
    initialStorage: {
      'qh-diag-currency-v1': 'CNY',
      'qh-pricing-favorites-v1': initialFavorites,
    },
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  // Dirty diag filters first.
  clickPanelDataset(env, 'quota:diag-native', { drange: '30d' });
  await waitMs(15);
  clickPanelDataset(env, 'quota:diag-native', { dst: 'error' });
  await waitMs(20);
  let diagUrl = lastFetchUrl(env, '/api/hub/diag');
  assert.equal(urlParam(diagUrl, 'rangePreset'), '30d');
  assert.equal(urlParam(diagUrl, 'status'), 'error');

  // Enter Reset Monitor -> Antigravity sub-tab, select a date, open dismissed list, toggle inactive cards, open RM drawer.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'reset') });
  await waitMs(30);
  assert.deepEqual(activeTabs(env), ['reset']);
  assert.equal(env.documentObj.querySelector('[data-panel="reset:main"]').hidden, false);
  clickDataset(env, 'qh-subtabs-reset', { subtab: 'antigravity' });
  await waitMs(30);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['antigravity']);
  let resetUrl = lastFetchUrl(env, '/api/reset-monitor');
  assert.match(resetUrl, /platform=antigravity/);
  assert.equal(urlParam(resetUrl, 'month'), null, 'fresh antigravity entry should use current month default (no month param)');

  // Default selected date is today (12-17); switch to 12-15, expand dismissed list, show inactive cards.
  assert.equal(env.elementsById.get('qh-rm-detail-title').textContent, '12月17日 今天');
  clickPanelDataset(env, 'reset:main', { rmDate: '2026-12-15' });
  assert.equal(env.elementsById.get('qh-rm-detail-title').textContent, '12月15日');
  clickResetPanelId(env, 'qh-rm-toggle-dismissed');
  assert.equal(env.elementsById.get('qh-rm-toggle-dismissed').textContent, '收起已忽略');
  assert.equal(env.elementsById.get('qh-rm-dismissed-list').hidden, false);
  const inactiveToggle = env.elementsById.get('qh-rm-show-inactive');
  inactiveToggle.checked = true;
  inactiveToggle.dispatch('change');

  env.elementsById.get('qh-rm-manage-btn').dispatch('click');
  assert.equal(env.elementsById.get('qh-rm-drawer').hidden, false);
  assert.equal(env.elementsById.get('qh-rm-drawer-backdrop').hidden, false);

  // Open pricing drawer, change tab & search, then hide -> show the hub.
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(20);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  setSearch(env, 'gem');
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, false);
  assert.equal(env.elementsById.get('qh-shell').inert, true);
  const currencyBefore = env.localStorageMap.get('qh-diag-currency-v1');
  const favoritesBefore = env.localStorageMap.get('qh-pricing-favorites-v1');

  fireVisibility(env, 'hidden');
  await waitMs(10);
  // Hiding alone must not reset anything yet.
  assert.deepEqual(activeTabs(env), ['reset']);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['antigravity']);
  assert.equal(env.elementsById.get('qh-rm-detail-title').textContent, '12月15日');

  fireVisibility(env, 'visible');
  await waitMs(60);

  // Back to quota / 三端总览 (all), reset panel hidden, drawers closed, shell no longer inert.
  assert.deepEqual(activeTabs(env), ['quota']);
  assert.deepEqual(activeSubTabs(env, 'quota'), ['all']);
  assert.equal(env.documentObj.querySelector('[data-panel="quota:diag-native"]').hidden, false);
  assert.equal(env.documentObj.querySelector('[data-panel="tokens:native"]').hidden, true);
  assert.equal(env.documentObj.querySelector('[data-panel="reset:main"]').hidden, true);
  assert.equal(env.elementsById.get('qh-rm-drawer').hidden, true);
  assert.equal(env.elementsById.get('qh-rm-drawer-backdrop').hidden, true);
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true);
  assert.equal(env.elementsById.get('qh-pricing-backdrop').hidden, true);
  assert.equal(env.elementsById.get('qh-shell').inert, false);
  assert.deepEqual(env.scrollToCalls[env.scrollToCalls.length - 1], [0, 0]);

  // Diag ephemeral filters reset to authentic defaults.
  diagUrl = lastFetchUrl(env, '/api/hub/diag');
  assert.equal(urlParam(diagUrl, 'rangePreset'), '1h');
  assert.equal(urlParam(diagUrl, 'status'), 'all');
  assert.equal(urlParam(diagUrl, 'sortBy'), 'time_desc');
  assert.equal(urlParam(diagUrl, 'page'), '1');
  assert.equal(urlParam(diagUrl, 'platform'), 'all');
  assert.equal(urlParam(diagUrl, 'project'), 'all');
  assert.equal(urlParam(diagUrl, 'model'), 'all');
  assert.equal(urlParam(diagUrl, 'pool'), 'all');
  assert.equal(urlParam(diagUrl, 'search'), '');

  // Persistent preferences survive untouched.
  assert.equal(currencyBefore, 'CNY');
  assert.equal(env.localStorageMap.get('qh-diag-currency-v1'), 'CNY');
  assert.equal(env.localStorageMap.get('qh-pricing-favorites-v1'), favoritesBefore);
  assert.deepEqual(JSON.parse(env.localStorageMap.get('qh-pricing-favorites-v1')), [
    'AGY:gemini-4-neon',
    'OPC:deepseek-v4.1-flash',
  ]);
  assert.equal(env.currencyButtons.find((b) => b.dataset.diagCur === 'CNY').classList.contains('active'), true);

  // Reopening pricing drawer after the hub reset starts at 常用模型 (favorites) with cleared search/drill-down.
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(20);
  assert.deepEqual(
    env.pricingTabButtons.filter((t) => t.classList.contains('active')).map((t) => t.dataset.pricingTab),
    ['favorites'],
  );
  assert.equal(env.elementsById.get('qh-pricing-search').value, '');
  assert.equal(env.elementsById.get('qh-pricing-cards').hidden, true);
  assert.equal(env.elementsById.get('qh-pricing-table-wrap').hidden, false);
  assert.equal(env.elementsById.get('qh-pricing-breadcrumb').hidden, true);
  env.elementsById.get('qh-pricing-close').dispatch('click');

  // Reset Monitor state was reset: entering Antigravity again uses default current month, today, showDismissed=false, inactive off.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'reset') });
  await waitMs(30);
  resetUrl = lastFetchUrl(env, '/api/reset-monitor');
  assert.match(resetUrl, /platform=codex/);
  assert.equal(urlParam(resetUrl, 'month'), null);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['codex']);
  clickDataset(env, 'qh-subtabs-reset', { subtab: 'antigravity' });
  await waitMs(30);
  resetUrl = lastFetchUrl(env, '/api/reset-monitor');
  assert.match(resetUrl, /platform=antigravity/);
  assert.equal(urlParam(resetUrl, 'month'), null, 'monthByPlatform.antigravity must be reset to current month');
  assert.equal(env.elementsById.get('qh-rm-detail-title').textContent, '12月17日 今天');
  assert.equal(env.elementsById.get('qh-rm-toggle-dismissed').textContent, '查看已忽略 (1)');
  assert.equal(env.elementsById.get('qh-rm-dismissed-list').hidden, true);
  assert.equal(env.elementsById.get('qh-rm-show-inactive').checked, false);
});

test('ResizeObserver collapse -> expand resets hub, plain window focus does not, and back-to-back triggers reset once per tick', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    resetMonitorPayload: sampleResetMonitorPayload,
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  assert.equal(env.resizeObservers.length, 1, 'hub must register a ResizeObserver');
  assert.equal(env.resizeObservers[0].targets[0], env.elementsById.get('qh-shell'));

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'reset') });
  await waitMs(30);
  clickDataset(env, 'qh-subtabs-reset', { subtab: 'antigravity' });
  await waitMs(30);
  assert.deepEqual(activeTabs(env), ['reset']);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['antigravity']);

  // Collapse (Antigravity display:none) must NOT reset on its own.
  fireResize(env, 0, 0);
  await waitMs(10);
  assert.deepEqual(activeTabs(env), ['reset']);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['antigravity']);

  // Expand back to visible size -> full default reset.
  fireResize(env, 1024, 768);
  await waitMs(60);
  assert.deepEqual(activeTabs(env), ['quota']);
  assert.deepEqual(activeSubTabs(env, 'quota'), ['all']);

  // Plain window focus must NOT reset away from the current tab.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  assert.deepEqual(activeTabs(env), ['tokens']);
  for (const fn of env.windowListeners.get('focus') || []) fn({});
  await waitMs(20);
  assert.deepEqual(activeTabs(env), ['tokens'], 'window focus must not reset the hub view');
  assert.equal(env.documentObj.querySelector('[data-panel="tokens:native"]').hidden, false);

  // Back-to-back hide/show + collapse/expand in the same tick resets only once.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'reset') });
  await waitMs(30);
  const diagBefore = env.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length;
  fireVisibility(env, 'hidden');
  fireVisibility(env, 'visible');
  fireResize(env, 0, 0);
  fireResize(env, 1024, 768);
  await waitMs(60);
  const diagAfter = env.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length;
  assert.equal(diagAfter - diagBefore, 1, 'same-tick double trigger must not reset/load twice');
  assert.deepEqual(activeTabs(env), ['quota']);
  assert.deepEqual(activeSubTabs(env, 'quota'), ['all']);

  // A later (separate tick) collapse -> expand resets again.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  assert.deepEqual(activeTabs(env), ['tokens']);
  fireResize(env, 0, 0);
  fireResize(env, 1024, 768);
  await waitMs(60);
  assert.deepEqual(activeTabs(env), ['quota']);
  assert.deepEqual(activeSubTabs(env, 'quota'), ['all']);
});

test('switching away from tokens and back resets token stats to original defaults (30d, weighted, models, empty filters)', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  assert.deepEqual(activeTabs(env), ['tokens']);
  assert.deepEqual(activeSubTabs(env, 'tokens'), ['all']);
  assert.equal(urlParam(lastFetchUrl(env, '/api/hub/tokens'), 'range'), '30d');

  const taSearchAlias = env.context.document.createElement('input');
  taSearchAlias.value = 'stale-alias';
  env.elementsById.set('qh-ta-search', taSearchAlias);
  const taSearchInput = env.context.document.createElement('input');
  taSearchInput.value = 'stale-input';
  env.elementsById.set('qh-ta-search-input', taSearchInput);

  // Dirty every token ephemeral control.
  clickPanelDataset(env, 'tokens:native', { tarange: '7d' });
  await waitMs(20);
  clickPanelDataset(env, 'tokens:native', { tametric: 'calls' });
  assert.ok(env.elementsById.get('qh-ta-kpi-grid').innerHTML.includes('总调用次数'));
  clickPanelDataset(env, 'tokens:native', { dmode: 'bars' });
  assert.equal(env.elementsById.get('qh-ta-bars-wrap').hidden, false);
  clickPanelDataset(env, 'tokens:native', { tatab: 'projects' });
  env.elementsById.get('qh-ta-tab-toolbar').dispatch('input', {
    target: { id: 'qh-ta-search-input', value: 'proj-x' },
  });
  clickPanelDataset(env, 'tokens:native', { mgroup: 'pools' });
  clickPanelDataset(env, 'tokens:native', { tatier: 'opc-go' });
  await waitMs(15);
  clickPanelDataset(env, 'tokens:native', { filterModel: 'deepseek-v4.1-flash' });
  await waitMs(20);
  clickPanelDataset(env, 'tokens:native', { hmDate: '2026-12-15' });
  await waitMs(30);

  let tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'range'), '7d');
  assert.equal(urlParam(tokensUrl, 'model'), 'deepseek-v4.1-flash');
  assert.equal(urlParam(tokensUrl, 'dates'), '2026-12-15');
  assert.equal(env.elementsById.get('qh-ta-active-filters').hidden, false);
  assert.ok(env.elementsById.get('qh-ta-active-filters').innerHTML.includes('模型：deepseek-v4.1-flash'));

  // Switch to quota then back to tokens.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'quota') });
  await waitMs(30);
  assert.deepEqual(activeTabs(env), ['quota']);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);

  assert.deepEqual(activeTabs(env), ['tokens']);
  assert.deepEqual(activeSubTabs(env, 'tokens'), ['all']);
  tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'scope'), 'all');
  assert.equal(urlParam(tokensUrl, 'range'), '30d', 'tokens range must reset to original default 30d');
  for (const key of ['dates', 'pool', 'model', 'project', 'tier']) {
    assert.equal(urlParam(tokensUrl, key), null, `tokens request must not carry stale ${key} filter`);
  }
  // metric -> weighted (default KPI label), dailyMode -> heatmap, tab -> models, modelGroup -> models.
  assert.ok(env.elementsById.get('qh-ta-kpi-grid').innerHTML.includes('等效成本（默认）'));
  assert.equal(env.elementsById.get('qh-ta-kpi-grid').innerHTML.includes('总调用次数'), false);
  assert.equal(env.elementsById.get('qh-ta-heatmap-wrap').hidden, false);
  assert.equal(env.elementsById.get('qh-ta-bars-wrap').hidden, true);
  assert.ok(env.elementsById.get('qh-ta-tab-panel').innerHTML.includes('data-filter-model="deepseek-v4.1-flash"'));
  assert.ok(env.elementsById.get('qh-ta-tab-toolbar').innerHTML.includes('ta-seg-btn active" data-mgroup="models"'));
  assert.equal(env.elementsById.get('qh-ta-active-filters').hidden, true);
  assert.equal(env.elementsById.get('qh-ta-active-filters').innerHTML, '');
  assert.equal(taSearchAlias.value, '', '#qh-ta-search value should be cleared');
  assert.equal(taSearchInput.value, '', '#qh-ta-search-input value should be cleared');
});

test('re-clicking already-active primary tab or sub-tab resets ephemeral filters, and pricing drawer always reopens on favorites', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    resetMonitorPayload: sampleResetMonitorPayload,
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  // Quota sub-tab: switch to gpt, dirty filters, then re-click the already-active gpt sub-tab.
  clickDataset(env, 'qh-subtabs-quota', { subtab: 'gpt' });
  await waitMs(30);
  assert.deepEqual(activeSubTabs(env, 'quota'), ['gpt']);
  clickPanelDataset(env, 'quota:diag-native', { drange: '30d' });
  await waitMs(15);
  clickPanelDataset(env, 'quota:diag-native', { dst: 'error' });
  await waitMs(20);
  let diagUrl = lastFetchUrl(env, '/api/hub/diag');
  assert.equal(urlParam(diagUrl, 'scope'), 'gpt');
  assert.equal(urlParam(diagUrl, 'rangePreset'), '30d');
  assert.equal(urlParam(diagUrl, 'status'), 'error');

  clickDataset(env, 'qh-subtabs-quota', { subtab: 'gpt' });
  await waitMs(30);
  diagUrl = lastFetchUrl(env, '/api/hub/diag');
  assert.equal(urlParam(diagUrl, 'scope'), 'gpt');
  assert.equal(urlParam(diagUrl, 'rangePreset'), '1h');
  assert.equal(urlParam(diagUrl, 'status'), 'all');
  assert.equal(urlParam(diagUrl, 'page'), '1');

  // Re-clicking the already-active quota primary tab resets its sub-tab back to all (三端总览).
  clickPanelDataset(env, 'quota:diag-native', { dst: 'error' });
  await waitMs(20);
  assert.equal(urlParam(lastFetchUrl(env, '/api/hub/diag'), 'status'), 'error');
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'quota') });
  await waitMs(30);
  assert.deepEqual(activeTabs(env), ['quota']);
  assert.deepEqual(activeSubTabs(env, 'quota'), ['all']);
  diagUrl = lastFetchUrl(env, '/api/hub/diag');
  assert.equal(urlParam(diagUrl, 'scope'), 'all');
  assert.equal(urlParam(diagUrl, 'rangePreset'), '1h');
  assert.equal(urlParam(diagUrl, 'status'), 'all');

  // Tokens primary tab: dirty everything, then re-click the already-active primary tab.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  clickPanelDataset(env, 'tokens:native', { tarange: '7d' });
  await waitMs(15);
  clickPanelDataset(env, 'tokens:native', { tametric: 'calls' });
  clickPanelDataset(env, 'tokens:native', { dmode: 'bars' });
  clickPanelDataset(env, 'tokens:native', { filterModel: 'deepseek-v4.1-flash' });
  await waitMs(15);
  clickPanelDataset(env, 'tokens:native', { hmDate: '2026-12-15' });
  await waitMs(20);
  assert.equal(urlParam(lastFetchUrl(env, '/api/hub/tokens'), 'range'), '7d');

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  assert.deepEqual(activeTabs(env), ['tokens']);
  assert.deepEqual(activeSubTabs(env, 'tokens'), ['all']);
  let tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'range'), '30d');
  assert.equal(urlParam(tokensUrl, 'model'), null);
  assert.equal(urlParam(tokensUrl, 'dates'), null);
  assert.ok(env.elementsById.get('qh-ta-kpi-grid').innerHTML.includes('等效成本（默认）'));
  assert.equal(env.elementsById.get('qh-ta-heatmap-wrap').hidden, false);
  assert.equal(env.elementsById.get('qh-ta-active-filters').hidden, true);

  // Tokens sub-tab: switch to gpt, dirty, then re-click already-active gpt sub-tab.
  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(40);
  clickPanelDataset(env, 'tokens:native', { tarange: '7d' });
  await waitMs(15);
  clickPanelDataset(env, 'tokens:native', { filterModel: 'deepseek-v4.1-flash' });
  await waitMs(25);
  tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'scope'), 'gpt');
  assert.equal(urlParam(tokensUrl, 'range'), '7d');
  assert.equal(urlParam(tokensUrl, 'model'), 'deepseek-v4.1-flash');

  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(40);
  assert.deepEqual(activeSubTabs(env, 'tokens'), ['gpt']);
  tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'scope'), 'gpt');
  assert.equal(urlParam(tokensUrl, 'range'), '30d');
  assert.equal(urlParam(tokensUrl, 'model'), null);
  assert.equal(env.elementsById.get('qh-ta-active-filters').hidden, true);

  // OPC scope tier resets to all on sub-tab re-click.
  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'opc' });
  await waitMs(40);
  clickPanelDataset(env, 'tokens:native', { tatier: 'opc-go' });
  await waitMs(25);
  tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'scope'), 'opc');
  assert.equal(urlParam(tokensUrl, 'tier'), 'opc-go');
  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'opc' });
  await waitMs(40);
  tokensUrl = lastFetchUrl(env, '/api/hub/tokens');
  assert.equal(urlParam(tokensUrl, 'scope'), 'opc');
  assert.equal(urlParam(tokensUrl, 'tier'), null, 'tier must reset back to all');

  // Reset Monitor: dirty date/dismissed/inactive on Antigravity, re-click active sub-tab resets it.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'reset') });
  await waitMs(30);
  clickDataset(env, 'qh-subtabs-reset', { subtab: 'antigravity' });
  await waitMs(30);
  clickPanelDataset(env, 'reset:main', { rmDate: '2026-12-15' });
  clickResetPanelId(env, 'qh-rm-toggle-dismissed');
  const inactiveToggle = env.elementsById.get('qh-rm-show-inactive');
  inactiveToggle.checked = true;
  inactiveToggle.dispatch('change');
  assert.equal(env.elementsById.get('qh-rm-detail-title').textContent, '12月15日');
  assert.equal(env.elementsById.get('qh-rm-dismissed-list').hidden, false);

  clickDataset(env, 'qh-subtabs-reset', { subtab: 'antigravity' });
  await waitMs(35);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['antigravity']);
  let resetUrl = lastFetchUrl(env, '/api/reset-monitor');
  assert.match(resetUrl, /platform=antigravity/);
  assert.equal(urlParam(resetUrl, 'month'), null);
  assert.equal(env.elementsById.get('qh-rm-detail-title').textContent, '12月17日 今天');
  assert.equal(env.elementsById.get('qh-rm-dismissed-list').hidden, true);
  assert.equal(env.elementsById.get('qh-rm-toggle-dismissed').textContent, '查看已忽略 (1)');
  assert.equal(env.elementsById.get('qh-rm-show-inactive').checked, false);
  assert.equal(env.elementsById.get('qh-rm-drawer').hidden, true);

  // Re-clicking active reset primary tab returns to default codex sub-tab.
  env.elementsById.get('qh-rm-manage-btn').dispatch('click');
  assert.equal(env.elementsById.get('qh-rm-drawer').hidden, false);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'reset') });
  await waitMs(35);
  assert.deepEqual(activeTabs(env), ['reset']);
  assert.deepEqual(activeSubTabs(env, 'reset'), ['codex']);
  assert.equal(env.elementsById.get('qh-rm-drawer').hidden, true);
  resetUrl = lastFetchUrl(env, '/api/reset-monitor');
  assert.match(resetUrl, /platform=codex/);
  assert.equal(urlParam(resetUrl, 'month'), null);

  // Pricing drawer: close & reopen resets tab to favorites + clears drill-down & search.
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(25);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  setSearch(env, 'gem');
  assert.equal(env.elementsById.get('qh-pricing-search').value, 'gem');
  env.elementsById.get('qh-pricing-close').dispatch('click');
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true);

  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(25);
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, false);
  assert.deepEqual(
    env.pricingTabButtons.filter((t) => t.classList.contains('active')).map((t) => t.dataset.pricingTab),
    ['favorites'],
    'pricing drawer must reopen on 常用模型',
  );
  assert.equal(env.elementsById.get('qh-pricing-search').value, '');
  assert.equal(env.elementsById.get('qh-pricing-cards').hidden, true);
  assert.equal(env.elementsById.get('qh-pricing-table-wrap').hidden, false);
  assert.equal(env.elementsById.get('qh-pricing-breadcrumb').hidden, true);
  assert.ok(env.elementsById.get('qh-pricing-tbody').innerHTML.includes('data-fav-id="AGY:gemini-4-neon"'));

  // Clicking a primary tab while the pricing drawer is open closes it without yanking focus back to the REAL opener.
  const diagOpener = env.elementsById.get('qh-diag-pricing-btn');
  let diagOpenerFocusCalls = 0;
  diagOpener.focus = () => {
    diagOpenerFocusCalls += 1;
    env.documentObj.activeElement = diagOpener;
  };
  env.elementsById.get('qh-pricing-close').dispatch('click');
  env.documentObj.activeElement = diagOpener;
  diagOpener.dispatch('click');
  await waitMs(25);
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, false);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, true);
  assert.equal(env.elementsById.get('qh-shell').inert, false);
  assert.equal(diagOpenerFocusCalls, 0, 'tab switch close must pass restoreFocus: false to the real opener');
  assert.deepEqual(activeTabs(env), ['tokens']);
});

test('review regressions: in-flight tokens race invalidated, cross-month RM calendar resets to today, RM form inputs clear, cross-macrotask hide/show resets once, and scroll containers reset', async () => {
  const { html, js } = readUi();

  // 1. In-flight 7d tokens request must NOT overwrite default 30d view after tab re-click.
  let resolveSlow7d;
  const baseFetchEnv = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    resetMonitorPayload: (url) => {
      const u = new URL(url, 'http://localhost');
      const month = u.searchParams.get('month');
      if (month === '2027-01') {
        return {
          ok: true,
          platform: u.searchParams.get('platform') || 'codex',
          banner: { status: 'quiet', title: '2027-01' },
          stats: {},
          calendar: {
            monthKey: '2027-01',
            prevMonthKey: '2026-12',
            nextMonthKey: '2027-02',
            todayDateKey: '2026-12-19',
            days: [
              { dateKey: '2027-01-01', day: 1, inMonth: true, isToday: false, events: [] },
              { dateKey: '2027-01-02', day: 2, inMonth: true, isToday: false, events: [] },
            ],
          },
          events: [],
          dismissedEvents: [],
        };
      }
      return {
        ok: true,
        platform: u.searchParams.get('platform') || 'codex',
        banner: { status: 'quiet', title: '2026-12' },
        stats: {},
        calendar: {
          monthKey: '2026-12',
          prevMonthKey: '2026-11',
          nextMonthKey: '2027-01',
          todayDateKey: '2026-12-19',
          days: [
            { dateKey: '2026-12-19', day: 19, inMonth: true, isToday: true, events: [] },
            { dateKey: '2027-01-01', day: 1, inMonth: false, isToday: false, events: [] },
          ],
        },
        events: [],
        dismissedEvents: [],
      };
    },
    initialStorage: {
      'qh-diag-pagesize-v1': '50',
      'qh-diag-currency-v1': 'CNY',
    },
  });

  const origFetch = baseFetchEnv.context.fetch;
  baseFetchEnv.context.fetch = async (url, init) => {
    const s = String(url);
    if (s.includes('/api/hub/tokens') && s.includes('range=7d')) {
      return new Promise((resolve) => {
        resolveSlow7d = () => {
          const payload = sampleTokensPayload();
          payload.view.kpi.weighted = 999_999_999;
          resolve({
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify(payload);
            },
          });
        };
      });
    }
    return origFetch(url, init);
  };

  // Register real RM form inputs & scroll containers to verify clearing.
  const rmLabel = baseFetchEnv.elementsById.get('qh-rm-card-label');
  const rmType = baseFetchEnv.elementsById.get('qh-rm-card-type');
  const rmExpires = baseFetchEnv.elementsById.get('qh-rm-card-expires');
  const rmNote = baseFetchEnv.elementsById.get('qh-rm-card-note');
  const pricingTableWrap = baseFetchEnv.elementsById.get('qh-pricing-table-wrap');
  pricingTableWrap.scrollTop = 180;
  pricingTableWrap.scrollLeft = 90;

  vm.runInNewContext(js, baseFetchEnv.context);
  await waitMs(40);

  // Preserve non-default pageSize (50) across reset!
  assert.equal(urlParam(lastFetchUrl(baseFetchEnv, '/api/hub/diag'), 'pageSize'), '50');

  // Switch to tokens (loads 30d cache), click 7d (stays in-flight), immediately re-click tokens tab -> resets to 30d.
  baseFetchEnv.primaryTabsEl.dispatch('click', {
    target: baseFetchEnv.tabButtons.find((b) => b.dataset.tab === 'tokens'),
  });
  await waitMs(35);
  clickPanelDataset(baseFetchEnv, 'tokens:native', { tarange: '7d' });
  await waitMs(10);
  assert.equal(typeof resolveSlow7d, 'function', '7d tokens request should be in flight');
  baseFetchEnv.primaryTabsEl.dispatch('click', {
    target: baseFetchEnv.tabButtons.find((b) => b.dataset.tab === 'tokens'),
  });
  await waitMs(20);
  resolveSlow7d();
  await waitMs(30);
  assert.equal(
    baseFetchEnv.elementsById.get('qh-ta-kpi-grid').innerHTML.includes('1000.0M'),
    false,
    'stale in-flight 7d tokens response must not overwrite default 30d view',
  );

  // 2. Cross-month Reset Monitor: advance to 2027-01, open RM drawer with edit values, then re-click reset tab.
  baseFetchEnv.primaryTabsEl.dispatch('click', {
    target: baseFetchEnv.tabButtons.find((b) => b.dataset.tab === 'reset'),
  });
  await waitMs(35);
  clickPanelDataset(baseFetchEnv, 'reset:main', { rmAction: 'next-month' });
  await waitMs(35);
  assert.equal(urlParam(lastFetchUrl(baseFetchEnv, '/api/reset-monitor'), 'month'), '2027-01');
  baseFetchEnv.elementsById.get('qh-rm-manage-btn').dispatch('click');
  rmLabel.value = 'Old Card Name';
  rmType.value = 'window_5h';
  rmExpires.value = '2026-12-25T10:00';
  rmNote.value = 'draft note';

  baseFetchEnv.primaryTabsEl.dispatch('click', {
    target: baseFetchEnv.tabButtons.find((b) => b.dataset.tab === 'reset'),
  });
  await waitMs(40);
  assert.equal(rmLabel.value, '', 'RM card label input must be cleared on reset');
  assert.equal(rmType.value, 'full_reset', 'RM card type select must reset to full_reset');
  assert.equal(rmExpires.value, '', 'RM card expires input must be cleared on reset');
  assert.equal(rmNote.value, '', 'RM card note input must be cleared on reset');
  assert.equal(
    baseFetchEnv.elementsById.get('qh-rm-detail-title').textContent,
    '12月19日 今天',
    'returning from 2027-01 must select today (2026-12-19), not carry over 2027-01-01',
  );

  // 3. Cross-macrotask hide -> show (visibilitychange visible first, ResizeObserver expand 20ms later) resets ONCE!
  const diagBefore = baseFetchEnv.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length;
  fireVisibility(baseFetchEnv, 'hidden');
  fireResize(baseFetchEnv, 0, 0);

  fireVisibility(baseFetchEnv, 'visible');
  await waitMs(25);
  fireResize(baseFetchEnv, 1024, 768);
  await waitMs(30);
  const diagAfter = baseFetchEnv.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length;
  assert.equal(
    diagAfter - diagBefore,
    1,
    'cross-macrotask visibilitychange + ResizeObserver from one hide->show must reset only once',
  );
  assert.equal(urlParam(lastFetchUrl(baseFetchEnv, '/api/hub/diag'), 'pageSize'), '50', 'pageSize preference must persist');
  assert.equal(pricingTableWrap.scrollTop, 0, 'independent scroll container scrollTop must reset');
  assert.equal(pricingTableWrap.scrollLeft, 0, 'independent scroll container scrollLeft must reset');
});

test('brand logos use authentic builtin-snapshot fallbacks, persist live pricing brandLogos, hydrate static tabs, and keep platform/provider maps separate', async () => {
  const { html, js } = readUi();
  const snapshot = readBuiltinSnapshot();
  const liveAgySvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path id="live-platform-agy" d="M1 1h22v22H1z" fill="#123456"/></svg>';
  const liveGptSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path id="live-platform-gpt" d="M2 2h20v20H2z" fill="#654321"/></svg>';
  const liveOpcSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" fill="none"><path id="live-platform-opc" d="M3 3h18v18H3z" fill="currentColor"/></svg>';
  const liveOpenaiSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" aria-hidden="true"><path id="live-provider-openai" d="M4 4h32v32H4z" fill="currentColor"/></svg>';
  const payload = samplePricingPayload();
  payload.brandLogos = {
    platforms: {
      agy: { svg: liveAgySvg, multicolor: true },
      gpt: { svg: liveGptSvg, multicolor: true },
      opc: { svg: liveOpcSvg, multicolor: false },
    },
    providers: {
      openai: { svg: liveOpenaiSvg, multicolor: false },
    },
  };
  const env = makeFakeHubEnv({
    html,
    pricingPayload: payload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  // Persisted state contains separated platforms/providers maps with live SVGs and multicolor flags.
  const persisted = JSON.parse(env.localStorageMap.get('qh_brand_logos_v1'));
  assert.equal(persisted.platforms.agy.svg, liveAgySvg);
  assert.equal(persisted.platforms.agy.multicolor, true);
  assert.equal(persisted.platforms.gpt.svg, liveGptSvg);
  assert.equal(persisted.platforms.opc.svg, liveOpcSvg);
  assert.equal(persisted.platforms.opc.multicolor, false);
  assert.equal(persisted.providers.openai.svg, liveOpenaiSvg);
  assert.equal(persisted.providers.openai.multicolor, false);
  assert.equal(persisted.platforms.openai, undefined, 'providers must never be written into platforms');
  assert.equal(persisted.providers.agy, undefined, 'platforms must never be written into providers');

  // Static subtab spans are hydrated after pricing sync: multicolor -> <img>, monochrome -> inline SVG.
  const staticByKey = {};
  for (const el of env.brandLogoEls) staticByKey[el.dataset.brandLogo] = el.innerHTML;
  assert.equal(
    staticByKey.agy,
    `<img class="qh-brand-img" alt="" aria-hidden="true" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(liveAgySvg)}" />`,
  );
  assert.equal(
    staticByKey.gpt,
    `<img class="qh-brand-img" alt="" aria-hidden="true" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(liveGptSvg)}" />`,
  );
  assert.ok(staticByKey.opc.includes('<svg class="qh-brand-svg"'));
  assert.ok(staticByKey.opc.includes('id="live-platform-opc"'));
  assert.equal(staticByKey.opc.includes('<img'), false);

  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  const cards = env.elementsById.get('qh-pricing-cards');
  const breadcrumb = env.elementsById.get('qh-pricing-breadcrumb');
  const tbody = env.elementsById.get('qh-pricing-tbody');

  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  const subCards = cards.innerHTML;
  assert.ok(subCards.includes(`src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(liveAgySvg)}"`));
  assert.ok(subCards.includes(`src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(liveGptSvg)}"`));
  assert.ok(subCards.includes('id="live-platform-opc"'));
  assert.equal(subCards.includes('id="live-provider-openai"'), false, 'provider logo must not leak into platform cards');

  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  assert.ok(breadcrumb.innerHTML.includes('id="live-platform-opc"'), 'subscription breadcrumb uses platform kind');
  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'subscriptions' });
  assert.ok(cards.innerHTML.includes('id="live-platform-opc"'));

  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  const providerCards = cards.innerHTML;
  assert.ok(providerCards.includes('id="live-provider-openai"'), 'provider card uses provider kind');
  assert.equal(providerCards.includes('id="live-platform-agy"'), false, 'platform logo must not leak into provider cards');
  assert.equal(providerCards.includes('id="live-platform-gpt"'), false, 'platform logo must not leak into provider cards');
  assert.equal(providerCards.includes('id="live-platform-opc"'), false, 'platform logo must not leak into provider cards');
  // Other providers keep authentic builtin-snapshot offline fallback (inline monochrome SVG).
  assert.ok(providerCards.includes('M35.6638 9.91965'), 'DeepSeek fallback keeps authentic builtin-snapshot vector');

  clickDataset(env, 'qh-pricing-cards', { pricingProvider: 'openai' });
  assert.ok(breadcrumb.innerHTML.includes('id="live-provider-openai"'), 'provider breadcrumb uses provider kind');
  assert.ok(tbody.innerHTML.includes('gpt-6.3-astra'));

  // A fresh boot reads persisted live logos from localStorage even without brandLogos in pricing payload.
  const persistedAgySvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path id="persisted-agy" d="M5 5h14v14H5z" fill="#abcdef"/></svg>';
  const env2 = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    initialStorage: {
      qh_brand_logos_v1: JSON.stringify({
        platforms: { agy: { svg: persistedAgySvg, multicolor: true }, gpt: { svg: snapshot.logos.platforms.gpt, multicolor: true }, opc: { svg: snapshot.logos.platforms.opc, multicolor: false } },
        providers: {},
      }),
    },
  });
  vm.runInNewContext(js, env2.context);
  await waitMs(40);
  const persistedAgyEl = env2.brandLogoEls.find((el) => el.dataset.brandLogo === 'agy');
  assert.ok(persistedAgyEl.innerHTML.includes(encodeURIComponent(persistedAgySvg)), 'persisted qh_brand_logos_v1 must hydrate on boot');
});

test('isSafeBrandSvg rejects dangerous live/persisted brand SVGs and falls back to builtin icons', async () => {
  const { html, js } = readUi();
  const snapshot = readBuiltinSnapshot();
  const payload = samplePricingPayload();
  payload.brandLogos = {
    platforms: {
      agy: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><script>alert(1)</script></svg>', multicolor: true },
      gpt: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"></svg>', multicolor: true },
      opc: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><foreignObject></foreignObject></svg>', multicolor: false },
    },
    providers: {
      openai: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><a href="javascript:alert(1)"></a></svg>', multicolor: false },
    },
  };
  const unsafePersisted = {
    platforms: {
      agy: { svg: '<svg onclick="alert(1)" viewBox="0 0 24 24"></svg>', multicolor: true },
    },
    providers: {
      openai: { svg: '<svg><script>alert(1)</script></svg>', multicolor: false },
    },
  };
  const env = makeFakeHubEnv({
    html,
    pricingPayload: payload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
    initialStorage: { qh_brand_logos_v1: JSON.stringify(unsafePersisted) },
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  const storedRaw = String(env.localStorageMap.get('qh_brand_logos_v1') || '');
  assert.equal(/<script|onload=|onclick=|javascript:|foreignObject/i.test(storedRaw), false, 'dangerous SVGs must never persist');

  const agyEl = env.brandLogoEls.find((el) => el.dataset.brandLogo === 'agy');
  assert.ok(
    agyEl.innerHTML.includes(encodeURIComponent(snapshot.logos.platforms.agy)),
    'unsafe live/persisted AGY logo must fall back to authentic builtin-snapshot arch',
  );
  const gptEl = env.brandLogoEls.find((el) => el.dataset.brandLogo === 'gpt');
  assert.ok(gptEl.innerHTML.includes(encodeURIComponent(snapshot.logos.platforms.gpt)));
  const opcEl = env.brandLogoEls.find((el) => el.dataset.brandLogo === 'opc');
  assert.ok(opcEl.innerHTML.includes('M15.6 6.6H8.4V17.4H15.6V6.6Z'));

  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  const providerCards = env.elementsById.get('qh-pricing-cards').innerHTML;
  assert.ok(providerCards.includes('M32.8377 17.282'), 'unsafe live OpenAI logo must fall back to builtin-snapshot vector');
  assert.equal(providerCards.includes('javascript:'), false);
  assert.equal(providerCards.includes('onload='), false);
});

test('diagnostics rows use unified platform capsule + secondary Go/Zen pill; Token Analytics 按模型 splits platform and tier chips', async () => {
  const { html, js } = readUi();
  const diagPayload = sampleDiagPayload();
  diagPayload.items = [
    {
      ...diagPayload.items[0],
      platform: 'opc-go',
      title: 'Go 会话',
      pricingPeriod: 'off_peak',
      longContextApplied: true,
      longContextThreshold: 272000,
    },
    {
      ...diagPayload.items[1],
      platform: 'opc-zen',
      title: 'Zen 会话',
      pricingPeriod: 'peak',
      longContextApplied: false,
    },
  ];
  const tokensPayload = sampleTokensPayload();
  const baseModel = tokensPayload.view.models[0];
  const baseRate = baseModel.rateSummary;
  tokensPayload.view.models = [
    { ...baseModel, model: 'deepseek-v4.1-flash', platform: 'opc', tier: 'opc-go', pool: 'OPC · Go', label: 'OpenCode · Go', rateSummary: baseRate },
    { ...baseModel, model: 'deepseek-v4-pro', platform: 'opc', tier: 'opc-zen', pool: 'OPC · Zen', label: 'OpenCode · Zen', rateSummary: baseRate },
    { ...baseModel, model: 'gpt-6.3-astra', platform: 'gpt', tier: 'gpt', pool: 'GPT', label: 'Codex', rateSummary: null },
    { ...baseModel, model: 'gemini-4-neon', platform: 'agy', tier: 'agy', pool: 'AGY · Gemini', label: 'Antigravity', rateSummary: null },
  ];
  tokensPayload.view.pools = [
    { ...baseModel, pool: 'OPC · Go', label: 'OpenCode · Go', rateSummary: baseRate },
    { ...baseModel, pool: 'OPC · Zen', label: 'OpenCode · Zen', rateSummary: baseRate },
  ];

  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload,
    tokensPayload,
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  const diagTbody = env.elementsById.get('qh-diag-tbody').innerHTML;
  assert.equal(diagTbody.includes('OpenCode · Go'), false, 'diagnostics title capsule must never show OpenCode · Go');
  assert.equal(diagTbody.includes('OpenCode · Zen'), false, 'diagnostics title capsule must never show OpenCode · Zen');
  assert.equal(
    (diagTbody.match(/<span class="diag-src-tag">[\s\S]*?<span>OpenCode<\/span><\/span>/g) || []).length,
    2,
    'both OpenCode deliveries must share the unified OpenCode primary capsule',
  );
  assert.ok(
    diagTbody.includes('<span class="diag-price-pill diag-price-pill--tier">Go</span><span class="diag-price-pill diag-price-pill--offpeak"'),
    'Go sub-pool pill must precede the off-peak pricing pill on the second line',
  );
  assert.ok(
    diagTbody.includes('<span class="diag-price-pill diag-price-pill--tier">Zen</span><span class="diag-price-pill diag-price-pill--peak"'),
    'Zen sub-pool pill must precede the peak pricing pill on the second line',
  );
  assert.equal(/<span class="diag-price-pill diag-price-pill--tier"[^>]*title=/.test(diagTbody), false, 'tier pills must not use native title');

  // Token Analytics 按模型: primary platform tag stays pure, tier chip renders right after it.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  const taPanel = env.elementsById.get('qh-ta-tab-panel').innerHTML;
  const modelListHtml = taPanel.slice(taPanel.indexOf('<div class="ta-bar-list">'));
  assert.match(
    modelListHtml,
    /<span class="ta-pool-tag"><span class="qh-inline-brand-icon qh-inline-brand-icon--sm qh-logo-opc"[^>]*>[\s\S]*?<\/span><span>OpenCode<\/span><\/span><span class="ta-tier-tag">Go<\/span>/,
  );
  assert.match(
    modelListHtml,
    /<span class="ta-pool-tag"><span class="qh-inline-brand-icon qh-inline-brand-icon--sm qh-logo-opc"[^>]*>[\s\S]*?<\/span><span>OpenCode<\/span><\/span><span class="ta-tier-tag">Zen<\/span>/,
  );
  assert.match(
    modelListHtml,
    /<span class="ta-pool-tag"><span class="qh-inline-brand-icon qh-inline-brand-icon--sm qh-logo-gpt"[^>]*>[\s\S]*?<\/span><span>Codex<\/span><\/span>/,
  );
  assert.match(
    modelListHtml,
    /<span class="ta-pool-tag"><span class="qh-inline-brand-icon qh-inline-brand-icon--sm qh-logo-agy"[^>]*>[\s\S]*?<\/span><span>Antigravity<\/span><\/span>/,
  );
  assert.equal(modelListHtml.includes('OpenCode · Go'), false, '按模型 rows must not merge tier into the primary platform badge');
  assert.equal(modelListHtml.includes('OpenCode · Zen'), false, '按模型 rows must not merge tier into the primary platform badge');
  assert.equal(/<span class="ta-pool-tag">[^<]*·/.test(modelListHtml), false, 'ta-pool-tag must always be a pure platform name');
  assert.equal(/<span class="ta-tier-tag"[^>]*title=/.test(modelListHtml), false, 'tier chips must not use native title');

  // Pool summary chips remain explicit pool dimension (untouched).
  const poolsPrefix = taPanel.slice(0, taPanel.indexOf('<div class="ta-bar-list">'));
  assert.ok(poolsPrefix.includes('OpenCode · Go') && poolsPrefix.includes('OpenCode · Zen'), 'pool summary chips keep explicit pool labels');

  // 按配额池 view remains untouched and shows explicit Go / Zen pools.
  clickDataset(env, 'qh-ta-tab-panel', { mgroup: 'pools' });
  const poolsPanel = env.elementsById.get('qh-ta-tab-panel').innerHTML;
  assert.ok(poolsPanel.includes('OpenCode · Go'));
  assert.ok(poolsPanel.includes('OpenCode · Zen'));
});

test('pricing drawer uses models.dev provider terminology, prefers live provider names, and shows 模型原厂 footer/empty copy', async () => {
  const { html, js } = readUi();
  for (const gone of [
    'Alibaba / Qwen',
    'Moonshot / Kimi',
    'Zhipu / GLM',
    'Xiaomi / MiMo',
    '← 返回供应商',
    '该供应商下暂无已收录模型',
    '个供应商',
    '家供应商',
  ]) {
    assert.equal(js.includes(gone), false, `hub.js must remove legacy terminology ${gone}`);
  }
  for (const required of [
    "minimax: 'MiniMax (minimax.io)'",
    "xai: 'SpaceXSI'",
    "alibaba: 'Alibaba'",
    "moonshotai: 'Moonshot AI'",
    "zhipuai: 'Zhipu AI'",
    "xiaomi: 'Xiaomi'",
    '← 返回模型原厂',
    '该模型原厂下暂无已收录模型',
    '家模型原厂 · 实时同步自 models.dev',
  ]) {
    assert.ok(js.includes(required), `hub.js must include ${required}`);
  }

  // Live data.providers[].name always wins over fallback labels.
  const livePayload = samplePricingPayload();
  livePayload.providers = livePayload.providers.map((p) =>
    p.id === 'alibaba' ? { ...p, name: 'Alibaba Cloud Live' } : p,
  );
  const env = makeFakeHubEnv({
    html,
    pricingPayload: livePayload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  const cards = env.elementsById.get('qh-pricing-cards');
  const breadcrumb = env.elementsById.get('qh-pricing-breadcrumb');
  const tbody = env.elementsById.get('qh-pricing-tbody');
  const foot = env.elementsById.get('qh-pricing-foot');
  assert.ok(cards.innerHTML.includes('Alibaba Cloud Live'), 'provider card must prefer live data.providers[].name');
  assert.ok(foot.textContent.includes(`共 10 家模型原厂 · 实时同步自 models.dev`), `footer must say 模型原厂: ${foot.textContent}`);

  // Drill into zero-model provider: empty copy uses 模型原厂 + back button label updated.
  clickDataset(env, 'qh-pricing-cards', { pricingProvider: 'xai' });
  assert.ok(breadcrumb.innerHTML.includes('← 返回模型原厂'));
  assert.ok(breadcrumb.innerHTML.includes('SpaceXSI'), 'breadcrumb uses live provider name');
  assert.ok(tbody.innerHTML.includes('该模型原厂下暂无已收录模型'));

  // Missing live providers falls back to real models.dev names (no handmade A / B slash labels).
  const fallbackPayload = samplePricingPayload();
  fallbackPayload.providers = [];
  const env2 = makeFakeHubEnv({
    html,
    pricingPayload: fallbackPayload,
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env2.context);
  await waitMs(40);
  env2.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);
  clickDataset(env2, 'qh-pricing-tabs', { pricingTab: 'all' });
  const fallbackCards = env2.elementsById.get('qh-pricing-cards').innerHTML;
  for (const label of ['MiniMax (minimax.io)', 'SpaceXSI', 'Alibaba', 'Moonshot AI', 'Zhipu AI', 'Xiaomi']) {
    assert.ok(fallbackCards.includes(label), `fallback provider label missing ${label}`);
  }
  assert.equal(fallbackCards.includes(' / '), false, 'provider labels must not contain handmade A / B slash strings');
});

test('single diag DeepSeek pill hides on Codex scope and stays visible on 三端总览 / OpenCode; Token tab carries no duplicate pill', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);

  const diagPill = env.elementsById.get('qh-diag-ds-pill');
  assert.equal(env.elementsById.has('qh-ta-ds-pill'), false, 'Token tab must not render a duplicate DeepSeek pill');
  assert.equal(diagPill.hidden, false, 'diag pill visible on default all scope');

  clickDataset(env, 'qh-subtabs-quota', { subtab: 'gpt' });
  await waitMs(30);
  assert.equal(diagPill.hidden, true, 'diag pill must hide on Codex-only diag view');

  clickDataset(env, 'qh-subtabs-quota', { subtab: 'opc' });
  await waitMs(30);
  assert.equal(diagPill.hidden, false, 'diag pill visible on OpenCode scope');

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);
  assert.equal(diagPill.hidden, false, 'diag pill stays visible while quota scope is OpenCode');
  const quotaToggle = env.elementsById.get('qh-ta-quota-toggle');
  assert.ok(quotaToggle, 'Token tab renders the 实时配额 toggle instead of the duplicate DeepSeek pill');
  assert.equal(quotaToggle.hidden, false);

  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(30);
  assert.equal(diagPill.hidden, false, 'diag pill stays visible while quota scope is OpenCode');
  assert.equal(env.elementsById.get('qh-ta-quota-toggle').hidden, false);

  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'all' });
  await waitMs(30);
  assert.equal(env.elementsById.get('qh-ta-quota-toggle').hidden, false);
});

test('pricing drawer DeepSeek banner hides on AGY/GPT subscriptions and non-DeepSeek providers, keeps on OPC/deepseek/cards/search', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.elementsById.get('qh-diag-pricing-btn').dispatch('click');
  await waitMs(30);

  const status = env.elementsById.get('qh-pricing-status');
  const hasBanner = () => status.innerHTML.includes('qh-pricing-ds-banner');

  assert.equal(hasBanner(), true, 'favorites tab keeps DeepSeek banner');

  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'subscriptions' });
  assert.equal(hasBanner(), true, 'subscriptions top-level cards keep DeepSeek banner');

  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'AGY' });
  assert.equal(hasBanner(), false, 'AGY subscription drill-down hides DeepSeek banner');
  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'subscriptions' });
  assert.equal(hasBanner(), true, 'back to subscription cards restores banner');

  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'GPT' });
  assert.equal(hasBanner(), false, 'GPT subscription drill-down hides DeepSeek banner');
  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'subscriptions' });

  clickDataset(env, 'qh-pricing-cards', { pricingPlatform: 'OPC' });
  assert.equal(hasBanner(), true, 'OPC subscription drill-down keeps DeepSeek banner');
  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'subscriptions' });

  clickDataset(env, 'qh-pricing-tabs', { pricingTab: 'all' });
  assert.equal(hasBanner(), true, 'all-models top-level provider cards keep banner');
  clickDataset(env, 'qh-pricing-cards', { pricingProvider: 'openai' });
  assert.equal(hasBanner(), false, 'openai provider drill-down hides banner');

  setSearch(env, 'gpt-6.3');
  assert.equal(hasBanner(), true, 'search results keep DeepSeek banner');
  env.elementsById.get('qh-pricing-search-clear').dispatch('click');
  assert.equal(hasBanner(), false, 'clearing search restores hiding on non-DeepSeek provider');

  clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'all' });
  assert.equal(hasBanner(), true);
  for (const provider of ['google', 'anthropic']) {
    clickDataset(env, 'qh-pricing-cards', { pricingProvider: provider });
    assert.equal(hasBanner(), false, `${provider} provider drill-down hides DeepSeek banner`);
    clickDataset(env, 'qh-pricing-breadcrumb', { pricingBack: 'all' });
  }
  clickDataset(env, 'qh-pricing-cards', { pricingProvider: 'deepseek' });
  assert.equal(hasBanner(), true, 'deepseek provider drill-down keeps DeepSeek banner');
});

test('KPI help dots, metric buttons, heatmap cells and model rows feed the unified #qh-cursor-tip', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);

  const kpiHtml = env.elementsById.get('qh-ta-kpi-grid').innerHTML;
  assert.equal((kpiHtml.match(/ta-kpi-help-dot/g) || []).length, 2, 'exactly two KPI help dots render');
  assert.ok(
    kpiHtml.includes('<span class="ta-kpi-help-dot" tabindex="0" data-tip-kind="metric" data-metric="weighted" aria-label="口径说明">?</span>'),
    'first KPI card carries keyboard-focusable metric help dot',
  );
  assert.ok(
    kpiHtml.includes('<span class="ta-kpi-help-dot" tabindex="0" data-tip-kind="cache-hit" aria-label="缓存命中率说明">?</span>'),
    'second KPI card carries keyboard-focusable cache-hit help dot',
  );

  const tipEl = env.elementsById.get('qh-cursor-tip');
  const hover = (el, x = 200, y = 120) => dispatchDocEvent(env, 'mouseover', { target: el, clientX: x, clientY: y });

  const metricDot = env.context.document.createElement('span');
  metricDot.dataset.tipKind = 'metric';
  metricDot.dataset.metric = 'weighted';
  hover(metricDot);
  assert.equal(tipEl.hidden, false);
  assert.ok(tipEl.innerHTML.includes('qh-tt-title') && tipEl.innerHTML.includes('等效成本'));
  assert.ok(tipEl.innerHTML.includes('新输入 × 1 + 缓存读取 × 0.1 + 输出(含思考) × 6'), 'weighted formula matches exact backend weighting');
  assert.ok(tipEl.innerHTML.includes('qh-tt-formula') && tipEl.innerHTML.includes('qh-tt-desc'));
  dispatchDocEvent(env, 'mouseout', { target: metricDot, relatedTarget: null });

  const billableBtn = env.context.document.createElement('button');
  billableBtn.dataset.tametric = 'billable';
  hover(billableBtn);
  assert.ok(tipEl.innerHTML.includes('总 Token − 缓存读取 − 缓存写入'), 'billable formula subtracts cacheWrite too');
  dispatchDocEvent(env, 'mouseout', { target: billableBtn, relatedTarget: null });

  // Non-DeepSeek diag-cost without rate payload never shows bogus DeepSeek copy.
  const emptyCostCell = env.context.document.createElement('div');
  emptyCostCell.dataset.tipKind = 'diag-cost';
  emptyCostCell.dataset.tipPayload = '';
  hover(emptyCostCell);
  assert.equal(tipEl.innerHTML.includes('DeepSeek'), false, 'generic diag-cost fallback must not mention DeepSeek');
  dispatchDocEvent(env, 'mouseout', { target: emptyCostCell, relatedTarget: null });

  const cacheDot = env.context.document.createElement('span');
  cacheDot.dataset.tipKind = 'cache-hit';
  hover(cacheDot);
  assert.ok(tipEl.innerHTML.includes('平均缓存命中率'));
  assert.ok(tipEl.innerHTML.includes('缓存读取') && tipEl.innerHTML.includes('新输入'));
  dispatchDocEvent(env, 'mouseout', { target: cacheDot, relatedTarget: null });

  const metricBtn = env.context.document.createElement('button');
  metricBtn.dataset.tametric = 'calls';
  hover(metricBtn);
  assert.ok(tipEl.innerHTML.includes('总调用次数'), 'metric button hover explains its metric');
  dispatchDocEvent(env, 'mouseout', { target: metricBtn, relatedTarget: null });

  const panelHtml = env.elementsById.get('qh-ta-tab-panel').innerHTML;
  assert.equal(panelHtml.includes('ta-rate-tag'), false, 'model rows must not include inline rate pills');
  assert.match(
    panelHtml,
    /data-filter-model="deepseek-v4\.1-flash"[^>]*data-tip-kind="ta-model"/,
    'model rows must expose data-tip-kind="ta-model"',
  );

  const modelRow = env.context.document.createElement('div');
  modelRow.dataset.tipKind = 'ta-model';
  modelRow.dataset.filterModel = 'deepseek-v4.1-flash';
  hover(modelRow);
  assert.ok(tipEl.innerHTML.includes('deepseek-v4.1-flash'), 'model tooltip shows model name');
  assert.ok(tipEl.innerHTML.includes('官方 API 单价'), 'model tooltip shows official API unit price label');
  assert.ok(
    tipEl.innerHTML.includes('闲时 $0.15/$0.003/$0.60 · 忙时 2×'),
    `model tooltip shows USD rate summary in ${tipEl.innerHTML}`,
  );
  for (const row of ['新输入', '缓存读取', '输出']) {
    assert.ok(tipEl.innerHTML.includes(row), `model tooltip breakdown includes ${row}`);
  }
  dispatchDocEvent(env, 'mouseout', { target: modelRow, relatedTarget: null });
  assert.equal(tipEl.hidden, true);
});

test('cursor-tip positioning mirrors upstream on GPT/OPC single-platform views and flips cleanly on enhanced 三端总览', async () => {
  const { html, js } = readUi();
  const env = makeFakeHubEnv({
    html,
    pricingPayload: samplePricingPayload(),
    diagPayload: sampleDiagPayload(),
    tokensPayload: sampleTokensPayload(),
  });
  env.context.window.innerWidth = 600;
  env.context.window.innerHeight = 400;
  vm.runInNewContext(js, env.context);
  await waitMs(40);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(40);

  const tipEl = env.elementsById.get('qh-cursor-tip');
  tipEl.offsetWidth = 240;
  tipEl.offsetHeight = 80;
  const dot = env.context.document.createElement('span');
  dot.dataset.tipKind = 'metric';
  dot.dataset.metric = 'weighted';
  const hoverAt = (x, y) => dispatchDocEvent(env, 'mouseover', { target: dot, clientX: x, clientY: y });

  // Enhanced (三端总览): flips left near right edge so width is never crushed.
  hoverAt(500, 200);
  assert.equal(tipEl.style.left, '248px');
  assert.equal(tipEl.style.top, '214px');
  hoverAt(100, 100);
  assert.equal(tipEl.style.left, '112px');
  assert.equal(tipEl.style.top, '114px');
  hoverAt(580, 380);
  assert.equal(tipEl.style.left, '328px');
  assert.equal(tipEl.style.top, '288px');

  // Single-platform GPT: exact upstream formula (clamped to right edge, centered above cursor).
  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(30);
  hoverAt(500, 200);
  assert.equal(tipEl.style.left, '352px');
  assert.equal(tipEl.style.top, '108px');
  hoverAt(500, 30);
  assert.equal(tipEl.style.top, '44px');

  // Single-platform OPC also uses the upstream peer formula.
  clickDataset(env, 'qh-subtabs-tokens', { subtab: 'opc' });
  await waitMs(30);
  hoverAt(50, 200);
  assert.equal(tipEl.style.left, '62px');
  assert.equal(tipEl.style.top, '108px');
});
