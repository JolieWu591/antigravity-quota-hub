import assert from 'node:assert/strict';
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

/* ------------------------------------------------------------------ */
/* Upstream drift API fixtures (strictly read-only payloads)          */
/* ------------------------------------------------------------------ */

function cleanDriftPayload() {
  return {
    ok: true,
    readOnly: true,
    schemaVersion: 1,
    status: 'clean',
    baselineUpdatedAt: '2026-12-21T05:00:00.000Z',
    checkedAt: '2026-12-21T06:00:00.000Z',
    summary: { totalPlugins: 3, installedCount: 3, cleanCount: 3, driftedCount: 0, notInstalledCount: 0 },
    plugins: [
      {
        id: 'quota_bar_pro',
        displayName: 'QUOTA_BAR_PRO / 主题配额皮肤',
        installed: true,
        status: 'clean',
        versionBefore: '2.4.0',
        versionAfter: '2.4.0',
        versionChanged: false,
        changedSurfaces: [],
        alignmentPlan: [],
      },
      {
        id: 'chuanban_diag',
        displayName: 'chuanban-diag（Antigravity 原版诊断）',
        installed: true,
        status: 'clean',
        versionBefore: '3.1.0',
        versionAfter: '3.1.0',
        versionChanged: false,
        changedSurfaces: [],
        alignmentPlan: [],
      },
      {
        id: 'chuanban_token_analytics',
        displayName: 'chuanban-token-analytics（Antigravity 原版统计）',
        installed: true,
        status: 'clean',
        versionBefore: '6.4.0',
        versionAfter: '6.4.0',
        versionChanged: false,
        changedSurfaces: [],
        alignmentPlan: [],
      },
    ],
    reportText: '上游第三方插件与基准指纹一致（已安装 3 个，全部匹配）；本次检查严格只读，未修改任何文件。',
    copyPrompt: '',
  };
}

function driftedDriftPayload() {
  return {
    ok: true,
    readOnly: true,
    schemaVersion: 1,
    status: 'drifted',
    baselineUpdatedAt: '2026-12-21T05:00:00.000Z',
    checkedAt: '2026-12-21T06:00:00.000Z',
    summary: { totalPlugins: 3, installedCount: 3, cleanCount: 2, driftedCount: 1, notInstalledCount: 0 },
    plugins: [
      {
        id: 'chuanban_token_analytics',
        displayName: 'chuanban-token-analytics（Antigravity 原版统计）',
        installed: true,
        status: 'drifted',
        versionBefore: '6.3.19',
        versionAfter: '6.4.0',
        versionChanged: true,
        changedSurfaces: [
          {
            id: 'token_ui_css',
            relativePath: 'chuanban-token-analytics/sidecars/token_analytics/styles.css',
            kind: 'css',
            presentChanged: false,
            hashChanged: true,
            signatureChanges: [
              { field: 'selectors', added: ['.cursor-tip-badge'], removed: [] },
              { field: 'cssVars', added: ['--ta-tip-radius'], removed: [] },
            ],
            addedSelectors: ['.cursor-tip-badge'],
            removedSelectors: [],
            addedCssVars: ['--ta-tip-radius'],
            removedCssVars: [],
          },
          {
            id: 'token_server',
            relativePath: 'chuanban-token-analytics/sidecars/token_analytics/main.mjs',
            kind: 'js',
            presentChanged: false,
            hashChanged: true,
            signatureChanges: [{ field: 'apiRoutes', added: ['/api/export'], removed: [] }],
            addedApiRoutes: ['/api/export'],
            removedApiRoutes: [],
          },
        ],
        alignmentPlan: [
          {
            targetFile: 'sidecar/ui/hub.css',
            reasons: ['chuanban-token-analytics/sidecars/token_analytics/styles.css'],
            advices: ['核对 .cursor-tip 悬浮气泡规范（.tt-title/.tt-formula/.tt-desc）是否需要同步。'],
          },
          {
            targetFile: 'sidecar/lib/embed-proxy.mjs',
            reasons: ['chuanban-token-analytics/sidecars/token_analytics/main.mjs'],
            advices: ['核对 EMBED_TARGETS.token 的 apiRoutes 白名单是否放行 /api/exports 对应路由。'],
          },
        ],
      },
      {
        id: 'quota_bar_pro',
        displayName: 'QUOTA_BAR_PRO / 主题配额皮肤',
        installed: true,
        status: 'clean',
        versionBefore: '2.4.0',
        versionAfter: '2.4.0',
        versionChanged: false,
        changedSurfaces: [],
        alignmentPlan: [],
      },
      {
        id: 'chuanban_diag',
        displayName: 'chuanban-diag（Antigravity 原版诊断）',
        installed: true,
        status: 'clean',
        versionBefore: '3.1.0',
        versionAfter: '3.1.0',
        versionChanged: false,
        changedSurfaces: [],
        alignmentPlan: [],
      },
    ],
    reportText: '检测到上游第三方插件变化（chuanban_token_analytics）；本次检测严格只读，未修改任何文件。',
    copyPrompt:
      '以下是上游第三方插件变化检测报告：\n检测到上游第三方插件变化（chuanban_token_analytics）\n请先逐项帮我核对哪些改动需要同步。',
  };
}

/* ------------------------------------------------------------------ */
/* Lightweight VM/DOM sandbox for sidecar/ui/hub.js                    */
/* ------------------------------------------------------------------ */

