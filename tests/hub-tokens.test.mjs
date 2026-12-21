import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import vm from 'node:vm';

import { createQuotaServer, startQuotaSidecar } from '../sidecar/server.mjs';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-15T12:00:00.000Z'); // 2026-12-15 20:00 GMT+8
const TODAY_KEY = '2026-12-15';
const FAKE_KEY = 'sk-hub-tokens-secret-must-not-leak';

function jsonl(entries) {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

async function startStubHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function buildTestOpenCodeDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT
      );
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT
      );
    `);

    db.prepare('INSERT INTO session_v2 (id, directory, title) VALUES (?, ?, ?)').run(
      'opc-ses-v2',
      'D:\\Work\\hub-v2',
      'V2 Work',
    );
    db.prepare('INSERT INTO session (id, directory, title) VALUES (?, ?, ?)').run(
      'opc-ses-v1',
      'D:\\Work\\hub-v1',
      'V1 Work',
    );

    const insV2 = db.prepare(
      'INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)',
    );
    const insV1 = db.prepare(
      'INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
    );

    // Today: OPC · Zen
    insV2.run(
      'msg-zen-today',
      'opc-ses-v2',
      'assistant',
      Date.parse('2026-12-15T06:00:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' },
        tokens: { input: 200, output: 50, reasoning: 20, cache: { read: 700, write: 100 } },
        cost: 0,
      }),
    );

    // 5 days ago: OPC · Go
    insV2.run(
      'msg-go-5d',
      'opc-ses-v2',
      'assistant',
      Date.parse('2026-12-10T06:00:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
        tokens: { input: 300, output: 100, reasoning: 40, cache: { read: 1200, write: 0 } },
        cost: 0,
      }),
    );

    // 45 days ago (in 90d, out of 30d): OPC · Go in v1 table
    insV1.run(
      'msg-go-45d',
      'opc-ses-v1',
      Date.parse('2026-10-31T06:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4-flash',
        tokens: { input: 400, output: 80, reasoning: 0, cache: { read: 800, write: 0 } },
        cost: 0.02,
      }),
    );

    // 120 days ago (only in all): OPC · Zen in v1 table
    insV1.run(
      'msg-zen-120d',
      'opc-ses-v1',
      Date.parse('2026-08-17T06:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-zen',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 500, output: 120, reasoning: 0, cache: { read: 500, write: 0 } },
        cost: 0,
      }),
    );

    // MiniMax rows in BOTH v2 and v1 MUST BE STRICTLY EXCLUDED.
    insV2.run(
      'msg-minimax-v2',
      'opc-ses-v2',
      'assistant',
      Date.parse('2026-12-15T07:00:00.000Z'),
      JSON.stringify({
        model: { providerID: 'minimax-cn-coding-plan', id: 'MiniMax-M3' },
        tokens: { input: 90000, output: 9000, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 5.5,
      }),
    );
    insV1.run(
      'msg-minimax-v1',
      'opc-ses-v1',
      Date.parse('2026-12-14T07:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'minimax',
        modelID: 'MiniMax-M2.7',
        tokens: { input: 80000, output: 8000, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 4.5,
      }),
    );
  } finally {
    db.close();
  }
}

function buildTestCodexDir(codexDir) {
  const writeSession = (rel, entries) => {
    const full = path.join(codexDir, 'sessions', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, jsonl(entries), 'utf8');
  };

  // Today: has both token_usage_record AND event_msg:token_count (must not double count)
  writeSession('2026/12/today.jsonl', [
    { timestamp: '2026-12-15T01:00:00.000Z', type: 'session_meta', payload: { id: 'gpt-today', cwd: 'C:\\repo\\alpha' } },
    {
      timestamp: '2026-12-15T01:05:00.000Z',
      type: 'token_usage_record',
      payload: {
        model: 'gpt-6.3-astra',
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 600,
          cache_write_input_tokens: 0,
          output_tokens: 100,
          reasoning_output_tokens: 20,
          total_tokens: 1100,
        },
      },
    },
    {
      timestamp: '2026-12-15T01:05:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 999999,
            cached_input_tokens: 0,
            output_tokens: 999999,
            total_tokens: 1999998,
          },
        },
      },
    },
  ]);

  // 20 days ago (in 30d, out of 7d)
  writeSession('2026/11/20d.jsonl', [
    { timestamp: '2026-11-25T10:00:00.000Z', type: 'session_meta', payload: { id: 'gpt-20d', cwd: 'C:\\repo\\beta' } },
    {
      timestamp: '2026-11-25T10:02:00.000Z',
      type: 'token_usage_record',
      payload: {
        model: 'gpt-6.2-sol',
        usage: {
          input_tokens: 500,
          cached_input_tokens: 200,
          cache_write_input_tokens: 50,
          output_tokens: 150,
          reasoning_output_tokens: 30,
          total_tokens: 650,
        },
      },
    },
  ]);
}

async function createTokensHarness(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-hub-tok-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  });
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex-secret-root');
  const dbPath = opts.missingDb
    ? path.join(root, 'missing-opencode.db')
    : path.join(root, 'opencode-secret.db');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'secrets.local.json'),
    JSON.stringify({ opencodeGoApiKey: FAKE_KEY }),
    'utf8',
  );

  buildTestCodexDir(codexDir);
  if (opts.corruptDb) {
    fs.writeFileSync(dbPath, 'not a sqlite file', 'utf8');
  } else if (!opts.missingDb) {
    buildTestOpenCodeDb(dbPath);
  }

  const agyRequests = [];
  let embedBackends;
  if (opts.agyUnavailable) {
    embedBackends = { token: false };
  } else {
    const stub = await startStubHttpServer(t, (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      agyRequests.push(url.pathname + url.search);
      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/api/analytics') {
        const range = url.searchParams.get('range') || '30d';
        const scale = range === 'today' ? 1 : range === '7d' ? 2 : range === '30d' ? 3 : 4;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            range,
            kpi: {
              totalTokens: 1000 * scale,
              inputTokens: 200 * scale,
              cacheReadTokens: 700 * scale,
              outputTokens: 100 * scale,
              thinkingTokens: 40 * scale,
              billableTokens: 300 * scale,
              costUsd: 0.25 * scale,
              calls: 5 * scale,
              cacheHitRate: 700 / 900,
            },
            heatmap: [
              {
                date: TODAY_KEY,
                total: 1000,
                billable: 300,
                input: 200,
                cacheRead: 700,
                output: 100,
                thinking: 40,
                calls: 5,
                costUsd: 0.25,
              },
            ],
            models: [
              {
                model: 'Gemini 4 Neon (High)',
                total: 1000 * scale,
                billable: 300 * scale,
                input: 200 * scale,
                cacheRead: 700 * scale,
                output: 100 * scale,
                thinking: 40 * scale,
                calls: 5 * scale,
                costUsd: 0.25 * scale,
              },
            ],
            projects: [
              {
                key: 'external-quota-bar',
                name: 'external-quota-bar',
                total: 1000 * scale,
                billable: 300 * scale,
                input: 200 * scale,
                cacheRead: 700 * scale,
                output: 100 * scale,
                thinking: 40 * scale,
                calls: 5 * scale,
                costUsd: 0.25 * scale,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    embedBackends = { token: { baseUrl: stub.baseUrl } };
  }

  return { root, dataDir, codexDir, dbPath, embedBackends, agyRequests };
}

test('GET /api/hub/tokens aggregates AGY, Codex incremental cache, and OpenCode Go/Zen SQLite with zero MiniMax', async (t) => {
  const h = await createTokensHarness(t);
  const server = createQuotaServer({
    port: 0,
    dataDir: h.dataDir,
    codexDir: h.codexDir,
    openCodeDbPath: h.dbPath,
    embedBackends: h.embedBackends,
    nowFn: () => NOW,
    cacheTtlMs: 60000,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Default 30d request: parses Codex logs cleanly (no cache hits yet)
  const r30 = await fetch(`${baseUrl}/api/hub/tokens?range=30d`).then((r) => r.json());
  assert.equal(r30.ok, true);
  assert.equal(r30.range, '30d');
  assert.equal(r30.timezone, 'GMT+8');
  assert.equal(r30.sources.agy.available, true);
  assert.equal(r30.sources.gpt.available, true);
  assert.equal(r30.sources.gpt.parsedFiles, 2);
  assert.equal(r30.sources.gpt.cacheHits, 0);
  assert.equal(r30.sources.opc.available, true);
  assert.equal(r30.sources.opc.source, 'sqlite');

  // Assert zero MiniMax & zero secrets/raw root paths anywhere in payload
  const raw30 = JSON.stringify(r30);
  assert.equal(raw30.toLowerCase().includes('minimax'), false);
  assert.equal(raw30.includes(FAKE_KEY), false);
  assert.equal(raw30.includes(h.root), false);

  // Verify 30d numbers:
  // AGY (scale=3): total=3000, net=900, calls=15
  // GPT (today + 20d): (400+600+100=1100, net=400+100=500) + (250+200+50+150=650, net=250+150=400) => total=1750, net=900, calls=2
  // OPC (today zen + 5d go): zen(200+700+100+50+20=1070, net=270) + go(300+1200+100+40=1640, net=440) => opc total=2710, net=710, calls=2
  assert.equal(r30.summary.platforms.agy.totalTokens, 3000);
  assert.equal(r30.summary.platforms.agy.netTokens, 900);
  assert.equal(r30.summary.platforms.gpt.totalTokens, 1750);
  assert.equal(r30.summary.platforms.gpt.netTokens, 900);
  assert.equal(r30.summary.platforms.opc.totalTokens, 2710);
  assert.equal(r30.summary.platforms.opc.netTokens, 710);
  assert.equal(r30.ext.opcSplit.go.totalTokens, 1640);
  assert.equal(r30.ext.opcSplit.zen.totalTokens, 1070);
  assert.equal(r30.ext.opcSplit.totalTokens, 2710);
  assert.equal(r30.summary.kpi.totalTokens, 3000 + 1750 + 2710);
  assert.equal(r30.summary.kpi.netTokens, 900 + 900 + 710);
  assert.equal(r30.ext.kpi.totalTokens, 1750 + 2710);
  assert.equal(r30.ext.kpi.netTokens, 900 + 710);
  assert.ok(r30.summary.kpi.cacheHitRate >= 0 && r30.summary.kpi.cacheHitRate <= 1);
  assert.ok(r30.ext.kpi.cacheHitRate >= 0 && r30.ext.kpi.cacheHitRate <= 1);
  assert.equal(r30.summary.heatmap.weeks, 26);
  assert.equal(r30.summary.heatmap.days.length, 182);
  assert.equal(r30.ext.recentSessions.length, 4);
  assert.equal(r30.ext.recentSessions.some((s) => s.sessionId === 'opc-ses-v2' && s.tier === 'opc-go' && s.totalTokens === 1640), true);
  assert.equal(r30.ext.recentSessions.some((s) => s.sessionId === 'opc-ses-v2' && s.tier === 'opc-zen' && s.totalTokens === 1070), true);

  // 2. Second request with force=1 bypasses route cache & verifies Codex on-disk incremental index cache hits!
  const r30Force = await fetch(`${baseUrl}/api/hub/tokens?range=30d&force=1`).then((r) => r.json());
  assert.equal(r30Force.sources.gpt.parsedFiles, 0);
  assert.equal(r30Force.sources.gpt.cacheHits, 2);

  // 3. Monotonic time-range checks across today / 7d / 30d / 90d / all
  const rToday = await fetch(`${baseUrl}/api/hub/tokens?range=today`).then((r) => r.json());
  const r7 = await fetch(`${baseUrl}/api/hub/tokens?range=7d`).then((r) => r.json());
  const r90 = await fetch(`${baseUrl}/api/hub/tokens?range=90d`).then((r) => r.json());
  const rAll = await fetch(`${baseUrl}/api/hub/tokens?range=all`).then((r) => r.json());

  assert.equal(rToday.ext.kpi.totalTokens, 1100 + 1070);
  assert.equal(r7.ext.kpi.totalTokens, 1100 + 1070 + 1640);
  assert.equal(r90.ext.opcSplit.go.totalTokens, 1640 + 1280);
  assert.equal(rAll.ext.opcSplit.zen.totalTokens, 1070 + 1120);
  assert.ok(h.agyRequests.some((u) => u.includes('range=all&days=0')));

  assert.ok(rToday.summary.kpi.totalTokens <= r7.summary.kpi.totalTokens);
  assert.ok(r7.summary.kpi.totalTokens <= r30.summary.kpi.totalTokens);
  assert.ok(r30.summary.kpi.totalTokens <= r90.summary.kpi.totalTokens);
  assert.ok(r90.summary.kpi.totalTokens <= rAll.summary.kpi.totalTokens);
  assert.equal(JSON.stringify(rAll).toLowerCase().includes('minimax'), false);
});

test('GET /api/hub/tokens degrades gracefully when AGY proxy is unavailable or OpenCode DB falls back to CLI', async (t) => {
  const h = await createTokensHarness(t, { agyUnavailable: true, corruptDb: true });
  const server = createQuotaServer({
    port: 0,
    dataDir: h.dataDir,
    codexDir: h.codexDir,
    openCodeDbPath: h.dbPath,
    embedBackends: h.embedBackends,
    nowFn: () => NOW,
    execImpl: () =>
      JSON.stringify({
        models: [
          {
            model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
            steps: 5,
            tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 500, write: 0 } },
            cost: 0,
          },
          {
            model: { providerID: 'minimax', id: 'MiniMax-M3' },
            steps: 99,
            tokens: { input: 99999, output: 9999, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 10,
          },
        ],
      }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const res = await fetch(`http://127.0.0.1:${port}/api/hub/tokens?range=30d`);
  assert.equal(res.status, 200);
  const cliHub = await res.json();
  assert.equal(cliHub.ok, true);
  assert.equal(cliHub.sources.agy.available, false);
  assert.equal(cliHub.sources.opc.available, true);
  assert.equal(cliHub.sources.opc.source, 'cli');
  assert.equal(cliHub.ext.opcSplit.go.totalTokens, 630);
  assert.equal(cliHub.ext.opcSplit.zen.totalTokens, 0);
  assert.equal(cliHub.ext.heatmap.days[181].byPlatform.opc.totalTokens, 0);
  assert.equal(cliHub.ext.recentSessions.some((s) => s.sessionId === 'cli-stats'), false);
  assert.equal(JSON.stringify(cliHub).toLowerCase().includes('minimax'), false);
  assert.equal(JSON.stringify(cliHub).includes(FAKE_KEY), false);
});

