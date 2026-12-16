import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createResetCardStore, decorateCards } from '../sidecar/lib/reset-cards.mjs';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 3600 * 1000;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'eqb-reset-cards-'));

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let sequence = 0;

function freshStore() {
  sequence += 1;
  const filePath = path.join(ROOT, `store-${sequence}`, 'reset-cards.json');
  return { store: createResetCardStore(filePath), filePath };
}

function iso(ms) {
  return new Date(ms).toISOString();
}

test('list returns an empty array when the file is missing', () => {
  const { store } = freshStore();
  assert.deepEqual(store.list(), []);
});

test('seedIfMissing writes versioned data once and creates parent directories', () => {
  const { store, filePath } = freshStore();
  const seed = [
    {
      id: 'seed-1',
      provider: 'gpt',
      type: 'full_reset',
      label: 'Seed card',
      expiresAt: iso(NOW + 72 * HOUR),
      status: 'active',
      note: '',
      createdAt: iso(NOW),
      usedAt: null,
    },
  ];

  const written = store.seedIfMissing(seed);
  assert.equal(written.length, 1);
  assert.equal(store.list().length, 1);

  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.cards.length, 1);
  assert.equal(onDisk.cards[0].id, 'seed-1');

  store.seedIfMissing([]);
  assert.equal(store.list().length, 1);
  assert.equal(fs.existsSync(`${filePath}.tmp`), false);
});

test('add validates input, generates an id, and persists atomically', () => {
  const { store, filePath } = freshStore();

  const card = store.add({
    type: 'full_reset',
    label: '  Free reset  ',
    expiresAt: iso(NOW + 48 * HOUR),
    note: 'from support',
  });

  assert.match(card.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(card.provider, 'gpt');
  assert.equal(card.type, 'full_reset');
  assert.equal(card.label, 'Free reset');
  assert.equal(card.expiresAt, iso(NOW + 48 * HOUR));
  assert.equal(card.status, 'active');
  assert.equal(card.note, 'from support');
  assert.equal(card.usedAt, null);
  assert.ok(Number.isFinite(Date.parse(card.createdAt)));

  assert.equal(store.list().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).cards[0].id, card.id);
  assert.equal(fs.existsSync(`${filePath}.tmp`), false);
});

test('add defaults unknown types to custom', () => {
  const { store } = freshStore();
  const card = store.add({ type: 'mystery', label: 'Mystery', expiresAt: iso(NOW + HOUR) });
  assert.equal(card.type, 'custom');
  assert.equal(card.note, '');
});

test('add rejects empty labels and invalid expiry strings with 400', () => {
  const { store } = freshStore();

  assert.throws(
    () => store.add({ label: '   ', expiresAt: iso(NOW + HOUR) }),
    (error) => error.statusCode === 400 && error.message === 'label_required',
  );
  assert.throws(
    () => store.add({ label: 'Card', expiresAt: 'not-a-date' }),
    (error) => error.statusCode === 400 && error.message === 'invalid_expires_at',
  );
  assert.throws(
    () => store.add({ label: 'Card' }),
    (error) => error.statusCode === 400 && error.message === 'invalid_expires_at',
  );
  assert.equal(store.list().length, 0);
});

test('update edits fields and maintains usedAt for status transitions', () => {
  const { store } = freshStore();
  const card = store.add({ label: 'Original', expiresAt: iso(NOW + 24 * HOUR) });

  const used = store.update(card.id, {
    status: 'used',
    label: 'Used card',
    expiresAt: iso(NOW + 96 * HOUR),
    note: 'consumed',
  });

  assert.equal(used.status, 'used');
  assert.equal(used.label, 'Used card');
  assert.equal(used.expiresAt, iso(NOW + 96 * HOUR));
  assert.equal(used.note, 'consumed');
  assert.ok(Number.isFinite(Date.parse(used.usedAt)));

  const active = store.update(card.id, { status: 'active' });
  assert.equal(active.status, 'active');
  assert.equal(active.usedAt, null);
  assert.equal(store.list()[0].label, 'Used card');
});

test('update rejects invalid patches and unknown ids', () => {
  const { store } = freshStore();
  const card = store.add({ label: 'Card', expiresAt: iso(NOW + HOUR) });

  assert.throws(
    () => store.update(card.id, { status: 'archived' }),
    (error) => error.statusCode === 400 && error.message === 'invalid_status',
  );
  assert.throws(
    () => store.update(card.id, { label: '  ' }),
    (error) => error.statusCode === 400 && error.message === 'label_required',
  );
  assert.throws(
    () => store.update(card.id, { expiresAt: 'nope' }),
    (error) => error.statusCode === 400 && error.message === 'invalid_expires_at',
  );
  assert.throws(
    () => store.update(card.id, { note: 42 }),
    (error) => error.statusCode === 400 && error.message === 'invalid_note',
  );
  assert.throws(
    () => store.update('missing-id', { status: 'used' }),
    (error) => error.statusCode === 404 && error.message === 'card_not_found',
  );
});

