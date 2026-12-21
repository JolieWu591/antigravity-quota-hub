import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  VALID_TOKEN_RANGES,
  classifyOpenCodeProvider,
  collectCodexTokenAnalytics,
  collectHubTokenAnalytics,
  collectOpenCodeTokenAnalytics,
  computeCacheHitRate,
  normalizeTokenRange,
  probeAgyTokenAnalytics,
  toGmt8DateKey,
} from '../sidecar/lib/token-analytics.mjs';
import { queryHubDiagnostics } from '../sidecar/lib/hub-diag.mjs';
import { createPricingRegistry } from '../sidecar/lib/pricing.mjs';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-15T12:00:00.000Z'); // 2026-12-15 20:00 GMT+8
const TODAY_KEY = '2026-12-15';
const SECRET_DB_HOST = 'C:\\Users\\example\\secret-dir\\opencode.db';

function makeTempDir(t, prefix = 'eqb-token-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  });
  return root;
}

function jsonl(entries) {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

function sessionMeta(id, cwd, timestamp = new Date(NOW - 10 * DAY).toISOString()) {
  return { timestamp, type: 'session_meta', payload: { id, cwd } };
}

function tokenUsageRecord(timestamp, usage, extra = {}) {
  return {
    timestamp,
    type: 'token_usage_record',
    payload: {
      model: extra.model || 'gpt-5-codex',
      usage,
      ...(extra.costUsd !== undefined ? { cost_usd: extra.costUsd } : {}),
      ...(extra.lastUsageIncludesReasoning !== undefined
        ? { last_usage_includes_reasoning: extra.lastUsageIncludesReasoning }
        : {}),
    },
  };
}

function tokenCountEvent(timestamp, info, extra = {}) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info,
      ...(extra.model ? { model: extra.model } : {}),
      ...(extra.lastUsageIncludesReasoning !== undefined
        ? { last_usage_includes_reasoning: extra.lastUsageIncludesReasoning }
        : {}),
    },
  };
}

function writeCodexFile(root, relativePath, entries) {
  const full = path.join(root, 'sessions', relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, jsonl(entries), 'utf8');
  return full;
}

function createOpenCodeDb(t, dbPath) {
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
      'ses_v2',
      '/home/user/proj-v2',
      'V2 Session',
    );
    db.prepare('INSERT INTO session (id, directory, title) VALUES (?, ?, ?)').run(
      'ses_v1',
      '/home/user/proj-v1',
      'V1 Session',
    );

    const insertV2 = db.prepare(
      'INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)',
    );
    const insertV1 = db.prepare(
      'INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
    );

    const msgGo = {
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash-free' },
      tokens: {
        input: 1000,
        output: 200,
        reasoning: 50,
        cache: { read: 4000, write: 100 },
      },
      cost: 0,
    };
    insertV2.run(
      'm1',
      'ses_v2',
      'assistant',
      Date.parse('2026-12-10T12:00:00.000Z'),
      JSON.stringify(msgGo),
    );

    // v1 duplicate of m1 with different numbers: must be deduplicated.
    insertV1.run(
      'm1',
      'ses_v1',
      Date.parse('2026-12-10T12:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 99999, output: 99999, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    );

    // Non-whitelisted providers in v2.
    insertV2.run(
      'm2',
      'ses_v2',
      'assistant',
      Date.parse('2026-12-11T12:00:00.000Z'),
      JSON.stringify({
        model: { providerID: 'minimax-cn-coding-plan', id: 'MiniMax-M2' },
        tokens: { input: 50000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 1.5,
      }),
    );

    // Zen message with whitespace/case provider and preserved positive cost.
    insertV2.run(
      'm4',
      'ses_v2',
      'assistant',
      Date.parse('2026-12-14T12:00:00.000Z'),
      JSON.stringify({
        model: { providerID: ' OpenCode-Zen ', id: 'deepseek-v4.1-flash-free' },
        tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.5,
      }),
    );

    // Seconds timestamp (< 1e12) + top-level providerID + top-level modelID.
    const m5Sec = Math.floor(Date.parse('2026-12-15T01:00:00.000Z') / 1000);
    insertV2.run(
      'm5',
      'ses_v2',
      'assistant',
      m5Sec,
      JSON.stringify({
        providerID: 'opencode',
        modelID: 'gpt-5-mini',
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    );

    // v1 assistant Go message.
    insertV1.run(
      'm6',
      'ses_v1',
      Date.parse('2026-12-15T10:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 2000, write: 0 } },
        cost: 0,
      }),
    );

    // v1 user message with tokens must be ignored.
    insertV1.run(
      'm7',
      'ses_v1',
      Date.parse('2026-12-15T10:01:00.000Z'),
      JSON.stringify({
        role: 'user',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 7777, output: 7777, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );

    // v1 minimax and unknown providers must be dropped.
    insertV1.run(
      'm8',
      'ses_v1',
      Date.parse('2026-12-12T10:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'minimax',
        modelID: 'minimax-m2',
        tokens: { input: 88888, output: 888, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 2,
      }),
    );
    insertV1.run(
      'm9',
      'ses_v1',
      Date.parse('2026-12-12T11:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'unknown-provider',
        modelID: 'mystery',
        tokens: { input: 12345, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 1,
      }),
    );
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ */
/* 1. Pure helpers + Codex incremental cache & parsing                 */
/* ------------------------------------------------------------------ */

test('range helpers, GMT+8 date key, provider whitelist and cache hit rate', () => {
  assert.deepEqual([...VALID_TOKEN_RANGES], ['today', '7d', '30d', '90d', 'all']);
  assert.equal(normalizeTokenRange('7d'), '7d');
  assert.equal(normalizeTokenRange(' 90D '), '90d');
  assert.equal(normalizeTokenRange('bogus'), '30d');
  assert.equal(normalizeTokenRange(''), '30d');
  assert.equal(normalizeTokenRange(undefined), '30d');

  // GMT+8 midnight boundary: 16:00Z is 00:00 next day in GMT+8.
  assert.equal(toGmt8DateKey(Date.parse('2026-12-14T16:00:00.000Z')), '2026-12-15');
  assert.equal(toGmt8DateKey(Date.parse('2026-12-14T15:59:59.999Z')), '2026-12-14');
  assert.equal(toGmt8DateKey(Date.parse('2026-12-15T12:00:00.000Z')), TODAY_KEY);

  assert.deepEqual(classifyOpenCodeProvider('opencode-go'), {
    platform: 'opc',
    tier: 'opc-go',
    label: 'OpenCode · Go',
  });
  assert.deepEqual(classifyOpenCodeProvider('  OPENCODE '), {
    platform: 'opc',
    tier: 'opc-zen',
    label: 'OpenCode · Zen',
  });
  assert.equal(classifyOpenCodeProvider('opencode-zen').tier, 'opc-zen');
  assert.equal(classifyOpenCodeProvider('minimax'), null);
  assert.equal(classifyOpenCodeProvider('minimax-cn-coding-plan'), null);
  assert.equal(classifyOpenCodeProvider(''), null);
  assert.equal(classifyOpenCodeProvider(undefined), null);

  assert.equal(computeCacheHitRate({ input: 0, cacheRead: 0, cacheWrite: 0 }), 0);
  assert.equal(computeCacheHitRate({ input: 500, cacheRead: 400, cacheWrite: 100 }), 0.4);
  assert.equal(computeCacheHitRate({ input: -10, cacheRead: 10, cacheWrite: 0 }), 1);
  const nearOne = computeCacheHitRate({ input: 100, cacheRead: 99999, cacheWrite: 0 });
  assert.ok(nearOne > 0.999 && nearOne <= 1);
  for (const sample of [
    { input: 1, cacheRead: 0, cacheWrite: 0 },
    { input: 0, cacheRead: 100, cacheWrite: 0 },
    { input: 10, cacheRead: 20, cacheWrite: 30 },
    { input: NaN, cacheRead: 5, cacheWrite: 5 },
  ]) {
    const rate = computeCacheHitRate(sample);
    assert.ok(Number.isFinite(rate) && rate >= 0 && rate <= 1);
  }
});

test('Codex cache is incremental, invalidates on update and prunes deleted files', (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const first = writeCodexFile(codexDir, path.join('2026', '12', 'one.jsonl'), [
    sessionMeta('sess-one', '/work/alpha'),
    tokenUsageRecord('2026-12-15T01:00:00.000Z', {
      input_tokens: 1000,
      cached_input_tokens: 400,
      cache_write_input_tokens: 100,
      output_tokens: 200,
      reasoning_output_tokens: 50,
      total_tokens: 1200,
    }),
  ]);

  const firstRun = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(firstRun.available, true);
  assert.equal(firstRun.parsedFiles, 1);
  assert.equal(firstRun.cacheHits, 0);
  assert.equal(firstRun.records.length, 1);
  const cacheFile = path.join(dataDir, 'token-index-codex.json');
  assert.equal(fs.existsSync(cacheFile), true);

  const secondRun = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(secondRun.parsedFiles, 0);
  assert.equal(secondRun.cacheHits, 1);
  assert.equal(secondRun.records.length, 1);
  assert.deepEqual(secondRun.records, firstRun.records);

  // Update the same file (size changes) -> exactly one file re-parsed.
  fs.appendFileSync(
    first,
    jsonl([
      tokenUsageRecord('2026-12-15T02:00:00.000Z', {
        input_tokens: 10,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 5,
        reasoning_output_tokens: 0,
        total_tokens: 15,
      }),
    ]),
    'utf8',
  );
  const afterUpdate = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(afterUpdate.parsedFiles, 1);
  assert.equal(afterUpdate.cacheHits, 0);
  assert.equal(afterUpdate.records.length, 2);

  // Add a second file -> one cache hit + one parse.
  const second = writeCodexFile(codexDir, path.join('2026', '12', 'two.jsonl'), [
    sessionMeta('sess-two', '/work/beta'),
    tokenUsageRecord('2026-12-15T03:00:00.000Z', {
      input_tokens: 7,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 10,
    }),
  ]);
  const afterAdd = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(afterAdd.filesScanned, 2);
  assert.equal(afterAdd.parsedFiles, 1);
  assert.equal(afterAdd.cacheHits, 1);
  assert.equal(afterAdd.records.length, 3);

  // Delete the second file -> its cached records are pruned.
  fs.unlinkSync(second);
  const afterDelete = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(afterDelete.filesScanned, 1);
  assert.equal(afterDelete.parsedFiles, 0);
  assert.equal(afterDelete.cacheHits, 1);
  assert.equal(afterDelete.records.length, 2);
  const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.deepEqual(Object.keys(persisted.files), [first]);
});

test('Codex collector degrades to memory when dataDir is omitted or unwritable', (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  writeCodexFile(codexDir, 'one.jsonl', [
    sessionMeta('s1', '/work/memory'),
    tokenUsageRecord('2026-12-15T01:00:00.000Z', {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
    }),
  ]);

  const noDataDir = collectCodexTokenAnalytics({ codexDir, nowMs: NOW });
  assert.equal(noDataDir.records.length, 1);
  assert.equal(noDataDir.cachePersisted, false);
  assert.equal(noDataDir.parsedFiles, 1);
  const again = collectCodexTokenAnalytics({ codexDir, nowMs: NOW });
  assert.equal(again.parsedFiles, 1);
  assert.equal(again.cacheHits, 0);

  // dataDir points at an existing regular file -> persistence fails gracefully.
  const notADir = path.join(root, 'not-a-dir');
  fs.writeFileSync(notADir, 'x', 'utf8');
  const unwritable = collectCodexTokenAnalytics({ codexDir, dataDir: notADir, nowMs: NOW });
  assert.equal(unwritable.records.length, 1);
  assert.equal(unwritable.cachePersisted, false);
});

test('Codex anti-double-counting prefers token_usage_record over token_count', (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  writeCodexFile(codexDir, 'mixed.jsonl', [
    sessionMeta('mixed-session', '/work/mixed'),
    tokenCountEvent('2026-12-15T00:30:00.000Z', {
      last_token_usage: {
        input_tokens: 100,
        cached_input_tokens: 20,
        output_tokens: 30,
        reasoning_output_tokens: 10,
        total_tokens: 150,
      },
    }),
    tokenUsageRecord('2026-12-15T01:00:00.000Z', {
      input_tokens: 1000,
      cached_input_tokens: 400,
      cache_write_input_tokens: 100,
      output_tokens: 200,
      reasoning_output_tokens: 50,
      total_tokens: 1200,
    }),
    tokenCountEvent('2026-12-15T01:00:00.000Z', {
      last_token_usage: {
        input_tokens: 999999,
        cached_input_tokens: 0,
        output_tokens: 999999,
        reasoning_output_tokens: 0,
        total_tokens: 1999998,
      },
    }),
  ]);

  const result = collectCodexTokenAnalytics({ codexDir, nowMs: NOW });
  assert.equal(result.records.length, 1);
  const rec = result.records[0];
  assert.equal(rec.platform, 'gpt');
  assert.equal(rec.tier, 'gpt');
  assert.equal(rec.model, 'gpt-5-codex');
  assert.equal(rec.projectName, 'mixed');
  assert.equal(rec.sessionId, 'mixed-session');
  // All 5 token types preserved; standard OpenAI semantics (output includes reasoning).
  assert.equal(rec.input, 500);
  assert.equal(rec.cacheRead, 400);
  assert.equal(rec.cacheWrite, 100);
  assert.equal(rec.output, 200);
  assert.equal(rec.reasoning, 50);
  assert.equal(rec.totalTokens, 1200);
  assert.equal(rec.netTokens, 700);
  assert.ok(rec.costUsd > 0);
  const rate = computeCacheHitRate(rec);
  assert.ok(rate >= 0 && rate <= 1);
  assert.equal(rate, 0.4);
});

test('Codex falls back to token_count: last_token_usage, cumulative deltas and reasoning flags', (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');

  writeCodexFile(codexDir, 'last.jsonl', [
    sessionMeta('last-session', '/work/last'),
    tokenCountEvent('2026-12-15T01:00:00.000Z', {
      last_token_usage: {
        input_tokens: 100,
        cached_input_tokens: 20,
        cache_write_input_tokens: 5,
        output_tokens: 30,
        reasoning_output_tokens: 10,
        total_tokens: 155,
      },
    }),
  ]);

  writeCodexFile(codexDir, 'cumulative.jsonl', [
    sessionMeta('cum-session', '/work/cum'),
    tokenCountEvent('2026-12-15T01:00:00.000Z', {
      total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }),
    // Identical repeated cumulative snapshot must be skipped.
    tokenCountEvent('2026-12-15T01:05:00.000Z', {
      total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }),
    tokenCountEvent('2026-12-15T01:10:00.000Z', {
      total_token_usage: { input_tokens: 25, output_tokens: 10, total_tokens: 35 },
    }),
  ]);

  writeCodexFile(codexDir, 'reasoning-flag.jsonl', [
    sessionMeta('flag-session', '/work/flag'),
    tokenCountEvent(
      '2026-12-15T01:00:00.000Z',
      {
        last_token_usage: {
          input_tokens: 10,
          cached_input_tokens: 0,
          output_tokens: 5,
          reasoning_output_tokens: 3,
          total_tokens: 18,
        },
      },
      { lastUsageIncludesReasoning: false },
    ),
  ]);

  writeCodexFile(codexDir, 'total-reasoning.jsonl', [
    sessionMeta('reason-total', '/work/reason'),
    tokenUsageRecord('2026-12-15T01:00:00.000Z', {
      input_tokens: 100,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: 5,
      total_tokens: 115,
    }),
  ]);

  const result = collectCodexTokenAnalytics({ codexDir, nowMs: NOW });
  const bySession = new Map();
  for (const rec of result.records) {
    if (!bySession.has(rec.sessionId)) bySession.set(rec.sessionId, []);
    bySession.get(rec.sessionId).push(rec);
  }

  const last = bySession.get('last-session');
  assert.equal(last.length, 1);
  // total_tokens 155 matches rawInput+cacheRead+cacheWrite+rawOutput -> synthetic uncached form.
  assert.equal(last[0].input, 100);
  assert.equal(last[0].cacheRead, 20);
  assert.equal(last[0].cacheWrite, 5);
  assert.equal(last[0].output, 30);
  assert.equal(last[0].reasoning, 10);
  assert.equal(last[0].totalTokens, 155);
  assert.equal(last[0].netTokens, 130);

  const cumulative = bySession.get('cum-session');
  assert.equal(cumulative.length, 2);
  assert.equal(cumulative[0].input, 10);
  assert.equal(cumulative[0].output, 5);
  assert.equal(cumulative[0].totalTokens, 15);
  assert.equal(cumulative[1].input, 15);
  assert.equal(cumulative[1].output, 5);
  assert.equal(cumulative[1].totalTokens, 20);
  assert.equal(cumulative[1].netTokens, 20);

  const flagged = bySession.get('flag-session');
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].input, 10);
  assert.equal(flagged[0].output, 5);
  assert.equal(flagged[0].reasoning, 3);
  assert.equal(flagged[0].totalTokens, 18);
  assert.equal(flagged[0].netTokens, 18);

  const reasonTotal = bySession.get('reason-total');
  assert.equal(reasonTotal.length, 1);
  assert.equal(reasonTotal[0].input, 100);
  assert.equal(reasonTotal[0].output, 10);
  assert.equal(reasonTotal[0].reasoning, 5);
  assert.equal(reasonTotal[0].totalTokens, 115);
  assert.equal(reasonTotal[0].netTokens, 115);
});

/* ------------------------------------------------------------------ */
/* 2. OpenCode real SQLite + 3. CLI fallback                           */
/* ------------------------------------------------------------------ */

test('OpenCode SQLite reads v2+v1, dedupes ids, splits Go/Zen and drops MiniMax', async (t) => {
  const root = makeTempDir(t);
  const dbPath = path.join(root, 'opencode.db');
  createOpenCodeDb(t, dbPath);
  const beforeBytes = fs.readFileSync(dbPath);

  let cliCalls = 0;
  const result = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: dbPath,
    range: 'all',
    nowMs: NOW,
    execImpl: () => {
      cliCalls += 1;
      throw new Error('CLI must not be called when SQLite works');
    },
  });

  assert.equal(cliCalls, 0);
  assert.equal(result.available, true);
  assert.equal(result.source, 'sqlite');
  assert.equal(result.reason, null);
  assert.equal(result.records.length, 4);

  const providers = result.records.map((r) => r.providerID);
  assert.equal(providers.some((p) => p.includes('minimax')), false);
  assert.equal(providers.includes('unknown-provider'), false);
  const serialized = JSON.stringify(result.records);
  assert.equal(/minimax/i.test(serialized), false);
  assert.equal(serialized.includes('99999'), false);

  const m1 = result.records.find((r) => r.sessionId === 'ses_v2' && r.ts === Date.parse('2026-12-10T12:00:00.000Z'));
  assert.ok(m1);
  assert.equal(m1.tier, 'opc-go');
  assert.equal(m1.providerID, 'opencode-go');
  assert.equal(m1.model, 'deepseek-v4.1-flash-free');
  assert.equal(m1.projectName, 'proj-v2');
  assert.equal(m1.input, 1000);
  assert.equal(m1.cacheRead, 4000);
  assert.equal(m1.cacheWrite, 100);
  assert.equal(m1.output, 200);
  assert.equal(m1.reasoning, 50);
  assert.equal(m1.totalTokens, 5350);
  assert.equal(m1.netTokens, 1250);
  assert.ok(m1.costUsd > 0);

  const m4 = result.records.find(
    (r) => r.sessionId === 'ses_v2' && r.ts === Date.parse('2026-12-14T12:00:00.000Z'),
  );
  assert.ok(m4);
  assert.equal(m4.tier, 'opc-zen');
  assert.equal(m4.recordId, 'm4');
  assert.equal(m4.input, 100);
  assert.equal(m4.cacheRead, 0);
  assert.equal(m4.totalTokens, 110);
  assert.equal(m4.netTokens, 110);
  // Official off-peak DeepSeek Flash pricing replaces the stale DB cost=0.5.
  assert.equal(m4.costUsd, 0.000021);

  const m5 = result.records.find((r) => r.sessionId === 'ses_v2' && r.model === 'gpt-5-mini');
  assert.ok(m5);
  assert.equal(m5.tier, 'opc-zen');
  // 2026-12-15T01:00:00Z in seconds was normalized to milliseconds.
  assert.equal(m5.ts, Date.parse('2026-12-15T01:00:00.000Z'));
  assert.equal(m5.totalTokens, 15);

  const m6 = result.records.find((r) => r.sessionId === 'ses_v1' && r.ts === Date.parse('2026-12-15T10:00:00.000Z'));
  assert.ok(m6);
  assert.equal(m6.tier, 'opc-go');
  assert.equal(m6.projectName, 'proj-v1');
  assert.equal(m6.totalTokens, 3100);
  assert.equal(m6.netTokens, 1100);

  assert.equal(result.records.filter((r) => r.tier === 'opc-go').length, 2);
  assert.equal(result.records.filter((r) => r.tier === 'opc-zen').length, 2);
  // v1 duplicate id m1 must not contribute its 99999 tokens.
  const goTotal = result.records
    .filter((r) => r.tier === 'opc-go')
    .reduce((sum, r) => sum + r.totalTokens, 0);
  assert.equal(goTotal, 5350 + 3100);

  // Database file must remain byte-identical (read-only access).
  assert.deepEqual(fs.readFileSync(dbPath), beforeBytes);
});

test('OpenCode CLI fallback applies exact provider whitelist and preserves args', async (t) => {
  const root = makeTempDir(t);
  const missingDb = path.join(root, 'missing', 'opencode.db');
  const calls = [];
  const execImpl = (args, timeoutMs) => {
    calls.push({ args, timeoutMs });
    return JSON.stringify({
      prompts: 9,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      models: [
        {
          model: { providerID: 'opencode-go', id: 'gpt-5-mini' },
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
          cost: 0.02,
          calls: 3,
        },
        {
          model: { providerID: 'minimax-cn-coding-plan', id: 'minimax-m2' },
          tokens: { input: 99999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 1.5,
        },
        {
          providerID: 'opencode-zen',
          modelID: 'deepseek-v4.1-flash-free',
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        },
        {
          providerID: 'opencode',
          modelID: 'glm-5',
          tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        },
        {
          providerID: 'minimax',
          modelID: 'minimax-Text-01',
          tokens: { input: 55555, output: 555, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 2,
        },
        {
          providerID: 'some-unknown',
          modelID: 'mystery',
          tokens: { input: 7777, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 1,
        },
      ],
    });
  };

  const result = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: missingDb,
    range: '7d',
    nowMs: NOW,
    execImpl,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['stats', '--days', '7', '--models', '--json']);
  assert.ok(calls[0].timeoutMs > 0);
  assert.equal(result.available, true);
  assert.equal(result.source, 'cli');
  assert.equal(result.reason, 'db_missing');
  assert.equal(result.records.length, 3);
  assert.equal(result.records.filter((r) => r.tier === 'opc-go').length, 1);
  assert.equal(result.records.filter((r) => r.tier === 'opc-zen').length, 2);
  assert.equal(/minimax/i.test(JSON.stringify(result.records)), false);

  const go = result.records.find((r) => r.tier === 'opc-go');
  assert.equal(go.input, 1000);
  assert.equal(go.cacheRead, 500);
  assert.equal(go.output, 100);
  assert.equal(go.reasoning, 20);
  assert.equal(go.totalTokens, 1620);
  assert.equal(go.netTokens, 1120);
  // Official gpt-5 prefix pricing: 1000*1.25 + 500*0.125 + 120*10 (output+reasoning) per 1M.
  assert.equal(go.costUsd, 0.002513);
  assert.equal(go.calls, 3);
  assert.ok(go.costUsd > 0);
  const zen = result.records.filter((r) => r.tier === 'opc-zen');
  assert.equal(zen.find((r) => r.model === 'deepseek-v4.1-flash-free').totalTokens, 15);
  assert.equal(zen.find((r) => r.model === 'glm-5').totalTokens, 25);
});

test('OpenCode corrupt DB falls back to CLI and complete failure degrades cleanly', async (t) => {
  const root = makeTempDir(t);
  const corruptDb = path.join(root, 'corrupt.db');
  fs.writeFileSync(corruptDb, 'this is definitely not a sqlite database', 'utf8');

  const cliResult = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: corruptDb,
    range: '30d',
    nowMs: NOW,
    execImpl: () =>
      JSON.stringify({
        models: [
          {
            providerID: 'opencode-go',
            modelID: 'deepseek-v4.1-flash-free',
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0.01,
          },
          {
            providerID: 'minimax-cn-coding-plan',
            modelID: 'MiniMax-M2',
            tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 9,
          },
        ],
      }),
  });
  assert.equal(cliResult.available, true);
  assert.equal(cliResult.source, 'cli');
  assert.equal(cliResult.records.length, 1);
  assert.equal(cliResult.records[0].totalTokens, 12);
  assert.equal(/minimax/i.test(JSON.stringify(cliResult.records)), false);
  assert.equal(typeof cliResult.reason, 'string');
  assert.equal(cliResult.reason.includes(root), false);
  assert.equal(JSON.stringify(cliResult).includes(root), false);

  const failure = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: corruptDb,
    range: '30d',
    nowMs: NOW,
    execImpl: () => {
      throw new Error(`spawn opencode ENOENT ${SECRET_DB_HOST}`);
    },
  });
  assert.equal(failure.available, false);
  assert.equal(failure.source, 'unavailable');
  assert.deepEqual(failure.records, []);
  assert.equal(typeof failure.message, 'string');
  assert.equal(JSON.stringify(failure).includes(SECRET_DB_HOST), false);
  assert.equal(JSON.stringify(failure).includes('Users'), false);

  const missingFailure = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: path.join(root, 'nope', 'opencode.db'),
    range: 'today',
    nowMs: NOW,
    execImpl: () => {
      throw new Error('timeout while running opencode stats');
    },
  });
  assert.equal(missingFailure.available, false);
  assert.equal(missingFailure.source, 'unavailable');
  assert.equal(missingFailure.reason, 'timeout');
  assert.deepEqual(missingFailure.records, []);
});

