import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

import {
  EMBED_TARGETS,
  buildEmbedPreloadScript,
  createEmbedManager,
  rewriteHostedHtml,
} from '../sidecar/lib/embed-proxy.mjs';
import { createQuotaServer, startQuotaSidecar } from '../sidecar/server.mjs';

test('EMBED_TARGETS defines diag and token metadata without mutating external plugins', () => {
  assert.equal(EMBED_TARGETS.diag.id, 'diag');
  assert.equal(EMBED_TARGETS.diag.pluginName, 'chuanban-diag');
  assert.ok(EMBED_TARGETS.diag.staticAssets.includes('/app.css'));
  assert.ok(EMBED_TARGETS.diag.staticAssets.includes('/diag-logic.js'));

  assert.equal(EMBED_TARGETS.token.id, 'token');
  assert.equal(EMBED_TARGETS.token.pluginName, 'chuanban-token-analytics');
  assert.ok(EMBED_TARGETS.token.staticAssets.includes('/styles.css'));
  assert.ok(EMBED_TARGETS.token.staticAssets.includes('/app.js'));
});

test('rewriteHostedHtml rewrites preload and static assets into isolated /embed/<target> namespace', () => {
  const rawHtml = [
    '<!doctype html>',
    '<html><head>',
    '<script src="/preload.js"></script>',
    '<link rel="stylesheet" href="/app.css" />',
    '</head><body>',
    '<img src="/logo.svg" />',
    '<script src="/diag-logic.js"></script>',
    '<script src="/app.js"></script>',
    '</body></html>',
  ].join('');

  const rewritten = rewriteHostedHtml(rawHtml, 'diag');
  assert.ok(rewritten.includes('src="/embed/diag/preload.js"'));
  assert.ok(rewritten.includes('href="/embed/diag/app.css"'));
  assert.ok(rewritten.includes('src="/embed/diag/logo.svg"'));
  assert.ok(rewritten.includes('src="/embed/diag/diag-logic.js"'));
  assert.ok(rewritten.includes('src="/embed/diag/app.js"'));
  assert.equal(rewritten.includes('src="/preload.js"'), false);
  assert.equal(rewritten.includes('qh-embed-shell'), false);

  const shellHtml = rewriteHostedHtml('<html><head></head><body>Hi</body></html>', 'token', {
    shellMode: true,
  });
  assert.ok(shellHtml.includes('<meta name="qh-embed-shell" content="1" />'));
  assert.ok(shellHtml.includes('<script src="/embed/token/preload.js"></script>'));
});

test('buildEmbedPreloadScript rewrites /api/* via parent window.sidecar.fetch and preserves query strings', async () => {
  const script = buildEmbedPreloadScript('diag');
  const calls = [];
  const docEl = {
    style: {
      vars: new Map(),
      setProperty(k, v) {
        this.vars.set(k, v);
      },
      getPropertyValue(k) {
        return this.vars.get(k) || '';
      },
    },
    dataset: {},
  };
  const listeners = new Map();
  const windowObj = {
    location: { search: '?entrypoint=pane', pathname: '/embed/diag' },
    document: {
      documentElement: docEl,
      readyState: 'complete',
      querySelector: () => null,
      addEventListener: () => {},
    },
    parent: null,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    fetch: async (url, opts) => {
      calls.push({ via: 'native', url, opts });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };
  windowObj.parent = {
    sidecar: {
      conversationId: 'conv-123',
      fetch: async (url, opts) => {
        calls.push({ via: 'parent-sidecar', url, opts });
        return new Response(JSON.stringify({ ok: true, proxied: true }), { status: 200 });
      },
    },
    document: {
      documentElement: {
        dataset: { theme: 'dark' },
        style: {
          getPropertyValue: (k) => (k === '--background' ? '#111214' : ''),
        },
      },
    },
    postMessage: () => {},
  };
  windowObj.window = windowObj;

  const sandbox = {
    window: windowObj,
    document: windowObj.document,
    URL,
    URLSearchParams,
    Headers,
    Response,
    fetch: windowObj.fetch,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };

  vm.runInNewContext(script, sandbox);

  assert.equal(typeof windowObj.sidecar?.fetch, 'function');
  assert.equal(windowObj.sidecar.conversationId, 'conv-123');
  assert.equal(docEl.style.getPropertyValue('--background'), '#111214');
  assert.equal(docEl.dataset.theme, 'dark');

  const res = await windowObj.sidecar.fetch('/api/query?range=7d', { method: 'GET' });
  const json = await res.json();
  assert.equal(json.proxied, true);
  assert.equal(calls[0].via, 'parent-sidecar');
  assert.equal(calls[0].url, '/api/embed/diag/query?range=7d');

  // Calling an already-rewritten path or /api/embed/proxy should not double-prefix
  await windowObj.sidecar.fetch('/api/embed/diag/health');
  assert.equal(calls[1].url, '/api/embed/diag/health');
});

test('createEmbedManager stays lazy on construction and degrades cleanly when plugin is missing', async (t) => {
  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-missing-plugins-'));
  t.after(() => fs.rmSync(missingDir, { recursive: true, force: true }));

  const manager = createEmbedManager({ pluginsDir: missingDir });
  t.after(() => manager.close());

  const status = manager.getStatus();
  assert.equal(status.diag.installed, false);
  assert.equal(status.diag.running, false);
  assert.equal(status.token.installed, false);
  assert.equal(status.token.running, false);

  const apiRes = await manager.proxyApi('diag', '/api/health', { method: 'GET' });
  assert.equal(apiRes.status, 503);
  const payload = JSON.parse(apiRes.body);
  assert.equal(payload.ok, false);
  assert.equal(payload.available, false);
  assert.equal(payload.reason, 'plugin_not_installed');

  const preloadRes = await manager.proxyAsset('diag', '/preload.js');
  assert.equal(preloadRes.status, 200);
  assert.match(preloadRes.contentType, /application\/javascript/);
});

async function createMockChuanbanBackend(t, { name, html, assets = {}, onRequest } = {}) {
  const requests = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: req.headers,
      body,
    });

    if (onRequest) {
      const handled = await onRequest(req, res, url, body);
      if (handled) return;
    }

    if (url.pathname === '/global' || url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (assets[url.pathname]) {
      const asset = assets[url.pathname];
      res.writeHead(200, { 'Content-Type': asset.type });
      res.end(asset.body);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const origin = String(req.headers.origin || '');
      const fetchSite = String(req.headers['sec-fetch-site'] || '');
      if (origin && !/^https?:\/\/127\.0\.0\.1(?::\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Forbidden cross-origin request' }));
        return;
      }
      if (fetchSite === 'cross-site') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Forbidden cross-site request' }));
        return;
      }

      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, plugin: name }));
        return;
      }
      if (url.pathname === '/api/query' || url.pathname === '/api/analytics') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            plugin: name,
            method: req.method,
            query: Object.fromEntries(url.searchParams.entries()),
            body: body ? JSON.parse(body) : null,
          })
        );
        return;
      }
      if (url.pathname === '/api/future-endpoint') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, future: true }));
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  });

  return {
    baseUrl: `http://127.0.0.1:${srv.address().port}`,
    requests,
  };
}

function createServerFixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-embed-srv-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  return {
    dataDir,
    codexDir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ usage: {} }),
    }),
    execImpl: () => JSON.stringify({ prompts: 0, tokens: 0, activeTokens: 0 }),
    ...extra,
  };
}

async function listenTestServer(t, options) {
  const server = createQuotaServer({ port: 0, ...options });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

test('createQuotaServer proxies hosted HTML, assets, APIs, and /api/embed/proxy without touching /api/quota', async (t) => {
  const diagStub = await createMockChuanbanBackend(t, {
    name: 'chuanban-diag',
    html: '<!doctype html><html><head><script src="/preload.js"></script><link rel="stylesheet" href="/app.css"></head><body><script src="/diag-logic.js"></script><script src="/app.js"></script><div>Diag UI</div></body></html>',
    assets: {
      '/app.css': { type: 'text/css; charset=utf-8', body: 'body{color:var(--foreground)}' },
      '/diag-logic.js': { type: 'application/javascript; charset=utf-8', body: 'window.__diag=1;' },
      '/app.js': { type: 'application/javascript; charset=utf-8', body: 'console.log("diag");' },
    },
  });

  const fixture = createServerFixture(t, {
    embedBackends: {
      diag: { baseUrl: diagStub.baseUrl },
      token: null,
    },
  });
  const { base } = await listenTestServer(t, fixture);

  // Regular hub routes stay unaffected
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.ok, true);

  const status = await (await fetch(`${base}/api/embed/status`)).json();
  assert.equal(status.ok, true);
  assert.equal(status.targets.diag.installed, true);
  assert.equal(status.targets.token.installed, false);

  // Page proxy + HTML rewrite
  const pageRes = await fetch(`${base}/embed/diag`);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.ok(pageHtml.includes('src="/embed/diag/preload.js"'));
  assert.ok(pageHtml.includes('href="/embed/diag/app.css"'));
  assert.ok(pageHtml.includes('src="/embed/diag/diag-logic.js"'));
  assert.ok(pageHtml.includes('Diag UI'));

  // Shell mode injects qh-embed-shell meta
  const shellRes = await fetch(`${base}/embed/diag/shell`);
  assert.equal(shellRes.status, 200);
  const shellHtml = await shellRes.text();
  assert.ok(shellHtml.includes('<meta name="qh-embed-shell" content="1" />'));

  // Static asset & preload proxy
  const cssRes = await fetch(`${base}/embed/diag/app.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
  assert.ok((await cssRes.text()).includes('--foreground'));

  // Foreign cross-site Origin is rejected at sidecar HTTP boundary, while trusted loopback Origin succeeds
  // and embed proxy strips Origin/Sec-Fetch-Site before forwarding upstream.
  const evilPostRes = await fetch(`${base}/api/embed/diag/query?range=7d`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: JSON.stringify({ sort: 'time' }),
  });
  assert.equal(evilPostRes.status, 403);

  const postRes = await fetch(`${base}/api/embed/diag/query?range=7d`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: base,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ sort: 'time' }),
  });
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.ok, true);
  assert.equal(postJson.method, 'POST');
  assert.deepEqual(postJson.query, { range: '7d' });
  assert.deepEqual(postJson.body, { sort: 'time' });

  // Generic /api/embed/proxy fallback works for future unknown upstream routes
  const futureRes = await fetch(
    `${base}/api/embed/proxy?target=diag&path=${encodeURIComponent('/api/future-endpoint')}`
  );
  assert.equal(futureRes.status, 200);
  assert.deepEqual(await futureRes.json(), { ok: true, future: true });

  // Missing target degrades gracefully without breaking main hub endpoints
  const missingApiRes = await fetch(`${base}/api/embed/token/analytics?range=30d`);
  assert.equal(missingApiRes.status, 503);
  const missingApiJson = await missingApiRes.json();
  assert.equal(missingApiJson.available, false);
  assert.equal(missingApiJson.reason, 'plugin_not_installed');

  const missingPageJsonRes = await fetch(`${base}/embed/token`, {
    headers: { Accept: 'application/json' },
  });
  assert.equal(missingPageJsonRes.status, 503);
  assert.equal((await missingPageJsonRes.json()).available, false);

  const missingPageHtmlRes = await fetch(`${base}/embed/token`, {
    headers: { Accept: 'text/html' },
  });
  assert.equal(missingPageHtmlRes.status, 503);
  assert.match(await missingPageHtmlRes.text(), /Antigravity 原版统计暂不可用/);
});

test('createQuotaServer lazily spawns real --standalone child, auto-restarts after crash, and leaves no orphan on close', async (t) => {
  const pluginsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-real-plugins-'));
  const diagEntryDir = path.join(pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server');
  fs.mkdirSync(diagEntryDir, { recursive: true });
  const pidLogPath = path.join(pluginsRoot, 'spawn-pids.log');

  // Minimal standalone Node server mimicking Chuanban --standalone --port 0
  const stubServerScript = `
import fs from 'node:fs';
import http from 'node:http';
const portIdx = process.argv.indexOf('--port');
const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) || 0 : 0;
const pidFile = ${JSON.stringify(pidLogPath)};
fs.appendFileSync(pidFile, String(process.pid) + '\\n', 'utf8');
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/global') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><script src="/preload.js"></script></head><body>PID:' + process.pid + '</body></html>');
    return;
  }
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, strippedHostEnv: !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT }));
    return;
  }
  if (url.pathname === '/api/crash') {
    res.destroy();
    process.exit(1);
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});
server.listen(port, '127.0.0.1', () => {
  console.log('[stub-diag standalone] listening on http://127.0.0.1:' + server.address().port);
});
`;
  fs.writeFileSync(path.join(diagEntryDir, 'server.mjs'), stubServerScript, 'utf8');

  t.after(() => fs.rmSync(pluginsRoot, { recursive: true, force: true }));

  const fixture = createServerFixture(t, {
    pluginsDir: pluginsRoot,
  });
  const server = createQuotaServer({ port: 0, ...fixture });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Before any embed request: zero child spawned!
  await fetch(`${base}/health`);
  await fetch(`${base}/global`);
  await fetch(`${base}/api/quota`);
  await fetch(`${base}/api/embed/status`);
  await fetch(`${base}/embed/diag/preload.js`);
  assert.equal(fs.existsSync(pidLogPath), false, 'must NOT spawn standalone process until diag is actually accessed');

  // 2. First request spawns standalone child lazily
  const firstRes = await fetch(`${base}/api/embed/diag/health`);
  assert.equal(firstRes.status, 200);
  const firstJson = await firstRes.json();
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.strippedHostEnv, true);
  const pid1 = firstJson.pid;

  // Second request reuses the same child PID
  const secondJson = await (await fetch(`${base}/api/embed/diag/health`)).json();
  assert.equal(secondJson.pid, pid1);

  // 3. Kill child abruptly -> next request auto-restarts a fresh child with a new PID
  process.kill(pid1, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 150));

  const thirdRes = await fetch(`${base}/api/embed/diag/health`);
  assert.equal(thirdRes.status, 200);
  const thirdJson = await thirdRes.json();
  const pid2 = thirdJson.pid;
  assert.notEqual(pid2, pid1);

  // 4. Closing main server cleans up child process with no orphan left behind
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((r) => setTimeout(r, 200));

  let alive = true;
  try {
    process.kill(pid2, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') alive = false;
  }
  assert.equal(alive, false, `expected child pid ${pid2} to be terminated after server.close()`);
});

test('startQuotaSidecar registers hosted /embed/* and /api/embed/* routes on SidecarApp and cleans up on close', async (t) => {
  const diagStub = await createMockChuanbanBackend(t, {
    name: 'chuanban-diag',
    html: '<html><head><script src="/preload.js"></script><link rel="stylesheet" href="/app.css"></head><body>Diag</body></html>',
    assets: {
      '/app.css': { type: 'text/css; charset=utf-8', body: 'body{margin:0}' },
      '/app.js': { type: 'application/javascript; charset=utf-8', body: '// diag' },
      '/diag-logic.js': { type: 'application/javascript; charset=utf-8', body: '// logic' },
      '/logo.svg': { type: 'image/svg+xml; charset=utf-8', body: '<svg/>' },
    },
  });

  let lastInstance = null;
  class FakeResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.contentType = init.contentType || 'text/plain; charset=utf-8';
      this.status = init.status || 200;
    }
  }
  class FakeSidecarApp {
    constructor() {
      this.pages = new Map();
      this.apis = new Map();
      this.closed = false;
      lastInstance = this;
    }
    page(route, handler) {
      this.pages.set(route, handler);
    }
    api(route, handler, method = 'GET') {
      this.apis.set(`${String(method).toUpperCase()} ${route}`, handler);
    }
    async run() {}
    async close() {
      this.closed = true;
    }
  }

  const fixture = createServerFixture(t, {
    embedBackends: {
      diag: { baseUrl: diagStub.baseUrl },
      token: null,
    },
    sidecarSdk: { SidecarApp: FakeSidecarApp, Response: FakeResponse },
  });

  const handle = await startQuotaSidecar({ port: 0, ...fixture });
  t.after(() => handle.close());

  const app = lastInstance;
  assert.ok(app.pages.has('/embed/diag'));
  assert.ok(app.pages.has('/embed/diag/shell'));
  assert.ok(app.pages.has('/embed/diag/preload.js'));
  assert.ok(app.pages.has('/embed/token'));
  assert.ok(app.apis.has('GET /api/embed/status'));
  assert.ok(app.apis.has('POST /api/embed/diag/query'));
  assert.ok(app.apis.has('GET /api/embed/proxy'));
  assert.ok(app.apis.has('POST /api/embed/proxy'));

  const pageResp = await app.pages.get('/embed/diag')();
  assert.equal(pageResp.status, 200);
  assert.ok(pageResp.body.includes('src="/embed/diag/preload.js"'));

  const apiResp = await app.apis.get('POST /api/embed/diag/query')({ range: '7d' });
  assert.equal(apiResp.status, 200);
  const parsed = JSON.parse(Buffer.from(apiResp.body).toString('utf8'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.method, 'POST');

  const proxyResp = await app.apis.get('GET /api/embed/proxy')({
    target: 'diag',
    path: '/api/future-endpoint',
  });
  assert.equal(proxyResp.status, 200);
  assert.deepEqual(JSON.parse(Buffer.from(proxyResp.body).toString('utf8')), { ok: true, future: true });

  await handle.close();
  assert.equal(app.closed, true);
});

test('Quota Hub UI HTML, JS, and CSS provide lazy-mounted hosted Chuanban views with theme sync and CSP fallback', async (t) => {
  const fixture = createServerFixture(t);
  const { base } = await listenTestServer(t, fixture);

  const html = await (await fetch(`${base}/global`)).text();
  for (const marker of [
    'data-embed-host="diag"',
    'data-embed-host="token"',
    'data-embed-stage="diag"',
    'data-embed-stage="token"',
    'data-embed-state="diag"',
    'data-embed-state="token"',
  ]) {
    assert.ok(html.includes(marker), `expected index.html to include ${marker}`);
  }
  assert.equal(html.includes('qh-embed-bar'), false, 'Option B seamless embed must not render .qh-embed-bar');

  const js = await (await fetch(`${base}/hub.js`)).text();
  for (const token of [
    '/api/embed/',
    '/embed/',
    '/shell',
    'data-embed-action="reload"',
    'ag-sidecar-theme',
    'theme-change',
    'securitypolicyviolation',
    'qh-embed-ready',
    'ag-sidecar-theme-request',
  ]) {
    assert.ok(js.includes(token), `expected hub.js to include ${token}`);
  }

  const css = await (await fetch(`${base}/hub.css`)).text();
  for (const cls of ['.qh-embed-panel', '.qh-embed-stage', '.qh-embed-frame', '.qh-embed-unavailable']) {
    assert.ok(css.includes(cls), `expected hub.css to include ${cls}`);
  }
});

test('createEmbedManager strips ANTIGRAVITY_EXECUTABLE_DATA_DIR and cleans up child if closed mid-startup', async (t) => {
  const pluginsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-race-plugins-'));
  const diagEntryDir = path.join(pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server');
  fs.mkdirSync(diagEntryDir, { recursive: true });
  const pidFile = path.join(pluginsRoot, 'slow-pid.txt');

  // Slow startup script: writes PID immediately, delays listening URL by 250ms
  const slowScript = `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