function makeDriftEnv({ driftPayload }) {
  const { html, js } = readUi();
  const elementsById = new Map();
  const docListeners = new Map();
  const windowListeners = new Map();
  const localStorageMap = new Map();
  const fetchCalls = [];
  const acceptCalls = [];
  const copiedTexts = [];
  let currentDriftPayload = driftPayload;
  let driftFetchHandler = null;
  let acceptHandler = null;
  let clipboardReject = false;
  let execCommandResult = false;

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
        if (String(k).startsWith('data-')) {
          const camel = String(k)
            .slice(5)
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          el.dataset[camel] = String(v);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatch(t, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of [...(listeners.get(t) || [])]) fn(event);
        return event;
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
      appendChild() {},
      removeChild() {},
      select() {},
      focus() {
        documentObj.activeElement = el;
      },
    };
    return el;
  }

  for (const m of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const tag = m[0];
    const id = m[1];
    const data = {};
    for (const dm of tag.matchAll(/\bdata-([a-z-]+)="([^"]*)"/g)) {
      const camel = dm[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      data[camel] = dm[2];
    }
    const el = makeEl(id, data);
    if (/\shidden(?=[\s>])/.test(tag)) el.hidden = true;
    for (const dm of tag.matchAll(/\bdata-([a-z-]+)="([^"]*)"/g)) {
      el.setAttribute(`data-${dm[1]}`, dm[2]);
    }
    elementsById.set(id, el);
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
  const tabButtons = [makeEl('', { tab: 'quota' }), makeEl('', { tab: 'tokens' }), makeEl('', { tab: 'reset' })];
  const primaryTabsEl = elementsById.get('qh-primary-tabs');
  primaryTabsEl.querySelectorAll = (sel) => (sel === '[data-tab]' ? tabButtons : []);
  const subTabButtons = {
    quota: ['all', 'agy-diag', 'gpt', 'opc'].map((subtab) => makeEl('', { subtab })),
    tokens: ['all', 'agy-token', 'gpt', 'opc'].map((subtab) => makeEl('', { subtab })),
    reset: ['codex', 'antigravity'].map((subtab) => makeEl('', { subtab })),
  };
  for (const [groupKey, btns] of Object.entries(subTabButtons)) {
    elementsById.get(`qh-subtabs-${groupKey}`).querySelectorAll = (sel) => (sel === '[data-subtab]' ? btns : []);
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
    execCommand: (cmd) => (cmd === 'copy' ? execCommandResult : false),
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
      removeItem: (k) => localStorageMap.delete(k),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    scrollTo: () => {},
  };

  const jsonResponse = (obj) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(obj),
  });

  const pricingPayload = {
    ok: true,
    syncedAt: '2026-12-21T02:00:00.000Z',
    fx: { rate: 7.1, mode: 'live', stale: false },
    deepseekStatus: { offPeak: true, period: 'off_peak', reason: 'off_peak_hour', holidayName: null },
    allModels: [],
    activeModels: [],
    subscriptions: {
      AGY: { id: 'AGY', name: 'Antigravity', subtitle: 'Google AI Pro', models: [] },
      GPT: { id: 'GPT', name: 'Codex', subtitle: 'ChatGPT Plus', models: [] },
      OPC: { id: 'OPC', name: 'OpenCode', subtitle: 'OpenCode Go / Zen', models: [] },
    },
    providers: [],
  };
  const diagPayload = {
    ok: true,
    scope: 'all',
    rangePreset: '1h',
    quotaCards: [],
    summary: {
      totalCalls: 0,
      totalCostUsd: 0,
      compactionCalls: 0,
      cacheDropCalls: 0,
      avgCacheRate: null,
      inTok: 0,
      cacheRead: 0,
      outTok: 0,
    },
    facets: { projects: [], models: [] },
    pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 1 },
    items: [],
    fx: { rate: 7.1, mode: 'live', stale: false },
  };
  const tokensPayload = { ok: true, generatedAt: '2026-12-21T02:00:00.000Z', view: { kpi: {}, daily: [], pools: [], models: [], scenarios: [], projects: [], topConversations: [] } };

  const context = {
    window: windowObj,
    document: documentObj,
    navigator: {
      clipboard: {
        writeText: async (text) => {
          if (clipboardReject) throw new Error('clipboard denied');
          copiedTexts.push(String(text));
        },
      },
    },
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
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async (url, options = {}) => {
      const s = String(url);
      fetchCalls.push(s);
      if (s.includes('/api/hub/upstream-drift/accept-baseline')) {
        const method = String(options?.method || 'GET').toUpperCase();
        let body = null;
        try {
          body = options?.body ? JSON.parse(String(options.body)) : null;
        } catch {}
        acceptCalls.push({ url: s, method, body, headers: options?.headers || {} });
        if (acceptHandler) return acceptHandler({ url: s, method, body, options });
        return jsonResponse({
          ok: true,
          changed: true,
          sourceBaselineSynced: true,
          drift: cleanDriftPayload(),
        });
      }
      if (s.includes('/api/hub/upstream-drift')) {
        if (driftFetchHandler) return driftFetchHandler(s);
        return jsonResponse(currentDriftPayload);
      }
      if (s.includes('/api/hub/pricing')) return jsonResponse(pricingPayload);
      if (s.includes('/api/hub/diag')) return jsonResponse(diagPayload);
      if (s.includes('/api/hub/tokens')) return jsonResponse(tokensPayload);
      if (s.includes('/api/reset-monitor')) return jsonResponse({ ok: true, banner: null, sync: {}, stats: {}, calendar: null, events: [] });
      return jsonResponse({ ok: true, cards: [], events: [], dismissedEvents: [], items: [], quotaCards: [], summary: {} });
    },
  };

  vm.runInNewContext(js, context);

  return {
    context,
    documentObj,
    elementsById,
    docListeners,
    windowListeners,
    fetchCalls,
    acceptCalls,
    copiedTexts,
    primaryTabsEl,
    tabButtons,
    subTabButtons,
    setDriftPayload: (payload) => {
      currentDriftPayload = payload;
    },
    setDriftFetchHandler: (fn) => {
      driftFetchHandler = fn;
    },
    setAcceptHandler: (fn) => {
      acceptHandler = fn;
    },
    setClipboardReject: (v) => {
      clipboardReject = Boolean(v);
    },
    setExecCommandResult: (v) => {
      execCommandResult = Boolean(v);
    },
    driftFetches: () =>
      fetchCalls.filter((u) => u.includes('/api/hub/upstream-drift') && !u.includes('/accept-baseline')),
    dispatchDocument: (type, ev = {}) => {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    },
  };
}

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* Seam 3 UI tests                                                     */
/* ------------------------------------------------------------------ */