test('Hub aggregates SQLite OpenCode with Go/Zen split and zero MiniMax leakage', async (t) => {
  const root = makeTempDir(t);
  const dbPath = path.join(root, 'opencode.db');
  createOpenCodeDb(t, dbPath);
  const codexDir = path.join(root, 'empty-codex');

  const result = await collectHubTokenAnalytics({
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    range: 'all',
    nowMs: NOW,
    embedManager: null,
    execImpl: () => {
      throw new Error('CLI must not be called');
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.range, 'all');
  assert.equal(result.timezone, 'GMT+8');
  assert.ok(Number.isFinite(Date.parse(result.generatedAt)));
  assert.deepEqual(Object.keys(result.sources).sort(), ['agy', 'gpt', 'opc']);
  assert.deepEqual(Object.keys(result.summary).sort(), [
    'heatmap',
    'kpi',
    'models',
    'platforms',
    'projects',
    'tiers',
  ]);
  assert.deepEqual(Object.keys(result.ext).sort(), [
    'heatmap',
    'kpi',
    'models',
    'opcSplit',
    'platforms',
    'projects',
    'recentSessions',
    'tiers',
  ]);

  assert.equal(result.sources.opc.available, true);
  assert.equal(result.sources.opc.source, 'sqlite');
  assert.equal(result.sources.gpt.available, true);
  assert.equal(result.sources.gpt.filesScanned, 0);
  assert.equal(result.sources.agy.available, false);
  assert.equal(result.sources.agy.source, 'unavailable');

  // m1 (5350) + m6 (3100) = 8450 Go; m4 (110) + m5 (15) = 125 Zen.
  assert.equal(result.summary.platforms.opc.totalTokens, 8575);
  assert.equal(result.summary.platforms.opc.netTokens, 2475);
  assert.equal(result.summary.platforms.agy.totalTokens, 0);
  assert.equal(result.summary.platforms.gpt.totalTokens, 0);
  assert.equal(result.summary.kpi.totalTokens, 8575);
  assert.equal(result.ext.kpi.totalTokens, 8575);
  assert.ok(result.summary.kpi.cacheHitRate >= 0 && result.summary.kpi.cacheHitRate <= 1);

  assert.equal(result.summary.tiers['opc-go'].label, 'OpenCode · Go');
  assert.equal(result.summary.tiers['opc-zen'].label, 'OpenCode · Zen');
  assert.equal(result.summary.tiers['opc-go'].totalTokens, 8450);
  assert.equal(result.summary.tiers['opc-zen'].totalTokens, 125);
  assert.equal(result.ext.opcSplit.totalTokens, 8575);
  assert.equal(result.ext.opcSplit.go.totalTokens, 8450);
  assert.equal(result.ext.opcSplit.zen.totalTokens, 125);
  assert.equal(result.ext.opcSplit.go.totalTokens + result.ext.opcSplit.zen.totalTokens, result.ext.opcSplit.totalTokens);
  assert.equal(result.ext.opcSplit.go.calls, 2);
  assert.equal(result.ext.opcSplit.zen.calls, 2);
  assert.ok(result.ext.opcSplit.costUsd > 0);

  // Heatmap continuity and per-platform breakdown.
  assert.equal(result.summary.heatmap.weeks, 26);
  assert.equal(result.summary.heatmap.days.length, 182);
  assert.equal(result.ext.heatmap.weeks, 26);
  assert.equal(result.ext.heatmap.days.length, 182);
  const today = result.summary.heatmap.days[181];
  assert.equal(today.date, TODAY_KEY);
  assert.equal(today.inRange, true);
  assert.equal(today.totalTokens, 3115);
  assert.equal(today.byPlatform.opc.totalTokens, 3115);
  assert.equal(today.byPlatform['opc-go'].totalTokens, 3100);
  assert.equal(today.byPlatform['opc-zen'].totalTokens, 15);
  assert.equal(today.byPlatform.gpt.totalTokens, 0);
  assert.equal(today.byPlatform.agy.totalTokens, 0);
  assert.deepEqual(Object.keys(today.byPlatform).sort(), [
    'agy',
    'gpt',
    'opc',
    'opc-go',
    'opc-zen',
  ]);
  const extToday = result.ext.heatmap.days[181];
  assert.equal(extToday.totalTokens, 3115);
  assert.equal('agy' in extToday.byPlatform, false);
  assert.deepEqual(Object.keys(extToday.byPlatform).sort(), ['gpt', 'opc', 'opc-go', 'opc-zen']);
  assert.equal(result.summary.heatmap.days[180].date, '2026-12-14');
  assert.equal(result.summary.heatmap.days[180].totalTokens, 110);

  // Models: Go and Zen stay separate; no MiniMax anywhere.
  assert.equal(result.ext.models[0].platform, 'opc');
  assert.equal(result.ext.models[0].tier, 'opc-go');
  assert.equal(result.ext.models[0].model, 'deepseek-v4.1-flash-free');
  assert.equal(result.ext.models[0].totalTokens, 8450);
  const zenModel = result.ext.models.find(
    (m) => m.tier === 'opc-zen' && m.model === 'deepseek-v4.1-flash-free',
  );
  assert.ok(zenModel);
  assert.equal(zenModel.totalTokens, 110);
  assert.equal(result.ext.models.some((m) => m.platform === 'agy'), false);

  // Projects merge by basename only.
  assert.equal(result.ext.projects[0].projectName, 'proj-v2');
  assert.equal(result.ext.projects[0].totalTokens, 5475);
  assert.equal(result.ext.projects[1].projectName, 'proj-v1');
  assert.equal(result.ext.projects[1].totalTokens, 3100);

  // Recent sessions split by tier + sessionId and sorted by updatedAt desc, no full filesystem paths.
  assert.equal(result.ext.recentSessions.length, 3);
  assert.equal(result.ext.recentSessions[0].projectName, 'proj-v1');
  assert.equal(result.ext.recentSessions[0].tier, 'opc-go');
  assert.equal(result.ext.recentSessions[1].projectName, 'proj-v2');
  assert.equal(result.ext.recentSessions[1].tier, 'opc-zen');
  assert.equal(result.ext.recentSessions[1].totalTokens, 125);
  assert.equal(result.ext.recentSessions[2].projectName, 'proj-v2');
  assert.equal(result.ext.recentSessions[2].tier, 'opc-go');
  assert.equal(result.ext.recentSessions[2].totalTokens, 5350);
  assert.ok(
    Date.parse(result.ext.recentSessions[0].updatedAt) >=
      Date.parse(result.ext.recentSessions[1].updatedAt),
  );
  for (const session of result.ext.recentSessions) {
    assert.equal(session.projectName.includes('/'), false);
    assert.equal(session.projectName.includes('\\'), false);
  }

  const serialized = JSON.stringify(result);
  assert.equal(/minimax/i.test(serialized), false);
  assert.equal(serialized.includes('/home/user'), false);
  assert.equal(serialized.includes(root), false);
});

test('GMT+8 range filtering and 26-week (182-day) heatmap continuity', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const makeLine = (iso) =>
    tokenUsageRecord(iso, {
      input_tokens: 1,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    });
  writeCodexFile(codexDir, 'boundaries.jsonl', [
    sessionMeta('range-session', '/work/range'),
    makeLine('2026-12-14T16:00:00.000Z'), // today 00:00 GMT+8
    makeLine('2026-12-14T15:59:59.000Z'), // yesterday 23:59:59 GMT+8
    makeLine('2026-12-09T04:00:00.000Z'), // 6 days ago (inside 7d)
    makeLine('2026-12-08T15:59:59.000Z'), // 7 days ago 23:59:59 GMT+8 (outside 7d)
    makeLine('2026-11-15T16:00:00.000Z'), // 29 days ago 00:00 GMT+8 (inside 30d)
    makeLine('2026-11-15T15:59:59.000Z'), // 30 days ago 23:59:59 GMT+8 (outside 30d)
    makeLine('2026-09-16T16:00:00.000Z'), // 89 days ago 00:00 GMT+8 (inside 90d)
    makeLine('2026-09-16T15:59:59.000Z'), // 90 days ago 23:59:59 GMT+8 (outside 90d)
    makeLine('2025-06-01T00:00:00.000Z'), // old record (only in "all" KPI)
  ]);

  // The 26-week heatmap keeps historical activity for all ranges while
  // `inRange` marks the selected GMT+8 calendar window.
  const expected = {
    today: { calls: 1, inRangeDays: 1, heatmapSum: 8, inRangeSum: 1 },
    '7d': { calls: 3, inRangeDays: 7, heatmapSum: 8, inRangeSum: 3 },
    '30d': { calls: 5, inRangeDays: 30, heatmapSum: 8, inRangeSum: 5 },
    '90d': { calls: 7, inRangeDays: 90, heatmapSum: 8, inRangeSum: 7 },
    all: { calls: 9, inRangeDays: 182, heatmapSum: 8, inRangeSum: 8 },
  };

  for (const [range, exp] of Object.entries(expected)) {
    const result = await collectHubTokenAnalytics({
      codexDir,
      dataDir: path.join(root, `data-${range}`),
      openCodeDbPath: path.join(root, 'missing.db'),
      range,
      nowMs: NOW,
      embedManager: null,
      execImpl: () => {
        throw new Error('no cli');
      },
    });
    assert.equal(result.range, range);
    assert.equal(result.summary.kpi.calls, exp.calls, `calls for ${range}`);
    assert.equal(result.summary.kpi.totalTokens, exp.calls, `tokens for ${range}`);
    assert.equal(result.ext.kpi.totalTokens, exp.calls, `ext tokens for ${range}`);
    assert.equal(result.summary.platforms.gpt.calls, exp.calls);

    for (const heatmap of [result.summary.heatmap, result.ext.heatmap]) {
      assert.equal(heatmap.weeks, 26);
      assert.equal(heatmap.days.length, 182);
      assert.equal(heatmap.days[181].date, TODAY_KEY);
      assert.equal(heatmap.days[181].dayOfWeek, new Date(`${TODAY_KEY}T00:00:00Z`).getUTCDay());
      const seen = new Set();
      for (let i = 0; i < heatmap.days.length; i += 1) {
        const day = heatmap.days[i];
        assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
        assert.equal(seen.has(day.date), false);
        seen.add(day.date);
        assert.equal(day.dayOfWeek, new Date(`${day.date}T00:00:00Z`).getUTCDay());
        if (i > 0) {
          const prevMs = Date.parse(`${heatmap.days[i - 1].date}T00:00:00Z`);
          const curMs = Date.parse(`${day.date}T00:00:00Z`);
          assert.equal(curMs - prevMs, DAY);
        }
        assert.equal(typeof day.inRange, 'boolean');
        assert.equal(typeof day.totalTokens, 'number');
        assert.equal(typeof day.netTokens, 'number');
        assert.equal(typeof day.calls, 'number');
        assert.equal(typeof day.costUsd, 'number');
        assert.equal(typeof day.byPlatform, 'object');
      }
      const inRangeCount = heatmap.days.filter((d) => d.inRange).length;
      assert.equal(inRangeCount, exp.inRangeDays, `inRange days for ${range}`);
      const heatmapSum = heatmap.days.reduce((sum, d) => sum + d.totalTokens, 0);
      assert.equal(heatmapSum, exp.heatmapSum, `heatmap sum for ${range}`);
      const inRangeSum = heatmap.days
        .filter((d) => d.inRange)
        .reduce((sum, d) => sum + d.totalTokens, 0);
      assert.equal(inRangeSum, exp.inRangeSum, `inRange heatmap sum for ${range}`);
      // today's GMT+8 boundary record is always on 2026-12-15.
      assert.equal(heatmap.days[181].totalTokens, 1);
    }
  }

  // Invalid range falls back to 30d.
  const fallbackRange = await collectHubTokenAnalytics({
    codexDir,
    dataDir: path.join(root, 'data-invalid'),
    openCodeDbPath: path.join(root, 'missing.db'),
    range: 'not-a-range',
    nowMs: NOW,
    execImpl: () => Promise.reject(new Error('no cli')),
  });
  assert.equal(fallbackRange.range, '30d');
  assert.equal(fallbackRange.summary.kpi.calls, 5);
});

/* ------------------------------------------------------------------ */
/* 5. AGY proxy merge & graceful degradation                            */
/* ------------------------------------------------------------------ */

const AGY_MESSAGE = 'Antigravity 托管统计暂不可用，当前展示 Codex 与 OpenCode 数据。';

function agyPayload() {
  return {
    kpi: {
      totalTokens: 2300,
      netTokens: 800,
      input: 500,
      cacheRead: 1500,
      cacheWrite: 0,
      output: 300,
      reasoning: 0,
      calls: 8,
      costUsd: 0.12,
      cacheHitRate: 0.75,
    },
    heatmap: [
      { date: TODAY_KEY, totalTokens: 500, netTokens: 100, calls: 2, costUsd: 0.03 },
      { date: '2026-12-14', totalTokens: 300, netTokens: 50, calls: 1, costUsd: 0.01 },
      { date: '2020-01-01', totalTokens: 99999, netTokens: 1, calls: 1, costUsd: 1 },
    ],
    models: [
      {
        model: 'gemini-3-pro',
        input: 600,
        cacheRead: 1400,
        output: 200,
        totalTokens: 2000,
        netTokens: 700,
        calls: 6,
        costUsd: 0.1,
        cacheHitRate: 0.7,
      },
    ],
    projects: [
      {
        path: 'C:\\work\\agy-proj',
        input: 600,
        cacheRead: 1400,
        output: 200,
        totalTokens: 2000,
        netTokens: 600,
        calls: 6,
        costUsd: 0.1,
      },
    ],
  };
}

function makeAgyEmbedManager(handler, options = {}) {
  const calls = [];
  const installed = options.installed !== false;
  const embedManager = {
    getStatus: () => ({
      token: {
        installed,
        ...(options.unavailableReason !== undefined
          ? { unavailableReason: options.unavailableReason }
          : {}),
      },
    }),
    proxyApi: async (target, apiPath, reqOptions) => {
      calls.push({ target, apiPath, reqOptions });
      if (typeof handler === 'function') return handler(target, apiPath, reqOptions);
      return {
        status: options.status ?? 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(options.payload ?? agyPayload()), 'utf8'),
      };
    },
  };
  return { embedManager, calls };
}

