import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  DEFAULT_DIAG_THRESHOLDS,
  analyzeConversationCalls,
  buildAgyPoolWindows,
  buildQuotaSourceBadge,
  calcBarFillPct,
  classifyDropAdvice,
  collectCodexDiagConversations,
  collectOpenCodeDiagConversations,
  computeQuotaPace,
  estimateCacheWasteUsd,
  estimateDiagCallCost,
  fetchAgyDiagData,
  fmtDurSec,
  formatCodexPlanBadge,
  formatQuotaForecast,
  getDiagModelContextWindow,
  normalizeDiagScope,
  queryHubDiagnostics,
  resolveDiagModelPricing,
} from '../sidecar/lib/hub-diag.mjs';

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const NOW_SEC = Math.floor(NOW / 1000);
const DAY = 86400;
const FAKE_KEY = 'sk-hub-diag-secret-must-not-leak';

function jsonl(entries) {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

function makeTmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-hub-diag-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  });
  return root;
}

/* ------------------------------------------------------------------ */
/* Pure math: computeQuotaPace / fmtDurSec / calcBarFillPct            */
/* ------------------------------------------------------------------ */

test('DEFAULT_DIAG_THRESHOLDS matches chuanban-diag', () => {
  assert.deepEqual(DEFAULT_DIAG_THRESHOLDS, {
    maxIntervalSec: 300,
    minContextTok: 16000,
    minCacheRate: 0.5,
    maxDropPct: 0.3,
  });
});

test('fmtDurSec formats minutes, hours, days in zh/en', () => {
  assert.equal(fmtDurSec(30), '<1分钟');
  assert.equal(fmtDurSec(30, true), '<1m');
  assert.equal(fmtDurSec(90), '1分钟');
  assert.equal(fmtDurSec(3600), '1h');
  assert.equal(fmtDurSec(5400), '1h 30m');
  assert.equal(fmtDurSec(90000), '1天 1h');
  assert.equal(fmtDurSec(90000, true), '1d 1h');
  assert.equal(fmtDurSec(86400 * 2), '2天');
  assert.equal(fmtDurSec(null), '--');
});

test('computeQuotaPace: 5h healthy mid-window with marker at 50%', () => {
  const p = computeQuotaPace({
    remainingFraction: 0.8,
    resetSec: NOW_SEC + 9000,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(p.status, 'healthy');
  assert.equal(p.level, 'ok');
  assert.equal(p.markerPct, 50);
  assert.equal(p.timeLeftSec, 9000);
  assert.equal(p.elapsedSec, 9000);
  assert.equal(p.usedPct, 20);
  assert.equal(p.projectedAtResetPct, 60);
  assert.equal(p.exhaustInSec, 36000);
  assert.ok(p.safePerDayPct > 0);
  assert.ok(p.safePerHourPct > 0);
});

test('computeQuotaPace: 5h exhaust crit flags early-by seconds', () => {
  const p = computeQuotaPace({
    remainingFraction: 0.2,
    resetSec: NOW_SEC + 9000,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(p.status, 'exhaust');
  assert.equal(p.level, 'crit');
  assert.equal(p.exhaustInSec, 2250);
  assert.equal(p.earlyBySec, 6750);
});

test('computeQuotaPace: 5h exhaust warn when burn is fast but reserve is high', () => {
  const p = computeQuotaPace({
    remainingFraction: 0.9,
    resetSec: NOW_SEC + 17100,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(p.status, 'exhaust');
  assert.equal(p.level, 'warn');
  assert.equal(p.exhaustInSec, 8100);
  assert.equal(p.earlyBySec, 9000);
});

test('computeQuotaPace: 7d healthy and weekly exhaust crit', () => {
  const healthy = computeQuotaPace({
    remainingFraction: 0.6,
    resetSec: NOW_SEC + 302400,
    windowSec: 604800,
    nowSec: NOW_SEC,
  });
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.level, 'ok');
  assert.equal(healthy.markerPct, 50);
  assert.equal(healthy.projectedAtResetPct, 20);

  const crit = computeQuotaPace({
    remainingFraction: 0.05,
    resetSec: NOW_SEC + 302400,
    windowSec: 604800,
    nowSec: NOW_SEC,
  });
  assert.equal(crit.status, 'exhaust');
  assert.equal(crit.level, 'crit');
});

test('computeQuotaPace: 7d weekly warn inside the first 12h', () => {
  const p = computeQuotaPace({
    remainingFraction: 0.9,
    resetSec: NOW_SEC + (604800 - 3600),
    windowSec: 604800,
    nowSec: NOW_SEC,
  });
  assert.equal(p.status, 'exhaust');
  assert.equal(p.level, 'warn');
  assert.equal(p.elapsedSec, 3600);
});

test('computeQuotaPace: 30d monthly healthy but warn when projected <10%', () => {
  const p = computeQuotaPace({
    remainingFraction: 0.5,
    resetSec: NOW_SEC + 1296000,
    windowSec: 2592000,
    nowSec: NOW_SEC,
  });
  assert.equal(p.status, 'healthy');
  assert.equal(p.level, 'warn');
  assert.equal(p.projectedAtResetPct, 0);
  assert.equal(p.markerPct, 50);
});

test('computeQuotaPace: idle / resetting / exhausted / early / blocked / unknown', () => {
  const idle = computeQuotaPace({
    remainingFraction: 1,
    resetSec: 0,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(idle.status, 'idle');
  assert.equal(idle.level, 'muted');
  assert.equal(idle.markerPct, null);

  const resetting = computeQuotaPace({
    remainingFraction: 1,
    resetSec: NOW_SEC - 10,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(resetting.status, 'resetting');
  assert.equal(resetting.markerPct, 0);
  assert.equal(resetting.projectedAtResetPct, 100);

  const exhausted = computeQuotaPace({
    remainingFraction: 0,
    resetSec: NOW_SEC + 1000,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(exhausted.level, 'crit');
  assert.equal(exhausted.markerPct, 5.6);
  assert.equal(exhausted.earlyBySec, 1000);

  const early = computeQuotaPace({
    remainingFraction: 1,
    resetSec: NOW_SEC + 17800,
    windowSec: 18000,
    nowSec: NOW_SEC,
  });
  assert.equal(early.status, 'early');
  assert.equal(early.level, 'ok');

  const blocked = computeQuotaPace({
    remainingFraction: 0.5,
    resetSec: NOW_SEC + 9000,
    windowSec: 18000,
    nowSec: NOW_SEC,
    blockedByWeekly: true,
  });
  assert.equal(blocked.status, 'blocked_by_weekly');
  assert.equal(blocked.level, 'muted');
  assert.equal(blocked.markerPct, null);

  const unknown = computeQuotaPace({ remainingFraction: Number.NaN, resetSec: 0 });
  assert.equal(unknown.status, 'unknown');
});

test('formatQuotaForecast returns exact chuanban Chinese badges', () => {
  const badge = (p, opts) => formatQuotaForecast(p, opts)?.badge;
  const weeklyOpts = { isWeekly: true };

  assert.equal(badge({ status: 'blocked_by_weekly' }, weeklyOpts), '暂不可用');
  assert.equal(badge({ status: 'resetting' }, weeklyOpts), '即将重置');
  assert.equal(badge({ status: 'idle' }, weeklyOpts), '未开始');
  assert.equal(badge({ status: 'exhausted' }, weeklyOpts), '已用完');
  assert.equal(badge({ status: 'early' }, weeklyOpts), '刚重置');
  assert.equal(badge({ status: 'exhaust', level: 'warn', usedPct: 10, elapsedSec: 3600, safePerDayPct: 3 }, weeklyOpts), '近期消耗较快');
  assert.equal(
    badge(
      { status: 'exhaust', level: 'crit', exhaustInSec: 1000, safePerDayPct: 5 },
      weeklyOpts,
    ),
    '预计提前用完',
  );
  assert.equal(
    badge({ status: 'exhaust', level: 'warn', exhaustInSec: 1000, earlyBySec: 200 }, { isWeekly: false }),
    '消耗偏快',
  );
  assert.equal(
    badge({ status: 'exhaust', level: 'crit', exhaustInSec: 1000, earlyBySec: 200 }, { isWeekly: false }),
    '预计提前用完',
  );
  assert.equal(badge({ status: 'healthy', level: 'warn', projectedAtResetPct: 3 }, weeklyOpts), '余量偏紧');
  assert.equal(badge({ status: 'healthy', level: 'ok', projectedAtResetPct: 60 }, weeklyOpts), '额度充裕');
  assert.equal(badge({ status: 'healthy', level: 'ok', projectedAtResetPct: 60 }, { isWeekly: true, en: true }), 'Plenty');
  assert.equal(formatQuotaForecast(null), null);
  assert.equal(formatQuotaForecast({ status: 'unknown' }), null);
});

test('calcBarFillPct clamps to [0,2..100]', () => {
  assert.equal(calcBarFillPct(0), 0);
  assert.equal(calcBarFillPct(-5), 0);
  assert.equal(calcBarFillPct(1), 2);
  assert.equal(calcBarFillPct(50), 50);
  assert.equal(calcBarFillPct(150), 100);
  assert.equal(calcBarFillPct(Number.NaN), 0);
});

test('normalizeDiagScope accepts only all/gpt/opc', () => {
  assert.equal(normalizeDiagScope('GPT'), 'gpt');
  assert.equal(normalizeDiagScope('opc'), 'opc');
  assert.equal(normalizeDiagScope('all'), 'all');
  assert.equal(normalizeDiagScope('nope'), 'all');
});

/* ------------------------------------------------------------------ */
/* Pricing & context windows                                           */
/* ------------------------------------------------------------------ */

test('resolveDiagModelPricing covers GPT, o3/o4, DeepSeek, fallback', () => {
  assert.deepEqual(resolveDiagModelPricing('gpt-6.3-astra', 'GPT'), {
    in: 8,
    cache: 0.4,
    out: 40,
    approx: false,
  });
  assert.deepEqual(resolveDiagModelPricing('gpt-5.2', 'GPT'), {
    in: 1.25,
    cache: 0.125,
    out: 10,
    approx: false,
  });
  assert.deepEqual(resolveDiagModelPricing('o3-mini', 'GPT'), {
    in: 2,
    cache: 0.5,
    out: 8,
    approx: false,
  });
  const peakTs = Date.parse('2026-12-15T02:00:00.000Z'); // Beijing 10:00 weekday peak
  assert.deepEqual(resolveDiagModelPricing('deepseek-v4.1-flash', 'OPC · Go', { timestampMs: peakTs }), {
    in: 0.3,
    cache: 0.006,
    out: 1.2,
    approx: false,
  });
  assert.deepEqual(resolveDiagModelPricing('claude-sonnet-5', 'Claude'), {
    in: 2,
    cache: 0.2,
    out: 10,
    approx: false,
  });
  assert.deepEqual(resolveDiagModelPricing('gemini-4-neon', 'Gemini'), {
    in: 3,
    cache: 0.15,
    out: 15,
    approx: false,
  });
  assert.deepEqual(resolveDiagModelPricing('totally-unknown-model', 'GPT'), {
    in: 1.0,
    cache: 0.1,
    out: 4.0,
    approx: true,
  });
});

test('estimateDiagCallCost and estimateCacheWasteUsd match 1:1 math', () => {
  const cost = estimateDiagCallCost({
    inTok: 1_000_000,
    cacheRead: 1_000_000,
    outTok: 1_000_000,
    model: 'gpt-6.3-astra',
    pool: 'GPT',
    timestampMs: NOW_SEC * 1000,
  });
  // inTok + cacheRead = 2M > 272k long-context threshold -> 16 / 0.8 / 60
  assert.equal(cost.longContextApplied, true);
  assert.equal(cost.inCostUsd, 16);
  assert.equal(cost.cacheCostUsd, 0.8);
  assert.equal(cost.outCostUsd, 60);
  assert.equal(cost.costUsd, 76.8);

  assert.equal(estimateCacheWasteUsd(1_000_000, cost.rate), 15.2);
  assert.equal(estimateCacheWasteUsd(0, cost.rate), 0);
  assert.equal(estimateCacheWasteUsd(-1, cost.rate), 0);
});

test('getDiagModelContextWindow maps GPT/DeepSeek/Claude/Gemini/OSS and honors session meta', () => {
  assert.equal(getDiagModelContextWindow('gpt-6.3-astra', 'GPT'), 400000);
  assert.equal(getDiagModelContextWindow('gpt-6.3-astra', 'GPT', { context_window: 200000 }), 200000);
  assert.equal(getDiagModelContextWindow('deepseek-v4.1-flash', 'OPC · Go'), 128000);
  assert.equal(getDiagModelContextWindow('claude-sonnet-5', 'Claude'), 200000);
  assert.equal(getDiagModelContextWindow('gemini-4-neon', 'Gemini'), 1000000);
  assert.equal(getDiagModelContextWindow('gpt-oss-120b', 'Gemini'), 128000);
  assert.equal(getDiagModelContextWindow('unknown-model', 'GPT'), 128000);
});

/* ------------------------------------------------------------------ */
/* classifyDropAdvice                                                  */
/* ------------------------------------------------------------------ */

test('classifyDropAdvice returns the exact Chinese diagnostics for each case', () => {
  for (const code of ['near_ttl', 'prefix_reset', 'ctx_shift', 'partial_invalidation']) {
    const advice = classifyDropAdvice({ diagStatus: 'cache_drop', dropHintCode: code });
    assert.ok(advice.length > 10, `advice for ${code}`);
  }
  assert.match(classifyDropAdvice({ diagStatus: 'cache_drop', dropHintCode: 'near_ttl' }), /缓存有效期/);
  assert.match(classifyDropAdvice({ diagStatus: 'cache_drop', dropHintCode: 'prefix_reset' }), /前缀/);
  assert.match(classifyDropAdvice({ diagStatus: 'cache_drop', dropHintCode: 'ctx_shift' }), /跳变/);
  assert.match(classifyDropAdvice({ diagStatus: 'cache_drop', dropHintCode: 'partial_invalidation' }), /部分缓存前缀失效/);
  assert.match(classifyDropAdvice({ diagReason: 'context_expansion' }), /并非真正掉缓存/);
  assert.match(classifyDropAdvice({ kind: 'compaction' }), /上下文压缩步骤/);
  assert.match(classifyDropAdvice({ diagStatus: 'post_compaction' }), /预期重置/);
  assert.equal(classifyDropAdvice({ diagStatus: 'normal' }), '');
  assert.equal(classifyDropAdvice(null), '');
  assert.match(
    classifyDropAdvice({ diagStatus: 'cache_drop', dropHintCode: 'near_ttl' }, true),
    /prompt-cache TTL/,
  );
});

/* ------------------------------------------------------------------ */
/* analyzeConversationCalls                                            */
/* ------------------------------------------------------------------ */

function makeCall(overrides = {}) {
  return {
    kind: 'regular',
    stepIdx: 0,
    gIdx: 0,
    ts: NOW_SEC,
    model: 'gpt-6.3-astra',
    pool: 'GPT',
    inTok: 0,
    cacheRead: 0,
    outTok: 0,
    reqId: 'r',
    ...overrides,
  };
}

test('analyzeConversationCalls flags cold_start, model_switch and normal flow', () => {
  const cold = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 100, inTok: 1000, cacheRead: 9000, reqId: 'a' }),
  ]);
  assert.equal(cold.length, 1);
  assert.equal(cold[0].diagStatus, 'cold_start');
  assert.equal(cold[0].ctxTok, 10000);
  assert.equal(cold[0].cacheRate, 0.9);
  assert.equal(cold[0].approxCost, false);
  assert.equal(cold[0].adviceZh, '');

  const switched = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 100, model: 'gpt-6.3-astra', reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 40, model: 'gpt-5.2', reqId: 'b' }),
  ]);
  assert.equal(switched[1].diagStatus, 'model_switch');
});

test('analyzeConversationCalls detects cache_drop with lostCacheTok/wasteUsd/advice', () => {
  const analyzed = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 120, inTok: 1000, cacheRead: 19000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, inTok: 19000, cacheRead: 1000, reqId: 'b' }),
  ]);
  const drop = analyzed[1];
  assert.equal(drop.diagStatus, 'cache_drop');
  assert.equal(drop.diagReason, 'low_and_drop');
  assert.equal(drop.dropHintCode, 'partial_invalidation');
  assert.equal(drop.prevCacheRate, 0.95);
  assert.equal(drop.lostCacheTok, 19000);
  assert.ok(Math.abs(drop.wasteUsd - 0.1444) < 1e-9);
  assert.match(drop.adviceZh, /部分缓存前缀失效/);
  assert.equal(drop.deltaSec, 60);
});