setTimeout(() => {
  console.log('[slow standalone] listening on http://127.0.0.1:49999');
  setTimeout(() => {}, 10000);
}, 250);
`;
  fs.writeFileSync(path.join(diagEntryDir, 'server.mjs'), slowScript, 'utf8');
  t.after(() => fs.rmSync(pluginsRoot, { recursive: true, force: true }));

  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = 'C:\\fake-host-datadir';
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
  });

  const manager = createEmbedManager({ pluginsDir: pluginsRoot, startTimeoutMs: 5000 });
  const pendingStart = manager.ensureTarget('diag');

  // Wait until child wrote its PID file, then close BEFORE startup finishes
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(fs.existsSync(pidFile), 'expected slow child to have started');
  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());

  await manager.close();
  const startResult = await pendingStart;
  assert.equal(startResult.ok, false);

  await new Promise((r) => setTimeout(r, 150));
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') alive = false;
  }
  assert.equal(alive, false, `expected mid-startup child pid ${childPid} to be killed on close()`);
});

test('buildEmbedPreloadScript preserves host window.sidecar in shell mode and avoids CSP return loop', () => {
  const script = buildEmbedPreloadScript('diag');
  assert.ok(script.includes('existingSidecar'));
  assert.ok(script.includes('onTheme'));
  // Return link goes to /<entrypoint>?tab=quota (overview), not sub=agy-diag
  assert.ok(script.includes("{ tab: DEFAULT_TAB }"));
  assert.equal(script.includes("sub: DEFAULT_SUB"), false);
});

test('createQuotaServer supports PATCH and DELETE on /api/embed/proxy', async (t) => {
  const diagStub = await createMockChuanbanBackend(t, {
    name: 'chuanban-diag',
    html: '<html></html>',
    onRequest: async (req, res, url, body) => {
      if (url.pathname === '/api/item/42') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, method: req.method, body: body ? JSON.parse(body) : null }));
        return true;
      }
      return false;
    },
  });

  const fixture = createServerFixture(t, {
    embedBackends: { diag: { baseUrl: diagStub.baseUrl }, token: null },
  });
  const { base } = await listenTestServer(t, fixture);

  const patchRes = await fetch(
    `${base}/api/embed/proxy?target=diag&path=${encodeURIComponent('/api/item/42')}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'updated' }),
    }
  );
  assert.equal(patchRes.status, 200);
  assert.deepEqual(await patchRes.json(), { ok: true, method: 'PATCH', body: { note: 'updated' } });

  const delRes = await fetch(
    `${base}/api/embed/proxy?target=diag&path=${encodeURIComponent('/api/item/42')}`,
    { method: 'DELETE' }
  );
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true, method: 'DELETE', body: null });
});