test('AGY proxy request path, KPI and heatmap mapping', async () => {
  const { embedManager, calls } = makeAgyEmbedManager();
  const result = await probeAgyTokenAnalytics({
    embedManager,
    range: 'all',
    force: true,
    nowMs: NOW,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'token');
  assert.equal(calls[0].apiPath, '/api/analytics?scope=all&range=all&days=0&force=1');
  assert.deepEqual(calls[0].reqOptions, { method: 'GET' });

  assert.equal(result.available, true);
  assert.equal(result.source, 'proxy');
  assert.equal(result.reason, null);
  assert.equal(result.message, null);
  assert.equal(result.kpi.totalTokens, 2300);
  assert.equal(result.kpi.netTokens, 800);
  assert.equal(result.kpi.calls, 8);
  assert.equal(result.kpi.costUsd, 0.12);
  assert.equal(result.kpi.cacheHitRate, 0.75);
  assert.ok(result.kpi.cacheHitRate >= 0 && result.kpi.cacheHitRate <= 1);

  assert.equal(result.heatmap.weeks, 26);
  assert.equal(result.heatmap.days.length, 182);
  const today = result.heatmap.days[181];
  assert.equal(today.date, TODAY_KEY);
  assert.equal(today.totalTokens, 500);
  assert.equal(today.netTokens, 100);
  assert.equal(today.calls, 2);
  assert.equal(today.costUsd, 0.03);
  assert.equal(today.byPlatform.agy.totalTokens, 500);
  assert.equal(result.heatmap.days[180].date, '2026-12-14');
  assert.equal(result.heatmap.days[180].totalTokens, 300);
  // Out-of-grid 2020 entry is ignored.
  assert.equal(result.heatmap.days.reduce((sum, d) => sum + d.totalTokens, 0), 800);

  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].platform, 'agy');
  assert.equal(result.models[0].tier, 'agy');
  assert.equal(result.models[0].model, 'gemini-3-pro');
  assert.equal(result.models[0].totalTokens, 2000);
  assert.equal(result.models[0].netTokens, 700);
  assert.equal(result.models[0].cacheHitRate, 0.7);

  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].projectName, 'agy-proj');
  assert.equal(result.projects[0].totalTokens, 2000);
  assert.equal(result.projects[0].netTokens, 600);
  assert.equal(JSON.stringify(result).includes('C:\\\\work'), false);
  assert.equal(JSON.stringify(result).includes('C:\\work'), false);

  const second = makeAgyEmbedManager();
  await probeAgyTokenAnalytics({
    embedManager: second.embedManager,
    range: '7d',
    force: false,
    nowMs: NOW,
  });
  assert.equal(second.calls[0].apiPath, '/api/analytics?scope=all&range=7d');

  const third = makeAgyEmbedManager();
  await probeAgyTokenAnalytics({
    embedManager: third.embedManager,
    range: 'all',
    force: false,
    nowMs: NOW,
  });
  assert.equal(third.calls[0].apiPath, '/api/analytics?scope=all&range=all&days=0');
});

test('Hub merges AGY into summary while ext stays GPT+OPC only', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  writeCodexFile(codexDir, 'gpt.jsonl', [
    sessionMeta('gpt-session', '/work/gpt-proj'),
    tokenUsageRecord('2026-12-15T01:00:00.000Z', {
      input_tokens: 100,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
    }),
  ]);
  const { embedManager, calls } = makeAgyEmbedManager();

  const result = await collectHubTokenAnalytics({
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    range: 'all',
    force: true,
    nowMs: NOW,
    execImpl: () => {
      throw new Error('offline cli');
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].apiPath, '/api/analytics?scope=all&range=all&days=0&force=1');
  assert.equal(result.ok, true);
  assert.equal(result.sources.agy.available, true);
  assert.equal(result.sources.agy.source, 'proxy');
  assert.equal(result.sources.gpt.parsedFiles, 1);
  assert.equal(result.sources.opc.available, false);

  assert.equal(result.summary.kpi.totalTokens, 2400);
  assert.equal(result.summary.kpi.calls, 9);
  assert.equal(result.summary.platforms.agy.totalTokens, 2300);
  assert.equal(result.summary.platforms.agy.label, 'Antigravity');
  assert.equal(result.summary.platforms.gpt.label, 'Codex');
  assert.equal(result.summary.platforms.opc.label, 'OpenCode');
  assert.equal(result.summary.platforms.gpt.totalTokens, 100);
  assert.equal(result.ext.kpi.totalTokens, 100);
  assert.equal(result.ext.platforms.agy, undefined);
  assert.equal(result.ext.platforms.gpt.totalTokens, 100);
  assert.ok(result.summary.kpi.costUsd > 0.12);
  assert.ok(result.summary.kpi.cacheHitRate >= 0 && result.summary.kpi.cacheHitRate <= 1);

  const sumToday = result.summary.heatmap.days[181];
  assert.equal(sumToday.date, TODAY_KEY);
  assert.equal(sumToday.totalTokens, 600);
  assert.equal(sumToday.netTokens, 200);
  assert.equal(sumToday.calls, 3);
  assert.equal(sumToday.byPlatform.agy.totalTokens, 500);
  assert.equal(sumToday.byPlatform.gpt.totalTokens, 100);

  const extToday = result.ext.heatmap.days[181];
  assert.equal(extToday.totalTokens, 100);
  assert.equal('agy' in extToday.byPlatform, false);
  assert.equal(extToday.byPlatform.gpt.totalTokens, 100);

  assert.equal(result.summary.models.some((m) => m.platform === 'agy' && m.model === 'gemini-3-pro'), true);
  assert.equal(result.summary.models.some((m) => m.platform === 'gpt' && m.model === 'gpt-5-codex'), true);
  assert.equal(result.ext.models.some((m) => m.platform === 'agy'), false);
  assert.equal(result.ext.models.some((m) => m.model === 'gpt-5-codex'), true);

  assert.equal(result.summary.projects.some((p) => p.projectName === 'agy-proj'), true);
  assert.equal(result.summary.projects.some((p) => p.projectName === 'gpt-proj'), true);
  assert.equal(result.ext.projects.some((p) => p.projectName === 'agy-proj'), false);
  assert.equal(result.ext.projects.some((p) => p.projectName === 'gpt-proj'), true);

  assert.equal(result.ext.recentSessions.length, 1);
  assert.equal(result.ext.recentSessions[0].platform, 'gpt');
  assert.equal(result.ext.recentSessions[0].projectName, 'gpt-proj');
  assert.equal(result.ext.recentSessions[0].model, 'gpt-5-codex');

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('C:\\work'), false);
  assert.equal(serialized.includes('C:\\\\work'), false);
  assert.equal(serialized.includes(root), false);
});

test('AGY degrades cleanly when unavailable, failing or uninstalled', async (t) => {
  // No embed manager.
  const noManager = await probeAgyTokenAnalytics({ range: '30d', nowMs: NOW });
  assert.equal(noManager.available, false);
  assert.equal(noManager.source, 'unavailable');
  assert.equal(noManager.reason, 'proxy_unavailable');
  assert.equal(noManager.message, AGY_MESSAGE);
  assert.equal(noManager.kpi.totalTokens, 0);
  assert.equal(noManager.kpi.cacheHitRate, 0);
  assert.equal(noManager.heatmap.weeks, 26);
  assert.equal(noManager.heatmap.days.length, 182);
  assert.deepEqual(noManager.models, []);
  assert.deepEqual(noManager.projects, []);

  // Uninstalled plugin: proxyApi is never called; leaked path reason is sanitized.
  let called = 0;
  const uninstalled = {
    getStatus: () => ({
      token: { installed: false, unavailableReason: 'C:\\Users\\example\\secret\\token.json' },
    }),
    proxyApi: async () => {
      called += 1;
      return { status: 200, body: '{}' };
    },
  };
  const uninstalledResult = await probeAgyTokenAnalytics({
    embedManager: uninstalled,
    range: '7d',
    nowMs: NOW,
  });
  assert.equal(called, 0);
  assert.equal(uninstalledResult.available, false);
  assert.equal(uninstalledResult.source, 'unavailable');
  assert.equal(uninstalledResult.reason, 'plugin_not_installed');
  assert.equal(uninstalledResult.message, AGY_MESSAGE);
  assert.equal(JSON.stringify(uninstalledResult).includes('secret'), false);

  // proxyApi throws with sensitive text: reason must be sanitized.
  const throwing = makeAgyEmbedManager(() => {
    throw new Error('Authorization: Bearer sk-secret-token at /home/user/.config');
  });
  const thrownResult = await probeAgyTokenAnalytics({
    embedManager: throwing.embedManager,
    range: '30d',
    nowMs: NOW,
  });
  assert.equal(thrownResult.available, false);
  assert.equal(thrownResult.reason, 'proxy_error');
  assert.equal(thrownResult.message, AGY_MESSAGE);
  assert.equal(/secret|bearer|\/home\/|sk-/i.test(JSON.stringify(thrownResult)), false);

  // Non-2xx upstream.
  const failedHttp = makeAgyEmbedManager(null, {
    status: 503,
    payload: { reason: 'C:\\Users\\example\\secret.txt', error: 'Bearer sk-other-secret' },
  });
  const httpResult = await probeAgyTokenAnalytics({
    embedManager: failedHttp.embedManager,
    range: '30d',
    nowMs: NOW,
  });
  assert.equal(httpResult.available, false);
  assert.equal(httpResult.source, 'unavailable');
  assert.equal(httpResult.message, AGY_MESSAGE);
  assert.equal(/secret|bearer|sk-/i.test(JSON.stringify(httpResult)), false);
  assert.equal(httpResult.reason.includes('\\'), false);

  // Invalid JSON body.
  const invalidJson = makeAgyEmbedManager(() => ({
    status: 200,
    body: Buffer.from('not json at all', 'utf8'),
  }));
  const invalidResult = await probeAgyTokenAnalytics({
    embedManager: invalidJson.embedManager,
    range: 'today',
    nowMs: NOW,
  });
  assert.equal(invalidResult.available, false);
  assert.equal(invalidResult.reason, 'invalid_response');

  // Hub still succeeds with GPT+OPC data when AGY fails.
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  writeCodexFile(codexDir, 'only.jsonl', [
    sessionMeta('s-fallback', '/work/fallback-proj'),
    tokenUsageRecord('2026-12-15T02:00:00.000Z', {
      input_tokens: 50,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: 0,
      total_tokens: 60,
    }),
  ]);
  const hub = await collectHubTokenAnalytics({
    codexDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    range: '30d',
    nowMs: NOW,
    embedManager: throwing.embedManager,
    execImpl: () => {
      throw new Error('offline cli');
    },
  });
  assert.equal(hub.ok, true);
  assert.equal(hub.sources.agy.available, false);
  assert.equal(hub.sources.agy.reason, 'proxy_error');
  assert.equal(hub.sources.agy.message, AGY_MESSAGE);
  assert.equal(hub.summary.kpi.totalTokens, 60);
  assert.equal(hub.summary.platforms.agy.totalTokens, 0);
  assert.equal(hub.summary.platforms.gpt.totalTokens, 60);
  assert.equal(hub.ext.kpi.totalTokens, 60);
  assert.equal(hub.ext.recentSessions.length, 1);
  assert.equal(hub.ext.recentSessions[0].projectName, 'fallback-proj');
  assert.equal(/secret|bearer|\/home\/|sk-/i.test(JSON.stringify(hub)), false);
  assert.equal(JSON.stringify(hub).includes(root), false);
});

test('AGY maps real chuanban-token-analytics billable and thinking fields accurately', async () => {
  const realShapePayload = {
    ok: true,
    range: '30d',
    kpi: {
      totalTokens: 10000,
      inputTokens: 2000,
      cacheReadTokens: 7500,
      outputTokens: 500,
      thinkingTokens: 300,
      billableTokens: 2500,
      costUsd: 1.25,
      calls: 12,
      cacheHitRate: 0.78947,
    },
    heatmap: [
      {
        date: TODAY_KEY,
        total: 1000,
        billable: 250,
        input: 200,
        cacheRead: 750,
        output: 50,
        thinking: 30,
        calls: 2,
        costUsd: 0.15,
      },
    ],
    models: [
      {
        model: 'Gemini 4 Hydrogen (High)',
        total: 10000,
        billable: 2500,
        input: 2000,
        cacheRead: 7500,
        output: 500,
        thinking: 300,
        calls: 12,
        costUsd: 1.25,
      },
    ],
    projects: [
      {
        key: '__none__',
        name: '未绑定项目',
        path: '',
        total: 10000,
        billable: 2500,
        input: 2000,
        cacheRead: 7500,
        output: 500,
        thinking: 300,
        calls: 12,
        costUsd: 1.25,
      },
    ],
  };
  const { embedManager } = makeAgyEmbedManager(null, { payload: realShapePayload });
  const result = await probeAgyTokenAnalytics({
    embedManager,
    range: '30d',
    nowMs: NOW,
  });

  assert.equal(result.available, true);
  assert.equal(result.kpi.totalTokens, 10000);
  assert.equal(result.kpi.netTokens, 2500);
  assert.equal(result.kpi.reasoning, 300);
  assert.equal(result.heatmap.days[181].totalTokens, 1000);
  assert.equal(result.heatmap.days[181].netTokens, 250);
  assert.equal(result.models[0].netTokens, 2500);
  assert.equal(result.models[0].reasoning, 300);
  assert.equal(result.projects[0].projectName, '未绑定项目');
  assert.equal(result.projects[0].netTokens, 2500);
});

