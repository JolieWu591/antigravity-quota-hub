import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  buildResetCalendarGrid,
  computeResetStats,
  createResetMonitor,
  normalizeResetPlatform,
  sanitizeSourceText,
  selectUpcomingDirectReset,
  toGmt8DateKey,
  toGmt8MonthKey,
} from '../sidecar/lib/reset-monitor.mjs';

const NOW = Date.parse('2026-12-16T06:00:00.000Z'); // 2026-12-16 14:00 GMT+8
const MINUTE = 60 * 1000;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-reset-monitor-'));

const CODEX_URL = 'https://aihot.news/api/v1/codex-resets';
const AGY_URL = 'https://aihot.news/api/v1/antigravity-resets';

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let sequence = 0;

function monitorPath() {
  sequence += 1;
  return path.join(ROOT, `monitor-${sequence}`, 'reset-monitor.json');
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function jsonResponse(data, { status = 200, etag = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'etag' ? etag : null;
      },
    },
  };
}

function rawPost(overrides = {}) {
  return {
    id: '111',
    author: 'thsottiaux',
    publishedAt: iso(NOW - 10 * DAY),
    stage: '确认完成',
    text: '重置已落地。',
    originalText: 'Reset landed.',
    fullText: 'GPT-6.3 Astra 日快乐。重置已落地。',
    fullOriginalText: 'Happy GPT-6.3 Astra day. Reset landed.',
    context: [],
    url: 'https://x.com/thsottiaux/status/111',
    ...overrides,
  };
}

function rawEvent(overrides = {}) {
  const at = iso(NOW - 10 * DAY);
  return {
    id: 'evt-1',
    type: 'direct_reset',
    label: '全员重置',
    displayLabel: '额度重置',
    status: 'confirmed',
    presentation: {
      status: 'confirmed',
      scopeKnown: false,
      scopeLabel: null,
      kindExplicit: true,
      timeInferred: false,
      audienceZh: null,
      productsZh: null,
    },
    estimate: null,
    title: 'Codex 额度重置已完成',
    scope: '',
    createdAt: at,
    updatedAt: at,
    confirmedAt: at,
    occurredOn: null,
    confirmationBasis: 'source_post',
    schedule: null,
    posts: [],
    url: 'https://aihot.news/codex-reset',
    ...overrides,
  };
}

function aihotPayload({ events = [], activities = [], outage = null } = {}) {
  return {
    schemaVersion: 1,
    timezone: 'Asia/Shanghai',
    today: toGmt8DateKey(NOW),
    checkedAt: iso(NOW),
    historyFrom: '2026-04-15T00:00:00.000+08:00',
    count: events.length,
    events,
    activities,
    monitor: {
      status: 'healthy',
      lastAttemptAt: iso(NOW),
      lastCollectedAt: iso(NOW),
      lastVerifiedAt: iso(NOW),
    },
    outage,
  };
}

function makeAihotFetch({ payloads = {}, etag = null, mode = 'live' } = {}) {
  const calls = [];
  const feed = { mode, payloads: { ...payloads }, etag };

  async function fetchImpl(url, options = {}) {
    calls.push({ url, headers: options.headers || {} });
    if (feed.mode === 'fail') {
      throw new Error('offline');
    }
    const platform = url.includes('antigravity') ? 'antigravity' : 'codex';
    const payload = feed.payloads[platform] ?? aihotPayload({ events: [] });
    const currentEtag = feed.etag;
    if (
      currentEtag &&
      options.headers?.['If-None-Match'] &&
      options.headers['If-None-Match'] === currentEtag
    ) {
      return jsonResponse(null, { status: 304, etag: currentEtag });
    }
    return jsonResponse(payload, { status: 200, etag: currentEtag });
  }

  return { fetchImpl, calls, feed };
}

function codexSnapshot(overrides = {}) {
  return {
    ok: true,
    rem5h: 20,
    reset5hAt: iso(NOW + 3 * HOUR),
    rem7d: 50,
    reset7dAt: iso(NOW + 5 * DAY),
    observedAt: iso(NOW),
    ...overrides,
  };
}

function fakeCalendarEvent(overrides = {}) {
  const eventAt = overrides.eventAt ?? iso(NOW);
  return {
    id: overrides.id ?? 'cal-1',
    badgeKind: 'direct_reset',
    badgeLabel: '额度重置',
    confirmed: true,
    eventAt,
    dateKey: toGmt8DateKey(eventAt),
    dismissed: false,
    ...overrides,
  };
}

test('sanitizeSourceText strips X compose/login footer noise and trailing image markers', () => {
  assert.equal(
    sanitizeSourceText(
      'Hello reset\n\n[1.2K](https://x.com/compose/post/abc) ## Log in or sign up for X\nnoise',
    ),
    'Hello reset',
  );
  assert.equal(
    sanitizeSourceText('Official reset\n## Log in or sign up for X\nmore noise'),
    'Official reset',
  );
  assert.equal(sanitizeSourceText('Hello world ![]()  ![]() '), 'Hello world');
  assert.equal(sanitizeSourceText(42), '');
  assert.equal(sanitizeSourceText(null), '');
  assert.equal(sanitizeSourceText('  keep me  '), 'keep me');
});

test('toGmt8DateKey and toGmt8MonthKey cross the UTC to GMT+8 boundary', () => {
  assert.equal(toGmt8DateKey('2026-06-30T16:30:00.000Z'), '2026-07-01');
  assert.equal(toGmt8MonthKey('2026-06-30T16:30:00.000Z'), '2026-07');
  assert.equal(toGmt8DateKey('2026-06-30T15:59:59.000Z'), '2026-06-30');
  assert.equal(toGmt8MonthKey('2026-06-30T15:59:59.000Z'), '2026-06');
  assert.equal(toGmt8DateKey(new Date('2027-01-01T00:00:00.000Z')), '2027-01-01');
  assert.equal(toGmt8MonthKey(Date.parse('2027-01-01T00:00:00.000Z')), '2027-01');
  assert.equal(toGmt8DateKey('not-a-date'), '');
  assert.equal(toGmt8MonthKey(undefined), '');
});

test('normalizeResetPlatform maps agy/antigravity and defaults to codex', () => {
  assert.equal(normalizeResetPlatform('antigravity'), 'antigravity');
  assert.equal(normalizeResetPlatform('agy'), 'antigravity');
  assert.equal(normalizeResetPlatform('  AGY  '), 'antigravity');
  assert.equal(normalizeResetPlatform('Antigravity'), 'antigravity');
  assert.equal(normalizeResetPlatform('codex'), 'codex');
  assert.equal(normalizeResetPlatform(''), 'codex');
  assert.equal(normalizeResetPlatform(undefined), 'codex');
  assert.equal(normalizeResetPlatform(null), 'codex');
  assert.equal(normalizeResetPlatform('something-else'), 'codex');
  assert.equal(normalizeResetPlatform({}), 'codex');
});