test('analyzeConversationCalls hint codes: near_ttl / prefix_reset / ctx_shift', () => {
  const nearTtl = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 300, inTok: 1000, cacheRead: 19000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, inTok: 19000, cacheRead: 1000, reqId: 'b' }),
  ]);
  assert.equal(nearTtl[1].dropHintCode, 'near_ttl');

  const prefixReset = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 120, inTok: 1000, cacheRead: 19000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, inTok: 20000, cacheRead: 0, reqId: 'b' }),
  ]);
  assert.equal(prefixReset[1].dropHintCode, 'prefix_reset');

  const ctxShift = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 120, inTok: 2000, cacheRead: 38000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, inTok: 19000, cacheRead: 1000, reqId: 'b' }),
  ]);
  assert.equal(ctxShift[1].dropHintCode, 'ctx_shift');
});

test('analyzeConversationCalls marks context_expansion when no cache tokens were lost', () => {
  const analyzed = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 120, inTok: 1000, cacheRead: 19000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, inTok: 30000, cacheRead: 20000, reqId: 'b' }),
  ]);
  const item = analyzed[1];
  assert.equal(item.diagStatus, 'normal');
  assert.equal(item.diagReason, 'context_expansion');
  assert.equal(item.lostCacheTok, 0);
  assert.match(item.adviceZh, /并非真正掉缓存/);
});

test('analyzeConversationCalls handles compaction calls and post_compaction markers', () => {
  const compaction = analyzeConversationCalls([
    makeCall({ kind: 'compaction', stepIdx: 0, ts: NOW_SEC - 200, reqId: 'c' }),
  ]);
  assert.equal(compaction[0].kind, 'compaction');
  assert.equal(compaction[0].diagStatus, 'compaction');
  assert.match(compaction[0].adviceZh, /上下文压缩步骤/);

  const analyzed = analyzeConversationCalls(
    [
      makeCall({ stepIdx: 0, ts: NOW_SEC - 200, inTok: 1000, cacheRead: 9000, reqId: 'a' }),
      makeCall({ stepIdx: 2, ts: NOW_SEC - 100, inTok: 1000, cacheRead: 9000, reqId: 'b' }),
    ],
    [{ stepIdx: 1, ts: NOW_SEC - 150 }],
  );
  assert.equal(analyzed[0].diagStatus, 'cold_start');
  assert.equal(analyzed[1].diagStatus, 'post_compaction');
  assert.match(analyzed[1].adviceZh, /预期重置/);
});

test('analyzeConversationCalls always prices via official API rates, ignoring channel-reported costUsd', () => {
  const analyzed = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 60, inTok: 400, cacheRead: 800, outTok: 80, costUsd: 0.02, reqId: 'a' }),
  ]);
  // gpt-6.3-astra: 400*8/1e6 + 800*0.4/1e6 + 80*40/1e6 = 0.00672
  assert.equal(analyzed[0].costUsd, 0.00672);
  assert.equal(analyzed[0].inCostUsd + analyzed[0].cacheCostUsd + analyzed[0].outCostUsd, 0.00672);
});

test('queryHubDiagnostics collects GPT Codex + OPC SQLite (zero MiniMax), builds scoped cards, pins cycles, and merges AGY cleanly', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { queryHubDiagnostics } = await import('../sidecar/lib/hub-diag.mjs');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-diag-int-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const codexDir = path.join(root, 'codex-secret-path');
  const dataDir = path.join(root, 'data');
  const dbPath = path.join(root, 'opencode.db');
  fs.mkdirSync(dataDir, { recursive: true });

  const codexFile = path.join(codexDir, 'sessions', '2026', '12', 'session-1.jsonl');
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(
    codexFile,
    [
      {
        timestamp: new Date((NOW_SEC - 2000) * 1000).toISOString(),
        type: 'session_meta',
        payload: { id: 'gpt-conv-1', cwd: 'C:\\secret-repo\\alpha-app', context_window: 272000 },
      },
      {
        timestamp: new Date((NOW_SEC - 1995) * 1000).toISOString(),
        type: 'event_msg',
        payload: { type: 'user_message', message: '<environment_context>ignore</environment_context>\nFix cache drop in hub' },
      },
      {
        timestamp: new Date((NOW_SEC - 1800) * 1000).toISOString(),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 25000, cached_input_tokens: 20000, output_tokens: 400, reasoning_output_tokens: 100, total_tokens: 25500 },
        },
      },
      {
        timestamp: new Date((NOW_SEC - 1740) * 1000).toISOString(),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 24000, cached_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 50, total_tokens: 24350 },
        },
      },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8',
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('opc-s1', 'D:\\secret-work\\proj-opc', 'OPC Cache Diag', null);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('opc-sub', 'D:\\secret-work\\proj-opc', 'OPC Subagent', 'opc-s1');
    const insV2 = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const insV1 = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    insV2.run('opc-m1', 'opc-s1', 'assistant', (NOW_SEC - 1200) * 1000, JSON.stringify({
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
      tokens: { input: 2000, cache: { read: 28000, write: 0 }, output: 400, reasoning: 100 },
      cost: 0.02,
      time: { created: (NOW_SEC - 1205) * 1000, completed: (NOW_SEC - 1200) * 1000 },
    }));
    insV2.run('opc-m2', 'opc-s1', 'assistant', (NOW_SEC - 1140) * 1000, JSON.stringify({
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
      tokens: { input: 29000, cache: { read: 0, write: 0 }, output: 300, reasoning: 50 },
      cost: 0.05,
      time: { created: (NOW_SEC - 1146) * 1000, completed: (NOW_SEC - 1140) * 1000 },
    }));
    insV1.run('opc-zen-1', 'opc-sub', (NOW_SEC - 600) * 1000, JSON.stringify({
      role: 'assistant',
      providerID: 'opencode',
      modelID: 'deepseek-v4.1-flash-free',
      tokens: { input: 1000, cache: { read: 4000, write: 0 }, output: 200, reasoning: 0 },
      cost: 0,
    }));
    insV1.run('opc-mm-1', 'opc-sub', (NOW_SEC - 300) * 1000, JSON.stringify({
      role: 'assistant',
      providerID: 'minimax',
      modelID: 'MiniMax-M4',
      tokens: { input: 99999, cache: { read: 0, write: 0 }, output: 9999 },
      cost: 9.99,
    }));
  } finally {
    db.close();
  }

  const gptSnapshot = {
    ok: true,
    planType: 'plus',
    rem5h: 15,
    reset5hAt: new Date((NOW_SEC + 7200) * 1000).toISOString(),
    rem7d: 87,
    reset7dAt: new Date((NOW_SEC + 6 * 86400) * 1000).toISOString(),
  };
  const opcSnapshot = {
    ok: true,
    go: {
      ok: true,
      rolling: { remPct: 81, resetsAt: new Date((NOW_SEC + 10800) * 1000).toISOString() },
      weekly: { remPct: 92, resetsAt: new Date((NOW_SEC + 5 * 86400) * 1000).toISOString() },
      monthly: { remPct: 94, resetsAt: new Date((NOW_SEC + 18 * 86400) * 1000).toISOString() },
    },
    zen: { ok: true, dailyRequests: 4, weeklyRequests: 23, monthlyRequests: 26, todayTokens: 4120000 },
  };
  const agyOverview = {
    available: true,
    upstreamSource: 'cdp',
    tier: 'Google AI Pro',
    pools: {
      gemini: {
        windows: {
          '5h': { available: true, remPct: 82, resetAt: new Date((NOW_SEC + 10800) * 1000).toISOString() },
          '7d': { available: true, remPct: 55, resetAt: new Date((NOW_SEC + 5 * 86400) * 1000).toISOString() },
        },
      },
      claude: {
        windows: {
          '5h': { available: true, remPct: 100, resetAt: null },
          '7d': { available: true, remPct: 100, resetAt: null },
        },
      },
    },
  };
  const agyQueryPaths = [];
  const agyEmbed = {
    getStatus: () => ({ diag: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') {
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.12, mode: 'auto', stale: false } }) };
      }
      agyQueryPaths.push(apiPath);
      return {
        status: 200,
        body: JSON.stringify({
          poolWindowStats: { 'Gemini:weekly': { costUsd: 52.3, calls: 668 }, 'Gemini:5h': { costUsd: 1.39, calls: 19 } },
          items: [{
            cid: 'agy-1', title: 'AGY Session', projectName: 'agy-proj', projectKey: 'agy-pk',
            source: 'desktop', model: 'Gemini 4 Neon (High)', pool: 'Gemini',
            ts: NOW_SEC - 300, stepIdx: 1, inTok: 3000, cacheRead: 40000, outTok: 500,
            thinkTok: 200, respTok: 300, ctxTok: 43000, totalTok: 43500,
            cacheRate: 40000 / 43000, deltaSec: 20, diagStatus: 'normal', costUsd: 0.04,
          }],
        }),
      };
    },
  };

  const nowMs = NOW_SEC * 1000;
  const gptDiag = await queryHubDiagnostics({
    scope: 'gpt', rangePreset: '1h', codexDir, dataDir, openCodeDbPath: dbPath,
    gptSnapshot, resetCards: [{ id: 'c1', status: 'active', expired: false, label: 'Card' }], nowMs,
  });
  assert.equal(gptDiag.scope, 'gpt');
  assert.equal(gptDiag.quotaCards.length, 1);
  assert.equal(gptDiag.quotaCards[0].title, 'Codex');
  assert.equal(gptDiag.quotaCards[0].tierBadge, 'ChatGPT Plus');
  assert.equal(gptDiag.quotaCards[0].resetCardBadge, '1 张重置卡');
  assert.equal(gptDiag.quotaCards[0].bars.length, 2);
  assert.equal(gptDiag.summary.totalCalls, 2);
  assert.equal(gptDiag.summary.cacheDropCalls, 1);
  assert.equal(gptDiag.items[0].title, 'Fix cache drop in hub');
  assert.deepEqual(gptDiag.quotaSourceBadge, {
    label: 'JSONL',
    tooltip: '实时配额来源：只读扫描 Codex 本地会话日志（JSONL）',
  });

  const opcDiag = await queryHubDiagnostics({
    scope: 'opc', rangePreset: '1h', codexDir, dataDir, openCodeDbPath: dbPath,
    opcSnapshot, nowMs,
  });
  assert.equal(opcDiag.scope, 'opc');
  assert.equal(opcDiag.quotaCards.length, 2);
  assert.equal(opcDiag.quotaCards[0].title, 'OpenCode · Go');
  assert.equal(opcDiag.quotaCards[0].tierBadge, 'OpenCode Go');
  assert.equal(opcDiag.quotaCards[0].bars.length, 3);
  assert.equal(opcDiag.quotaCards[1].title, 'OpenCode · Zen');
  assert.equal(opcDiag.quotaCards[1].tierBadge, 'OpenCode Zen');
  assert.equal(opcDiag.quotaCards[1].zenSummary.dailyRequests, 4);
  assert.equal(opcDiag.summary.totalCalls, 3);
  assert.equal(opcDiag.summary.cacheDropCalls, 1);
  assert.equal(JSON.stringify(opcDiag).toLowerCase().includes('minimax'), false);
  assert.deepEqual(opcDiag.quotaSourceBadge, {
    label: 'API+CLI',
    tooltip: '实时配额来源：OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
  });

  const allDiag = await queryHubDiagnostics({
    scope: 'all', rangePreset: '1h', codexDir, dataDir, openCodeDbPath: dbPath,
    embedManager: agyEmbed, gptSnapshot, opcSnapshot, agyOverview, nowMs,
  });
  assert.equal(allDiag.fx.rate, 7.12);
  assert.equal(allDiag.quotaCards.length, 5);
  assert.equal(allDiag.quotaCards[0].weekCalls, 668);
  assert.equal(allDiag.quotaCards[0].weekCostUsd, 52.3);
  assert.equal(agyQueryPaths.length, 1);
  const parsedPoolWin = JSON.parse(new URL(`http://x${agyQueryPaths[0]}`).searchParams.get('poolWindows') || '[]');
  assert.deepEqual(parsedPoolWin, [
    { key: 'Gemini:weekly', pool: 'Gemini', sinceSec: NOW_SEC + 5 * 86400 - 7 * 86400 },
    { key: 'Gemini:5h', pool: 'Gemini', sinceSec: NOW_SEC + 10800 - 5 * 3600 },
  ]);
  assert.deepEqual(allDiag.quotaSourceBadge, {
    label: 'CDP · JSONL · API+CLI',
    tooltip: '实时配额来源：Antigravity (CDP) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
  });
  assert.deepEqual(
    allDiag.quotaCards.map((c) => [c.title, c.tierBadge]),
    [
      ['Antigravity · Gemini', 'Google AI Pro'],
      ['Antigravity · Claude & GPT', 'Google AI Pro'],
      ['Codex', 'ChatGPT Plus'],
      ['OpenCode · Go', 'OpenCode Go'],
      ['OpenCode · Zen', 'OpenCode Zen'],
    ],
  );
  assert.equal(allDiag.summary.totalCalls, 6);
  assert.deepEqual(
    allDiag.quotaCards.map((c) => c.poolKey),
    ['Gemini', 'Claude', 'GPT', 'OPC · Go', 'OPC · Zen'],
    'internal poolKey filter keys must stay backward-compatible',
  );
  const agyDiagItem = allDiag.items.find((it) => it.cid === 'agy-1');
  assert.equal(agyDiagItem.poolLabel, 'Antigravity · Gemini');
  assert.equal(agyDiagItem.sourceLabel, 'Antigravity 桌面');
  const opcDiagItems = allDiag.items.filter(
    (it) => it.sourceLabel === 'OpenCode · Go' || it.sourceLabel === 'OpenCode · Zen',
  );
  assert.deepEqual(
    [...new Set(opcDiagItems.map((it) => it.sourceLabel))].sort(),
    ['OpenCode · Go', 'OpenCode · Zen'],
  );
  assert.equal(opcDiagItems.every((it) => it.pool === 'OPC · Go' || it.pool === 'OPC · Zen'), true);
  const rawJson = JSON.stringify(allDiag);
  assert.equal(rawJson.includes('codex-secret-path'), false);
  assert.equal(rawJson.includes('secret-work'), false);
  assert.equal(rawJson.includes('secret-repo'), false);

  const degradedAll = await queryHubDiagnostics({
    scope: 'all', rangePreset: '1h', codexDir, dataDir, openCodeDbPath: dbPath,
    embedManager: { getStatus: () => ({ diag: { installed: false } }) },
    gptSnapshot, opcSnapshot, nowMs,
  });
  assert.equal(degradedAll.degradedSources.includes('agy'), true);
  assert.equal(degradedAll.summary.totalCalls, 5);
});

