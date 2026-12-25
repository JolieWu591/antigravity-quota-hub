import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createQuotaServer, formatOfficialPlanSubtitle, startQuotaSidecar } from '../sidecar/server.mjs';
import {
  QUOTA_BAR_PRO_END,
  QUOTA_BAR_PRO_START,
  acceptUpstreamBaseline,
} from '../sidecar/lib/upstream-drift.mjs';

const NOW = Date.parse('2026-07-01T08:00:00.000Z');
const HOUR = 3600 * 1000;
const FAKE_KEY = 'sk-test-not-a-real-key';

function iso(ms) {
  return new Date(ms).toISOString();
}

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.synthetic-signature`;
}

/**
 * Start a fresh server on an ephemeral port with isolated data/codex dirs.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ withKey?: boolean, cacheTtlMs?: number }} [options]
 */
async function startServer(
  t,
  {
    withKey = true,
    cacheTtlMs = 30000,
    pricingFetchImpl,
    execImpl: customExecImpl,
    openCodeDbPath: customDbPath,
    resetMonitorSeed,
    planType = 'plus',
    pluginsDir,
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-server-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });

  const secretPath = path.join(dataDir, 'secrets.local.json');
  if (withKey) {
    fs.writeFileSync(secretPath, JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
  }
  if (resetMonitorSeed) {
    fs.writeFileSync(
      path.join(dataDir, 'reset-monitor.json'),
      JSON.stringify(resetMonitorSeed),
      'utf8',
    );
  }

  const sessionsDir = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, 'session.jsonl'),
    `${JSON.stringify({
      timestamp: iso(NOW),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        plan_type: planType,
        rate_limits: {
          primary: { used_percent: 20, resets_at: NOW / 1000 + HOUR / 1000 },
          secondary: { used_percent: 40, resets_at: NOW / 1000 + 24 * HOUR / 1000 },
        },
      },
    })}\n`,
    'utf8',
  );

  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 25, resetsAt: iso(NOW + 5 * HOUR) },
          weekly: { status: 'ok', percent: 40, resetsAt: iso(NOW + 7 * 24 * HOUR) },
          monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
        },
      }),
    };
  };

  const execCalls = [];
  const execImpl =
    customExecImpl ||
    ((args, timeoutMs) => {
      execCalls.push({ args, timeoutMs });
      return JSON.stringify({ prompts: 3, tokens: 300, activeTokens: 200 });
    });

  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    fetchImpl,
    execImpl,
    cacheTtlMs,
    nowFn: () => NOW,
    ...(pricingFetchImpl ? { pricingFetchImpl } : {}),
    ...(customDbPath !== undefined ? { openCodeDbPath: customDbPath } : {}),
    ...(pluginsDir ? { pluginsDir } : {}),
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    dataDir,
    codexDir,
    secretPath,
    fetchCalls,
    execCalls,
  };
}

test('GET /health reports version and the actual bound port', async (t) => {
  const { base, server } = await startServer(t);

  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.match(response.headers.get('content-type'), /application\/json/);

  const body = await response.json();
  assert.deepEqual(body, {
    ok: true,
    version: '1.0.0',
    port: server.address().port,
  });
});

test('OPTIONS requests return 204 with CORS headers', async (t) => {
  const { base } = await startServer(t);

  const response = await fetch(`${base}/api/quota`, { method: 'OPTIONS' });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'GET, POST, PATCH, DELETE, OPTIONS',
  );
  assert.equal(response.headers.get('access-control-allow-headers'), 'Content-Type');
});

test('GET /api/quota returns GPT, OPC, cards and never the API key', async (t) => {
  const { base, fetchCalls } = await startServer(t);

  const response = await fetch(`${base}/api/quota`);
  assert.equal(response.status, 200);

  const text = await response.text();
  assert.equal(text.includes(FAKE_KEY), false);

  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.fetchedAt, iso(NOW));
  assert.equal(body.meta.hasOpenCodeKey, true);

  assert.equal(body.gpt.ok, true);
  assert.equal(body.gpt.rem5h, 80);
  assert.equal(body.gpt.rem7d, 60);
  assert.equal(body.gpt.planType, 'plus');

  assert.equal(body.opc.ok, true);
  assert.equal(body.opc.go.ok, true);
  assert.equal(body.opc.rem5h, 75);
  assert.equal(body.opc.rem7d, 60);
  assert.equal(body.opc.zen.ok, true);
  assert.equal(body.opc.zen.dailyRequests, 3);

  assert.deepEqual(body.resetCards, []);
  assert.equal(fetchCalls.length, 1);
});

test('GET /api/quota caches probes but still returns fresh reset cards', async (t) => {
  const { base, fetchCalls } = await startServer(t);

  await fetch(`${base}/api/quota`);
  assert.equal(fetchCalls.length, 1);

  const created = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'New card', expiresAt: iso(NOW + 12 * HOUR) }),
  });
  assert.equal(created.status, 201);

  const cached = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(fetchCalls.length, 1);
  assert.equal(cached.resetCards.length, 1);

  const forced = await fetch(`${base}/api/quota?force=1`);
  assert.equal(forced.status, 200);
  assert.equal(fetchCalls.length, 2);
});

test('missing or corrupt secrets produce hasOpenCodeKey=false without failing', async (t) => {
  const { base, secretPath } = await startServer(t, { withKey: false });

  const missing = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(missing.meta.hasOpenCodeKey, false);
  assert.equal(missing.opc.go.ok, false);
  assert.equal(missing.opc.go.error, 'missing_api_key');

  fs.writeFileSync(secretPath, '{ this is not json', 'utf8');
  const corrupt = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(corrupt.meta.hasOpenCodeKey, false);
  assert.equal(corrupt.opc.go.error, 'missing_api_key');
});

test('reset cards support seed-less list, add, update and delete', async (t) => {
  const { base } = await startServer(t, { withKey: false });

  const empty = await (await fetch(`${base}/api/reset-cards`)).json();
  assert.deepEqual(empty, { ok: true, cards: [] });

  const addResponse = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'full_reset',
      label: 'Support reset',
      expiresAt: iso(NOW + 12 * HOUR),
      note: 'ticket 123',
    }),
  });
  assert.equal(addResponse.status, 201);
  const added = await addResponse.json();
  assert.equal(added.ok, true);
  assert.equal(added.card.provider, 'gpt');
  assert.equal(added.card.label, 'Support reset');
  assert.equal(added.cards.length, 1);
  assert.equal(added.cards[0].urgency, 'crit');
  const { id } = added.card;

  const patchResponse = await fetch(`${base}/api/reset-cards/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'used', note: 'consumed' }),
  });
  assert.equal(patchResponse.status, 200);
  const patched = await patchResponse.json();
  assert.equal(patched.card.status, 'used');
  assert.ok(Number.isFinite(Date.parse(patched.card.usedAt)));
  assert.equal(patched.cards[0].urgency, 'none');

  const list = await (await fetch(`${base}/api/reset-cards`)).json();
  assert.equal(list.cards.length, 1);
  assert.equal(list.cards[0].status, 'used');

  const deleteResponse = await fetch(`${base}/api/reset-cards/${id}`, { method: 'DELETE' });
  assert.equal(deleteResponse.status, 200);
  const deleted = await deleteResponse.json();
  assert.deepEqual(deleted, { ok: true, cards: [] });
});

test('invalid bodies and unknown ids return 400/404 JSON errors', async (t) => {
  const { base } = await startServer(t, { withKey: false });

  const malformed = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { ok: false, error: 'invalid_json' });

  const invalidDate = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Card', expiresAt: 'nope' }),
  });
  assert.equal(invalidDate.status, 400);
  assert.deepEqual(await invalidDate.json(), { ok: false, error: 'invalid_expires_at' });

  const emptyLabel = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '   ', expiresAt: iso(NOW + HOUR) }),
  });
  assert.equal(emptyLabel.status, 400);
  assert.deepEqual(await emptyLabel.json(), { ok: false, error: 'label_required' });

  const missingCard = await fetch(`${base}/api/reset-cards/does-not-exist`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'used' }),
  });
  assert.equal(missingCard.status, 404);
  assert.deepEqual(await missingCard.json(), { ok: false, error: 'card_not_found' });

  const deleteMissing = await fetch(`${base}/api/reset-cards/does-not-exist`, {
    method: 'DELETE',
  });
  assert.equal(deleteMissing.status, 404);
  assert.deepEqual(await deleteMissing.json(), { ok: false, error: 'card_not_found' });

  const unknownRoute = await fetch(`${base}/api/nope`);
  assert.equal(unknownRoute.status, 404);
  assert.equal(unknownRoute.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await unknownRoute.json(), { ok: false, error: 'not_found' });
});

test('GET /api/quota deduplicates concurrent probes and /api/hub/diag uses stale-while-revalidate', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-swr-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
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
    'utf8',
  );

  let currentNow = NOW;
  let probeDelayMs = 80;
  let fetchCount = 0;
  let execCount = 0;
  let agyQuotaCalls = 0;

  const fetchImpl = async () => {
    fetchCount += 1;
    await new Promise((r) => setTimeout(r, probeDelayMs));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 15, resetsAt: iso(currentNow + 5 * HOUR) },
          weekly: { status: 'ok', percent: 30, resetsAt: iso(currentNow + 7 * 24 * HOUR) },
          monthly: { status: 'ok', percent: 10, resetsAt: iso(currentNow + 30 * 24 * HOUR) },
        },
      }),
    };
  };
  const execImpl = async () => {
    execCount += 1;
    await new Promise((r) => setTimeout(r, probeDelayMs));
    return JSON.stringify({ prompts: 3, tokens: 300, activeTokens: 200 });
  };
  const embedManager = {
    getStatus: () => ({ diag: { installed: true } }),
    close: async () => {},
    proxyApi: async (_target, apiPath) => {
      if (apiPath.startsWith('/api/quota')) {
        agyQuotaCalls += 1;
        await new Promise((r) => setTimeout(r, probeDelayMs));
        return {
          status: 200,
          body: JSON.stringify({
            status: 'ready',
            source: 'cdp',
            quota: {
              source: 'cdp',
              tier: 'Google AI Pro',
              groups: [{ poolKey: 'Gemini', buckets: [{ window: '5h', remPct: 90, resetAt: iso(currentNow + 3 * HOUR) }] }],
            },
          }),
        };
      }
      if (apiPath === '/api/fx') {
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.2, mode: 'auto', stale: false } }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          summary: { totalCalls: 0, totalCostUsd: 0, inTok: 0, cacheRead: 0, outTok: 0, bySource: {} },
          facets: { models: [], pools: [], projects: [] },
          pagination: { page: 1, pageSize: 200, totalItems: 0, totalPages: 1 },
          items: [],
          poolWindowStats: {},
        }),
      };
    },
  };

  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    openCodeDbPath: path.join(root, 'missing-opencode.db'),
    fetchImpl,
    execImpl,
    embedManager,
    cacheTtlMs: 5000,
    nowFn: () => currentNow,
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

  // 1. Concurrent /api/quota deduplicates in-flight probes
  const [q1, q2, q3] = await Promise.all([
    fetch(`${base}/api/quota`).then((r) => r.json()),
    fetch(`${base}/api/quota`).then((r) => r.json()),
    fetch(`${base}/api/quota`).then((r) => r.json()),
  ]);
  assert.equal(q1.ok, true);
  assert.equal(q2.ok, true);
  assert.equal(q3.ok, true);
  assert.equal(fetchCount, 1, 'concurrent /api/quota must share 1 fetchImpl call');
  assert.equal(execCount, 3, 'concurrent /api/quota must share 1 probeZen batch (3 calls)');

  // Warm AGY overview cache via first diag call
  await fetch(`${base}/api/hub/diag?scope=all&rangePreset=1h`);
  assert.equal(agyQuotaCalls, 1);

  // Repeated diag call within TTL does NOT re-probe AGY overview or quota
  await fetch(`${base}/api/hub/diag?scope=all&rangePreset=today`);
  assert.equal(fetchCount, 1);
  assert.equal(agyQuotaCalls, 1);

  // 2. Advance past cacheTtlMs and make probes slow (250ms): /api/hub/diag must return fast via SWR (< 100ms)
  currentNow += 10000;
  probeDelayMs = 250;
  const t0 = Date.now();
  const swrRes = await fetch(`${base}/api/hub/diag?scope=all&rangePreset=7d`);
  const elapsedMs = Date.now() - t0;
  assert.equal(swrRes.status, 200);
  assert.ok(elapsedMs < 120, `expected SWR /api/hub/diag < 120ms, got ${elapsedMs}ms`);

  // Wait for background SWR refresh to complete
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(fetchCount, 2, 'background SWR should have refreshed quota');
  assert.equal(agyQuotaCalls, 2, 'background SWR should have refreshed AGY overview');

  // 3. force=1 awaits fresh probe synchronously
  const tForce = Date.now();
  const forceRes = await fetch(`${base}/api/hub/diag?scope=all&rangePreset=30d&force=1`);
  const forceElapsed = Date.now() - tForce;
  assert.equal(forceRes.status, 200);
  assert.ok(forceElapsed >= 200, `expected force=1 to await fresh probe >=200ms, got ${forceElapsed}ms`);
  assert.equal(fetchCount, 3);
  assert.equal(agyQuotaCalls, 3);
});

