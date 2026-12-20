import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createQuotaServer, startQuotaSidecar } from '../sidecar/server.mjs';
import { buildHubOverview, probeAgyOverview } from '../sidecar/lib/hub-overview.mjs';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const FAKE_KEY = 'sk-hub-overview-secret-must-not-leak';

function iso(ms) {
  return new Date(ms).toISOString();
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

async function createOverviewHarness(
  t,
  {
    withKey = true,
    withCodex = true,
    gptUsed5h = 10,
    gptUsed7d = 30,
    gptRateLimitReached = false,
    gptCreditsBalance = 14.5,
    agyProxyPayload = null,
    agyProxyStatus = 200,
    agyLocalCachePayload = null,
    diagBackendUnavailable = false,
    openCodeGoFailure = false,
    zenRequests = { 0: 2, 7: 8, 30: 20 },
    resetFeedEvents = [],
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-hub-ov-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex-secret-dir');
  const pluginsDir = path.join(root, 'empty-plugins');
  const agyCachePath = path.join(root, 'agy-cache', 'quota-cache.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  if (withKey) {
    fs.writeFileSync(
      path.join(dataDir, 'secrets.local.json'),
      JSON.stringify({ opencodeGoApiKey: FAKE_KEY }),
      'utf8',
    );
  }

  if (withCodex) {
    const sessionsDir = path.join(codexDir, 'sessions', '2026', '12');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, 'rollout-latest.jsonl'),
      `${JSON.stringify({
        timestamp: iso(NOW - 5 * 60 * 1000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          plan_type: 'plus',
          rate_limits: {
            primary: { used_percent: gptUsed5h, resets_at: Math.floor((NOW + 4 * HOUR) / 1000) },
            secondary: { used_percent: gptUsed7d, resets_at: Math.floor((NOW + 3.5 * DAY) / 1000) },
          },
          credits: { balance: gptCreditsBalance },
          rate_limit_reached: gptRateLimitReached,
        },
      })}\n`,
      'utf8',
    );
  }

  if (agyLocalCachePayload) {
    fs.mkdirSync(path.dirname(agyCachePath), { recursive: true });
    fs.writeFileSync(agyCachePath, JSON.stringify(agyLocalCachePayload), 'utf8');
  }

  let embedBackends;
  if (diagBackendUnavailable) {
    embedBackends = { diag: false };
  } else if (agyProxyPayload) {
    const diagStub = await startStubHttpServer(t, (req, res) => {
      res.writeHead(agyProxyStatus, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(agyProxyPayload));
    });
    embedBackends = { diag: { baseUrl: diagStub.baseUrl } };
  } else {
    embedBackends = { diag: false };
  }

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('opencode.ai')) {
      if (openCodeGoFailure) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: {
            rolling: { status: 'ok', percent: 15, resetsAt: iso(NOW + 4 * HOUR) },
            weekly: { status: 'ok', percent: 25, resetsAt: iso(NOW + 5 * DAY) },
            monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 20 * DAY) },
          },
        }),
      };
    }

    if (u.includes('aihot.news/api/v1/codex-resets')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          schemaVersion: 1,
          timezone: 'Asia/Shanghai',
          events: resetFeedEvents,
          activities: [],
          monitor: { status: 'healthy', lastVerifiedAt: iso(NOW) },
          outage: null,
        }),
      };
    }
    if (u.includes('aihot.news/api/v1/antigravity-resets')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          schemaVersion: 1,
          timezone: 'Asia/Shanghai',
          events: [],
          activities: [],
          monitor: { status: 'healthy', lastVerifiedAt: iso(NOW) },
          outage: null,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const execImpl = (args) => {
    const idx = args.indexOf('--days');
    const days = idx >= 0 ? Number(args[idx + 1]) : 0;
    const prompts = zenRequests[days] ?? 0;
    return JSON.stringify({
      prompts,
      steps: prompts * 3,
      tokens: prompts * 10000,
      activeTokens: prompts * 2000,
    });
  };

  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    pluginsDir,
    agyQuotaCachePath: agyCachePath,
    embedBackends,
    fetchImpl,
    resetMonitorFetchImpl: fetchImpl,
    execImpl,
    nowFn: () => NOW,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    base: `http://127.0.0.1:${server.address().port}`,
    dataDir,
    codexDir,
    agyCachePath,
    embedBackends,
    fetchImpl,
    execImpl,
  };
}