test('remove deletes the card and reports unknown ids as 404', () => {
  const { store } = freshStore();
  const first = store.add({ label: 'First', expiresAt: iso(NOW + HOUR) });
  const second = store.add({ label: 'Second', expiresAt: iso(NOW + 2 * HOUR) });

  const removed = store.remove(first.id);
  assert.equal(removed.id, first.id);
  assert.deepEqual(store.list().map((card) => card.id), [second.id]);

  assert.throws(
    () => store.remove(first.id),
    (error) => error.statusCode === 404 && error.message === 'card_not_found',
  );
});

test('decorateCards computes expiry fields and urgency thresholds', () => {
  const cards = [
    { id: 'crit-edge', status: 'active', expiresAt: iso(NOW + 24 * HOUR) },
    { id: 'warn', status: 'active', expiresAt: iso(NOW + 36 * HOUR) },
    { id: 'warn-edge', status: 'active', expiresAt: iso(NOW + 48 * HOUR) },
    { id: 'ok', status: 'active', expiresAt: iso(NOW + 49 * HOUR) },
    { id: 'used', status: 'used', expiresAt: iso(NOW + 10 * HOUR) },
    { id: 'expired', status: 'active', expiresAt: iso(NOW - 1) },
    { id: 'invalid', status: 'active', expiresAt: 'not-a-date' },
  ];

  const decorated = decorateCards(cards, NOW);
  const byId = Object.fromEntries(decorated.map((card) => [card.id, card]));

  assert.equal(byId['crit-edge'].urgency, 'crit');
  assert.equal(byId['crit-edge'].expired, false);
  assert.equal(byId['crit-edge'].remainingMs, 24 * HOUR);

  assert.equal(byId.warn.urgency, 'warn');
  assert.equal(byId['warn-edge'].urgency, 'warn');

  assert.equal(byId.ok.urgency, 'ok');
  assert.equal(byId.ok.remainingMs, 49 * HOUR);

  assert.equal(byId.used.urgency, 'none');
  assert.equal(byId.used.expired, false);

  assert.equal(byId.expired.urgency, 'none');
  assert.equal(byId.expired.expired, true);
  assert.equal(byId.expired.remainingMs, 0);

  assert.equal(byId.invalid.urgency, 'none');
  assert.equal(byId.invalid.expired, true);
  assert.equal(byId.invalid.remainingMs, 0);
});

test('decorateCards does not mutate the input cards', () => {
  const cards = [{ id: 'one', status: 'active', expiresAt: iso(NOW + 72 * HOUR) }];
  decorateCards(cards, NOW);
  assert.deepEqual(cards, [{ id: 'one', status: 'active', expiresAt: iso(NOW + 72 * HOUR) }]);
});

test('add/update/remove refuse to overwrite corrupt reset-cards.json and preserve file on disk', () => {
  const { store, filePath } = freshStore();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const corruptContent = '{corrupt-json';
  fs.writeFileSync(filePath, corruptContent, 'utf8');

  assert.throws(
    () => store.add({ label: 'New card', expiresAt: iso(NOW + HOUR) }),
    (error) => error.statusCode === 500 && error.message === 'reset_cards_corrupt',
  );
  assert.throws(
    () => store.update('id-1', { status: 'used' }),
    (error) => error.statusCode === 500 && error.message === 'reset_cards_corrupt',
  );
  assert.throws(
    () => store.remove('id-1'),
    (error) => error.statusCode === 500 && error.message === 'reset_cards_corrupt',
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), corruptContent);
  assert.deepEqual(store.list(), []);
});

test('write mutations fail with 503 when lock is actively held and recover stale locks', () => {
  const { store, filePath } = freshStore();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, 'held', 'utf8');

  assert.throws(
    () => store.add({ label: 'Blocked', expiresAt: iso(NOW + HOUR) }),
    (error) => error.statusCode === 503 && error.message === 'reset_cards_locked',
  );

  // Backdate lock > 5s so it is treated as stale and reclaimed
  const staleTime = new Date(Date.now() - 10_000);
  fs.utimesSync(lockPath, staleTime, staleTime);
  const created = store.add({ label: 'Recovered', expiresAt: iso(NOW + HOUR) });
  assert.equal(created.label, 'Recovered');
  assert.equal(fs.existsSync(lockPath), false);
});
