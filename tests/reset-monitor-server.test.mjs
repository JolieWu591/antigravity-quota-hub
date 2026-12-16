import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createQuotaServer, startQuotaSidecar } from '../sidecar/server.mjs';

const NOW = Date.parse('2026-07-10T08:00:00.000Z');
const MINUTE = 60 * 1000;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const FAKE_KEY = 'sk-test-secret-reset-monitor-do-not-leak';

function iso(ms) {
  return new Date(ms).toISOString();
}

function writeCodexSession(codexDir, { observedMs, used5h, resets5hMs, used7d = 30, resets7dMs = NOW + 5 * DAY }) {
  const sessionsDir = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const filePath = path.join(sessionsDir, 'session-active.jsonl');
  const line = JSON.stringify({
    timestamp: iso(observedMs),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      plan_type: 'plus',
      rate_limits: {
        primary: { used_percent: used5h, resets_at: Math.floor(resets5hMs / 1000) },
        secondary: { used_percent: used7d, resets_at: Math.floor(resets7dMs / 1000) },
      },
    },
  });
  fs.writeFileSync(filePath, `${line}\n`, 'utf8');
}

function createServerFixture(t, { mode = 'live', nowMs = NOW } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-rm-srv-'));
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'secrets.local.json'),
    JSON.stringify({ opencodeGoApiKey: FAKE_KEY }),
    'utf8',
  );

  let currentNowMs = nowMs;
  let feedMode = mode;
  const resetFeedCalls = [];
  const opcCalls = [];

  writeCodexSession(codexDir, {
    observedMs: currentNowMs,
    used5h: 65,
    resets5hMs: currentNowMs + 2 * HOUR,
  });

  const aihotCodexPayload = {
    schemaVersion: 1,
    timezone: 'Asia/Shanghai',
    today: '2026-07-10',
    checkedAt: iso(currentNowMs),
    historyFrom: '2026-04-12',
    count: 4,
    events: [
      {
        id: 'pending-900',
        type: 'direct_reset',
        label: '全员重置',
        displayLabel: '额度重置',
        status: 'announced',
        presentation: {
          status: 'announced',
          scopeKnown: true,
          scopeLabel: 'Pro / Plus',
          kindExplicit: true,
          timeInferred: false,
          audienceZh: '所有付费用户',
          productsZh: 'Codex',
        },
        estimate: null,
        title: '今晚即将执行临时重置',
        scope: '所有付费用户',
        createdAt: iso(currentNowMs - HOUR),
        updatedAt: iso(currentNowMs - HOUR),
        confirmedAt: null,
        occurredOn: '2026-07-10',
        confirmationBasis: 'source_post',
        schedule: { labelZh: '今晚 20:00' },
        posts: [
          {
            id: '900',
            author: 'thsottiaux',
            publishedAt: iso(currentNowMs - HOUR),
            stage: '预告',
            text: '今晚将执行临时重置。',
            originalText: 'Reset tonight around 20:00',
            fullText: '今晚将执行临时重置。',
            fullOriginalText: 'Reset tonight around 20:00',
            url: 'https://x.com/thsottiaux/status/900',
          },
        ],
        url: 'https://aihot.news/codex-reset',
      },
      {
        id: '1001',
        type: 'direct_reset',
        label: '全员重置',
        displayLabel: '额度重置',
        status: 'confirmed',
        presentation: { status: 'confirmed', scopeKnown: true, audienceZh: '所有用户' },
        title: '官方确认完成一次临时重置',
        scope: '所有用户',
        createdAt: iso(currentNowMs - 2 * DAY),
        updatedAt: iso(currentNowMs - 2 * DAY),
        confirmedAt: iso(currentNowMs - 2 * DAY),
        posts: [
          {
            id: '1001',
            author: 'thsottiaux',
            publishedAt: iso(currentNowMs - 2 * DAY),
            stage: '确认完成',
            text: '已确认完成。',
            originalText: 'Reset landed cleanly',
            fullText: '已确认完成。',
            fullOriginalText: 'Reset landed cleanly',
            url: 'https://x.com/thsottiaux/status/1001',
          },
        ],
      },
      {
        id: '1002',
        type: 'direct_reset',
        label: '全员重置',
        displayLabel: '额度重置',
        status: 'confirmed',
        title: '更早的临时重置',
        createdAt: iso(currentNowMs - 12 * DAY),
        confirmedAt: iso(currentNowMs - 12 * DAY),
        posts: [],
      },
      {
        id: '1003',
        type: 'reset_credit',
        label: '增发重置卡',
        displayLabel: '发重置卡',
        status: 'confirmed',
        title: '官方增发个人重置卡',
        createdAt: iso(currentNowMs - 20 * DAY),
        confirmedAt: iso(currentNowMs - 20 * DAY),
        posts: [],
      },
    ],
    activities: [
      {
        id: 'act-900',
        author: 'thsottiaux',
        publishedAt: iso(currentNowMs - HOUR),
        text: 'Tonight reset notice',
        url: 'https://x.com/thsottiaux/status/900',
      },
    ],
    monitor: {
      status: 'healthy',
      lastVerifiedAt: iso(currentNowMs),
      sources: ['https://aihot.news/codex-reset'],
    },
    outage: { active: false },
  };

  const aihotAgyPayload = {
    schemaVersion: 1,
    timezone: 'Asia/Shanghai',
    today: '2026-07-10',
    checkedAt: iso(currentNowMs),
    historyFrom: '2026-04-12',
    count: 1,
    events: [
      {
        id: 'agy-1',
        type: 'direct_reset',
        label: '全员重置',
        displayLabel: '额度重置',
        status: 'confirmed',
        title: 'Antigravity 全员 Gemini 额度重置',
        scope: '所有人 · Gemini',
        createdAt: iso(currentNowMs - 4 * DAY),
        updatedAt: iso(currentNowMs - 4 * DAY),
        confirmedAt: iso(currentNowMs - 4 * DAY),
        posts: [
          {
            id: 'ag-post-1',
            author: '_mohansolo',
            publishedAt: iso(currentNowMs - 4 * DAY),
            stage: '确认完成',
            text: '为所有人重置 Gemini 额度！',
            originalText: 'Resetting Gemini quotas for everyone!',
            url: 'https://x.com/_mohansolo/status/1',
          },
        ],
      },
    ],
    activities: [
      {
        id: 'ag-act-1',
        author: '_mohansolo',
        publishedAt: iso(currentNowMs - 4 * DAY),
        text: 'Antigravity update',
        url: 'https://x.com/_mohansolo/status/1',
      },
    ],
    monitor: { status: 'healthy', lastVerifiedAt: iso(currentNowMs) },
    outage: { active: false },
  };

  async function fetchImpl(url) {
    if (url.includes('opencode.ai')) {
      opcCalls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: {
            rolling: { status: 'ok', percent: 25, resetsAt: iso(currentNowMs + 5 * HOUR) },
            weekly: { status: 'ok', percent: 40, resetsAt: iso(currentNowMs + 7 * DAY) },
            monthly: { status: 'ok', percent: 10, resetsAt: iso(currentNowMs + 30 * DAY) },
          },
        }),
      };
    }

    resetFeedCalls.push(url);
    if (feedMode === 'fail') {
      throw new Error('offline_no_proxy');
    }
    if (url.includes('aihot.news/api/v1/codex-resets')) {
      return {
        ok: true,
        status: 200,
        json: async () => aihotCodexPayload,
        headers: { get: (h) => (String(h).toLowerCase() === 'etag' ? '"codex-etag-1"' : null) },
      };
    }
    if (url.includes('aihot.news/api/v1/antigravity-resets')) {
      return {
        ok: true,
        status: 200,
        json: async () => aihotAgyPayload,
        headers: { get: (h) => (String(h).toLowerCase() === 'etag' ? '"agy-etag-1"' : null) },
      };
    }
    throw new Error(`unexpected_url:${url}`);
  }

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    dataDir,
    codexDir,
    fetchImpl,
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 100, activeTokens: 80 }),
    nowFn: () => currentNowMs,
    setNowMs: (next) => {
      currentNowMs = next;
    },
    setFeedMode: (next) => {
      feedMode = next;
    },
    resetFeedCalls,
    opcCalls,
  };
}