test('GET /api/quota preserves last-known-good windows on transient Go timeout and rolls over expired windows', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-lkg-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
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
    'utf8',
  );

  let currentNow = NOW;
  let mode = 'ok';
  const fetchImpl = async () => {
    if (mode === 'timeout') {
      const err = new Error('timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 25, resetsAt: iso(NOW + 2 * HOUR) },
          weekly: { status: 'ok', percent: 40, resetsAt: iso(NOW + 7 * 24 * HOUR) },
          monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
        },
      }),
    };
  };
  const execImpl = () => JSON.stringify({ prompts: 4, tokens: 400, activeTokens: 300 });

  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    fetchImpl,
    execImpl,
    cacheTtlMs: 5000,
    openCodeRetryDelayMs: 0,
    nowFn: () => currentNow,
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

  // 1. Initial good probe
  const initial = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(initial.opc.go.ok, true);
  assert.equal(initial.opc.rem5h, 75);
  assert.equal(initial.opc.rem7d, 60);

  // 2. Subsequent probe times out: must preserve last-known-good windows with stale flag
  mode = 'timeout';
  currentNow += 10000;
  const degraded = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(degraded.opc.ok, true);
  assert.equal(degraded.opc.go.ok, true);
  assert.equal(degraded.opc.go.stale, true);
  assert.equal(degraded.opc.go.liveError, 'timeout');
  assert.equal(degraded.opc.go.staleAt, iso(NOW));
  assert.equal(degraded.opc.rem5h, 75);
  assert.equal(degraded.opc.rem7d, 60);

  // 3. Advance past rolling resetsAt (NOW + 2h) while still timing out: rolling resets to 100%
  currentNow = NOW + 3 * HOUR;
  const rolledOver = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(rolledOver.opc.go.ok, true);
  assert.equal(rolledOver.opc.go.stale, true);
  assert.equal(rolledOver.opc.rem5h, 100);
  assert.equal(rolledOver.opc.reset5hAt, null);
  assert.equal(rolledOver.opc.rem7d, 60);
});

test('persists quota-snapshot.json without secrets and serves cold-start /api/quota via SWR immediately', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-snap-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
    `${JSON.stringify({
      timestamp: iso(NOW),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        plan_type: 'plus',
        rate_limits: {
          primary: { used_percent: 10, resets_at: NOW / 1000 + 5 * HOUR / 1000 },
          secondary: { used_percent: 20, resets_at: NOW / 1000 + 24 * HOUR / 1000 },
        },
      },
    })}\n`,
    'utf8',
  );

  let currentNow = NOW;
  const server1 = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 5, resetsAt: iso(NOW + 5 * HOUR) },
          weekly: { status: 'ok', percent: 15, resetsAt: iso(NOW + 7 * 24 * HOUR) },
          monthly: { status: 'ok', percent: 8, resetsAt: iso(NOW + 30 * 24 * HOUR) },
        },
      }),
    }),
    execImpl: () => JSON.stringify({ prompts: 2, tokens: 200, activeTokens: 150 }),
    cacheTtlMs: 5000,
    nowFn: () => currentNow,
  });
  await new Promise((resolve, reject) => {
    server1.once('error', reject);
    server1.listen(0, '127.0.0.1', resolve);
  });
  const base1 = `http://127.0.0.1:${server1.address().port}`;
  const firstRes = await (await fetch(`${base1}/api/quota`)).json();
  assert.equal(firstRes.opc.rem5h, 95);
  await new Promise((resolve) => server1.close(resolve));

  // Verify snapshot file exists and has zero secret leakage
  const snapPath = path.join(dataDir, 'quota-snapshot.json');
  assert.equal(fs.existsSync(snapPath), true);
  const snapRaw = fs.readFileSync(snapPath, 'utf8');
  assert.equal(snapRaw.includes(FAKE_KEY), false);

  // Cold-start second server with slow upstream (260ms): first /api/quota must return < 120ms from disk snapshot
  currentNow += 1000;
  let slowFetchCalls = 0;
  const server2 = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    fetchImpl: async () => {
      slowFetchCalls += 1;
      await new Promise((r) => setTimeout(r, 260));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: {
            rolling: { status: 'ok', percent: 12, resetsAt: iso(NOW + 5 * HOUR) },
            weekly: { status: 'ok', percent: 18, resetsAt: iso(NOW + 7 * 24 * HOUR) },
            monthly: { status: 'ok', percent: 9, resetsAt: iso(NOW + 30 * 24 * HOUR) },
          },
        }),
      };
    },
    execImpl: async () => {
      await new Promise((r) => setTimeout(r, 260));
      return JSON.stringify({ prompts: 5, tokens: 500, activeTokens: 400 });
    },
    cacheTtlMs: 30000,
    nowFn: () => currentNow,
  });
  await new Promise((resolve, reject) => {
    server2.once('error', reject);
    server2.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server2.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base2 = `http://127.0.0.1:${server2.address().port}`;

  const t0 = Date.now();
  const coldRes = await (await fetch(`${base2}/api/quota`)).json();
  const coldMs = Date.now() - t0;
  assert.ok(coldMs < 120, `expected cold-start /api/quota SWR < 120ms, got ${coldMs}ms`);
  assert.equal(coldRes.ok, true);
  assert.equal(coldRes.opc.rem5h, 95);
  assert.equal(coldRes.gpt.rem5h, 90);

  // Wait for background SWR refresh kicked off by the first cold-start request
  await new Promise((r) => setTimeout(r, 340));
  assert.equal(slowFetchCalls, 1);
  const refreshed = await (await fetch(`${base2}/api/quota`)).json();
  assert.equal(refreshed.opc.rem5h, 88);
});

test('blocks untrusted cross-site Origin on /api/hub/* and /api/embed/* while allowing loopback and vscode-file', async (t) => {
  const { base } = await startServer(t);

  const evilDiag = await fetch(`${base}/api/hub/diag?scope=gpt`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(evilDiag.status, 403);
  assert.equal(evilDiag.headers.get('access-control-allow-origin'), null);

  const evilOpt = await fetch(`${base}/api/embed/proxy?target=diag&path=/api/health`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(evilOpt.status, 403);
  assert.equal(evilOpt.headers.get('access-control-allow-origin'), null);

  const localDiag = await fetch(`${base}/api/hub/diag?scope=gpt`, {
    headers: { Origin: 'http://127.0.0.1:48321' },
  });
  assert.equal(localDiag.status, 200);
  assert.equal(localDiag.headers.get('access-control-allow-origin'), 'http://127.0.0.1:48321');

  const vscodeDiag = await fetch(`${base}/api/hub/diag?scope=gpt`, {
    headers: { Origin: 'vscode-file://vscode-app' },
  });
  assert.equal(vscodeDiag.status, 200);
  assert.equal(vscodeDiag.headers.get('access-control-allow-origin'), 'vscode-file://vscode-app');
});

test('SWR cache hit rolls over expired windows immediately and per-source LKG expires after 24h', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-swr-roll-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'sessions', 's.jsonl'),
    `${JSON.stringify({
      timestamp: iso(NOW),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 20, resets_at: NOW / 1000 + 3600 },
          secondary: { used_percent: 30, resets_at: NOW / 1000 + 86400 },
        },
      },
    })}\n`,
    'utf8',
  );

  let currentNow = NOW;
  let goFails = false;
  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    cacheTtlMs: 60_000,
    openCodeRetryDelayMs: 0,
    nowFn: () => currentNow,
    fetchImpl: async () => {
      if (goFails) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: {
            rolling: { status: 'ok', percent: 90, resetsAt: iso(NOW + 1000) },
            weekly: { status: 'ok', percent: 40, resetsAt: iso(NOW + 7 * 24 * HOUR) },
            monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
          },
        }),
      };
    },
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 100, activeTokens: 80 }),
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

  const first = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(first.opc.rem5h, 10);

  // Advance past Go rolling resetsAt (NOW + 1000ms) while still within cacheTtlMs (60s): SWR hit must roll over
  currentNow = NOW + 5000;
  const cachedHit = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(cachedHit.opc.rem5h, 100);
  assert.equal(cachedHit.opc.reset5hAt, null);

  // Advance 25 hours while Go fails and GPT succeeds: stale Go LKG (>24h) must expire instead of being renewed forever
  goFails = true;
  currentNow = NOW + 25 * HOUR;
  const expiredLkg = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(expiredLkg.opc.go.ok, false);
  assert.equal(expiredLkg.opc.rem5h, null);
});