test('review regressions: mixed Codex token_count dedupe, CLI unidentified/aggregate, project collision, AGY empty 200, v2->v1 dedupe', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');

  // 1. Mixed last_token_usage + total_token_usage + repeated heartbeat + colliding project basenames
  writeCodexFile(codexDir, 'mixed-total.jsonl', [
    sessionMeta('s-mix', 'C:\\work\\frontend'),
    tokenCountEvent('2026-12-15T01:00:00.000Z', {
      last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 },
      total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 },
    }),
    // Duplicate heartbeat with identical total_token_usage AND last_token_usage: must be skipped!
    tokenCountEvent('2026-12-15T01:00:05.000Z', {
      last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 },
      total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 },
    }),
    // Next event has only total_token_usage: delta must be 40+5=45, not 140+15!
    tokenCountEvent('2026-12-15T01:01:00.000Z', {
      total_token_usage: { input_tokens: 140, cached_input_tokens: 0, output_tokens: 15, total_tokens: 155 },
    }),
  ]);
  writeCodexFile(codexDir, 'second-frontend.jsonl', [
    sessionMeta('s-personal', 'C:\\personal\\frontend'),
    tokenUsageRecord('2026-12-15T02:00:00.000Z', {
      input_tokens: 20,
      output_tokens: 5,
      total_tokens: 25,
    }),
  ]);

  const codexRes = collectCodexTokenAnalytics({ codexDir, nowMs: NOW });
  const mixRecords = codexRes.records.filter((r) => r.sessionId === 's-mix');
  assert.equal(mixRecords.length, 2);
  assert.equal(
    mixRecords.reduce((s, r) => s + r.totalTokens, 0),
    155,
  );

  // 2. CLI fallback without providerID marks unavailable; CLI with providerID stays excluded from heatmap/recentSessions
  const missingProviderCli = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: path.join(root, 'missing.db'),
    range: '30d',
    nowMs: NOW,
    execImpl: () => JSON.stringify({ models: [{ model: { id: 'deepseek-v4.1-flash' }, tokens: { input: 500, output: 50 } }] }),
  });
  assert.equal(missingProviderCli.available, false);
  assert.equal(missingProviderCli.reason, 'cli_provider_missing');
  assert.equal(
    missingProviderCli.message,
    'OpenCode CLI 输出缺少 providerID，无法安全归类 OpenCode Go / OpenCode Zen。',
  );

  // 3. v2 incomplete duplicate id must not block valid v1 row
  const dbPath = path.join(root, 'dedupe-v2-v1.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('s1', 'C:\\work\\proj', 'S1');
    db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('s1', 'C:\\work\\proj', 'S1');
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
      'dup-id',
      's1',
      'assistant',
      Date.parse('2026-12-15T03:00:00.000Z'),
      JSON.stringify({ tokens: { input: 1, output: 1 } }), // missing providerID
    );
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
      'dup-id',
      's1',
      Date.parse('2026-12-15T03:00:00.000Z'),
      JSON.stringify({ role: 'assistant', providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash', tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } }),
    );
  } finally {
    db.close();
  }

  // 4. AGY HTTP 200 empty {} / [] / { status: 'error' } must degrade
  for (const badPayload of [{}, [], { status: 'error', reason: 'no_db' }]) {
    const { embedManager } = makeAgyEmbedManager(null, { payload: badPayload });
    const badAgy = await probeAgyTokenAnalytics({ embedManager, range: '30d', nowMs: NOW });
    assert.equal(badAgy.available, false);
  }

  // 5. Hub combines project disambiguation (without exposing raw paths) + v1 fallback + CLI aggregate isolation
  const hub = await collectHubTokenAnalytics({
    codexDir,
    openCodeDbPath: dbPath,
    range: '30d',
    nowMs: NOW,
  });
  const frontendRows = hub.ext.projects.filter((p) => p.projectName.startsWith('frontend'));
  assert.equal(frontendRows.length, 2);
  assert.notEqual(frontendRows[0].projectName, frontendRows[1].projectName);
  assert.equal(JSON.stringify(hub).includes('C:\\work'), false);
  assert.equal(JSON.stringify(hub).includes('C:\\personal'), false);
  assert.equal(hub.ext.opcSplit.go.totalTokens, 120);

  const cliHub = await collectHubTokenAnalytics({
    codexDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    range: '30d',
    nowMs: NOW,
    execImpl: () => JSON.stringify({
      models: [
        { model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' }, steps: 3, tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } },
      ],
    }),
  });
  assert.equal(cliHub.ext.opcSplit.go.totalTokens, 550);
  // CLI aggregate is NOT injected into today's heatmap or recentSessions
  assert.equal(cliHub.ext.heatmap.days[181].byPlatform.opc.totalTokens, 0);
  assert.equal(cliHub.ext.recentSessions.some((s) => s.sessionId === 'cli-stats'), false);
});

test('v2 view supports scope (all/gpt/opc), 4 metrics, scenarios, subagents, and multi-dimension cross-filtering', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dbPath = path.join(root, 'opencode.db');

  writeCodexFile(codexDir, '2026/12/chat-1.jsonl', [
    sessionMeta('codex-s1', 'C:\\repo\\alpha', '2026-12-15T01:00:00.000Z'),
    {
      timestamp: '2026-12-15T01:00:05.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Check quota hub UI design\nsecond line' },
    },
    { timestamp: '2026-12-15T01:00:10.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'read' } },
    tokenUsageRecord(
      '2026-12-15T01:00:20.000Z',
      { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1120 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('opc-root', 'D:\\repo\\beta', 'Refactor Backend', null);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('opc-sub', 'D:\\repo\\beta', 'Subagent Worker', 'opc-root');
    const ins = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    ins.run(
      'm-root',
      'opc-root',
      Date.parse('2026-12-15T02:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        mode: 'plan',
        tokens: { input: 200, output: 50, reasoning: 10, cache: { read: 800, write: 0 } },
        cost: 0.01,
      }),
    );
    ins.run(
      'm-sub',
      'opc-sub',
      Date.parse('2026-12-14T02:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 400, write: 0 } },
        cost: 0,
      }),
    );
    // MiniMax row must remain strictly excluded
    ins.run(
      'm-mm',
      'opc-root',
      Date.parse('2026-12-15T03:00:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'minimax',
        modelID: 'MiniMax-M4',
        tokens: { input: 99999, output: 9999, cache: { read: 0, write: 0 } },
      }),
    );
  } finally {
    db.close();
  }

  const agyPayload = {
    kpi: {
      weighted: 5000,
      totalTokens: 2000,
      billableTokens: 800,
      inputTokens: 600,
      cacheReadTokens: 1200,
      outputTokens: 200,
      thinkingTokens: 50,
      calls: 4,
      costUsd: 0.05,
      conversations: 1,
      subagentConversations: 0,
      projectCount: 1,
      activeDays: 1,
      streakDays: 2,
    },
    heatmap: [{ date: TODAY_KEY, weighted: 5000, total: 2000, billable: 800, calls: 4, costUsd: 0.05, topProject: 'agy-app' }],
    pools: [{ pool: 'Gemini', weighted: 5000, total: 2000, billable: 800, calls: 4, costUsd: 0.05 }],
    models: [{ model: 'Gemini 4 Neon', pool: 'Gemini', weighted: 5000, total: 2000, billable: 800, calls: 4, costUsd: 0.05 }],
    scenarios: [{ scenario: 'chat', weighted: 5000, total: 2000, billable: 800, calls: 4, costUsd: 0.05 }],
    projects: [{ key: 'agy-k', name: 'agy-app', conversations: 1, weighted: 5000, total: 2000, billable: 800, calls: 4, costUsd: 0.05 }],
    topConversations: [{ id: 'agy-c1', title: 'AGY Conv', project: 'agy-app', topModel: 'Gemini 4 Neon', weighted: 5000, total: 2000, billable: 800, calls: 4, costUsd: 0.05 }],
  };
  const { embedManager, calls: agyRequests } = makeAgyEmbedManager(null, { payload: agyPayload });

  // 1. scope = gpt
  const gptRes = await collectHubTokenAnalytics({ codexDir, openCodeDbPath: dbPath, embedManager, scope: 'gpt', range: '30d', nowMs: NOW });
  assert.equal(gptRes.scope, 'gpt');
  assert.equal(gptRes.view.kpi.calls, 1);
  // Codex weighted: input 500 + cacheRead 500*0.1 + (100+20)*6 = 500 + 50 + 720 = 1270
  assert.equal(gptRes.view.kpi.weighted, 1270);
  assert.equal(gptRes.view.kpi.total, 1120);
  assert.equal(gptRes.view.kpi.billable, 620);
  assert.equal(gptRes.view.topConversations[0].title, 'Check quota hub UI design');
  assert.equal(gptRes.view.scenarios[0].scenario, 'tools');

  // 2. scope = opc (parent + subagent tree, zero MiniMax)
  const opcRes = await collectHubTokenAnalytics({ codexDir, openCodeDbPath: dbPath, embedManager, scope: 'opc', range: '30d', nowMs: NOW });
  assert.equal(opcRes.scope, 'opc');
  assert.equal(opcRes.view.kpi.calls, 2);
  assert.equal(opcRes.view.kpi.conversations, 1);
  assert.equal(opcRes.view.kpi.subagentConversations, 1);
  assert.equal(opcRes.view.topConversations.length, 1);
  assert.equal(opcRes.view.topConversations[0].title, 'Refactor Backend');
  assert.equal(opcRes.view.topConversations[0].subagents.length, 1);
  assert.equal(opcRes.view.topConversations[0].subagents[0].title, 'Subagent Worker');
  assert.equal(JSON.stringify(opcRes).toLowerCase().includes('minimax'), false);

  // 3. scope = all merges AGY + GPT + OPC and supports date + pool cross-filtering
  const allRes = await collectHubTokenAnalytics({ codexDir, openCodeDbPath: dbPath, embedManager, scope: 'all', range: '30d', nowMs: NOW });
  assert.equal(allRes.view.kpi.calls, 7);
  assert.equal(allRes.view.pools.some((p) => p.pool === 'AGY · Gemini'), true);
  assert.equal(allRes.view.pools.some((p) => p.pool === 'GPT'), true);
  assert.equal(allRes.view.pools.some((p) => p.pool === 'OPC · Go'), true);
  assert.equal(
    allRes.view.pools.find((p) => p.pool === 'AGY · Gemini')?.label,
    'Antigravity · Gemini',
  );
  assert.equal(allRes.view.pools.find((p) => p.pool === 'GPT')?.label, 'Codex');
  assert.equal(allRes.view.pools.find((p) => p.pool === 'OPC · Go')?.label, 'OpenCode · Go');
  assert.equal(allRes.view.pools.find((p) => p.pool === 'OPC · Zen')?.label, 'OpenCode · Zen');

  const dateFiltered = await collectHubTokenAnalytics({
    codexDir,
    openCodeDbPath: dbPath,
    embedManager,
    scope: 'opc',
    range: '30d',
    dates: ['2026-12-14'],
    nowMs: NOW,
  });
  assert.equal(dateFiltered.view.kpi.calls, 1);
  assert.equal(dateFiltered.view.models[0].model, 'DeepSeek V4.1 Flash (Free)');
  for (const [pool, calls, models, upstreamPool] of [
    ['GPT', 1, ['GPT-6.3 Astra'], null],
    ['OPC · Go', 1, ['DeepSeek V4.1 Flash'], null],
    ['AGY · Gemini', 4, ['Gemini Neon'], 'Gemini'],
  ]) {
    const result = await collectHubTokenAnalytics({
      codexDir, openCodeDbPath: dbPath, embedManager, scope: 'all', range: '30d',
      dates: [TODAY_KEY], pool, nowMs: NOW,
    });
    assert.equal(result.view.filters.pool, pool);
    assert.equal(result.view.kpi.calls, calls);
    assert.deepEqual(result.view.models.map((row) => row.model), models);
    const query = new URL(agyRequests.at(-1).apiPath, 'http://test').searchParams;
    assert.equal(query.get('pool'), upstreamPool);
    assert.equal(query.get('dates'), TODAY_KEY);
  }
  assert.equal(JSON.stringify(allRes).includes('C:\\repo'), false);
  assert.equal(JSON.stringify(allRes).includes('D:\\repo'), false);
});

test('billable output KPIs count reasoning exactly once across Codex and AGY', async (t) => {
  const codexDir = makeTempDir(t);
  const timestamp = new Date(NOW).toISOString();
  writeCodexFile(codexDir, 'reasoning.jsonl', [
    sessionMeta('reasoning', 'repo', timestamp),
    tokenUsageRecord(timestamp, { input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 10, total_tokens: 140 }),
    tokenUsageRecord(timestamp, { input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 125 }),
  ]);
  const { embedManager } = makeAgyEmbedManager(null, {
    payload: { kpi: { inputTokens: 30, outputTokens: 50, thinkingTokens: 10, calls: 1 } },
  });
  const opts = { codexDir, embedManager, openCodeDbPath: path.join(codexDir, 'missing.db'), execImpl: () => '{"models":[]}', nowMs: NOW };
  const result = await collectHubTokenAnalytics(opts);
  assert.equal(result.view.kpi.outputTokens, 115);
  assert.equal(result.view.kpi.thinkingTokens, 25);
  assert.equal(result.summary.kpi.outputTokens, 115);
  assert.equal(result.ext.kpi.outputTokens, 65);
  assert.equal(result.ext.kpi.output, 60);
  assert.equal(result.summary.platforms.agy.outputTokens, 50);
  assert.equal(result.summary.platforms.agy.totalTokens, 80);

  const separate = makeAgyEmbedManager(null, {
    payload: { kpi: { outputTokens: 50, thinkingTokens: 10, outIncludesThinking: false, calls: 1 } },
  });
  assert.equal((await collectHubTokenAnalytics({ ...opts, embedManager: separate.embedManager })).view.kpi.outputTokens, 125);
});

test('token conversation titles redact credential formats before truncation and caching', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const timestamp = new Date(NOW).toISOString();
  const credentials = [
    'Bearer sample.token', ['sk', '12345678_suffix'].join('-'), ['sk', 'ant', 'abcdefgh_suffix'].join('-'), ['ghp', '12345678abcdef'].join('_'),
    ['AIza0123456789', 'sample'].join('_'), 'Authorization: Basic sample-header', 'api_key="sample api key"',
    "apikey: 'sample key'", 'secret=sample-secret', 'token: sample-token', 'password=sample-password',
  ];
  for (const [i, credential] of credentials.entries()) {
    writeCodexFile(codexDir, `title-${i}.jsonl`, [
      sessionMeta(`title-${i}`, 'repo', timestamp),
      { timestamp, type: 'event_msg', payload: { type: 'user_message', message: `Review ${credential}\nsecond line` } },
      tokenUsageRecord(timestamp, { input_tokens: 100, output_tokens: 20 }),
    ]);
  }
  const opts = { codexDir, dataDir, scope: 'gpt', nowMs: NOW, execImpl: () => '{"models":[]}' };
  const result = await collectHubTokenAnalytics(opts);
  const titles = result.view.topConversations.map((c) => c.title);
  assert.equal(titles.length, credentials.length);
  assert.deepEqual(titles, credentials.map(() => 'Review [REDACTED]'));
  const cachePath = path.join(dataDir, 'token-index-codex.json');
  const cache = fs.readFileSync(cachePath, 'utf8');
  for (const fragment of ['sample', '12345678', 'abcdefgh', 'AIza0123456789']) {
    assert.equal(cache.includes(fragment), false);
  }
  const oldIndex = JSON.parse(cache);
  oldIndex.version = 2;
  Object.values(oldIndex.files)[0].records[0].title = 'Review Bearer sample.token';
  fs.writeFileSync(cachePath, JSON.stringify(oldIndex));
  const refreshed = await collectHubTokenAnalytics(opts);
  assert.deepEqual(refreshed.view.topConversations.map((c) => c.title), titles);
});

test('AGY project filters send the original upstream key and count only matching projects', async (t) => {
  const codexDir = makeTempDir(t);
  const timestamp = new Date(NOW).toISOString();
  for (const project of ['alpha', 'beta']) {
    writeCodexFile(codexDir, `${project}.jsonl`, [
      sessionMeta(project, `C:\\repo\\${project}`, timestamp),
      tokenUsageRecord(timestamp, { input_tokens: 100, output_tokens: 20 }),
    ]);
  }
  const rows = [
    { key: 'upstream/alpha', projectName: 'alpha', directory: 'C:\\repo\\alpha', total: 80, calls: 1 },
    { projectKey: 'upstream-beta', projectName: 'agy-beta', rawKey: 'alternate', path: '/private/agy-beta', total: 80, calls: 1 },
  ];
  const { embedManager, calls } = makeAgyEmbedManager((_target, url) => {
    const selected = new URL(url, 'http://test').searchParams.get('project');
    const projects = selected ? rows.filter((row) => (row.key || row.projectKey) === selected) : rows;
    return { status: 200, projects, kpi: { total: 80 * projects.length, calls: projects.length } };
  });
  const opts = { codexDir, embedManager, openCodeDbPath: path.join(codexDir, 'missing.db'), nowMs: NOW, execImpl: () => '{"models":[]}' };
  const all = await collectHubTokenAnalytics(opts);
  assert.equal(all.view.kpi.projectCount, 3);
  const alpha = all.view.projects.find((row) => row.name === 'alpha').key;
  const agyBeta = all.view.projects.find((row) => row.name === 'agy-beta').key;
  assert.ok(alpha.startsWith('dir:') && agyBeta.startsWith('dir:'));
  for (const [key, upstream, expectedCalls] of [[alpha, 'upstream/alpha', 2], [agyBeta, 'upstream-beta', 1]]) {
    const result = await collectHubTokenAnalytics({ ...opts, project: key });
    assert.equal(new URL(calls.at(-1).apiPath, 'http://test').searchParams.get('project'), upstream);
    assert.equal(result.view.kpi.calls, expectedCalls);
    assert.equal(result.view.kpi.projectCount, 1);
    assert.equal(JSON.stringify(result).includes('/private/agy-beta'), false);
    assert.equal(JSON.stringify(result).includes(upstream), false);
  }

  const fresh = makeAgyEmbedManager((_target, url) => {
    const selection = new URL(url, 'http://test').searchParams.get('project');
    return { status: 200, projects: selection ? rows.filter((row) => row.projectKey === selection) : rows,
      kpi: { calls: selection === 'upstream-beta' ? 1 : 0 } };
  });
  const fromColdCache = await collectHubTokenAnalytics({ ...opts, project: agyBeta, embedManager: fresh.embedManager });
  assert.deepEqual(fresh.calls.map(({ apiPath }) => new URL(apiPath, 'http://test').searchParams.get('project')), [null, 'upstream-beta']);
  assert.equal(fromColdCache.view.kpi.projectCount, 1);
  assert.equal(fromColdCache.view.kpi.calls, 1);

  const unknown = await collectHubTokenAnalytics({ ...opts, project: 'dir:00000000', embedManager: fresh.embedManager });
  assert.equal(new URL(fresh.calls.at(-1).apiPath, 'http://test').searchParams.has('project'), false);
  assert.equal(unknown.sources.agy.available, true);
  assert.equal(unknown.view.kpi.calls, 0);
  assert.equal(unknown.view.kpi.projectCount, 0);
});