function createFakeSidecarSdk() {
  let lastInstance = null;
  class FakeResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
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
      this.apis.set(`${String(method || 'GET').toUpperCase()} ${route}`, handler);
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

test('GET /api/reset-monitor fetches AIHOT dual-platform feeds, returns 90d KPIs + GMT+8 calendar, caches TTL, and honors refresh', async (t) => {
  const fixture = createServerFixture(t);
  const server = createQuotaServer({
    port: 0,
    ...fixture,
    resetMonitorTtlMs: 60_000,
    resetMonitorTimeoutMs: 500,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/reset-monitor`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes(FAKE_KEY), false);

  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.platform, 'codex');
  assert.equal(body.sync.feedStatus, 'aihot_live');
  assert.equal(body.sync.offlineFallback, false);
  assert.deepEqual(body.sync.activeSources, ['aihot.news']);
  assert.equal(body.banner.mode, 'announced');
  assert.equal(body.banner.event.id, 'pending-900');

  assert.equal(body.stats.officialResetCount90d, 3);
  assert.equal(body.stats.officialCardDropCount90d, 1);
  assert.equal(body.stats.lastReset.id, '1001');
  assert.equal(body.calendar.monthKey, '2026-07');
  assert.equal(fixture.resetFeedCalls.length, 1);

  // Month navigation hits TTL cache
  const juneRes = await fetch(`${base}/api/reset-monitor?month=2026-06`);
  assert.equal(juneRes.status, 200);
  const june = await juneRes.json();
  assert.equal(june.calendar.monthKey, '2026-06');
  assert.equal(fixture.resetFeedCalls.length, 1);

  // Explicit POST refresh bypasses TTL
  const refreshRes = await fetch(`${base}/api/reset-monitor/refresh?month=2026-06`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codex' }),
  });
  assert.equal(refreshRes.status, 200);
  const refreshed = await refreshRes.json();
  assert.equal(refreshed.calendar.monthKey, '2026-06');
  assert.equal(fixture.resetFeedCalls.length, 2);

  // Antigravity platform works independently on the same endpoint & includes bankedResetsCount
  const agyRes = await fetch(`${base}/api/reset-monitor?platform=antigravity`);
  assert.equal(agyRes.status, 200);
  const agyBody = await agyRes.json();
  assert.equal(agyBody.ok, true);
  assert.equal(agyBody.platform, 'antigravity');
  assert.equal(agyBody.sync.feedStatus, 'aihot_live');
  assert.equal(agyBody.stats.officialResetCount90d, 1);
  assert.equal(typeof agyBody.bankedResetsCount, 'number');
  assert.equal(fixture.resetFeedCalls.length, 3);
});

test('GET /api/reset-monitor falls back silently to offline cache without 500 when AIHOT is unreachable', async (t) => {
  const fixture = createServerFixture(t, { mode: 'live' });
  const server = createQuotaServer({
    port: 0,
    ...fixture,
    resetMonitorTtlMs: 60_000,
    resetMonitorTimeoutMs: 500,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const live = await (await fetch(`${base}/api/reset-monitor`)).json();
  assert.equal(live.sync.feedStatus, 'aihot_live');
  assert.equal(live.events.length, 4);

  // Now turn off proxy / go offline and force refresh -> must still return 200 with persisted cache
  fixture.setFeedMode('fail');
  fixture.setNowMs(NOW + HOUR);
  const offline = await (await fetch(`${base}/api/reset-monitor/refresh`, { method: 'POST' })).json();
  assert.equal(offline.ok, true);
  assert.equal(offline.sync.feedStatus, 'offline_cache');
  assert.equal(offline.sync.stale, true);
  assert.equal(offline.sync.offlineFallback, true);
  assert.equal(offline.sync.lastSyncedAt, iso(NOW));
  assert.equal(offline.events.length, 4);
});

test('local Codex early-reset detection triggers via /api/quota and supports dismiss/restore across HTTP and SidecarApp', async (t) => {
  const fixture = createServerFixture(t, { mode: 'fail' });
  const fakeSdk = createFakeSidecarSdk();
  const sidecarHandle = await startQuotaSidecar({
    port: 0,
    ...fixture,
    resetMonitorTtlMs: 60_000,
    resetMonitorTimeoutMs: 500,
    sidecarSdk: fakeSdk,
  });
  t.after(() => sidecarHandle.close());

  const base = `http://127.0.0.1:${sidecarHandle.port}`;
  const app = fakeSdk.getLastInstance();

  // 1. Initial /api/quota establishes baseline (65% used, 2h until resets_at); no remote monitor fetch triggered
  const q1 = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(q1.gpt.rem5h, 35);
  assert.equal(fixture.resetFeedCalls.length, 0);

  // 2. Write drop < 20% and non-zero (65% -> 55%) -> must NOT trigger
  fixture.setNowMs(NOW + 5 * MINUTE);
  writeCodexSession(fixture.codexDir, {
    observedMs: NOW + 5 * MINUTE,
    used5h: 55,
    resets5hMs: NOW + 2 * HOUR,
  });
  await fetch(`${base}/api/quota?force=1`);

  // 3. Write drop within <= 30m of resets_at (resets_at - observed = 20m) -> must NOT trigger
  fixture.setNowMs(NOW + 100 * MINUTE);
  writeCodexSession(fixture.codexDir, {
    observedMs: NOW + 100 * MINUTE,
    used5h: 10,
    resets5hMs: NOW + 2 * HOUR,
  });
  await fetch(`${base}/api/quota?force=1`);
  let monitor = await (await fetch(`${base}/api/reset-monitor`)).json();
  assert.equal(monitor.localEvents.length, 0);

  // 4. Establish new baseline with > 30m left, then drop to 0 (12% -> 0% with 90m left) -> triggers local_verified_reset
  fixture.setNowMs(NOW + 3 * HOUR);
  writeCodexSession(fixture.codexDir, {
    observedMs: NOW + 3 * HOUR,
    used5h: 12,
    resets5hMs: NOW + 5 * HOUR,
  });
  await fetch(`${base}/api/quota?force=1`);

  fixture.setNowMs(NOW + 3 * HOUR + 30 * MINUTE);
  writeCodexSession(fixture.codexDir, {
    observedMs: NOW + 3 * HOUR + 30 * MINUTE,
    used5h: 0,
    resets5hMs: NOW + 5 * HOUR,
  });
  await fetch(`${base}/api/quota?force=1`);

  monitor = await (await fetch(`${base}/api/reset-monitor`)).json();
  assert.equal(monitor.localEvents.length, 1);
  const localEvent = monitor.localEvents[0];
  assert.equal(localEvent.kind, 'local_verified_reset');
  assert.equal(localEvent.dismissed, false);

  const dayBefore = monitor.calendar.days.find((d) => d.dateKey === localEvent.dateKey);
  assert.equal(dayBefore.badges.some((b) => b.kind === 'local_verified'), true);
  assert.equal(dayBefore.events.some((e) => e.id === localEvent.id), true);

  // 5. Dismiss via REST PATCH /api/reset-monitor/local-events/:id
  const dismissRes = await fetch(`${base}/api/reset-monitor/local-events/${encodeURIComponent(localEvent.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dismissed: true }),
  });
  assert.equal(dismissRes.status, 200);
  const dismissedBody = await dismissRes.json();
  assert.equal(dismissedBody.event.dismissed, true);

  const afterDismiss = await (await fetch(`${base}/api/reset-monitor`)).json();
  const dayAfter = afterDismiss.calendar.days.find((d) => d.dateKey === localEvent.dateKey);
  assert.equal(dayAfter.badges.some((b) => b.kind === 'local_verified'), false);
  assert.equal(dayAfter.events.some((e) => e.id === localEvent.id), false);
  assert.equal(dayAfter.dismissedEvents.some((e) => e.id === localEvent.id), true);

  // 6. Restore via SidecarApp static-path PATCH /api/reset-monitor/local-events
  const sdkRestore = await app.apis.get('PATCH /api/reset-monitor/local-events')({
    id: localEvent.id,
    dismissed: false,
  });
  assert.equal(sdkRestore.ok, true);
  assert.equal(sdkRestore.event.dismissed, false);

  const afterRestore = await app.apis.get('GET /api/reset-monitor')({ platform: 'codex' });
  const dayRestored = afterRestore.calendar.days.find((d) => d.dateKey === localEvent.dateKey);
  assert.equal(dayRestored.badges.some((b) => b.kind === 'local_verified'), true);

  // 7. Validation errors return 400 / 404 JSON
  const badBody = await fetch(`${base}/api/reset-monitor/local-events/${encodeURIComponent(localEvent.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dismissed: 'invalid' }),
  });
  assert.equal(badBody.status, 400);

  const notFound = await fetch(`${base}/api/reset-monitor/local-events/local:missing`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dismissed: true }),
  });
  assert.equal(notFound.status, 404);
});