test('concurrent force probe is not overwritten by slower earlier background probe', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-epoch-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });

  let callNum = 0;
  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });
  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    cacheTtlMs: 30_000,
    openCodeRetryDelayMs: 0,
    nowFn: () => NOW,
    fetchImpl: async () => {
      callNum += 1;
      if (callNum === 1) {
        await firstGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: {
              rolling: { status: 'ok', percent: 80, resetsAt: iso(NOW + HOUR) },
              weekly: { status: 'ok', percent: 20, resetsAt: iso(NOW + 7 * 24 * HOUR) },
              monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: {
            rolling: { status: 'ok', percent: 10, resetsAt: iso(NOW + HOUR) },
            weekly: { status: 'ok', percent: 20, resetsAt: iso(NOW + 7 * 24 * HOUR) },
            monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
          },
        }),
      };
    },
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 100, activeTokens: 80 }),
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

  const slowReq = fetch(`${base}/api/quota`);
  await new Promise((r) => setTimeout(r, 25));
  const fastForce = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(fastForce.opc.rem5h, 90);

  releaseFirst();
  await slowReq;

  const after = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(after.opc.rem5h, 90);
});

test('POST exceeding 1 MiB returns 400 body_too_large JSON cleanly', async (t) => {
  const { base } = await startServer(t);
  const bigNote = 'x'.repeat(1024 * 1024 + 256);
  const res = await fetch(`${base}/api/reset-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Big', expiresAt: iso(NOW + HOUR), note: bigNote }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'body_too_large');
});

test('sanitizes v1 disk snapshot secrets, preserves null-reset rateLimitReached, and expires >24h in-memory SWR', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-r2-srv-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');

  // Seed legacy v1 quota-snapshot.json containing an Authorization/API key leak in liveError & error
  fs.writeFileSync(
    path.join(dataDir, 'quota-snapshot.json'),
    JSON.stringify({
      version: 1,
      at: NOW,
      gpt: {
        ok: true,
        rem5h: 50,
        reset5hAt: null,
        rem7d: 75,
        reset7dAt: null,
        rateLimitReached: true,
        liveError: `Authorization: Bearer ${FAKE_KEY}`,
      },
      opc: {
        ok: true,
        go: { ok: false, error: `Bearer ${FAKE_KEY} upstream` },
        zen: { ok: true, dailyRequests: 3, weeklyRequests: 9, monthlyRequests: 20, todayTokens: 300 },
      },
    }),
    'utf8',
  );

  let currentNow = NOW;
  let forceFailAll = false;
  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    cacheTtlMs: 30_000,
    openCodeRetryDelayMs: 0,
    nowFn: () => currentNow,
    fetchImpl: async () => {
      if (forceFailAll) return { ok: false, status: 503, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: {
            rolling: { status: 'ok', percent: 15, resetsAt: iso(NOW + HOUR) },
            weekly: { status: 'ok', percent: 25, resetsAt: iso(NOW + 7 * 24 * HOUR) },
            monthly: { status: 'ok', percent: 10, resetsAt: iso(NOW + 30 * 24 * HOUR) },
          },
        }),
      };
    },
    execImpl: () => {
      if (forceFailAll) throw new Error('cli_down');
      return JSON.stringify({ prompts: 2, tokens: 200, activeTokens: 150 });
    },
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

  // 1. Cold disk snapshot hit must redact FAKE_KEY AND keep rateLimitReached when resets are null
  const cold = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(JSON.stringify(cold).includes(FAKE_KEY), false);
  assert.equal(cold.gpt.rateLimitReached, true);
  assert.match(cold.gpt.liveError, /\[REDACTED\]/);

  // 2. Refresh live cache cleanly
  const refreshed = await (await fetch(`${base}/api/quota?force=1`)).json();
  assert.equal(refreshed.opc.go.ok, true);
  assert.equal(refreshed.opc.zen.ok, true);

  // 3. Advance 25 hours with cacheTtlMs=Infinity-like (normal non-force SWR check via cache) -> sources >24h must expire
  forceFailAll = true;
  currentNow = NOW + 25 * HOUR;
  const expiredSwr = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(expiredSwr.opc.go.ok, false);
  assert.equal(expiredSwr.opc.zen.ok, false);
  assert.equal(expiredSwr.opc.zen.dailyRequests, null);
  assert.equal(expiredSwr.opc.zen.todayTokens, null);
  assert.equal(expiredSwr.opc.zen.todaySteps, null);
  assert.equal(expiredSwr.opc.zen.weeklySteps, null);
  assert.equal(expiredSwr.opc.zen.monthlySteps, null);
  assert.equal(expiredSwr.opc.zen.weeklyTokens, null);
  assert.equal(expiredSwr.opc.zen.monthlyTokens, null);
});

test('cold-start /api/hub/diag?scope=gpt does not block on OpenCode Go retries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-gpt-fast-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');

  let goCalls = 0;
  const server = createQuotaServer({
    port: 0,
    dataDir,
    codexDir,
    openCodeRetryDelayMs: 2500,
    nowFn: () => NOW,
    fetchImpl: async () => {
      goCalls += 1;
      await new Promise((r) => setTimeout(r, 1500));
      return { ok: false, status: 503, json: async () => ({}) };
    },
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 10, activeTokens: 5 }),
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

  const startedAt = Date.now();
  const res = await fetch(`${base}/api/hub/diag?scope=gpt&range=1h`);
  const elapsed = Date.now() - startedAt;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.scope, 'gpt');
  assert.ok(elapsed < 1000, `expected fast GPT diag on cold start, took ${elapsed}ms`);
  assert.ok(goCalls >= 1);
  // Let background Go probe finish before tmp cleanup
  await new Promise((r) => setTimeout(r, 1600));
});

test('GET /api/hub/pricing returns catalog snapshot with active models and fx without network', async (t) => {
  const { base, codexDir, fetchCalls } = await startServer(t, { withKey: false });
  fs.appendFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
    [
      JSON.stringify({
        timestamp: iso(NOW - 1000),
        type: 'session_meta',
        payload: { id: 'srv-gpt', cwd: 'C:\\repo\\pricing' },
      }),
      JSON.stringify({
        timestamp: iso(NOW - 500),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const diag = await (await fetch(`${base}/api/hub/diag?scope=gpt&range=1h`)).json();
  assert.equal(diag.ok, true);

  const response = await fetch(`${base}/api/hub/pricing`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.ok('syncedAt' in body);
  assert.ok('source' in body);
  assert.ok('stale' in body);
  assert.ok('holidaySyncedAt' in body);
  assert.ok(Array.isArray(body.holidayYears));
  assert.ok(body.deepseekStatus && typeof body.deepseekStatus.offPeak === 'boolean');
  assert.ok(body.fx && Number.isFinite(body.fx.rate));
  assert.ok(Array.isArray(body.allModels));
  assert.ok(body.allModels.some((m) => m.canonicalId === 'gpt-6.3-astra' && m.in === 8));
  const active = body.activeModels.find((m) => m.canonicalId === 'gpt-6.3-astra');
  assert.ok(active, 'activeModels should include model observed in diag');
  assert.equal(active.in, 8);
  assert.equal(active.out, 40);

  // Existing test fetchImpl must not be used for live pricing sync.
  assert.equal(
    fetchCalls.some((call) => String(call.url).includes('models.dev') || String(call.url).includes('holiday-cn')),
    false,
  );
});

test('ignored-records routes are removed (404) and all records stay included in diag + tokens', async (t) => {
  const { base, codexDir, dataDir } = await startServer(t, { withKey: false });
  fs.appendFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
    [
      JSON.stringify({
        timestamp: iso(NOW - 1000),
        type: 'session_meta',
        payload: { id: 'srv-all', cwd: 'C:\\repo\\all' },
      }),
      JSON.stringify({
        timestamp: iso(NOW - 500),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  for (const [method, route] of [
    ['GET', '/api/hub/ignored-records'],
    ['POST', '/api/hub/ignored-records'],
    ['POST', '/api/hub/ignored-records/restore'],
  ]) {
    const res = await fetch(`${base}${route}`, {
      method,
      ...(method === 'POST'
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'srv-all:0' }),
          }
        : {}),
    });
    assert.equal(res.status, 404, `${method} ${route} must be removed`);
  }

  const diag = await (await fetch(`${base}/api/hub/diag?scope=gpt&range=1h`)).json();
  assert.equal(diag.summary.totalCalls, 1);
  assert.equal(diag.items.length, 1);
  assert.equal(diag.items[0].reqId, 'srv-all:0');
  assert.equal('ignoredRecords' in diag, false);

  const tokens = await (await fetch(`${base}/api/hub/tokens?scope=gpt&range=all`)).json();
  assert.equal(tokens.ok, true);
  assert.equal(tokens.summary.kpi.totalTokens, 1100);
  assert.equal('ignoredRecords' in tokens, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'ignored-records.json')), false);
});

test('GET /api/hub/pricing?force=1 refreshes models.dev with injected fetch and persists cache', async (t) => {
  const pricingUrls = [];
  const pricingFetchImpl = async (url) => {
    const u = String(url);
    pricingUrls.push(u);
    if (u === 'https://models.dev/api.json') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          openai: {
            models: {
              'gpt-6.3-astra': {
                name: 'GPT-6.3 Astra',
                cost: { input: 9, output: 45, cache_read: 0.45 },
              },
            },
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const { base, dataDir } = await startServer(t, { withKey: false, pricingFetchImpl });
  const response = await fetch(`${base}/api/hub/pricing?force=1`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.source, 'models.dev');
  assert.equal(body.stale, false);
  assert.equal(pricingUrls.filter((u) => u === 'https://models.dev/api.json').length, 1);
  assert.ok(pricingUrls.some((u) => u.includes('holiday-cn')));
  const pricingCachePath = path.join(dataDir, 'pricing-registry-cache.json');
  assert.ok(fs.existsSync(pricingCachePath));
  const pricingCache = JSON.parse(fs.readFileSync(pricingCachePath, 'utf8'));
  assert.equal(pricingCache.version, 3, 'disk pricing cache must bump to schema v3');
  assert.equal(typeof pricingCache.models['gpt-6.3-astra'].releaseDate, 'string');
  assert.ok(pricingCache.subscriptions && Array.isArray(pricingCache.subscriptions.opc));
  const model = body.allModels.find((m) => m.canonicalId === 'gpt-6.3-astra');
  assert.ok(model);
  assert.equal(model.in, 9);
  assert.equal(model.out, 45);

  // Catalog entries expose releaseDate and sort newest-to-oldest; subscriptions/providers are present.
  assert.ok(body.allModels.every((m) => typeof m.releaseDate === 'string'));
  const dates = body.allModels.map((m) => m.releaseDate).filter(Boolean);
  for (let i = 1; i < dates.length; i += 1) {
    assert.ok(dates[i - 1] >= dates[i], `allModels must be sorted newest-first at ${i}`);
  }
  assert.ok(body.allModels.every((m) => m.id === m.canonicalId), 'catalog id must be clean canonicalId');
  for (const key of ['AGY', 'GPT', 'OPC']) {
    assert.ok(body.subscriptions?.[key]?.models, `subscriptions.${key}.models missing`);
    const subDates = body.subscriptions[key].models.map((m) => m.releaseDate).filter(Boolean);
    for (let i = 1; i < subDates.length; i += 1) {
      assert.ok(subDates[i - 1] >= subDates[i], `subscriptions.${key}.models must be sorted newest-first`);
    }
  }
  assert.ok(body.subscriptions.AGY.models.some((m) => m.canonicalId === 'gemini-4-neon'));
  assert.ok(body.subscriptions.OPC.models.some((m) => m.canonicalId === 'deepseek-v4.1-flash'));
  assert.ok(Array.isArray(body.providers));
  assert.deepEqual(
    body.providers.slice(0, 10).map((p) => p.id),
    ['openai', 'anthropic', 'google', 'deepseek', 'minimax', 'xai', 'alibaba', 'moonshotai', 'zhipuai', 'xiaomi'],
  );
});

test('SDK SidecarApp handler registers pricing route and not ignored-records routes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-sdk-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');

  class FakeResponse {
    constructor(body, opts = {}) {
      this.body = body;
      this.status = opts.status || 200;
      this.contentType = opts.contentType || '';
    }
  }
  class FakeSidecarApp {
    constructor() {
      this.apis = new Map();
    }
    page() {}
    api(route, handler, method = 'GET') {
      this.apis.set(`${method} ${route}`, handler);
    }
    async run() {}
    async close() {}
  }

  const handle = await startQuotaSidecar({
    port: 0,
    dataDir,
    codexDir,
    standalone: true,
    sidecarSdk: { SidecarApp: FakeSidecarApp, Response: FakeResponse },
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 10, activeTokens: 5 }),
    nowFn: () => NOW,
    homeDir: root,
    geminiDir: path.join(root, '.gemini'),
    upstreamBaselinePath: path.join(root, 'state', 'upstream-baseline.json'),
  });
  t.after(async () => {
    await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { apis } = handle.sidecarApp;
  assert.equal(typeof apis.get('GET /api/hub/pricing'), 'function');
  assert.equal(typeof apis.get('GET /api/hub/upstream-drift'), 'function');
  assert.equal(typeof apis.get('POST /api/hub/upstream-drift/accept-baseline'), 'function');
  assert.equal(apis.has('GET /api/hub/ignored-records'), false);
  assert.equal(apis.has('POST /api/hub/ignored-records'), false);
  assert.equal(apis.has('POST /api/hub/ignored-records/restore'), false);

  const pricing = await apis.get('GET /api/hub/pricing')({});
  assert.equal(pricing.ok, true);
  assert.ok(Array.isArray(pricing.allModels));
  assert.ok(pricing.subscriptions && pricing.subscriptions.OPC);
  assert.ok(pricing.fx && Number.isFinite(pricing.fx.rate));

  const driftPayload = await apis.get('GET /api/hub/upstream-drift')({});
  assert.equal(driftPayload.ok, true);
  assert.equal(driftPayload.readOnly, true);
  assert.equal(driftPayload.status, 'no_baseline');
  assert.ok(Array.isArray(driftPayload.plugins));
  assert.equal(typeof driftPayload.reportText, 'string');
});

test('tokens response cache is invalidated immediately when pricingVersion changes after catalog refresh', async (t) => {
  let revision = 1;
  const pricingFetchImpl = async (url) => {
    const u = String(url);
    if (u === 'https://models.dev/api.json') {
      const input = revision === 1 ? 9 : 12;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          openai: {
            models: {
              'gpt-6.3-astra': {
                name: 'GPT-6.3 Astra',
                cost: { input, output: 45, cache_read: 0.45 },
              },
            },
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const { base, codexDir } = await startServer(t, { withKey: false, pricingFetchImpl });
  fs.appendFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
    [
      JSON.stringify({
        timestamp: iso(NOW - 1000),
        type: 'session_meta',
        payload: { id: 'pv-sess', cwd: 'C:\\repo\\pv' },
      }),
      JSON.stringify({
        timestamp: iso(NOW - 500),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const pricing1 = await (await fetch(`${base}/api/hub/pricing?force=1`)).json();
  assert.ok(pricing1.pricingVersion >= 1);
  const tok1 = await (await fetch(`${base}/api/hub/tokens?scope=gpt&range=all`)).json();
  assert.equal(tok1.summary.kpi.costUsd, 0.9);

  revision = 2;
  await fetch(`${base}/api/hub/pricing?force=1`);
  const tok2 = await (await fetch(`${base}/api/hub/tokens?scope=gpt&range=all`)).json();
  assert.equal(tok2.summary.kpi.costUsd, 1.2, 'cached tokens response must re-price after pricing refresh');
});

test('getHubPricing keeps OPC-used OpenAI models attributed to OPC (no platform-less GPT duplicate)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-opc-db-'));
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session (id, directory, title) VALUES (?, ?, ?)').run(
      'opc-ses',
      '/work/opc',
      'OPC Session',
    );
    db.prepare(
      'INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
    ).run(
      'opc-msg-1',
      'opc-ses',
      NOW - 60_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-zen',
        model: { providerID: 'opencode-zen', id: 'gpt-6.3-astra' },
        tokens: { input: 100, output: 10, cache: { read: 0, write: 0 } },
      }),
    );
  } finally {
    db.close();
  }
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  });

  const { base } = await startServer(t, { withKey: false, openCodeDbPath: dbPath });
  const diag = await (await fetch(`${base}/api/hub/diag?scope=opc&range=all&rangePreset=all`)).json();
  assert.equal(diag.ok, true);
  assert.equal(diag.items.length, 1);
  assert.equal(diag.items[0].model, 'GPT-6.3 Astra');
  assert.equal(diag.items[0].rawModel, 'gpt-6.3-astra');
  assert.equal(diag.items[0].platform, 'opc-zen');

  const pricing = await (await fetch(`${base}/api/hub/pricing`)).json();
  const gptEntries = pricing.activeModels.filter((m) => m.canonicalId === 'gpt-6.3-astra');
  assert.ok(gptEntries.length >= 1);
  assert.equal(
    gptEntries.some((m) => String(m.platform || '').toUpperCase() === 'GPT'),
    false,
    'OPC-observed OpenAI model must not be duplicated into GPT',
  );
  assert.ok(gptEntries.every((m) => String(m.platform || '').toUpperCase() === 'OPC'));
});



test('GET /api/quota exposes Zen todaySteps and local upcomingResets without calling reset feeds', async (t) => {
  const pending = (id, platform, throughMs, title) => ({
    id,
    platform,
    type: 'direct_reset',
    status: 'announced',
    title,
    scope: '所有付费用户',
    createdAt: iso(NOW - HOUR),
    updatedAt: iso(NOW - HOUR),
    presentation: { status: 'announced', audienceZh: '所有付费用户', productsZh: platform === 'codex' ? 'Codex' : 'AGY' },
    schedule: { through: iso(throughMs), label: '今晚' },
    posts: [
      {
        id: `${id}-post`,
        author: 'thsottiaux',
        publishedAt: iso(NOW - HOUR),
        text: `预告：${title}`,
        url: 'https://x.com/thsottiaux/status/900',
      },
    ],
  });

  const { base, fetchCalls } = await startServer(t, {
    resetMonitorSeed: {
      version: 2,
      platforms: {
        codex: {
          events: [
            pending('gpt-pending', 'codex', NOW + 2 * HOUR, 'GPT 临时重置'),
            {
              id: 'gpt-credit',
              platform: 'codex',
              type: 'reset_credit',
              status: 'announced',
              title: '发重置卡',
              createdAt: iso(NOW - HOUR),
              updatedAt: iso(NOW - HOUR),
              schedule: { through: iso(NOW + HOUR), label: '马上' },
              posts: [],
            },
          ],
        },
        antigravity: {
          events: [pending('agy-pending', 'antigravity', NOW + 24 * HOUR, 'AGY 临时重置')],
        },
      },
      codexBaseline: { '5h': null, '7d': null },
      localEvents: [],
    },
    execImpl: () => JSON.stringify({ prompts: 3, steps: 9, tokens: 300, activeTokens: 200 }),
  });

  const body = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(body.opc.zen.todaySteps, 9);
  assert.equal(body.opc.zen.todayTokens, 300);

  assert.equal(body.upcomingResets.gpt.id, 'gpt-pending');
  assert.equal(body.upcomingResets.gpt.type, 'direct_reset');
  assert.equal(body.upcomingResets.gpt.status, 'announced');
  assert.equal(body.upcomingResets.gpt.shortLabelZh, '今18:00');
  assert.equal(body.upcomingResets.gpt.shortLabelEn, 'Today 18:00');
  assert.equal(body.upcomingResets.agy.id, 'agy-pending');
  assert.equal(body.upcomingResets.agy.shortLabelZh, '明16:00');
  assert.equal(body.upcomingResets.agy.shortLabelEn, 'Tmr 16:00');

  assert.equal(
    fetchCalls.some((call) => String(call.url).includes('aihot.news')),
    false,
    'GET /api/quota must not call reset-monitor network feeds',
  );
});

test('formatOfficialPlanSubtitle formats official GPT/AGY/OPC plan labels cleanly', () => {
  assert.equal(formatOfficialPlanSubtitle('GPT', 'plus'), 'ChatGPT Plus');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'pro'), 'ChatGPT Pro');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'team'), 'ChatGPT Team');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'enterprise'), 'ChatGPT Enterprise');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'free'), 'ChatGPT Free');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'edu'), 'ChatGPT Edu');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'go'), 'ChatGPT Go');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'plus'), 'ChatGPT Plus');
  assert.equal(formatOfficialPlanSubtitle('GPT', ' Pro '), 'ChatGPT Pro');
  assert.equal(formatOfficialPlanSubtitle('GPT', 'business'), 'Business');
  assert.equal(formatOfficialPlanSubtitle('GPT', ''), null);
  assert.equal(formatOfficialPlanSubtitle('GPT', null), null);

  assert.equal(formatOfficialPlanSubtitle('AGY', 'pro'), 'Google AI Pro');
  assert.equal(formatOfficialPlanSubtitle('AGY', 'ultra'), 'Google AI Ultra');
  assert.equal(formatOfficialPlanSubtitle('AGY', 'free'), 'Google AI Free');
  assert.equal(formatOfficialPlanSubtitle('AGY', null), null);
  assert.equal(formatOfficialPlanSubtitle('AGY', '  '), null);

  assert.equal(formatOfficialPlanSubtitle('OPC', null, { hasOpenCodeKey: false }), 'OpenCode Zen');
  assert.equal(formatOfficialPlanSubtitle('OPC', null, { hasOpenCodeKey: true }), 'OpenCode Go / Zen');
  assert.equal(formatOfficialPlanSubtitle('OPC', null), 'OpenCode Go / Zen');
});

test('GET /api/quota exposes real-time platform brandLogos with sanitized SVGs', async (t) => {
  const { base } = await startServer(t);
  const body = await (await fetch(`${base}/api/quota`)).json();
  assert.ok(body.brandLogos);
  for (const key of ['agy', 'gpt', 'opc']) {
    assert.equal(typeof body.brandLogos[key]?.svg, 'string', `brandLogos.${key}.svg`);
    assert.ok(body.brandLogos[key].svg.includes('<svg'));
    assert.match(body.brandLogos[key].svg, /aria-hidden="true"/);
    assert.equal(typeof body.brandLogos[key].multicolor, 'boolean');
  }
  assert.equal(body.brandLogos.agy.multicolor, true);
  assert.equal(body.brandLogos.gpt.multicolor, true);
  assert.equal(body.brandLogos.opc.multicolor, false);
});

test('GET /api/hub/pricing passes live ChatGPT plan subtitle and OPC key subtitle into catalog snapshot', async (t) => {
  const { base } = await startServer(t, { withKey: false, planType: 'pro' });
  const quota = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(quota.meta.hasOpenCodeKey, false);
  const pricing = await (await fetch(`${base}/api/hub/pricing`)).json();
  assert.equal(pricing.subscriptions.GPT.subtitle, 'ChatGPT Pro');
  assert.equal(pricing.subscriptions.OPC.subtitle, 'OpenCode Zen');
  assert.equal(pricing.subscriptions.AGY.subtitle, 'Google AI Pro');
  assert.ok(pricing.brandLogos?.platforms?.agy?.svg);
  assert.ok(pricing.brandLogos?.providers?.openai?.svg);

  const withKey = await startServer(t, { withKey: true, planType: 'plus' });
  await (await fetch(`${withKey.base}/api/quota`)).json();
  const pricingWithKey = await (await fetch(`${withKey.base}/api/hub/pricing`)).json();
  assert.equal(pricingWithKey.subscriptions.GPT.subtitle, 'ChatGPT Plus');
  assert.equal(pricingWithKey.subscriptions.OPC.subtitle, 'OpenCode Go / Zen');
});

test('GET /api/quota exposes masked gpt.accountEmailMask from local read-only auth.json and never leaks raw email or tokens', async (t) => {
  const { base, codexDir, dataDir } = await startServer(t);
  const rawEmail = 'jolie.student@gmail.com';
  const idToken = makeJwt({ email: rawEmail, sub: 'user-synthetic-123' });
  const accessToken = 'synthetic-access-token-secret';
  const refreshToken = 'synthetic-refresh-token-secret';
  fs.writeFileSync(
    path.join(codexDir, 'auth.json'),
    JSON.stringify({
      tokens: {
        id_token: idToken,
        access_token: accessToken,
        refresh_token: refreshToken,
      },
    }),
    'utf8',
  );

  const response = await fetch(`${base}/api/quota`);
  assert.equal(response.status, 200);
  const text = await response.text();
  const body = JSON.parse(text);
  assert.equal(body.gpt.ok, true);
  assert.equal(body.gpt.accountEmailMask, 'jo***@gmail.com');

  const secretFragments = [rawEmail, idToken, idToken.split('.')[1], accessToken, refreshToken];
  for (const secret of secretFragments) {
    assert.equal(text.includes(secret), false, `HTTP response must not leak ${secret}`);
  }

  const snapshotPath = path.join(dataDir, 'quota-snapshot.json');
  assert.ok(fs.existsSync(snapshotPath), 'quota-snapshot.json must be persisted');
  const persistedText = fs.readFileSync(snapshotPath, 'utf8');
  const persisted = JSON.parse(persistedText);
  assert.equal(persisted.gpt.accountEmailMask, 'jo***@gmail.com');
  for (const secret of secretFragments) {
    assert.equal(persistedText.includes(secret), false, `quota-snapshot.json must not leak ${secret}`);
  }
});

function writeFixtureFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createUpstreamDriftFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-server-drift-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = path.join(root, 'home');
  const geminiDir = path.join(homeDir, '.gemini');
  const pluginsRoot = path.join(geminiDir, 'config', 'plugins');
  const themePatchDir = path.join(geminiDir, 'antigravity', 'theme-patch');
  const themeUserDir = path.join(themePatchDir, 'user');
  const baselinePath = path.join(root, 'state', 'upstream-baseline.json');

  writeFixtureFile(
    path.join(themeUserDir, 'custom.js'),
    `/* ${QUOTA_BAR_PRO_START} */\nconst hook = '#ag-sidebar-quota-btn';\n/* ${QUOTA_BAR_PRO_END} */\n`,
  );
  writeFixtureFile(
    path.join(themeUserDir, 'custom.css'),
    `/* ${QUOTA_BAR_PRO_START} */\n#ag-sidebar-quota-btn { gap: 5px; }\n/* ${QUOTA_BAR_PRO_END} */\n`,
  );
  writeFixtureFile(
    path.join(themePatchDir, 'core', 'manifest.json'),
    `${JSON.stringify({ name: 'chuanban-antigravity-themes', version: '1.2.0' }, null, 2)}\n`,
  );
  writeFixtureFile(
    path.join(themePatchDir, 'core', 'theme.css'),
    '#ag-sidebar-quota-btn { opacity: 1; }\n',
  );

  const diagBase = path.join(pluginsRoot, 'chuanban-diag');
  writeFixtureFile(
    path.join(diagBase, 'plugin.json'),
    `${JSON.stringify({ name: 'chuanban-diag', version: '1.0.0' }, null, 2)}\n`,
  );
  const diagServer = path.join(diagBase, 'sidecars', 'diag_server', 'server.mjs');
  writeFixtureFile(
    diagServer,
    "const API_ROUTES = ['/api/health', '/api/quota'];\nexport function startDiagServer() { return API_ROUTES; }\n",
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'ui', 'index.html'),
    '<!doctype html><html><body><div id="diag-app" data-view="overview"></div></body></html>\n',
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'ui', 'app.css'),
    '.diag-topbar { min-height: 44px; }\n#diag-app { --diag-gap: 6px; }\n',
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'ui', 'app.js'),
    "const hook = '#diag-refresh-btn';\nfetch('/api/quota');\nexport function bootDiag() { return hook; }\n",
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'ui', 'diag-logic.js'),
    'export function explainDiagnostics(rows) { return rows.length; }\n',
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'lib', 'diagnostics.mjs'),
    'export function buildDiagnostics(rows) { return rows; }\n',
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'lib', 'parser.mjs'),
    'export function parseRequests(lines) { return lines; }\n',
  );
  writeFixtureFile(
    path.join(diagBase, 'sidecars', 'diag_server', 'lib', 'pricing.mjs'),
    'export function computeCost(tokens, price) { return tokens * price; }\n',
  );

  const tokenBase = path.join(pluginsRoot, 'chuanban-token-analytics');
  writeFixtureFile(
    path.join(tokenBase, 'plugin.json'),
    `${JSON.stringify({ name: 'chuanban-token-analytics', version: '2.0.0' }, null, 2)}\n`,
  );
  writeFixtureFile(
    path.join(tokenBase, 'sidecars', 'token_analytics', 'main.mjs'),
    "const API_ROUTES = ['/api/health', '/api/analytics'];\nexport function startTokenServer() { return API_ROUTES; }\n",
  );
  writeFixtureFile(
    path.join(tokenBase, 'sidecars', 'token_analytics', 'index.html'),
    '<!doctype html><html><body><div id="ta-app" data-metric="tokens"></div></body></html>\n',
  );
  writeFixtureFile(
    path.join(tokenBase, 'sidecars', 'token_analytics', 'styles.css'),
    ':root { --ta-tip-radius: 8px; }\n.cursor-tip { border-radius: var(--ta-tip-radius); }\n',
  );
  writeFixtureFile(
    path.join(tokenBase, 'sidecars', 'token_analytics', 'app.js'),
    "const tip = '#cursor-tip';\nexport function bootTokenAnalytics() { fetch('/api/analytics'); return tip; }\n",
  );
  writeFixtureFile(
    path.join(tokenBase, 'sidecars', 'token_analytics', 'sqlite_reader.mjs'),
    'export function readTokenRows(db) { return db; }\n',
  );

  return {
    root,
    homeDir,
    geminiDir,
    pluginsRoot,
    themePatchDir,
    themeUserDir,
    baselinePath,
    diagServer,
  };
}