test('Seam 3: clean upstream drift response keeps #qh-drift-badge hidden with zero visual footprint', async () => {
  const env = makeDriftEnv({ driftPayload: cleanDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  const drawer = env.elementsById.get('qh-drift-drawer');
  assert.ok(badge, 'index.html must declare #qh-drift-badge');
  assert.ok(drawer, 'index.html must declare #qh-drift-drawer');

  // Boot fetched the read-only drift endpoint without force.
  const driftFetches = env.driftFetches();
  assert.equal(driftFetches.length, 1, 'boot performs exactly one cached drift check');
  assert.equal(driftFetches[0], '/api/hub/upstream-drift', 'boot must hit the cached read-only endpoint, never ?force=1');
  assert.equal(driftFetches.some((u) => u.includes('force=1')), false);

  // Clean => zero footprint.
  assert.equal(badge.hidden, true, 'badge must stay hidden when status=clean');
  assert.equal(badge.textContent, '', 'hidden badge must carry no stray copy');
  assert.equal(drawer.hidden, true, 'drawer stays hidden until user opens it');
  assert.equal(env.elementsById.get('qh-drift-backdrop').hidden, true);
});

test('Seam 3: drifted response reveals badge with data-qh-tip tooltip copy and zero native title attributes', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  assert.equal(badge.hidden, false, 'badge must become visible when driftedCount > 0');
  assert.equal(badge.textContent, '上游有更新 (1)');

  const tipAttr = badge.getAttribute('data-qh-tip') || '';
  assert.ok(tipAttr.includes('chuanban-token-analytics'), 'data-qh-tip must preview the drifted plugin name');
  assert.ok(tipAttr.includes('v6.3.19') && tipAttr.includes('v6.4.0'), 'data-qh-tip must preview the version delta');
  assert.equal(badge.getAttribute('title'), null, 'badge must never use native title');

  // Hovering the badge feeds the unified #qh-cursor-tip with structured content.
  env.dispatchDocument('mouseover', { target: badge, clientX: 120, clientY: 120 });
  const tip = env.elementsById.get('qh-cursor-tip');
  assert.equal(tip.hidden, false, 'hovering the badge must show the unified #qh-cursor-tip');
  assert.ok(tip.innerHTML.includes('上游有更新 (1)'), 'cursor tip must show drifted summary title');
  assert.ok(tip.innerHTML.includes('chuanban-token-analytics'), 'cursor tip must list the drifted plugin');
  assert.ok(tip.innerHTML.includes('v6.3.19') && tip.innerHTML.includes('v6.4.0'), 'cursor tip must list the version delta');
  assert.ok(tip.innerHTML.includes('不改代码'), 'cursor tip must state no-code-edit boundary');
  env.dispatchDocument('mouseout', { target: badge });
  assert.equal(tip.hidden, true, 'mouseout hides the cursor tip');

  // Source markup for the drift surfaces contains zero native title="..." attributes.
  const { html } = readUi();
  const badgeChunk = html.slice(html.indexOf('id="qh-drift-badge"') - 40, html.indexOf('</button>', html.indexOf('id="qh-drift-badge"')) + 9);
  assert.ok(badgeChunk.includes('data-qh-tip='));
  assert.equal(/\stitle\s*=/.test(badgeChunk), false, 'badge markup must not use title=');
  const drawerChunk = html.slice(html.indexOf('id="qh-drift-drawer"'), html.indexOf('</aside>', html.indexOf('id="qh-drift-drawer"')) + 8);
  assert.equal(/\stitle\s*=/.test(drawerChunk), false, 'drift drawer markup must not use title=');
});

test('Seam 3: clicking #qh-drift-badge opens strictly read-only drawer with version delta, diffs and alignment targets', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  const drawer = env.elementsById.get('qh-drift-drawer');
  const backdrop = env.elementsById.get('qh-drift-backdrop');
  const shell = env.elementsById.get('qh-shell');
  const banner = env.elementsById.get('qh-drift-banner');
  const body = env.elementsById.get('qh-drift-body');

  badge.dispatch('click');
  await wait(10);

  assert.equal(drawer.hidden, false, 'clicking the badge opens #qh-drift-drawer');
  assert.equal(backdrop.hidden, false, 'opening the drawer reveals the backdrop');
  assert.equal(shell.inert, true, 'shell becomes inert while drawer is open');
  assert.equal(drawer.getAttribute('title'), null);
  assert.equal(/\stitle\s*=/.test(`${banner.innerHTML}${body.innerHTML}`), false, 'rendered drawer must emit zero native title attributes');

  // Banner states safety note + timestamps + summary.
  assert.ok(banner.innerHTML.includes('安全提示'), 'banner must state safety note');
  assert.ok(banner.innerHTML.includes('绝不自动修改任何业务代码或第三方插件'), 'banner must promise no code edits');
  assert.ok(banner.innerHTML.includes('检测于'), 'banner must include checkedAt');
  assert.ok(banner.innerHTML.includes('基准保存于'), 'banner must include baselineUpdatedAt');
  assert.ok(banner.innerHTML.includes('检测到 1 个第三方上游插件有变化'), 'banner must summarize drifted count');

  // Plugin card: version delta, changed surfaces, semantic diffs, alignment targets.
  const html = body.innerHTML;
  assert.ok(html.includes('chuanban-token-analytics（Antigravity 原版统计）'), 'plugin displayName must render');
  assert.ok(html.includes('v6.3.19 → v6.4.0'), 'version delta must render');
  assert.ok(html.includes('第三方改了哪里'), 'changed-surfaces section heading must render');
  assert.ok(html.includes('chuanban-token-analytics/sidecars/token_analytics/styles.css'), 'CSS surface path must render');
  assert.ok(html.includes('chuanban-token-analytics/sidecars/token_analytics/main.mjs'), 'main.mjs surface path must render');
  assert.ok(html.includes('.cursor-tip-badge'), 'added selector diff must render');
  assert.ok(html.includes('--ta-tip-radius'), 'added CSS variable diff must render');
  assert.ok(html.includes('/api/export'), 'added API route diff must render');
  assert.ok(html.includes('自有插件若要对齐'), 'alignment section heading must render');
  assert.ok(html.includes('sidecar/ui/hub.css'), 'owned CSS target must render');
  assert.ok(html.includes('sidecar/lib/embed-proxy.mjs'), 'owned proxy target must render');
  assert.ok(html.includes('核对 .cursor-tip 悬浮气泡规范'), 'alignment advice must render');
  assert.ok(html.includes('其余已对齐'), 'clean plugins must be summarized');
  assert.ok(html.includes('QUOTA_BAR_PRO / 主题配额皮肤'), 'clean plugin name listed in summary');

  // Rendered drift body stays read-only: zero buttons and zero auto-code-edit actions.
  assert.equal(html.includes('<button'), false, 'rendered drift body must not add any action buttons');
  assert.equal(/自动修复|应用修改|自动修改/.test(html), false, 'drift body must not offer auto-code-edit actions');
  const { html: pageHtml } = readUi();
  const drawerChunk = pageHtml.slice(pageHtml.indexOf('id="qh-drift-drawer"'), pageHtml.indexOf('</aside>', pageHtml.indexOf('id="qh-drift-drawer"')) + 8);
  const buttons = [...drawerChunk.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((m) => m[0]);
  assert.equal(buttons.length, 5, 'drift drawer has exactly recheck / close / copy / accept / accept-cancel buttons');
  for (const id of [
    'qh-drift-recheck',
    'qh-drift-close',
    'qh-drift-copy',
    'qh-drift-accept',
    'qh-drift-accept-cancel',
  ]) {
    assert.ok(buttons.some((b) => b.includes(`id="${id}"`)), `drift drawer missing button #${id}`);
  }
  assert.equal(/\stitle\s*=/.test(drawerChunk), false, 'drift drawer must contain zero native title attributes');
});

test('Seam 3: #qh-drift-copy copies copyPrompt via clipboard and shows 已复制 feedback', async () => {
  const payload = driftedDriftPayload();
  const env = makeDriftEnv({ driftPayload: payload });
  await wait(40);

  env.elementsById.get('qh-drift-badge').dispatch('click');
  await wait(10);

  const copyBtn = env.elementsById.get('qh-drift-copy');
  const statusEl = env.elementsById.get('qh-drift-copy-status');
  assert.equal(copyBtn.disabled, false, 'copy button is enabled when copyPrompt is present');

  copyBtn.dispatch('click');
  await wait(20);

  assert.deepEqual(env.copiedTexts, [payload.copyPrompt], 'clicking copy must write copyPrompt to the clipboard');
  assert.ok(statusEl.textContent.includes('已复制'), `copy feedback must show 已复制, got: ${statusEl.textContent}`);
});

test('Seam 3: #qh-drift-recheck forces ?force=1 and refreshes drawer + badge (clean hides badge)', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  const drawer = env.elementsById.get('qh-drift-drawer');
  const banner = env.elementsById.get('qh-drift-banner');
  const body = env.elementsById.get('qh-drift-body');
  const recheckBtn = env.elementsById.get('qh-drift-recheck');
  const copyBtn = env.elementsById.get('qh-drift-copy');

  assert.equal(badge.hidden, false);
  badge.dispatch('click');
  await wait(10);
  assert.equal(drawer.hidden, false);

  const beforeCalls = env.driftFetches().length;
  env.setDriftPayload(cleanDriftPayload());
  recheckBtn.dispatch('click');
  await wait(40);

  const driftFetches = env.driftFetches();
  assert.equal(driftFetches.length, beforeCalls + 1, 'recheck triggers exactly one new drift request');
  assert.equal(driftFetches.at(-1), '/api/hub/upstream-drift?force=1', 'recheck must force a fresh read-only scan');

  assert.equal(badge.hidden, true, 'badge hides after recheck returns clean');
  assert.equal(drawer.hidden, false, 'drawer stays open while refreshed content renders');
  assert.ok(banner.innerHTML.includes('与基准一致'), 'banner reflects clean status after recheck');
  assert.ok(body.innerHTML.includes('无需对齐'), 'body reflects clean status after recheck');
  assert.equal(copyBtn.disabled, true, 'copy button disables when clean payload carries no copyPrompt');
  assert.equal(recheckBtn.disabled, false, 'recheck button re-enables after response');
  assert.equal(recheckBtn.textContent, '重新检测');
});