test('formatCodexPlanBadge and unavailable tierBadge behavior across plans', async (t) => {
  assert.equal(formatCodexPlanBadge('plus'), 'ChatGPT Plus');
  assert.equal(formatCodexPlanBadge('PRO'), 'ChatGPT Pro');
  assert.equal(formatCodexPlanBadge('team'), 'ChatGPT Team');
  assert.equal(formatCodexPlanBadge('enterprise'), 'ChatGPT Enterprise');
  assert.equal(formatCodexPlanBadge('free'), 'ChatGPT Free');
  assert.equal(formatCodexPlanBadge('edu'), 'ChatGPT Edu');
  assert.equal(formatCodexPlanBadge('go'), 'ChatGPT Go');
  assert.equal(formatCodexPlanBadge('chatgpt plus'), 'ChatGPT Plus');
  assert.equal(formatCodexPlanBadge(''), null);
  assert.equal(formatCodexPlanBadge(null), null);

  const root = makeTmpRoot(t);
  const dataDir = path.join(root, 'data');
  const codexDir = path.join(root, 'codex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const gptOffline = await queryHubDiagnostics({
    scope: 'gpt', rangePreset: '1h', codexDir, dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    gptSnapshot: { ok: false, planType: 'plus', error: 'no_rate_limits' },
    nowMs: NOW,
  });
  assert.equal(gptOffline.quotaCards[0].tierBadge, null);

  const opcOffline = await queryHubDiagnostics({
    scope: 'opc', rangePreset: '1h', codexDir, dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    opcSnapshot: { ok: false, go: { ok: false, error: 'missing_api_key' }, zen: { ok: false, error: 'offline' } },
    nowMs: NOW,
  });
  assert.equal(opcOffline.quotaCards[0].tierBadge, null);
  assert.equal(opcOffline.quotaCards[1].tierBadge, null);
});