function sampleAgyQuota({ gemini5h = 0.9, gemini7d = 0.75, bankedCount = 2 } = {}) {
  return {
    status: 'ready',
    source: 'cdp',
    quota: {
      updatedAtSec: Math.floor((NOW - 60_000) / 1000),
      tier: 'Google AI Pro',
      source: 'cdp',
      groups: [
        {
          displayName: 'Gemini Models',
          poolKey: 'Gemini',
          buckets: [
            {
              bucketId: 'gemini-5h',
              window: '5h',
              windowSec: 18000,
              remainingFraction: gemini5h,
              resetSec: Math.floor((NOW + 2.5 * HOUR) / 1000),
            },
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              windowSec: 604800,
              remainingFraction: gemini7d,
              resetSec: Math.floor((NOW + 4 * DAY) / 1000),
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          poolKey: 'Claude',
          buckets: [
            {
              bucketId: '3p-5h',
              window: '5h',
              windowSec: 18000,
              remainingFraction: 1,
              resetSec: null,
            },
            {
              bucketId: '3p-weekly',
              window: 'weekly',
              windowSec: 604800,
              remainingFraction: 1,
              resetSec: null,
            },
          ],
        },
      ],
      bankedResets: bankedCount > 0 ? [{ resetId: 'r-1', remainingCount: bankedCount, expiresSec: null }] : [],
    },
  };
}

test('GET /api/hub/overview aggregates AGY proxy, GPT, OPC, read-only recommendation, and safe diagnostics', async (t) => {
  const { base, codexDir } = await createOverviewHarness(t, {
    agyProxyPayload: sampleAgyQuota(),
  });

  const res = await fetch(`${base}/api/hub/overview`);
  assert.equal(res.status, 200);
  const rawText = await res.text();
  const escapedCodexDir = JSON.stringify(codexDir).slice(1, -1);
  assert.equal(rawText.includes(FAKE_KEY), false);
  assert.equal(rawText.includes(codexDir), false);
  assert.equal(rawText.includes(escapedCodexDir), false);
  assert.equal(rawText.includes('codex-secret-dir'), false);

  const body = JSON.parse(rawText);
  assert.equal(body.ok, true);
  assert.equal(body.fetchedAt, iso(NOW));
  assert.equal(body.recommendation.readOnly, true);
  assert.ok(['AGY', 'GPT', 'OPC'].includes(body.recommendation.recommendedPlatform));
  assert.ok(body.recommendation.headline.length > 0);

  assert.equal(body.platforms.agy.available, true);
  assert.equal(body.platforms.agy.source, 'proxy');
  assert.equal(body.platforms.agy.bankedResetsCount, 2);
  assert.equal(body.platforms.agy.pools.gemini.windows['5h'].remPct, 90);
  assert.equal(body.platforms.agy.pools.gemini.windows['7d'].remPct, 75);
  assert.equal(body.platforms.agy.pools.claude.windows['5h'].remPct, 100);

  assert.equal(body.platforms.gpt.available, true);
  assert.equal(body.platforms.gpt.windows['5h'].remPct, 90);
  assert.equal(body.platforms.gpt.windows['7d'].remPct, 70);
  assert.equal(body.platforms.gpt.resetAdvice.active, false);

  assert.equal(body.platforms.opc.available, true);
  assert.equal(body.platforms.opc.goAvailable, true);
  assert.equal(body.platforms.opc.zenAvailable, true);
  assert.equal(body.platforms.opc.windows['5h'].remPct, 85);
  assert.equal(body.platforms.opc.windows['7d'].remPct, 75);
  assert.equal(body.platforms.opc.windows.monthly.remPct, 90);
  assert.equal(body.platforms.opc.zen.dailyRequests, 2);
  assert.equal(body.platforms.opc.zen.weeklyRequests, 8);
  assert.equal(body.platforms.opc.zen.monthlyRequests, 20);
  assert.equal(body.platforms.opc.zen.todayTokens, 20000);
  assert.equal(body.platforms.opc.zen.todaySteps, 6);
  assert.equal(body.platforms.opc.zen.weeklySteps, 24);
  assert.equal(body.platforms.opc.zen.monthlySteps, 60);
  assert.equal(body.platforms.opc.zen.weeklyTokens, 80000);
  assert.equal(body.platforms.opc.zen.monthlyTokens, 200000);

  assert.equal(body.diagnostics.gpt.planType, 'plus');
  assert.equal(body.diagnostics.gpt.creditsBalance, 14.5);
  assert.equal(body.diagnostics.gpt.rateLimitReached, false);
  assert.equal(body.diagnostics.gpt.recentSessions.length, 1);
  assert.equal(body.diagnostics.gpt.recentSessions[0].fileName, 'rollout-latest.jsonl');
  assert.equal(body.diagnostics.opc.hasOpenCodeKey, true);
  assert.equal(body.diagnostics.opc.go.ok, true);
  assert.equal(body.diagnostics.opc.zen.monthlyRequests, 20);
  assert.equal(body.diagnostics.opc.zen.todayTokens, 20000);
  assert.equal(body.diagnostics.opc.zen.todaySteps, 6);
  assert.equal(body.diagnostics.opc.zen.weeklySteps, 24);
  assert.equal(body.diagnostics.opc.zen.monthlySteps, 60);
  assert.equal(body.diagnostics.opc.zen.weeklyTokens, 80000);
  assert.equal(body.diagnostics.opc.zen.monthlyTokens, 200000);
});

test('GET /api/hub/overview falls back to local AGY quota-cache.json when proxy is unavailable', async (t) => {
  const { base } = await createOverviewHarness(t, {
    diagBackendUnavailable: true,
    agyLocalCachePayload: sampleAgyQuota({ gemini5h: 0.88, gemini7d: 0.66, bankedCount: 1 }).quota,
  });

  const body = await (await fetch(`${base}/api/hub/overview`)).json();
  assert.equal(body.ok, true);
  assert.equal(body.platforms.agy.available, true);
  assert.equal(body.platforms.agy.source, 'local_cache');
  assert.equal(body.platforms.agy.stale, true);
  assert.equal(body.platforms.agy.bankedResetsCount, 1);
  assert.equal(body.platforms.agy.pools.gemini.windows['5h'].remPct, 88);
  assert.equal(body.platforms.agy.pools.gemini.windows['7d'].remPct, 66);
});

test('GET /api/hub/overview isolates single-platform failures without blocking healthy cards', async (t) => {
  const { base } = await createOverviewHarness(t, {
    withKey: false,
    withCodex: false,
    diagBackendUnavailable: true,
    agyLocalCachePayload: null,
    openCodeGoFailure: true,
    zenRequests: { 0: 4, 7: 12, 30: 40 },
  });

  const body = await (await fetch(`${base}/api/hub/overview`)).json();
  assert.equal(body.ok, true);
  assert.equal(body.platforms.agy.available, false);
  assert.equal(body.platforms.gpt.available, false);
  assert.equal(body.platforms.opc.available, true);
  assert.equal(body.platforms.opc.goAvailable, false);
  assert.equal(body.platforms.opc.zenAvailable, true);
  assert.equal(body.diagnostics.opc.hasOpenCodeKey, false);
  assert.equal(body.diagnostics.opc.go.error, 'missing_api_key');
  assert.equal(body.recommendation.recommendedPlatform, 'OPC');
});

test('GET /api/hub/overview links GPT 7d borderline/overload with official reset interval and active reset cards', async (t) => {
  const { base } = await createOverviewHarness(t, {
    agyProxyPayload: sampleAgyQuota(),
    gptUsed7d: 65,
    resetFeedEvents: [
      {
        id: 'ev-1',
        type: 'direct_reset',
        status: 'confirmed',
        title: '官方重置 1',
        confirmedAt: iso(NOW - 12 * DAY),
        createdAt: iso(NOW - 12 * DAY),
        updatedAt: iso(NOW - 12 * DAY),
        posts: [{ id: '1001', text: 'Reset 1', url: 'https://x.com/openai/status/1001' }],
      },
      {
        id: 'ev-2',
        type: 'direct_reset',
        status: 'confirmed',
        title: '官方重置 2',
        confirmedAt: iso(NOW - 5 * DAY),
        createdAt: iso(NOW - 5 * DAY),
        updatedAt: iso(NOW - 5 * DAY),
        posts: [{ id: '1002', text: 'Reset 2', url: 'https://x.com/openai/status/1002' }],
      },
    ],
  });

  const cardRes = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'Plus 补偿卡',
      type: 'full_reset',
      expiresAt: iso(NOW + 18 * HOUR),
    }),
  });
  assert.equal(cardRes.status, 201);

  const body = await (await fetch(`${base}/api/hub/overview`)).json();
  assert.equal(body.platforms.gpt.windows['7d'].paceTier, 'overload');
  assert.equal(body.platforms.gpt.resetCards.activeCount, 1);
  assert.equal(body.platforms.gpt.resetCards.nearestCard.urgency, 'crit');

  const advice = body.platforms.gpt.resetAdvice;
  assert.equal(advice.active, true);
  assert.equal(advice.daysSinceLastReset, 5);
  assert.equal(advice.typicalIntervalMedianDays, 7);
  assert.equal(advice.activeCardCount, 1);
  assert.equal(advice.nearestCard.label, 'Plus 补偿卡');
  assert.match(advice.summary, /5 天/);
  assert.match(advice.summary, /7 天/);
  assert.match(advice.summary, /Plus 补偿卡/);
});