test('local project KPI counts the selected project independently of the project picker', async (t) => {
  const codexDir = makeTempDir(t);
  const timestamp = new Date(NOW).toISOString();
  for (const project of ['alpha', 'beta']) {
    writeCodexFile(codexDir, `${project}.jsonl`, [
      sessionMeta(project, project, timestamp),
      tokenUsageRecord(timestamp, { input_tokens: 100, output_tokens: 20 }),
    ]);
  }
  const result = await collectHubTokenAnalytics({ codexDir, scope: 'gpt', project: 'alpha', nowMs: NOW, execImpl: () => '{"models":[]}' });
  assert.equal(result.view.kpi.calls, 1);
  assert.equal(result.view.kpi.projectCount, 1);
});

test('OpenCode CLI totals never contaminate explicit dates or daily KPI peaks', async (t) => {
  const root = makeTempDir(t);
  const options = {
    codexDir: root, openCodeDbPath: path.join(root, 'missing.db'), scope: 'opc', nowMs: NOW,
    execImpl: () => JSON.stringify({
      models: [{ providerID: 'opencode-go', modelID: 'deepseek', calls: 3, tokens: { input: 100, output: 20 } }],
    }),
  };
  for (const filters of [{ range: '7d', dates: [TODAY_KEY] }, { range: 'today' }, { range: '1d' }]) {
    const filtered = await collectHubTokenAnalytics({ ...options, ...filters });
    assert.equal(filtered.view.kpi.calls, 0);
    assert.equal(filtered.ext.kpi.totalTokens, 0);
  }
  const unfiltered = await collectHubTokenAnalytics({ ...options, range: '30d' });
  assert.equal(unfiltered.view.kpi.calls, 3);
  assert.equal(unfiltered.view.kpi.activeDays, 0);
  assert.equal(unfiltered.view.kpi.peakDay, null);
  assert.deepEqual(unfiltered.view.kpi.peakByMetric, { weighted: null, total: null, billable: null, calls: null });
});

test('peakByMetric selects a separate date for each metric and preserves weighted peakDay', async (t) => {
  const root = makeTempDir(t);
  const dates = ['2026-12-12', '2026-12-13', '2026-12-14', TODAY_KEY];
  const { embedManager } = makeAgyEmbedManager(null, {
    payload: { heatmap: [
      { date: dates[0], weighted: 1000, total: 500, billable: 10, calls: 1 },
      { date: dates[1], weighted: 100, total: 9000, billable: 20, calls: 2 },
      { date: dates[2], weighted: 200, total: 600, billable: 300, calls: 3 },
      { date: dates[3], weighted: 300, total: 700, billable: 40, calls: 40 },
    ] },
  });
  const { view: { kpi } } = await collectHubTokenAnalytics({
    codexDir: root, openCodeDbPath: path.join(root, 'missing.db'), embedManager, nowMs: NOW, execImpl: () => '{"models":[]}',
  });
  const metrics = ['weighted', 'total', 'billable', 'calls'];
  assert.deepEqual(metrics.map((metric) => kpi.peakByMetric?.[metric]?.date), dates);
  assert.deepEqual(kpi.peakDay, kpi.peakByMetric.weighted);
});

test('all-history windowDays counts GMT+8 calendar days even across a short midnight gap', async (t) => {
  const codexDir = makeTempDir(t);
  const timestamp = '2026-12-14T15:59:00.000Z';
  writeCodexFile(codexDir, 'midnight.jsonl', [
    sessionMeta('midnight', 'repo', timestamp),
    tokenUsageRecord(timestamp, { input_tokens: 100, output_tokens: 20 }),
  ]);
  const result = await collectHubTokenAnalytics({
    codexDir, scope: 'gpt', range: 'all', nowMs: Date.parse('2026-12-14T16:01:00.000Z'), execImpl: () => '{"models":[]}',
  });
  assert.equal(result.view.kpi.windowDays, 2);
});

test('all-history windowDays covers AGY-only activity older than the 26-week heatmap', async (t) => {
  const root = makeTempDir(t);
  const { embedManager } = makeAgyEmbedManager(null, {
    payload: {
      kpi: { activeDays: 2 },
      heatmap: [
        { date: '2000-01-01' },
        { date: '2025-12-15', weighted: 200, total: 100, calls: 2 },
        { date: TODAY_KEY, weighted: 100, total: 50, calls: 1 },
      ],
    },
  });
  const result = await collectHubTokenAnalytics({
    codexDir: root, openCodeDbPath: path.join(root, 'missing.db'), embedManager, range: 'all', nowMs: NOW, execImpl: () => '{"models":[]}',
  });
  assert.equal(result.view.kpi.windowDays, 366);
  assert.equal(result.view.kpi.activeDays, 2);
  assert.equal(result.view.kpi.peakDay.date, '2025-12-15');
  assert.equal(result.view.heatmap.days.length, 182);
});

test('exposes cacheWriteTokens on view.kpi and redacts oc_sk_ / opencodeGoApiKey titles', async (t) => {
  const codexDir = makeTempDir(t);
  const ts = '2026-12-15T09:00:00.000Z';
  writeCodexFile(codexDir, 'cw.jsonl', [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: { id: 'cw-1', cwd: 'C:\\repo', first_user_message: '{"opencodeGoApiKey":"oc_sk_token98765"}' },
    },
    tokenUsageRecord(ts, { input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 40, reasoning_output_tokens: 10 }),
  ]);
  const result = await collectHubTokenAnalytics({
    codexDir,
    openCodeDbPath: path.join(codexDir, 'missing.db'),
    scope: 'gpt',
    range: 'all',
    nowMs: Date.parse('2026-12-15T12:00:00.000Z'),
    execImpl: () => '{"models":[]}',
  });
  assert.equal(result.view.kpi.cacheWriteTokens, 50);
  assert.equal(result.view.topConversations[0].title.includes('oc_sk_token98765'), false);
  assert.equal(result.view.models[0].billableOutput, result.view.kpi.outputTokens);
});

test('all OpenCode records are included in KPIs, heatmaps, models, projects and sessions; view.models carries rateSummary', async (t) => {
  const root = makeTempDir(t);
  const dbPath = path.join(root, 'opencode.db');
  createOpenCodeDb(t, dbPath);
  const codexDir = path.join(root, 'empty-codex');

  const raw = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: dbPath,
    range: 'all',
    nowMs: NOW,
  });
  assert.equal(raw.records.length, 4);
  assert.deepEqual(raw.records.map((r) => r.recordId).sort(), ['m1', 'm4', 'm5', 'm6']);

  const result = await collectHubTokenAnalytics({
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    range: 'all',
    nowMs: NOW,
    embedManager: null,
    execImpl: () => {
      throw new Error('CLI must not be called');
    },
  });

  // Every record counts: m1 (5350 Go) + m6 (3100 Go) + m4 (110 Zen) + m5 (15 Zen) = 8575.
  assert.equal(result.summary.kpi.totalTokens, 8575);
  assert.equal(result.summary.platforms.opc.totalTokens, 8575);
  assert.equal(result.summary.tiers['opc-go'].totalTokens, 8450);
  assert.equal(result.summary.tiers['opc-zen'].totalTokens, 125);
  assert.equal(result.ext.projects.find((p) => p.projectName === 'proj-v2').totalTokens, 5475);
  assert.equal(result.ext.projects.find((p) => p.projectName === 'proj-v1').totalTokens, 3100);
  assert.equal(result.ext.models.some((m) => m.totalTokens === 8450), true);
  assert.equal(result.ext.models.some((m) => m.totalTokens === 110), true);
  assert.equal(
    result.ext.recentSessions.reduce((sum, s) => sum + (Number(s.totalTokens) || 0), 0),
    8575,
  );

  const modelEntry = result.view.models.find((m) => m.model === 'DeepSeek V4.1 Flash (Free)');
  assert.ok(modelEntry);
  assert.ok(modelEntry.rateSummary);
  assert.equal(modelEntry.rateSummary.source, 'baseline');
  assert.equal(modelEntry.rateSummary.approx, false);
  assert.equal(modelEntry.rateSummary.supportsOffPeak, true);
  assert.deepEqual(modelEntry.rateSummary.peakRate, { in: 0.3, cache: 0.006, out: 1.2 });
  assert.deepEqual(modelEntry.rateSummary.offPeakRate, { in: 0.15, cache: 0.003, out: 0.6 });
  assert.equal(modelEntry.rateSummary.longContextThreshold, null);
});

/* ------------------------------------------------------------------ */
/* Regression tests for dual-axis review findings                      */
/* ------------------------------------------------------------------ */

test('Codex incremental index re-prices cached records dynamically when pricing changes', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const ts = new Date(NOW - 1000).toISOString();
  writeCodexFile(codexDir, 'reprice.jsonl', [
    sessionMeta('reprice-session', '/work/reprice', new Date(NOW - 5000).toISOString()),
    tokenUsageRecord(
      ts,
      { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);

  let revision = 1;
  const fetchFn = async (url) => {
    if (String(url) === 'https://models.dev/api.json') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          openai: {
            models: {
              'gpt-6.3-astra': {
                name: 'GPT-6.3 Astra',
                cost: { input: 9 * revision, output: 45 * revision, cache_read: 0.45 },
              },
            },
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const registry = createPricingRegistry({ dataDir, nowFn: () => NOW, fetchFn, disableAutoSync: true });
  await registry.refresh({ force: true, nowMs: NOW });

  const first = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW, pricingRegistry: registry });
  assert.equal(first.records.length, 1);
  assert.ok(Math.abs(first.records[0].costUsd - 0.0135) < 1e-9, `unexpected first cost ${first.records[0].costUsd}`);

  revision = 2;
  await registry.refresh({ force: true, nowMs: NOW });
  const second = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW, pricingRegistry: registry });
  assert.equal(second.parsedFiles, 0, 'second scan should reuse incremental index');
  assert.equal(second.cacheHits, 1);
  assert.equal(second.records.length, 1);
  assert.ok(Math.abs(second.records[0].costUsd - 0.027) < 1e-9, `cached record must be re-priced, got ${second.records[0].costUsd}`);
  assert.ok(Math.abs(second.records[0].costUsdExact - 0.027) < 1e-9);
});

test('OpenCode CLI range aggregates avoid long-context tiers, live peak/off-peak and $0 scalar tokens', async (t) => {
  const root = makeTempDir(t);
  const missingDb = path.join(root, 'missing', 'opencode.db');
  const execImpl = () =>
    JSON.stringify({
      models: [
        {
          providerID: 'opencode-zen',
          modelID: 'gpt-6.3-astra',
          tokens: { input: 500000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        },
        {
          providerID: 'opencode-zen',
          modelID: 'deepseek-v4-pro',
          tokens: { input: 10000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        },
        {
          providerID: 'opencode-zen',
          modelID: 'gpt-6.3-astra',
          tokens: 1000,
          cost: 0,
        },
      ],
    });
  const result = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: missingDb,
    range: '30d',
    nowMs: NOW,
    execImpl,
  });
  assert.equal(result.records.length, 3);
  const gptAgg = result.records.find((r) => r.model === 'gpt-6.3-astra' && !r.scalarTokensOnly);
  assert.ok(gptAgg);
  assert.equal(gptAgg.isRangeAggregate, true);
  // Standard tier only: 500k input at $8/M + 1k output at $40/M (not >272k tier $16/$60).
  assert.equal(gptAgg.costUsd, 4.04);
  assert.equal(gptAgg.costApprox, true);

  const dsAgg = result.records.find((r) => r.model === 'deepseek-v4-pro');
  assert.ok(dsAgg);
  // Standard/peak rate ($0.66 / $1.98), never live off-peak wall-clock rate ($0.33 / $0.99).
  assert.equal(dsAgg.costUsd, 0.006798);

  const scalar = result.records.find((r) => r.scalarTokensOnly);
  assert.ok(scalar);
  assert.ok(scalar.costUsd > 0, 'scalar tokens must not silently price as $0');
  assert.equal(scalar.input, 1000);
  assert.equal(scalar.costApprox, true);
});

test('Codex record ids are shared, bounded <=128 chars, and aligned on compaction across diag + tokens', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const longId = `session-${'x'.repeat(220)}`;
  const t1 = new Date(NOW - 2000).toISOString();
  const t2 = new Date(NOW - 1000).toISOString();
  writeCodexFile(codexDir, 'long.jsonl', [
    { timestamp: t1, type: 'session_meta', payload: { id: longId, cwd: 'C:\\repo\\long' } },
    tokenUsageRecord(t1, { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 }, { model: 'gpt-6.3-astra' }),
    { timestamp: t1, type: 'event_msg', payload: { type: 'context_compacted' } },
    {
      timestamp: t1,
      type: 'token_usage_record',
      payload: {
        model: 'gpt-6.3-astra',
        context_compacted: true,
        usage: { input_tokens: 9999, cached_input_tokens: 0, output_tokens: 9999 },
      },
    },
    tokenUsageRecord(t2, { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20 }, { model: 'gpt-6.3-astra' }),
  ]);

  const tokens = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  const diag = await queryHubDiagnostics({
    codexDir,
    dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    scope: 'gpt',
    rangePreset: 'all',
    nowMs: NOW,
  });
  assert.equal(tokens.records.length, 2);
  assert.equal(diag.items.length, 2);
  const tokenIds = tokens.records.map((r) => r.recordId).sort();
  const diagIds = diag.items.map((it) => it.reqId).sort();
  assert.deepEqual(tokenIds, diagIds);
  for (const id of tokenIds) {
    assert.ok(id.length <= 128, `record id must be <=128 chars, got ${id.length}`);
    assert.ok(id.startsWith('codex:'));
  }
});

test('sub-micro-dollar call costs accumulate with full precision and round only in final KPI/heatmap output', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const entries = [
    sessionMeta('tiny-session', '/work/tiny', new Date(NOW - 60_000).toISOString()),
  ];
  const ts = new Date(NOW - 30_000).toISOString();
  for (let i = 0; i < 500; i += 1) {
    entries.push(
      tokenUsageRecord(
        ts,
        { input_tokens: 1, cached_input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        { model: 'deepseek-v4.1-flash-free' },
      ),
    );
  }
  writeCodexFile(codexDir, 'tiny.jsonl', entries);

  const raw = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(raw.records.length, 500);
  assert.equal(raw.records[0].costUsd, 0, 'per-call cost rounds to 0 at micro-dollar scale');
  assert.ok(raw.records[0].costUsdExact > 0);

  const hub = await collectHubTokenAnalytics({
    codexDir,
    dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    execImpl: () => Promise.reject(new Error('no cli')),
    scope: 'gpt',
    range: 'all',
    nowMs: NOW,
  });
  // 500 * 1 cache token * $0.003/M = 1.5e-6 USD -> rounds to $0.000002 at final output.
  assert.equal(hub.summary.kpi.costUsd, 0.000002);
  assert.equal(hub.view.kpi.costUsd, 0.000002);
  const day = hub.summary.heatmap.days.find((d) => d.date === TODAY_KEY);
  assert.ok(day);
  assert.equal(day.costUsd, 0.000002);
});

test('AGY model ranking merges historical and renamed aliases into one official row and normalizes topModel', async (t) => {
  const root = makeTempDir(t);
  const payload = {
    kpi: { totalTokens: 3000, inputTokens: 900, cacheReadTokens: 1800, outputTokens: 300, billableTokens: 1200, calls: 6, costUsd: 0.07 },
    heatmap: [{ date: TODAY_KEY, total: 3000, billable: 1200, calls: 6, costUsd: 0.07 }],
    models: [
      { model: 'Gemini 4 Neon (High)', pool: 'Gemini', weighted: 1000, totalTokens: 2000, billable: 800, input: 600, cacheRead: 1200, output: 200, calls: 4, costUsd: 0.05 },
      { model: 'Gemini Neon (High)', pool: 'Gemini', weighted: 3000, totalTokens: 1000, billable: 400, input: 300, cacheRead: 600, output: 100, calls: 2, costUsd: 0.02 },
    ],
    topConversations: [
      { id: 'agy-old', title: 'Old Neon', project: 'agy-app', topModel: 'Gemini 4 Neon (High)', weighted: 1000, totalTokens: 2000, billable: 800, calls: 4, costUsd: 0.05 },
      { id: 'agy-new', title: 'New Neon', project: 'agy-app', topModel: 'Gemini Neon (High)', weighted: 3000, totalTokens: 1000, billable: 400, calls: 2, costUsd: 0.02 },
    ],
  };
  const { embedManager } = makeAgyEmbedManager(null, { payload });
  const result = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  });

  const neonRows = result.view.models.filter((m) => m.model.includes('Neon'));
  assert.equal(neonRows.length, 1);
  assert.equal(neonRows[0].model, 'Gemini Neon');
  assert.equal(result.view.models.some((m) => m.model === 'Gemini Neon (High)'), false);
  assert.equal(result.view.models.some((m) => m.model === 'Gemini 4 Neon (High)'), false);
  assert.equal(neonRows[0].totalTokens, 3000);
  assert.equal(neonRows[0].netTokens, 1200);
  assert.equal(neonRows[0].weighted, 4000);
  assert.equal(neonRows[0].input, 900);
  assert.equal(neonRows[0].cacheRead, 1800);
  assert.equal(neonRows[0].output, 300);
  assert.equal(neonRows[0].calls, 6);
  assert.equal(neonRows[0].costUsd, 0.07);
  assert.ok(Math.abs(neonRows[0].cacheHitRate - 1800 / 2700) < 1e-9);
  const agyConvs = result.view.topConversations.filter((c) => c.platform === 'agy');
  assert.equal(agyConvs.length, 2);
  assert.deepEqual(agyConvs.map((c) => c.topModel), ['Gemini Neon (High)', 'Gemini Neon (High)']);
});