test('buildEmbedPreloadScript injects non-invasive source-chip tooltip only for diag target', () => {
  function runWithTarget(targetId) {
    const stylesById = new Map();
    const headChildren = [];
    const createChip = (text) => {
      const attrs = new Map();
      const classes = new Set(['diag-source-chip']);
      return {
        textContent: text,
        classList: {
          add: (c) => classes.add(c),
          contains: (c) => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      };
    };

    const chips = [createChip('CDP'), createChip('agy CLI'), createChip('cache')];
    const observers = [];
    class MockMutationObserver {
      constructor(cb) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    }

    const docEl = {
      style: { setProperty() {}, getPropertyValue: () => '' },
      dataset: {},
    };
    const headEl = {
      appendChild(node) {
        headChildren.push(node);
        if (node?.id) stylesById.set(node.id, node);
      },
    };
    const documentObj = {
      documentElement: docEl,
      head: headEl,
      body: { firstChild: null },
      readyState: 'complete',
      getElementById: (id) => stylesById.get(id) || null,
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === '.diag-source-chip' ? chips : []),
      createElement: (tag) => ({ tagName: tag.toUpperCase(), id: '', textContent: '' }),
      addEventListener: () => {},
    };
    const windowObj = {
      location: { search: '?entrypoint=global', pathname: `/embed/${targetId}` },
      document: documentObj,
      parent: null,
      addEventListener: () => {},
    };

    const context = {
      window: windowObj,
      document: documentObj,
      URLSearchParams,
      MutationObserver: MockMutationObserver,
      fetch: async () => ({ ok: true }),
    };
    vm.runInNewContext(buildEmbedPreloadScript(targetId), context);
    return { stylesById, headChildren, chips, observers };
  }

  const diagRun = runWithTarget('diag');
  const styleNode = diagRun.stylesById.get('qh-diag-tip-style');
  assert.ok(styleNode, 'expected style#qh-diag-tip-style to be injected for diag');
  assert.ok(styleNode.textContent.includes('.qh-diag-tip::after'));
  assert.ok(styleNode.textContent.includes('content: attr(data-tip)'));

  assert.equal(diagRun.chips[0].classList.contains('qh-diag-tip'), true);
  assert.equal(diagRun.chips[0].getAttribute('tabindex'), '0');
  assert.equal(diagRun.chips[0].getAttribute('data-tip'), '实时配额来源：Antigravity 调试协议（CDP）实时读取');
  assert.equal(diagRun.chips[0].getAttribute('aria-label'), '实时配额来源：Antigravity 调试协议（CDP）实时读取');

  assert.equal(diagRun.chips[1].getAttribute('data-tip'), '实时配额来源：本机 agy usage 命令行（免 CDP 模式）');
  assert.equal(diagRun.chips[2].getAttribute('data-tip'), '实时配额来源：本地配额缓存');

  assert.equal(diagRun.observers.length, 1);
  diagRun.chips[0].textContent = 'agy CLI';
  diagRun.observers[0].cb();
  assert.equal(diagRun.chips[0].getAttribute('data-tip'), '实时配额来源：本机 agy usage 命令行（免 CDP 模式）');

  const tokenRun = runWithTarget('token');
  assert.equal(tokenRun.stylesById.has('qh-diag-tip-style'), false);
  assert.equal(tokenRun.chips[0].getAttribute('data-tip'), null);
  assert.equal(tokenRun.chips[0].classList.contains('qh-diag-tip'), false);
});