test('createResetMonitor requests AIHOT v1 with the required headers and normalizes events', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-receipt-codex-2026-12-15',
            occurredOn: '2026-12-15',
            confirmedAt: null,
            updatedAt: '2026-12-15T08:25:05.688+08:00',
            createdAt: '2026-12-15T08:25:05.688+08:00',
            confirmationBasis: 'receipt_review',
            title: '额度重置已核实部分账户到账',
            scope: '部分 Pro 账户已陆续到账',
            presentation: {
              status: 'confirmed',
              scopeKnown: false,
              scopeLabel: null,
              kindExplicit: true,
              timeInferred: false,
              audienceZh: '部分 Pro 账户已陆续到账，其他账户是否适用尚未确认',
              productsZh: null,
            },
          }),
          rawEvent({
            id: 'e-confirmed-30d',
            confirmedAt: iso(NOW - 30 * DAY),
            createdAt: iso(NOW - 30 * DAY),
            updatedAt: iso(NOW - 30 * DAY),
            posts: [
              rawPost({
                context: [
                  {
                    id: '999',
                    author: 'thsottiaux',
                    relation: 'quote',
                    text: '引用正文',
                    originalText: 'quoted body',
                    url: 'https://twitter.com/thsottiaux/status/999',
                  },
                ],
              }),
            ],
          }),
          rawEvent({
            id: 'e-card',
            type: 'reset_credit',
            displayLabel: '重置卡发放',
            title: '重置卡发放',
            confirmedAt: iso(NOW - 20 * DAY),
            createdAt: iso(NOW - 20 * DAY),
            updatedAt: iso(NOW - 20 * DAY),
          }),
          rawEvent({
            id: 'e-predicted',
            status: 'announced',
            confirmedAt: null,
            createdAt: iso(NOW - 40 * DAY),
            updatedAt: iso(NOW - 40 * DAY),
            presentation: {
              status: 'likely_completed',
              scopeKnown: false,
              scopeLabel: null,
              kindExplicit: true,
              timeInferred: true,
              audienceZh: null,
              productsZh: null,
            },
          }),
          rawEvent({
            id: 'e-pending',
            status: 'announced',
            confirmedAt: null,
            createdAt: iso(NOW - 3 * HOUR),
            updatedAt: iso(NOW - 3 * HOUR),
            title: '官方预告今晚重置',
            schedule: {
              precision: 'window',
              from: iso(NOW - 2 * HOUR),
              through: iso(NOW - HOUR),
              label: '北京时间预计 12月16日 20:00–21:00',
            },
            presentation: {
              status: 'pending',
              scopeKnown: true,
              scopeLabel: 'everyone',
              kindExplicit: true,
              timeInferred: false,
              audienceZh: '所有人',
              productsZh: 'GPT',
            },
          }),
          rawEvent({
            id: 'e-unsafe',
            confirmedAt: iso(NOW - 5 * DAY),
            createdAt: iso(NOW - 5 * DAY),
            updatedAt: iso(NOW - 5 * DAY),
            url: 'javascript:alert(1)',
            posts: [
              rawPost({
                id: '555',
                url: 'https://evil.example/status/555',
                context: [
                  {
                    id: '777',
                    author: 'attacker',
                    relation: 'reply',
                    text: 'x',
                    originalText: 'x',
                    url: 'javascript:alert(2)',
                  },
                ],
              }),
            ],
          }),
        ],
        activities: [
          {
            id: '2130759519919804648',
            author: '_mohansolo',
            publishedAt: iso(NOW - 6 * DAY),
            eventIds: [],
            kind: 'related',
            text: '相关说明',
            originalText: 'related note',
            context: [],
            url: 'https://x.com/_mohansolo/status/2130759519919804648',
          },
          {
            id: 'act-unsafe',
            author: 'nobody',
            publishedAt: iso(NOW - 7 * DAY),
            eventIds: ['e-unsafe'],
            kind: 'related',
            text: 'bad link',
            originalText: 'bad link',
            context: [],
            url: 'https://evil.example/act',
          },
        ],
      }),
    },
    etag: 'W/"v1-codex-resets-test"',
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });

  const snapshot = await monitor.getSnapshot({ nowMs: NOW });

  assert.equal(feed.calls.length, 1);
  assert.equal(feed.calls[0].url, CODEX_URL);
  assert.equal(feed.calls[0].headers['User-Agent'], 'aihot-api/2.0.0');
  assert.equal(feed.calls[0].headers.Accept, 'application/json');
  assert.equal(feed.calls[0].headers['If-None-Match'], undefined);

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.platform, 'codex');
  assert.equal(snapshot.sync.feedStatus, 'aihot_live');
  assert.equal(snapshot.sync.stale, false);
  assert.equal(snapshot.sync.offlineFallback, false);
  assert.deepEqual(snapshot.sync.activeSources, ['aihot.news']);
  assert.equal(snapshot.sync.lastSyncedAt, iso(NOW));
  assert.equal(snapshot.sync.checkedAt, iso(NOW));

  assert.equal(snapshot.events.length, 6);
  assert.deepEqual(
    snapshot.events.map((event) => event.id),
    ['e-pending', 'reset-receipt-codex-2026-12-15', 'e-unsafe', 'e-card', 'e-confirmed-30d', 'e-predicted'],
  );

  const receipt = snapshot.events.find((event) => event.id === 'reset-receipt-codex-2026-12-15');
  assert.equal(receipt.dateKey, '2026-12-15');
  assert.equal(receipt.badgeKind, 'direct_reset');
  assert.equal(receipt.badgeLabel, '额度重置');
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.eventAt, '2026-12-15T00:25:05.688Z');
  assert.equal(receipt.sourceName, 'aihot.news');
  assert.deepEqual(receipt.posts, []);

  const confirmed30 = snapshot.events.find((event) => event.id === 'e-confirmed-30d');
  assert.equal(confirmed30.dateKey, toGmt8DateKey(NOW - 30 * DAY));
  assert.equal(confirmed30.sourceUrl, 'https://x.com/thsottiaux/status/111');
  assert.equal(confirmed30.posts.length, 1);
  assert.equal(confirmed30.posts[0].authorDisplay, '@thsottiaux');
  assert.equal(confirmed30.posts[0].publishedAt, iso(NOW - 10 * DAY));
  assert.equal(
    confirmed30.posts[0].context[0].url,
    'https://twitter.com/thsottiaux/status/999',
  );

  const card = snapshot.events.find((event) => event.id === 'e-card');
  assert.equal(card.badgeKind, 'reset_credit');
  assert.equal(card.badgeLabel, '发重置卡');
  assert.equal(card.confirmed, true);

  const predicted = snapshot.events.find((event) => event.id === 'e-predicted');
  assert.equal(predicted.badgeKind, 'announced');
  assert.equal(predicted.badgeLabel, '推算');
  assert.equal(predicted.confirmed, false);

  const pending = snapshot.events.find((event) => event.id === 'e-pending');
  assert.equal(pending.badgeKind, 'announced');
  assert.equal(pending.badgeLabel, '预告');
  assert.equal(pending.confirmed, false);
  assert.equal(pending.timingText, '北京时间预计 12月16日 20:00–21:00');
  assert.equal(pending.dateKey, toGmt8DateKey(NOW - 2 * HOUR));

  const unsafe = snapshot.events.find((event) => event.id === 'e-unsafe');
  assert.equal(unsafe.url, null);
  assert.equal(unsafe.sourceUrl, null);
  assert.equal(unsafe.posts[0].url, null);
  assert.equal(unsafe.posts[0].context[0].url, null);

  assert.equal(snapshot.activities.length, 2);
  assert.deepEqual(snapshot.activities[0], {
    id: '2130759519919804648',
    author: '_mohansolo',
    authorDisplay: '@_mohansolo',
    publishedAt: iso(NOW - 6 * DAY),
    eventIds: [],
    kind: 'related',
    text: '相关说明',
    originalText: 'related note',
    context: [],
    url: 'https://x.com/_mohansolo/status/2130759519919804648',
  });
  assert.equal(snapshot.activities[1].url, null);

  assert.deepEqual(snapshot.monitor, {
    status: 'healthy',
    lastAttemptAt: iso(NOW),
    lastCollectedAt: iso(NOW),
    lastVerifiedAt: iso(NOW),
  });

  assert.deepEqual(snapshot.localEvents, []);
  assert.equal(JSON.stringify(snapshot).includes('evil.example'), false);
});

test('banner reports a pending announcement with schedule label and no post', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'pending-1',
            status: 'announced',
            title: '今晚将执行临时重置',
            confirmedAt: null,
            updatedAt: iso(NOW - 2 * HOUR),
            createdAt: iso(NOW - 2 * HOUR),
            schedule: {
              precision: 'window',
              from: iso(NOW + 4 * HOUR),
              through: iso(NOW + 5 * HOUR),
              label: '北京时间预计 12月16日 20:00–21:00',
            },
            presentation: {
              status: 'pending',
              scopeKnown: true,
              scopeLabel: 'everyone',
              kindExplicit: true,
              timeInferred: false,
              audienceZh: '所有人',
              productsZh: 'GPT',
            },
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });

  const snapshot = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(snapshot.banner.state, 'pending');
  assert.equal(snapshot.banner.mode, 'announced');
  assert.equal(snapshot.banner.pill, '待生效预告');
  assert.equal(snapshot.banner.headline, '今晚将执行临时重置');
  assert.equal(snapshot.banner.scopeText, '适用范围：所有人');
  assert.equal(snapshot.banner.scheduleLabel, '北京时间预计 12月16日 20:00–21:00');
  assert.equal(snapshot.banner.latestPost, null);
  assert.equal(snapshot.banner.event.id, 'pending-1');
});

test('banner for a receipt-verified reset uses the 到账 wording and a null post', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-receipt-codex-2026-12-15',
            occurredOn: '2026-12-15',
            confirmedAt: null,
            updatedAt: '2026-12-15T08:25:05.688+08:00',
            createdAt: '2026-12-15T08:25:05.688+08:00',
            confirmationBasis: 'receipt_review',
            title: '额度重置已核实部分账户到账',
            scope: '',
            presentation: {
              status: 'confirmed',
              scopeKnown: false,
              scopeLabel: null,
              kindExplicit: true,
              timeInferred: false,
              audienceZh: '部分 Pro 账户已陆续到账，其他账户是否适用尚未确认',
              productsZh: null,
            },
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });

  const snapshot = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(snapshot.banner.state, 'idle');
  assert.equal(snapshot.banner.mode, 'recent');
  assert.equal(snapshot.banner.pill, '暂无新的待生效预告');
  assert.equal(snapshot.banner.headline, '上一次额度重置：12月15日到账');
  assert.equal(
    snapshot.banner.scopeText,
    '适用范围：部分 Pro 账户已陆续到账，其他账户是否适用尚未确认',
  );
  assert.equal(
    snapshot.banner.noteText,
    '已核实部分账户到账，但暂无官方确认帖，具体到账时间以你的账户显示为准。',
  );
  assert.equal(snapshot.banner.latestPost, null);
  assert.equal(snapshot.banner.event.id, 'reset-receipt-codex-2026-12-15');
});