test('clicking a normalized AGY model fans out concurrent raw upstream queries and merges KPIs; local model filters skip AGY', async (t) => {
  const root = makeTempDir(t);
  const catalogPayload = {
    models: [
      { model: 'Gemini 4 Neon (High)', pool: 'Gemini', totalTokens: 1, calls: 1 },
      { model: 'Gemini Neon (High)', pool: 'Gemini', totalTokens: 1, calls: 1 },
    ],
  };
  const makePayload = (model, totalTokens, calls, costUsd) => ({
    kpi: {
      totalTokens,
      inputTokens: totalTokens * 0.3,
      cacheReadTokens: totalTokens * 0.6,
      outputTokens: totalTokens * 0.1,
      billableTokens: totalTokens * 0.4,
      calls,
      costUsd,
    },
    heatmap: [{ date: TODAY_KEY, total: totalTokens, billable: totalTokens * 0.4, calls, costUsd }],
    models: [{
      model,
      pool: 'Gemini',
      weighted: calls * 1000,
      totalTokens,
      billable: totalTokens * 0.4,
      input: totalTokens * 0.3,
      cacheRead: totalTokens * 0.6,
      output: totalTokens * 0.1,
      calls,
      costUsd,
    }],
    topConversations: [{
      id: `conv-${model}`,
      title: `Conv ${model}`,
      project: 'agy-app',
      topModel: model,
      weighted: calls * 1000,
      totalTokens,
      billable: totalTokens * 0.4,
      calls,
      costUsd,
    }],
  });
  const requests = [];
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const m = new URL(`http://x${apiPath}`).searchParams.get('model') || '';
      requests.push(m);
      if (!m) return { status: 200, body: JSON.stringify(catalogPayload) };
      if (m === 'Gemini 4 Neon (High)') {
        return { status: 200, body: JSON.stringify(makePayload(m, 2000, 4, 0.05)) };
      }
      if (m === 'Gemini Neon (High)') {
        return { status: 200, body: JSON.stringify(makePayload(m, 1000, 2, 0.02)) };
      }
      return { status: 404, body: '{}' };
    },
  };
  const result = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    model: 'Gemini Neon (High)',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  });
  assert.deepEqual(requests.filter(Boolean).sort(), ['Gemini 4 Neon (High)', 'Gemini Neon (High)']);
  assert.equal(result.view.kpi.totalTokens, 3000);
  assert.equal(result.view.kpi.calls, 6);
  assert.equal(result.view.kpi.costUsd, 0.07);
  assert.equal(result.view.models.length, 1);
  assert.equal(result.view.models[0].model, 'Gemini Neon');
  assert.equal(result.view.models[0].totalTokens, 3000);
  assert.equal(result.view.models[0].weighted, 6000);
  assert.equal(result.view.models[0].calls, 6);
  assert.equal(result.view.topConversations.length, 2);
  assert.deepEqual(
    result.view.topConversations.map((c) => c.topModel),
    ['Gemini Neon (High)', 'Gemini Neon (High)'],
  );

  // Clicking a Codex model filters local records and skips AGY upstream model queries.
  const codexDir = path.join(root, 'codex');
  writeCodexFile(codexDir, 'click-local.jsonl', [
    sessionMeta('click-local', 'C:\\repo\\local', new Date(NOW - 1000).toISOString()),
    tokenUsageRecord(
      new Date(NOW - 500).toISOString(),
      { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);
  const localRequests = [];
  const localEmbed = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const m = new URL(`http://x${apiPath}`).searchParams.get('model') || '';
      localRequests.push(m);
      return { status: 200, body: JSON.stringify(catalogPayload) };
    },
  };
  const localResult = await collectHubTokenAnalytics({
    codexDir,
    dataDir: path.join(root, 'local-data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager: localEmbed,
    scope: 'all',
    range: '30d',
    model: 'GPT-6.3 Astra',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  });
  assert.equal(localRequests.filter(Boolean).length, 0);
  assert.equal(localResult.sources.agy.available, true);
  assert.equal(localResult.view.kpi.calls, 1);
  assert.equal(localResult.view.models.length, 1);
  assert.equal(localResult.view.models[0].model, 'GPT-6.3 Astra');
  assert.equal(localResult.view.topConversations[0].topModel, 'GPT-6.3 Astra');
});

test('injected liveDisplayNames immediately rename historical AGY models in Quota Hub views', async (t) => {
  const root = makeTempDir(t);
  const registry = createPricingRegistry({
    dataDir: path.join(root, 'registry'),
    codexDir: null,
    liveSubExec: async (cmd) =>
      cmd === 'agy' ? { stdout: 'gemini-4-neon-high\tGemini 5 Neon (High)\n' } : { stdout: '' },
    nowFn: () => NOW,
    fetchFn: null,
    disableAutoSync: true,
  });
  await registry.refresh({ force: true, nowMs: NOW });
  assert.equal(registry.formatModelDisplayName('Gemini 4 Neon (High)'), 'Gemini 5 Neon (High)');

  const payload = {
    kpi: { totalTokens: 500, calls: 2, costUsd: 0.01 },
    models: [{ model: 'Gemini 4 Neon (High)', pool: 'Gemini', totalTokens: 500, calls: 2, costUsd: 0.01 }],
    topConversations: [{
      id: 'agy-renamed',
      title: 'Renamed Neon',
      project: 'agy-app',
      topModel: 'Gemini 4 Neon (High)',
      totalTokens: 500,
      calls: 2,
      costUsd: 0.01,
    }],
  };
  const { embedManager } = makeAgyEmbedManager(null, { payload });
  const result = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    nowMs: NOW,
    pricingRegistry: registry,
    execImpl: () => '{"models":[]}',
  });
  assert.equal(result.view.models.length, 1);
  assert.equal(result.view.models[0].model, 'Gemini 5 Neon');
  assert.equal(result.view.topConversations[0].topModel, 'Gemini 5 Neon (High)');
});




test('Codex review regressions: unfiltered AGY models/pools never double on multi-alias merge, partial failures fail closed, and range expansion discovers older aliases', async (t) => {
  const codexDir = makeTempDir(t);
  const dbPath = path.join(makeTempDir(t), 'missing.db');
  const fullUnfilteredModels = [
    { model: 'Gemini 4 Neon (High)', pool: 'Gemini', weighted: 1000, total: 500, billable: 200, calls: 2, costUsd: 0.2 },
    { model: 'Gemini Neon (High)', pool: 'Gemini', weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4 },
    { model: 'Claude Sonnet 5.5 (High)', pool: 'Claude', weighted: 500, total: 200, billable: 100, calls: 1, costUsd: 0.1 },
  ];
  const fullUnfilteredPools = [
    { pool: 'Gemini', weighted: 3000, total: 1300, billable: 500, calls: 5, costUsd: 0.6 },
    { pool: 'Claude', weighted: 500, total: 200, billable: 100, calls: 1, costUsd: 0.1 },
  ];

  // 1. Real unfiltered models/pools + shared conversation dedupe + heatmap topProject tie-break + range expansion
  let failOldAlias = false;
  const queried = [];
  const embedManager = {
    getStatus: () => ({ token: { installed: true, ready: true } }),
    proxyApi: async (_target, apiPath) => {
      const u = new URL(apiPath, 'http://test');
      const range = u.searchParams.get('range');
      const model = u.searchParams.get('model') || '';
      queried.push({ range, model });
      if (model === 'Gemini 4 Neon (High)' && failOldAlias) {
        return { status: 503, body: JSON.stringify({ ok: false, error: 'timeout' }) };
      }
      if (range === '7d') {
        return {
          status: 200,
          body: JSON.stringify({
            kpi: { weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4, conversations: 1 },
            heatmap: [{ date: TODAY_KEY, weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4, topProject: 'proj-new' }],
            pools: [{ pool: 'Gemini', weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4 }],
            models: [{ model: 'Gemini Neon (High)', pool: 'Gemini', weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4 }],
            topConversations: [{ id: 'shared-conv', title: 'Shared', project: 'proj-new', topModel: 'Gemini Neon (High)', weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4 }],
          }),
        };
      }
      const isOld = model === 'Gemini 4 Neon (High)';
      return {
        status: 200,
        body: JSON.stringify({
          kpi: isOld
            ? { weighted: 1000, total: 500, billable: 200, calls: 2, costUsd: 0.2, conversations: 1 }
            : { weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4, conversations: 1 },
          heatmap: [
            isOld
              ? { date: TODAY_KEY, weighted: 1000, total: 500, billable: 200, calls: 2, costUsd: 0.2, topProject: 'proj-old' }
              : { date: TODAY_KEY, weighted: 2000, total: 800, billable: 300, calls: 3, costUsd: 0.4, topProject: 'proj-new' },
          ],
          pools: fullUnfilteredPools,
          models: fullUnfilteredModels,
          projects: [
            { key: 'p1', name: 'proj-new', conversations: 1, weighted: isOld ? 1000 : 2000, total: isOld ? 500 : 800, billable: isOld ? 200 : 300, calls: isOld ? 2 : 3, costUsd: isOld ? 0.2 : 0.4 },
          ],
          topConversations: [
            { id: 'shared-conv', title: 'Shared', project: 'proj-new', projectKey: 'p1', topModel: model || 'Gemini Neon (High)', weighted: isOld ? 1000 : 2000, total: isOld ? 500 : 800, billable: isOld ? 200 : 300, calls: isOld ? 2 : 3, costUsd: isOld ? 0.2 : 0.4 },
          ],
        }),
      };
    },
  };

  // Warm cache on 7d (only discovers Gemini Neon (High))
  await collectHubTokenAnalytics({ codexDir, openCodeDbPath: dbPath, embedManager, scope: 'all', range: '7d', nowMs: NOW, execImpl: () => '{"models":[]}' });
  // Expand to 30d while Gemini Neon (High) is selected -> must auto-discover & fetch Gemini 4 Neon (High) immediately!
  const expanded = await collectHubTokenAnalytics({
    codexDir, openCodeDbPath: dbPath, embedManager, scope: 'all', range: '30d', model: 'Gemini Neon (High)', nowMs: NOW, execImpl: () => '{"models":[]}',
  });
  assert.equal(expanded.view.kpi.calls, 5);
  assert.equal(expanded.view.kpi.conversations, 1, 'shared conversation across aliases must not double-count');
  assert.equal(expanded.view.models.find((m) => m.model === 'Gemini Neon')?.calls, 5, 'unfiltered upstream models must not double');
  assert.equal(expanded.view.pools.find((p) => p.pool === 'AGY · Gemini')?.calls, 5, 'unfiltered upstream pools must not double');
  assert.equal(expanded.view.heatmap.days.find((d) => d.date === TODAY_KEY)?.topProject, 'proj-new');

  // Partial alias failure must fail closed (mark AGY unavailable instead of serving half totals)
  failOldAlias = true;
  const failed = await collectHubTokenAnalytics({
    codexDir, openCodeDbPath: dbPath, embedManager, scope: 'all', range: '30d', model: 'Gemini Neon (High)', nowMs: NOW, execImpl: () => '{"models":[]}',
  });
  assert.equal(failed.sources?.agy?.available ?? failed.agy?.available, false);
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

test('regression guard: token analytics emits canonical labels and fallback titles without legacy abbreviations', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dbPath = path.join(root, 'opencode.db');

  writeCodexFile(codexDir, 'clean.jsonl', [
    sessionMeta('clean-codex', 'C:\\work\\clean-codex', '2026-12-15T01:00:00.000Z'),
    tokenUsageRecord(
      '2026-12-15T02:00:00.000Z',
      { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('clean-go', 'C:\\work\\clean-go', '', null);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('clean-zen', 'C:\\work\\clean-zen', '', null);
    const ins = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    ins.run(
      'clean-go-m1',
      'clean-go',
      Date.parse('2026-12-15T02:10:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.01,
      }),
    );
    ins.run(
      'clean-zen-m1',
      'clean-zen',
      Date.parse('2026-12-15T02:20:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'deepseek-v4.1-flash-free',
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    );
  } finally {
    db.close();
  }

  const { embedManager } = makeAgyEmbedManager(null, {
    payload: {
      kpi: {
        totalTokens: 2000,
        netTokens: 800,
        inputTokens: 600,
        cacheReadTokens: 1200,
        outputTokens: 200,
        thinkingTokens: 50,
        calls: 4,
        costUsd: 0.05,
        conversations: 1,
        subagentConversations: 0,
        projectCount: 1,
        activeDays: 1,
        streakDays: 2,
      },
      heatmap: [
        {
          date: TODAY_KEY,
          weighted: 5000,
          total: 2000,
          billable: 800,
          calls: 4,
          costUsd: 0.05,
          topProject: 'clean-agy-project',
        },
      ],
      pools: [
        { pool: 'Gemini', weighted: 3000, total: 1200, billable: 500, calls: 2, costUsd: 0.03 },
        { pool: 'Claude', weighted: 2000, total: 800, billable: 300, calls: 2, costUsd: 0.02 },
      ],
      models: [
        {
          model: 'Gemini 5 Neon',
          pool: 'Gemini',
          weighted: 3000,
          total: 1200,
          billable: 500,
          calls: 2,
          costUsd: 0.03,
        },
      ],
      topConversations: [
        {
          id: 'clean-agy-conv',
          project: 'clean-agy-project',
          topModel: 'Gemini 5 Neon',
          weighted: 3000,
          total: 1200,
          billable: 500,
          calls: 2,
          costUsd: 0.03,
        },
      ],
    },
  });

  const result = await collectHubTokenAnalytics({
    codexDir,
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    embedManager,
    scope: 'all',
    range: '30d',
    nowMs: NOW,
  });

  assert.equal(result.summary.platforms.agy.label, 'Antigravity');
  assert.equal(result.summary.platforms.gpt.label, 'Codex');
  assert.equal(result.summary.platforms.opc.label, 'OpenCode');
  assert.equal(result.summary.tiers['opc-go'].label, 'OpenCode · Go');
  assert.equal(result.summary.tiers['opc-zen'].label, 'OpenCode · Zen');
  assert.equal(result.ext.opcSplit.go.label, 'OpenCode · Go');
  assert.equal(result.ext.opcSplit.zen.label, 'OpenCode · Zen');

  // Internal pool filter keys remain unchanged while displayed labels are canonical.
  assert.equal(result.view.pools.find((p) => p.pool === 'AGY · Gemini')?.label, 'Antigravity · Gemini');
  assert.equal(result.view.pools.find((p) => p.pool === 'AGY · Claude')?.label, 'Antigravity · Claude');
  assert.equal(result.view.pools.find((p) => p.pool === 'GPT')?.label, 'Codex');
  assert.equal(result.view.pools.find((p) => p.pool === 'OPC · Go')?.label, 'OpenCode · Go');
  assert.equal(result.view.pools.find((p) => p.pool === 'OPC · Zen')?.label, 'OpenCode · Zen');

  const titles = result.view.topConversations.map((c) => c.title);
  assert.ok(titles.includes('Antigravity 会话'), `missing canonical AGY fallback title in ${JSON.stringify(titles)}`);
  assert.ok(titles.some((title) => title.startsWith('Codex · clean-codex')), `missing canonical Codex fallback title in ${JSON.stringify(titles)}`);
  assert.ok(titles.some((title) => title.startsWith('OpenCode · clean-go')), `missing canonical OpenCode Go fallback title in ${JSON.stringify(titles)}`);
  assert.ok(titles.some((title) => title.startsWith('OpenCode · clean-zen')), `missing canonical OpenCode Zen fallback title in ${JSON.stringify(titles)}`);

  const missingCli = await collectOpenCodeTokenAnalytics({
    openCodeDbPath: path.join(root, 'missing.db'),
    range: '30d',
    nowMs: NOW,
    execImpl: () => JSON.stringify({ models: [{ model: { id: 'deepseek-v4.1-flash' }, tokens: { input: 1, output: 1 } }] }),
  });
  assert.equal(
    missingCli.message,
    'OpenCode CLI 输出缺少 providerID，无法安全归类 OpenCode Go / OpenCode Zen。',
  );
  const noAgy = await probeAgyTokenAnalytics({ embedManager: null, range: '30d', nowMs: NOW });
  assert.equal(
    noAgy.message,
    'Antigravity 托管统计暂不可用，当前展示 Codex 与 OpenCode 数据。',
  );

  const visible = [result, missingCli, noAgy].flatMap((payload) => collectUserVisibleFields(payload));
  assert.ok(visible.length > 0);
  const leaks = visible.filter(([, text]) => LEGACY_USER_VISIBLE_RE.test(text));
  assert.deepEqual(leaks, [], `legacy abbreviations leaked in visible fields: ${JSON.stringify(leaks)}`);
  assert.equal(visible.some(([, text]) => /GPT · Codex|GPT \(Codex/.test(text)), false);
});

/* ------------------------------------------------------------------ */
/* Reasoning effort parsing: Codex JSONL + OpenCode SQLite             */
/* ------------------------------------------------------------------ */

test('token analytics Codex parses turn_context effort, invalidates v5 cache, and filters by qualified model', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const ts = '2026-12-15T02:00:00.000Z';
  writeCodexFile(codexDir, path.join('2026', '12', 'effort.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: { id: 'tok-effort', cwd: 'C:\\repo\\tok-effort', model: 'gpt-6.3-astra' },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
    tokenUsageRecord(
      ts,
      { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 },
      { model: 'gpt-6.3-astra' },
    ),
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'none' } },
    tokenUsageRecord(
      '2026-12-15T02:05:00.000Z',
      { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, total_tokens: 550 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);

  const first = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(first.records.length, 2);
  const highRec = first.records.find((r) => r.effort === 'High');
  assert.ok(highRec, 'expected a High effort token record');
  assert.equal(highRec.model, 'gpt-6.3-astra (High)');
  assert.ok(highRec.costUsd > 0);
  const noneRec = first.records.find((r) => r.effort === '');
  assert.ok(noneRec);
  assert.equal(noneRec.model, 'gpt-6.3-astra');

  const cachePath = path.join(dataDir, 'token-index-codex.json');
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cache.version, 6);
  cache.version = 5;
  for (const entry of Object.values(cache.files)) {
    for (const record of entry.records) {
      record.model = 'gpt-6.3-astra';
      record.effort = '';
    }
  }
  fs.writeFileSync(cachePath, JSON.stringify(cache));

  const rescanned = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(rescanned.parsedFiles, 1);
  assert.equal(rescanned.cacheHits, 0);
  assert.ok(rescanned.records.some((r) => r.model === 'gpt-6.3-astra (High)' && r.effort === 'High'));
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).version, 6);

  const hub = await collectHubTokenAnalytics({
    codexDir,
    dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    scope: 'gpt',
    range: '30d',
    nowMs: NOW,
  });
  assert.ok(hub.view.models.some((m) => m.model === 'GPT-6.3 Astra (High)'));
  assert.ok(hub.view.models.some((m) => m.model === 'GPT-6.3 Astra'));
  assert.ok(hub.view.topConversations.some((c) => c.topModel === 'GPT-6.3 Astra (High)'));
  const highModelRow = hub.view.models.find((m) => m.model === 'GPT-6.3 Astra (High)');
  assert.ok(highModelRow.costUsd > 0);

  const filtered = await collectHubTokenAnalytics({
    codexDir,
    dataDir,
    openCodeDbPath: path.join(root, 'missing.db'),
    scope: 'gpt',
    range: '30d',
    model: 'GPT-6.3 Astra (High)',
    nowMs: NOW,
  });
  assert.equal(filtered.view.kpi.calls, 1);
  assert.equal(filtered.view.kpi.totalTokens, 1100);
  assert.ok(filtered.view.kpi.costUsd > 0);
});

test('token analytics OpenCode reads model.variant, legacy parentID variant, prices correctly and filters', async (t) => {
  const root = makeTempDir(t);
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('tok-v2', 'C:\\repo\\tok-v2', 'Tok V2');
    db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('tok-v1', 'C:\\repo\\tok-v1', 'Tok V1');
    const insV2 = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const insV1 = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    insV2.run(
      'tok-high',
      'tok-v2',
      'assistant',
      Date.parse('2026-12-15T02:00:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'high' },
        tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } },
      }),
    );
    insV2.run(
      'tok-default',
      'tok-v2',
      'assistant',
      Date.parse('2026-12-15T02:10:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'default' },
        tokens: { input: 800, output: 80, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );
    insV1.run(
      'tok-user-parent',
      'tok-v1',
      Date.parse('2026-12-15T02:20:00.000Z'),
      JSON.stringify({ role: 'user', model: { variant: 'high' } }),
    );
    insV1.run(
      'tok-legacy-child',
      'tok-v1',
      Date.parse('2026-12-15T02:30:00.000Z'),
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'deepseek-v4.1-flash-free',
        parentID: 'tok-user-parent',
        tokens: { input: 600, output: 60, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );
  } finally {
    db.close();
  }

  const raw = await collectOpenCodeTokenAnalytics({ openCodeDbPath: dbPath, range: 'all', nowMs: NOW });
  assert.equal(raw.available, true);
  assert.equal(raw.records.length, 3);
  const rawHigh = raw.records.find((r) => r.recordId === 'tok-high');
  assert.equal(rawHigh.model, 'deepseek-v4.1-flash (High)');
  assert.equal(rawHigh.effort, 'High');
  assert.ok(rawHigh.costUsd > 0);
  const rawDefault = raw.records.find((r) => r.recordId === 'tok-default');
  assert.equal(rawDefault.model, 'deepseek-v4.1-flash');
  assert.equal(rawDefault.effort, '');
  assert.ok(rawDefault.costUsd > 0);
  const rawLegacy = raw.records.find((r) => r.recordId === 'tok-legacy-child');
  assert.equal(rawLegacy.model, 'deepseek-v4.1-flash-free (High)');
  assert.equal(rawLegacy.effort, 'High');
  assert.ok(rawLegacy.costUsd > 0);

  const hub = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    openCodeDbPath: dbPath,
    scope: 'opc',
    range: 'all',
    nowMs: NOW,
  });
  assert.ok(hub.view.models.some((m) => m.model === 'DeepSeek V4.1 Flash (High)'));
  assert.ok(hub.view.models.some((m) => m.model === 'DeepSeek V4.1 Flash'));
  assert.ok(hub.view.models.some((m) => m.model === 'DeepSeek V4.1 Flash (Free · High)'));
  assert.ok(hub.view.topConversations.some((c) => c.topModel === 'DeepSeek V4.1 Flash (High)'));
  for (const row of hub.view.models) assert.ok(row.costUsd > 0, `${row.model} cost should be > 0`);

  const filteredHigh = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    openCodeDbPath: dbPath,
    scope: 'opc',
    range: 'all',
    model: 'DeepSeek V4.1 Flash (High)',
    nowMs: NOW,
  });
  assert.equal(filteredHigh.view.kpi.calls, 1);
  assert.equal(filteredHigh.view.kpi.totalTokens, 1120);
  assert.ok(filteredHigh.view.kpi.costUsd > 0);

  const filteredFree = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    openCodeDbPath: dbPath,
    scope: 'opc',
    range: 'all',
    model: 'DeepSeek V4.1 Flash (Free · High)',
    nowMs: NOW,
  });
  assert.equal(filteredFree.view.kpi.calls, 1);
  assert.equal(filteredFree.view.kpi.totalTokens, 660);
  assert.ok(filteredFree.view.kpi.costUsd > 0);
});