test('GET /api/hub/tokens skips unselected sources and keeps the response shape', async (t) => {
  const h = await createTokensHarness(t, { missingDb: true });
  let cliCalls = 0;
  const server = createQuotaServer({
    port: 0,
    dataDir: h.dataDir,
    codexDir: h.codexDir,
    openCodeDbPath: h.dbPath,
    embedBackends: h.embedBackends,
    nowFn: () => NOW,
    execImpl: () => {
      cliCalls += 1;
      return '{"models":[{"providerID":"opencode-go","modelID":"deepseek","tokens":100,"calls":2}]}';
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/hub/tokens?range=30d`;

  const gpt = await fetch(`${url}&scope=gpt`).then((r) => r.json());
  const opc = await fetch(`${url}&scope=opc`).then((r) => r.json());
  for (const result of [gpt, opc]) {
    assert.equal(result.ok, true);
    assert.deepEqual(Object.keys(result.sources).sort(), ['agy', 'gpt', 'opc']);
    assert.deepEqual(Object.keys(result.summary.platforms).sort(), ['agy', 'gpt', 'opc']);
    assert.deepEqual(Object.keys(result.ext.platforms).sort(), ['gpt', 'opc']);
    assert.equal(result.sources.agy.available, false);
    assert.equal(result.summary.platforms.agy.totalTokens, 0);
  }
  assert.equal(gpt.sources.gpt.available, true);
  assert.equal(gpt.sources.opc.available, false);
  assert.equal(gpt.ext.platforms.opc.calls, 0);
  assert.equal(opc.sources.opc.source, 'cli');
  assert.equal(opc.sources.gpt.filesScanned, 0);
  assert.equal(opc.sources.gpt.cacheHits, 0);
  assert.equal(opc.ext.platforms.gpt.calls, 0);
  assert.equal(opc.view.kpi.calls, 2);
  assert.equal(cliCalls, 1);
  assert.equal(h.agyRequests.some((url) => url.startsWith('/api/analytics')), false);
});

test('GET /api/hub/tokens invalidates range cache across GMT+8 midnight rollover', async (t) => {
  const h = await createTokensHarness(t);
  let clockMs = Date.parse('2026-12-15T15:59:50.000Z'); // 23:59:50 GMT+8 on 2026-12-15
  const server = createQuotaServer({
    port: 0,
    dataDir: h.dataDir,
    codexDir: h.codexDir,
    openCodeDbPath: h.dbPath,
    embedBackends: { token: false },
    nowFn: () => clockMs,
    cacheTtlMs: 60000,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const beforeMidnight = await fetch(`http://127.0.0.1:${port}/api/hub/tokens?range=today`).then((r) => r.json());
  assert.equal(beforeMidnight.ext.kpi.totalTokens, 1100 + 1070);

  // Advance 20 seconds -> crosses GMT+8 midnight into 2026-12-16 (within 60s TTL!)
  clockMs += 20 * 1000;
  const afterMidnight = await fetch(`http://127.0.0.1:${port}/api/hub/tokens?range=today`).then((r) => r.json());
  assert.equal(afterMidnight.ext.kpi.totalTokens, 0);
  assert.equal(afterMidnight.summary.heatmap.days[181].date, '2026-12-16');
});

function createTokensFilterUiEnv(tokensPayload) {
  const html = fs.readFileSync(path.resolve('sidecar/ui/index.html'), 'utf8');
  const js = fs.readFileSync(path.resolve('sidecar/ui/hub.js'), 'utf8');
  const elementsById = new Map();
  const docListeners = new Map();
  const windowListeners = new Map();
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

  const documentObj = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    activeElement: null,
    visibilityState: 'visible',
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (sel) => {
      if (sel === '[data-panel="quota:diag-native"]') return panelDiag;
      if (sel === '[data-panel="tokens:native"]') return panelTokens;
      if (sel === '[data-panel="reset:main"]') return panelReset;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '.qh-panel') return panels;
      if (sel === '[data-diag-cur]') return currencyButtons.filter((b) => b.dataset.diagCur !== undefined);
      if (sel === '[data-pricing-cur]') return currencyButtons.filter((b) => b.dataset.pricingCur !== undefined);
      if (sel === '[data-pricing-tab]') return pricingTabButtons;
      if (sel === '[data-brand-logo]') return brandLogoEls;
      return [];
    },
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
    scrollTo: () => {},
  };

  const jsonResponse = (obj) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(obj),
  });
  const pricingPayload = {
    ok: true,
    syncedAt: '2026-12-17T02:00:00.000Z',
    fx: { rate: 6.71, mode: 'live', stale: false },
    deepseekStatus: {
      offPeak: true,
      period: 'off_peak',
      reason: 'off_peak_hour',
      holidayName: null,
      nextTransitionAt: '2026-12-17T01:00:00.000Z',
    },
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
    fx: { rate: 6.71, mode: 'live', stale: false },
  };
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
    fetch: async (url) => {
      const s = String(url);
      fetchCalls.push(s);
      if (s.includes('/api/hub/pricing')) return jsonResponse(pricingPayload);
      if (s.includes('/api/hub/tokens')) return jsonResponse(tokensPayload);
      if (s.includes('/api/hub/diag')) return jsonResponse(diagPayload);
      if (s.includes('/api/reset-monitor')) return jsonResponse({ ok: true, banner: null, sync: {} });
      return jsonResponse({ ok: true, cards: [], events: [], dismissedEvents: [] });
    },
  };
  vm.runInNewContext(js, context);
  return { context, documentObj, elementsById, fetchCalls, primaryTabsEl, tabButtons, panelTokens, tabPanel: elementsById.get('qh-ta-tab-panel') };
}