test('banner for a source-post reset uses the 确认 wording, post payload, and empty state', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-source-post',
            confirmedAt: iso(NOW - 30 * DAY),
            createdAt: iso(NOW - 30 * DAY),
            updatedAt: iso(NOW - 30 * DAY),
            title: 'Codex 额度重置已完成',
            posts: [rawPost()],
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });

  const snapshot = await monitor.getSnapshot({ nowMs: NOW });
  const dateKey = toGmt8DateKey(NOW - 30 * DAY);
  const monthNumber = Number(dateKey.slice(5, 7));
  const dayNumber = Number(dateKey.slice(8, 10));

  assert.equal(snapshot.banner.state, 'idle');
  assert.equal(
    snapshot.banner.headline,
    `上一次额度重置：${monthNumber}月${dayNumber}日确认`,
  );
  assert.equal(snapshot.banner.scopeText, '适用范围：全部用户');
  assert.equal(
    snapshot.banner.noteText,
    '确认时间不代表精确执行时间，不预测尚未宣布的下一次重置。官方宣布后，这里会第一时间更新预计时间与原帖。',
  );
  assert.equal(snapshot.banner.latestPost.id, '111');
  assert.equal(snapshot.banner.latestPost.author, 'thsottiaux');
  assert.equal(snapshot.banner.latestPost.authorDisplay, '@thsottiaux');
  assert.equal(snapshot.banner.latestPost.stage, '确认完成');
  assert.equal(snapshot.banner.latestPost.url, 'https://x.com/thsottiaux/status/111');

  const emptyFeed = makeAihotFetch({ payloads: { codex: aihotPayload({ events: [] }) } });
  const emptyMonitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: emptyFeed.fetchImpl,
    nowFn: () => NOW,
  });
  const emptySnapshot = await emptyMonitor.getSnapshot({ nowMs: NOW });
  assert.equal(emptySnapshot.sync.feedStatus, 'empty');
  assert.deepEqual(emptySnapshot.sync.activeSources, []);
  assert.deepEqual(emptySnapshot.banner, {
    state: 'empty',
    mode: 'empty',
    pill: '暂无重置记录',
    headline: '暂无公开重置记录',
    scopeText: '',
    noteText: '',
    latestPost: null,
    event: null,
  });
});

test('stats count the 90-day window, compute intervals and expose AIHOT aliases', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-30d',
            confirmedAt: iso(NOW - 30 * DAY),
            createdAt: iso(NOW - 30 * DAY),
            updatedAt: iso(NOW - 30 * DAY),
          }),
          rawEvent({
            id: 'reset-10d',
            confirmedAt: iso(NOW - 10 * DAY),
            createdAt: iso(NOW - 10 * DAY),
            updatedAt: iso(NOW - 10 * DAY),
          }),
          rawEvent({
            id: 'reset-100d',
            confirmedAt: iso(NOW - 100 * DAY),
            createdAt: iso(NOW - 100 * DAY),
            updatedAt: iso(NOW - 100 * DAY),
          }),
          rawEvent({
            id: 'card-20d',
            type: 'reset_credit',
            displayLabel: '重置卡发放',
            confirmedAt: iso(NOW - 20 * DAY),
            createdAt: iso(NOW - 20 * DAY),
            updatedAt: iso(NOW - 20 * DAY),
          }),
          rawEvent({
            id: 'card-100d',
            type: 'reset_credit',
            displayLabel: '重置卡发放',
            confirmedAt: iso(NOW - 100 * DAY),
            createdAt: iso(NOW - 100 * DAY),
            updatedAt: iso(NOW - 100 * DAY),
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });

  const { stats } = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(stats.officialResetCount90d, 2);
  assert.equal(stats.directResetCount, 2);
  assert.equal(stats.officialCardDropCount90d, 1);
  assert.equal(stats.cardDropCount, 1);
  assert.deepEqual(stats.typicalIntervalDays, {
    median: 20,
    average: 20,
    sampleCount: 1,
    scope: '90d',
  });
  assert.equal(stats.lastReset.id, 'reset-10d');
  assert.equal(stats.lastReset.dateKey, toGmt8DateKey(NOW - 10 * DAY));
  assert.equal(stats.lastReset.daysAgo, 10);
  assert.equal(stats.lastReset.label, '额度重置');
  assert.equal(stats.lastReset.confirmationBasis, 'source_post');
  assert.equal(stats.lastReset.summaryZh, 'Codex 额度重置已完成');
});

test('computeResetStats falls back to all history and ignores dismissed events', () => {
  const events = [
    fakeCalendarEvent({ id: 'recent', eventAt: iso(NOW - 10 * DAY) }),
    fakeCalendarEvent({ id: 'older', eventAt: iso(NOW - 200 * DAY) }),
    fakeCalendarEvent({ id: 'oldest', eventAt: iso(NOW - 230 * DAY) }),
    fakeCalendarEvent({ id: 'dismissed', eventAt: iso(NOW - 5 * DAY), dismissed: true }),
    fakeCalendarEvent({
      id: 'local',
      badgeKind: 'local_verified',
      badgeLabel: '本机实测',
      eventAt: iso(NOW - 2 * DAY),
    }),
  ];

  const stats = computeResetStats(events, NOW);
  assert.equal(stats.officialResetCount90d, 1);
  assert.equal(stats.typicalIntervalDays.scope, 'all');
  assert.equal(stats.typicalIntervalDays.sampleCount, 2);
  assert.equal(stats.typicalIntervalDays.median, 110);
  assert.equal(stats.typicalIntervalDays.average, 110);
  assert.equal(stats.lastReset.id, 'recent');

  const emptyStats = computeResetStats([], NOW);
  assert.deepEqual(emptyStats.typicalIntervalDays, {
    median: null,
    average: null,
    sampleCount: 0,
    scope: 'all',
  });
  assert.equal(emptyStats.lastReset, null);
});

test('buildResetCalendarGrid maps badges, summaries and latest event keys', () => {
  const decemberEvents = [
    fakeCalendarEvent({ id: 'dec-reset', eventAt: iso(Date.parse('2026-12-05T03:00:00.000Z')) }),
    fakeCalendarEvent({
      id: 'dec-card',
      badgeKind: 'reset_credit',
      badgeLabel: '发重置卡',
      eventAt: iso(Date.parse('2026-12-05T05:00:00.000Z')),
    }),
    fakeCalendarEvent({
      id: 'dec-announced',
      badgeKind: 'announced',
      badgeLabel: '预告',
      confirmed: false,
      eventAt: iso(Date.parse('2026-12-20T03:00:00.000Z')),
    }),
    fakeCalendarEvent({
      id: 'dec-dismissed',
      badgeKind: 'local_verified',
      badgeLabel: '本机实测',
      eventAt: iso(Date.parse('2026-12-07T03:00:00.000Z')),
      dismissed: true,
    }),
    fakeCalendarEvent({ id: 'november', eventAt: iso(Date.parse('2026-11-30T03:00:00.000Z')) }),
  ];
  const januaryEvent = fakeCalendarEvent({
    id: 'january',
    eventAt: iso(Date.parse('2027-01-10T03:00:00.000Z')),
  });

  const grid = buildResetCalendarGrid(2026, 12, decemberEvents, {
    nowMs: NOW,
    allEvents: [...decemberEvents, januaryEvent],
  });

  assert.equal(grid.monthKey, '2026-12');
  assert.equal(grid.year, 2026);
  assert.equal(grid.month, 12);
  assert.equal(grid.prevMonthKey, '2026-11');
  assert.equal(grid.nextMonthKey, '2027-01');
  assert.deepEqual(grid.weekdays, ['一', '二', '三', '四', '五', '六', '日']);
  assert.equal(grid.days.length, 35);
  assert.equal(grid.days[0].dateKey, '2026-11-30');
  assert.deepEqual(grid.monthSummary, {
    directResetCount: 1,
    cardDropCount: 1,
    pendingCount: 1,
  });
  assert.equal(grid.latestEventDateKey, '2027-01-10');
  assert.equal(grid.latestEventMonth, '2027-01');

  const outsideDay = grid.days.find((day) => day.dateKey === '2026-11-30');
  assert.equal(outsideDay.inMonth, false);
  assert.equal(outsideDay.inCurrentMonth, false);
  assert.deepEqual(outsideDay.events.map((event) => event.id), ['november']);

  const resetDay = grid.days.find((day) => day.dateKey === '2026-12-05');
  assert.equal(resetDay.inMonth, true);
  assert.equal(resetDay.isToday, false);
  assert.equal(resetDay.eventCount, 2);
  assert.equal(resetDay.hasReset, true);
  assert.equal(resetDay.hasCardDrop, true);
  assert.equal(resetDay.hasAnnounced, false);
  assert.equal(resetDay.hasLocalVerified, false);
  assert.deepEqual(resetDay.badges, [
    { kind: 'direct_reset', label: '额度重置', confirmed: true },
    { kind: 'reset_credit', label: '发重置卡', confirmed: true },
  ]);

  const announcedDay = grid.days.find((day) => day.dateKey === '2026-12-20');
  assert.equal(announcedDay.hasAnnounced, true);
  assert.equal(announcedDay.hasReset, false);
  assert.deepEqual(announcedDay.badges, [
    { kind: 'announced', label: '预告', confirmed: false },
  ]);

  const dismissedDay = grid.days.find((day) => day.dateKey === '2026-12-07');
  assert.equal(dismissedDay.events.length, 0);
  assert.deepEqual(dismissedDay.dismissedEvents.map((event) => event.id), ['dec-dismissed']);
  assert.deepEqual(dismissedDay.badges, []);
  assert.equal(dismissedDay.hasLocalVerified, false);

  const todayDay = grid.days.find((day) => day.dateKey === '2026-12-16');
  assert.equal(todayDay.isToday, true);
  assert.equal(todayDay.eventCount, 0);
});