async function startDriftServer(t, fixture, options = {}) {
  const prevSourceEnv = process.env.EXT_QUOTA_SOURCE_BASELINE_PATH;
  if (prevSourceEnv !== undefined) {
    delete process.env.EXT_QUOTA_SOURCE_BASELINE_PATH;
    t.after(() => {
      process.env.EXT_QUOTA_SOURCE_BASELINE_PATH = prevSourceEnv;
    });
  }
  const runtimeRoot = fs.mkdtempSync(path.join(fixture.root, 'runtime-'));
  const codexDir = path.join(runtimeRoot, 'codex');
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  const nowRef = { value: NOW };
  const server = createQuotaServer({
    port: 0,
    dataDir: path.join(runtimeRoot, 'data'),
    codexDir,
    openCodeDbPath: path.join(runtimeRoot, 'missing-opencode.db'),
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    resetMonitorFetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        schemaVersion: 1,
        timezone: 'Asia/Shanghai',
        events: [],
        activities: [],
        monitor: { status: 'healthy' },
      }),
      headers: { get: () => null },
    }),
    execImpl: () => JSON.stringify({ prompts: 0, tokens: 0, activeTokens: 0 }),
    nowFn: () => nowRef.value,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    upstreamBaselinePath: fixture.baselinePath,
    upstreamDriftTtlMs: options.upstreamDriftTtlMs ?? 5 * 60 * 1000,
    ...(options.checkUpstreamDriftImpl ? { checkUpstreamDriftImpl: options.checkUpstreamDriftImpl } : {}),
    ...(options.acceptUpstreamBaselineImpl ? { acceptUpstreamBaselineImpl: options.acceptUpstreamBaselineImpl } : {}),
    ...(options.sourceBaselinePath !== undefined ? { sourceBaselinePath: options.sourceBaselinePath } : {}),
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    nowRef,
    dataDir: path.join(runtimeRoot, 'data'),
  };
}

