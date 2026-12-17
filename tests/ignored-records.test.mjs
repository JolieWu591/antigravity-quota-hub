import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createIgnoredRecordStore, sanitizeRecordId } from '../sidecar/lib/ignored-records.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-ignored-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

test('missing file returns empty records without creating files', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'nested', 'ignored-records.json');
  const store = createIgnoredRecordStore(filePath);
  assert.deepEqual(store.list(), []);
  assert.equal(store.getSet().size, 0);
  assert.equal(store.has('missing'), false);
  assert.equal(fs.existsSync(filePath), false);
});

test('ignore / list / getSet / has / restore persist atomically with required schema', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'ignored-records.json');
  const store = createIgnoredRecordStore(filePath);

  const added = store.ignore({
    id: '  rec-1  ',
    model: 'gpt-6.3-astra',
    platform: 'GPT',
    note: 'test noise',
  });
  assert.equal(added.id, 'rec-1');
  assert.equal(added.model, 'gpt-6.3-astra');
  assert.equal(added.platform, 'GPT');
  assert.equal(added.note, 'test noise');
  assert.ok(Number.isFinite(Date.parse(added.ignoredAt)));

  assert.ok(fs.existsSync(filePath));
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.records.length, 1);
  assert.equal(raw.records[0].id, 'rec-1');
  assert.ok(Number.isFinite(Date.parse(raw.updatedAt)));

  // No leftover tmp files after atomic rename.
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );

  assert.equal(store.has('rec-1'), true);
  assert.equal(store.has('missing'), false);
  assert.deepEqual([...store.getSet()], ['rec-1']);
  assert.equal(store.list().length, 1);

  // Re-ignoring the same id updates in place instead of duplicating.
  store.ignore({ id: 'rec-1', model: 'gpt-6.2-sol', platform: 'OPC · Zen', note: 'updated' });
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].model, 'gpt-6.2-sol');
  assert.equal(store.list()[0].note, 'updated');

  // Persisted across fresh store instances.
  const store2 = createIgnoredRecordStore(filePath);
  assert.equal(store2.has('rec-1'), true);
  assert.deepEqual([...store2.getSet()], ['rec-1']);

  const restored = store2.restore('rec-1');
  assert.equal(restored.id, 'rec-1');
  assert.equal(store2.has('rec-1'), false);
  assert.deepEqual(store2.list(), []);
  assert.equal(store2.restore('rec-1'), null);
  const afterRestore = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(afterRestore.records, []);
});

test('sanitizeRecordId and ignore reject invalid ids and strip control chars in metadata', (t) => {
  const dir = makeTempDir(t);
  const store = createIgnoredRecordStore(path.join(dir, 'ignored-records.json'));

  assert.equal(sanitizeRecordId('  abc  '), 'abc');
  assert.equal(sanitizeRecordId('a'.repeat(128)).length, 128);

  for (const bad of ['', '   ', 'a'.repeat(129), 'bad\nid', 'bad\u0000id', 123, null, undefined]) {
    assert.throws(() => sanitizeRecordId(bad), (err) => err.statusCode === 400);
    assert.throws(() => store.ignore({ id: bad }), (err) => err.statusCode === 400);
  }
  assert.equal(store.has('bad\nid'), false);
  assert.throws(() => store.restore(''), (err) => err.statusCode === 400);

  const rec = store.ignore({
    id: 'clean-id',
    model: 'gpt\u0000-6',
    platform: 'GP\tT',
    note: 'hello\nworld',
  });
  assert.equal(rec.model, 'gpt-6');
  assert.equal(rec.platform, 'GPT');
  assert.equal(rec.note, 'helloworld');
});

test('corrupt or partially invalid persisted files degrade safely', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'ignored-records.json');
  fs.writeFileSync(filePath, '{ not valid json', 'utf8');
  const store = createIgnoredRecordStore(filePath);
  assert.deepEqual(store.list(), []);

  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      records: [
        { id: 'valid-1', model: 'm', platform: 'p', note: 'n', ignoredAt: new Date().toISOString() },
        { id: '', model: 'bad' },
        { id: 'x'.repeat(200) },
        { id: 'valid-1', model: 'duplicate' },
      ],
    }),
    'utf8',
  );
  const records = store.list();
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'valid-1');
  assert.equal(records[0].model, 'm');
});

test('mutations never clobber corrupt or unreadable ignored-records files', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'ignored-records.json');

  const corruptRaw = '{ not valid json';
  fs.writeFileSync(filePath, corruptRaw, 'utf8');
  const store = createIgnoredRecordStore(filePath);
  assert.deepEqual(store.list(), [], 'reads still degrade gracefully');
  assert.throws(
    () => store.ignore({ id: 'new-record', model: 'm' }),
    (err) => err.statusCode === 500 && err.code === 'ignored_records_corrupt',
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), corruptRaw, 'corrupt file must not be overwritten by ignore()');
  assert.throws(
    () => store.restore('existing-record'),
    (err) => err.statusCode === 500 && err.code === 'ignored_records_corrupt',
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), corruptRaw, 'corrupt file must not be overwritten by restore()');

  const invalidSchema = JSON.stringify({ version: 1, records: 'not-an-array' });
  fs.writeFileSync(filePath, invalidSchema, 'utf8');
  assert.throws(
    () => store.ignore({ id: 'another-record' }),
    (err) => err.statusCode === 500 && err.code === 'ignored_records_corrupt',
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), invalidSchema, 'invalid schema must not be overwritten');
});