test('buildResetCalendarGrid handles leap-year February lengths and validates input', () => {
  const feb2024 = buildResetCalendarGrid(2024, 2, []);
  const feb2026 = buildResetCalendarGrid(2026, 2, []);
  const feb2028 = buildResetCalendarGrid(2028, 2, []);
  const feb2100 = buildResetCalendarGrid(2100, 2, []);

  assert.equal(feb2024.days.filter((day) => day.inMonth).length, 29);
  assert.equal(feb2026.days.filter((day) => day.inMonth).length, 28);
  assert.equal(feb2028.days.filter((day) => day.inMonth).length, 29);
  assert.equal(feb2100.days.filter((day) => day.inMonth).length, 28);

  for (const grid of [feb2024, feb2026, feb2028, feb2100]) {
    assert.ok(grid.days.length === 35 || grid.days.length === 42);
    assert.equal(new Date(`${grid.days[0].dateKey}T00:00:00.000Z`).getUTCDay(), 1);
    assert.equal(grid.latestEventDateKey, null);
    assert.equal(grid.latestEventMonth, null);
  }

  assert.throws(() => buildResetCalendarGrid('2026', 7, []));
  assert.throws(() => buildResetCalendarGrid(2026, 0, []));
  assert.throws(() => buildResetCalendarGrid(2026, 13, []));
  assert.throws(() => buildResetCalendarGrid(2026, 1.5, []));
});

test('createResetMonitor caches by TTL, honors force, and revalidates with ETag 304', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-10d',
            confirmedAt: iso(NOW - 10 * DAY),
            createdAt: iso(NOW - 10 * DAY),
            updatedAt: iso(NOW - 10 * DAY),
          }),
        ],
      }),
    },
    etag: 'W/"v1-codex-resets-abc"',
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
    remoteTtlMs: 60_000,
  });

  const first = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(first.sync.feedStatus, 'aihot_live');
  assert.equal(first.sync.lastSyncedAt, iso(NOW));
  assert.equal(feed.calls.length, 1);
  assert.equal(first.events.length, 1);

  const cached = await monitor.getSnapshot({ nowMs: NOW + 1000 });
  assert.equal(feed.calls.length, 1);
  assert.equal(cached.sync.feedStatus, 'aihot_cached');
  assert.equal(cached.sync.lastSyncedAt, iso(NOW));
  assert.equal(cached.events.length, 1);

  const forced = await monitor.getSnapshot({ force: true, nowMs: NOW + 2000 });
  assert.equal(feed.calls.length, 2);
  assert.equal(feed.calls[1].headers['If-None-Match'], 'W/"v1-codex-resets-abc"');
  assert.equal(forced.sync.feedStatus, 'aihot_live');
  assert.equal(forced.sync.lastSyncedAt, iso(NOW + 2000));
  assert.equal(forced.sync.checkedAt, iso(NOW + 2000));
  assert.deepEqual(forced.events.map((event) => event.id), ['reset-10d']);

  const persisted = JSON.parse(fs.readFileSync(monitor.filePath, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.ok(persisted.platforms.codex);
  assert.ok(persisted.platforms.antigravity);
  assert.equal(persisted.platforms.codex.etag, 'W/"v1-codex-resets-abc"');
  assert.equal(persisted.platforms.codex.feedStatus, 'aihot_live');
  assert.equal(persisted.platforms.codex.lastSyncFailed, false);
  assert.equal(persisted.platforms.codex.lastSyncedAt, iso(NOW + 2000));
  assert.deepEqual(persisted.platforms.codex.activities, []);
  assert.equal(persisted.platforms.codex.outage, null);
  assert.equal(fs.existsSync(`${monitor.filePath}.lock`), false);
});

test('createResetMonitor falls back to offline cache, stays offline within TTL, and recovers after restart', async () => {
  const filePath = monitorPath();
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-10d',
            confirmedAt: iso(NOW - 10 * DAY),
            createdAt: iso(NOW - 10 * DAY),
            updatedAt: iso(NOW - 10 * DAY),
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath,
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
    remoteTtlMs: 600_000,
  });

  const live = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(live.sync.feedStatus, 'aihot_live');
  assert.equal(live.events.length, 1);

  feed.feed.mode = 'fail';
  const offline = await monitor.getSnapshot({ force: true, nowMs: NOW + HOUR });
  assert.equal(offline.sync.feedStatus, 'offline_cache');
  assert.equal(offline.sync.stale, true);
  assert.equal(offline.sync.offlineFallback, true);
  assert.equal(offline.sync.lastSyncedAt, iso(NOW));
  assert.deepEqual(offline.sync.activeSources, []);
  assert.equal(offline.events.length, 1);
  assert.equal(offline.banner.state, 'idle');

  const sticky = await monitor.getSnapshot({ nowMs: NOW + HOUR + 1000 });
  assert.equal(sticky.sync.feedStatus, 'offline_cache');
  assert.equal(sticky.sync.offlineFallback, true);

  const restarted = createResetMonitor({
    filePath,
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW + 2 * HOUR,
  });
  const recovered = await restarted.getSnapshot({ nowMs: NOW + 2 * HOUR });
  assert.equal(recovered.sync.feedStatus, 'offline_cache');
  assert.equal(recovered.sync.offlineFallback, true);
  assert.equal(recovered.sync.lastSyncedAt, iso(NOW));
  assert.equal(recovered.events.length, 1);
});

test('createResetMonitor applies timeoutMs to slow AIHOT requests without throwing', async () => {
  const slowFetch = (url, options = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse(aihotPayload({}))), 1000);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      });
      void url;
    });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: slowFetch,
    nowFn: () => NOW,
    timeoutMs: 30,
  });

  const started = Date.now();
  const snapshot = await monitor.getSnapshot({ force: true, nowMs: NOW });
  const elapsed = Date.now() - started;

  assert.equal(snapshot.sync.feedStatus, 'offline_cache');
  assert.equal(snapshot.sync.stale, true);
  assert.equal(snapshot.sync.offlineFallback, true);
  assert.equal(snapshot.sync.lastSyncedAt, null);
  assert.deepEqual(snapshot.events, []);
  assert.ok(elapsed < 500, `expected a short timeout, got ${elapsed}ms`);
});