test('GET /api/hub/upstream-drift returns read-only payload, caches 5 min, force refreshes, and leaks no host paths', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const accepted = acceptUpstreamBaseline({
    baselinePath: fixture.baselinePath,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    nowFn: () => NOW,
  });
  assert.equal(accepted.ok, true);
  const { base, nowRef } = await startDriftServer(t, fixture);

  const firstResponse = await fetch(`${base}/api/hub/upstream-drift`);
  assert.equal(firstResponse.status, 200);
  assert.match(firstResponse.headers.get('content-type'), /application\/json/);
  const firstText = await firstResponse.text();
  const first = JSON.parse(firstText);
  assert.equal(first.ok, true);
  assert.equal(first.readOnly, true);
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.status, 'clean');
  assert.equal(first.cached, false);
  assert.equal(first.summary.installedCount, 3);
  assert.equal(first.summary.driftedCount, 0);
  assert.ok(Array.isArray(first.plugins));
  assert.deepEqual(
    first.plugins.map((plugin) => plugin.id).sort(),
    ['chuanban_diag', 'chuanban_token_analytics', 'quota_bar_pro'],
  );
  assert.equal(typeof first.reportText, 'string');
  assert.ok(first.reportText.length > 0);
  assert.equal(first.copyPrompt, '');
  assert.equal('baselinePath' in first, false);

  const normalizedFirst = firstText.replace(/\\\\/g, '\\');
  for (const forbidden of [fixture.root, fixture.baselinePath, os.tmpdir(), fixture.homeDir, fixture.geminiDir]) {
    assert.equal(normalizedFirst.includes(forbidden), false, `response must not contain ${forbidden}`);
  }

  // Second request within TTL is served from the in-memory cache.
  const second = await (await fetch(`${base}/api/hub/upstream-drift`)).json();
  assert.equal(second.cached, true);
  assert.equal(second.status, 'clean');

  // Mutate an upstream surface; cached response stays clean until forced.
  fs.appendFileSync(
    fixture.diagServer,
    "\nconst driftedRoute = '/api/drifted';\nexport function driftMarker() { return driftedRoute; }\n",
    'utf8',
  );
  const stillCached = await (await fetch(`${base}/api/hub/upstream-drift`)).json();
  assert.equal(stillCached.cached, true);
  assert.equal(stillCached.status, 'clean');

  const forcedResponse = await fetch(`${base}/api/hub/upstream-drift?force=1`);
  assert.equal(forcedResponse.status, 200);
  const forcedText = await forcedResponse.text();
  const forced = JSON.parse(forcedText);
  assert.equal(forced.cached, false);
  assert.equal(forced.ok, true);
  assert.equal(forced.readOnly, true);
  assert.equal(forced.status, 'drifted');
  assert.equal(forced.summary.driftedCount, 1);
  assert.ok(Array.isArray(forced.plugins));
  const driftedDiag = forced.plugins.find((plugin) => plugin.id === 'chuanban_diag');
  assert.ok(driftedDiag);
  assert.equal(driftedDiag.status, 'drifted');
  assert.ok(Array.isArray(driftedDiag.changedSurfaces));
  assert.ok(forced.reportText.includes('chuanban_diag'));
  assert.ok(forced.copyPrompt.includes('请先逐项帮我核对'));
  const normalizedForced = forcedText.replace(/\\\\/g, '\\');
  for (const forbidden of [fixture.root, fixture.baselinePath, os.tmpdir(), fixture.homeDir, fixture.geminiDir]) {
    assert.equal(normalizedForced.includes(forbidden), false, `drifted response must not contain ${forbidden}`);
  }

  // TTL expiry triggers a fresh read-only check without force.
  nowRef.value = NOW + 5 * 60 * 1000 + 1;
  const expired = await (await fetch(`${base}/api/hub/upstream-drift`)).json();
  assert.equal(expired.cached, false);
  assert.equal(expired.status, 'drifted');
});