test('startQuotaSidecar registers /api/hub/overview on SidecarApp and serves clean payload', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-hub-sdk-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  const routes = new Map();
  class FakeSidecarApp {
    page() {}
    api(route, handler, method = 'GET') {
      routes.set(`${method}:${route}`, handler);
    }
    async run() {}
    async close() {}
  }
  class FakeResponse {
    constructor(body, opts = {}) {
      this.body = body;
      this.status = opts.status || 200;
    }
  }

  const handle = await startQuotaSidecar({
    port: 0,
    dataDir,
    codexDir,
    pluginsDir,
    agyQuotaCachePath: path.join(root, 'missing-cache.json'),
    embedBackends: { diag: false },
    resetMonitorFetchImpl: async () => {
      throw new Error('offline');
    },
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 100, activeTokens: 50 }),
    sidecarSdk: { SidecarApp: FakeSidecarApp, Response: FakeResponse },
    nowFn: () => NOW,
  });

  t.after(async () => {
    await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const handler = routes.get('GET:/api/hub/overview');
  assert.equal(typeof handler, 'function');
  const payload = await handler({ force: false });
  assert.equal(payload.ok, true);
  assert.equal(payload.platforms.opc.zenAvailable, true);
  assert.equal(payload.recommendation.recommendedPlatform, 'OPC');
});