test('token analytics Codex turn_context with missing or null effort clears prior effort', (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const ts = '2026-12-15T02:00:00.000Z';
  writeCodexFile(codexDir, path.join('2026', '12', 'effort-missing.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: { id: 'tok-effort-missing', cwd: 'C:\\repo\\tok-effort-missing', model: 'gpt-6.3-astra' },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
    tokenUsageRecord(
      ts,
      { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 },
      { model: 'gpt-6.3-astra' },
    ),
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    tokenUsageRecord(
      '2026-12-15T02:01:00.000Z',
      { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, total_tokens: 550 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);
  writeCodexFile(codexDir, path.join('2026', '12', 'effort-null.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: { id: 'tok-effort-null', cwd: 'C:\\repo\\tok-effort-null', model: 'gpt-6.3-astra' },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
    tokenUsageRecord(
      ts,
      { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 120, total_tokens: 1320 },
      { model: 'gpt-6.3-astra' },
    ),
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: null } },
    tokenUsageRecord(
      '2026-12-15T02:01:00.000Z',
      { input_tokens: 400, cached_input_tokens: 0, output_tokens: 40, total_tokens: 440 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);

  const result = collectCodexTokenAnalytics({ codexDir, dataDir, nowMs: NOW });
  assert.equal(result.records.length, 4);
  const high = result.records.filter((r) => r.effort === 'High');
  assert.equal(high.length, 2);
  for (const record of high) assert.equal(record.model, 'gpt-6.3-astra (High)');
  const cleared = result.records.filter((r) => r.effort === '');
  assert.equal(cleared.length, 2);
  for (const record of cleared) assert.equal(record.model, 'gpt-6.3-astra');
});

test('token analytics OpenCode session_message parent variant fallback and explicit empty variant', async (t) => {
  const root = makeTempDir(t);
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'tok-v2',
      'C:\\repo\\tok-v2',
      'Tok V2',
      JSON.stringify({ id: 'deepseek-v4.1-flash', variant: 'low' }),
    );
    const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    ins.run(
      'tok-v2-user',
      'tok-v2',
      'user',
      Date.parse('2026-12-15T02:00:00.000Z'),
      JSON.stringify({ model: { variant: 'high' } }),
    );
    ins.run(
      'tok-v2-child',
      'tok-v2',
      'assistant',
      Date.parse('2026-12-15T02:01:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
        parentID: 'tok-v2-user',
        tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } },
      }),
    );
    ins.run(
      'tok-v2-empty-user',
      'tok-v2',
      'user',
      Date.parse('2026-12-15T02:02:00.000Z'),
      JSON.stringify({ model: { variant: 'high' } }),
    );
    ins.run(
      'tok-v2-empty-child',
      'tok-v2',
      'assistant',
      Date.parse('2026-12-15T02:03:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: '' },
        parentID: 'tok-v2-empty-user',
        tokens: { input: 700, output: 70, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );
    ins.run(
      'tok-v2-empty-top',
      'tok-v2',
      'assistant',
      Date.parse('2026-12-15T02:04:00.000Z'),
      JSON.stringify({
        model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' },
        variant: '',
        parentID: 'tok-v2-empty-user',
        tokens: { input: 600, output: 60, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );
  } finally {
    db.close();
  }

  const raw = await collectOpenCodeTokenAnalytics({ openCodeDbPath: dbPath, range: 'all', nowMs: NOW });
  assert.equal(raw.available, true);
  assert.equal(raw.records.length, 3);
  const child = raw.records.find((r) => r.recordId === 'tok-v2-child');
  assert.equal(child.model, 'deepseek-v4.1-flash (High)');
  assert.equal(child.effort, 'High');
  assert.ok(child.costUsd > 0);
  const emptyChild = raw.records.find((r) => r.recordId === 'tok-v2-empty-child');
  assert.equal(emptyChild.model, 'deepseek-v4.1-flash');
  assert.equal(emptyChild.effort, '');
  assert.ok(emptyChild.costUsd > 0);
  const emptyTop = raw.records.find((r) => r.recordId === 'tok-v2-empty-top');
  assert.equal(emptyTop.model, 'deepseek-v4.1-flash');
  assert.equal(emptyTop.effort, '');
  assert.ok(emptyTop.costUsd > 0);

  const hub = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    openCodeDbPath: dbPath,
    scope: 'opc',
    range: 'all',
    nowMs: NOW,
  });
  assert.equal(hub.view.kpi.calls, 3);
  assert.ok(hub.view.models.some((m) => m.model === 'DeepSeek V4.1 Flash (High)'));
  assert.ok(hub.view.models.some((m) => m.model === 'DeepSeek V4.1 Flash'));
});

test('scope=all merges reasoning effort variants per platform/tier and filters across all variants while single-platform scopes keep effort split', async (t) => {
  const root = makeTempDir(t);
  const codexDir = path.join(root, 'codex');
  const dataDir = path.join(root, 'data');
  const dbPath = path.join(root, 'opencode.db');

  // Codex: same model with High / Medium / Low effort -> ONE merged row in scope=all.
  writeCodexFile(codexDir, path.join('2026', '12', 'merged.jsonl'), [
    sessionMeta('merged-gpt', 'C:\\repo\\merged', '2026-12-15T01:00:00.000Z'),
    { timestamp: '2026-12-15T01:00:00.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
    tokenUsageRecord(
      '2026-12-15T01:00:00.000Z',
      { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 },
      { model: 'gpt-6.3-astra' },
    ),
    { timestamp: '2026-12-15T01:05:00.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'medium' } },
    tokenUsageRecord(
      '2026-12-15T01:05:00.000Z',
      { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20, total_tokens: 220 },
      { model: 'gpt-6.3-astra' },
    ),
    { timestamp: '2026-12-15T01:10:00.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'low' } },
    tokenUsageRecord(
      '2026-12-15T01:10:00.000Z',
      { input_tokens: 300, cached_input_tokens: 0, output_tokens: 30, total_tokens: 330 },
      { model: 'gpt-6.3-astra' },
    ),
  ]);

  // OpenCode: Go has High + default; Zen has High + default -> separate Go/Zen merged rows.
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('merged-opc', 'D:\\repo\\merged', 'Merged OPC');
    const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const addMsg = (id, minutes, data) =>
      ins.run(id, 'merged-opc', 'assistant', Date.parse('2026-12-15T02:00:00.000Z') + minutes * 60_000, JSON.stringify(data));
    addMsg('opc-go-high', 0, {
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'high' },
      tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } },
    });
    addMsg('opc-go-default', 1, {
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'default' },
      tokens: { input: 400, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    addMsg('opc-zen-high', 2, {
      model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free', variant: 'high' },
      tokens: { input: 600, output: 60, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    addMsg('opc-zen-default', 3, {
      model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free', variant: 'default' },
      tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    });
  } finally {
    db.close();
  }

  // AGY: effort variants for the same base models across Gemini / Orchestrator / Claude.
  const agyVariants = {
    'Gemini 4 Neon (High)': { pool: 'Gemini', total: 400, weighted: 1000, calls: 2, costUsd: 0.04 },
    'Gemini 4 Neon (Low)': { pool: 'Gemini', total: 200, weighted: 500, calls: 1, costUsd: 0.02 },
    'Orchestrator (Neon · High)': { pool: 'Gemini', total: 100, weighted: 300, calls: 1, costUsd: 0.01 },
    'Claude Sonnet 5.5 (High)': { pool: 'Claude', total: 50, weighted: 200, calls: 1, costUsd: 0.01 },
  };
  const requestedModels = [];
  const buildAgyPayload = (modelFilter) => {
    const entries = modelFilter
      ? Object.hasOwn(agyVariants, modelFilter)
        ? [[modelFilter, agyVariants[modelFilter]]]
        : []
      : Object.entries(agyVariants);
    if (entries.length === 0) return null;
    const sums = entries.reduce(
      (acc, [, v]) => ({
        total: acc.total + v.total,
        weighted: acc.weighted + v.weighted,
        calls: acc.calls + v.calls,
        costUsd: acc.costUsd + v.costUsd,
      }),
      { total: 0, weighted: 0, calls: 0, costUsd: 0 },
    );
    return {
      kpi: {
        totalTokens: sums.total,
        inputTokens: sums.total,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        billableTokens: sums.total,
        weighted: sums.weighted,
        calls: sums.calls,
        costUsd: sums.costUsd,
        conversations: entries.length,
        activeDays: 1,
      },
      heatmap: [{ date: TODAY_KEY, weighted: sums.weighted, total: sums.total, billable: sums.total, calls: sums.calls, costUsd: sums.costUsd }],
      pools: entries.map(([m, v]) => ({ pool: v.pool, weighted: v.weighted, total: v.total, billable: v.total, calls: v.calls, costUsd: v.costUsd, _m: m })).map(({ _m, ...p }) => p),
      models: entries.map(([m, v]) => ({
        model: m,
        pool: v.pool,
        weighted: v.weighted,
        totalTokens: v.total,
        billable: v.total,
        input: v.total,
        cacheRead: 0,
        output: 0,
        calls: v.calls,
        costUsd: v.costUsd,
      })),
      topConversations: entries.map(([m, v]) => ({
        id: `agy-conv-${m}`,
        title: `Conv ${m}`,
        project: 'agy-app',
        topModel: m,
        weighted: v.weighted,
        totalTokens: v.total,
        billable: v.total,
        calls: v.calls,
        costUsd: v.costUsd,
      })),
    };
  };
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const params = new URL(`http://x${apiPath}`).searchParams;
      const model = params.get('model') || '';
      if (model) requestedModels.push(model);
      const payload = buildAgyPayload(model);
      if (!payload) return { status: 404, body: '{}' };
      return { status: 200, body: JSON.stringify(payload) };
    },
  };
  const baseOpts = {
    codexDir,
    dataDir,
    openCodeDbPath: dbPath,
    embedManager,
    range: '30d',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  };

  // 1. 三端总览 (scope=all): merge effort variants per (platform, tier, base model).
  const all = await collectHubTokenAnalytics({ ...baseOpts, scope: 'all' });
  const findRow = (payload, platform, tier, model) =>
    payload.view.models.find((m) => m.platform === platform && m.tier === tier && m.model === model);

  const gptRow = findRow(all, 'gpt', 'gpt', 'GPT-6.3 Astra');
  assert.ok(gptRow, 'GPT-6.3 Astra variants must merge into one row');
  assert.equal(gptRow.totalTokens, 1100 + 220 + 330);
  assert.equal(gptRow.calls, 3);
  assert.equal(all.view.models.filter((m) => m.platform === 'gpt').length, 1, 'no effort-split GPT rows in scope=all');
  assert.ok(gptRow.rateSummary && gptRow.rateSummary.in === 8 && gptRow.rateSummary.out === 40, 'merged GPT row resolves pricing');

  const goRow = findRow(all, 'opc', 'opc-go', 'DeepSeek V4.1 Flash');
  assert.ok(goRow, 'OpenCode Go variants must merge into DeepSeek V4.1 Flash');
  assert.equal(goRow.totalTokens, 1120 + 440);
  assert.equal(goRow.calls, 2);
  const zenRow = findRow(all, 'opc', 'opc-zen', 'DeepSeek V4.1 Flash (Free)');
  assert.ok(zenRow, 'OpenCode Zen variants must merge into DeepSeek V4.1 Flash (Free)');
  assert.equal(zenRow.totalTokens, 660 + 220);
  assert.equal(zenRow.calls, 2);
  assert.equal(
    all.view.models.filter((m) => m.platform === 'opc' && m.model.startsWith('DeepSeek V4.1 Flash')).length,
    2,
    'OpenCode Go and Zen rows must stay separate',
  );
  assert.ok(goRow.rateSummary && goRow.rateSummary.in > 0 && goRow.rateSummary.source !== 'fallback', 'merged Go row resolves pricing');
  assert.ok(zenRow.rateSummary && zenRow.rateSummary.supportsOffPeak === true, 'merged Zen row resolves official off-peak pricing');

  const neonRow = findRow(all, 'agy', 'agy', 'Gemini Neon');
  assert.ok(neonRow, 'Gemini Neon High/Low must merge into Gemini Neon');
  assert.equal(neonRow.totalTokens, 600);
  assert.equal(neonRow.calls, 3);
  const orchRow = findRow(all, 'agy', 'agy', 'Orchestrator (Neon)');
  assert.ok(orchRow, 'Orchestrator (Neon · High) must merge into Orchestrator (Neon)');
  assert.equal(orchRow.totalTokens, 100);
  const claudeRow = findRow(all, 'agy', 'agy', 'Claude Sonnet 5.5');
  assert.ok(claudeRow, 'Claude Sonnet 5.5 (High) must merge into Claude Sonnet 5.5');
  assert.equal(claudeRow.totalTokens, 50);
  for (const row of all.view.models) {
    if (row.platform !== 'agy') continue;
    assert.equal(/\((?:High|Low|Medium|XHigh|Minimal|Max|Thinking)\)/.test(row.model), false, `effort suffix leaked in ${row.model}`);
  }

  // 2. Linked filtering in scope=all matches ALL effort variants locally.
  const gptFiltered = await collectHubTokenAnalytics({ ...baseOpts, scope: 'all', model: 'GPT-6.3 Astra' });
  assert.equal(gptFiltered.view.kpi.calls, 3);
  assert.equal(gptFiltered.view.kpi.totalTokens, 1650);
  assert.equal(gptFiltered.view.topConversations.length, 1);
  assert.equal(gptFiltered.view.topConversations[0].calls, 3, 'conversations must include all effort variants');
  assert.equal(gptFiltered.view.heatmap.days.find((d) => d.date === TODAY_KEY)?.calls, 3, 'heatmap must include all effort variants');

  const goFiltered = await collectHubTokenAnalytics({ ...baseOpts, scope: 'all', model: 'DeepSeek V4.1 Flash' });
  assert.equal(goFiltered.view.kpi.calls, 2);
  assert.equal(goFiltered.view.kpi.totalTokens, 1560);

  const zenFiltered = await collectHubTokenAnalytics({ ...baseOpts, scope: 'all', model: 'DeepSeek V4.1 Flash (Free)' });
  assert.equal(zenFiltered.view.kpi.calls, 2);
  assert.equal(zenFiltered.view.kpi.totalTokens, 880);

  // 3. Linked filtering in scope=all resolves ALL raw AGY effort variants upstream and merges via mergeAgyProbeResults.
  requestedModels.length = 0;
  const neonFiltered = await collectHubTokenAnalytics({ ...baseOpts, scope: 'all', model: 'Gemini Neon' });
  assert.deepEqual([...new Set(requestedModels)].sort(), ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)']);
  assert.equal(neonFiltered.view.kpi.calls, 3);
  assert.equal(neonFiltered.view.kpi.totalTokens, 600);
  assert.equal(findRow(neonFiltered, 'agy', 'agy', 'Gemini Neon')?.totalTokens, 600);

  requestedModels.length = 0;
  const orchFiltered = await collectHubTokenAnalytics({ ...baseOpts, scope: 'all', model: 'Orchestrator (Neon)' });
  assert.deepEqual([...new Set(requestedModels)], ['Orchestrator (Neon · High)']);
  assert.equal(orchFiltered.view.kpi.calls, 1);
  assert.equal(orchFiltered.view.kpi.totalTokens, 100);
  assert.equal(findRow(orchFiltered, 'agy', 'agy', 'Orchestrator (Neon)')?.totalTokens, 100);

  // 4. Single-platform scopes keep effort split (peer symmetry with third-party Antigravity).
  const gptSingle = await collectHubTokenAnalytics({ ...baseOpts, codexDir, scope: 'gpt' });
  const gptNames = gptSingle.view.models.map((m) => m.model).sort();
  assert.deepEqual(gptNames, ['GPT-6.3 Astra (High)', 'GPT-6.3 Astra (Low)', 'GPT-6.3 Astra (Medium)']);

  const opcSingle = await collectHubTokenAnalytics({ ...baseOpts, codexDir, scope: 'opc' });
  const opcNames = opcSingle.view.models.map((m) => m.model);
  assert.equal(opcNames.length, 4);
  for (const expected of [
    'DeepSeek V4.1 Flash',
    'DeepSeek V4.1 Flash (High)',
    'DeepSeek V4.1 Flash (Free)',
    'DeepSeek V4.1 Flash (Free · High)',
  ]) {
    assert.ok(opcNames.includes(expected), `scope=opc must keep effort-split row ${expected}: ${JSON.stringify(opcNames)}`);
  }
  assert.equal(findRow(opcSingle, 'opc', 'opc-go', 'DeepSeek V4.1 Flash (High)')?.totalTokens, 1120);
  assert.equal(findRow(opcSingle, 'opc', 'opc-zen', 'DeepSeek V4.1 Flash (Free · High)')?.totalTokens, 660);
});

test('AGY merge dedupes unfiltered pools when queried effort variants return empty models', async (t) => {
  const root = makeTempDir(t);
  const calls = [];
  const catalogPayload = {
    kpi: { totalTokens: 0, calls: 0 },
    models: [
      { model: 'Gemini 4 Neon (High)', pool: 'Claude', totalTokens: 0, calls: 0 },
      { model: 'Gemini 4 Neon (Low)', pool: 'Claude', totalTokens: 0, calls: 0 },
    ],
  };
  const sharedPools = [
    { pool: 'Claude', weighted: 500, totalTokens: 200, billable: 100, calls: 3, costUsd: 0.1 },
  ];
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const u = new URL(apiPath, 'http://test');
      const range = u.searchParams.get('range');
      const model = u.searchParams.get('model') || '';
      calls.push({ range, model });
      if (!model) return { status: 200, body: JSON.stringify(catalogPayload) };
      return {
        status: 200,
        body: JSON.stringify({
          kpi: { totalTokens: 100, billableTokens: 50, calls: 1, costUsd: 0.05 },
          heatmap: [{ date: TODAY_KEY, total: 100, billable: 50, calls: 1, costUsd: 0.05 }],
          pools: sharedPools,
          models: [],
        }),
      };
    },
  };

  const result = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    model: 'Gemini 4 Neon',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  });

  assert.equal(calls.filter((c) => c.model).length, 2, 'both effort aliases must be queried');
  const claudeRows = result.view.pools.filter((p) => p.pool === 'AGY · Claude');
  assert.equal(claudeRows.length, 1);
  assert.equal(claudeRows[0].calls, 3, 'unfiltered Claude pool must be counted once, not doubled');
  assert.equal(claudeRows[0].totalTokens, 200);
});