test('antigravity uses its own endpoint and never exposes local Codex events', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'codex-1',
            confirmedAt: iso(NOW - 10 * DAY),
            createdAt: iso(NOW - 10 * DAY),
            updatedAt: iso(NOW - 10 * DAY),
          }),
          rawEvent({
            id: 'codex-2',
            confirmedAt: iso(NOW - 20 * DAY),
            createdAt: iso(NOW - 20 * DAY),
            updatedAt: iso(NOW - 20 * DAY),
          }),
        ],
      }),
      antigravity: aihotPayload({
        events: [
          rawEvent({
            id: 'agy-1',
            title: 'Antigravity 额度重置已完成',
            confirmedAt: iso(NOW - 5 * DAY),
            createdAt: iso(NOW - 5 * DAY),
            updatedAt: iso(NOW - 5 * DAY),
            url: 'https://aihot.news/antigravity-reset',
            presentation: {
              status: 'confirmed',
              scopeKnown: true,
              scopeLabel: 'everyone',
              kindExplicit: true,
              timeInferred: false,
              audienceZh: '所有人',
              productsZh: 'Gemini',
            },
            posts: [
              rawPost({
                id: '2129336314948681895',
                author: '_mohansolo',
                publishedAt: iso(NOW - 5 * DAY),
                text: '为所有人重置 Gemini 额度！',
                originalText: 'Resetting Gemini quota for everyone!',
                context: [],
                url: 'https://x.com/_mohansolo/status/2129336314948681895',
              }),
            ],
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });

  monitor.observeCodexSnapshot(codexSnapshot({ rem5h: 20 }));
  monitor.observeCodexSnapshot(
    codexSnapshot({ rem5h: 50, observedAt: iso(NOW + 5 * MINUTE) }),
  );

  const agy = await monitor.getSnapshot({ platform: 'agy', nowMs: NOW + 10 * MINUTE });
  assert.equal(agy.platform, 'antigravity');
  assert.equal(feed.calls[0].url, AGY_URL);
  assert.deepEqual(agy.events.map((event) => event.id), ['agy-1']);
  assert.deepEqual(agy.localEvents, []);
  assert.equal(agy.banner.state, 'idle');
  assert.equal(agy.banner.scopeText, '适用范围：所有人');
  assert.equal(agy.banner.latestPost.authorDisplay, '@_mohansolo');

  const codex = await monitor.getSnapshot({ platform: 'codex', nowMs: NOW + 10 * MINUTE });
  assert.equal(codex.platform, 'codex');
  assert.equal(feed.calls[1].url, CODEX_URL);
  assert.equal(codex.events.length, 3);
  assert.equal(codex.localEvents.length, 1);
  assert.equal(codex.events[0].badgeLabel, '本机实测');

  const unknown = await monitor.getSnapshot({ platform: 'nope', force: true, nowMs: NOW + 20 * MINUTE });
  assert.equal(unknown.platform, 'codex');

  const persisted = JSON.parse(fs.readFileSync(monitor.filePath, 'utf8'));
  assert.equal(persisted.platforms.codex.events.length, 2);
  assert.equal(persisted.platforms.antigravity.events.length, 1);
});

test('v1 state files migrate to schema v2 without losing localEvents or codexBaseline', async () => {
  const filePath = monitorPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const legacyLocalEvent = {
    id: 'local:legacy',
    provider: 'gpt',
    kind: 'local_verified_reset',
    status: 'verified_local',
    eventAt: iso(NOW - 2 * HOUR),
    dateKey: toGmt8DateKey(NOW - 2 * HOUR),
    summaryZh: '本机实测提前到账（5h 窗口下降 30 个百分点）',
    sourceText: '本机 Codex 日志显示 5h 窗口已用额度从 80% 降至 50%。',
    sourceName: 'local_codex_log',
    sourceUrl: null,
    timingText: '',
    dismissed: false,
    windowKey: '5h',
  };
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 1,
        remoteCache: {
          events: [
            {
              id: 'legacy-1',
              provider: 'gpt',
              kind: 'official_reset',
              status: 'completed',
              eventAt: iso(NOW - 5 * DAY),
              dateKey: toGmt8DateKey(NOW - 5 * DAY),
              summaryZh: '官方临时重置已确认',
              sourceText: '',
              sourceUrl: null,
              sourceName: 'codexresets.net',
              timingText: '',
              dismissed: false,
            },
          ],
          pendingAnnouncement: null,
          lastSyncedAt: iso(NOW - DAY),
          activeSources: ['codexresets.net'],
          feedStatus: 'live',
          lastSyncFailed: false,
        },
        codexBaseline: {
          '5h': { observedMs: NOW - HOUR, usedPct: 80, resetsAtMs: NOW + 2 * HOUR },
          '7d': null,
        },
        localEvents: [legacyLocalEvent],
      },
      null,
      2,
    ),
    'utf8',
  );

  const failingFetch = async () => {
    throw new Error('offline');
  };
  const monitor = createResetMonitor({
    filePath,
    fetchImpl: failingFetch,
    nowFn: () => NOW,
  });

  const snapshot = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(snapshot.sync.feedStatus, 'offline_cache');
  assert.equal(snapshot.localEvents.length, 1);
  assert.equal(snapshot.localEvents[0].id, 'local:legacy');
  assert.equal(snapshot.localEvents[0].badgeLabel, '本机实测');
  assert.equal(snapshot.events.some((event) => event.id === 'legacy-1'), true);
  const latestLegacy = snapshot.events.find((event) => event.id === 'legacy-1');
  assert.equal(latestLegacy.badgeKind, 'direct_reset');
  assert.equal(latestLegacy.confirmed, true);

  // Baseline survived, so the next observed drop still triggers local detection.
  const recorded = monitor.observeCodexSnapshot(
    codexSnapshot({ rem5h: 90, observedAt: iso(NOW) }),
  );
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].badgeLabel, '本机实测');

  const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.codexBaseline['5h'].usedPct, 10);
  assert.equal(persisted.codexBaseline['5h'].observedMs, NOW);
  assert.equal(persisted.localEvents.length, 2);
  assert.equal(persisted.platforms.codex.events.some((event) => event.id === 'legacy-1'), true);

  // When a freshly synced v1 file migrates while online, it forces an immediate AIHOT sync instead of waiting for TTL.
  const v1OnlinePath = monitorPath();
  fs.mkdirSync(path.dirname(v1OnlinePath), { recursive: true });
  fs.writeFileSync(
    v1OnlinePath,
    JSON.stringify({
      version: 1,
      remoteCache: {
        events: [
          {
            id: 'legacy-fresh',
            provider: 'gpt',
            kind: 'official_reset',
            status: 'completed',
            eventAt: iso(NOW - 3 * DAY),
            dateKey: toGmt8DateKey(NOW - 3 * DAY),
            summaryZh: 'legacy',
          },
        ],
        lastSyncedAt: iso(NOW - MINUTE),
        feedStatus: 'live',
      },
      localEvents: [legacyLocalEvent],
    }),
    'utf8',
  );
  const onlineMonitor = createResetMonitor({
    filePath: v1OnlinePath,
    fetchImpl: async () => jsonResponse({ schemaVersion: 1, events: [rawEvent({ id: 'aihot-fresh' })], activities: [] }),
    nowFn: () => NOW,
  });
  const upgraded = await onlineMonitor.getSnapshot({ nowMs: NOW });
  assert.equal(upgraded.sync.feedStatus, 'aihot_live');
  assert.equal(upgraded.events.some((e) => e.id === 'aihot-fresh'), true);
  assert.equal(upgraded.events.some((e) => e.id === 'legacy-fresh'), false);
  assert.equal(upgraded.localEvents.length, 1);
});

test('local Codex early resets surface as 本机实测 badges and support dismiss/restore', async () => {
  const failingFetch = async () => {
    throw new Error('offline');
  };
  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: failingFetch,
    nowFn: () => NOW,
  });

  monitor.observeCodexSnapshot(codexSnapshot({ rem5h: 20 }));
  const recorded = monitor.observeCodexSnapshot(
    codexSnapshot({ rem5h: 50, observedAt: iso(NOW + 5 * MINUTE) }),
  );
  assert.equal(recorded.length, 1);
  const localId = recorded[0].id;
  const dateKey = recorded[0].dateKey;
  assert.match(localId, /^local:[0-9a-f-]{36}$/);
  assert.equal(recorded[0].kind, 'local_verified_reset');
  assert.equal(recorded[0].status, 'verified_local');

  const persisted = JSON.parse(fs.readFileSync(monitor.filePath, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.localEvents.length, 1);
  assert.equal(persisted.codexBaseline['5h'].usedPct, 50);

  const before = await monitor.getSnapshot({ force: true, nowMs: NOW + 10 * MINUTE });
  const beforeEvent = before.events.find((event) => event.id === localId);
  assert.equal(beforeEvent.badgeKind, 'local_verified');
  assert.equal(beforeEvent.badgeLabel, '本机实测');
  assert.equal(beforeEvent.confirmed, true);
  const beforeDay = before.calendar.days.find((day) => day.dateKey === dateKey);
  assert.equal(beforeDay.hasLocalVerified, true);
  assert.deepEqual(beforeDay.badges, [
    { kind: 'local_verified', label: '本机实测', confirmed: true },
  ]);
  assert.equal(before.calendar.monthSummary.directResetCount, 0);

  const dismissed = monitor.setLocalEventDismissed(localId, true);
  assert.equal(dismissed.dismissed, true);

  const after = await monitor.getSnapshot({ force: true, nowMs: NOW + 10 * MINUTE });
  assert.equal(after.events.some((event) => event.id === localId), false);
  const afterDay = after.calendar.days.find((day) => day.dateKey === dateKey);
  assert.equal(afterDay.events.some((event) => event.id === localId), false);
  assert.deepEqual(afterDay.dismissedEvents.map((event) => event.id), [localId]);
  assert.equal(afterDay.hasLocalVerified, false);

  monitor.setLocalEventDismissed(localId, false);
  const restored = await monitor.getSnapshot({ force: true, nowMs: NOW + 10 * MINUTE });
  assert.equal(restored.events.some((event) => event.id === localId), true);

  assert.throws(
    () => monitor.setLocalEventDismissed('missing', 'yes'),
    (error) => error.statusCode === 400 && error.message === 'invalid_dismissed',
  );
  assert.throws(
    () => monitor.setLocalEventDismissed('missing', true),
    (error) => error.statusCode === 404 && error.message === 'local_event_not_found',
  );
});