test('Quota Hub UI assets include 1:1 Diagnostics views (Tri-Platform, GPT, OPC) and responsive styles', async (t) => {
  const { base } = await createOverviewHarness(t, {
    agyProxyPayload: sampleAgyQuota(),
  });

  const html = await (await fetch(`${base}/global`)).text();
  for (const id of [
    'qh-diag-title',
    'qh-diag-curr-sw',
    'qh-diag-range-sw',
    'qh-diag-status-sw',
    'qh-diag-quota-zone',
    'qh-diag-kpi-zone',
    'qh-diag-tbody',
    'qh-diag-error',
  ]) {
    assert.ok(html.includes(id), `expected HTML to include ${id}`);
  }

  const js = await (await fetch(`${base}/hub.js`)).text();
  for (const marker of [
    '/api/hub/diag',
    'loadDiag',
    'renderDiagPanel',
    'diag-q-marker',
    'qh-diag-copy-report',
  ]) {
    assert.ok(js.includes(marker), `expected hub.js to include ${marker}`);
  }

  const css = await (await fetch(`${base}/hub.css`)).text();
  for (const selector of ['.diag-q-track', '.diag-q-marker', '.diag-kpi-grid', '.diag-table']) {
    assert.ok(css.includes(selector), `expected hub.css to include ${selector}`);
  }
});