test('static-path reset-cards CRUD shares the exact store across HTTP and SidecarApp', async (t) => {
  const fixture = createServerFixture(t, { mode: 'fail' });
  const fakeSdk = createFakeSidecarSdk();
  const sidecarHandle = await startQuotaSidecar({
    port: 0,
    ...fixture,
    sidecarSdk: fakeSdk,
  });
  t.after(() => sidecarHandle.close());

  const base = `http://127.0.0.1:${sidecarHandle.port}`;
  const app = fakeSdk.getLastInstance();

  const created = await app.apis.get('POST /api/reset-cards')({
    type: 'full_reset',
    label: 'Handbar Card',
    expiresAt: iso(NOW + 20 * HOUR),
    note: 'initial',
  });
  assert.equal(created.ok, true);
  const cardId = created.card.id;

  // Edit via static-path PATCH /api/reset-cards on HTTP
  const httpEdit = await fetch(`${base}/api/reset-cards`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: cardId,
      type: 'window_5h',
      label: 'Edited Handbar Card',
      status: 'used',
      note: 'updated',
    }),
  });
  assert.equal(httpEdit.status, 200);
  const edited = await httpEdit.json();
  assert.equal(edited.card.type, 'window_5h');
  assert.equal(edited.card.label, 'Edited Handbar Card');
  assert.equal(edited.card.status, 'used');

  // Delete via static-path POST /api/reset-cards/delete on SidecarApp
  const sdkDelete = await app.apis.get('POST /api/reset-cards/delete')({ id: cardId });
  assert.equal(sdkDelete.ok, true);
  assert.deepEqual(sdkDelete.cards, []);

  // Verify HTTP /api/reset-cards matches
  const httpList = await (await fetch(`${base}/api/reset-cards`)).json();
  assert.deepEqual(httpList.cards, []);
});