test('multi-instance refresh keeps local events recorded by another instance', async () => {
  const filePath = monitorPath();
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-10d',
            confirmedAt: iso(NOW - 10 * DAY),
            createdAt: iso(NOW - 10 * DAY),
            updatedAt: iso(NOW - 10 * DAY),
          }),
        ],
      }),
    },
  });

  const monitorA = createResetMonitor({
    filePath,
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
  });
  const initial = await monitorA.getSnapshot({ nowMs: NOW });
  assert.equal(initial.events.length, 1);

  const monitorB = createResetMonitor({
    filePath,
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW + 10 * MINUTE,
  });

  monitorA.observeCodexSnapshot(codexSnapshot({ rem5h: 20, observedAt: iso(NOW) }));
  const recorded = monitorA.observeCodexSnapshot(
    codexSnapshot({ rem5h: 70, observedAt: iso(NOW + 5 * MINUTE) }),
  );
  assert.equal(recorded.length, 1);

  const snapshot = await monitorB.getSnapshot({ force: true, nowMs: NOW + 10 * MINUTE });
  assert.equal(snapshot.localEvents.length, 1);
  assert.equal(snapshot.localEvents[0].id, recorded[0].id);
  assert.equal(snapshot.events.length, 2);

  // Missing raw usedPct must never be read as a drop to zero.
  const rawMissing = monitorA.observeCodexSnapshot({
    ...codexSnapshot({ rem5h: 100, observedAt: iso(NOW + 20 * MINUTE) }),
    rawWindows: {
      '5h': { usedPct: null, resetsAtMs: NOW + 3 * HOUR },
      '7d': { usedPct: null, resetsAtMs: NOW + 5 * DAY },
    },
  });
  assert.deepEqual(rawMissing, []);
});

test('invalid AIHOT payloads keep the previous cache instead of wiping it', async () => {
  const filePath = monitorPath();
  const payload = aihotPayload({
    events: [
      rawEvent({
        id: 'reset-10d',
        confirmedAt: iso(NOW - 10 * DAY),
        createdAt: iso(NOW - 10 * DAY),
        updatedAt: iso(NOW - 10 * DAY),
      }),
    ],
  });
  let failPayload = false;

  const monitor = createResetMonitor({
    filePath,
    fetchImpl: async (url) => {
      void url;
      if (failPayload) {
        return jsonResponse({ error: 'rate_limited' });
      }
      return jsonResponse(payload, { status: 200, etag: null });
    },
    nowFn: () => NOW,
  });

  const initial = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(initial.events.length, 1);

  failPayload = true;
  const afterInvalid = await monitor.getSnapshot({ force: true, nowMs: NOW + 1000 });
  assert.equal(afterInvalid.sync.feedStatus, 'offline_cache');
  assert.equal(afterInvalid.sync.offlineFallback, true);
  assert.equal(afterInvalid.events.length, 1);
  assert.equal(afterInvalid.sync.lastSyncedAt, iso(NOW));
});

test('month navigation is isolated from the sync cache', async () => {
  const feed = makeAihotFetch({
    payloads: {
      codex: aihotPayload({
        events: [
          rawEvent({
            id: 'reset-june',
            confirmedAt: '2026-06-05T03:00:00.000Z',
            createdAt: '2026-06-05T03:00:00.000Z',
            updatedAt: '2026-06-05T03:00:00.000Z',
          }),
          rawEvent({
            id: 'reset-december',
            confirmedAt: iso(NOW - 10 * DAY),
            createdAt: iso(NOW - 10 * DAY),
            updatedAt: iso(NOW - 10 * DAY),
          }),
        ],
      }),
    },
  });

  const monitor = createResetMonitor({
    filePath: monitorPath(),
    fetchImpl: feed.fetchImpl,
    nowFn: () => NOW,
    remoteTtlMs: 60_000,
  });

  const current = await monitor.getSnapshot({ nowMs: NOW });
  assert.equal(current.calendar.monthKey, '2026-12');
  assert.equal(current.calendar.latestEventMonth, '2026-12');
  assert.deepEqual(current.calendar.monthSummary, {
    directResetCount: 1,
    cardDropCount: 0,
    pendingCount: 0,
  });

  const june = await monitor.getSnapshot({ month: '2026-06', nowMs: NOW + 1000 });
  assert.equal(june.calendar.monthKey, '2026-06');
  assert.equal(feed.calls.length, 1);
  assert.equal(june.calendar.latestEventMonth, '2026-12');
  const juneDay = june.calendar.days.find((day) => day.dateKey === '2026-06-05');
  assert.deepEqual(juneDay.events.map((event) => event.id), ['reset-june']);

  const invalidMonth = await monitor.getSnapshot({ month: 'nonsense', nowMs: NOW + 2000 });
  assert.equal(invalidMonth.calendar.monthKey, '2026-12');
});

test('body read timeout triggers offline fallback instead of hanging past timeoutMs', async () => {
  const filePath = monitorPath();
  let aborted = false;
  const monitor = createResetMonitor({
    filePath,
    timeoutMs: 80,
    fetchImpl: async (_url, opts) => {
      opts?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ events: [] }), 1000);
          }),
      };
    },
    nowFn: () => NOW,
  });

  const start = Date.now();
  const snap = await monitor.getSnapshot({ force: true, nowMs: NOW });
  assert.ok(Date.now() - start < 600);
  assert.equal(aborted, true);
  assert.equal(snap.sync.feedStatus, 'offline_cache');
  assert.equal(snap.sync.offlineFallback, true);
});

test('payload with non-empty events array where all items are invalid keeps previous cache', async () => {
  const filePath = monitorPath();
  const goodPayload = aihotPayload({
    events: [
      rawEvent({
        id: 'keep-me',
        confirmedAt: iso(NOW - 5 * DAY),
        createdAt: iso(NOW - 5 * DAY),
        updatedAt: iso(NOW - 5 * DAY),
      }),
    ],
  });
  let bad = false;
  const monitor = createResetMonitor({
    filePath,
    fetchImpl: async () =>
      jsonResponse(bad ? { events: [{ title: 'broken-no-date' }] } : goodPayload, {
        status: 200,
        etag: null,
      }),
    nowFn: () => NOW,
  });

  await monitor.getSnapshot({ nowMs: NOW });
  bad = true;
  const afterBad = await monitor.getSnapshot({ force: true, nowMs: NOW + 1000 });
  assert.equal(afterBad.sync.feedStatus, 'offline_cache');
  assert.equal(afterBad.events.length, 1);
  assert.equal(afterBad.events[0].id, 'keep-me');
});

test('v1 migration preserves remoteCache.pendingAnnouncement, legacy sourceText, and sourceUrl', async () => {
  const filePath = monitorPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      remoteCache: {
        events: [
          {
            id: 'legacy-ev-1',
            provider: 'gpt',
            kind: 'official_reset',
            status: 'completed',
            eventAt: iso(NOW - 5 * DAY),
            summaryZh: '官方重置',
            sourceText: '保留旧版正文说明',
            sourceUrl: 'https://x.com/openai/status/123',
          },
        ],
        pendingAnnouncement: {
          id: 'legacy-pending-1',
          provider: 'gpt',
          kind: 'announced',
          status: 'announced',
          eventAt: iso(NOW - DAY),
          summaryZh: '待生效重置预告',
          sourceText: '待生效正文',
          sourceUrl: 'https://x.com/openai/status/456',
        },
        feedStatus: 'live',
      },
      localEvents: [],
    }),
    'utf8',
  );

  const monitor = createResetMonitor({
    filePath,
    fetchImpl: async () => {
      throw new Error('offline');
    },
    nowFn: () => NOW,
  });

  const snap = await monitor.getSnapshot({ nowMs: NOW });
  const ids = snap.events.map((e) => e.id);
  assert.ok(ids.includes('legacy-ev-1'));
  assert.ok(ids.includes('legacy-pending-1'));
  const ev = snap.events.find((e) => e.id === 'legacy-ev-1');
  assert.equal(ev.sourceText, '保留旧版正文说明');
  assert.equal(ev.sourceUrl, 'https://x.com/openai/status/123');
});

