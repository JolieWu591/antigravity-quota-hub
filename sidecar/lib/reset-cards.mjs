import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 1;
const CARD_TYPES = new Set(['full_reset', 'window_5h', 'custom']);
const CARD_STATUSES = new Set(['active', 'used']);
const DAY_MS = 24 * 3600 * 1000;
const LOCK_TIMEOUT_MS = 250;
const STALE_LOCK_MS = 5000;

/**
 * @param {number} statusCode
 * @param {string} message
 * @returns {Error & { statusCode: number }}
 */
function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidDateString(value) {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value));
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function toIsoOrNull(value) {
  return isValidDateString(value) ? new Date(value).toISOString() : null;
}

/**
 * File-backed reset card store with atomic writes.
 *
 * @param {string} filePath
 */
export function createResetCardStore(filePath) {
  const lockPath = `${filePath}.lock`;

  function withFileLock(fn) {
    const dir = path.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}

    let acquired = false;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (!acquired && Date.now() < deadline) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.closeSync(fd);
        acquired = true;
      } catch (err) {
        if (err?.code === 'EEXIST') {
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {}
        } else {
          break;
        }
      }
    }

    if (!acquired) {
      throw httpError(503, 'reset_cards_locked');
    }

    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }

  /**
   * @returns {Array<Record<string, unknown>>}
   */
  function list() {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }

    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.cards) ? parsed.cards : [];
    } catch {
      return [];
    }
  }

  /**
   * Strict read used by mutations so corrupt/unreadable files are never overwritten.
   *
   * @returns {Array<Record<string, unknown>>}
   */
  function readStrict() {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return [];
      }
      throw httpError(500, 'reset_cards_unreadable');
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw httpError(500, 'reset_cards_corrupt');
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
      throw httpError(500, 'reset_cards_corrupt');
    }
    return parsed.cards;
  }

  /**
   * Atomically persist the full card collection using a unique temp file.
   *
   * @param {Array<Record<string, unknown>>} cards
   */
  function write(cards) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const payload = `${JSON.stringify({ version: VERSION, cards }, null, 2)}\n`;
    try {
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  /**
   * Seed the file only when it does not exist yet.
   *
   * @param {Array<Record<string, unknown>>} defaultCards
   * @returns {Array<Record<string, unknown>>}
   */
  function seedIfMissing(defaultCards) {
    return withFileLock(() => {
      if (fs.existsSync(filePath)) {
        return list();
      }
      const cards = Array.isArray(defaultCards) ? defaultCards : [];
      write(cards);
      return cards;
    });
  }

  /**
   * @param {{ type?: string, label?: string, expiresAt?: string, note?: string }} input
   * @returns {Record<string, unknown>}
   */
  function add({ type, label, expiresAt, note } = {}) {
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    if (!cleanLabel) {
      throw httpError(400, 'label_required');
    }
    if (!isValidDateString(expiresAt)) {
      throw httpError(400, 'invalid_expires_at');
    }

    const nowIso = new Date().toISOString();
    const card = {
      id: crypto.randomUUID(),
      provider: 'gpt',
      type: CARD_TYPES.has(type) ? type : 'custom',
      label: cleanLabel,
      expiresAt: new Date(expiresAt).toISOString(),
      status: 'active',
      note: typeof note === 'string' ? note : '',
      createdAt: nowIso,
      usedAt: null,
    };

    return withFileLock(() => {
      const cards = readStrict();
      cards.push(card);
      write(cards);
      return card;
    });
  }

  /**
   * @param {string} id
   * @param {{ status?: string, label?: string, expiresAt?: string, note?: string }} [patch]
   * @returns {Record<string, unknown>}
   */
  function update(id, patch = {}) {
    return withFileLock(() => {
      const cards = readStrict();
      const index = cards.findIndex((card) => card?.id === id);
      if (index === -1) {
        throw httpError(404, 'card_not_found');
      }

      const current = cards[index];
      const next = { ...current };

      if (patch.type !== undefined) {
        if (!CARD_TYPES.has(patch.type)) {
          throw httpError(400, 'invalid_type');
        }
        next.type = patch.type;
      }

      if (patch.status !== undefined) {
        if (!CARD_STATUSES.has(patch.status)) {
          throw httpError(400, 'invalid_status');
        }
        next.status = patch.status;
        next.usedAt = patch.status === 'used' ? new Date().toISOString() : null;
      }

      if (patch.label !== undefined) {
        const cleanLabel = typeof patch.label === 'string' ? patch.label.trim() : '';
        if (!cleanLabel) {
          throw httpError(400, 'label_required');
        }
        next.label = cleanLabel;
      }

      if (patch.expiresAt !== undefined) {
        if (!isValidDateString(patch.expiresAt)) {
          throw httpError(400, 'invalid_expires_at');
        }
        next.expiresAt = new Date(patch.expiresAt).toISOString();
      }

      if (patch.note !== undefined) {
        if (typeof patch.note !== 'string') {
          throw httpError(400, 'invalid_note');
        }
        next.note = patch.note;
      }

      cards[index] = next;
      write(cards);
      return next;
    });
  }

  /**
   * @param {string} id
   * @returns {Record<string, unknown>}
   */
  function remove(id) {
    return withFileLock(() => {
      const cards = readStrict();
      const index = cards.findIndex((card) => card?.id === id);
      if (index === -1) {
        throw httpError(404, 'card_not_found');
      }
      const [removed] = cards.splice(index, 1);
      write(cards);
      return removed;
    });
  }

  return { filePath, list, seedIfMissing, add, update, remove };
}

/**
 * Add derived expiry fields to cards without mutating the input.
 *
 * @param {Array<Record<string, unknown>>} cards
 * @param {number} [nowMs]
 * @returns {Array<Record<string, unknown>>}
 */
export function decorateCards(cards, nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const list = Array.isArray(cards) ? cards : [];

  return list.map((card) => {
    const parsed = Date.parse(card?.expiresAt);
    const valid = Number.isFinite(parsed);
    const expired = valid ? parsed <= now : true;
    const remainingMs = valid ? Math.max(0, parsed - now) : 0;

    let urgency;
    if (expired || card?.status === 'used') {
      urgency = 'none';
    } else if (remainingMs <= DAY_MS) {
      urgency = 'crit';
    } else if (remainingMs <= 2 * DAY_MS) {
      urgency = 'warn';
    } else {
      urgency = 'ok';
    }

    return { ...card, expired, remainingMs, urgency };
  });
}
