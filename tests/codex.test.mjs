import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  maskAccountEmail,
  probeCodex,
  probeCodexWithRaw,
  readCodexAccountEmailMask,
} from '../sidecar/lib/codex.mjs';

const NOW = Date.parse('2026-05-01T12:00:00.000Z');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-codex-'));

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.synthetic-signature`;
}

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/**
 * @param {string} name
 */
function makeSessionsDir(name) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  return dir;
}

/**
 * @param {string} file
 * @param {Array<Record<string, unknown>>} records
 */
function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

/**
 * @param {{ used5h?: number, used7d?: number, resetsAt?: number, timestamp?: string, plan?: string }} [options]
 */
function rateLimitRecord({
  used5h = 20,
  used7d = 40,
  resetsAt = NOW / 1000 + 3600,
  timestamp = new Date(NOW).toISOString(),
  plan = 'plus',
} = {}) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      plan_type: plan,
      rate_limits: {
        primary: { used_percent: used5h, window_minutes: 300, resets_at: resetsAt },
        secondary: { used_percent: used7d, window_minutes: 10080, resets_at: resetsAt },
      },
      credits: { balance: 12.5 },
      rate_limit_reached: false,
    },
  };
}

test('reads latest rate-limit snapshot and maps windows', () => {
  const base = makeSessionsDir('basic');
  writeJsonl(path.join(base, 'sessions', 'one.jsonl'), [
    { timestamp: 'unused', type: 'meta' },
    rateLimitRecord(),
  ]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.planType, 'plus');
  assert.equal(result.rem5h, 80);
  assert.equal(result.rem7d, 60);
  assert.equal(result.reset5hAt, new Date((NOW / 1000 + 3600) * 1000).toISOString());
  assert.equal(result.reset7dAt, new Date((NOW / 1000 + 3600) * 1000).toISOString());
  assert.equal(result.creditsBalance, 12.5);
  assert.equal(result.rateLimitReached, false);
  assert.equal(result.observedAt, new Date(NOW).toISOString());
  assert.equal(result.staleMin, 0);
});

test('treats windows with resets_at in the past as fully reset', () => {
  const base = makeSessionsDir('expired');
  writeJsonl(path.join(base, 'sessions', 'expired.jsonl'), [
    rateLimitRecord({ used5h: 90, used7d: 80, resetsAt: NOW / 1000 - 1 }),
  ]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 100);
  assert.equal(result.rem7d, 100);
  assert.equal(result.reset5hAt, null);
  assert.equal(result.reset7dAt, null);
});

test('treats a zero resets_at value as an expired reset', () => {
  const base = makeSessionsDir('zero-reset');
  writeJsonl(path.join(base, 'sessions', 'zero.jsonl'), [
    rateLimitRecord({ used5h: 90, used7d: 90, resetsAt: 0 }),
  ]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 100);
  assert.equal(result.rem7d, 100);
  assert.equal(result.reset5hAt, null);
});

test('uses the newest session file and the last matching line', () => {
  const base = makeSessionsDir('newest');
  const older = path.join(base, 'sessions', 'older.jsonl');
  const newer = path.join(base, 'sessions', 'newer.jsonl');

  writeJsonl(older, [rateLimitRecord({ used5h: 20 })]);
  writeJsonl(newer, [rateLimitRecord({ used5h: 50 })]);

  fs.utimesSync(older, new Date(NOW - 60_000), new Date(NOW - 60_000));
  fs.utimesSync(newer, new Date(NOW - 1_000), new Date(NOW - 1_000));

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.rem5h, 50);
});

test('prefers the last rate-limit line inside a file', () => {
  const base = makeSessionsDir('last-line');
  writeJsonl(path.join(base, 'sessions', 'multi.jsonl'), [
    rateLimitRecord({ used5h: 5 }),
    rateLimitRecord({ used5h: 70 }),
  ]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.rem5h, 30);
});

test('reads only the file tail instead of the whole session log', () => {
  const base = makeSessionsDir('tail');
  const file = path.join(base, 'sessions', 'large.jsonl');
  const filler = Array.from({ length: 3000 }, (_, index) => ({
    timestamp: new Date(NOW).toISOString(),
    type: 'filler',
    payload: { index, text: 'x'.repeat(120) },
  }));

  writeJsonl(file, [rateLimitRecord({ used5h: 5 }), ...filler, rateLimitRecord({ used5h: 10 })]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 90);
});

test('finds sessions nested up to four directory levels deep', () => {
  const base = makeSessionsDir('depth');
  const nested = path.join(base, 'sessions', 'a', 'b', 'c', 'd');
  writeJsonl(path.join(nested, 'deep.jsonl'), [rateLimitRecord({ used5h: 25 })]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 75);
});

test('returns no_rate_limits when nothing usable exists', () => {
  const base = makeSessionsDir('empty');
  writeJsonl(path.join(base, 'sessions', 'noise.jsonl'), [
    { timestamp: new Date(NOW).toISOString(), type: 'meta', payload: { type: 'other' } },
  ]);

  assert.deepEqual(probeCodex({ codexDir: base, nowMs: NOW }), {
    ok: false,
    error: 'no_rate_limits',
  });
  assert.deepEqual(probeCodex({ codexDir: path.join(ROOT, 'missing'), nowMs: NOW }), {
    ok: false,
    error: 'no_rate_limits',
  });
});

test('honors the eight newest session-file limit', () => {
  const base = makeSessionsDir('limit');

  for (let index = 0; index < 8; index += 1) {
    const file = path.join(base, 'sessions', `noise-${index}.jsonl`);
    writeJsonl(file, [
      { timestamp: new Date(NOW).toISOString(), type: 'meta', payload: { index } },
    ]);
    fs.utimesSync(file, new Date(NOW - 1000 + index * 10), new Date(NOW - 1000 + index * 10));
  }

  const target = path.join(base, 'sessions', 'target.jsonl');
  writeJsonl(target, [rateLimitRecord({ used5h: 10 })]);
  fs.utimesSync(target, new Date(NOW - 10_000), new Date(NOW - 10_000));

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_rate_limits');
});

test('prefers newer observedAt across recent files even when an older snapshot file has newer mtime', () => {
  const base = makeSessionsDir('observed-order');
  const newerObsFile = path.join(base, 'sessions', 'a-newer-obs.jsonl');
  const olderObsFile = path.join(base, 'sessions', 'b-older-obs.jsonl');

  writeJsonl(newerObsFile, [
    rateLimitRecord({ used5h: 35, timestamp: new Date(NOW - 10_000).toISOString() }),
  ]);
  writeJsonl(olderObsFile, [
    rateLimitRecord({ used5h: 85, timestamp: new Date(NOW - 120_000).toISOString() }),
  ]);

  fs.utimesSync(newerObsFile, new Date(NOW - 5_000), new Date(NOW - 5_000));
  fs.utimesSync(olderObsFile, new Date(NOW - 1_000), new Date(NOW - 1_000));

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 65);
});

test('returns rem: null when used_percent is missing instead of defaulting to 100%', () => {
  const base = makeSessionsDir('missing-used');
  writeJsonl(path.join(base, 'sessions', 'missing-used.jsonl'), [
    {
      timestamp: new Date(NOW).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { window_minutes: 300, resets_at: NOW / 1000 + 3600 },
          secondary: { used_percent: 25, window_minutes: 10080, resets_at: NOW / 1000 + 7200 },
        },
      },
    },
  ]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, null);
  assert.equal(result.rem7d, 75);
});

test('handles out-of-range finite resets_at without throwing RangeError', () => {
  const base = makeSessionsDir('oob-resets');
  writeJsonl(path.join(base, 'sessions', 'oob.jsonl'), [
    rateLimitRecord({ used5h: 20, resetsAt: 1e16 }),
  ]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 80);
  assert.equal(result.reset5hAt, null);
  assert.equal(result.reset7dAt, null);
});

test('clears stale rateLimitReached once all present windows have expired', () => {
  const base = makeSessionsDir('stale-limit-flag');
  const rec = rateLimitRecord({ used5h: 100, used7d: 50, resetsAt: NOW / 1000 - 10 });
  rec.payload.rate_limit_reached = true;
  writeJsonl(path.join(base, 'sessions', 'stale-flag.jsonl'), [rec]);

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 100);
  assert.equal(result.rem7d, 100);
  assert.equal(result.rateLimitReached, false);
});

test('readTailLines preserves record when 256 KiB tail boundary lands exactly at line start', () => {
  const base = makeSessionsDir('tail-boundary');
  const file = path.join(base, 'sessions', 'boundary.jsonl');
  const TAIL_BYTES = 256 * 1024;
  const targetLine = JSON.stringify(rateLimitRecord({ used5h: 42 })) + '\n';
  const tailLen = Buffer.byteLength(targetLine, 'utf8');
  const fillerRecord = JSON.stringify({ type: 'filler', p: 'f'.repeat(100) }) + '\n';
  const fillerUnit = Buffer.byteLength(fillerRecord, 'utf8');
  const remaining = TAIL_BYTES - tailLen;
  const count = Math.floor(remaining / fillerUnit);
  const lastPadLen = remaining - count * fillerUnit;
  const lastFiller = '{"p":"' + 'g'.repeat(Math.max(0, lastPadLen - 9)) + '"}\n';
  const diff = TAIL_BYTES - (tailLen + count * fillerUnit + Buffer.byteLength(lastFiller, 'utf8'));
  const adjustedLastFiller = '{"p":"' + 'g'.repeat(Math.max(0, lastPadLen - 9 + diff)) + '"}\n';
  assert.equal(tailLen + count * fillerUnit + Buffer.byteLength(adjustedLastFiller, 'utf8'), TAIL_BYTES);
  fs.writeFileSync(file, '{"head":true}\n' + targetLine + fillerRecord.repeat(count) + adjustedLastFiller, 'utf8');

  const result = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, 58);
});

test('maskAccountEmail mirrors Antigravity mask format and rejects malformed emails', () => {
  assert.equal(maskAccountEmail('jolie.student@gmail.com'), 'jo***@gmail.com');
  assert.equal(maskAccountEmail('  john@gmail.com  '), 'jo***@gmail.com');
  assert.equal(maskAccountEmail('abc@example.com'), 'ab***@example.com');
  assert.equal(maskAccountEmail('ab@example.com'), 'a***@example.com');
  assert.equal(maskAccountEmail('a@example.com'), 'a***@example.com');
  assert.equal(maskAccountEmail('a𠮷b@example.com'), 'a𠮷***@example.com');

  for (const bad of [
    '',
    '   ',
    'no-at-sign',
    'a@b',
    '@gmail.com',
    'john@',
    'a@@b.com',
    'a@b@c.com',
    'john doe@gmail.com',
    'john@gmail .com',
    'john@ gmail.com',
    'john@example.com/extra',
    'john@..',
    'john@.example.com',
    'john@example.com.',
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(maskAccountEmail(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('readCodexAccountEmailMask decodes local JWT email read-only and never exposes raw auth fields', () => {
  const base = makeSessionsDir('auth-mask');
  const rawEmail = 'jolie.student@gmail.com';
  const idToken = makeJwt({ email: rawEmail, sub: 'user-123' });
  const accessToken = 'synthetic-access-token-value';
  const refreshToken = 'synthetic-refresh-token-value';
  fs.writeFileSync(
    path.join(base, 'auth.json'),
    JSON.stringify({
      tokens: {
        id_token: idToken,
        access_token: accessToken,
        refresh_token: refreshToken,
      },
    }),
    'utf8',
  );

  assert.equal(readCodexAccountEmailMask(base), 'jo***@gmail.com');
  assert.equal(readCodexAccountEmailMask(path.join(ROOT, 'missing-auth-dir')), null);

  writeJsonl(path.join(base, 'sessions', 'session.jsonl'), [rateLimitRecord()]);
  const snapshot = probeCodex({ codexDir: base, nowMs: NOW });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.accountEmailMask, 'jo***@gmail.com');
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(rawEmail), false);
  assert.equal(serialized.includes(idToken), false);
  assert.equal(serialized.includes(accessToken), false);
  assert.equal(serialized.includes(refreshToken), false);

  const withRaw = probeCodexWithRaw({ codexDir: base, nowMs: NOW });
  assert.equal(withRaw.snapshot.accountEmailMask, 'jo***@gmail.com');
  const withRawSerialized = JSON.stringify(withRaw);
  assert.equal(withRawSerialized.includes(rawEmail), false);
  assert.equal(withRawSerialized.includes(idToken), false);
  assert.equal(withRawSerialized.includes(accessToken), false);
  assert.equal(withRawSerialized.includes(refreshToken), false);
});

test('readCodexAccountEmailMask gracefully returns null for missing or malformed auth.json', () => {
  const missing = makeSessionsDir('auth-missing');
  assert.equal(readCodexAccountEmailMask(missing), null);

  const base = makeSessionsDir('auth-corrupt');
  const authPath = path.join(base, 'auth.json');
  const badPayload = Buffer.from('not json').toString('utf8');
  const malformedContents = [
    '{not json',
    '{}',
    JSON.stringify({ tokens: {} }),
    JSON.stringify({ tokens: { id_token: 123 } }),
    JSON.stringify({ tokens: { id_token: 'not-a-jwt' } }),
    JSON.stringify({ tokens: { id_token: 'a.b' } }),
    JSON.stringify({ tokens: { id_token: `.${Buffer.from(JSON.stringify({ email: 'a@example.com' })).toString('base64url')}.` } }),
    JSON.stringify({ tokens: { id_token: `a.${Buffer.from(badPayload).toString('base64url')}.c` } }),
    JSON.stringify({ tokens: { id_token: makeJwt({ sub: 'no-email' }) } }),
    JSON.stringify({ tokens: { id_token: makeJwt({ email: 'invalid-email' }) } }),
    JSON.stringify({ tokens: { id_token: makeJwt({ email: 'a@@b.com' }) } }),
  ];
  for (const content of malformedContents) {
    fs.writeFileSync(authPath, content, 'utf8');
    assert.equal(readCodexAccountEmailMask(base), null, `expected null for auth.json=${content}`);
  }
  assert.deepEqual(probeCodex({ codexDir: base, nowMs: NOW }), {
    ok: false,
    error: 'no_rate_limits',
  });
});

test('probeCodex includes masked account email when no rate limits are found', () => {
  const base = makeSessionsDir('auth-no-limits');
  fs.writeFileSync(
    path.join(base, 'auth.json'),
    JSON.stringify({ tokens: { id_token: makeJwt({ email: 'jolie@gmail.com' }) } }),
    'utf8',
  );

  assert.deepEqual(probeCodex({ codexDir: base, nowMs: NOW }), {
    ok: false,
    error: 'no_rate_limits',
    accountEmailMask: 'jo***@gmail.com',
  });
});
