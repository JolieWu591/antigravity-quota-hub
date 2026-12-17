import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { createQuotaServer, startQuotaSidecar } from '../sidecar/server.mjs';

const NOW = Date.parse('2026-07-01T08:00:00.000Z');
const HOUR = 3600 * 1000;
const FAKE_KEY = 'sk-test-not-a-real-key';

function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * Start a fresh server on an ephemeral port with isolated data/codex dirs.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ withKey?: boolean, cacheTtlMs?: number }} [options]
 */
async function startServer(
  t,
  { withKey = true, cacheTtlMs = 30000, pricingFetchImpl, execImpl: customExecImpl, openCodeDbPath: customDbPath } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-server-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });

  const secretPath = path.join(dataDir, 'secrets.local.json');
  if (withKey) {
    fs.writeFileSync(secretPath, JSON.stringify({ opencodeGoApiKey: FAKE_KEY }), 'utf8');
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
        plan_type: 'plus',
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

test('ignored-records routes persist, filter diag + tokens, restore, and reject invalid ids', async (t) => {
  const { base, codexDir, dataDir } = await startServer(t, { withKey: false });
  fs.appendFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
    [
      JSON.stringify({
        timestamp: iso(NOW - 1000),
        type: 'session_meta',
        payload: { id: 'srv-ign', cwd: 'C:\\repo\\ignored' },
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

  const empty = await (await fetch(`${base}/api/hub/ignored-records`)).json();
  assert.deepEqual(empty, { ok: true, records: [] });

  const createdRes = await fetch(`${base}/api/hub/ignored-records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'srv-ign:0',
      model: 'gpt-6.3-astra',
      platform: 'GPT',
      note: 'skip me',
    }),
  });
  assert.equal(createdRes.status, 200);
  const created = await createdRes.json();
  assert.equal(created.ok, true);
  assert.equal(created.records.length, 1);
  assert.equal(created.records[0].id, 'srv-ign:0');
  assert.equal(fs.existsSync(path.join(dataDir, 'ignored-records.json')), true);

  const listed = await (await fetch(`${base}/api/hub/ignored-records`)).json();
  assert.equal(listed.records.length, 1);

  const diagIgnored = await (await fetch(`${base}/api/hub/diag?scope=gpt&range=1h`)).json();
  assert.equal(diagIgnored.summary.totalCalls, 0);
  assert.equal(diagIgnored.items.length, 0);
  assert.equal(diagIgnored.ignoredRecords.length, 1);
  assert.equal(diagIgnored.ignoredRecords[0].id, 'srv-ign:0');

  const tokensIgnored = await (await fetch(`${base}/api/hub/tokens?scope=gpt&range=all`)).json();
  assert.equal(tokensIgnored.ok, true);
  assert.equal(tokensIgnored.summary.kpi.totalTokens, 0);

  const restoreRes = await fetch(`${base}/api/hub/ignored-records/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'srv-ign:0' }),
  });
  assert.equal(restoreRes.status, 200);
  const restored = await restoreRes.json();
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.records, []);

  const diagRestored = await (await fetch(`${base}/api/hub/diag?scope=gpt&range=1h`)).json();
  assert.equal(diagRestored.summary.totalCalls, 1);
  assert.equal(diagRestored.items[0].reqId, 'srv-ign:0');

  const tokensRestored = await (await fetch(`${base}/api/hub/tokens?scope=gpt&range=all`)).json();
  assert.equal(tokensRestored.summary.kpi.totalTokens, 1100);

  const badRes = await fetch(`${base}/api/hub/ignored-records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: '' }),
  });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error, 'invalid_record_id');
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
  assert.ok(fs.existsSync(path.join(dataDir, 'pricing-registry-cache.json')));
  const model = body.allModels.find((m) => m.canonicalId === 'gpt-6.3-astra');
  assert.ok(model);
  assert.equal(model.in, 9);
  assert.equal(model.out, 45);
});

test('SDK SidecarApp handler registers pricing and ignored-records routes', async (t) => {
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
  });
  t.after(async () => {
    await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { apis } = handle.sidecarApp;
  assert.equal(typeof apis.get('GET /api/hub/pricing'), 'function');
  assert.equal(typeof apis.get('GET /api/hub/ignored-records'), 'function');
  assert.equal(typeof apis.get('POST /api/hub/ignored-records'), 'function');
  assert.equal(typeof apis.get('POST /api/hub/ignored-records/restore'), 'function');

  const pricing = await apis.get('GET /api/hub/pricing')({});
  assert.equal(pricing.ok, true);
  assert.ok(Array.isArray(pricing.allModels));
  assert.ok(pricing.fx && Number.isFinite(pricing.fx.rate));

  const ignored = await apis.get('POST /api/hub/ignored-records')({ id: 'sdk-rec-1', model: 'gpt-6.3-astra' });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.records.length, 1);
  const listed = await apis.get('GET /api/hub/ignored-records')();
  assert.equal(listed.records.length, 1);
  const restored = await apis.get('POST /api/hub/ignored-records/restore')({ id: 'sdk-rec-1' });
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.records, []);

  const bad = await apis.get('POST /api/hub/ignored-records')({});
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).error, 'invalid_record_id');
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
  assert.equal(diag.items[0].model, 'gpt-6.3-astra');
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

test('corrupt ignored-records.json is rejected with 500 and never overwritten via HTTP', async (t) => {
  const { base, dataDir } = await startServer(t, { withKey: false });
  const filePath = path.join(dataDir, 'ignored-records.json');
  const corruptRaw = '{ definitely corrupt';
  fs.writeFileSync(filePath, corruptRaw, 'utf8');
  const listed = await (await fetch(`${base}/api/hub/ignored-records`)).json();
  assert.deepEqual(listed, { ok: true, records: [] });

  const res = await fetch(`${base}/api/hub/ignored-records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'new-rec', model: 'gpt-6.3-astra' }),
  });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'ignored_records_corrupt');
  assert.equal(fs.readFileSync(filePath, 'utf8'), corruptRaw);

  const restoreRes = await fetch(`${base}/api/hub/ignored-records/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'new-rec' }),
  });
  assert.equal(restoreRes.status, 500);
  assert.equal(fs.readFileSync(filePath, 'utf8'), corruptRaw);
});

test('stale in-flight tokens query does not overwrite cache after an ignore mutation', async (t) => {
  let release = null;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  let execCount = 0;
  const execImpl = () => {
    execCount += 1;
    if (execCount === 1) {
      markStarted();
      return new Promise((resolve) => {
        release = () => resolve(JSON.stringify({ models: [] }));
      });
    }
    return JSON.stringify({ models: [] });
  };
  const missingDbPath = path.join(os.tmpdir(), `eqb-missing-opc-${process.pid}-${Date.now()}.db`);
  const { base, codexDir } = await startServer(t, {
    withKey: false,
    execImpl,
    openCodeDbPath: missingDbPath,
  });
  t.after(() => {
    try {
      fs.rmSync(missingDbPath, { force: true });
    } catch {}
  });
  fs.appendFileSync(
    path.join(codexDir, 'sessions', 'session.jsonl'),
    [
      JSON.stringify({
        timestamp: iso(NOW - 1000),
        type: 'session_meta',
        payload: { id: 'inflight-sess', cwd: 'C:\\repo\\inflight' },
      }),
      JSON.stringify({
        timestamp: iso(NOW - 500),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const diag = await (await fetch(`${base}/api/hub/diag?scope=gpt&range=all&rangePreset=all`)).json();
  const reqId = diag.items[0].reqId;
  assert.ok(reqId);

  const firstPromise = fetch(`${base}/api/hub/tokens?scope=all&range=all`).then((r) => r.json());
  await started;
  const ignoreRes = await fetch(`${base}/api/hub/ignored-records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: reqId, model: 'gpt-6.3-astra', platform: 'GPT' }),
  });
  assert.equal(ignoreRes.status, 200);
  release();
  await firstPromise;

  const second = await (await fetch(`${base}/api/hub/tokens?scope=all&range=all`)).json();
  assert.equal(
    second.summary.platforms.gpt.totalTokens,
    0,
    'second query must not reuse stale in-flight cache for the ignored GPT record',
  );
});