test('GET /api/hub/upstream-drift enforces Origin protection and degrades gracefully when checker throws', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const { base } = await startDriftServer(t, fixture);

  const evilResponse = await fetch(`${base}/api/hub/upstream-drift`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(evilResponse.status, 403);
  assert.deepEqual(await evilResponse.json(), { ok: false, error: 'forbidden_origin' });

  const loopbackResponse = await fetch(`${base}/api/hub/upstream-drift`, {
    headers: { Origin: 'http://127.0.0.1:9999' },
  });
  assert.equal(loopbackResponse.status, 200);
  assert.equal((await loopbackResponse.json()).ok, true);

  const broken = await startDriftServer(t, fixture, {
    checkUpstreamDriftImpl: () => {
      throw new Error(`boom ${fixture.root}`);
    },
  });
  const brokenResponse = await fetch(`${broken.base}/api/hub/upstream-drift`);
  assert.equal(brokenResponse.status, 200);
  const brokenText = await brokenResponse.text();
  const brokenBody = JSON.parse(brokenText);
  assert.equal(brokenBody.ok, false);
  assert.equal(brokenBody.readOnly, true);
  assert.equal(brokenBody.status, 'error');
  assert.equal(brokenBody.error, 'drift_check_failed');
  assert.deepEqual(brokenBody.summary, {
    totalPlugins: 3,
    installedCount: 0,
    cleanCount: 0,
    driftedCount: 0,
    notInstalledCount: 0,
  });
  assert.deepEqual(brokenBody.plugins, []);
  assert.equal(brokenBody.reportText, '');
  assert.equal(brokenBody.copyPrompt, '');
  assert.equal(brokenText.includes(fixture.root.replace(/\\/g, '\\\\')), false);
  assert.equal(brokenText.includes(fixture.root), false);
});

test('GET /api/hub/upstream-drift sanitizes malicious versions, host paths and secrets from HTML query params', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const accepted = acceptUpstreamBaseline({
    baselinePath: fixture.baselinePath,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    nowFn: () => NOW,
  });
  assert.equal(accepted.ok, true);
  const { base } = await startDriftServer(t, fixture);

  const secret = `sk-${'c'.repeat(24)}`;
  const diagBase = path.join(fixture.pluginsRoot, 'chuanban-diag');
  writeFixtureFile(
    path.join(diagBase, 'plugin.json'),
    `${JSON.stringify({ name: 'chuanban-diag', version: `C:\\Users\\mallory\\leak-${secret}` }, null, 2)}\n`,
  );
  const htmlPath = path.join(diagBase, 'sidecars', 'diag_server', 'ui', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  writeFixtureFile(
    htmlPath,
    html.replace(
      '</body>',
      `  <script src="/leak.js?token=${secret}"></script>\n  <div id="leak-${secret}"></div>\n</body>`,
    ),
  );

  const response = await fetch(`${base}/api/hub/upstream-drift?force=1`);
  assert.equal(response.status, 200);
  const text = await response.text();
  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.readOnly, true);
  assert.equal(body.status, 'drifted');
  assert.equal(text.includes('mallory'), false);
  assert.equal(text.includes(secret), false);
  assert.equal(body.reportText.includes(secret), false);
  assert.equal(body.reportText.includes('mallory'), false);
  assert.equal(body.copyPrompt.includes(secret), false);
  assert.equal(body.copyPrompt.includes('mallory'), false);
  assert.ok(body.reportText.includes('[REDACTED]'));
  assert.equal(text.includes('token='), false);
  const diag = body.plugins.find((plugin) => plugin.id === 'chuanban_diag');
  assert.ok(diag);
  assert.ok(diag.surfaces.diag_ui_html.addedAssets.includes('/leak.js'));
});

test('POST /api/hub/upstream-drift/accept-baseline rejects untrusted Origin with 403 and leaves baseline untouched', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const accepted = acceptUpstreamBaseline({
    baselinePath: fixture.baselinePath,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    nowFn: () => NOW,
  });
  assert.equal(accepted.ok, true);
  const baselineBefore = fs.readFileSync(fixture.baselinePath, 'utf8');
  fs.appendFileSync(
    fixture.diagServer,
    "\nconst evilRoute = '/api/evil-origin-drift';\nexport function evilMarker() { return evilRoute; }\n",
    'utf8',
  );
  const { base } = await startDriftServer(t, fixture);

  const evilResponse = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(evilResponse.status, 403);
  assert.deepEqual(await evilResponse.json(), { ok: false, error: 'forbidden_origin' });
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), baselineBefore);
});

test('POST /api/hub/upstream-drift/accept-baseline requires explicit confirm:true and leaves baseline untouched otherwise', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const accepted = acceptUpstreamBaseline({
    baselinePath: fixture.baselinePath,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    nowFn: () => NOW,
  });
  assert.equal(accepted.ok, true);
  const baselineBefore = fs.readFileSync(fixture.baselinePath, 'utf8');
  fs.appendFileSync(
    fixture.diagServer,
    "\nconst unconfirmedRoute = '/api/unconfirmed-drift';\nexport function unconfirmedMarker() { return unconfirmedRoute; }\n",
    'utf8',
  );
  const { base } = await startDriftServer(t, fixture);

  for (const payload of [{}, { confirm: false }, { confirm: 'true' }]) {
    const response = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: 'confirmation_required' });
    assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), baselineBefore);
  }
});