test('does not kill spawned child or retry POST requests when upstream throws timeout', async () => {
  const pluginsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-post-no-retry-'));
  const diagEntryDir = path.join(pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server');
  fs.mkdirSync(diagEntryDir, { recursive: true });
  const pidLogPath = path.join(pluginsRoot, 'spawn-pids.log');

  const stubScript = `
import fs from 'node:fs';
import http from 'node:http';
fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + '\\n', 'utf8');
const server = http.createServer((req, res) => {
  if (req.url === '/api/fast') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/api/slow-write') {
    // Intentionally hang past requestTimeoutMs
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  console.log('listening http://127.0.0.1:' + addr.port);
});
`;
  fs.writeFileSync(path.join(diagEntryDir, 'server.mjs'), stubScript, 'utf8');
  const manager = createEmbedManager({ pluginsDir: pluginsRoot, requestTimeoutMs: 120 });

  try {
    const first = await manager.proxyApi('diag', '/api/fast', { method: 'GET' });
    assert.equal(first.status, 200);

    const postRes = await manager.proxyApi('diag', '/api/slow-write', {
      method: 'POST',
      body: JSON.stringify({ action: 'write' }),
      contentType: 'application/json',
    });
    assert.equal(postRes.status, 503);

    // Child should remain alive (only 1 spawn total) and still answer /api/fast
    const pids = fs.readFileSync(pidLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(pids.length, 1);

    const after = await manager.proxyApi('diag', '/api/fast', { method: 'GET' });
    assert.equal(after.status, 200);
    const pidsAfter = fs.readFileSync(pidLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(pidsAfter.length, 1);

    // Slow GET timeout must ALSO leave running spawned child alive and not retry
    const slowGet = await manager.proxyApi('diag', '/api/slow-write', { method: 'GET' });
    assert.equal(slowGet.status, 503);
    const pidsAfterGet = fs.readFileSync(pidLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(pidsAfterGet.length, 1);
  } finally {
    await manager.close();
    fs.rmSync(pluginsRoot, { recursive: true, force: true });
  }
});

function createEmbedPreloadHarness({
  targetId = 'diag',
  search = '?entrypoint=global',
  rootHeight = 500,
  shell = false,
  hasRoot = true,
  pageOrigin,
  readyState = 'complete',
  parentInnerHeight = 900,
  frameTop = 0,
  topbarBottom = 0,
  windowInnerHeight = 800,
} = {}) {
  const styleNodes = new Map();
  const headChildren = [];
  const parentMessages = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  const rafQueue = [];
  const resizeObservers = [];
  const mutationObservers = [];
  const docClasses = new Set();
  let currentFrameTop = frameTop;

  const makeNode = (tag) => ({
    tagName: String(tag).toUpperCase(),
    id: '',
    textContent: '',
    style: {},
    children: [],
    appendChild(child) {
      this.children.push(child);
    },
  });

  const root = {
    height: rootHeight,
    getBoundingClientRect() {
      return { height: this.height };
    },
    scrollHeight: rootHeight,
    _setHeight(h) {
      this.height = h;
      this.scrollHeight = h;
    },
  };
  const body = {
    scrollHeight: 99999,
    firstChild: null,
    className: '',
    insertBefore() {},
  };
  const docEl = {
    scrollHeight: 99999,
    style: { setProperty() {}, getPropertyValue: () => '' },
    dataset: {},
    classList: {
      add(name) {
        docClasses.add(name);
      },
      remove(name) {
        docClasses.delete(name);
      },
      contains(name) {
        return docClasses.has(name);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (docClasses.has(name)) docClasses.delete(name);
          else docClasses.add(name);
        } else if (force) {
          docClasses.add(name);
        } else {
          docClasses.delete(name);
        }
        return docClasses.has(name);
      },
    },
    appendChild() {},
  };

  const appendHead = (node) => {
    const existingIdx = headChildren.indexOf(node);
    if (existingIdx >= 0) headChildren.splice(existingIdx, 1);
    headChildren.push(node);
    if (node?.id) styleNodes.set(node.id, node);
  };

  const documentObj = {
    documentElement: docEl,
    head: {
      appendChild: appendHead,
      children: headChildren,
    },
    body,
    readyState,
    getElementById: (id) => styleNodes.get(id) || null,
    createElement: (tag) => makeNode(tag),
    querySelector(sel) {
      if (sel === '.diag-shell') return targetId === 'diag' && hasRoot ? root : null;
      if (sel === '.shell') return targetId === 'token' && hasRoot ? root : null;
      if (String(sel).includes('qh-embed-shell')) return shell ? {} : null;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener(type, fn, options) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push({ fn, options });
    },
  };

  const topbar =
    topbarBottom > 0 ? { getBoundingClientRect: () => ({ bottom: topbarBottom }) } : null;
  const parentWin = {
    innerHeight: parentInnerHeight,
    document: {
      documentElement: { dataset: {}, style: { getPropertyValue: () => '' } },
      querySelector: (sel) => (sel === '.qh-topbar' ? topbar : null),
    },
    postMessage(msg, messageOrigin) {
      parentMessages.push({ msg, origin: messageOrigin });
    },
  };
  const frameElement = {
    getBoundingClientRect: () => ({
      top: currentFrameTop,
      left: 0,
      width: 1200,
      height: windowInnerHeight,
      bottom: currentFrameTop + windowInnerHeight,
      right: 1200,
    }),
  };
  const windowObj = {
    location: {
      search,
      pathname: `/embed/${targetId}`,
      ...(pageOrigin !== undefined ? { origin: pageOrigin } : {}),
    },
    innerHeight: windowInnerHeight,
    frameElement,
    document: documentObj,
    parent: parentWin,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    postMessage() {},
  };
  windowObj.window = windowObj;

  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      resizeObservers.push(this);
    }
    observe(target, opts) {
      this.targets.push({ target, opts });
    }
    disconnect() {}
  }
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.calls = [];
      mutationObservers.push(this);
    }
    observe(target, opts) {
      this.calls.push({ target, opts });
    }
    disconnect() {}
  }

  const sandbox = {
    window: windowObj,
    document: documentObj,
    URLSearchParams,
    Headers,
    Response,
    fetch: async () => ({ ok: true }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    ResizeObserver: MockResizeObserver,
    MutationObserver: MockMutationObserver,
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(buildEmbedPreloadScript(targetId), sandbox);

  const flushRaf = () => {
    const queued = rafQueue.splice(0);
    for (const fn of queued) fn();
  };
  const heightMessages = () =>
    parentMessages
      .filter((entry) => entry.msg?.type === 'qh-embed-height')
      .map((entry) => JSON.parse(JSON.stringify(entry.msg)));
  const triggerResize = () => {
    for (const ro of resizeObservers) {
      if (ro.targets.some((t) => t.target === root)) ro.cb();
    }
  };
  const triggerMutation = () => {
    for (const mo of mutationObservers) {
      if (mo.calls.some((c) => c.target === root)) mo.cb();
    }
  };
  const requestHeight = ({ source = parentWin, eventOrigin = pageOrigin || '' } = {}) => {
    for (const fn of windowListeners.get('message') || []) {
      fn({ data: { type: 'qh-embed-height-request' }, source, origin: eventOrigin });
    }
  };
  const dispatchWindowMessage = (data, { source = parentWin, eventOrigin = pageOrigin || '' } = {}) => {
    for (const fn of windowListeners.get('message') || []) {
      fn({ data, source, origin: eventOrigin });
    }
  };
  const dispatchDomContentLoaded = () => {
    for (const entry of documentListeners.get('DOMContentLoaded') || []) {
      entry.fn();
    }
  };

  return {
    targetId,
    root,
    body,
    docEl,
    docClasses,
    documentObj,
    documentListeners,
    parentMessages,
    parentWin,
    windowObj,
    styleNodes,
    headChildren,
    resizeObservers,
    mutationObservers,
    windowListeners,
    rafQueue,
    heightMessages,
    flushRaf,
    triggerResize,
    triggerMutation,
    requestHeight,
    dispatchWindowMessage,
    dispatchDomContentLoaded,
    setFrameTop(top) {
      currentFrameTop = top;
    },
  };
}

test('buildEmbedPreloadScript injects seamless embed style only when not in shell mode', () => {
  const rootRule =
    'html:root, html:root body { height: auto !important; min-height: 0 !important; overflow-y: hidden !important; background: transparent !important; background-color: transparent !important; }';
  const allowScrollRule =
    'html.qh-embed-allow-scroll, html.qh-embed-allow-scroll body { overflow-y: auto !important; }';

  const diagRun = createEmbedPreloadHarness({ targetId: 'diag' });
  const diagStyle = diagRun.styleNodes.get('qh-embed-seam-style');
  assert.ok(diagStyle, 'diag embed must inject #qh-embed-seam-style');
  for (const rule of [
    rootRule,
    allowScrollRule,
    '.diag-shell { max-width: none !important; min-height: 0 !important; width: 100% !important; margin: 0 !important; }',
    '.diag-topbar { position: static !important; padding: 0 !important; min-height: 40px !important; align-items: center !important; border-bottom: 0 !important; background: transparent !important; backdrop-filter: none !important; margin-bottom: 12px !important; }',
    '.diag-logo { width: 22px !important; height: 22px !important; }',
    '.diag-brand-copy { gap: 2px !important; }',
    '.diag-brand-title { font-size: 14px !important; font-weight: 650 !important; line-height: 1.3 !important; }',
    '.diag-brand-sub { font-size: 11.5px !important; line-height: 1.4 !important; }',
    '.diag-top-left { flex: 1 1 220px !important; min-width: 0 !important; }',
    '.diag-top-right { flex: 0 1 auto !important; max-width: 100% !important; gap: 6px !important; }',
    '.diag-brand-sub { display: block !important; white-space: normal !important; overflow: visible !important; text-overflow: clip !important; }',
    '.diag-root { padding: 0 !important; }',
  ]) {
    assert.ok(diagStyle.textContent.includes(rule), `diag seamless style must include ${rule}`);
  }
  assert.equal(
    diagStyle.textContent.includes('.topbar-actions { flex: 0 1 auto !important;'),
    false,
    'diag seamless style must not carry token responsive rules'
  );

  const tokenRun = createEmbedPreloadHarness({ targetId: 'token' });
  const tokenStyle = tokenRun.styleNodes.get('qh-embed-seam-style');
  assert.ok(tokenStyle, 'token embed must inject #qh-embed-seam-style');
  for (const rule of [
    rootRule,
    allowScrollRule,
    '.shell { min-height: 0 !important; height: auto !important; }',
    '.topbar { position: static !important; padding: 0 !important; border-bottom: 0 !important; background: transparent !important; backdrop-filter: none !important; gap: 8px !important; margin-bottom: 12px !important; }',
    '.topbar-row { min-height: 40px !important; align-items: center !important; gap: 8px 12px !important; }',
    '.brand { align-items: center !important; gap: 9px !important; }',
    '.brand-logo { width: 22px !important; height: 22px !important; margin-top: 0 !important; }',
    '.brand-copy { gap: 2px !important; }',
    '.brand-title { font-size: 14px !important; font-weight: 650 !important; line-height: 1.3 !important; }',
    '.brand-sub { font-size: 11.5px !important; line-height: 1.4 !important; }',
    '.content { padding: 0 !important; }',
    '.topbar-row { flex-wrap: wrap !important; }',
    '.brand { flex: 1 1 220px !important; min-width: 0 !important; }',
    '.topbar-actions { flex: 0 1 auto !important; flex-wrap: wrap !important; max-width: 100% !important; justify-content: flex-end !important; gap: 6px !important; }',
    '.controls-row { gap: 8px !important; }',
    '.seg-btn { padding: 4px 8px !important; }',
  ]) {
    assert.ok(tokenStyle.textContent.includes(rule), `token seamless style must include ${rule}`);
  }
  assert.equal(tokenStyle.textContent.includes('.diag-topbar'), false, 'token seamless style must not carry diag rules');

  for (const [targetId, search] of [
    ['diag', '?entrypoint=global&shell=1'],
    ['token', '?entrypoint=global&shell=1'],
  ]) {
    const shellRun = createEmbedPreloadHarness({ targetId, search, shell: true });
    assert.equal(
      shellRun.styleNodes.has('qh-embed-seam-style'),
      false,
      `${targetId} shell mode must not inject #qh-embed-seam-style`
    );
    assert.equal(
      shellRun.resizeObservers.length,
      0,
      `${targetId} shell mode must not start auto-height observers`
    );
    shellRun.requestHeight();
    shellRun.flushRaf();
    assert.equal(shellRun.heightMessages().length, 0, `${targetId} shell mode must never post qh-embed-height`);
  }
});

test('buildEmbedPreloadScript auto-height posts content-root height with safety pad, dedupes <2px, and responds to height requests', () => {
  const run = createEmbedPreloadHarness({ targetId: 'diag', rootHeight: 500 });
  const seamObserver = run.mutationObservers.find((mo) => mo.calls.some((c) => c.target === run.root));
  assert.ok(seamObserver, 'auto-height must observe the content root via MutationObserver');
  const rootObserveCall = seamObserver.calls.find((c) => c.target === run.root);
  assert.equal(rootObserveCall.opts.childList, true);
  assert.equal(rootObserveCall.opts.subtree, true);
  assert.equal(rootObserveCall.opts.attributes, true);

  const resizeObserver = run.resizeObservers.find((ro) => ro.targets.some((t) => t.target === run.root));
  assert.ok(resizeObserver, 'auto-height must observe the content root via ResizeObserver');
  assert.ok(run.windowListeners.has('load'), 'auto-height must listen for window load');

  // Initial measurement is scheduled on rAF, not posted synchronously.
  assert.equal(run.heightMessages().length, 0, 'initial height report must be coalesced via rAF');
  assert.equal(run.rafQueue.length, 1, 'only one rAF callback may be queued at a time');
  run.flushRaf();

  let msgs = run.heightMessages();
  assert.equal(msgs.length, 1, 'expected one height report after flush');
  assert.deepEqual(msgs[0], { type: 'qh-embed-height', target: 'diag', height: 528 });
  assert.equal(run.parentMessages.at(-1).origin, '*');
  assert.equal(msgs[0].height, 500 + 28, 'height must be content root + 28px safety pad (never 100vh/document scrollHeight)');

  // < 2px deltas are deduplicated.
  run.root._setHeight(501);
  run.triggerResize();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 1, '1px delta must be deduplicated');

  // >= 2px delta posts the new content-root height.
  run.root._setHeight(520);
  run.triggerResize();
  run.flushRaf();
  msgs = run.heightMessages();
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1].height, 548);

  // Rapid triggers coalesce into one queued frame and one report.
  run.root._setHeight(600);
  run.triggerResize();
  run.triggerResize();
  run.triggerMutation();
  run.triggerResize();
  assert.equal(run.rafQueue.length, 1, 'rapid triggers must coalesce into a single rAF');
  run.flushRaf();
  msgs = run.heightMessages();
  assert.equal(msgs.length, 3);
  assert.equal(msgs[2].height, 628);

  // Incoming height request forces a fresh measurement + report even when unchanged.
  run.requestHeight();
  assert.equal(run.rafQueue.length, 1, 'height request must coalesce through rAF');
  run.flushRaf();
  msgs = run.heightMessages();
  assert.equal(msgs.length, 4, 'height request must force a postMessage even if cached height matches');
  assert.equal(msgs[3].height, 628);
  assert.ok(msgs.every((m) => m.height < 10000), 'never ratchets from body/document scrollHeight');

  const tokenRun = createEmbedPreloadHarness({ targetId: 'token', rootHeight: 410 });
  tokenRun.flushRaf();
  assert.deepEqual(tokenRun.heightMessages(), [{ type: 'qh-embed-height', target: 'token', height: 438 }]);
});