test('concurrent syncs ignore stale earlier sync response and file lock blocks unlocked writes', async () => {
  const filePath = monitorPath();
  let callIdx = 0;
  let releaseFirst;
  const firstPending = new Promise((r) => {
    releaseFirst = r;
  });

  const monitor = createResetMonitor({
    filePath,
    fetchImpl: async () => {
      callIdx += 1;
      if (callIdx === 1) {
        await firstPending;
        return jsonResponse(
          aihotPayload({
            events: [rawEvent({ id: 'stale-ev', confirmedAt: iso(NOW - 10 * DAY), createdAt: iso(NOW - 10 * DAY), updatedAt: iso(NOW - 10 * DAY) })],
          }),
        );
      }
      return jsonResponse(
        aihotPayload({
          events: [rawEvent({ id: 'fresh-ev', confirmedAt: iso(NOW - 2 * DAY), createdAt: iso(NOW - 2 * DAY), updatedAt: iso(NOW - 2 * DAY) })],
        }),
      );
    },
    nowFn: () => NOW,
  });

  const slowPromise = monitor.getSnapshot({ force: true, nowMs: NOW });
  await new Promise((r) => setTimeout(r, 20));
  const fastSnap = await monitor.getSnapshot({ force: true, nowMs: NOW + 1000 });
  assert.deepEqual(fastSnap.events.map((e) => e.id), ['fresh-ev']);

  releaseFirst();
  await slowPromise;

  const finalSnap = await monitor.getSnapshot({ nowMs: NOW + 1500 });
  assert.deepEqual(finalSnap.events.map((e) => e.id), ['fresh-ev']);

  // Active file lock must block unlocked mutations with 503
  monitor.observeCodexSnapshot(codexSnapshot({ rem5h: 20, observedAt: iso(NOW) }));
  const recorded = monitor.observeCodexSnapshot(
    codexSnapshot({ rem5h: 80, observedAt: iso(NOW + 5 * MINUTE) }),
  );
  assert.equal(recorded.length, 1);

  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, 'held', 'utf8');
  try {
    assert.throws(
      () => monitor.setLocalEventDismissed(recorded[0].id, true),
      (err) => err.statusCode === 503 && err.message === 'reset_monitor_locked',
    );
  } finally {
    fs.unlinkSync(lockPath);
  }
});

test('persist failure preserves freshly synced remote events and cross-instance sync rejects stale older instance response', async () => {
  const filePath = monitorPath();
  // Seed disk cache initially
  const seeded = createResetMonitor({
    filePath,
    fetchImpl: async () =>
      jsonResponse(
        aihotPayload({
          events: [rawEvent({ id: 'old-ev', confirmedAt: iso(NOW - 10 * DAY), createdAt: iso(NOW - 10 * DAY), updatedAt: iso(NOW - 10 * DAY) })],
        }),
        { etag: '"etag-old"' },
      ),
    nowFn: () => NOW,
  });
  await seeded.getSnapshot({ force: true, nowMs: NOW });

  // 1. Cross-instance stale sync ordering: slower older instance A started at NOW+10s; faster newer instance B syncs at NOW+20s
  let releaseA;
  const pendingA = new Promise((r) => {
    releaseA = r;
  });
  const instA = createResetMonitor({
    filePath,
    fetchImpl: async () => {
      await pendingA;
      return jsonResponse(
        aihotPayload({
          events: [rawEvent({ id: 'stale-a-ev', confirmedAt: iso(NOW - 5 * DAY), createdAt: iso(NOW - 5 * DAY), updatedAt: iso(NOW - 5 * DAY) })],
        }),
        { etag: '"etag-a"' },
      );
    },
    nowFn: () => NOW + 10_000,
  });
  const instB = createResetMonitor({
    filePath,
    fetchImpl: async () =>
      jsonResponse(
        aihotPayload({
          events: [rawEvent({ id: 'newer-b-ev', confirmedAt: iso(NOW - DAY), createdAt: iso(NOW - DAY), updatedAt: iso(NOW - DAY) })],
        }),
        { etag: '"etag-b"' },
      ),
    nowFn: () => NOW + 20_000,
  });

  const slowA = instA.getSnapshot({ force: true, nowMs: NOW + 10_000 });
  await new Promise((r) => setTimeout(r, 20));
  const fastB = await instB.getSnapshot({ force: true, nowMs: NOW + 20_000 });
  assert.deepEqual(fastB.events.map((e) => e.id), ['newer-b-ev']);

  releaseA();
  await slowA;

  const afterDisk = await instB.getSnapshot({ nowMs: NOW + 25_000 });
  assert.deepEqual(afterDisk.events.map((e) => e.id), ['newer-b-ev']);

  // 2. Persist failure retains freshly synced platform cache across refreshStateFromDisk
  const lockedFile = monitorPath('persist-fail.json');
  const origRenameSync = fs.renameSync;
  let blockRename = false;
  const mon = createResetMonitor({
    filePath: lockedFile,
    fetchImpl: async () =>
      jsonResponse(
        aihotPayload({
          events: [rawEvent({ id: 'unsaved-live-ev', confirmedAt: iso(NOW), createdAt: iso(NOW), updatedAt: iso(NOW) })],
        }),
        { etag: '"etag-live"' },
      ),
    nowFn: () => NOW,
  });
  await mon.getSnapshot({ force: true, nowMs: NOW });

  // Update mock server response while blocking persist renameSync
  let phase2 = true;
  const mon2 = createResetMonitor({
    filePath: lockedFile,
    fetchImpl: async () =>
      jsonResponse(
        aihotPayload({
          events: [
            rawEvent({
              id: phase2 ? 'fresh-dirty-ev' : 'should-not-overwrite',
              confirmedAt: iso(NOW + HOUR),
              createdAt: iso(NOW + HOUR),
              updatedAt: iso(NOW + HOUR),
            }),
          ],
        }),
      ),
    nowFn: () => NOW + HOUR,
  });
  fs.renameSync = (...args) => {
    if (blockRename && String(args[1]).endsWith('persist-fail.json')) {
      const err = new Error('EPERM');
      err.code = 'EPERM';
      throw err;
    }
    return origRenameSync(...args);
  };
  try {
    blockRename = true;
    const synced = await mon2.getSnapshot({ force: true, nowMs: NOW + HOUR });
    assert.deepEqual(synced.events.map((e) => e.id), ['fresh-dirty-ev']);

    // Subsequent non-force getSnapshot reads disk + merges dirtyPending platform
    const nextRead = await mon2.getSnapshot({ nowMs: NOW + HOUR + 1000 });
    assert.deepEqual(nextRead.events.map((e) => e.id), ['fresh-dirty-ev']);
  } finally {
    fs.renameSync = origRenameSync;
    void mon;
  }
});

function pendingResetEvent(overrides = {}) {
  const baseAt = iso(NOW);
  return {
    id: 'pending-1',
    platform: 'codex',
    type: 'direct_reset',
    status: 'announced',
    title: '今晚临时重置',
    scope: '所有付费用户',
    createdAt: baseAt,
    updatedAt: baseAt,
    presentation: { status: 'announced', audienceZh: '所有付费用户', productsZh: 'Codex' },
    schedule: { through: iso(NOW + 2 * HOUR), label: '今晚 20:00' },
    posts: [
      {
        id: 'p1',
        author: 'thsottiaux',
        publishedAt: baseAt,
        text: '今晚临时重置。',
        url: 'https://x.com/thsottiaux/status/900',
      },
    ],
    ...overrides,
  };
}

function seedResetMonitorState(filePath, { codex = [], antigravity = [] } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 2,
        platforms: {
          codex: { events: codex },
          antigravity: { events: antigravity },
        },
        codexBaseline: { '5h': null, '7d': null },
        localEvents: [],
      },
      null,
      2,
    ),
    'utf8',
  );
}