test('POST /api/hub/upstream-drift/accept-baseline accepts, syncs existing source baseline safely, invalidates cache, and leaks no host paths', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const initial = acceptUpstreamBaseline({
    baselinePath: fixture.baselinePath,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    nowFn: () => NOW,
  });
  assert.equal(initial.ok, true);
  const initialBaseline = fs.readFileSync(fixture.baselinePath, 'utf8');

  const repoSourceDir = path.join(fixture.root, 'repo-source');
  const sourceBaselinePath = path.join(repoSourceDir, 'upstream-baseline.json');
  writeFixtureFile(sourceBaselinePath, initialBaseline);
  const otherJsonPath = path.join(repoSourceDir, 'other-config.json');
  const otherJsonSentinel = '{"sentinel":"not-a-baseline"}\n';
  writeFixtureFile(otherJsonPath, otherJsonSentinel);

  const { base, dataDir } = await startDriftServer(t, fixture);
  writeFixtureFile(
    path.join(dataDir, 'install-origin.json'),
    JSON.stringify({ schemaVersion: 1, sourceBaselinePath }, null, 2) + '\n',
  );

  // Prime the drift cache as clean.
  const primed = await (await fetch(`${base}/api/hub/upstream-drift`)).json();
  assert.equal(primed.status, 'clean');
  assert.equal(primed.cached, false);
  const primedCached = await (await fetch(`${base}/api/hub/upstream-drift`)).json();
  assert.equal(primedCached.cached, true);

  // Mutate third-party plugin -> drifted.
  const diagMarker = "const acceptedRoute = '/api/accepted-baseline-drift';\nexport function acceptedMarker() { return acceptedRoute; }\n";
  fs.appendFileSync(fixture.diagServer, `\n${diagMarker}`, 'utf8');
  const drifted = await (await fetch(`${base}/api/hub/upstream-drift?force=1`)).json();
  assert.equal(drifted.status, 'drifted');

  const acceptResponse = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(acceptResponse.status, 200);
  assert.match(acceptResponse.headers.get('content-type'), /application\/json/);
  const acceptText = await acceptResponse.text();
  const acceptBody = JSON.parse(acceptText);
  assert.equal(acceptBody.ok, true);
  assert.equal(acceptBody.changed, true);
  assert.equal(acceptBody.sourceBaselineSynced, true);
  assert.equal(typeof acceptBody.updatedAt, 'string');
  assert.equal(acceptBody.drift.ok, true);
  assert.equal(acceptBody.drift.readOnly, true);
  assert.equal(acceptBody.drift.status, 'clean');
  assert.equal(acceptBody.drift.cached, false);
  assert.equal(acceptBody.drift.summary.driftedCount, 0);

  const updatedBaseline = fs.readFileSync(fixture.baselinePath, 'utf8');
  assert.notEqual(updatedBaseline, initialBaseline);
  assert.equal(fs.readFileSync(sourceBaselinePath, 'utf8'), updatedBaseline);
  assert.equal(fs.readFileSync(otherJsonPath, 'utf8'), otherJsonSentinel);
  assert.ok(fs.readFileSync(fixture.diagServer, 'utf8').includes('acceptedMarker'));

  const normalizedAccept = acceptText.replace(/\\\\/g, '\\');
  for (const forbidden of [
    fixture.root,
    fixture.baselinePath,
    fixture.homeDir,
    fixture.geminiDir,
    fixture.themePatchDir,
    sourceBaselinePath,
    repoSourceDir,
    os.tmpdir(),
  ]) {
    assert.equal(normalizedAccept.includes(forbidden), false, `accept response must not contain ${forbidden}`);
  }

  // Drift cache was invalidated and repopulated with clean payload.
  const afterCached = await (await fetch(`${base}/api/hub/upstream-drift`)).json();
  assert.equal(afterCached.cached, true);
  assert.equal(afterCached.status, 'clean');

  // Unsafe sourceBaselinePath inside themePatchDir is refused; deployed baseline still updates.
  const unsafeSourcePath = path.join(fixture.themePatchDir, 'upstream-baseline.json');
  const unsafeSentinel = '{"sentinel":"theme-patch-do-not-write"}\n';
  writeFixtureFile(unsafeSourcePath, unsafeSentinel);
  writeFixtureFile(
    path.join(dataDir, 'install-origin.json'),
    JSON.stringify({ schemaVersion: 1, sourceBaselinePath: unsafeSourcePath }, null, 2) + '\n',
  );
  fs.appendFileSync(
    fixture.diagServer,
    "\nconst secondRoute = '/api/second-accepted-drift';\nexport function secondMarker() { return secondRoute; }\n",
    'utf8',
  );
  const unsafeResponse = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(unsafeResponse.status, 200);
  const unsafeText = await unsafeResponse.text();
  const unsafeBody = JSON.parse(unsafeText);
  assert.equal(unsafeBody.ok, true);
  assert.equal(unsafeBody.changed, true);
  assert.equal(unsafeBody.sourceBaselineSynced, false);
  assert.equal(unsafeBody.drift.status, 'clean');
  assert.equal(fs.readFileSync(unsafeSourcePath, 'utf8'), unsafeSentinel);
  const secondBaseline = fs.readFileSync(fixture.baselinePath, 'utf8');
  assert.notEqual(secondBaseline, updatedBaseline);
  assert.equal(fs.readFileSync(sourceBaselinePath, 'utf8'), updatedBaseline);
  assert.equal(unsafeText.replace(/\\\\/g, '\\').includes(unsafeSourcePath), false);

  // Non-baseline JSON filename is refused even when outside protected dirs.
  writeFixtureFile(
    path.join(dataDir, 'install-origin.json'),
    JSON.stringify({ schemaVersion: 1, sourceBaselinePath: otherJsonPath }, null, 2) + '\n',
  );
  const nonBaselineResponse = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(nonBaselineResponse.status, 200);
  const nonBaselineBody = await nonBaselineResponse.json();
  assert.equal(nonBaselineBody.ok, true);
  assert.equal(nonBaselineBody.sourceBaselineSynced, false);
  assert.equal(fs.readFileSync(otherJsonPath, 'utf8'), otherJsonSentinel);

  // TOCTOU snapshotToken guard: stale expectedSnapshotToken returns 409 without overwriting baseline.
  const beforeConflictBaseline = fs.readFileSync(fixture.baselinePath, 'utf8');
  fs.appendFileSync(
    fixture.diagServer,
    "\nconst thirdRoute = '/api/third-accepted-drift';\nexport function thirdMarker() { return thirdRoute; }\n",
    'utf8',
  );
  const conflictRes = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true, expectedSnapshotToken: 'stale-token-0000' }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = await conflictRes.json();
  assert.equal(conflictBody.ok, false);
  assert.equal(conflictBody.error, 'snapshot_changed');
  assert.equal(conflictBody.drift?.status, 'drifted');
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), beforeConflictBaseline);
});

test('POST /api/hub/upstream-drift/accept-baseline sanitizes FS write exceptions and rejects failed post-write rechecks', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const { base: failBase } = await startDriftServer(t, fixture, {
    acceptUpstreamBaselineImpl: () => {
      const err = new Error(`EPERM: operation not permitted, rename '${fixture.baselinePath}.tmp' -> '${fixture.baselinePath}'`);
      err.code = 'EPERM';
      throw err;
    },
  });
  const failRes = await fetch(`${failBase}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(failRes.status, 500);
  const failText = await failRes.text();
  assert.equal(failText.includes(fixture.root), false, 'write error must not leak host path');
  assert.equal(failText.includes(fixture.baselinePath), false, 'write error must not leak baseline path');
  assert.equal(JSON.parse(failText).error, 'accept_baseline_write_failed:EPERM');

  let checkCount = 0;
  const { base: recheckFailBase } = await startDriftServer(t, fixture, {
    acceptUpstreamBaselineImpl: () => ({ ok: true, changed: true, updatedAt: '2026-12-25T00:00:00.000Z' }),
    checkUpstreamDriftImpl: () => {
      checkCount += 1;
      throw new Error('disk unreadable after write');
    },
  });
  const recheckFailRes = await fetch(`${recheckFailBase}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(recheckFailRes.status, 500);
  assert.ok(checkCount >= 1);
  assert.equal((await recheckFailRes.json()).error, 'baseline_recheck_not_clean');
});