function modelRowSelections(html) {
  return html
    .split('<div class="ta-bar-item clickable')
    .slice(1)
    .map((chunk) => ({
      selected: chunk.startsWith(' selected'),
      platform: (chunk.match(/data-model-platform="([^"]*)"/) || [])[1] || '',
      tier: (chunk.match(/data-model-tier="([^"]*)"/) || [])[1] || '',
    }));
}

test('Token 统计 model row linkage tracks model + platform + tier so same-name Go/Zen rows never cross-highlight', async () => {
  const baseRow = {
    total: 100,
    billable: 100,
    calls: 1,
    input: 10,
    cacheRead: 0,
    cacheWrite: 0,
    output: 5,
    reasoning: 0,
    costUsd: 0.01,
    rateSummary: null,
  };
  const tokensPayload = {
    ok: true,
    generatedAt: '2026-12-17T02:00:00.000Z',
    view: {
      kpi: {
        weighted: 300,
        total: 300,
        billable: 300,
        calls: 3,
        inputTokens: 30,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 15,
        thinkingTokens: 0,
        cacheHitRate: 0,
        activeDays: 1,
        windowDays: 1,
        peakByMetric: null,
        peakDay: null,
        costUsd: 0.03,
      },
      daily: [],
      pools: [],
      models: [
        {
          ...baseRow,
          model: 'DeepSeek V4.1 Flash',
          platform: 'opc',
          tier: 'opc-go',
          label: 'OpenCode · Go',
          pool: 'OPC · Go',
          weighted: 200,
        },
        {
          ...baseRow,
          model: 'DeepSeek V4.1 Flash',
          platform: 'opc',
          tier: 'opc-zen',
          label: 'OpenCode · Zen',
          pool: 'OPC · Zen',
          weighted: 100,
        },
      ],
      scenarios: [],
      projects: [],
      topConversations: [],
    },
  };
  const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
  const env = createTokensFilterUiEnv(tokensPayload);
  await wait();

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await wait();

  assert.equal(modelRowSelections(env.tabPanel.innerHTML).length, 2, '三端总览 must render both same-name rows');
  assert.equal(env.tabPanel.innerHTML.includes('data-model-tier="opc-go"'), true);
  assert.equal(env.tabPanel.innerHTML.includes('data-model-tier="opc-zen"'), true);

  const tokensRequests = () => env.fetchCalls.filter((u) => u.includes('/api/hub/tokens'));
  const lastTokensParams = () => new URL(tokensRequests().at(-1), 'http://127.0.0.1').searchParams;
  const clickModelRow = (tier) => {
    const row = env.documentObj.createElement('div');
    row.dataset.filterModel = 'DeepSeek V4.1 Flash';
    row.dataset.modelPlatform = 'opc';
    row.dataset.modelTier = tier;
    env.panelTokens.dispatch('click', { target: row });
  };
  const selectedKeys = () =>
    modelRowSelections(env.tabPanel.innerHTML)
      .filter((r) => r.selected)
      .map((r) => `${r.platform}:${r.tier}`);
  const activeBar = () => env.elementsById.get('qh-ta-active-filters');

  // Click the OpenCode Go row: only Go highlights; request carries model + platform + tier.
  clickModelRow('opc-go');
  await wait();
  let req = tokensRequests().at(-1);
  assert.ok(req.includes('model=DeepSeek+V4.1+Flash'), `expected encoded model param in ${req}`);
  assert.ok(req.includes('modelPlatform=opc'), `expected modelPlatform param in ${req}`);
  assert.ok(req.includes('modelTier=opc-go'), `expected modelTier param in ${req}`);
  assert.equal(lastTokensParams().get('model'), 'DeepSeek V4.1 Flash');
  assert.equal(lastTokensParams().get('modelPlatform'), 'opc');
  assert.equal(lastTokensParams().get('modelTier'), 'opc-go');
  assert.deepEqual(selectedKeys(), ['opc:opc-go'], 'only the opc-go row may be highlighted');
  assert.equal(activeBar().hidden, false);
  assert.ok(activeBar().innerHTML.includes('模型：DeepSeek V4.1 Flash'));

  // Click the same-name OpenCode Zen row: selection switches to Zen instead of clearing.
  clickModelRow('opc-zen');
  await wait();
  req = tokensRequests().at(-1);
  assert.ok(req.includes('model=DeepSeek+V4.1+Flash'), `expected encoded model param in ${req}`);
  assert.ok(req.includes('modelPlatform=opc'), `expected modelPlatform param in ${req}`);
  assert.ok(req.includes('modelTier=opc-zen'), `expected modelTier param in ${req}`);
  assert.equal(req.includes('modelTier=opc-go'), false, 'stale Go tier must not leak into Zen request');
  assert.deepEqual(selectedKeys(), ['opc:opc-zen'], 'clicking Zen row switches selection to Zen');
  assert.equal(activeBar().hidden, false, 'Zen selection must remain active (not toggle off)');

  // Clearing the model chip resets model, modelPlatform, and modelTier together.
  const clearChip = env.documentObj.createElement('button');
  clearChip.dataset.taClear = 'model';
  env.panelTokens.dispatch('click', { target: clearChip });
  await wait();
  const clearedParams = lastTokensParams();
  assert.equal(clearedParams.get('model'), null);
  assert.equal(clearedParams.get('modelPlatform'), null);
  assert.equal(clearedParams.get('modelTier'), null);
  assert.deepEqual(selectedKeys(), [], 'clearing model chip removes row highlight');
  assert.equal(activeBar().hidden, true);
  assert.equal(activeBar().innerHTML, '');

  // Re-entering the Token tab resets modelPlatform/modelTier along with model.
  clickModelRow('opc-go');
  await wait();
  assert.deepEqual(selectedKeys(), ['opc:opc-go']);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'quota') });
  await wait();
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await wait();
  const resetParams = lastTokensParams();
  assert.equal(resetParams.get('model'), null);
  assert.equal(resetParams.get('modelPlatform'), null);
  assert.equal(resetParams.get('modelTier'), null);
  assert.deepEqual(selectedKeys(), [], 'tab re-entry reset must clear model selection');
});