test('Seam 3: Escape and primary tab switches close #qh-drift-drawer cleanly and restore inert state', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  const drawer = env.elementsById.get('qh-drift-drawer');
  const backdrop = env.elementsById.get('qh-drift-backdrop');
  const shell = env.elementsById.get('qh-shell');

  // Escape closes the drawer and clears inert.
  badge.dispatch('click');
  await wait(10);
  assert.equal(drawer.hidden, false);
  assert.equal(shell.inert, true);
  env.dispatchDocument('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(drawer.hidden, true, 'Escape closes #qh-drift-drawer');
  assert.equal(backdrop.hidden, true, 'Escape hides the drift backdrop');
  assert.equal(shell.inert, false, 'closing the drift drawer releases shell inert');
  assert.equal(drawer.hidden, true);

  // Backdrop click and close button also work.
  badge.dispatch('click');
  await wait(5);
  backdrop.dispatch('click');
  assert.equal(drawer.hidden, true, 'backdrop click closes #qh-drift-drawer');
  assert.equal(shell.inert, false);
  badge.dispatch('click');
  await wait(5);
  env.elementsById.get('qh-drift-close').dispatch('click');
  assert.equal(drawer.hidden, true, 'close button closes #qh-drift-drawer');

  // Switching primary tab closes the drawer and leaves shell usable.
  badge.dispatch('click');
  await wait(5);
  assert.equal(drawer.hidden, false);
  const tokensTab = env.tabButtons.find((b) => b.dataset.tab === 'tokens');
  env.primaryTabsEl.dispatch('click', { target: tokensTab });
  await wait(20);
  assert.equal(drawer.hidden, true, 'switching primary tab closes #qh-drift-drawer');
  assert.equal(backdrop.hidden, true);
  assert.equal(shell.inert, false, 'tab switch leaves shell non-inert');
});

