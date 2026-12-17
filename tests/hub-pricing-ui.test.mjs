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

function readUi() {
  return {
    html: fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8'),
    css: fs.readFileSync(path.join(UI_DIR, 'hub.css'), 'utf8'),
    js: fs.readFileSync(path.join(UI_DIR, 'hub.js'), 'utf8'),
  };
}

test('Task Package B UI assets: pricing drawer, DeepSeek pills, dual-tab currency sync and ignore/restore controls', () => {
  const { html, css, js } = readUi();

  // Tab 1 + Tab 2 entries
  for (const marker of [
    'id="qh-diag-curr-sw"',
    'id="qh-diag-fx-pill"',
    'id="qh-diag-ds-pill"',
    'id="qh-diag-pricing-btn"',
    'id="qh-ta-curr-sw"',
    'id="qh-ta-fx-pill"',
    'id="qh-ta-ds-pill"',
    'id="qh-ta-pricing-btn"',
    'data-ta-cur="USD"',
    'data-ta-cur="CNY"',
    '模型单价',
  ]) {
    assert.ok(html.includes(marker), `index.html must include ${marker}`);
  }

  // Pricing drawer markup
  for (const marker of [
    'id="qh-pricing-backdrop"',
    'id="qh-pricing-drawer"',
    'role="dialog"',
    'aria-modal="true"',
    '官方 API 模型单价',
    'id="qh-pricing-curr-sw"',
    'id="qh-pricing-fx-pill"',
    'id="qh-pricing-refresh"',
    '刷新目录',
    'id="qh-pricing-close"',
    'id="qh-pricing-status"',
    'id="qh-pricing-view-sw"',
    'data-pricing-view="active"',
    'data-pricing-view="all"',
    '在用模型',
    '全部已收录模型',
    'id="qh-pricing-search"',
    'id="qh-pricing-unit"',
    '每百万 Token（USD）',
    'id="qh-pricing-tbody"',
    '<th>模型</th>',
    '<th class="diag-num">输入</th>',
    '<th class="diag-num">缓读</th>',
    '<th class="diag-num">输出</th>',
    '<th>来源 / 档位</th>',
  ]) {
    assert.ok(html.includes(marker), `index.html pricing drawer missing ${marker}`);
  }

  // Ignored records collapsible bar
  for (const marker of ['id="qh-diag-ignored-bar"', 'id="qh-diag-ignored-toggle"', 'id="qh-diag-ignored-list"']) {
    assert.ok(html.includes(marker), `index.html ignored bar missing ${marker}`);
  }

  // JS wiring & labels
  for (const marker of [
    '/api/hub/pricing',
    'force=1',
    '/api/hub/ignored-records',
    '/api/hub/ignored-records/restore',
    'qh-diag-currency-v1',
    'deepseekStatus',
    'isOffPeak',
    '错峰 5 折',
    'DeepSeek 高峰',
    '中国节假日',
    'models.dev',
    '内置基线',
    '官方 API 等效价值',
    'rateSummary',
    'pricingPeriod',
    'longContextApplied',
    'longContextRate',
    '>272k',
    '官方基线',
    '自定义',
    '≈ 估算',
    '每 1M',
    '已忽略',
    'data-ignore-req',
    'data-restore-ignored',
    'Escape',
    'fmtUnitPrice',
    'fmtMoney',
    'syncCurrencyControls',
    'renderPricingDrawer',
    'buildRateSummaryTag',
  ]) {
    assert.ok(js.includes(marker), `hub.js missing ${marker}`);
  }
  assert.equal(js.includes('OPC · Zen 等效参考'), false, 'OPC Zen card must use 官方 API 等效价值 label');
  assert.equal(js.includes('免费层'), false, 'hub.js must avoid 免费层 per GLOSSARY.md');
  assert.equal(
    (js.match(/fmtUsdExact\(/g) || []).length,
    0,
    'Tab 2 monetary displays must use shared currency formatter, not fmtUsdExact',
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
    '.diag-price-pill',
    '.diag-ignore-btn',
    '.diag-ignored-bar',
    '.ta-rate-tag',
    '.ta-topbar-actions',
  ]) {
    assert.ok(css.includes(selector), `hub.css missing ${selector}`);
  }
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

function makeFakeHubEnv({ html, pricingPayload, diagPayload, tokensPayload }) {
  const elementsById = new Map();
  const docListeners = new Map();
  const intervals = [];
  const localStorageMap = new Map();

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

  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    elementsById.set(m[1], makeEl(m[1]));
  }

  const panelDiag = makeEl('p-diag', { panel: 'quota:diag-native' });
  const panelTokens = makeEl('p-tokens', { panel: 'tokens:native' });
  const panelReset = makeEl('p-reset', { panel: 'reset:main' });
  const panels = [panelDiag, panelTokens, panelReset];

  const currencyButtons = [
    makeEl('', { diagCur: 'USD' }),
    makeEl('', { diagCur: 'CNY' }),
    makeEl('', { taCur: 'USD' }),
    makeEl('', { taCur: 'CNY' }),
    makeEl('', { pricingCur: 'USD' }),
    makeEl('', { pricingCur: 'CNY' }),
  ];
  const pricingViewButtons = [
    makeEl('', { pricingView: 'active' }),
    makeEl('', { pricingView: 'all' }),
  ];
  const tabButtons = [
    makeEl('', { tab: 'quota' }),
    makeEl('', { tab: 'tokens' }),
    makeEl('', { tab: 'reset' }),
  ];
  const primaryTabsEl = elementsById.get('qh-primary-tabs');
  primaryTabsEl.querySelectorAll = (sel) => (sel === '[data-tab]' ? tabButtons : []);
  for (const id of ['qh-subtabs-quota', 'qh-subtabs-tokens', 'qh-subtabs-reset']) {
    elementsById.get(id).querySelectorAll = () => [];
  }

  function docQuerySelectorAll(sel) {
    if (sel === '.qh-panel') return panels;
    if (sel === '[data-diag-cur]') return currencyButtons.filter((b) => b.dataset.diagCur !== undefined);
    if (sel === '[data-ta-cur]') return currencyButtons.filter((b) => b.dataset.taCur !== undefined);
    if (sel === '[data-pricing-cur]') return currencyButtons.filter((b) => b.dataset.pricingCur !== undefined);
    if (sel === '[data-pricing-view]') return pricingViewButtons;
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
    addEventListener: () => {},
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => localStorageMap.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };

  function jsonResponse(obj) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(obj),
    };
  }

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
      return jsonResponse({ ok: true, quotaCards: [], summary: {}, items: [] });
    },
  };
  const fetchCalls = [];

  return {
    context,
    documentObj,
    docListeners,
    elementsById,
    localStorageMap,
    currencyButtons,
    tabButtons,
    primaryTabsEl,
    fetchCalls,
  };
}