test('buildEmbedPreloadScript re-appends #qh-embed-seam-style to end of head on DOMContentLoaded to beat late stylesheets', () => {
  for (const targetId of ['diag', 'token']) {
    const run = createEmbedPreloadHarness({ targetId, readyState: 'loading' });
    const styleNode = run.styleNodes.get('qh-embed-seam-style');
    assert.ok(styleNode, `${targetId} must inject #qh-embed-seam-style before DOMContentLoaded`);
    const dclListeners = run.documentListeners.get('DOMContentLoaded') || [];
    assert.equal(dclListeners.length, 1, `${targetId} must register a DOMContentLoaded listener`);

    const lateLink = { id: 'late-stylesheet', tagName: 'LINK' };
    run.headChildren.push(lateLink);
    assert.ok(
      run.headChildren.indexOf(styleNode) < run.headChildren.indexOf(lateLink),
      'precondition: late stylesheet is appended after the initial seam style'
    );

    run.dispatchDomContentLoaded();

    assert.equal(
      run.headChildren.filter((node) => node.id === 'qh-embed-seam-style').length,
      1,
      `${targetId} must reuse the existing seam style node without duplicating it`
    );
    assert.ok(
      run.headChildren.indexOf(styleNode) > run.headChildren.indexOf(lateLink),
      `${targetId} seamless style must be re-appended after late <link rel="stylesheet"> nodes`
    );
    if (targetId === 'token') {
      assert.equal(run.headChildren.at(-1), styleNode, 'token seam style must end up at the very end of head');
    }
  }
});