test('Seam 3: hub.css defines hidden-when-clean badge + read-only drawer without altering topbar geometry', () => {
  const { css } = readUi();

  const badgeBlock = (css.match(/\.qh-drift-badge\s*\{[^}]*\}/) || [''])[0];
  assert.ok(badgeBlock, 'hub.css must define .qh-drift-badge');
  for (const decl of ['display: inline-flex', 'align-items: center', 'gap: 4px', 'color: var(--qh-warn)']) {
    assert.ok(badgeBlock.includes(decl), `.qh-drift-badge missing ${decl}`);
  }
  const badgeHiddenBlock = (css.match(/\.qh-drift-badge\[hidden\]\s*\{[^}]*\}/) || [''])[0];
  assert.ok(badgeHiddenBlock, 'hub.css must define .qh-drift-badge[hidden]');
  assert.ok(badgeHiddenBlock.includes('display: none'));

  const backdropBlock = (css.match(/\.qh-drift-backdrop\s*\{[^}]*\}/) || [''])[0];
  assert.ok(backdropBlock, 'hub.css must define .qh-drift-backdrop');
  for (const decl of ['position: fixed', 'inset: 0', 'z-index: 50', 'background: rgba(0, 0, 0, 0.44)']) {
    assert.ok(backdropBlock.includes(decl), `.qh-drift-backdrop missing ${decl}`);
  }

  const drawerBlock = (css.match(/\.qh-drift-drawer\s*\{[^}]*\}/) || [''])[0];
  assert.ok(drawerBlock, 'hub.css must define .qh-drift-drawer');
  for (const decl of [
    'position: fixed',
    'top: 0',
    'right: 0',
    'bottom: 0',
    'z-index: 55',
    'width: min(720px, 100vw)',
    'background: var(--qh-card)',
    'border-left: 1px solid var(--qh-border)',
    'box-shadow: -10px 0 32px rgba(0, 0, 0, 0.24)',
    'overflow: hidden',
  ]) {
    assert.ok(drawerBlock.includes(decl), `.qh-drift-drawer missing ${decl}`);
  }
  assert.ok(drawerBlock.includes('flex-direction: column'), '.qh-drift-drawer must lay out children in a column');
  assert.ok(css.includes('html.is-pane .qh-drift-drawer'), 'pane responsive width rule must exist');
  for (const sel of [
    '.qh-drift-head',
    '.qh-drift-ro-pill',
    '.qh-drift-banner',
    '.qh-drift-body',
    '.qh-drift-card',
    '.qh-drift-section',
    '.qh-drift-diff-chip',
    '.qh-drift-target-file',
    '.qh-drift-foot',
  ]) {
    assert.ok(css.includes(sel), `hub.css missing ${sel}`);
  }

  // Existing topbar geometry rules must be untouched by the drift UI additions.
  const normalize = (text) => text.replace(/\s+/g, ' ').trim();
  const diagTopbar = (css.match(/\.diag-topbar\s*\{[^}]*\}/) || [''])[0];
  const taTopbarRow = (css.match(/\.ta-topbar-row\s*\{[^}]*\}/) || [''])[0];
  assert.equal(
    normalize(diagTopbar),
    '.diag-topbar { padding: 0; min-height: 40px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; min-width: 0; }',
    '.diag-topbar geometry must remain unchanged',
  );
  assert.equal(
    normalize(taTopbarRow),
    '.ta-topbar-row { padding: 0; min-height: 40px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; min-width: 0; }',
    '.ta-topbar-row geometry must remain unchanged',
  );
  assert.equal(diagTopbar.includes('drift') || taTopbarRow.includes('drift'), false);
});

test('Seam 3 (H2/#8): drift drawer pins head/banner/foot and scrolls long reports inside .qh-drift-body', () => {
  const { css } = readUi();
  const block = (sel) => (css.match(new RegExp(`\\${sel}\\s*\\{[^}]*\\}`)) || [''])[0];

  const headBlock = block('.qh-drift-head');
  const bannerBlock = block('.qh-drift-banner');
  const bodyBlock = block('.qh-drift-body');
  const footBlock = block('.qh-drift-foot');
  assert.ok(headBlock.includes('flex-shrink: 0'), '.qh-drift-head must not shrink');
  assert.ok(bannerBlock.includes('flex-shrink: 0'), '.qh-drift-banner must not shrink');
  assert.ok(footBlock.includes('flex-shrink: 0'), '.qh-drift-foot must have flex-shrink: 0');
  assert.ok(bodyBlock.includes('overflow-y: auto'), '.qh-drift-body must scroll vertically');
  assert.ok(bodyBlock.includes('min-height: 0'), '.qh-drift-body must have min-height: 0');
  assert.ok(/\bflex\s*:/.test(bodyBlock), '.qh-drift-body must declare flex');
  assert.ok(bodyBlock.includes('overscroll-behavior: contain'), '.qh-drift-body must contain overscroll');
});