test('POST /api/hub/upstream-drift/accept-baseline blocks directory junction/symlink escape into themePatchDir', async (t) => {
  const fixture = createUpstreamDriftFixture(t);
  const initial = acceptUpstreamBaseline({
    baselinePath: fixture.baselinePath,
    homeDir: fixture.homeDir,
    geminiDir: fixture.geminiDir,
    pluginsRoot: fixture.pluginsRoot,
    themePatchDir: fixture.themePatchDir,
    themeUserDir: fixture.themeUserDir,
    nowFn: () => NOW,
  });
  assert.equal(initial.ok, true);
  const realThemeBaseline = path.join(fixture.themePatchDir, 'upstream-baseline.json');
  const sentinel = '{"sentinel":"junction-protected"}\n';
  writeFixtureFile(realThemeBaseline, sentinel);

  const linkDir = path.join(fixture.root, 'junction-to-theme');
  try {
    fs.symlinkSync(fixture.themePatchDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlink/junction creation not permitted in environment');
    return;
  }

  const { base, dataDir } = await startDriftServer(t, fixture, { sourceBaselinePath: '' });
  writeFixtureFile(
    path.join(dataDir, 'install-origin.json'),
    JSON.stringify({ schemaVersion: 1, sourceBaselinePath: path.join(linkDir, 'upstream-baseline.json') }, null, 2) + '\n',
  );
  fs.appendFileSync(
    fixture.diagServer,
    "\nconst junctionRoute = '/api/junction-test';\nexport function junctionMarker() { return junctionRoute; }\n",
    'utf8',
  );
  const res = await fetch(`${base}/api/hub/upstream-drift/accept-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sourceBaselineSynced, false);
  assert.equal(fs.readFileSync(realThemeBaseline, 'utf8'), sentinel);
});

const TEST_SIDECAR_UI_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'sidecar',
  'ui',
);
const BUNDLED_LOGO_DIAG_SVG = fs.readFileSync(
  path.join(TEST_SIDECAR_UI_DIR, 'logo-diag.svg'),
  'utf8',
);
const BUNDLED_LOGO_TOKEN_SVG = fs.readFileSync(
  path.join(TEST_SIDECAR_UI_DIR, 'logo-token.svg'),
  'utf8',
);

function makeTempPluginsDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-plugins-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('GET /logo-diag.svg and /logo-token.svg serve sanitized live third-party icons read-only', async (t) => {
  const pluginsDir = makeTempPluginsDir(t);
  const diagLogoPath = path.join(
    pluginsDir,
    'chuanban-diag',
    'sidecars',
    'diag_server',
    'ui',
    'logo.svg',
  );
  const diagLogo = '<svg viewBox="0 0 64 64" fill="none"><circle cx="32" cy="32" r="20" fill="#123456"/></svg>';
  writeFixtureFile(diagLogoPath, diagLogo);

  const tokenIndexPath = path.join(
    pluginsDir,
    'chuanban-token-analytics',
    'sidecars',
    'token_analytics',
    'index.html',
  );
  const tokenInline =
    '<svg class="brand-logo" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#abcdef"/></svg>';
  const tokenHtml = `<!doctype html><html><body><svg class="other" viewBox="0 0 8 8"></svg><span class="brand">${tokenInline}</span></body></html>`;
  writeFixtureFile(tokenIndexPath, tokenHtml);

  const { base } = await startServer(t, { withKey: false, pluginsDir });

  const diagResponse = await fetch(`${base}/logo-diag.svg`);
  assert.equal(diagResponse.status, 200);
  assert.match(diagResponse.headers.get('content-type'), /image\/svg\+xml/);
  const diagSvg = await diagResponse.text();
  assert.ok(diagSvg.includes('<circle cx="32" cy="32" r="20" fill="#123456"'));
  assert.match(diagSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64"/);
  assert.notEqual(diagSvg, BUNDLED_LOGO_DIAG_SVG);

  const tokenResponse = await fetch(`${base}/logo-token.svg`);
  assert.equal(tokenResponse.status, 200);
  assert.match(tokenResponse.headers.get('content-type'), /image\/svg\+xml/);
  const tokenSvg = await tokenResponse.text();
  assert.equal(
    tokenSvg,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true" class="brand-logo"><path d="M8 8h48v48H8z" fill="#abcdef"/></svg>',
  );
  assert.notEqual(tokenSvg, BUNDLED_LOGO_TOKEN_SVG);
  assert.equal(tokenSvg.includes('class="other"'), false);

  // Repeat request stays on the cached mtime/size path and serves identical output.
  assert.equal(await (await fetch(`${base}/logo-diag.svg`)).text(), diagSvg);
  assert.equal(await (await fetch(`${base}/logo-token.svg`)).text(), tokenSvg);

  // Read-only guarantee: third-party source files were never modified.
  assert.equal(fs.readFileSync(diagLogoPath, 'utf8'), diagLogo);
  assert.equal(fs.readFileSync(tokenIndexPath, 'utf8'), tokenHtml);

  // Updating the file invalidates the mtime/size cache and serves the new icon.
  const updatedDiagLogo =
    '<svg viewBox="0 0 64 64" fill="none"><rect x="4" y="4" width="56" height="56" fill="#654321"/></svg>';
  writeFixtureFile(diagLogoPath, updatedDiagLogo);
  const refreshedSvg = await (await fetch(`${base}/logo-diag.svg`)).text();
  assert.ok(refreshedSvg.includes('<rect x="4" y="4" width="56" height="56" fill="#654321"'));
  assert.match(refreshedSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64"/);
});

test('dangerous live third-party icons are rejected and fall back to bundled SVGs', async (t) => {
  const dangerousCases = [
    {
      name: 'script tag',
      diagSvg: '<svg viewBox="0 0 64 64"><script>alert(1)</script></svg>',
      tokenSvg: '<svg class="brand-logo" viewBox="0 0 64 64"><script>alert(1)</script></svg>',
    },
    {
      name: 'inline event handler',
      diagSvg: '<svg viewBox="0 0 64 64" onload="alert(1)"><rect width="8" height="8"/></svg>',
      tokenSvg:
        '<svg class="brand-logo" viewBox="0 0 64 64" onload="alert(1)"><path d="M0 0h1v1H0z"/></svg>',
    },
    {
      name: 'remote https url',
      diagSvg:
        '<svg viewBox="0 0 64 64"><image href="https://evil.example/icon.png"/></svg>',
      tokenSvg:
        '<svg class="brand-logo" viewBox="0 0 64 64"><use href="https://evil.example/icon.svg#x"/></svg>',
    },
    {
      name: 'oversized payload',
      diagSvg: `<svg viewBox="0 0 64 64"><!--${'x'.repeat(70 * 1024)}--></svg>`,
      tokenSvg: `<svg class="brand-logo" viewBox="0 0 64 64"><!--${'x'.repeat(70 * 1024)}--></svg>`,
    },
  ];

  for (const dangerous of dangerousCases) {
    const pluginsDir = makeTempPluginsDir(t);
    writeFixtureFile(
      path.join(pluginsDir, 'chuanban-diag', 'sidecars', 'diag_server', 'ui', 'logo.svg'),
      dangerous.diagSvg,
    );
    writeFixtureFile(
      path.join(
        pluginsDir,
        'chuanban-token-analytics',
        'sidecars',
        'token_analytics',
        'index.html',
      ),
      `<!doctype html><html><body>${dangerous.tokenSvg}</body></html>`,
    );
    const { base } = await startServer(t, { withKey: false, pluginsDir });

    const diagResponse = await fetch(`${base}/logo-diag.svg`);
    assert.equal(diagResponse.status, 200, dangerous.name);
    assert.match(diagResponse.headers.get('content-type'), /image\/svg\+xml/);
    assert.equal(await diagResponse.text(), BUNDLED_LOGO_DIAG_SVG, dangerous.name);

    const tokenResponse = await fetch(`${base}/logo-token.svg`);
    assert.equal(tokenResponse.status, 200, dangerous.name);
    assert.match(tokenResponse.headers.get('content-type'), /image\/svg\+xml/);
    assert.equal(await tokenResponse.text(), BUNDLED_LOGO_TOKEN_SVG, dangerous.name);
  }
});

test('whitelist sanitizer rejects style tags, multiple svg roots, and non-local href references', async (t) => {
  const cases = [
    {
      name: 'style tag',
      diagSvg:
        '<svg viewBox="0 0 64 64"><style>.x{fill:red}</style><rect x="4" y="4" width="56" height="56" fill="#111111"/></svg>',
      tokenSvg:
        '<svg class="brand-logo" viewBox="0 0 64 64"><style>.x{fill:red}</style><path d="M8 8h48v48H8z" fill="#111111"/></svg>',
    },
    {
      name: 'multiple svg roots',
      diagSvg:
        '<svg viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" fill="#111111"/></svg><svg viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      tokenSvg:
        '<svg class="brand-logo" viewBox="0 0 64 64"><svg viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg><path d="M8 8h48v48H8z" fill="#111111"/></svg>',
    },
    {
      name: 'relative use href',
      diagSvg: '<svg viewBox="0 0 64 64"><use href="other.svg#icon"/></svg>',
      tokenSvg: '<svg class="brand-logo" viewBox="0 0 64 64"><use href="other.svg#icon"/></svg>',
    },
    {
      name: 'relative xlink use href',
      diagSvg: '<svg viewBox="0 0 64 64"><use xlink:href="other.svg#icon"/></svg>',
      tokenSvg: '<svg class="brand-logo" viewBox="0 0 64 64"><use xlink:href="other.svg#icon"/></svg>',
    },
    {
      name: 'local use reference outside whitelist',
      diagSvg: '<svg viewBox="0 0 64 64"><use href="#local-icon"/></svg>',
      tokenSvg: '<svg class="brand-logo" viewBox="0 0 64 64"><use href="#local-icon"/></svg>',
    },
  ];

  for (const item of cases) {
    const pluginsDir = makeTempPluginsDir(t);
    writeFixtureFile(
      path.join(pluginsDir, 'chuanban-diag', 'sidecars', 'diag_server', 'ui', 'logo.svg'),
      item.diagSvg,
    );
    writeFixtureFile(
      path.join(
        pluginsDir,
        'chuanban-token-analytics',
        'sidecars',
        'token_analytics',
        'index.html',
      ),
      `<!doctype html><html><body>${item.tokenSvg}</body></html>`,
    );
    const { base } = await startServer(t, { withKey: false, pluginsDir });

    const diagResponse = await fetch(`${base}/logo-diag.svg`);
    assert.equal(diagResponse.status, 200, item.name);
    assert.match(diagResponse.headers.get('content-type'), /image\/svg\+xml/);
    assert.equal(await diagResponse.text(), BUNDLED_LOGO_DIAG_SVG, item.name);

    const tokenResponse = await fetch(`${base}/logo-token.svg`);
    assert.equal(tokenResponse.status, 200, item.name);
    assert.match(tokenResponse.headers.get('content-type'), /image\/svg\+xml/);
    assert.equal(await tokenResponse.text(), BUNDLED_LOGO_TOKEN_SVG, item.name);
  }
});

test('inline brand-logo extraction requires the exact brand-logo class token', async (t) => {
  const pluginsDir = makeTempPluginsDir(t);
  const tokenIndexPath = path.join(
    pluginsDir,
    'chuanban-token-analytics',
    'sidecars',
    'token_analytics',
    'index.html',
  );
  const altOnlyHtml =
    '<!doctype html><html><body><svg class="brand-logo-alt" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#ff00aa"/></svg></body></html>';
  writeFixtureFile(tokenIndexPath, altOnlyHtml);

  const { base } = await startServer(t, { withKey: false, pluginsDir });

  const altResponse = await fetch(`${base}/logo-token.svg`);
  assert.equal(altResponse.status, 200);
  assert.equal(await altResponse.text(), BUNDLED_LOGO_TOKEN_SVG);

  // A real brand-logo token alongside a lookalike class must win.
  const mixedHtml =
    '<!doctype html><html><body><svg class="brand-logo-alt" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#ff00aa"/></svg><span><svg class="icon brand-logo" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#00ffaa"/></svg></span></body></html>';
  writeFixtureFile(tokenIndexPath, mixedHtml);
  const exactResponse = await fetch(`${base}/logo-token.svg`);
  assert.equal(exactResponse.status, 200);
  const exactSvg = await exactResponse.text();
  assert.ok(exactSvg.includes('fill="#00ffaa"'));
  assert.equal(exactSvg.includes('#ff00aa'), false);
  assert.match(exactSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64" aria-hidden="true" class="icon brand-logo">/);
});

test('icon cache keeps deterministic fallback fresh and never caches transient read failures', async (t) => {
  const pluginsDir = makeTempPluginsDir(t);
  const tokenIndexPath = path.join(
    pluginsDir,
    'chuanban-token-analytics',
    'sidecars',
    'token_analytics',
    'index.html',
  );
  const diagLogoPath = path.join(
    pluginsDir,
    'chuanban-diag',
    'sidecars',
    'diag_server',
    'ui',
    'logo.svg',
  );
  writeFixtureFile(
    tokenIndexPath,
    '<!doctype html><html><body><svg class="brand-logo" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#00ffaa"/></svg></body></html>',
  );
  const diagV1 =
    '<svg viewBox="0 0 64 64"><circle cx="20" cy="20" r="10" fill="#112233"/></svg>';
  writeFixtureFile(diagLogoPath, diagV1);

  const { base } = await startServer(t, { withKey: false, pluginsDir });

  const v1Response = await fetch(`${base}/logo-diag.svg`);
  assert.equal(v1Response.status, 200);
  const v1Svg = await v1Response.text();
  assert.ok(v1Svg.includes('fill="#112233"'));
  assert.notEqual(v1Svg, BUNDLED_LOGO_DIAG_SVG);

  // Replace the upstream file and simulate a transient read failure on the next request.
  const diagV2 =
    '<svg viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" fill="#445566"/></svg>';
  writeFixtureFile(diagLogoPath, diagV2);
  const originalReadFileSync = fs.readFileSync;
  const resolvedDiagLogoPath = path.resolve(diagLogoPath);
  let transientFailureArmed = true;
  fs.readFileSync = function patchedReadFileSync(target, ...args) {
    if (
      transientFailureArmed &&
      typeof target === 'string' &&
      path.resolve(target) === resolvedDiagLogoPath
    ) {
      transientFailureArmed = false;
      const error = new Error('simulated transient plugin update read failure');
      error.code = 'EBUSY';
      throw error;
    }
    return originalReadFileSync.call(this, target, ...args);
  };
  t.after(() => {
    fs.readFileSync = originalReadFileSync;
  });
  try {
    const duringFailure = await fetch(`${base}/logo-diag.svg`);
    assert.equal(duringFailure.status, 200);
    assert.equal(await duringFailure.text(), BUNDLED_LOGO_DIAG_SVG);
  } finally {
    fs.readFileSync = originalReadFileSync;
  }

  // The failed read must not be cached as permanent svg: null; the next request retries cleanly.
  const retriedResponse = await fetch(`${base}/logo-diag.svg`);
  assert.equal(retriedResponse.status, 200);
  const retriedSvg = await retriedResponse.text();
  assert.ok(retriedSvg.includes('fill="#445566"'));
  assert.notEqual(retriedSvg, BUNDLED_LOGO_DIAG_SVG);

  // Deterministic sanitizer/class rejection is cached while unchanged, then refreshes on edit.
  const altHtml =
    '<!doctype html><html><body><svg class="brand-logo-alt" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#ff00aa"/></svg></body></html>';
  writeFixtureFile(tokenIndexPath, altHtml);
  assert.equal(await (await fetch(`${base}/logo-token.svg`)).text(), BUNDLED_LOGO_TOKEN_SVG);
  assert.equal(await (await fetch(`${base}/logo-token.svg`)).text(), BUNDLED_LOGO_TOKEN_SVG);
  writeFixtureFile(
    tokenIndexPath,
    '<!doctype html><html><body><svg class="brand-logo" viewBox="0 0 64 64"><path d="M8 8h48v48H8z" fill="#00ffaa"/></svg></body></html>',
  );
  const refreshedTokenSvg = await (await fetch(`${base}/logo-token.svg`)).text();
  assert.ok(refreshedTokenSvg.includes('fill="#00ffaa"'));
  assert.notEqual(refreshedTokenSvg, BUNDLED_LOGO_TOKEN_SVG);
});

test('missing third-party plugins fall back cleanly to bundled icons', async (t) => {
  const pluginsDir = makeTempPluginsDir(t);
  const { base } = await startServer(t, { withKey: false, pluginsDir });

  const diagResponse = await fetch(`${base}/logo-diag.svg`);
  assert.equal(diagResponse.status, 200);
  assert.match(diagResponse.headers.get('content-type'), /image\/svg\+xml/);
  assert.equal(await diagResponse.text(), BUNDLED_LOGO_DIAG_SVG);

  const tokenResponse = await fetch(`${base}/logo-token.svg`);
  assert.equal(tokenResponse.status, 200);
  assert.match(tokenResponse.headers.get('content-type'), /image\/svg\+xml/);
  assert.equal(await tokenResponse.text(), BUNDLED_LOGO_TOKEN_SVG);
});