test('buildEmbedPreloadScript auto-height handles shrinking, ignores hidden 0 height, and recovers when re-shown', () => {
  const run = createEmbedPreloadHarness({ targetId: 'diag', rootHeight: 1200 });
  run.flushRaf();
  assert.deepEqual(run.heightMessages().at(-1), { type: 'qh-embed-height', target: 'diag', height: 1228 });

  // Shrinking content must report the smaller height (no ratchet).
  run.root._setHeight(600);
  run.triggerResize();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 2);
  assert.equal(run.heightMessages().at(-1).height, 628);

  // Hidden/display:none root reports 0 -> must be ignored.
  run.root._setHeight(0);
  run.triggerResize();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 2, 'hidden root with 0 height must not post a bogus height');

  // Re-shown at a new height recovers and reports again.
  run.root._setHeight(640);
  run.triggerResize();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 3, 're-shown root must recover and report');
  assert.equal(run.heightMessages().at(-1).height, 668);

  // Re-shown at the last reported height is deduped, yet forced requests still report.
  run.root._setHeight(0);
  run.triggerResize();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 3);
  run.root._setHeight(640);
  run.triggerResize();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 3);
  run.requestHeight();
  run.flushRaf();
  assert.equal(run.heightMessages().length, 4);
  assert.equal(run.heightMessages().at(-1).height, 668);
});