test('Seam 3 (H2/#9): recheck failure preserves last snapshot + badge, warns inline, disables stale copy, and recovers on retry', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  const drawer = env.elementsById.get('qh-drift-drawer');
  const banner = env.elementsById.get('qh-drift-banner');
  const body = env.elementsById.get('qh-drift-body');
  const copyBtn = env.elementsById.get('qh-drift-copy');
  const recheckBtn = env.elementsById.get('qh-drift-recheck');

  assert.equal(badge.hidden, false);
  badge.dispatch('click');
  await wait(10);
  assert.equal(drawer.hidden, false);
  assert.equal(copyBtn.disabled, false, 'copy enabled with fresh drifted snapshot');

  // 1) API returns { ok:false, status:'error' } on forced recheck.
  env.setDriftFetchHandler(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: false, status: 'error' }),
  }));
  recheckBtn.dispatch('click');
  await wait(40);

  assert.equal(badge.hidden, false, 'badge must stay visible after recheck failure with existing snapshot');
  assert.equal(drawer.hidden, false, 'drawer stays open showing last snapshot');
  assert.ok(banner.innerHTML.includes('重新检测失败'), 'banner must show inline recheck failure notice');
  assert.ok(body.innerHTML.includes('重新检测失败'), 'body must show inline recheck failure notice');
  assert.ok(body.innerHTML.includes('上次检测快照'), 'failure notice must explain the snapshot is stale');
  assert.ok(body.innerHTML.includes('chuanban-token-analytics'), 'last successful drift snapshot must be preserved');
  assert.equal(copyBtn.disabled, true, 'copy must be disabled while recheckError is true');
  assert.equal(recheckBtn.disabled, false);

  // Closing keeps badge visible so the user still has an entry point.
  env.elementsById.get('qh-drift-close').dispatch('click');
  assert.equal(drawer.hidden, true);
  assert.equal(badge.hidden, false, 'badge must remain visible after closing drawer following failed recheck');

  // 2) Reopen and retry with a network rejection => still preserved + warned.
  badge.dispatch('click');
  await wait(10);
  assert.equal(drawer.hidden, false);
  env.setDriftFetchHandler(async () => {
    throw new Error('network down');
  });
  recheckBtn.dispatch('click');
  await wait(40);
  assert.equal(badge.hidden, false, 'badge stays visible after network rejection');
  assert.ok(banner.innerHTML.includes('重新检测失败'), 'network rejection also shows inline warning');
  assert.equal(copyBtn.disabled, true, 'copy stays disabled after network rejection');

  // 3) Restore network and retry successfully => clean recovery.
  env.setDriftFetchHandler(null);
  recheckBtn.dispatch('click');
  await wait(40);
  assert.equal(badge.hidden, false, 'badge reflects recovered drifted snapshot');
  assert.equal(banner.innerHTML.includes('重新检测失败'), false, 'error notice clears after successful retry');
  assert.equal(body.innerHTML.includes('重新检测失败'), false, 'body error note clears after successful retry');
  assert.equal(copyBtn.disabled, false, 'copy re-enables after successful retry');
  assert.ok(body.innerHTML.includes('chuanban-token-analytics'), 'drift report renders after recovery');
});

test('Seam 3 (H2/#13): copy failure reveals selectable read-only fallback textarea with copyPrompt', async () => {
  const payload = driftedDriftPayload();
  const env = makeDriftEnv({ driftPayload: payload });
  await wait(40);

  env.elementsById.get('qh-drift-badge').dispatch('click');
  await wait(10);

  const copyBtn = env.elementsById.get('qh-drift-copy');
  const statusEl = env.elementsById.get('qh-drift-copy-status');
  const wrap = env.elementsById.get('qh-drift-copy-fallback-wrap');
  const fallback = env.elementsById.get('qh-drift-copy-fallback');
  assert.ok(wrap, 'index.html must declare #qh-drift-copy-fallback-wrap');
  assert.ok(fallback, 'index.html must declare #qh-drift-copy-fallback');
  assert.equal(wrap.hidden, true, 'fallback starts hidden');

  // Simulate both Clipboard API rejection and execCommand returning false.
  env.setClipboardReject(true);
  env.setExecCommandResult(false);
  copyBtn.dispatch('click');
  await wait(20);

  assert.equal(wrap.hidden, false, 'fallback wrapper must become visible when both copy paths fail');
  assert.equal(fallback.value, payload.copyPrompt, 'fallback textarea must hold copyPrompt');
  assert.ok(statusEl.textContent.includes('自动复制受限'), `status must explain manual copy fallback, got: ${statusEl.textContent}`);
  assert.ok(statusEl.textContent.includes('Ctrl+C'), 'status must instruct Ctrl+C');
  assert.equal(env.documentObj.activeElement, fallback, 'fallback textarea should receive focus');

  // Closing the drawer hides the fallback again.
  env.elementsById.get('qh-drift-close').dispatch('click');
  assert.equal(wrap.hidden, true, 'closing drawer hides fallback');
  assert.equal(fallback.value, '', 'closing drawer clears fallback text');

  // Reopen, fail copy again, then let clipboard succeed => fallback hides on success.
  env.elementsById.get('qh-drift-badge').dispatch('click');
  await wait(10);
  copyBtn.dispatch('click');
  await wait(20);
  assert.equal(wrap.hidden, false);
  env.setClipboardReject(false);
  copyBtn.dispatch('click');
  await wait(20);
  assert.equal(wrap.hidden, true, 'successful copy hides fallback');
  assert.deepEqual(env.copiedTexts, [payload.copyPrompt]);
  assert.ok(statusEl.textContent.includes('已复制'));
});

