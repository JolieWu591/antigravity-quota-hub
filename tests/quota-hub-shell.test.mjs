import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createQuotaServer, startQuotaSidecar } from '../sidecar/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-07-01T08:00:00.000Z');
const HOUR = 3600 * 1000;
const FAKE_KEY = 'sk-test-secret-do-not-leak';

function iso(ms) {
  return new Date(ms).toISOString();
}

function createShellTestFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-shell-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'secrets.local.json'),
    JSON.stringify({ opencodeGoApiKey: FAKE_KEY }),
    'utf8'
  );

  const sessionsDir = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, 'session.jsonl'),
    `${JSON.stringify({
      timestamp: iso(NOW),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        plan_type: 'plus',
        rate_limits: {
          primary: { used_percent: 20, resets_at: NOW / 1000 + HOUR / 1000 },
          secondary: { used_percent: 40, resets_at: NOW / 1000 + 24 * HOUR / 1000 },
        },
      },
    })}\n`,
    'utf8'
  );

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    dataDir,
    codexDir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 25, resetsAt: iso(NOW + 5 * HOUR) },
          weekly: { status: 'ok', percent: 40, resetsAt: iso(NOW + 7 * 24 * HOUR) },
          monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
        },
      }),
    }),
    execImpl: () => JSON.stringify({ prompts: 2, tokens: 200, activeTokens: 150 }),
    nowFn: () => NOW,
  };
}

