import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 1;
const MAX_ID_LENGTH = 128;
const MAX_MODEL_LENGTH = 200;
const MAX_PLATFORM_LENGTH = 80;
const MAX_NOTE_LENGTH = 500;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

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
 * Validate and normalize a record id. Rejects empty strings, control chars and
 * ids longer than 128 chars.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeRecordId(raw) {
  if (typeof raw !== 'string') {
    throw httpError(400, 'invalid_record_id');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw httpError(400, 'invalid_record_id');
  }
  const id = raw.trim();
  if (!id || id.length > MAX_ID_LENGTH) {
    throw httpError(400, 'invalid_record_id');
  }
  return id;
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(CONTROL_CHARS_RE, '').trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Local per-record ignore store backed by an atomically-written JSON file.
 * Records are keyed by message/record id and never block entire model families.
 *
 * @param {string} filePath
 */
export function createIgnoredRecordStore(filePath) {
  function normalizeParsedRecords(records) {
    const out = [];
    const seen = new Set();
    for (const rec of Array.isArray(records) ? records : []) {
      if (!rec || typeof rec !== 'object') continue;
      let id;
      try {
        id = sanitizeRecordId(rec.id);
      } catch {
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        model: cleanText(rec.model, MAX_MODEL_LENGTH),
        platform: cleanText(rec.platform, MAX_PLATFORM_LENGTH),
        note: cleanText(rec.note, MAX_NOTE_LENGTH),
        ignoredAt:
          typeof rec.ignoredAt === 'string' && Number.isFinite(Date.parse(rec.ignoredAt))
            ? rec.ignoredAt
            : new Date(0).toISOString(),
      });
    }
    return out;
  }

  /**
   * Lenient read used by read paths: missing/corrupt files degrade to [].
   *
   * @returns {Array<{ id: string, model: string, platform: string, note: string, ignoredAt: string }>}
   */
  function readRecords() {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const records = Array.isArray(parsed?.records) ? parsed.records : [];
      return normalizeParsedRecords(records);
    } catch {
      return [];
    }
  }

  /**
   * Strict read used by mutations so corrupt/unreadable files are NEVER
   * overwritten with only the new record.
   *
   * @returns {Array<{ id: string, model: string, platform: string, note: string, ignoredAt: string }>}
   */
  function readStrict() {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      const error = httpError(500, 'ignored_records_unreadable');
      error.code = 'ignored_records_corrupt';
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      const error = httpError(500, 'ignored_records_corrupt');
      error.code = 'ignored_records_corrupt';
      throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.records)) {
      const error = httpError(500, 'ignored_records_corrupt');
      error.code = 'ignored_records_corrupt';
      throw error;
    }
    return normalizeParsedRecords(parsed.records);
  }

  /**
   * @param {Array<Record<string, unknown>>} records
   */
  function writeRecords(records) {
    const payload = {
      version: VERSION,
      records,
      updatedAt: new Date().toISOString(),
    };
    const dir = path.dirname(filePath);
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  function list() {
    return readRecords();
  }

  function getSet() {
    return new Set(readRecords().map((rec) => rec.id));
  }

  function has(id) {
    let cleanId;
    try {
      cleanId = sanitizeRecordId(id);
    } catch {
      return false;
    }
    return readRecords().some((rec) => rec.id === cleanId);
  }

  /**
   * @param {{ id?: unknown, model?: unknown, platform?: unknown, note?: unknown }} input
   */
  function ignore(input = {}) {
    const cleanId = sanitizeRecordId(input?.id);
    const records = readStrict();
    const next = {
      id: cleanId,
      model: cleanText(input?.model, MAX_MODEL_LENGTH),
      platform: cleanText(input?.platform, MAX_PLATFORM_LENGTH),
      note: cleanText(input?.note, MAX_NOTE_LENGTH),
      ignoredAt: new Date().toISOString(),
    };
    const index = records.findIndex((rec) => rec.id === cleanId);
    if (index >= 0) records[index] = next;
    else records.push(next);
    writeRecords(records);
    return next;
  }

  /**
   * @param {unknown} id
   * @returns {Record<string, unknown> | null}
   */
  function restore(id) {
    const cleanId = sanitizeRecordId(id);
    const records = readStrict();
    const index = records.findIndex((rec) => rec.id === cleanId);
    if (index === -1) return null;
    const [removed] = records.splice(index, 1);
    writeRecords(records);
    return removed;
  }

  return { filePath, list, getSet, has, ignore, restore };
}