test('Seam 3 (H2/#13): index.html fallback textarea is readonly and CSS styles fallback block', () => {
  const { html, css } = readUi();
  const fallbackChunk = html.slice(html.indexOf('id="qh-drift-copy-fallback-wrap"'), html.indexOf('</textarea>', html.indexOf('id="qh-drift-copy-fallback"')) + 11);
  assert.ok(fallbackChunk.includes('id="qh-drift-copy-fallback-wrap"'));
  assert.ok(/<textarea[^>]*id="qh-drift-copy-fallback"[^>]*readonly/.test(fallbackChunk), 'fallback textarea must be readonly');
  assert.ok(/\shidden(?=[\s>])/.test(fallbackChunk.slice(0, fallbackChunk.indexOf('>') + 1)), 'fallback wrapper starts hidden');

  const wrapBlock = (css.match(/\.qh-drift-copy-fallback\s*\{[^}]*\}/) || [''])[0];
  const taBlock = (css.match(/\.qh-drift-copy-textarea\s*\{[^}]*\}/) || [''])[0];
  assert.ok(wrapBlock, 'hub.css must define .qh-drift-copy-fallback');
  assert.ok(taBlock, 'hub.css must define .qh-drift-copy-textarea');
  assert.ok(taBlock.includes('width: 100%'), 'fallback textarea must span full width');
  assert.ok(taBlock.includes('resize: vertical'), 'fallback textarea must be vertically resizable');
  assert.ok(/monospace/.test(taBlock), 'fallback textarea must use monospace font');
  assert.ok(taBlock.includes('var(--qh-'), 'fallback textarea must use design tokens');
});

test('Seam 3: first click on #qh-drift-accept arms inline confirmation with zero POST calls; cancel and close disarm', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  env.elementsById.get('qh-drift-badge').dispatch('click');
  await wait(10);

  const acceptBtn = env.elementsById.get('qh-drift-accept');
  const cancelBtn = env.elementsById.get('qh-drift-accept-cancel');
  const statusEl = env.elementsById.get('qh-drift-copy-status');
  assert.equal(acceptBtn.hidden, false, 'accept button visible when drifted');
  assert.equal(acceptBtn.disabled, false, 'accept button enabled when drifted');
  assert.equal(acceptBtn.textContent, '接受当前基准');
  assert.equal(cancelBtn.hidden, true, 'cancel hidden before arming');

  // First click arms only; no network write.
  acceptBtn.dispatch('click');
  await wait(10);
  assert.equal(env.acceptCalls.length, 0, 'arming must not send POST');
  assert.equal(acceptBtn.textContent, '确认更新基准');
  assert.equal(acceptBtn.classList.contains('is-armed'), true);
  assert.equal(cancelBtn.hidden, false, 'cancel revealed once armed');
  assert.ok(statusEl.textContent.includes('再次点击确认'), 'arming shows safety hint');

  // Cancel disarms cleanly and clears status.
  cancelBtn.dispatch('click');
  await wait(10);
  assert.equal(acceptBtn.textContent, '接受当前基准');
  assert.equal(acceptBtn.classList.contains('is-armed'), false);
  assert.equal(cancelBtn.hidden, true);
  assert.equal(statusEl.textContent, '');
  assert.equal(env.acceptCalls.length, 0);

  // Re-arm, then close drawer => disarms on reopen.
  acceptBtn.dispatch('click');
  await wait(10);
  assert.equal(acceptBtn.textContent, '确认更新基准');
  env.elementsById.get('qh-drift-close').dispatch('click');
  assert.equal(env.elementsById.get('qh-drift-drawer').hidden, true);
  env.elementsById.get('qh-drift-badge').dispatch('click');
  await wait(10);
  assert.equal(acceptBtn.textContent, '接受当前基准');
  assert.equal(acceptBtn.classList.contains('is-armed'), false);
  assert.equal(cancelBtn.hidden, true);
});

test('Seam 3: second click posts confirm:true to accept-baseline, updates drawer to clean, hides badge and accept button', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  badge.dispatch('click');
  await wait(10);

  const acceptBtn = env.elementsById.get('qh-drift-accept');
  const cancelBtn = env.elementsById.get('qh-drift-accept-cancel');
  const statusEl = env.elementsById.get('qh-drift-copy-status');
  const banner = env.elementsById.get('qh-drift-banner');
  const body = env.elementsById.get('qh-drift-body');

  acceptBtn.dispatch('click');
  await wait(10);
  acceptBtn.dispatch('click');
  await wait(40);

  assert.equal(env.acceptCalls.length, 1, 'confirm click sends exactly one POST');
  assert.equal(env.acceptCalls[0].method, 'POST');
  assert.equal(env.acceptCalls[0].url, '/api/hub/upstream-drift/accept-baseline');
  assert.deepEqual(env.acceptCalls[0].body, { confirm: true });

  assert.equal(badge.hidden, true, 'badge hides after baseline accepted');
  assert.equal(acceptBtn.hidden, true, 'accept button hides when clean');
  assert.equal(cancelBtn.hidden, true, 'cancel button hides when clean');
  assert.ok(banner.innerHTML.includes('与基准一致'), 'banner reflects clean status');
  assert.ok(body.innerHTML.includes('无需对齐'), 'body reflects clean status');
  assert.ok(statusEl.textContent.includes('基准已更新 ✓'), 'success status shown');
  assert.equal(statusEl.classList.contains('is-error'), false, 'success status is not error');
});