test('UI and CSS contract: neutral .diag-badge, pool dot colors, and scope-aware tier badges', () => {
  const hubCss = fs.readFileSync(new URL('../sidecar/ui/hub.css', import.meta.url), 'utf8');
  const hubJs = fs.readFileSync(new URL('../sidecar/ui/hub.js', import.meta.url), 'utf8');

  const diagBadgeBlock = hubCss.match(/\.diag-badge\s*\{[\s\S]*?\}/)?.[0] || '';
  assert.ok(diagBadgeBlock.includes('var(--diag-sidebar)'), '.diag-badge should use neutral --diag-sidebar background');
  assert.ok(diagBadgeBlock.includes('var(--diag-muted)'), '.diag-badge should use neutral --diag-muted color');
  assert.ok(diagBadgeBlock.includes('var(--diag-border)'), '.diag-badge should use --diag-border');
  assert.equal(diagBadgeBlock.includes('var(--diag-tint)'), false);
  assert.equal(diagBadgeBlock.includes('var(--diag-primary)'), false);

  for (const pool of ['Gemini', 'Claude', 'GPT', 'OPC · Go', 'OPC · Zen']) {
    assert.ok(
      hubCss.includes(`[data-pool='${pool}']`) || hubCss.includes(`[data-pool="${pool}"]`),
      `hub.css should define .diag-pool-dot color for ${pool}`,
    );
  }

  const renderDiagQuotaZoneSrc =
    hubJs.match(/function renderDiagQuotaZone\(data\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(renderDiagQuotaZoneSrc, 'hub.js must define renderDiagQuotaZone');
  assert.ok(
    renderDiagQuotaZoneSrc.includes("let headerTier = '';") &&
      renderDiagQuotaZoneSrc.includes("if (scope !== 'all')"),
    'topbar tier badge should stay empty when scope === all',
  );
  assert.ok(
    renderDiagQuotaZoneSrc.includes('diagState.lastTierByScope?.[scope]'),
    'topbar tier badge should fall back to lastTierByScope for non-all scopes while loading',
  );
  assert.ok(
    renderDiagQuotaZoneSrc.includes('diagState.lastTierByScope[scope] = resolvedTier'),
    'topbar tier badge should cache resolved tiers per scope for non-all scopes',
  );
  assert.ok(hubJs.includes("lastTierByScope: { gpt: '', opc: '' }"), 'hub.js should initialize per-scope tier cache');
  assert.ok(hubJs.includes("scope === 'all' && card.tierBadge"), 'card tier badge should render only when scope === all');
  assert.equal(hubJs.includes('Codex Plus'), false, 'hub.js should not hardcode Codex Plus');
  assert.ok(hubJs.includes('data?.quotaSourceBadge'), 'hub.js should consume data?.quotaSourceBadge');
  assert.ok(hubJs.includes('CDP · JSONL · API+CLI'), 'hub.js should include tri-platform channel fallback');
  assert.ok(hubJs.includes("'JSONL'"), 'hub.js should include GPT JSONL channel fallback');
  assert.ok(hubJs.includes("'API+CLI'"), 'hub.js should include OPC API+CLI channel fallback');
  assert.ok(hubJs.includes('diag-badge-tip'), 'hub.js should apply diag-badge-tip class on source badge');
  assert.ok(hubJs.includes('data-tip="${escapeHtml(sourceTooltip'), 'hub.js should render formalized data-tip on source badge');
  assert.ok(hubCss.includes('.diag-badge-tip::after'), 'hub.css should define custom CSS tooltip pseudo-element');
  assert.ok(hubCss.includes('content: attr(data-tip)'), 'hub.css tooltip should read attr(data-tip)');
  assert.ok(hubJs.includes('AbortController'), 'hub.js should abort superseded diag requests');
  assert.ok(hubJs.includes('.diag-local-sec'), 'hub.js should toggle loading state on .diag-local-sec');
  assert.ok(hubJs.includes('切换中…'), 'hub.js should display inline loading text in #qh-diag-total-meta');
  assert.ok(hubCss.includes('.diag-local-sec.is-loading'), 'hub.css should style .diag-local-sec.is-loading');
});

test('buildAgyPoolWindows and buildQuotaSourceBadge handle all channels and fallbacks', () => {
  const g5hReset = new Date((NOW_SEC + 3600) * 1000).toISOString();
  const g7dReset = new Date((NOW_SEC + 4 * DAY) * 1000).toISOString();
  const c5hReset = new Date((NOW_SEC + 7200) * 1000).toISOString();
  const c7dReset = new Date((NOW_SEC + 6 * DAY) * 1000).toISOString();

  assert.deepEqual(
    buildAgyPoolWindows({
      pools: {
        gemini: {
          windows: {
            '5h': { available: true, resetAt: g5hReset },
            '7d': { available: true, resetAt: g7dReset },
          },
        },
        claude: {
          windows: {
            '5h': { available: true, resetAt: c5hReset },
            '7d': { available: true, resetAt: c7dReset },
          },
        },
      },
    }),
    [
      { key: 'Gemini:weekly', pool: 'Gemini', sinceSec: NOW_SEC + 4 * DAY - 7 * DAY },
      { key: 'Gemini:5h', pool: 'Gemini', sinceSec: NOW_SEC + 3600 - 5 * 3600 },
      { key: 'Claude:weekly', pool: 'Claude', sinceSec: NOW_SEC + 6 * DAY - 7 * DAY },
      { key: 'Claude:5h', pool: 'Claude', sinceSec: NOW_SEC + 7200 - 5 * 3600 },
    ],
  );
  assert.deepEqual(buildAgyPoolWindows(null), []);

  assert.deepEqual(
    buildQuotaSourceBadge({ scope: 'all', agyOverview: { available: true, upstreamSource: 'cdp' } }),
    {
      label: 'CDP · JSONL · API+CLI',
      tooltip: '实时配额来源：Antigravity (CDP) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
    },
  );
  assert.deepEqual(
    buildQuotaSourceBadge({ scope: 'all', agyOverview: { available: true, upstreamSource: 'agy-cli' } }),
    {
      label: 'agy CLI · JSONL · API+CLI',
      tooltip: '实时配额来源：Antigravity (agy CLI) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
    },
  );
  assert.deepEqual(
    buildQuotaSourceBadge({ scope: 'all', agyOverview: { available: true, source: 'local_cache', upstreamSource: 'cache' } }),
    {
      label: 'Cache · JSONL · API+CLI',
      tooltip: '实时配额来源：Antigravity (Cache) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
    },
  );
  assert.deepEqual(
    buildQuotaSourceBadge({ scope: 'all', agyOverview: { available: false } }),
    {
      label: 'Antigravity · JSONL · API+CLI',
      tooltip: '实时配额来源：Antigravity (Antigravity) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
    },
  );
  assert.deepEqual(buildQuotaSourceBadge({ scope: 'gpt' }), {
    label: 'JSONL',
    tooltip: '实时配额来源：只读扫描 Codex 本地会话日志（JSONL）',
  });
  assert.deepEqual(buildQuotaSourceBadge({ scope: 'opc' }), {
    label: 'API+CLI',
    tooltip: '实时配额来源：OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
  });
});

test('queryHubDiagnostics merges full AGY summary/facets beyond 200 items, paginates deep pages, filters platform=opc, and caches /api/fx', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const dbPath = path.join(root, 'opencode.db');
  fs.mkdirSync(dataDir, { recursive: true });

  const codexFile = path.join(codexDir, 'sessions', '2026', '12', 's.jsonl');
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(
    codexFile,
    jsonl([
      {
        timestamp: new Date((NOW_SEC - 4000) * 1000).toISOString(),
        type: 'session_meta',
        payload: { id: 'gpt-c1', cwd: 'C:\\work\\proj-gpt' },
      },
      {
        timestamp: new Date((NOW_SEC - 3000) * 1000).toISOString(),
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 },
          costUsd: 0.25,
        },
      },
    ]),
    'utf8',
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('opc-s1', 'D:\\work\\proj-opc', 'OPC Go Session', null);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('opc-s2', 'D:\\work\\proj-opc', 'OPC Zen Session', null);
    const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    ins.run('m-go', 'opc-s1', 'assistant', (NOW_SEC - 205) * 1000, JSON.stringify({
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
      tokens: { input: 1000, cache: { read: 2000, write: 0 }, output: 100, reasoning: 0 },
      cost: 0.1,
    }));
    ins.run('m-zen', 'opc-s2', 'assistant', (NOW_SEC - 206) * 1000, JSON.stringify({
      model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' },
      tokens: { input: 500, cache: { read: 1500, write: 0 }, output: 50, reasoning: 0 },
      cost: 0,
    }));
  } finally {
    db.close();
  }

  const totalAgyItems = 2526;
  const makeAgyItem = (idx) => ({
    cid: `agy-${idx}`,
    title: `AGY #${idx}`,
    projectName: idx % 2 === 0 ? 'proj-alpha' : 'proj-beta',
    projectKey: idx % 2 === 0 ? 'pk-alpha' : 'pk-beta',
    source: idx < 30 ? 'cli' : 'desktop',
    model: 'Gemini 4 Neon (High)',
    pool: 'Gemini',
    ts: NOW_SEC - idx,
    stepIdx: 1,
    inTok: 1000,
    cacheRead: 9000,
    outTok: 200,
    thinkTok: 50,
    respTok: 150,
    ctxTok: 10000,
    totalTok: 10200,
    cacheRate: 0.9,
    deltaSec: 10,
    diagStatus: idx === 5 ? 'cache_drop' : 'normal',
    costUsd: 0.05,
  });

  let fxCalls = 0;
  const queryCalls = [];
  const embedManager = {
    getStatus: () => ({ diag: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') {
        fxCalls += 1;
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.15, mode: 'auto', stale: false } }) };
      }
      queryCalls.push(apiPath);
      const u = new URL(`http://x${apiPath}`);
      const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
      const pageSize = Math.max(1, Number(u.searchParams.get('pageSize')) || 200);
      const startIdx = (page - 1) * pageSize;
      const items = [];
      for (let i = startIdx; i < Math.min(totalAgyItems, startIdx + pageSize); i += 1) {
        items.push(makeAgyItem(i + 1));
      }
      return {
        status: 200,
        body: JSON.stringify({
          summary: {
            totalCalls: 2526,
            regularCalls: 2522,
            compactionCalls: 4,
            compactionCostUsd: 1.28,
            compactionTok: 1700000,
            cacheDropCalls: 106,
            cacheDropWasteUsd: 29.5,
            cacheDropLostTok: 17100000,
            postCompactionCalls: 4,
            totalCostUsd: 186.0,
            inTok: 52900000,
            cacheRead: 348000000,
            outTok: 3400000,
            thinkTok: 500000,
            avgCacheRate: 348000000 / (52900000 + 348000000),
            bySource: { desktop: 2496, cli: 30, wsl: 0 },
            forkedDuplicatesFolded: 12,
          },
          facets: {
            models: ['Gemini 4 Neon (High)', 'Claude Sonnet 5.5'],
            pools: ['Gemini', 'Claude'],
            projects: [
              { key: 'pk-alpha', name: 'proj-alpha', count: 2000 },
              { key: 'pk-beta', name: 'proj-beta', count: 526 },
            ],
          },
          pagination: {
            page,
            pageSize,
            totalItems: 2526,
            totalPages: Math.ceil(2526 / pageSize),
          },
          poolWindowStats: {},
          items,
        }),
      };
    },
  };

  const nowMs = NOW_SEC * 1000;
  // 1. Full summary + facets + forwarding filters on page 1
  const res1 = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    pool: 'Gemini',
    project: 'pk-alpha',
    model: 'Gemini 4 Neon (High)',
    status: 'all',
    search: 'AGY',
    sortBy: 'time_desc',
    page: 1,
    pageSize: 20,
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager,
    nowMs,
  });

  // Note: local calls don't match search='AGY' except wait — let's test unfiltered first
  const resAll = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    page: 1,
    pageSize: 20,
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager,
    nowMs,
  });

  assert.equal(fxCalls, 1, 'FX should be cached across consecutive queries');
  assert.equal(resAll.summary.totalCalls, 2529);
  // Upstream AGY summary totalCostUsd (186.0) + official-priced local calls:
  // codex gpt-6.3-astra 0.012 + opc-go off-peak 0.000216 + opc-zen off-peak 0.0001095
  assert.ok(Math.abs(resAll.summary.totalCostUsd - 186.0123255) < 1e-6);
  assert.equal(resAll.summary.bySource.desktop, 2496);
  assert.equal(resAll.summary.bySource.cli, 30);
  assert.equal(resAll.summary.bySource.codex, 1);
  assert.equal(resAll.summary.bySource['opc-go'], 1);
  assert.equal(resAll.summary.bySource['opc-zen'], 1);
  assert.equal(resAll.pagination.totalItems, 2529);
  assert.equal(resAll.facets.models.includes('Claude Sonnet 5.5'), true);
  assert.equal(resAll.facets.projects.find((p) => p.key === 'pk-alpha')?.count, 2000);

  // Verify forwarded query params on res1 (the cold-start catalog probe uses model=all first)
  const qUrl = queryCalls
    .map((p) => new URL(`http://x${p}`))
    .find(
      (u) =>
        u.searchParams.get('model') === 'Gemini 4 Neon (High)' &&
        u.searchParams.get('pool') === 'Gemini',
    );
  assert.ok(qUrl, 'res1 must forward the resolved upstream raw model name');
  assert.equal(qUrl.searchParams.get('pool'), 'Gemini');
  assert.equal(qUrl.searchParams.get('project'), 'pk-alpha');
  assert.equal(qUrl.searchParams.get('model'), 'Gemini 4 Neon (High)');
  assert.equal(qUrl.searchParams.get('status'), 'all');
  assert.equal(qUrl.searchParams.get('search'), 'AGY');
  assert.equal(qUrl.searchParams.get('sortBy'), 'time_desc');

  // 2. Deep page beyond 200 items: page 11 (items 201..220) should fetch AGY page 2 and interleave local events at ts NOW_SEC-205/-206
  const resPage11 = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    page: 11,
    pageSize: 20,
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager,
    nowMs,
  });
  assert.equal(resPage11.items.length, 20);
  assert.equal(resPage11.pagination.totalItems, 2529);
  assert.equal(resPage11.items.some((it) => it.cid === 'opc-s1'), true);
  assert.equal(resPage11.items.some((it) => it.cid === 'opc-s2'), true);
  assert.equal(resPage11.items.some((it) => it.cid === 'agy-201'), true);
  assert.equal(resPage11.items.some((it) => it.cid === 'agy-210'), true);
  assert.equal(fxCalls, 1, 'FX cache should still hold without force');

  // 3. platform=opc matches both opc-go and opc-zen and excludes AGY/GPT
  const opcFiltered = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    platform: 'opc',
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager,
    nowMs,
  });
  assert.equal(opcFiltered.summary.totalCalls, 2);
  assert.equal(opcFiltered.items.length, 2);
  assert.deepEqual(
    opcFiltered.items.map((it) => it.platform).sort(),
    ['opc-go', 'opc-zen'],
  );

  // 4. force=true bypasses FX cache
  await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    force: true,
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager,
    nowMs,
  });
  assert.equal(fxCalls, 2);
});

function writeDiagSession(t, { message = 'Quota review', usage } = {}) {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const timestamp = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(path.join(sessions, 'diag.jsonl'), jsonl([
    { timestamp, type: 'session_meta', payload: { id: 'diag-codex', cwd: 'diag-project' } },
    { timestamp, type: 'event_msg', payload: { type: 'user_message', message } },
    { timestamp, type: 'token_usage_record', payload: { model: 'gpt-5-codex', usage: usage || { input_tokens: 100, output_tokens: 10 } } },
  ]));
  return { root, codexDir, nowMs: NOW };
}