test('review regressions: error sanitization, corrupt AGY timestamps, and AGY card-vs-recommendation consistency', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-hub-reg-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  const pluginsDir = path.join(root, 'plugins');
  const agyCachePath = path.join(root, 'agy-cache', 'quota-cache.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(path.dirname(agyCachePath), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'secrets.local.json'),
    JSON.stringify({ opencodeGoApiKey: FAKE_KEY }),
    'utf8',
  );

  // Corrupt AGY cache with out-of-range epoch sec (1e16) that would throw RangeError if unguarded
  const corruptCache = sampleAgyQuota();
  corruptCache.quota.updatedAtSec = 1e16;
  corruptCache.quota.groups[0].buckets[0].resetSec = 1e16;
  fs.writeFileSync(agyCachePath, JSON.stringify(corruptCache.quota), 'utf8');

  const fetchImpl = async (url) => {
    if (String(url).includes('opencode.ai')) {
      throw new TypeError(`Invalid header Authorization: Bearer ${FAKE_KEY} at C:\\Users\\secret\\path`);
    }
    throw new Error('offline');
  };

  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    pluginsDir,
    agyQuotaCachePath: agyCachePath,
    embedBackends: { diag: false },
    fetchImpl,
    resetMonitorFetchImpl: fetchImpl,
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 50, activeTokens: 20 }),
    nowFn: () => NOW,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/hub/overview`);
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.equal(raw.includes(FAKE_KEY), false);
  assert.equal(raw.includes('Bearer'), false);
  assert.equal(raw.includes('Users\\\\secret'), false);

  const body = JSON.parse(raw);
  assert.equal(body.ok, true);
  assert.equal(body.platforms.agy.available, true);
  assert.equal(body.platforms.agy.updatedAt, null);
  assert.equal(body.diagnostics.opc.go.error, 'request_failed');

  // Verify AGY card paceTier aligns with primary Gemini pool when Claude pool is overloaded
  const { base: base2 } = await createOverviewHarness(t, {
    agyProxyPayload: {
      status: 'ready',
      quota: {
        updatedAtSec: Math.floor(NOW / 1000),
        groups: [
          {
            displayName: 'Gemini Models',
            poolKey: 'Gemini',
            buckets: [
              { bucketId: 'g-5h', window: '5h', windowSec: 18000, remainingFraction: 0.9, resetSec: Math.floor((NOW + 4 * HOUR) / 1000) },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            poolKey: 'Claude',
            buckets: [
              { bucketId: 'c-5h', window: '5h', windowSec: 18000, remainingFraction: 0.05, resetSec: Math.floor((NOW + 4 * HOUR) / 1000) },
            ],
          },
        ],
      },
    },
  });
  const consistency = await (await fetch(`${base2}/api/hub/overview`)).json();
  assert.equal(consistency.platforms.agy.pools.gemini.paceTier, 'comfortable');
  assert.equal(consistency.platforms.agy.pools.claude.paceTier, 'overload');
  assert.equal(consistency.platforms.agy.paceTier, 'comfortable');
  assert.equal(consistency.recommendation.recommendedPlatform, 'AGY');
});

const LEGACY_USER_VISIBLE_RE = /\b(AGY|OPC)\b|GPT · Codex|GPT \(Codex/;
const USER_VISIBLE_FIELD_KEYS = new Set([
  'title',
  'label',
  'tooltip',
  'message',
  'sourceLabel',
  'poolLabel',
]);

function collectUserVisibleFields(value, path = '$', out = []) {
  if (value === null || value === undefined || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectUserVisibleFields(item, `${path}[${index}]`, out));
    return out;
  }
  for (const [key, child] of Object.entries(value)) {
    if (USER_VISIBLE_FIELD_KEYS.has(key) && typeof child === 'string') {
      out.push([`${path}.${key}`, child]);
    }
    collectUserVisibleFields(child, `${path}.${key}`, out);
  }
  return out;
}

test('regression guard: hub overview emits canonical platform labels/messages and never leaks legacy abbreviations', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-hub-canon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const agyUnavailable = await probeAgyOverview({
    agyQuotaCachePath: path.join(root, 'missing-cache.json'),
    embedManager: null,
    nowMs: NOW,
  });
  assert.equal(
    agyUnavailable.message,
    'Antigravity 托管代理与本地缓存均暂不可用，其余平台正常展示。',
  );

  const resetAt = iso(NOW + 4 * 3600 * 1000);
  const gptOk = {
    ok: true,
    planType: 'plus',
    rem5h: 60,
    reset5hAt: resetAt,
    rem7d: 70,
    reset7dAt: iso(NOW + 4 * DAY),
    rateLimitReached: false,
  };
  const goOk = {
    ok: true,
    rolling: { remPct: 70, resetsAt: resetAt },
    weekly: { remPct: 70, resetsAt: resetAt },
    monthly: { remPct: 70, resetsAt: resetAt },
  };

  const healthy = buildHubOverview({
    agy: agyUnavailable,
    gpt: gptOk,
    opc: { ok: true, go: goOk, zen: { ok: true } },
    nowMs: NOW,
  });
  assert.equal(healthy.platforms.agy.available, false);
  assert.equal(healthy.platforms.opc.message, null);
  assert.equal(healthy.platforms.opc.windows['5h'].label, 'OpenCode Go 5 小时');
  assert.equal(healthy.platforms.opc.windows['7d'].label, 'OpenCode Go 周度');
  assert.equal(healthy.platforms.opc.windows.monthly.label, 'OpenCode Go 月度');

  const zenOnly = buildHubOverview({
    agy: agyUnavailable,
    gpt: gptOk,
    opc: { ok: true, go: { ok: false, error: 'missing_api_key' }, zen: { ok: true } },
    nowMs: NOW,
  });
  assert.equal(
    zenOnly.platforms.opc.message,
    'OpenCode Go 暂不可用（当前由 OpenCode Zen 提供用量统计）。',
  );
  assert.equal(zenOnly.platforms.opc.windows['5h'].label, 'OpenCode Go 5 小时');
  assert.equal(zenOnly.platforms.gpt.message, null);
  assert.equal(zenOnly.platforms.gpt.windows['5h'].label, '5 小时窗口');

  const bothFailed = buildHubOverview({
    agy: agyUnavailable,
    gpt: { ok: false, error: 'no_rate_limits' },
    opc: {
      ok: false,
      go: { ok: false, error: 'missing_api_key' },
      zen: { ok: false, error: 'offline' },
    },
    nowMs: NOW,
  });
  assert.equal(
    bothFailed.platforms.opc.message,
    'OpenCode Go 与 OpenCode Zen 均暂不可用，其余平台正常展示。',
  );
  assert.equal(
    bothFailed.platforms.gpt.message,
    '未读取到 Codex 本地会话配额记录，其余平台正常展示。',
  );

  const visible = [healthy, zenOnly, bothFailed, agyUnavailable].flatMap((payload) =>
    collectUserVisibleFields(payload),
  );
  assert.ok(visible.length > 0);
  const leaks = visible.filter(([, text]) => LEGACY_USER_VISIBLE_RE.test(text));
  assert.deepEqual(leaks, [], `legacy abbreviations leaked in visible fields: ${JSON.stringify(leaks)}`);
  assert.equal(visible.some(([, text]) => /GPT · Codex|GPT \(Codex/.test(text)), false);

  // Internal API keys stay backward-compatible.
  assert.equal(healthy.platforms.opc.goAvailable, true);
  assert.equal(healthy.platforms.opc.zenAvailable, true);
  assert.equal(healthy.platforms.gpt.windows['5h'].key, '5h');
  assert.equal(healthy.platforms.opc.windows['monthly'].key, 'monthly');
});