async function startTestQuotaServer(t) {
  const fixture = createShellTestFixture(t);
  const server = createQuotaServer({
    port: 0,
    ...fixture,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    dataDir: fixture.dataDir,
    codexDir: fixture.codexDir,
  };
}

test('sidecar.json declares Web UI with SIDEBAR and AUX_PANE entrypoints named 额度中枢', () => {
  const manifestPath = path.join(REPO_ROOT, 'plugin-template', 'sidecars', 'quota_bridge', 'sidecar.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.display_name, '额度中枢');
  assert.equal(manifest.ui_config?.display_name, '额度中枢');
  assert.ok(Array.isArray(manifest.ui_config?.views));

  const sidebarView = manifest.ui_config.views.find(
    (v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_SIDEBAR'
  );
  const paneView = manifest.ui_config.views.find(
    (v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE'
  );

  assert.deepEqual(sidebarView, {
    path: '/global',
    entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR',
    title: '额度中枢',
  });
  assert.deepEqual(paneView, {
    path: '/pane',
    entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
    title: '额度中枢',
  });

  assert.equal(manifest.env?.EXT_QUOTA_PORT, '48321');
  assert.equal(manifest.env?.NODE_USE_ENV_PROXY, '1');
});

test('HTTP server serves Quota Hub HTML on /, /global, /pane with 3 primary tabs and sub-navigation', async (t) => {
  const { base } = await startTestQuotaServer(t);

  for (const route of ['/', '/global', '/pane']) {
    const res = await fetch(`${base}${route}`);
    assert.equal(res.status, 200, `expected 200 on ${route}`);
    assert.match(res.headers.get('content-type') || '', /text\/html/);

    const html = await res.text();
    assert.match(html, /<title>额度中枢<\/title>/);
    const idxQuota = html.indexOf('data-tab="quota"');
    const idxTokens = html.indexOf('data-tab="tokens"');
    const idxReset = html.indexOf('data-tab="reset"');
    assert.ok(idxQuota >= 0 && idxTokens > idxQuota && idxReset > idxTokens, 'tabs must be ordered quota -> tokens -> reset');
    for (const label of [
      '额度与诊断',
      'Token 统计',
      '重置监控',
      '三端总览',
      'Antigravity',
      'Codex',
      'OpenCode',
      'qh-subtab-icon qh-logo-agy',
      'qh-subtab-icon qh-logo-gpt',
      'qh-subtab-icon qh-logo-opc',
      'data-subtab="agy-diag"',
      'data-subtab="agy-token"',
      '/preload.js',
      '/hub.css',
      '/hub.js',
      '/logo.svg',
    ]) {
      assert.ok(html.includes(label), `expected ${route} HTML to include ${label}`);
    }
    // Verify each secondary subtab container individually pairs the exact vendor icons and formal labels.
    const subQuota = html.slice(html.indexOf('id="qh-subtabs-quota"'), html.indexOf('id="qh-subtabs-tokens"'));
    const subTokens = html.slice(html.indexOf('id="qh-subtabs-tokens"'), html.indexOf('id="qh-subtabs-reset"'));
    const subReset = html.slice(html.indexOf('id="qh-subtabs-reset"'), html.indexOf('</header>'));
    for (const [name, chunk, expected] of [
      ['quota subtabs', subQuota, ['qh-logo-agy', 'Antigravity', 'qh-logo-gpt', 'Codex', 'qh-logo-opc', 'OpenCode']],
      ['tokens subtabs', subTokens, ['qh-logo-agy', 'Antigravity', 'qh-logo-gpt', 'Codex', 'qh-logo-opc', 'OpenCode']],
      ['reset subtabs', subReset, ['qh-logo-gpt', 'Codex', 'qh-logo-agy', 'Antigravity']],
    ]) {
      for (const token of expected) {
        assert.ok(chunk.includes(token), `expected ${name} on ${route} to include ${token}`);
      }
    }
  }
});

test('HTTP server serves hub static assets and theme-aware responsive CSS alongside legacy APIs', async (t) => {
  const { base, server } = await startTestQuotaServer(t);

  const cssRes = await fetch(`${base}/hub.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
  const css = await cssRes.text();
  for (const token of ['--background', '--foreground', '--card', '--border', '--primary', '.is-pane', '@media', 'overflow-x: hidden']) {
    assert.ok(css.includes(token), `expected hub.css to include ${token}`);
  }

  const jsRes = await fetch(`${base}/hub.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /application\/javascript/);
  const js = await jsRes.text();
  assert.ok(js.includes('window.sidecar'), 'expected hub.js to bridge window.sidecar');

  const logoRes = await fetch(`${base}/logo.svg`);
  assert.equal(logoRes.status, 200);
  assert.match(logoRes.headers.get('content-type') || '', /image\/svg\+xml/);

  const preloadRes = await fetch(`${base}/preload.js`);
  assert.equal(preloadRes.status, 200);
  assert.match(preloadRes.headers.get('content-type') || '', /application\/javascript/);

  // Legacy loopback routes continue working identically on the same server without secret leaks
  const healthRes = await fetch(`${base}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    version: '1.0.0',
    port: server.address().port,
  });

  const quotaRes = await fetch(`${base}/api/quota`);
  assert.equal(quotaRes.status, 200);
  const quotaText = await quotaRes.text();
  assert.equal(quotaText.includes(FAKE_KEY), false);
  const quota = JSON.parse(quotaText);
  assert.equal(quota.ok, true);
  assert.equal(quota.gpt.rem5h, 80);
  assert.equal(quota.opc.rem5h, 75);

  const addRes = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Shell Card', expiresAt: iso(NOW + 12 * HOUR) }),
  });
  assert.equal(addRes.status, 201);
  const added = await addRes.json();
  const cardId = added.card.id;

  const listRes = await fetch(`${base}/api/reset-cards`);
  assert.equal(listRes.status, 200);
  assert.equal((await listRes.json()).cards.length, 1);

  const patchRes = await fetch(`${base}/api/reset-cards/${cardId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'used' }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal((await patchRes.json()).card.status, 'used');

  const delRes = await fetch(`${base}/api/reset-cards/${cardId}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true, cards: [] });
});

function createFakeSidecarSdk() {
  /** @type {FakeSidecarApp | null} */
  let lastInstance = null;

  class FakeResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.contentType = init.contentType || 'text/plain; charset=utf-8';
    }
  }

  class FakeSidecarApp {
    constructor() {
      this.pages = new Map();
      this.apis = new Map();
      this.running = false;
      this.closed = false;
      lastInstance = this;
    }

    page(route, handler) {
      this.pages.set(route, handler);
    }

    api(route, handler, method = 'GET') {
      const m = String(method || 'GET').toUpperCase();
      this.apis.set(`${m} ${route}`, handler);
    }

    async run() {
      this.running = true;
    }

    async close() {
      this.closed = true;
      this.running = false;
    }
  }

  return {
    SidecarApp: FakeSidecarApp,
    Response: FakeResponse,
    getLastInstance: () => lastInstance,
  };
}

test('startQuotaSidecar runs HTTP bridge and SidecarApp Web UI concurrently on one shared runtime', async (t) => {
  const fixture = createShellTestFixture(t);
  const fakeSdk = createFakeSidecarSdk();
  const runtimeHandle = await startQuotaSidecar({
    port: 0,
    ...fixture,
    sidecarSdk: fakeSdk,
  });

  t.after(async () => {
    await runtimeHandle.close();
  });

  const app = fakeSdk.getLastInstance();
  assert.ok(app, 'SidecarApp should be instantiated');
  assert.equal(app.running, true);
  assert.ok(runtimeHandle.port > 0, 'HTTP bridge should bind an ephemeral port');

  // Page routes on SidecarApp
  for (const route of ['/', '/global', '/pane']) {
    const handler = app.pages.get(route);
    assert.equal(typeof handler, 'function', `expected SidecarApp page route ${route}`);
    const res = await handler();
    assert.match(res.contentType, /text\/html/);
    assert.ok(res.body.includes('额度中枢'));
  }

  // Static assets registered on both page and api GET; /preload.js NOT registered on SidecarApp
  assert.equal(app.pages.has('/preload.js'), false);
  assert.equal(app.apis.has('GET /preload.js'), false);
  for (const assetRoute of ['/hub.css', '/hub.js', '/logo.svg']) {
    assert.equal(typeof app.pages.get(assetRoute), 'function', `expected page route ${assetRoute}`);
    assert.equal(typeof app.apis.get(`GET ${assetRoute}`), 'function', `expected api GET route ${assetRoute}`);
    const assetRes = await app.apis.get(`GET ${assetRoute}`)();
    assert.ok(assetRes.body.length > 0);
  }

  // SidecarApp API routes & secret safety
  const sdkHealth = await app.apis.get('GET /health')();
  assert.equal(sdkHealth.ok, true);
  assert.equal(sdkHealth.port, runtimeHandle.port);

  const sdkApiHealth = await app.apis.get('GET /api/health')();
  assert.equal(sdkApiHealth.ok, true);

  const sdkQuota = await app.apis.get('GET /api/quota')({});
  assert.equal(JSON.stringify(sdkQuota).includes(FAKE_KEY), false);
  assert.equal(sdkQuota.gpt.rem5h, 80);
  assert.equal(sdkQuota.opc.rem5h, 75);

  // /api/hub/diag works across both HTTP and SidecarApp with zero secret leak
  const httpBase = `http://127.0.0.1:${runtimeHandle.port}`;
  const httpDiagRes = await fetch(`${httpBase}/api/hub/diag?scope=gpt&range=all`);
  assert.equal(httpDiagRes.status, 200);
  const httpDiagText = await httpDiagRes.text();
  assert.equal(httpDiagText.includes(FAKE_KEY), false);
  const httpDiag = JSON.parse(httpDiagText);
  assert.equal(httpDiag.ok, true);
  assert.equal(httpDiag.scope, 'gpt');
  assert.ok(Array.isArray(httpDiag.quotaCards));

  const sdkDiag = await app.apis.get('GET /api/hub/diag')({ scope: 'gpt', rangePreset: 'all' });
  assert.equal(JSON.stringify(sdkDiag).includes(FAKE_KEY), false);
  assert.equal(sdkDiag.ok, true);
  assert.equal(sdkDiag.scope, 'gpt');

  // Shared reset-card store across HTTP and SidecarApp channels
  const httpAdd = await fetch(`${httpBase}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Via HTTP', expiresAt: iso(NOW + 10 * HOUR) }),
  });
  assert.equal(httpAdd.status, 201);

  const sdkListAfterHttp = await app.apis.get('GET /api/reset-cards')();
  assert.equal(sdkListAfterHttp.cards.length, 1);
  assert.equal(sdkListAfterHttp.cards[0].label, 'Via HTTP');

  const sdkAdd = await app.apis.get('POST /api/reset-cards')({
    label: 'Via SidecarApp',
    expiresAt: iso(NOW + 20 * HOUR),
  });
  assert.equal(sdkAdd.ok, true);
  assert.equal(sdkAdd.cards.length, 2);

  const httpListAfterSdk = await (await fetch(`${httpBase}/api/reset-cards`)).json();
  assert.equal(httpListAfterSdk.cards.length, 2);

  await runtimeHandle.close();
  assert.equal(app.closed, true);
});

test('--standalone CLI serves Quota Hub pages, assets, and APIs on an ephemeral port', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-standalone-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'secrets.local.json'),
    JSON.stringify({ opencodeGoApiKey: FAKE_KEY }),
    'utf8'
  );

  const serverScript = path.join(REPO_ROOT, 'sidecar', 'server.mjs');
  const child = spawn(
    process.execPath,
    [serverScript, '--standalone', '--port', '0', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, EXT_QUOTA_PORT: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  t.after(async () => {
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for standalone URL. stdout=${stdout} stderr=${stderr}`));
    }, 6000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/global/);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Standalone child exited early (${code}). stdout=${stdout} stderr=${stderr}`));
    });
  });

  for (const route of ['/global', '/pane', '/hub.css', '/hub.js', '/preload.js', '/health', '/api/quota']) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `expected 200 on standalone ${route}`);
    const text = await res.text();
    assert.equal(text.includes(FAKE_KEY), false, `secret leaked on ${route}`);
  }
});

test('hub.js UI regressions and ADR 0003 documentation alignment', () => {
  const hubJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'ui', 'hub.js'), 'utf8');
  const adr2 = fs.readFileSync(
    path.join(REPO_ROOT, 'docs', 'adr', '0002-dual-feed-and-local-verification-for-reset-monitor.md'),
    'utf8',
  );
  const adr3Path = path.join(
    REPO_ROOT,
    'docs',
    'adr',
    '0003-aihot-dual-platform-reset-monitor-and-v2-hub.md',
  );

  // GLOSSARY compliance
  assert.equal(hubJs.includes('免费层'), false, 'hub.js must avoid 免费层 per GLOSSARY.md');

  // KPI totalInput includes cacheWriteTokens & peakByMetric support
  assert.ok(hubJs.includes('cacheWriteTokens'), 'taRenderKpis must account for cacheWriteTokens');
  assert.ok(hubJs.includes('peakByMetric'), 'taRenderKpis must use kpi.peakByMetric');

  // Search box keeps DOM node instead of rebuilding toolbar innerHTML on every keystroke
  assert.ok(hubJs.includes('tb.dataset.mode'), 'taRenderBreakdown must preserve search input DOM across debounce');

  // Token scope cache checks filter fingerprint & uses AbortController
  assert.ok(hubJs.includes('filterKeyByScope'), 'taState must invalidate stale cached scope when filters change');

  // Reset monitor handbar sorting, live expiry, restore button, fetchSeq & migrated sourceText
  assert.ok(hubJs.includes('data-card-restore'), 'reset-card drawer must expose restore button for used cards');
  assert.ok(hubJs.includes('pendingSelectedDateByPlatform'), 'cross-month jump-latest must preserve target date');
  assert.ok(hubJs.includes('decorateCardLive'), 'reset monitor must recompute card expiry live');
  assert.ok(hubJs.includes('(ev.posts || []).length === 0'), 'migrated legacy reset events must show sourceText when posts is empty');

  // ADR 0002 superseded by ADR 0003
  assert.match(adr2, /已被.*ADR 0003|Superseded/i);
  assert.equal(fs.existsSync(adr3Path), true);
  assert.match(fs.readFileSync(adr3Path, 'utf8'), /aihot\.news/);
  assert.match(hubJs, /function taRowOutput\(/);
  assert.match(hubJs, /degradedSources/);
  assert.match(hubJs, /Zen 缓存（已陈旧）/);
});

test('hub.js renders Reset Monitor with null calendar without ReferenceError and ignores stale background card GETs', async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'ui', 'index.html'), 'utf8');
  const hubJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'ui', 'hub.js'), 'utf8');

  const elementsById = new Map();
  const intervals = [];
  const docListeners = new Map();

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
        toggle: (c, force) => (force === undefined ? (classSet.has(c) ? classSet.delete(c) : classSet.add(c)) : force ? classSet.add(c) : classSet.delete(c)),
        contains: (c) => classSet.has(c),
      },
      children: [],
      set innerHTML(v) { this._innerHTML = String(v || ''); },
      get innerHTML() { return this._innerHTML; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatch(t, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of [...(listeners.get(t) || [])]) fn(event);
      },
      querySelectorAll() { return []; },
      querySelector() { return null; },
      closest() { return null; },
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
  const resetTabBtn = makeEl('tab-reset', { tab: 'reset' });
  const primaryTabsEl = elementsById.get('qh-primary-tabs');
  primaryTabsEl.querySelectorAll = (sel) => (sel === '[data-tab]' ? [resetTabBtn] : []);

  let releaseSlowCardsGet;
  let resolveSlowCardsFetched;
  const slowCardsFetched = new Promise((r) => { resolveSlowCardsFetched = r; });
  let cardsGetCall = 0;
  let releaseResetMon;
  const resetMonPending = new Promise((r) => { releaseResetMon = r; });

  const documentObj = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    visibilityState: 'visible',
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (sel) => (sel === '[data-panel="reset:main"]' ? panelReset : null),
    querySelectorAll: (sel) => (sel === '.qh-panel' ? panels : []),
    createElement: (tag) => makeEl(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const windowObj = {
    location: { search: '' },
    addEventListener: () => {},
  };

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
    fetch: async (url, opts) => {
      const s = String(url);
      if (s.includes('/api/health')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ ok: true, version: '1.0.0' }) };
      }
      if (s.includes('/api/reset-monitor')) {
        await resetMonPending;
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ ok: true, platform: 'codex', stats: {}, calendar: null, events: [] }) };
      }
      if (s.includes('/api/reset-cards') && (!opts?.method || opts.method === 'GET')) {
        cardsGetCall += 1;
        if (cardsGetCall >= 2) {
          await new Promise((r) => { releaseSlowCardsGet = r; });
          setTimeout(resolveSlowCardsFetched, 5);
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ ok: true, cards: [{ id: 'stale-card', label: 'Stale', status: 'active', expiresAt: new Date(Date.now() + 86400_000).toISOString() }] }) };
        }
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ ok: true, cards: [{ id: 'c1', label: 'First', status: 'active', expiresAt: new Date(Date.now() + 86400_000).toISOString() }] }) };
      }
      if (s.includes('/api/reset-cards') && opts?.method === 'PATCH') {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ ok: true, cards: [{ id: 'c1', label: 'First', status: 'used', usedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString() }] }) };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ ok: true, quotaCards: [], summary: {}, items: [] }) };
    },
  };

  vm.runInNewContext(hubJs, context);

  // Switching to Reset Monitor triggers loadResetMonitor() while cal === null before network resolves (must NOT throw ReferenceError on detailTitle!)
  primaryTabsEl.dispatch('click', {
    target: { closest: (sel) => (sel === '[data-tab]' ? resetTabBtn : null) },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(elementsById.get('qh-rm-detail-title').textContent, '--');

  releaseResetMon();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elementsById.get('qh-rm-refresh').disabled, false);

  // Trigger stale background cards GET via 60s interval, then mutate card status before GET finishes
  const cardPoll = intervals.find((x) => x.ms === 60_000);
  assert.ok(cardPoll);
  cardPoll.fn();
  await new Promise((r) => setTimeout(r, 10));

  const quickUseBtn = elementsById.get('qh-rm-quick-use');
  quickUseBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 15));

  releaseSlowCardsGet?.();
  await slowCardsFetched;
  await new Promise((r) => setTimeout(r, 15));

  // Drawer list and handbar summary should reflect mutation (status=used -> active empty), NOT reverted to stale-card!
  assert.equal(elementsById.get('qh-rm-handbar-summary').textContent.includes('Stale'), false);
  assert.equal(elementsById.get('qh-rm-drawer-list').innerHTML.includes('Stale'), false);
});

test('Quota Hub subtab and inline brand icons use decoupled official platform logos and enlarged sizes', () => {
  const uiDir = path.join(REPO_ROOT, 'sidecar', 'ui');
  const hubCss = fs.readFileSync(path.join(uiDir, 'hub.css'), 'utf8');
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');

  assert.match(hubCss, /\.qh-subtab-icon\s*\{[^}]*width:\s*15px[^}]*height:\s*15px/);
  assert.match(hubCss, /\.qh-subtab-icon \.qh-brand-svg\s*\{[^}]*width:\s*15px[^}]*height:\s*15px/);
  assert.match(hubCss, /\.qh-inline-brand-icon\s*\{[^}]*width:\s*15px[^}]*height:\s*15px/);
  assert.match(hubCss, /\.qh-inline-brand-icon \.qh-brand-svg\s*\{[^}]*width:\s*15px[^}]*height:\s*15px/);
  assert.match(hubCss, /\.qh-inline-brand-icon--sm\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/);
  assert.match(hubCss, /\.qh-inline-brand-icon--sm \.qh-brand-svg\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/);
  assert.match(hubCss, /\.qh-brand-img\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/);

  // Multicolor official platform marks (Antigravity & Codex) render via sanitized data-URI <img>.
  for (const key of ['agy', 'gpt']) {
    const imgRe = new RegExp(
      `<span class="qh-subtab-icon qh-logo-${key}" data-brand-logo="${key}"[^>]*><img class="qh-brand-img"[^>]*src="data:image/svg\\+xml;charset=utf-8,[^"]+"`,
      'g',
    );
    const matches = [...html.matchAll(imgRe)];
    assert.ok(matches.length >= 2, `index.html must include data-brand-logo="${key}" multicolor <img> subtab icons`);
  }
  // Monochrome official OpenCode mark renders as inline <svg> with data-brand-logo="opc".
  const opcMatches = [
    ...html.matchAll(
      /<span class="qh-subtab-icon qh-logo-opc" data-brand-logo="opc"[^>]*><svg[^>]*class="qh-brand-svg"[^>]*viewBox="0 0 24 24"/g,
    ),
  ];
  assert.ok(opcMatches.length >= 2, 'index.html must include data-brand-logo="opc" inline <svg> subtab icons');
  // Legacy provider-reused viewBoxes must never return on platform subtabs.
  assert.equal(/qh-subtab-icon qh-logo-(?:agy|gpt)"[^>]*><svg[^>]*viewBox="(?:0 0 40 40|2 2 36 36|4\.5 4\.5 31 31)"/.test(html), false);
});

test('Quota Hub markup has zero native title attributes, shared #qh-cursor-tip, and 1:1 token analytics layout', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'ui', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'ui', 'hub.css'), 'utf8');
  const js = fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'ui', 'hub.js'), 'utf8');

  // Native title tooltips are forbidden everywhere except the document <title>.
  assert.match(html, /<title>额度中枢<\/title>/);
  assert.equal(/\stitle\s*=/.test(html), false, 'index.html must not contain native title="..." attributes');
  assert.equal(/\stitle\s*=\s*["'`]/.test(js), false, 'hub.js templates must not emit native title="..." attributes');

  // Shared cursor tooltip lives right before /hub.js and legacy day-detail/sub-toolbar markers are gone.
  const tipDiv = '<div id="qh-cursor-tip" class="qh-cursor-tip" role="tooltip" hidden></div>';
  const tipIdx = html.indexOf(tipDiv);
  const scriptIdx = html.indexOf('<script src="/hub.js"></script>');
  assert.ok(tipIdx > 0, 'index.html must declare #qh-cursor-tip');
  assert.ok(scriptIdx > tipIdx, '#qh-cursor-tip should sit before the hub.js script');
  assert.equal(html.slice(tipIdx + tipDiv.length, scriptIdx).trim(), '', '#qh-cursor-tip is the last element before /hub.js');
  assert.equal(html.includes('qh-ta-cursor-tip'), false);
  assert.equal(html.includes('ta-sub-toolbar'), false);
  assert.equal(html.includes('qh-ta-day-detail'), false);

  // Active filters sit inside .ta-topbar right after .ta-controls-row; breakdown card has no filters or hint node.
  const topbarStart = html.indexOf('class="ta-topbar"');
  const trendStart = html.indexOf('class="qh-card ta-trend-card"');
  const controlsIdx = html.indexOf('class="ta-controls-row"');
  const filtersIdx = html.indexOf('id="qh-ta-active-filters"');
  assert.ok(topbarStart > 0 && topbarStart < controlsIdx && controlsIdx < filtersIdx && filtersIdx < trendStart);
  const breakdownChunk = html.slice(html.indexOf('class="qh-card ta-breakdown-card"'));
  assert.equal(breakdownChunk.includes('qh-ta-active-filters'), false);
  assert.equal(breakdownChunk.includes('qh-ta-filter-hint'), false);

  // Shared cursor-tip design tokens match third-party chuanban-token-analytics 1:1.
  const tipBlock = (css.match(/\.qh-cursor-tip\s*\{[^}]*\}/) || [''])[0];
  assert.ok(tipBlock, 'hub.css must define .qh-cursor-tip');
  for (const decl of [
    'position: fixed',
    'z-index: 9999',
    'pointer-events: none',
    'max-width: 280px',
    'padding: 8px 10px',
    'border-radius: 8px',
    'background: var(--qh-card)',
    'color: var(--qh-fg)',
    'border: 1px solid var(--qh-border)',
    'box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16)',
    'font-size: 11.5px',
    'line-height: 1.45',
    'white-space: normal',
  ]) {
    assert.ok(tipBlock.includes(decl), `.qh-cursor-tip missing ${decl}`);
  }

  for (const [sel, decl] of [
    ['.qh-tt-title', 'font-weight: 600'],
    ['.qh-tt-formula', 'color: var(--qh-primary)'],
    ['.qh-tt-desc', 'color: var(--qh-muted)'],
    ['.qh-tt-row', 'justify-content: space-between'],
  ]) {
    const block = (css.match(new RegExp(`\\${sel}\\s*\\{[^}]*\\}`)) || [''])[0];
    assert.ok(block, `hub.css missing ${sel}`);
    assert.ok(block.includes(decl), `${sel} missing ${decl}`);
  }
  const rowStrong = (css.match(/\.qh-tt-row\s+strong\s*\{[^}]*\}/) || [''])[0];
  assert.ok(rowStrong.includes('color: var(--qh-fg)') && rowStrong.includes('font-weight: 600'));

  // .diag-badge-tip::after adopts the same unified theme tokens.
  const badgeBlock = (css.match(/\.diag-badge-tip::after\s*\{[^}]*\}/) || [''])[0];
  assert.ok(badgeBlock, 'hub.css must style .diag-badge-tip::after');
  for (const decl of [
    'content: attr(data-tip)',
    'padding: 8px 10px',
    'border-radius: 8px',
    'background: var(--qh-card)',
    'color: var(--qh-fg)',
    'border: 1px solid var(--qh-border)',
    'box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16)',
    'font-size: 11.5px',
    'line-height: 1.45',
    'white-space: normal',
  ]) {
    assert.ok(badgeBlock.includes(decl), `.diag-badge-tip::after missing ${decl}`);
  }

  // KPI help dot matches third-party .kpi-help-dot geometry.
  const helpBlock = (css.match(/\.ta-kpi-help-dot\s*\{[^}]*\}/) || [''])[0];
  assert.ok(helpBlock, 'hub.css must define .ta-kpi-help-dot');
  for (const decl of [
    'width: 14px',
    'height: 14px',
    'border-radius: 999px',
    'font-size: 10px',
    'border: 1px solid var(--ta-border)',
    'color: var(--ta-muted-fg)',
    'cursor: help',
  ]) {
    assert.ok(helpBlock.includes(decl), `.ta-kpi-help-dot missing ${decl}`);
  }

  // Shared tooltip hooks exist in hub.js instead of native title attributes.
  assert.ok(js.includes("getElementById('qh-cursor-tip')"), 'hub.js must bind the shared #qh-cursor-tip');
  assert.ok(js.includes('data-tip-kind="ta-model"'), 'model rows expose tooltip hook');
  assert.ok(js.includes('data-tip-kind="diag-cost"'), 'diag cost cells expose tooltip hook');
});