test('Codex diagnostics count included reasoning once and separate reasoning once', async (t) => {
  for (const [reportedTotal, expectedOutput] of [[140, 40], [150, 50]]) {
    const opts = writeDiagSession(t, {
      usage: { input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 10, total_tokens: reportedTotal },
      message: 'Review Bearer sample.token',
    });
    const query = { ...opts, dataDir: path.join(opts.root, 'data'), scope: 'gpt' };
    const result = await queryHubDiagnostics(query);
    const indexPath = path.join(query.dataDir, 'diag-index-codex.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    index.version = 1;
    const [{ conversation }] = Object.values(index.files);
    conversation.title = 'Review Bearer sample.token';
    conversation.resolvedCalls[0].outTok = 50;
    fs.writeFileSync(indexPath, JSON.stringify(index));

    const refreshed = await queryHubDiagnostics(query);
    for (const response of [result, refreshed]) {
      assert.equal(response.items[0].outTok, expectedOutput);
      assert.equal(response.items[0].totalTok, reportedTotal);
      assert.equal(response.items[0].title, 'Review [REDACTED]');
      assert.equal(response.summary.thinkTok, 10);
    }
  }
});

test('cache writes contribute to context, throughput and estimated call spend', () => {
  const call = makeCall({ model: 'gpt-5-codex', inTok: 1000, cacheRead: 2000, cacheWrite: 3000, outTok: 400 });
  const [item, compaction] = analyzeConversationCalls([call, { ...call, stepIdx: 2, kind: 'compaction' }]);
  for (const event of [item, compaction]) {
    assert.equal(event.ctxTok, 6000);
    assert.equal(event.totalTok, 6400);
    assert.equal(event.cacheRate, 1 / 3);
    assert.equal(event.cacheWrite, 3000);
    assert.equal(event.inCostUsd, 0.005);
    assert.equal(event.costUsd, event.inCostUsd + event.cacheCostUsd + event.outCostUsd);
  }
  assert.equal(estimateDiagCallCost(call).inCostUsd, 0.005);
  const [billed] = analyzeConversationCalls([{ ...call, costUsd: 0.5 }]);
  assert.equal(billed.costUsd, item.costUsd);
  assert.equal(billed.inCostUsd, item.inCostUsd);
});

test('diagnostics weight local and upstream cache rates by input context including cache writes', async (t) => {
  const opts = writeDiagSession(t, {
    usage: { input_tokens: 100, cached_input_tokens: 50, cache_write_input_tokens: 50, output_tokens: 10, total_tokens: 210 },
  });
  const local = await queryHubDiagnostics({ ...opts, scope: 'gpt' });
  const embedManager = {
    proxyApi: async () => ({
      status: 200,
      summary: { totalCalls: 2, inTok: 100, cacheRead: 200, cacheWrite: 100, avgCacheRate: 0.6 },
    }),
  };
  const combined = await queryHubDiagnostics({ ...opts, openCodeDbPath: path.join(opts.root, 'missing.db'), embedManager });
  assert.equal(local.summary.avgCacheRate, 0.25);
  assert.equal(combined.summary.cacheWrite, 150);
  assert.equal(combined.summary.avgCacheRate, (50 + 0.6 * 400) / 600);
});

const DIAG_TITLE_CREDENTIALS = [
  ['Bearer', 'Bearer sample.bearer-token'],
  ['OpenAI key', ['sk', '12345678_suffix'].join('-')],
  ['Anthropic key', ['sk', 'ant', 'abcdefgh_suffix'].join('-')],
  ['GitHub token', ['ghp', '12345678abcdef'].join('_')],
  ['Google key', ['AIza0123456789', 'sample'].join('_')],
  ['Authorization', 'Authorization: Basic sample-header'],
  ['api_key', 'api_key="sample api key"'],
  ['apikey', "apikey: 'sample key'"],
  ['secret', 'secret=sample-secret'],
  ['token', 'token: sample-token'],
  ['password', 'password=sample-password'],
  ['backtick-quoted password', 'password=`sample password with spaces`'],
  ['unterminated quoted secret', 'secret="sample secret with spaces'],
];

for (const [label, credential] of DIAG_TITLE_CREDENTIALS) {
  test(`diagnostic conversation titles redact ${label}`, async (t) => {
    const opts = writeDiagSession(t, { message: `Review ${credential}\nsecond line` });
    const result = await queryHubDiagnostics({ ...opts, scope: 'gpt' });
    assert.equal(result.items[0].title, 'Review [REDACTED]');
  });
}

test('missing GPT and Go quota percentages remain unknown without locking the 5h bars', async (t) => {
  const opts = writeDiagSession(t);
  const reset = new Date(NOW + 3600000).toISOString();
  const result = await queryHubDiagnostics({
    ...opts,
    openCodeDbPath: path.join(opts.root, 'missing.db'),
    gptSnapshot: { ok: true, rem5h: '80', rem7d: null, reset5hAt: reset },
    opcSnapshot: { go: { ok: true, rolling: { remPct: 90, resetsAt: reset }, weekly: { remPct: null }, monthly: { remPct: '' } } },
  });
  const gpt = result.quotaCards.find((c) => c.platform === 'gpt');
  const go = result.quotaCards.find((c) => c.id === 'opc-go');
  assert.deepEqual(gpt.bars.map(({ remPct, locked }) => [remPct, locked]), [[80, false], [null, false]]);
  assert.deepEqual(go.bars.map(({ remPct, locked }) => [remPct, locked]), [[90, false], [null, false], [null, false]]);

  const zero = await queryHubDiagnostics({ ...opts, scope: 'gpt', gptSnapshot: { ok: true, rem5h: 80, rem7d: 0 } });
  assert.equal(zero.quotaCards[0].bars[0].locked, true);
});

test('GPT and Go quota windows without resets report zero spend despite local history', async (t) => {
  const opts = writeDiagSession(t);
  const dbPath = path.join(opts.root, 'go.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('go-message', 'go-session', NOW - 2000, JSON.stringify({
      role: 'assistant', providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash',
      tokens: { input: 1000, output: 100 }, cost: 0.1,
    }));
  } finally {
    db.close();
  }
  const result = await queryHubDiagnostics({
    ...opts,
    openCodeDbPath: dbPath,
    gptSnapshot: { ok: true, rem5h: 60, rem7d: 50, reset7dAt: 'invalid' },
    opcSnapshot: { go: { ok: true, rolling: { remPct: 70 }, weekly: { remPct: 60 }, monthly: { remPct: 40 } } },
  });
  for (const id of ['gpt-codex-plus', 'opc-go']) {
    const card = result.quotaCards.find((c) => c.id === id);
    assert.ok(result.items.some((item) => item.pool === card.poolKey && item.costUsd > 0));
    assert.equal(card.weekCalls, 0);
    assert.equal(card.weekCostUsd, 0);
    assert.equal(card.estTotalUsd, null);
    assert.equal(card.estRemainUsd, null);
    assert.ok(card.bars.every((bar) => bar.windowCalls === 0 && bar.windowSpendUsd === 0));
  }
});

function cappedAgyDiagnostics(failedPage) {
  const pages = [];
  const pageSize = 30;
  const totalItems = 95;
  const embedManager = {
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') return { status: 200 };
      const page = Number(new URL(apiPath, 'http://test').searchParams.get('page'));
      pages.push(page);
      if (page === failedPage) return { status: 503 };
      const start = (page - 1) * pageSize;
      return {
        status: 200,
        pagination: { totalItems, totalPages: Math.ceil(totalItems / pageSize), pageSize: 200 },
        summary: { totalCalls: totalItems },
        items: Array.from({ length: Math.min(pageSize, totalItems - start) }, (_, i) => ({
          cid: `agy-${start + i + 1}`, ts: NOW_SEC - start - i - 2, pool: 'Gemini',
        })),
      };
    },
  };
  return { embedManager, pages };
}

test('AGY diagnostics fetch enough pages when the upstream caps page size', async (t) => {
  const opts = writeDiagSession(t);
  const { embedManager, pages } = cappedAgyDiagnostics();
  const result = await queryHubDiagnostics({ ...opts, platform: 'agy', embedManager, page: 7, pageSize: 10 });
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(result.items[0].cid, 'agy-61');
  assert.equal(result.items.length, 10);
  assert.equal(result.pagination.totalItems, 95);
});

test('failed AGY supplemental pages mark degradation and remove empty tail pages', async (t) => {
  const opts = writeDiagSession(t);
  const { embedManager, pages } = cappedAgyDiagnostics(2);
  const result = await queryHubDiagnostics({
    ...opts, openCodeDbPath: path.join(opts.root, 'missing.db'), embedManager, page: 10, pageSize: 10,
  });
  assert.ok(result.degradedSources.includes('agy'));
  assert.deepEqual(pages, [1, 2, 3, 4]);
  assert.deepEqual(result.pagination, { page: 7, pageSize: 10, totalItems: 66, totalPages: 7 });
  assert.equal(result.items.length, 6);
  assert.equal(result.items.at(-1).cid, 'agy-95');
  assert.equal(result.summary.totalCalls, 96);
});

test('single-platform diagnostics reuse the last valid AGY FX without a new proxy request', async (t) => {
  const opts = writeDiagSession(t);
  const paths = [];
  let upstreamFx = { rate: 7.08, mode: 'auto', stale: false };
  const embedManager = {
    proxyApi: async (_target, apiPath) => {
      paths.push(apiPath);
      return apiPath === '/api/fx' ? { status: 200, fx: upstreamFx } : { status: 200, items: [] };
    },
  };
  const query = { ...opts, openCodeDbPath: path.join(opts.root, 'missing.db'), embedManager };
  const all = await queryHubDiagnostics(query);
  assert.equal(all.fx.rate, 7.08);
  upstreamFx = { rate: 7.25, mode: 'fallback', stale: true };
  await queryHubDiagnostics({ ...query, force: true });
  const requests = paths.length;
  for (const scope of ['gpt', 'opc']) {
    const scoped = await queryHubDiagnostics({ ...query, scope });
    assert.deepEqual(scoped.fx, all.fx);
  }
  assert.equal(paths.length, requests);
});

test('round-2 diag fixes: oc_sk_/opencodeGoApiKey redaction, respTok split, null pct pace=unknown, stale Zen card, and all-scope FX retention', async (t) => {
  assert.equal(computeQuotaPace({ remainingFraction: null }).status, 'unknown');
  assert.equal(computeQuotaPace({ remainingFraction: undefined }).status, 'unknown');
  assert.equal(computeQuotaPace({ remainingFraction: '' }).status, 'unknown');

  const opts = writeDiagSession(t, { message: `{"opencodeGoApiKey":"${['oc', 'sk', 'secret123456'].join('_')}"}` });
  const diagPaths = [];
  let fxRate = 7.08;
  let queryFails = false;
  const embedManager = {
    proxyApi: async (_target, apiPath) => {
      diagPaths.push(apiPath);
      if (apiPath === '/api/fx') return { status: 200, fx: { rate: fxRate, mode: 'auto', stale: false } };
      if (queryFails) return { status: 503, available: false };
      return { status: 200, items: [] };
    },
  };

  // Seed lastKnownFx via working AGY query, then fail AGY /api/query on scope='all' -> FX keeps 7.08 instead of reverting to 7.25
  const goodAll = await queryHubDiagnostics({
    ...opts,
    openCodeDbPath: path.join(opts.root, 'missing.db'),
    embedManager,
    opcSnapshot: {
      go: { ok: false },
      zen: { ok: true, stale: true, staleAt: '2026-06-30T12:00:00.000Z', dailyRequests: 2 },
    },
  });
  assert.equal(goodAll.fx.rate, 7.08);
  assert.equal(goodAll.items[0].title.includes('oc_sk_secret123456'), false);
  const zenCard = goodAll.quotaCards.find((c) => c.id === 'opc-zen');
  assert.equal(zenCard?.zenSummary?.stale, true);

  queryFails = true;
  const degradedAll = await queryHubDiagnostics({
    ...opts,
    openCodeDbPath: path.join(opts.root, 'missing.db'),
    embedManager,
    force: true,
  });
  assert.ok(degradedAll.degradedSources.includes('agy'));
  assert.equal(degradedAll.fx.rate, 7.08);

  // When reasoningSeparate=false, respTok must subtract reasoning from output instead of mirroring output
  const splitOpts = writeDiagSession(t, {
    usage: {
      input_tokens: 100,
      cached_input_tokens: 0,
      output_tokens: 40,
      reasoning_output_tokens: 10,
    },
  });
  const splitRes = await queryHubDiagnostics({
    ...splitOpts,
    openCodeDbPath: path.join(splitOpts.root, 'missing.db'),
    scope: 'gpt',
  });
  assert.equal(splitRes.items[0].thinkTok, 10);
  assert.equal(splitRes.items[0].respTok, 30);
});

test('queryHubDiagnostics keeps every record (no ignore filtering), drops ignoredRecords, and attaches pricing metadata', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const t1 = new Date(NOW - 1000).toISOString();
  const t2 = new Date(NOW - 500).toISOString();
  fs.writeFileSync(path.join(sessions, 'ign.jsonl'), jsonl([
    { timestamp: t1, type: 'session_meta', payload: { id: 'ign-1', cwd: 'C:\\repo\\ign' } },
    { timestamp: t1, type: 'token_usage_record', payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 1000, output_tokens: 100 } } },
    { timestamp: t2, type: 'token_usage_record', payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 2000, output_tokens: 200 } } },
  ]));
  fs.writeFileSync(path.join(sessions, 'ds.jsonl'), jsonl([
    { timestamp: t1, type: 'session_meta', payload: { id: 'ds-1', cwd: 'C:\\repo\\ds' } },
    { timestamp: t1, type: 'token_usage_record', payload: { model: 'deepseek-v4.1-flash-free', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 200 } } },
  ]));

  const response = await queryHubDiagnostics({
    scope: 'gpt',
    rangePreset: '1h',
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    nowMs: NOW,
  });

  assert.equal(response.summary.totalCalls, 3);
  assert.deepEqual(
    response.items.map((it) => it.reqId).sort(),
    ['ds-1:0', 'ign-1:0', 'ign-1:1'],
  );
  assert.equal('ignoredRecords' in response, false, 'ignoredRecords must not be exposed anymore');

  const gptItem = response.items.find((it) => it.reqId === 'ign-1:0');
  assert.equal(gptItem.pricingSource, 'baseline');
  assert.equal(gptItem.pricingPeriod, null);
  assert.equal(gptItem.offPeak, false);
  assert.equal(gptItem.longContextApplied, false);
  assert.deepEqual(gptItem.rate, { in: 8, cache: 0.4, out: 40 });

  const dsItem = response.items.find((it) => it.reqId === 'ds-1:0');
  assert.equal(dsItem.pricingSource, 'baseline');
  assert.equal(dsItem.pricingPeriod, 'off_peak');
  assert.equal(dsItem.offPeak, true);
  assert.equal(dsItem.offPeakReason, 'off_peak_hour');
  assert.deepEqual(dsItem.rate, { in: 0.15, cache: 0.003, out: 0.6 });
  // Official value replaces channel-reported $0/$stale costs.
  assert.ok(dsItem.costUsd > 0);
});

test('diag items propagate longContextThreshold from pricing engine', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'long.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'long-ctx-1', cwd: 'C:\\repo\\long' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 300000, cached_input_tokens: 0, output_tokens: 100 },
        },
      },
    ]),
  );
  const res = await queryHubDiagnostics({
    scope: 'gpt',
    rangePreset: '1h',
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    nowMs: NOW,
  });
  const item = res.items.find((it) => it.reqId.startsWith('long-ctx-1:'));
  assert.ok(item);
  assert.equal(item.longContextApplied, true);
  assert.equal(item.longContextThreshold, 272000);
});