test('Quota Hub UI HTML, JS, and CSS provide Reset Monitor banner, compact handbar, KPI cards, calendar, and drawer', async (t) => {
  const fixture = createServerFixture(t, { mode: 'fail' });
  const server = createQuotaServer({ port: 0, ...fixture });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const html = await (await fetch(`${base}/global`)).text();
  const js = await (await fetch(`${base}/hub.js`)).text();
  const css = await (await fetch(`${base}/hub.css`)).text();

  for (const id of [
    'qh-rm-banner',
    'qh-rm-hero-post',
    'qh-rm-refresh',
    'qh-rm-handbar',
    'qh-rm-kpis',
    'qh-rm-calendar',
    'qh-rm-jump-latest',
    'qh-rm-detail',
    'qh-rm-drawer',
  ]) {
    assert.ok(html.includes(id), `expected index.html to include ${id}`);
  }

  for (const token of [
    '/api/reset-monitor',
    '/api/reset-monitor/refresh',
    '/api/reset-monitor/local-events',
    '/api/reset-cards/delete',
    '离线缓存',
    '标为误报',
    '个人重置卡',
    '本机实测提前到账',
    'antigravity-reset',
    'qh-rm-error',
  ]) {
    assert.ok(js.includes(token), `expected hub.js to include ${token}`);
  }

  for (const cls of [
    '.qh-handbar-warn',
    '.qh-handbar-crit',
    '.qh-rm-kpi-strip',
    '.qh-rm-hero--split',
    '.qh-rm-cal-grid',
    '.qh-rm-drawer',
    '.qh-rm-error-banner',
  ]) {
    assert.ok(css.includes(cls), `expected hub.css to include ${cls}`);
  }
});