test('buildEmbedPreloadScript restricts height postMessage to same origin and validates height-request and scroll-mode senders', () => {
  const pageOrigin = 'http://127.0.0.1:4321';
  const run = createEmbedPreloadHarness({ targetId: 'diag', rootHeight: 500, pageOrigin });
  run.flushRaf();
  const heightReports = () => run.parentMessages.filter((entry) => entry.msg?.type === 'qh-embed-height');
  assert.equal(heightReports().length, 1);
  assert.equal(heightReports().at(-1).origin, pageOrigin, 'qh-embed-height must target same-origin parent');

  // Trusted parent request forces a report.
  run.requestHeight({ source: run.parentWin, eventOrigin: pageOrigin });
  assert.equal(run.rafQueue.length, 1);
  run.flushRaf();
  assert.equal(run.heightMessages().length, 2);

  // Wrong source or wrong origin is ignored.
  run.requestHeight({ source: { postMessage() {} }, eventOrigin: pageOrigin });
  run.requestHeight({ source: run.parentWin, eventOrigin: 'https://evil.example' });
  run.requestHeight({ source: null, eventOrigin: pageOrigin });
  assert.equal(run.rafQueue.length, 0, 'untrusted height requests must be ignored');
  run.flushRaf();
  assert.equal(run.heightMessages().length, 2);

  // Scroll-mode toggles qh-embed-allow-scroll only for trusted parent messages.
  run.dispatchWindowMessage(
    { type: 'qh-embed-scroll-mode', scroll: true },
    { source: run.parentWin, eventOrigin: pageOrigin }
  );
  assert.equal(run.docEl.classList.contains('qh-embed-allow-scroll'), true);

  run.dispatchWindowMessage(
    { type: 'qh-embed-scroll-mode', scroll: false },
    { source: { postMessage() {} }, eventOrigin: pageOrigin }
  );
  assert.equal(run.docEl.classList.contains('qh-embed-allow-scroll'), true, 'wrong source must not toggle scroll mode');

  run.dispatchWindowMessage(
    { type: 'qh-embed-scroll-mode', scroll: false },
    { source: run.parentWin, eventOrigin: 'https://evil.example' }
  );
  assert.equal(run.docEl.classList.contains('qh-embed-allow-scroll'), true, 'cross-origin scroll mode must be ignored');

  run.dispatchWindowMessage(
    { type: 'qh-embed-scroll-mode', scroll: false },
    { source: run.parentWin, eventOrigin: pageOrigin }
  );
  assert.equal(run.docEl.classList.contains('qh-embed-allow-scroll'), false);

  // Opaque origin falls back to '*'.
  const opaqueRun = createEmbedPreloadHarness({ targetId: 'diag', rootHeight: 500, pageOrigin: 'null' });
  opaqueRun.flushRaf();
  const opaqueReports = opaqueRun.parentMessages.filter((entry) => entry.msg?.type === 'qh-embed-height');
  assert.equal(opaqueReports.at(-1).origin, '*');
  opaqueRun.requestHeight({ source: opaqueRun.parentWin, eventOrigin: 'http://anything.example' });
  opaqueRun.flushRaf();
  assert.equal(opaqueRun.heightMessages().length, 2, 'opaque origin fallback accepts trusted parent requests');
});

test('buildEmbedPreloadScript clamps token #cursor-tip inside visible iframe viewport below parent sticky topbar', () => {
  const pageOrigin = 'http://127.0.0.1:4321';
  const run = createEmbedPreloadHarness({
    targetId: 'token',
    rootHeight: 2200,
    pageOrigin,
    parentInnerHeight: 800,
    frameTop: -200,
    topbarBottom: 50,
    windowInnerHeight: 2000,
  });

  const listeners = run.documentListeners.get('mousemove') || [];
  assert.equal(listeners.length, 1, 'token embed must register one document mousemove listener');
  assert.equal(listeners[0].options?.passive, true, 'mousemove listener must be passive');
  assert.notEqual(listeners[0].options?.capture, true, 'listener must run in bubble phase');

  let hasHiddenClass = false;
  const tip = {
    style: { display: 'block', top: '20px' },
    offsetHeight: 100,
    classList: { contains: (cls) => cls === 'hidden' && hasHiddenClass },
  };
  run.documentObj.getElementById = (id) => (id === 'cursor-tip' ? tip : null);
  const move = (clientY) => listeners[0].fn({ clientY });

  // Visible bounds in iframe coordinates with frameTop=-200, topbarBottom=50:
  // minTop = max(8, ceil(50 - (-200)) + 8) = 258
  // maxBottom = min(2000 - 8, floor(800 - (-200)) - 8) = 992
  move(700);
  assert.equal(tip.style.top, '714px', 'tip above visible bound moves below cursor when it fits');

  tip.style.top = '20px';
  move(890);
  assert.equal(tip.style.top, '258px', 'below-cursor placement overflowing maxBottom clamps to minTop');

  tip.style.top = '950px';
  move(950);
  assert.equal(tip.style.top, '892px', 'tip overflowing bottom clamps to maxBottom - offsetHeight');

  // Hidden tip states are ignored.
  hasHiddenClass = true;
  tip.style.top = '20px';
  move(700);
  assert.equal(tip.style.top, '20px', 'hidden class must skip clamp');
  hasHiddenClass = false;
  tip.style.display = 'none';
  move(700);
  assert.equal(tip.style.top, '20px', 'display:none must skip clamp');
  tip.style.display = 'block';
  tip.offsetHeight = 0;
  move(700);
  assert.equal(tip.style.top, '20px', 'zero-height tip must skip clamp');
  tip.offsetHeight = 100;

  // Non-numeric top is left untouched.
  tip.style.top = '';
  move(700);
  assert.equal(tip.style.top, '', 'non-numeric style.top must be left untouched');

  // Scrolling further recalculates bounds.
  run.setFrameTop(-400);
  tip.style.top = '10px';
  move(500);
  assert.equal(tip.style.top, '514px', 'new frame offset recalculates visible bounds');

  // Never throws when DOM/parent measurements fail.
  const originalGetRect = run.windowObj.frameElement.getBoundingClientRect;
  run.windowObj.frameElement.getBoundingClientRect = () => {
    throw new Error('boom');
  };
  assert.doesNotThrow(() => move(700));
  run.windowObj.frameElement.getBoundingClientRect = originalGetRect;

  // Does not run in shell mode or for diag.
  for (const scenario of [
    { targetId: 'token', search: '?entrypoint=global&shell=1', shell: true },
    { targetId: 'diag' },
  ]) {
    const other = createEmbedPreloadHarness(scenario);
    assert.equal(
      (other.documentListeners.get('mousemove') || []).length,
      0,
      `${scenario.targetId}${scenario.shell ? ' shell' : ''} must not register token cursor-tip clamp`
    );
  }
});