test('diag request rows use themed cursor-tip hooks for price pills and cost cells with zero native titles', () => {
  const hubCss = fs.readFileSync(new URL('../sidecar/ui/hub.css', import.meta.url), 'utf8');
  const hubJs = fs.readFileSync(new URL('../sidecar/ui/hub.js', import.meta.url), 'utf8');

  // Request cost cell exposes keyboard-focusable structured payload hook.
  assert.ok(hubJs.includes('class="diag-cost-main" tabindex="0" data-tip-kind="diag-cost" data-tip-payload='));
  assert.equal(/diag-cost-main"><strong title=/.test(hubJs), false);

  // Price pills use keyboard-focusable data-qh-tip instead of native title attributes.
  assert.ok(hubJs.includes('class="diag-price-pill diag-price-pill--offpeak" tabindex="0" data-qh-tip='));
  assert.ok(hubJs.includes('class="diag-price-pill diag-price-pill--peak" tabindex="0" data-qh-tip='));
  assert.ok(hubJs.includes('class="diag-price-pill diag-price-pill--long" tabindex="0" data-qh-tip='));
  for (const pill of ['offpeak', 'peak', 'long']) {
    assert.equal(
      hubJs.includes(`class="diag-price-pill diag-price-pill--${pill}" title=`),
      false,
      `price pill ${pill} must not use native title`,
    );
  }

  // Unified tooltip styles are theme-aware and mirror exact third-party tokens.
  const badgeTip = (hubCss.match(/\.diag-badge-tip::after\s*\{[^}]*\}/) || [''])[0];
  assert.ok(badgeTip.includes('background: var(--qh-card)'), 'badge tooltip uses theme card background');
  assert.ok(badgeTip.includes('color: var(--qh-fg)'), 'badge tooltip uses theme foreground');
  assert.ok(badgeTip.includes('border: 1px solid var(--qh-border)'), 'badge tooltip uses theme border');
  assert.ok(badgeTip.includes('box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16)'), 'badge tooltip uses shared elevation shadow');
  assert.ok(badgeTip.includes('font-size: 11.5px') && badgeTip.includes('line-height: 1.45'));
  const dsTip = (hubCss.match(/\.qh-ds-tip::after\s*\{[^}]*\}/) || [''])[0];
  assert.ok(dsTip.includes('max-width: min(280px'), 'DeepSeek badge tip stays <= 280px');

  const cursorTip = (hubCss.match(/\.qh-cursor-tip\s*\{[^}]*\}/) || [''])[0];
  assert.ok(cursorTip.includes('z-index: 9999'));
  assert.ok(cursorTip.includes('max-width: 280px'));
  assert.ok(cursorTip.includes('padding: 8px 10px'));
  assert.ok(cursorTip.includes('border-radius: 8px'));
  const ttFormula = (hubCss.match(/\.qh-tt-formula\s*\{[^}]*\}/) || [''])[0];
  assert.ok(ttFormula.includes('font-size: 11px') && ttFormula.includes('margin-bottom: 3px'));
  const ttDesc = (hubCss.match(/\.qh-tt-desc\s*\{[^}]*\}/) || [''])[0];
  assert.ok(ttDesc.includes('font-size: 11px'));
  for (const cls of ['.qh-tt-title', '.qh-tt-formula', '.qh-tt-desc', '.qh-tt-row']) {
    assert.ok(hubCss.includes(cls), `hub.css missing ${cls}`);
  }
  assert.equal(hubCss.includes('.ta-rate-tag'), false, 'legacy inline rate tag styling must be removed');
  assert.equal(hubCss.includes('.ta-sub-toolbar'), false, 'legacy sub-toolbar styling must be removed');
  assert.equal(hubCss.includes('.qh-tok-hm-detail'), false, 'legacy heatmap detail bar styling must be removed');
});

function makeDiagAgyItem({ cid, model, ts, costUsd = 0.05 }) {
  return {
    cid,
    title: `AGY ${cid}`,
    projectName: 'agy-proj',
    projectKey: 'agy-pk',
    source: 'desktop',
    model,
    pool: 'Gemini',
    ts,
    stepIdx: 1,
    inTok: 100,
    cacheRead: 900,
    outTok: 50,
    thinkTok: 0,
    respTok: 50,
    ctxTok: 1000,
    totalTok: 1050,
    cacheRate: 0.9,
    deltaSec: 10,
    diagStatus: 'normal',
    costUsd,
  };
}

test('diagnostics normalize historical model names in events and facets and dedupe AGY aliases', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'normalize.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'norm-gpt', cwd: 'C:\\repo\\norm' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 100, output_tokens: 10 } },
      },
    ]),
  );
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('norm-opc', 'D:\\repo\\norm-opc', 'Normalize OPC');
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
      'norm-m1',
      'norm-opc',
      'assistant',
      (NOW_SEC - 500) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' },
        tokens: { input: 100, cache: { read: 0, write: 0 }, output: 10 },
        cost: 0,
      }),
    );
  } finally {
    db.close();
  }

  const embedManager = {
    getStatus: () => ({ diag: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') {
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.2, mode: 'auto', stale: false } }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          summary: {
            totalCalls: 1,
            totalCostUsd: 0.05,
            inTok: 100,
            cacheRead: 900,
            outTok: 50,
            avgCacheRate: 0.9,
            bySource: { desktop: 1 },
          },
          facets: {
            models: ['Gemini 4 Neon (High)', 'Gemini Neon (High)', 'Claude Sonnet 5.5'],
            pools: ['Gemini'],
            projects: [],
          },
          pagination: { page: 1, pageSize: 200, totalItems: 1, totalPages: 1 },
          poolWindowStats: {},
          items: [makeDiagAgyItem({ cid: 'agy-norm', model: 'Gemini 4 Neon (High)', ts: NOW_SEC - 300 })],
        }),
      };
    },
  };
  const res = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    page: 1,
    pageSize: 20,
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    embedManager,
    nowMs: NOW,
  });

  const gptItem = res.items.find((it) => it.platform === 'gpt');
  assert.ok(gptItem);
  assert.equal(gptItem.model, 'GPT-6.3 Astra');
  assert.equal(gptItem.rawModel, 'gpt-6.3-astra');
  const opcItem = res.items.find((it) => it.platform === 'opc-zen' || it.platform === 'opc-go');
  assert.ok(opcItem);
  assert.equal(opcItem.model, 'DeepSeek V4.1 Flash (Free)');
  assert.equal(opcItem.rawModel, 'deepseek-v4.1-flash-free');
  const agyItem = res.items.find((it) => it.platform === 'agy');
  assert.ok(agyItem);
  assert.equal(agyItem.model, 'Gemini Neon (High)');
  assert.equal(agyItem.rawModel, 'Gemini 4 Neon (High)');

  assert.ok(res.facets.models.includes('GPT-6.3 Astra'));
  assert.ok(res.facets.models.includes('DeepSeek V4.1 Flash (Free)'));
  assert.ok(res.facets.models.includes('Gemini Neon (High)'));
  assert.ok(res.facets.models.includes('Claude Sonnet 5.5'));
  assert.equal(res.facets.models.includes('Gemini 4 Neon (High)'), false);
  assert.equal(res.facets.models.includes('gpt-6.3-astra'), false);
  assert.equal(res.facets.models.includes('deepseek-v4.1-flash-free'), false);
  assert.equal(res.facets.models.filter((m) => m === 'Gemini Neon (High)').length, 1);
});

test('diagnostics model filter maps normalized AGY names to raw upstream names, merges old (High) results, and searches raw names', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'search.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'search-gpt', cwd: 'C:\\repo\\search' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 100, output_tokens: 10 } },
      },
    ]),
  );

  const makeEmbed = ({ facetModels, byModel, queries }) => ({
    getStatus: () => ({ diag: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') {
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.2, mode: 'auto', stale: false } }) };
      }
      const u = new URL(`http://x${apiPath}`);
      queries.push({ model: u.searchParams.get('model') || 'all', search: u.searchParams.get('search') || '', pageSize: u.searchParams.get('pageSize') || '' });
      const model = u.searchParams.get('model') || 'all';
      const data = byModel[model] || { items: [], summary: { totalCalls: 0, totalCostUsd: 0, inTok: 0, cacheRead: 0, outTok: 0, avgCacheRate: 0, bySource: { desktop: 0 } } };
      const pagination = data.pagination || {
        page: 1,
        pageSize: Number(u.searchParams.get('pageSize')) || 200,
        totalItems: data.items.length,
        totalPages: 1,
      };
      return {
        status: 200,
        body: JSON.stringify({
          summary: data.summary,
          facets: { models: facetModels, pools: ['Gemini'], projects: [] },
          pagination,
          poolWindowStats: {},
          items: data.items,
        }),
      };
    },
  });

  // 1. Only historical raw name exists upstream: selecting the normalized name queries that raw name.
  const queries1 = [];
  const embed1 = makeEmbed({
    facetModels: ['Gemini 4 Neon (High)', 'Claude Sonnet 5.5'],
    queries: queries1,
    byModel: {
      all: { items: [] },
      'Gemini 4 Neon (High)': {
        items: [makeDiagAgyItem({ cid: 'agy-old-only', model: 'Gemini 4 Neon (High)', ts: NOW_SEC - 100 })],
        summary: { totalCalls: 1, totalCostUsd: 0.1, inTok: 100, cacheRead: 900, outTok: 50, avgCacheRate: 0.9, bySource: { desktop: 1 } },
      },
    },
  });
  const singleRes = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    model: 'Gemini Neon (High)',
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager: embed1,
    nowMs: NOW,
  });
  assert.ok(queries1.some((q) => q.model === 'Gemini 4 Neon (High)'));
  assert.equal(queries1.some((q) => q.model === 'Gemini Neon (High)'), false);
  assert.equal(singleRes.items.length, 1);
  assert.equal(singleRes.items[0].model, 'Gemini Neon (High)');
  assert.equal(singleRes.items[0].rawModel, 'Gemini 4 Neon (High)');
  assert.equal(singleRes.facets.models.includes('Gemini Neon (High)'), true);
  assert.equal(singleRes.facets.models.includes('Gemini 4 Neon (High)'), false);

  // 2. Both raw names exist upstream: concurrent queries merge items, summary, pagination and deduped facets.
  const queries2 = [];
  const embed2 = makeEmbed({
    facetModels: ['Gemini 4 Neon (High)', 'Gemini Neon (High)', 'Claude Sonnet 5.5'],
    queries: queries2,
    byModel: {
      all: { items: [] },
      'Gemini 4 Neon (High)': {
        items: [makeDiagAgyItem({ cid: 'agy-old', model: 'Gemini 4 Neon (High)', ts: NOW_SEC - 100 })],
        summary: { totalCalls: 1, totalCostUsd: 0.1, inTok: 100, cacheRead: 900, outTok: 50, avgCacheRate: 0.9, bySource: { desktop: 1 } },
      },
      'Gemini Neon (High)': {
        items: [makeDiagAgyItem({ cid: 'agy-new', model: 'Gemini Neon (High)', ts: NOW_SEC - 50, costUsd: 0.2 })],
        summary: { totalCalls: 1, totalCostUsd: 0.2, inTok: 200, cacheRead: 800, outTok: 100, avgCacheRate: 0.8, bySource: { desktop: 1 } },
      },
    },
  });
  const mergedRes = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    model: 'Gemini Neon (High)',
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager: embed2,
    nowMs: NOW,
  });
  assert.ok(queries2.some((q) => q.model === 'Gemini 4 Neon (High)'));
  assert.ok(queries2.some((q) => q.model === 'Gemini Neon (High)'));
  assert.equal(mergedRes.items.length, 2);
  assert.deepEqual(mergedRes.items.map((it) => it.cid).sort(), ['agy-new', 'agy-old']);
  assert.deepEqual(mergedRes.items.map((it) => it.model), ['Gemini Neon (High)', 'Gemini Neon (High)']);
  assert.equal(mergedRes.summary.totalCalls, 2);
  assert.ok(Math.abs(mergedRes.summary.totalCostUsd - 0.3) < 1e-9);
  assert.equal(mergedRes.pagination.totalItems, 2);
  assert.ok(mergedRes.facets.models.includes('Gemini Neon (High)'));
  assert.equal(mergedRes.facets.models.includes('Gemini 4 Neon (High)'), false);
  assert.equal(mergedRes.facets.models.filter((m) => m === 'Gemini Neon (High)').length, 1);

  // 3. Searching a historical raw model keyword still matches normalized local events and forwards old keyword to AGY.
  const queries3 = [];
  const embed3 = makeEmbed({
    facetModels: ['Gemini 4 Neon (High)', 'Claude Sonnet 5.5'],
    queries: queries3,
    byModel: {
      all: { items: [] },
      'Gemini 4 Neon (High)': { items: [] },
    },
  });
  const searchRes = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    search: 'gpt-6.3-astra',
    codexDir,
    dataDir: path.join(root, 'search-data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager: embed3,
    nowMs: NOW,
  });
  const searchGpt = searchRes.items.find((it) => it.platform === 'gpt');
  assert.ok(searchGpt);
  assert.equal(searchGpt.model, 'GPT-6.3 Astra');
  assert.equal(searchGpt.rawModel, 'gpt-6.3-astra');

  const queries4 = [];
  const embed4 = makeEmbed({
    facetModels: ['Gemini 4 Neon (High)', 'Claude Sonnet 5.5'],
    queries: queries4,
    byModel: {
      all: {
        items: [makeDiagAgyItem({ cid: 'agy-search-old', model: 'Gemini 4 Neon (High)', ts: NOW_SEC - 100 })],
        summary: { totalCalls: 1, totalCostUsd: 0.1, inTok: 100, cacheRead: 900, outTok: 50, avgCacheRate: 0.9, bySource: { desktop: 1 } },
      },
      'Gemini 4 Neon (High)': {
        items: [makeDiagAgyItem({ cid: 'agy-search-old', model: 'Gemini 4 Neon (High)', ts: NOW_SEC - 100 })],
        summary: { totalCalls: 1, totalCostUsd: 0.1, inTok: 100, cacheRead: 900, outTok: 50, avgCacheRate: 0.9, bySource: { desktop: 1 } },
      },
    },
  });
  const oldNameSearch = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    search: 'Gemini 4 Neon',
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'search-data-2'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager: embed4,
    nowMs: NOW,
  });
  assert.ok(queries4.some((q) => q.search === 'Gemini 4 Neon'));
  const oldSearchItem = oldNameSearch.items.find((it) => it.cid === 'agy-search-old');
  assert.ok(oldSearchItem);
  assert.equal(oldSearchItem.model, 'Gemini Neon (High)');
  assert.equal(oldSearchItem.rawModel, 'Gemini 4 Neon (High)');
});