test('Seam 3: failed accept-baseline POST disarms, preserves snapshot and badge, and shows error status', async () => {
  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  badge.dispatch('click');
  await wait(10);

  const acceptBtn = env.elementsById.get('qh-drift-accept');
  const cancelBtn = env.elementsById.get('qh-drift-accept-cancel');
  const statusEl = env.elementsById.get('qh-drift-copy-status');
  const body = env.elementsById.get('qh-drift-body');

  env.setAcceptHandler(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: false, error: 'accept_baseline_failed' }),
  }));

  acceptBtn.dispatch('click');
  await wait(10);
  acceptBtn.dispatch('click');
  await wait(40);

  assert.equal(env.acceptCalls.length, 1);
  assert.equal(badge.hidden, false, 'badge remains visible after failure');
  assert.equal(acceptBtn.hidden, false, 'accept button remains available for retry');
  assert.equal(acceptBtn.textContent, '接受当前基准');
  assert.equal(acceptBtn.classList.contains('is-armed'), false, 'failure disarms');
  assert.equal(cancelBtn.hidden, true);
  assert.ok(body.innerHTML.includes('chuanban-token-analytics'), 'existing snapshot preserved');
  assert.ok(statusEl.textContent.includes('更新基准失败'), 'failure status shown');
  assert.equal(statusEl.classList.contains('is-error'), true, 'failure status uses error class');
});

test('Seam 3: clean payload keeps #qh-drift-accept hidden + disabled; visible drifted button renders qhTipShell in unarmed & armed states', async () => {
  const cleanEnv = makeDriftEnv({ driftPayload: cleanDriftPayload() });
  await wait(40);
  const cleanAccept = cleanEnv.elementsById.get('qh-drift-accept');
  assert.equal(cleanAccept.hidden, true, 'accept hidden on clean payload');
  assert.equal(cleanAccept.disabled, true, 'accept disabled on clean payload');

  const env = makeDriftEnv({ driftPayload: driftedDriftPayload() });
  await wait(40);
  env.elementsById.get('qh-drift-badge').dispatch('click');
  await wait(10);

  const acceptBtn = env.elementsById.get('qh-drift-accept');
  assert.equal(acceptBtn.hidden, false);
  assert.equal(acceptBtn.disabled, false);

  env.dispatchDocument('mouseover', { target: acceptBtn, clientX: 100, clientY: 100 });
  const tip = env.elementsById.get('qh-cursor-tip');
  assert.equal(tip.hidden, false, 'hovering visible accept button shows unified cursor tip');
  assert.ok(tip.innerHTML.includes('qh-tt-title'), 'tip uses qhTipShell title markup');
  assert.ok(tip.innerHTML.includes('qh-tt-formula'), 'tip uses qhTipShell formula markup');
  assert.ok(tip.innerHTML.includes('qh-tt-desc'), 'tip uses qhTipShell desc markup');
  assert.ok(tip.innerHTML.includes('接受当前基准'));
  assert.ok(tip.innerHTML.includes('两步确认'));
  assert.ok(tip.innerHTML.includes('upstream-baseline.json'));

  acceptBtn.dispatch('click');
  await wait(10);
  env.dispatchDocument('mouseover', { target: acceptBtn, clientX: 100, clientY: 100 });
  assert.ok(tip.innerHTML.includes('确认更新基准快照'), 'armed hover tip updates title');
  env.dispatchDocument('mouseout', { target: acceptBtn });
  assert.equal(tip.hidden, true, 'mouseout hides cursor tip');

  // Recheck disarms and clears stale arm status.
  env.elementsById.get('qh-drift-recheck').dispatch('click');
  await wait(40);
  assert.equal(acceptBtn.classList.contains('is-armed'), false);
  assert.equal(env.elementsById.get('qh-drift-copy-status').textContent, '');
});

test('Seam 3: no_baseline shows reachable badge and handles 409 snapshot_changed + source sync failure warning cleanly', async () => {
  const noBaselinePayload = {
    ...cleanDriftPayload(),
    status: 'no_baseline',
    snapshotToken: 'tok-init-1',
    summary: { totalPlugins: 3, installedCount: 3, cleanCount: 0, driftedCount: 0, notInstalledCount: 0 },
  };
  const env = makeDriftEnv({ driftPayload: noBaselinePayload });
  await wait(40);

  const badge = env.elementsById.get('qh-drift-badge');
  assert.equal(badge.hidden, false, 'no_baseline exposes reachable badge');
  assert.ok(badge.textContent.includes('待建上游基准'));

  badge.dispatch('click');
  await wait(10);
  const acceptBtn = env.elementsById.get('qh-drift-accept');
  const statusEl = env.elementsById.get('qh-drift-copy-status');
  assert.equal(acceptBtn.hidden, false);

  // 409 conflict refreshes snapshot and prompts re-confirmation.
  const freshDrift = { ...driftedDriftPayload(), snapshotToken: 'tok-fresh-2' };
  env.setAcceptHandler(async () => ({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ ok: false, error: 'snapshot_changed', drift: freshDrift }),
  }));
  acceptBtn.dispatch('click');
  await wait(10);
  acceptBtn.dispatch('click');
  await wait(40);
  assert.equal(env.acceptCalls[0].body.expectedSnapshotToken, 'tok-init-1');
  assert.ok(statusEl.textContent.includes('已刷新列表'));
  assert.equal(statusEl.classList.contains('is-error'), true);
  assert.equal(badge.hidden, false);

  // Source sync failure warns instead of silently claiming complete sync.
  env.setAcceptHandler(async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        changed: true,
        sourceBaselineSynced: false,
        sourceBaselineSyncStatus: 'failed',
        drift: cleanDriftPayload(),
      }),
  }));
  acceptBtn.dispatch('click');
  await wait(10);
  acceptBtn.dispatch('click');
  await wait(40);
  assert.equal(badge.hidden, true);
  assert.ok(statusEl.textContent.includes('源码仓同步失败'));
  assert.equal(statusEl.classList.contains('is-error'), true);
});