test('review regressions: /api/quota survives un-writable monitor path, restart recovers offline cache, and SidecarApp validates refresh body', async (t) => {
  const fixture = createServerFixture(t, { mode: 'live' });
  const server1 = createQuotaServer({
    port: 0,
    ...fixture,
    resetMonitorTtlMs: 60_000,
    resetMonitorTimeoutMs: 500,
  });
  await new Promise((resolve, reject) => {
    server1.once('error', reject);
    server1.listen(0, '127.0.0.1', resolve);
  });
  const base1 = `http://127.0.0.1:${server1.address().port}`;
  const live = await (await fetch(`${base1}/api/reset-monitor`)).json();
  assert.equal(live.sync.feedStatus, 'aihot_live');
  await new Promise((resolve) => server1.close(resolve));

  // Restart with offline mode on same dataDir -> recovers persisted snapshot
  fixture.setFeedMode('fail');
  fixture.setNowMs(NOW + 2 * HOUR);
  const fakeSdk = createFakeSidecarSdk();
  const handle2 = await startQuotaSidecar({
    port: 0,
    ...fixture,
    resetMonitorTtlMs: 60_000,
    resetMonitorTimeoutMs: 500,
    sidecarSdk: fakeSdk,
  });
  t.after(() => handle2.close());

  const base2 = `http://127.0.0.1:${handle2.port}`;
  const recovered = await (await fetch(`${base2}/api/reset-monitor`)).json();
  assert.equal(recovered.sync.feedStatus, 'offline_cache');
  assert.equal(recovered.sync.offlineFallback, true);
  assert.equal(recovered.sync.lastSyncedAt, iso(NOW));
  assert.equal(recovered.events.length, live.events.length);

  // SidecarApp refresh rejects non-object body with 400
  const app = fakeSdk.getLastInstance();
  const badSdkRefresh = await app.apis.get('POST /api/reset-monitor/refresh')(['bad']);
  assert.equal(badSdkRefresh.status, 400);

  // Un-writable reset-monitor.json path (occupied by a directory) must not break /api/quota
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-rm-readonly-'));
  t.after(() => fs.rmSync(badRoot, { recursive: true, force: true }));
  const badDataDir = path.join(badRoot, 'data');
  fs.mkdirSync(path.join(badDataDir, 'reset-monitor.json'), { recursive: true });
  const badServer = createQuotaServer({
    port: 0,
    dataDir: badDataDir,
    codexDir: fixture.codexDir,
    fetchImpl: fixture.fetchImpl,
    execImpl: fixture.execImpl,
    nowFn: fixture.nowFn,
  });
  await new Promise((resolve, reject) => {
    badServer.once('error', reject);
    badServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => badServer.close(resolve)));

  const quotaRes = await fetch(`http://127.0.0.1:${badServer.address().port}/api/quota`);
  assert.equal(quotaRes.status, 200);
  const quotaBody = await quotaRes.json();
  assert.equal(quotaBody.ok, true);
  assert.equal(quotaBody.gpt.ok, true);
});