test('diagnostics selecting a local-only model skips AGY list queries while keeping AGY available', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'local-only.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'local-only-gpt', cwd: 'C:\\repo\\local-only' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 100, output_tokens: 10 } },
      },
    ]),
  );
  const queries = [];
  const embedManager = {
    getStatus: () => ({ diag: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') {
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.2, mode: 'auto', stale: false } }) };
      }
      const u = new URL(`http://x${apiPath}`);
      queries.push(u.searchParams.get('model') || 'all');
      return {
        status: 200,
        body: JSON.stringify({
          summary: { totalCalls: 0, totalCostUsd: 0, inTok: 0, cacheRead: 0, outTok: 0, avgCacheRate: 0, bySource: { desktop: 0 } },
          facets: { models: ['Gemini 4 Neon (High)', 'Gemini Neon (High)'], pools: ['Gemini'], projects: [] },
          pagination: { page: 1, pageSize: 1, totalItems: 0, totalPages: 1 },
          poolWindowStats: {},
          items: [],
        }),
      };
    },
  };
  const res = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    model: 'GPT-6.3 Astra',
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    nowMs: NOW,
  });
  assert.ok(queries.length >= 1);
  assert.equal(queries.filter((m) => m !== 'all').length, 0);
  assert.equal(res.degradedSources.includes('agy'), false);
  assert.equal(res.summary.totalCalls, 1);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].model, 'GPT-6.3 Astra');
  assert.equal(res.items[0].rawModel, 'gpt-6.3-astra');
});


test('Codex review regressions: multi-alias diag keeps poolWindowStats single-counted, preserves poolWindowStats on local skip, fails closed on partial error, and paginates aliases independently', async (t) => {
  const codexDir = makeTmpRoot(t);
  const openCodeDbPath = path.join(makeTmpRoot(t), 'missing.db');
  const nowSec = Math.floor(NOW / 1000);
  const pageRequests = [];
  let failSecondAlias = false;

  const embedManager = {
    getStatus: () => ({ diag: { installed: true, ready: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') return { status: 200, body: JSON.stringify({ rate: 7.2, source: 'live' }) };
      const u = new URL(apiPath, 'http://test');
      const model = u.searchParams.get('model') || 'all';
      const page = Number(u.searchParams.get('page') || 1);
      pageRequests.push({ model, page, hasPoolWindows: Boolean(u.searchParams.get('poolWindows')) });

      if (model === 'Gemini Neon (High)' && failSecondAlias) {
        return { status: 503, body: JSON.stringify({ ok: false, error: 'upstream_timeout' }) };
      }

      const sharedFacets = {
        models: ['Gemini 4 Neon (High)', 'Gemini Neon (High)'],
        pools: ['Gemini'],
        projects: [{ key: 'p1', name: 'proj', count: 50 }],
      };
      const sharedWindowStats = { 'Gemini:weekly': { costUsd: 12.5, calls: 42 } };

      if (model === 'all') {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            items: [],
            summary: { totalCalls: 0, totalCostUsd: 0, inTok: 0, cacheRead: 0, cacheWrite: 0, outTok: 0, thinkTok: 0, forkedDuplicatesFolded: 3, bySource: {} },
            facets: sharedFacets,
            pagination: { page: 1, pageSize: 1, totalItems: 0, totalPages: 1 },
            poolWindowStats: sharedWindowStats,
          }),
        };
      }
      if (model === 'Gemini 4 Neon (High)') {
        // 2 pages (25 items total, pageSize=20) — newer timestamps
        const count = page === 1 ? 20 : 5;
        const startIdx = page === 1 ? 0 : 20;
        const items = Array.from({ length: count }, (_, i) => ({
          reqId: `old-${startIdx + i}`,
          cid: 'c-old',
          ts: nowSec - (startIdx + i),
          model: 'Gemini 4 Neon (High)',
          pool: 'Gemini',
          source: 'desktop',
          diagStatus: 'ok',
          inTok: 100,
          cacheRead: 0,
          cacheWrite: 0,
          outTok: 10,
          costUsd: 0.01,
        }));
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            items,
            summary: { totalCalls: 25, totalCostUsd: 0.25, inTok: 2500, cacheRead: 0, cacheWrite: 0, outTok: 250, thinkTok: 0, forkedDuplicatesFolded: 3, bySource: { desktop: 25 } },
            facets: sharedFacets,
            pagination: { page, pageSize: 20, totalItems: 25, totalPages: 2 },
            poolWindowStats: sharedWindowStats,
          }),
        };
      }
      // Gemini Neon (High): 1 page (5 items) — older timestamps; upstream clamps out-of-range page 2 to page 1!
      const items = Array.from({ length: 5 }, (_, i) => ({
        reqId: `new-${i}`,
        cid: 'c-new',
        ts: nowSec - 1000 - i,
        model: 'Gemini Neon (High)',
        pool: 'Gemini',
        source: 'desktop',
        diagStatus: 'ok',
        inTok: 100,
        cacheRead: 0,
        cacheWrite: 0,
        outTok: 10,
        costUsd: 0.01,
      }));
      return {
        status: 200,
        body: JSON.stringify({
          ok: true,
          items,
          summary: { totalCalls: 5, totalCostUsd: 0.05, inTok: 500, cacheRead: 0, cacheWrite: 0, outTok: 50, thinkTok: 0, forkedDuplicatesFolded: 3, bySource: { desktop: 5 } },
          facets: sharedFacets,
          pagination: { page: 1, pageSize: 20, totalItems: 5, totalPages: 1 },
          poolWindowStats: sharedWindowStats,
        }),
      };
    },
  };

  const agyOverview = {
    available: true,
    pools: {
      gemini: {
        windows: {
          '7d': { available: true, remPct: 60, resetAt: new Date(NOW + 3 * 86400 * 1000).toISOString() },
        },
      },
    },
  };

  // Request page 2 (items 21..30) -> must fetch page 2 ONLY for Gemini 4 Neon (High), NOT exhausted Gemini Neon (High)
  const page2 = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    model: 'Gemini Neon (High)',
    page: 2,
    pageSize: 15,
    codexDir,
    openCodeDbPath,
    embedManager,
    agyOverview,
    nowMs: NOW,
  });
  assert.equal(page2.summary.forkedDuplicatesFolded, 3, 'forkedDuplicatesFolded must not double across aliases');
  assert.equal(page2.facets.projects.find((p) => p.key === 'p1')?.count, 50, 'project facets must not double');
  const agyCard = page2.quotaCards.find((c) => c.poolKey === 'Gemini');
  assert.equal(agyCard?.weekCalls, 42, 'poolWindowStats must not double');
  assert.equal(agyCard?.weekCostUsd, 12.5, 'poolWindowStats cost must not double');
  assert.equal(pageRequests.some((r) => r.model === 'Gemini 4 Neon (High)' && r.page === 2), true);
  assert.equal(pageRequests.some((r) => r.model === 'Gemini Neon (High)' && r.page === 2), false, 'must not request page 2 of 1-page alias');
  // Page 2 (items 16..30, 0-based 15..29) should start at old-15 (newer) and end at new-4 (older)
  assert.equal(page2.items[0].reqId, 'old-15');
  assert.equal(page2.items.at(-1).reqId, 'new-4');

  // Filtering by a non-AGY model skips AGY rows but preserves poolWindowStats on AGY quota card!
  const localOnly = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    model: 'GPT-6.3 Astra',
    codexDir,
    openCodeDbPath,
    embedManager: {
      getStatus: embedManager.getStatus,
      proxyApi: embedManager.proxyApi,
    },
    agyOverview,
    nowMs: NOW,
  });
  const agyCardOnSkip = localOnly.quotaCards.find((c) => c.poolKey === 'Gemini');
  assert.equal(agyCardOnSkip?.weekCalls, 42, '0-alias skip must still preserve AGY poolWindowStats');

  // Partial alias failure must fail closed and mark agy degraded
  failSecondAlias = true;
  const degradedRes = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: 'all',
    model: 'Gemini Neon (High)',
    codexDir,
    openCodeDbPath,
    embedManager,
    agyOverview,
    nowMs: NOW,
  });
  assert.equal(degradedRes.degradedSources.includes('agy'), true);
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

test('regression guard: hub diagnostics user-visible fields never leak legacy abbreviations', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const dbPath = path.join(root, 'opencode.db');
  fs.mkdirSync(dataDir, { recursive: true });

  const codexFile = path.join(codexDir, 'sessions', '2026', '12', 'clean.jsonl');
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(
    codexFile,
    jsonl([
      {
        timestamp: new Date((NOW_SEC - 600) * 1000).toISOString(),
        type: 'session_meta',
        payload: { id: 'clean-codex', cwd: 'C:\\work\\clean-codex' },
      },
      {
        timestamp: new Date((NOW_SEC - 500) * 1000).toISOString(),
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 1000, output_tokens: 100 } },
      },
    ]),
    'utf8',
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('clean-go', 'C:\\work\\clean-go', '', null);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('clean-zen', 'C:\\work\\clean-zen', '', null);
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
      'm-go',
      'clean-go',
      'assistant',
      (NOW_SEC - 400) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
        tokens: { input: 500, cache: { read: 500, write: 0 }, output: 50 },
        cost: 0.01,
      }),
    );
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
      'm-zen',
      'clean-zen',
      (NOW_SEC - 300) * 1000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 200, cache: { read: 100, write: 0 }, output: 20 },
        cost: 0,
      }),
    );
  } finally {
    db.close();
  }

  const agyItemBase = {
    title: '',
    projectName: 'clean-project',
    projectKey: 'clean-project',
    ts: NOW_SEC - 200,
    stepIdx: 1,
    inTok: 1000,
    cacheRead: 4000,
    outTok: 100,
    thinkTok: 0,
    respTok: 100,
    ctxTok: 5000,
    totalTok: 5100,
    cacheRate: 0.8,
    deltaSec: 10,
    diagStatus: 'normal',
    costUsd: 0.01,
  };
  const agyEmbed = {
    getStatus: () => ({ diag: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      if (apiPath === '/api/fx') {
        return { status: 200, body: JSON.stringify({ fx: { rate: 7.1, mode: 'auto', stale: false } }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          summary: {
            totalCalls: 2,
            totalCostUsd: 0.02,
            inTok: 2000,
            cacheRead: 8000,
            cacheWrite: 0,
            outTok: 200,
            thinkTok: 0,
            forkedDuplicatesFolded: 0,
            bySource: { cli: 1, wsl: 1 },
          },
          items: [
            { ...agyItemBase, cid: 'clean-agy-gemini', source: 'cli', model: 'Gemini Neon', pool: 'Gemini' },
            {
              ...agyItemBase,
              cid: 'clean-agy-claude',
              source: 'wsl',
              model: 'Claude Sonnet 5.5',
              pool: 'Claude',
              ts: NOW_SEC - 190,
            },
          ],
          facets: { models: ['Gemini Neon', 'Claude Sonnet 5.5'], pools: ['Gemini', 'Claude'], projects: [] },
          pagination: { page: 1, pageSize: 200, totalItems: 2, totalPages: 1 },
          poolWindowStats: {},
        }),
      };
    },
  };
  const resetAt = new Date((NOW_SEC + 4 * 86400) * 1000).toISOString();
  const result = await queryHubDiagnostics({
    scope: 'all',
    rangePreset: '1h',
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager: agyEmbed,
    gptSnapshot: { ok: true, planType: 'plus', rem5h: 50, reset5hAt: resetAt, rem7d: 60, reset7dAt: resetAt },
    opcSnapshot: {
      go: {
        ok: true,
        rolling: { remPct: 70, resetsAt: resetAt },
        weekly: { remPct: 70, resetsAt: resetAt },
        monthly: { remPct: 70, resetsAt: resetAt },
      },
      zen: { ok: true },
    },
    agyOverview: {
      available: true,
      upstreamSource: 'cdp',
      tier: 'Google AI Pro',
      pools: {
        gemini: {
          windows: {
            '5h': { available: true, remPct: 80, resetAt },
            '7d': { available: true, remPct: 80, resetAt },
          },
        },
        claude: {
          windows: {
            '5h': { available: true, remPct: 90, resetAt },
            '7d': { available: true, remPct: 90, resetAt },
          },
        },
      },
    },
    nowMs: NOW_SEC * 1000,
  });

  assert.equal(result.items.some((it) => it.platform === 'agy'), true);
  assert.equal(result.items.some((it) => it.sourceLabel === 'OpenCode · Go'), true);
  assert.equal(result.items.some((it) => it.sourceLabel === 'OpenCode · Zen'), true);
  assert.equal(result.items.some((it) => it.sourceLabel === 'Antigravity CLI'), true);
  assert.equal(result.items.some((it) => it.sourceLabel === 'Antigravity WSL2'), true);
  assert.equal(result.items.some((it) => it.poolLabel === 'Antigravity · Claude & GPT'), true);

  const visible = [
    ...collectUserVisibleFields(result),
    ...collectUserVisibleFields(buildQuotaSourceBadge({ scope: 'all', agyOverview: null })),
    ...collectUserVisibleFields(buildQuotaSourceBadge({ scope: 'all', agyOverview: { available: true, upstreamSource: 'cdp' } })),
    ...collectUserVisibleFields(buildQuotaSourceBadge({ scope: 'gpt' })),
    ...collectUserVisibleFields(buildQuotaSourceBadge({ scope: 'opc' })),
  ];
  const leaks = visible.filter(([, text]) => LEGACY_USER_VISIBLE_RE.test(text));
  assert.deepEqual(leaks, [], `legacy abbreviations leaked in visible fields: ${JSON.stringify(leaks)}`);
  assert.equal(
    visible.some(([, text]) => /GPT · Codex|GPT \(Codex/.test(text)),
    false,
  );
  // Internal compatibility keys stay unchanged
  assert.deepEqual(
    result.quotaCards.map((c) => c.poolKey),
    ['Gemini', 'Claude', 'GPT', 'OPC · Go', 'OPC · Zen'],
  );
});