test('hub.js runtime renders DeepSeek pills, pricing drawer dual-tier/long-context rows and shared CNY toggle', async () => {
  const { html, js } = readUi();
  const baseRate = { in: 0.15, cache: 0.003, out: 0.6, supportsOffPeak: true, peakRate: { in: 0.3, cache: 0.006, out: 1.2 }, offPeakRate: { in: 0.15, cache: 0.003, out: 0.6 }, longContextThreshold: null, longContextRate: null, approx: false, source: 'models.dev' };
  const pricingPayload = {
    ok: true,
    syncedAt: '2026-12-17T02:00:00.000Z',
    source: 'models.dev',
    stale: false,
    holidaySyncedAt: '2026-12-17T02:00:00.000Z',
    holidayYears: ['2026', '2027'],
    // Real backend payload shape: uses `offPeak` (isOffPeak is also returned).
    deepseekStatus: {
      offPeak: true,
      period: 'off_peak',
      reason: 'off_peak_hour',
      holidayName: null,
      nextTransitionAt: '2026-12-17T01:00:00.000Z',
    },
    activeModels: [
      {
        id: 'deepseek-v4.1-flash',
        canonicalId: 'deepseek-v4.1-flash',
        displayName: 'DeepSeek V4.1 Flash',
        provider: 'deepseek',
        platform: 'OPC · Zen',
        in: 0.15,
        cache: 0.003,
        cacheWrite: 0.15,
        out: 0.6,
        supportsOffPeak: true,
        peakRate: { in: 0.3, cache: 0.006, out: 1.2 },
        offPeakRate: { in: 0.15, cache: 0.003, out: 0.6 },
        longContextThreshold: null,
        longContextRate: null,
        approx: false,
        source: 'models.dev',
      },
      {
        id: 'gpt-6.3-astra',
        canonicalId: 'gpt-6.3-astra',
        displayName: 'GPT-6.3 Astra',
        provider: 'openai',
        platform: 'GPT',
        in: 8,
        cache: 0.4,
        cacheWrite: 10,
        out: 40,
        supportsOffPeak: false,
        peakRate: null,
        offPeakRate: null,
        longContextThreshold: 272000,
        longContextRate: { in: 16, cache: 0.8, cacheWrite: 20, out: 60 },
        approx: false,
        source: 'baseline',
      },
      {
        id: 'gemini-4-neon',
        canonicalId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        provider: 'google',
        platform: 'AGY',
        in: 3,
        cache: 0.15,
        cacheWrite: 3,
        out: 15,
        supportsOffPeak: false,
        peakRate: null,
        offPeakRate: null,
        longContextThreshold: null,
        longContextRate: null,
        approx: false,
        source: 'baseline',
      },
      // Duplicate platform+canonicalId entry must not inflate the active model count badge.
      {
        id: 'openai/gpt-6.3-astra',
        canonicalId: 'gpt-6.3-astra',
        displayName: 'GPT-6.3 Astra',
        provider: 'openai',
        platform: 'GPT',
        in: 8,
        cache: 0.4,
        cacheWrite: 10,
        out: 40,
        supportsOffPeak: false,
        peakRate: null,
        offPeakRate: null,
        longContextThreshold: 272000,
        longContextRate: { in: 16, cache: 0.8, cacheWrite: 20, out: 60 },
        approx: false,
        source: 'baseline',
      },
    ],
    allModels: [],
    fx: { rate: 6.71, mode: 'live', stale: false },
  };
  const diagPayload = {
    ok: true,
    scope: 'all',
    rangePreset: 'all',
    quotaCards: [],
    summary: {
      totalCalls: 1,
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
    pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
    ignoredRecords: [{ id: 'old-ignored-1', model: 'gemini-3-pro', platform: 'agy', note: '', ignoredAt: '2026-12-01T00:00:00.000Z' }],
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
  const tokensPayload = {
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

  const env = makeFakeHubEnv({ html, pricingPayload, diagPayload, tokensPayload });
  vm.runInNewContext(js, env.context);
  await new Promise((r) => setTimeout(r, 40));

  // DeepSeek live status pill in Tab 1 reflects isOffPeak
  const diagDsPill = env.elementsById.get('qh-diag-ds-pill');
  assert.equal(diagDsPill.textContent, 'DeepSeek 错峰 5 折');
  assert.ok(diagDsPill.className.includes('is-offpeak'));
  assert.ok(String(diagDsPill.title).includes('工作日 09-12 / 14-18'));

  // Tab 1 inline pricing pills + ignore button + ignored bar
  const diagTbody = env.elementsById.get('qh-diag-tbody').innerHTML;
  assert.ok(diagTbody.includes('错峰 5 折'), 'diag row should show 错峰 5 折 pill');
  assert.ok(diagTbody.includes('>272k'), 'diag row should show >272k pill');
  assert.ok(diagTbody.includes('>200k'), 'diag row should show dynamic >200k pill from longContextThreshold');
  assert.ok(diagTbody.includes('data-ignore-req="msg-rec-1"'), 'OPC row should expose ignore button');
  assert.ok(diagTbody.includes('单价：入 $0.15 / 缓 $0.003 / 出 $0.60 每 1M'), 'cost tooltip must include applied unit rate');
  const ignoredToggle = env.elementsById.get('qh-diag-ignored-toggle');
  assert.equal(env.elementsById.get('qh-diag-ignored-bar').hidden, false);
  assert.equal(ignoredToggle.textContent, '已忽略 1 条记录 · 管理/恢复');

  // Open pricing drawer
  const openBtn = env.elementsById.get('qh-diag-pricing-btn');
  openBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(env.elementsById.get('qh-pricing-drawer').hidden, false);
  assert.equal(env.elementsById.get('qh-pricing-unit').textContent, '每百万 Token（USD）');
  const pricingBody = env.elementsById.get('qh-pricing-tbody').innerHTML;
  assert.ok(pricingBody.includes('AGY'), 'active view should group AGY');
  assert.ok(pricingBody.includes('GPT'), 'active view should group GPT');
  assert.ok(pricingBody.includes('OPC'), 'active view should group OPC');
  assert.ok(pricingBody.includes('错峰 5 折'));
  assert.ok(pricingBody.includes('高峰'));
  assert.ok(pricingBody.includes('$0.003'), 'sub-cent cache rate must stay $0.003');
  assert.ok(pricingBody.includes('$0.006'), 'peak sub-cent cache rate must stay $0.006');
  assert.ok(pricingBody.includes('>272k'), 'long-context tier line must show >272k');
  assert.ok(pricingBody.includes('入 $16.00 / 缓 $0.80 / 出 $60.00'), 'long-context tier line rates');
  assert.ok(pricingBody.includes('models.dev'));
  assert.ok(pricingBody.includes('官方基线'));
  assert.ok(
    env.elementsById.get('qh-pricing-foot').textContent.includes('共 3 个模型'),
    'active model count must be computed after platform+canonicalId deduplication',
  );
  const statusHtml = env.elementsById.get('qh-pricing-status').innerHTML;
  assert.ok(statusHtml.includes('models.dev · 同步于'));
  assert.ok(statusHtml.includes('中国节假日 2026–2027 · 已同步'));
  assert.ok(statusHtml.includes('当前 DeepSeek 错峰 5 折'));

  // Switching currency in drawer syncs Tab 2 toggle, localStorage and pricing table
  const sw = env.elementsById.get('qh-pricing-curr-sw');
  const cnyBtn = env.currencyButtons.find((b) => b.dataset.pricingCur === 'CNY');
  sw.dispatch('click', { target: cnyBtn });
  assert.equal(env.localStorageMap.get('qh-diag-currency-v1'), 'CNY');
  assert.equal(env.elementsById.get('qh-pricing-unit').textContent, '每百万 Token（CNY）');
  const pricingBodyCny = env.elementsById.get('qh-pricing-tbody').innerHTML;
  assert.ok(pricingBodyCny.includes('¥0.020'), 'CNY cache rate should be ¥0.020');
  const taCnyBtn = env.currencyButtons.find((b) => b.dataset.taCur === 'CNY');
  assert.equal(taCnyBtn.classList.contains('active'), true);
  const diagCnyBtn = env.currencyButtons.find((b) => b.dataset.diagCur === 'CNY');
  assert.equal(diagCnyBtn.classList.contains('active'), true);

  // Switch to Tab 2: topbar pill + model rate summary tag use shared CNY currency
  const tokensTabBtn = env.tabButtons.find((b) => b.dataset.tab === 'tokens');
  env.primaryTabsEl.dispatch('click', { target: tokensTabBtn });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(env.elementsById.get('qh-ta-ds-pill').textContent, 'DeepSeek 错峰 5 折');
  const taPanel = env.elementsById.get('qh-ta-tab-panel').innerHTML;
  assert.ok(taPanel.includes('ta-rate-tag'), 'Tab 2 model row should show rate summary tag');
  assert.ok(taPanel.includes('错峰 ¥1.01/¥0.020/¥4.03'), `unexpected CNY rate tag in ${taPanel}`);
  assert.ok(env.elementsById.get('qh-ta-kpi-grid').innerHTML.includes('¥0.08'), 'Tab 2 KPI cost pill should use CNY');

  // Hovered day detail re-renders in the shared currency when switching currencies.
  const hmWrap = env.elementsById.get('qh-ta-heatmap-wrap');
  const hmCell = env.context.document.createElement('i');
  hmCell.dataset.hmDate = '2026-12-15';
  hmWrap.dispatch('mouseover', { target: hmCell });
  const detailEl = env.elementsById.get('qh-ta-day-detail');
  assert.ok(detailEl.textContent.includes('¥'), 'day detail should render hovered day in CNY');

  // Refresh catalog (force=1) also reloads loaded diag/tokens views.
  const diagCallsBefore = env.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length;
  const tokenCallsBefore = env.fetchCalls.filter((u) => u.includes('/api/hub/tokens')).length;
  env.elementsById.get('qh-pricing-refresh').dispatch('click');
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(env.fetchCalls.some((u) => u.includes('/api/hub/pricing?force=1')));
  assert.ok(
    env.fetchCalls.filter((u) => u.includes('/api/hub/diag')).length > diagCallsBefore,
    'force pricing refresh should reload loaded diag view',
  );
  assert.ok(
    env.fetchCalls.filter((u) => u.includes('/api/hub/tokens')).length > tokenCallsBefore,
    'force pricing refresh should reload loaded tokens view',
  );
});

test('pricing drawer traps focus, restores focus, and refreshes DeepSeek status on visibilitychange', async () => {
  const { html, js } = readUi();
  const pricingPayload = {
    ok: true,
    deepseekStatus: { offPeak: false, period: 'peak', reason: 'peak_hour' },
    activeModels: [],
    allModels: [],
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
  assert.equal(env.elementsById.get('qh-diag-ds-pill').textContent, 'DeepSeek 高峰');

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
