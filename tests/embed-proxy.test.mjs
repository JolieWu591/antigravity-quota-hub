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