/* ------------------------------------------------------------------ */
/* Reasoning effort parsing: Codex JSONL + OpenCode SQLite             */
/* ------------------------------------------------------------------ */

test('hub-diag Codex parses turn_context reasoning effort and invalidates v3 index cache', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'effort.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'effort-gpt', cwd: 'C:\\repo\\effort', model: 'gpt-6.3-astra' } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
      },
      // Explicit default clears the prior turn's effort instead of inheriting it.
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'default' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50 } },
      },
    ]),
  );

  const query = {
    scope: 'gpt',
    rangePreset: 'all',
    codexDir,
    dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    nowMs: NOW,
  };
  const first = await queryHubDiagnostics(query);
  assert.equal(first.items.length, 2);
  const highItem = first.items.find((it) => it.effort === 'High');
  assert.ok(highItem, 'expected a High effort item');
  assert.equal(highItem.model, 'GPT-6.3 Astra (High)');
  assert.equal(highItem.rawModel, 'gpt-6.3-astra (High)');
  assert.ok(highItem.costUsd > 0);
  const plainItem = first.items.find((it) => it.effort === '');
  assert.ok(plainItem, 'expected the default-effort item to remain unqualified');
  assert.equal(plainItem.model, 'GPT-6.3 Astra');
  assert.ok(first.facets.models.includes('GPT-6.3 Astra (High)'));
  assert.ok(first.facets.models.includes('GPT-6.3 Astra'));

  const filtered = await queryHubDiagnostics({ ...query, model: 'GPT-6.3 Astra (High)' });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].effort, 'High');

  // Downgrade the persisted index to v3 with stripped effort fields: must rescan and heal.
  const indexPath = path.join(dataDir, 'diag-index-codex.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  assert.equal(index.version, 4);
  index.version = 3;
  for (const entry of Object.values(index.files)) {
    for (const call of entry.conversation.resolvedCalls) {
      call.model = 'gpt-6.3-astra';
      call.effort = '';
    }
  }
  fs.writeFileSync(indexPath, JSON.stringify(index));

  const refreshed = await queryHubDiagnostics(query);
  assert.equal(refreshed.items.some((it) => it.model === 'GPT-6.3 Astra (High)' && it.effort === 'High'), true);
  const healedIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  assert.equal(healedIndex.version, 4);
});

test('hub-diag OpenCode reads session_message model.variant and legacy message parentID fallback', async (t) => {
  const root = makeTmpRoot(t);
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('diag-v2', 'C:\\repo\\diag-v2', 'Diag V2');
    db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('diag-v1', 'C:\\repo\\diag-v1', 'Diag V1');
    const insV2 = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const insV1 = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    insV2.run(
      'diag-high',
      'diag-v2',
      'assistant',
      (NOW_SEC - 300) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'high' },
        tokens: { input: 1000, cache: { read: 0, write: 0 }, output: 100 },
      }),
    );
    insV2.run(
      'diag-default',
      'diag-v2',
      'assistant',
      (NOW_SEC - 250) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'default' },
        tokens: { input: 800, cache: { read: 0, write: 0 }, output: 80 },
      }),
    );
    insV1.run(
      'diag-user-parent',
      'diag-v1',
      (NOW_SEC - 240) * 1000,
      JSON.stringify({ role: 'user', model: { variant: 'high' } }),
    );
    insV1.run(
      'diag-legacy-child',
      'diag-v1',
      (NOW_SEC - 200) * 1000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'deepseek-v4.1-flash-free',
        parentID: 'diag-user-parent',
        tokens: { input: 600, cache: { read: 0, write: 0 }, output: 60 },
      }),
    );
  } finally {
    db.close();
  }

  const result = await queryHubDiagnostics({
    scope: 'opc',
    rangePreset: 'all',
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    nowMs: NOW,
  });
  assert.equal(result.items.length, 3);
  const highItem = result.items.find((it) => it.reqId === 'diag-high');
  assert.equal(highItem.model, 'DeepSeek V4.1 Flash (High)');
  assert.equal(highItem.effort, 'High');
  assert.equal(highItem.rawModel, 'deepseek-v4.1-flash (High)');
  assert.ok(highItem.costUsd > 0);
  const defaultItem = result.items.find((it) => it.reqId === 'diag-default');
  assert.equal(defaultItem.model, 'DeepSeek V4.1 Flash');
  assert.equal(defaultItem.effort, '');
  const legacyItem = result.items.find((it) => it.reqId === 'diag-legacy-child');
  assert.equal(legacyItem.model, 'DeepSeek V4.1 Flash (Free · High)');
  assert.equal(legacyItem.effort, 'High');
  assert.ok(legacyItem.costUsd > 0);

  assert.ok(result.facets.models.includes('DeepSeek V4.1 Flash (High)'));
  assert.ok(result.facets.models.includes('DeepSeek V4.1 Flash'));
  assert.ok(result.facets.models.includes('DeepSeek V4.1 Flash (Free · High)'));

  const filtered = await queryHubDiagnostics({
    scope: 'opc',
    rangePreset: 'all',
    model: 'DeepSeek V4.1 Flash (High)',
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    nowMs: NOW,
  });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].reqId, 'diag-high');
  assert.ok(filtered.summary.totalCostUsd > 0);
});

test('analyzeConversationCalls treats effort-only switches as same base model for cache_drop', () => {
  const analyzed = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 120, model: 'gpt-6.3-astra (High)', inTok: 1000, cacheRead: 19000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, model: 'gpt-6.3-astra (XHigh)', inTok: 19000, cacheRead: 1000, reqId: 'b' }),
  ]);
  const drop = analyzed[1];
  assert.equal(drop.model, 'gpt-6.3-astra (XHigh)');
  assert.equal(drop.diagStatus, 'cache_drop');
  assert.equal(drop.lostCacheTok, 19000);
  assert.ok(Math.abs(drop.wasteUsd - 0.1444) < 1e-9);

  const switched = analyzeConversationCalls([
    makeCall({ stepIdx: 0, ts: NOW_SEC - 120, model: 'gpt-6.3-astra (High)', inTok: 1000, cacheRead: 19000, reqId: 'a' }),
    makeCall({ stepIdx: 1, ts: NOW_SEC - 60, model: 'gpt-6.2-sol (High)', inTok: 19000, cacheRead: 1000, reqId: 'b' }),
  ]);
  assert.equal(switched[1].diagStatus, 'model_switch');
});

test('hub-diag Codex turn_context with missing or null effort clears prior effort', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'effort-missing.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'effort-missing', cwd: 'C:\\repo\\effort-missing', model: 'gpt-6.3-astra' } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
      },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50 } },
      },
    ]),
  );
  fs.writeFileSync(
    path.join(sessions, 'effort-null.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'effort-null', cwd: 'C:\\repo\\effort-null', model: 'gpt-6.3-astra' } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 100 } },
      },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: null } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 40 } },
      },
    ]),
  );

  const result = await queryHubDiagnostics({
    scope: 'gpt',
    rangePreset: 'all',
    codexDir,
    dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    nowMs: NOW,
  });
  assert.equal(result.items.length, 4);
  assert.equal(result.items.filter((it) => it.effort === 'High').length, 2);
  const cleared = result.items.filter((it) => it.effort === '');
  assert.equal(cleared.length, 2);
  for (const item of cleared) assert.equal(item.model, 'GPT-6.3 Astra');
});

test('hub-diag OpenCode session_message parent variant fallback and explicit empty variant', async (t) => {
  const root = makeTmpRoot(t);
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'diag-v2',
      'C:\\repo\\diag-v2',
      'Diag V2',
      JSON.stringify({ id: 'deepseek-v4.1-flash', variant: 'low' }),
    );
    const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    ins.run(
      'diag-v2-user',
      'diag-v2',
      'user',
      (NOW_SEC - 300) * 1000,
      JSON.stringify({ model: { variant: 'high' } }),
    );
    ins.run(
      'diag-v2-child',
      'diag-v2',
      'assistant',
      (NOW_SEC - 280) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
        parentID: 'diag-v2-user',
        tokens: { input: 1000, cache: { read: 0, write: 0 }, output: 100 },
      }),
    );
    ins.run(
      'diag-v2-empty-user',
      'diag-v2',
      'user',
      (NOW_SEC - 260) * 1000,
      JSON.stringify({ model: { variant: 'high' } }),
    );
    ins.run(
      'diag-v2-empty-child',
      'diag-v2',
      'assistant',
      (NOW_SEC - 240) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: '' },
        parentID: 'diag-v2-empty-user',
        tokens: { input: 700, cache: { read: 0, write: 0 }, output: 70 },
      }),
    );
    ins.run(
      'diag-v2-empty-top',
      'diag-v2',
      'assistant',
      (NOW_SEC - 220) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
        variant: '',
        parentID: 'diag-v2-empty-user',
        tokens: { input: 600, cache: { read: 0, write: 0 }, output: 60 },
      }),
    );
  } finally {
    db.close();
  }

  const result = await queryHubDiagnostics({
    scope: 'opc',
    rangePreset: 'all',
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    nowMs: NOW,
  });
  assert.equal(result.items.length, 3);
  const child = result.items.find((it) => it.reqId === 'diag-v2-child');
  assert.equal(child.model, 'DeepSeek V4.1 Flash (High)');
  assert.equal(child.effort, 'High');
  const emptyChild = result.items.find((it) => it.reqId === 'diag-v2-empty-child');
  assert.equal(emptyChild.model, 'DeepSeek V4.1 Flash');
  assert.equal(emptyChild.effort, '');
  const emptyTop = result.items.find((it) => it.reqId === 'diag-v2-empty-top');
  assert.equal(emptyTop.model, 'DeepSeek V4.1 Flash');
  assert.equal(emptyTop.effort, '');
});

test('hub-diag search matches middle-dot display model labels with effort and free tiers', async (t) => {
  const root = makeTmpRoot(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const sessions = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(NOW - 1000).toISOString();
  fs.writeFileSync(
    path.join(sessions, 'search-dot.jsonl'),
    jsonl([
      { timestamp: ts, type: 'session_meta', payload: { id: 'search-dot', cwd: 'C:\\repo\\search-dot', model: 'gpt-6.3-astra' } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
      {
        timestamp: ts,
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
      },
    ]),
  );
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('search-dot-opc', 'C:\\repo\\search-dot-opc', 'Search Dot OPC');
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
      'search-dot-free',
      'search-dot-opc',
      'assistant',
      (NOW_SEC - 200) * 1000,
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash-free', variant: 'high' },
        tokens: { input: 1200, cache: { read: 0, write: 0 }, output: 120 },
      }),
    );
  } finally {
    db.close();
  }

  const baseQuery = {
    scope: 'all',
    rangePreset: 'all',
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    nowMs: NOW,
  };
  const gptRes = await queryHubDiagnostics({ ...baseQuery, search: 'GPT-6.3 Astra · High' });
  assert.equal(gptRes.items.length, 1);
  assert.equal(gptRes.items[0].model, 'GPT-6.3 Astra (High)');

  const freeRes = await queryHubDiagnostics({ ...baseQuery, search: 'DeepSeek V4.1 Flash · Free · High' });
  assert.equal(freeRes.items.length, 1);
  assert.equal(freeRes.items[0].model, 'DeepSeek V4.1 Flash (Free · High)');
});