test('Token 统计 model rows omit platform icons on single-platform scopes but keep them in 三端总览', () => {
  const js = fs.readFileSync(path.resolve('sidecar/ui/hub.js'), 'utf8');
  const start = js.indexOf("    if (taState.tab === 'models') {");
  const end = js.indexOf("    if (taState.tab === 'scenarios') {");
  assert.ok(start >= 0 && end > start, 'models breakdown block must exist in hub.js');
  const block = js.slice(start, end);
  const render = new Function(
    'document',
    'taState',
    'taActiveScope',
    'taMetricVal',
    'taFmtMetric',
    'escapeHtml',
    'formalizePlatformPoolTitle',
    'fmtMoney',
    'fmtTok',
    'fmtPct',
    'taRowOutput',
    'taCacheRate',
    'taRenderStackedBar',
    'platformBaseKey',
    'platformBaseDisplayName',
    'platformSubPoolTag',
    'platformIconHtml',
    'view',
    `const tb = document.getElementById('qh-ta-tab-toolbar');
     const panel = document.getElementById('qh-ta-tab-panel');
     if (!tb || !panel) return;
     ${block}`,
  );
  const renderForScope = (scope, models) => {
    const panel = { innerHTML: '' };
    const toolbar = { hidden: false, innerHTML: '' };
    render(
      {
        getElementById: (id) =>
          id === 'qh-ta-tab-panel' ? panel : id === 'qh-ta-tab-toolbar' ? toolbar : null,
      },
      { tab: 'models', modelGroup: 'models', pool: '', model: '', metric: 'weighted' },
      () => scope,
      (row) => Number(row.weighted) || 0,
      (v) => String(v),
      (v) => String(v ?? ''),
      (v) => String(v ?? ''),
      (v) => `$${Number(v || 0).toFixed(2)}`,
      (v) => String(v),
      (v) => `${v}`,
      (row) => Number(row.output) || 0,
      () => 0.5,
      () => '<div class="ta-bar-track"></div>',
      (id) => {
        const key = String(id || '').trim().toLowerCase();
        if (key === 'opc' || key === 'opc-go' || key === 'opc-zen') return 'opc';
        if (key === 'agy') return 'agy';
        if (key === 'gpt') return 'gpt';
        return '';
      },
      (id) => {
        const key = String(id || '').trim().toLowerCase();
        if (key === 'agy') return 'Antigravity';
        if (key === 'gpt') return 'Codex';
        if (key === 'opc') return 'OpenCode';
        return String(id || '');
      },
      (id) => {
        const key = String(id || '').trim().toLowerCase();
        if (key === 'opc-go') return 'Go';
        if (key === 'opc-zen') return 'Zen';
        return '';
      },
      (id) => `<span class="qh-inline-brand-icon qh-logo-${id}">ICON</span>`,
      { pools: [], models, scenarios: [], projects: [] },
    );
    return panel.innerHTML;
  };
  const models = [
    { model: 'GPT-6.3 Astra', platform: 'gpt', tier: 'gpt', label: 'Codex', weighted: 3000, calls: 3, costUsd: 0.1, input: 10, cacheRead: 0, output: 5 },
    { model: 'DeepSeek V4.1 Flash', platform: 'opc', tier: 'opc-go', label: 'OpenCode · Go', weighted: 2000, calls: 2, costUsd: 0.05, input: 10, cacheRead: 0, output: 5 },
    { model: 'DeepSeek V4.1 Flash (Free)', platform: 'opc', tier: 'opc-zen', label: 'OpenCode · Zen', weighted: 1000, calls: 1, costUsd: 0.01, input: 10, cacheRead: 0, output: 5 },
    { model: 'Gemini Neon', platform: 'agy', tier: 'agy', label: 'Antigravity', weighted: 500, calls: 1, costUsd: 0.02, input: 10, cacheRead: 0, output: 5 },
  ];
  const stripRows = (html) => html.slice(html.indexOf('<div class="ta-bar-list">'));

  const allHtml = renderForScope('all', models);
  assert.ok(stripRows(allHtml).includes('<span class="ta-pool-tag"><span class="qh-inline-brand-icon'), '三端总览 keeps platform icons in model-row pills');
  assert.ok(allHtml.includes('<span class="ta-tier-tag">Go</span>') && allHtml.includes('<span class="ta-tier-tag">Zen</span>'));

  for (const scope of ['gpt', 'opc']) {
    const scopeHtml = stripRows(renderForScope(scope, models));
    assert.ok(scopeHtml.includes('<span class="ta-pool-tag"><span>'), `${scope} renders pure text platform pill`);
    assert.equal(scopeHtml.includes('qh-inline-brand-icon'), false, `${scope} single-platform model rows must omit platform icon`);
  }
  const opcHtml = stripRows(renderForScope('opc', models));
  assert.ok(opcHtml.includes('<span class="ta-tier-tag">Go</span>'), 'OpenCode keeps Go tier pill');
  assert.ok(opcHtml.includes('<span class="ta-tier-tag">Zen</span>'), 'OpenCode keeps Zen tier pill');
});