test('platform/tier scoped model filter isolates OpenCode Go vs Zen with identical model names and skips AGY', async (t) => {
  const root = makeTempDir(t);
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT
      );
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run(
      'scoped-opc',
      'C:\\repo\\scoped',
      'Scoped OPC',
    );
    const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const addMsg = (id, minutes, data) =>
      ins.run(
        id,
        'scoped-opc',
        'assistant',
        Date.parse('2026-12-15T02:00:00.000Z') + minutes * 60_000,
        JSON.stringify(data),
      );
    addMsg('go-high', 0, {
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'high' },
      tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    addMsg('go-low', 1, {
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'low' },
      tokens: { input: 400, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    addMsg('zen-high', 2, {
      model: { providerID: 'opencode', id: 'deepseek-v4.1-flash', variant: 'high' },
      tokens: { input: 600, output: 60, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    addMsg('zen-low', 3, {
      model: { providerID: 'opencode', id: 'deepseek-v4.1-flash', variant: 'low' },
      tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    });
  } finally {
    db.close();
  }

  let agyCalls = 0;
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async () => {
      agyCalls += 1;
      return {
        status: 200,
        body: JSON.stringify({ kpi: { totalTokens: 9999, calls: 9 }, heatmap: [], models: [] }),
      };
    },
  };
  const baseOpts = {
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: dbPath,
    embedManager,
    scope: 'all',
    range: '30d',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  };

  const all = await collectHubTokenAnalytics(baseOpts);
  const opcRows = all.view.models.filter(
    (m) => m.platform === 'opc' && m.model === 'DeepSeek V4.1 Flash',
  );
  assert.equal(opcRows.length, 2, 'Go and Zen must stay as two separate rows with the same model name');
  assert.deepEqual(opcRows.map((r) => r.tier).sort(), ['opc-go', 'opc-zen']);
  assert.equal(opcRows.find((r) => r.tier === 'opc-go')?.totalTokens, 1540);
  assert.equal(opcRows.find((r) => r.tier === 'opc-zen')?.totalTokens, 880);

  agyCalls = 0;
  const filtered = await collectHubTokenAnalytics({
    ...baseOpts,
    model: 'DeepSeek V4.1 Flash',
    modelPlatform: 'opc',
    modelTier: 'opc-go',
  });
  assert.equal(agyCalls, 0, 'AGY probe must be skipped for a non-AGY platform model filter');
  assert.equal(filtered.view.filters.modelPlatform, 'opc');
  assert.equal(filtered.view.filters.modelTier, 'opc-go');
  assert.equal(filtered.view.kpi.calls, 2);
  assert.equal(filtered.view.kpi.totalTokens, 1540);
  assert.equal(filtered.view.heatmap.days.find((d) => d.date === TODAY_KEY)?.calls, 2);
  assert.equal(filtered.view.heatmap.days.find((d) => d.date === TODAY_KEY)?.totalTokens, 1540);
});

test('AGY Orchestrator Hydrogen Extra High merges with High into one row and matches effort-less filter', async (t) => {
  const root = makeTempDir(t);
  const variants = {
    'Orchestrator (Hydrogen · High)': { weighted: 1000, total: 500, calls: 2, costUsd: 0.1 },
    'Orchestrator (Hydrogen · Extra High)': { weighted: 3000, total: 1500, calls: 4, costUsd: 0.3 },
  };
  const requested = [];
  const buildPayload = (modelFilter) => {
    const entries = modelFilter
      ? Object.hasOwn(variants, modelFilter)
        ? [[modelFilter, variants[modelFilter]]]
        : []
      : Object.entries(variants);
    if (entries.length === 0) return null;
    const sums = entries.reduce(
      (acc, [, v]) => ({
        total: acc.total + v.total,
        weighted: acc.weighted + v.weighted,
        calls: acc.calls + v.calls,
        costUsd: acc.costUsd + v.costUsd,
      }),
      { total: 0, weighted: 0, calls: 0, costUsd: 0 },
    );
    return {
      kpi: {
        totalTokens: sums.total,
        inputTokens: sums.total,
        billableTokens: sums.total,
        weighted: sums.weighted,
        calls: sums.calls,
        costUsd: sums.costUsd,
        conversations: entries.length,
        activeDays: 1,
      },
      heatmap: [{
        date: TODAY_KEY,
        weighted: sums.weighted,
        total: sums.total,
        billable: sums.total,
        calls: sums.calls,
        costUsd: sums.costUsd,
      }],
      models: entries.map(([m, v]) => ({
        model: m,
        pool: 'Gemini',
        weighted: v.weighted,
        totalTokens: v.total,
        billable: v.total,
        input: v.total,
        output: 0,
        calls: v.calls,
        costUsd: v.costUsd,
      })),
    };
  };
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const u = new URL(apiPath, 'http://test');
      const model = u.searchParams.get('model') || '';
      if (model) requested.push(model);
      const payload = buildPayload(model);
      if (!payload) return { status: 404, body: '{}' };
      return { status: 200, body: JSON.stringify(payload) };
    },
  };
  const baseOpts = {
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  };

  const merged = await collectHubTokenAnalytics(baseOpts);
  const orchRows = merged.view.models.filter(
    (m) => m.platform === 'agy' && m.model === 'Orchestrator (Hydrogen)',
  );
  assert.equal(orchRows.length, 1);
  assert.equal(orchRows[0].totalTokens, 2000);
  assert.equal(orchRows[0].calls, 6);
  assert.equal(merged.view.models.some((m) => m.model.includes('Extra High')), false);

  requested.length = 0;
  const filtered = await collectHubTokenAnalytics({
    ...baseOpts,
    model: 'Orchestrator (Hydrogen)',
  });
  assert.deepEqual(
    [...new Set(requested)].sort(),
    ['Orchestrator (Hydrogen · Extra High)', 'Orchestrator (Hydrogen · High)'],
  );
  assert.equal(filtered.view.kpi.totalTokens, 2000);
  assert.equal(filtered.view.kpi.calls, 6);
  const row = filtered.view.models.find(
    (m) => m.platform === 'agy' && m.model === 'Orchestrator (Hydrogen)',
  );
  assert.equal(row?.totalTokens, 2000);
});

test('AGY 26-week heatmap alias discovery seeds full range=all catalog for merged effort-less model filters', async (t) => {
  const root = makeTempDir(t);
  const oldKey = toGmt8DateKey(NOW - 60 * DAY);
  const calls = [];
  const catalogPayload = {
    kpi: { totalTokens: 0, calls: 0 },
    models: [
      { model: 'Gemini 4 Neon (High)', pool: 'Gemini', totalTokens: 0, calls: 0 },
      { model: 'Gemini 4 Neon (Low)', pool: 'Gemini', totalTokens: 0, calls: 0 },
    ],
  };
  const sharedPools = [
    { pool: 'Gemini', weighted: 4000, totalTokens: 600, billable: 300, calls: 3, costUsd: 0.06 },
  ];
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const u = new URL(apiPath, 'http://test');
      const range = u.searchParams.get('range');
      const model = u.searchParams.get('model') || '';
      calls.push({ range, model });
      if (!model) return { status: 200, body: JSON.stringify(catalogPayload) };
      if (model === 'Gemini 4 Neon (High)') {
        return {
          status: 200,
          body: JSON.stringify({
            kpi: { totalTokens: 400, billableTokens: 200, calls: 2, costUsd: 0.04 },
            heatmap: [{ date: TODAY_KEY, total: 400, billable: 200, calls: 2, costUsd: 0.04 }],
            pools: sharedPools,
            models: [{
              model: 'Gemini 4 Neon (High)',
              pool: 'Gemini',
              weighted: 1000,
              totalTokens: 400,
              billable: 200,
              calls: 2,
              costUsd: 0.04,
            }],
          }),
        };
      }
      if (model === 'Gemini 4 Neon (Low)') {
        return {
          status: 200,
          body: JSON.stringify({
            kpi: { totalTokens: 200, billableTokens: 100, calls: 1, costUsd: 0.02 },
            heatmap: [{ date: oldKey, total: 200, billable: 100, calls: 1, costUsd: 0.02 }],
            pools: sharedPools,
            models: [{
              model: 'Gemini 4 Neon (Low)',
              pool: 'Gemini',
              weighted: 3000,
              totalTokens: 200,
              billable: 100,
              calls: 1,
              costUsd: 0.02,
            }],
          }),
        };
      }
      return { status: 404, body: '{}' };
    },
  };

  const result = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    model: 'Gemini 4 Neon',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  });

  assert.equal(calls.filter((c) => c.range === 'all' && !c.model).length, 1, 'must seed full range=all catalog once');
  assert.deepEqual(
    [...new Set(calls.filter((c) => c.model).map((c) => c.model))].sort(),
    ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)'],
  );
  const oldDay = result.view.heatmap.days.find((d) => d.date === oldKey);
  assert.ok(oldDay, `expected heatmap day ${oldKey}`);
  assert.equal(oldDay.calls, 1);
  assert.equal(oldDay.totalTokens, 200);
});

test('AGY merged aliases re-attach parentId subagents and pick highest-token topModel across responses', async (t) => {
  const root = makeTempDir(t);
  const requests = [];
  const projectPath = 'C:\\work\\agy-merge';
  const catalogPayload = {
    kpi: { totalTokens: 0, calls: 0 },
    models: [
      { model: 'Gemini 4 Neon (High)', pool: 'Gemini', totalTokens: 0, calls: 0 },
      { model: 'Gemini 4 Neon (Low)', pool: 'Gemini', totalTokens: 0, calls: 0 },
    ],
  };
  const highPayload = {
    kpi: { totalTokens: 200, billableTokens: 100, calls: 2, costUsd: 0.02, conversations: 2, activeDays: 1 },
    heatmap: [{ date: TODAY_KEY, total: 200, billable: 100, calls: 2, costUsd: 0.02 }],
    models: [{ model: 'Gemini 4 Neon (High)', pool: 'Gemini', weighted: 200, totalTokens: 200, billable: 100, calls: 2, costUsd: 0.02 }],
    projects: [{ path: projectPath, conversations: 2, weighted: 200, totalTokens: 200, billable: 100, calls: 2, costUsd: 0.02 }],
    topConversations: [
      { id: 'parent-1', title: 'Parent', project: projectPath, projectKey: projectPath, topModel: 'Gemini 4 Neon (High)', weighted: 100, totalTokens: 100, billable: 50, calls: 1, costUsd: 0.01 },
      { id: 'top-conv', title: 'TopModel', project: projectPath, projectKey: projectPath, topModel: 'Gemini 4 Neon (High)', weighted: 100, totalTokens: 100, billable: 50, calls: 1, costUsd: 0.01 },
    ],
  };
  const lowPayload = {
    kpi: { totalTokens: 6000, billableTokens: 3000, calls: 7, costUsd: 0.6, conversations: 2, activeDays: 1 },
    heatmap: [{ date: TODAY_KEY, total: 6000, billable: 3000, calls: 7, costUsd: 0.6 }],
    models: [{ model: 'Gemini 4 Neon (Low)', pool: 'Gemini', weighted: 6000, totalTokens: 6000, billable: 3000, calls: 7, costUsd: 0.6 }],
    projects: [{ path: projectPath, conversations: 2, weighted: 6000, totalTokens: 6000, billable: 3000, calls: 7, costUsd: 0.6 }],
    topConversations: [
      { id: 'sub-1', parentId: 'parent-1', title: 'Subagent', project: projectPath, projectKey: projectPath, topModel: 'Gemini 4 Neon (Low)', weighted: 1000, totalTokens: 1000, billable: 500, calls: 2, costUsd: 0.1 },
      { id: 'top-conv', title: 'TopModel', project: projectPath, projectKey: projectPath, topModel: 'Gemini 4 Neon (Low)', weighted: 5000, totalTokens: 5000, billable: 2500, calls: 5, costUsd: 0.5 },
    ],
  };
  const embedManager = {
    getStatus: () => ({ token: { installed: true } }),
    proxyApi: async (_target, apiPath) => {
      const u = new URL(apiPath, 'http://test');
      const model = u.searchParams.get('model') || '';
      requests.push(model);
      if (!model) return { status: 200, body: JSON.stringify(catalogPayload) };
      if (model === 'Gemini 4 Neon (High)') return { status: 200, body: JSON.stringify(highPayload) };
      if (model === 'Gemini 4 Neon (Low)') return { status: 200, body: JSON.stringify(lowPayload) };
      return { status: 404, body: '{}' };
    },
  };

  const result = await collectHubTokenAnalytics({
    codexDir: path.join(root, 'empty-codex'),
    dataDir: path.join(root, 'data'),
    openCodeDbPath: path.join(root, 'missing.db'),
    embedManager,
    scope: 'all',
    range: '30d',
    model: 'Gemini 4 Neon',
    nowMs: NOW,
    execImpl: () => '{"models":[]}',
  });

  const agyConvs = result.view.topConversations.filter((c) => c.platform === 'agy');
  assert.equal(agyConvs.length, 2, 'orphaned subagent must attach under its parent instead of staying a root');
  const parent = agyConvs.find((c) => c.id === 'parent-1');
  assert.ok(parent, 'parent conversation missing');
  assert.equal(parent.subagents.length, 1);
  assert.equal(parent.subagents[0].id, 'sub-1');
  const topConv = agyConvs.find((c) => c.id === 'top-conv');
  assert.ok(topConv, 'top-conv missing');
  assert.match(topConv.topModel, /\(Low\)$/);
});