test('selectUpcomingDirectReset filters announced direct_reset only, picks soonest, and formats GMT+8 short labels', () => {
  const soon = selectUpcomingDirectReset(
    [
      pendingResetEvent({ id: 'later', schedule: { through: iso(NOW + 3 * DAY), label: 'later' } }),
      pendingResetEvent({ id: 'soon', schedule: { through: iso(NOW + 2 * HOUR), label: '今晚 20:00' } }),
      pendingResetEvent({ id: 'credit', type: 'reset_credit', schedule: { through: iso(NOW + HOUR) } }),
      pendingResetEvent({
        id: 'confirmed',
        status: 'confirmed',
        confirmed: true,
        presentation: { status: 'confirmed' },
        schedule: { through: iso(NOW + HOUR) },
      }),
      pendingResetEvent({ id: 'dismissed', dismissed: true, schedule: { through: iso(NOW + HOUR) } }),
      pendingResetEvent({ id: 'expired', schedule: { through: iso(NOW - HOUR) } }),
      null,
    ],
    NOW,
  );
  assert.equal(soon.id, 'soon');
  assert.equal(soon.type, 'direct_reset');
  assert.equal(soon.status, 'announced');
  assert.equal(soon.shortLabelZh, '今16:00');
  assert.equal(soon.shortLabelEn, 'Today 16:00');
  assert.equal(soon.deadlineAt, iso(NOW + 2 * HOUR));
  assert.equal(soon.windowThroughAt, iso(NOW + 2 * HOUR));
  assert.equal(soon.hoursUntil, 2);

  const tomorrow = selectUpcomingDirectReset(
    [pendingResetEvent({ id: 'tomorrow', schedule: { through: iso(NOW + DAY), label: '明天' } })],
    NOW,
  );
  assert.equal(tomorrow.shortLabelZh, '明14:00');
  assert.equal(tomorrow.shortLabelEn, 'Tmr 14:00');

  const later = selectUpcomingDirectReset(
    [pendingResetEvent({ id: 'later', schedule: { through: iso(NOW + 3 * DAY), label: 'later' } })],
    NOW,
  );
  assert.equal(later.shortLabelZh, '12/19 14:00');
  assert.equal(later.shortLabelEn, '12/19 14:00');

  const fromEstimate = selectUpcomingDirectReset(
    [
      pendingResetEvent({
        id: 'estimate',
        schedule: null,
        estimate: { from: iso(NOW + HOUR), through: iso(NOW + 3 * HOUR), label: '约3小时后' },
      }),
    ],
    NOW,
  );
  assert.equal(fromEstimate.id, 'estimate');
  assert.equal(fromEstimate.deadlineAt, iso(NOW + 3 * HOUR));
  assert.equal(fromEstimate.windowFromAt, iso(NOW + HOUR));
  assert.equal(fromEstimate.timingText, '约3小时后');

  const fromEventAt = selectUpcomingDirectReset(
    [
      pendingResetEvent({
        id: 'eventat',
        schedule: null,
        estimate: null,
        eventAt: iso(NOW + 4 * HOUR),
        createdAt: iso(NOW + 4 * HOUR),
        updatedAt: iso(NOW + 4 * HOUR),
      }),
    ],
    NOW,
  );
  assert.equal(fromEventAt.id, 'eventat');
  assert.equal(fromEventAt.deadlineAt, iso(NOW + 4 * HOUR));

  assert.equal(selectUpcomingDirectReset([pendingResetEvent({ id: 'old' })], NOW + 10 * DAY), null);
  assert.equal(selectUpcomingDirectReset(null, NOW), null);
});

test('getUpcomingDirectResets reads local state only without network calls and excludes non-direct/non-announced events', () => {
  const filePath = monitorPath();
  seedResetMonitorState(filePath, {
    codex: [
      pendingResetEvent({
        id: 'gpt-pending',
        platform: 'codex',
        schedule: { from: iso(NOW + HOUR), through: iso(NOW + 2 * HOUR), label: '今晚 20:00' },
      }),
      pendingResetEvent({
        id: 'gpt-credit',
        platform: 'codex',
        type: 'reset_credit',
        schedule: { through: iso(NOW + HOUR) },
      }),
      pendingResetEvent({
        id: 'gpt-dismissed',
        platform: 'codex',
        dismissed: true,
        schedule: { through: iso(NOW + HOUR) },
      }),
      pendingResetEvent({
        id: 'gpt-confirmed',
        platform: 'codex',
        status: 'confirmed',
        confirmed: true,
        presentation: { status: 'confirmed' },
        schedule: { through: iso(NOW + HOUR) },
      }),
      pendingResetEvent({
        id: 'gpt-expired',
        platform: 'codex',
        schedule: { through: iso(NOW - HOUR) },
      }),
    ],
    antigravity: [
      pendingResetEvent({
        id: 'agy-confirmed',
        platform: 'antigravity',
        status: 'confirmed',
        confirmed: true,
        presentation: { status: 'confirmed' },
        schedule: { through: iso(NOW + HOUR) },
      }),
      pendingResetEvent({
        id: 'agy-pending',
        platform: 'antigravity',
        title: 'AGY 临时重置',
        schedule: { through: iso(NOW + DAY), label: '明天' },
      }),
    ],
  });

  let fetchCalls = 0;
  const monitor = createResetMonitor({
    filePath,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('network should not be called');
    },
    nowFn: () => NOW,
  });

  const out = monitor.getUpcomingDirectResets({ nowMs: NOW });
  assert.equal(fetchCalls, 0);
  assert.equal(out.gpt.id, 'gpt-pending');
  assert.equal(out.gpt.platform, 'codex');
  assert.equal(out.gpt.type, 'direct_reset');
  assert.equal(out.gpt.status, 'announced');
  assert.equal(out.gpt.scope, '所有付费用户');
  assert.equal(out.gpt.audienceZh, '所有付费用户');
  assert.equal(out.gpt.productsZh, 'Codex');
  assert.equal(out.gpt.title, '今晚临时重置');
  assert.equal(out.gpt.summaryZh, '今晚临时重置');
  assert.equal(out.gpt.sourceUrl, 'https://x.com/thsottiaux/status/900');
  assert.equal(out.gpt.timingText, '今晚 20:00');
  assert.equal(out.gpt.deadlineAt, iso(NOW + 2 * HOUR));
  assert.equal(out.gpt.windowFromAt, iso(NOW + HOUR));
  assert.equal(out.gpt.windowThroughAt, iso(NOW + 2 * HOUR));
  assert.equal(out.gpt.shortLabelZh, '今16:00');
  assert.equal(out.gpt.shortLabelEn, 'Today 16:00');
  assert.equal(out.gpt.hoursUntil, 2);

  assert.equal(out.agy.id, 'agy-pending');
  assert.equal(out.agy.platform, 'antigravity');
  assert.equal(out.agy.shortLabelZh, '明14:00');
  assert.equal(out.agy.shortLabelEn, 'Tmr 14:00');

  const expired = monitor.getUpcomingDirectResets({ nowMs: NOW + 10 * DAY });
  assert.equal(expired.gpt, null);
  assert.equal(expired.agy, null);
  assert.equal(fetchCalls, 0);
});

test('selectUpcomingDirectReset excludes likely_completed, filters mismatched scope, pairs timing window and reads lock-free', () => {
  const events = [
    {
      id: 'likely-done',
      platform: 'codex',
      type: 'direct_reset',
      status: 'announced',
      presentationStatus: 'likely_completed',
      confirmed: false,
      dismissed: false,
      scope: '',
      eventAt: iso(NOW + HOUR),
    },
    {
      id: 'business-only',
      platform: 'codex',
      type: 'direct_reset',
      status: 'announced',
      presentationStatus: 'announced',
      confirmed: false,
      dismissed: false,
      scope: 'Business',
      eventAt: iso(NOW + 2 * HOUR),
    },
    {
      id: 'all-users-paired',
      platform: 'codex',
      type: 'direct_reset',
      status: 'announced',
      presentationStatus: 'announced',
      confirmed: false,
      dismissed: false,
      scope: '',
      timingText: '',
      schedule: { from: iso(NOW + 4 * HOUR), through: iso(NOW + 6 * HOUR) },
      estimate: { from: iso(NOW + HOUR), through: iso(NOW + 3 * HOUR) },
    },
  ];

  // For a Plus user, likely_completed and Business-only are excluded; schedule from/through stay paired.
  const plusMatch = selectUpcomingDirectReset(events, NOW, { planType: 'plus' });
  assert.equal(plusMatch.id, 'all-users-paired');
  assert.equal(plusMatch.windowFromAt, iso(NOW + 4 * HOUR));
  assert.equal(plusMatch.windowThroughAt, iso(NOW + 6 * HOUR));
  assert.match(plusMatch.timingText, /^北京时间 /);

  // For a Business user, the earlier Business-only announcement matches.
  const bizMatch = selectUpcomingDirectReset(events, NOW, { planType: 'business' });
  assert.equal(bizMatch.id, 'business-only');

  // Lock-free read still serves in-memory state even if a fresh lock file exists on disk.
  const filePath = monitorPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 2,
      platforms: {
        codex: { events: [events[2]], activities: [], monitor: null, outage: null },
        antigravity: { events: [], activities: [], monitor: null, outage: null },
      },
      codexBaseline: { '5h': null, '7d': null },
      localEvents: [],
    }),
    'utf8',
  );
  const monitor = createResetMonitor({
    filePath,
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
    nowFn: () => NOW,
  });
  // Seed a fresh lock file to simulate contention; getUpcomingDirectResets must not block or throw.
  fs.writeFileSync(`${filePath}.lock`, 'busy', 'utf8');
  const start = Date.now();
  const out = monitor.getUpcomingDirectResets({ nowMs: NOW, planTypes: { gpt: 'plus' } });
  const elapsed = Date.now() - start;
  assert.equal(out.gpt?.id, 'all-users-paired');
  assert.ok(elapsed < 150, `lock-free read should not busy-wait (took ${elapsed}ms)`);
});