test('startQuotaSidecar registers /api/hub/tokens on SidecarApp and UI assets expose dual token views', async (t) => {
  const h = await createTokensHarness(t);
  const routes = [];
  class FakeSidecarApp {
    page() {}
    api(route, handler, method = 'GET') {
      routes.push({ route, handler, method });
    }
    async run() {}
    async close() {}
  }

  const handle = await startQuotaSidecar({
    port: 0,
    dataDir: h.dataDir,
    codexDir: h.codexDir,
    openCodeDbPath: h.dbPath,
    embedBackends: h.embedBackends,
    nowFn: () => NOW,
    sidecarSdk: {
      SidecarApp: FakeSidecarApp,
      Response: class FakeResponse {
        constructor(body, init) {
          this.body = body;
          this.init = init;
        }
      },
    },
  });
  t.after(() => handle.close());

  const tokenRoute = routes.find((r) => r.route === '/api/hub/tokens' && r.method === 'GET');
  assert.ok(tokenRoute, 'SidecarApp should register GET /api/hub/tokens');
  const sdkPayload = await tokenRoute.handler({ range: '7d', force: '1' });
  assert.equal(sdkPayload.ok, true);
  assert.equal(sdkPayload.range, '7d');
  assert.equal(sdkPayload.summary.platforms.agy.totalTokens, 2000);
  assert.equal(sdkPayload.ext.opcSplit.go.totalTokens, 1640);
  assert.equal(sdkPayload.ext.opcSplit.zen.totalTokens, 1070);
  assert.equal(JSON.stringify(sdkPayload).toLowerCase().includes('minimax'), false);

  const sdkOpc = await tokenRoute.handler({ scope: 'opc', range: '30d', force: '1' });
  assert.equal(sdkOpc.ok, true);
  assert.equal(sdkOpc.view?.scope, 'opc');
  assert.equal(sdkOpc.view?.kpi?.totalTokens, 1640 + 1070);
  assert.ok(Array.isArray(sdkOpc.view?.daily) && sdkOpc.view.daily.length === 182);
  assert.ok(Array.isArray(sdkOpc.view?.pools));
  assert.ok(Array.isArray(sdkOpc.view?.scenarios));
  assert.ok(Array.isArray(sdkOpc.view?.projects));
  assert.ok(Array.isArray(sdkOpc.view?.topConversations));
  assert.equal(JSON.stringify(sdkOpc).toLowerCase().includes('minimax'), false);

  const sdkGpt = await tokenRoute.handler({ scope: 'gpt', range: '30d' });
  assert.equal(sdkGpt.ok, true);
  assert.equal(sdkGpt.view?.scope, 'gpt');
  assert.equal(sdkGpt.view?.kpi?.totalTokens, 1750);

  const uiDir = path.resolve('sidecar/ui');
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(uiDir, 'hub.js'), 'utf8');
  const css = fs.readFileSync(path.join(uiDir, 'hub.css'), 'utf8');

  for (const needle of [
    '今天',
    '7天',
    '30天',
    '90天',
    '全部',
    '等效成本',
    '总 Token',
    '净增消耗',
    '调用次数',
    '贡献网格',
    '近 14 天',
    '模型与配额池',
    '场景分布',
    '项目归属',
    '会话与子 Agent',
    'qh-ta-heatmap-grid',
    'qh-ta-tab-panel',
  ]) {
    assert.ok(html.includes(needle), `index.html missing ${needle}`);
  }
  for (const needle of ['/api/hub/tokens', 'opc-go', 'opc-zen', 'taRenderDailyTrend', 'taRenderBreakdown', 'taFmtMetric']) {
    assert.ok(js.includes(needle), `hub.js missing ${needle}`);
  }
  for (const selector of ['html.is-pane .ta-kpi-grid', '.ta-heatmap-grid', '.ta-bar-track', '.ta-pool-pill']) {
    assert.ok(css.includes(selector), `hub.css missing ${selector}`);
  }
});
