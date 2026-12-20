import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_SESSION_FILES = 8;
const MAX_SCAN_DEPTH = 4;
const TAIL_BYTES = 256 * 1024;

/**
 * Recursively collect `.jsonl` session files, up to MAX_SCAN_DEPTH levels.
 * Missing directories simply yield an empty list.
 *
 * @param {string} dir
 * @param {number} [depth]
 * @param {Array<{ file: string, mtimeMs: number }>} [acc]
 * @returns {Array<{ file: string, mtimeMs: number }>}
 */
function collectSessionFiles(dir, depth = 0, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_SCAN_DEPTH) {
        collectSessionFiles(fullPath, depth + 1, acc);
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) {
      continue;
    }
    try {
      const stat = fs.statSync(fullPath);
      acc.push({ file: fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Unreadable file: skip it rather than failing the whole probe.
    }
  }

  return acc;
}

/**
 * Read at most the last TAIL_BYTES of a file and return it as lines.
 * When the read starts in the middle of a line the partial first line is dropped.
 *
 * @param {string} file
 * @returns {string[]}
 */
function readTailLines(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const start = Math.max(0, size - TAIL_BYTES);
    const readStart = start > 0 ? start - 1 : 0;
    const length = size - readStart;
    if (length <= 0) {
      return [];
    }
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, readStart);
    if (start > 0) {
      const startsAtLineBoundary = buffer[0] === 0x0a;
      const lines = buffer.subarray(1).toString('utf8').split(/\r?\n/);
      if (!startsAtLineBoundary && lines.length > 0) {
        lines.shift();
      }
      return lines;
    }
    return buffer.toString('utf8').split(/\r?\n/);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failures
      }
    }
  }
}

/**
 * Find the last JSON line in a file whose `payload.rate_limits` object
 * contains a `primary` or `secondary` window.
 *
 * @param {string} file
 * @returns {{ record: Record<string, unknown>, rateLimits: Record<string, unknown> } | null}
 */
function findLatestRateLimits(file) {
  const lines = readTailLines(file);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const rateLimits = record?.payload?.rate_limits;
    if (rateLimits && typeof rateLimits === 'object' && (rateLimits.primary || rateLimits.secondary)) {
      return { record, rateLimits };
    }
  }
  return null;
}

/**
 * Convert a Codex window into remaining percentage + reset time.
 *
 * @param {Record<string, unknown> | null | undefined} window
 * @param {number} nowMs
 * @returns {{ rem: number | null, resetAt: string | null }}
 */
function mapWindow(window, nowMs) {
  if (!window || typeof window !== 'object') {
    return { rem: null, resetAt: null, expired: false, rawUsedPct: null, rawResetsAtMs: null };
  }

  const rawUsed = window.used_percent ?? window.usedPercent;
  const hasRawUsed =
    rawUsed !== undefined && rawUsed !== null && rawUsed !== '' && Number.isFinite(Number(rawUsed));
  const used = hasRawUsed ? Number(rawUsed) : null;

  const rawResetsAt = window.resets_at ?? window.resetsAt;
  const resetsAt = Number(rawResetsAt);
  const hasResetsAt =
    rawResetsAt !== undefined &&
    rawResetsAt !== null &&
    rawResetsAt !== '' &&
    Number.isFinite(resetsAt);
  const resetsAtMs = hasResetsAt ? resetsAt * 1000 : Number.NaN;
  const validResetDate =
    hasResetsAt && Number.isFinite(resetsAtMs) && Math.abs(resetsAtMs) <= 8.64e15;

  if (hasResetsAt && resetsAt <= nowMs / 1000) {
    return {
      rem: 100,
      resetAt: null,
      expired: true,
      rawUsedPct: hasRawUsed ? used : null,
      rawResetsAtMs: validResetDate && resetsAt > 0 ? resetsAtMs : null,
    };
  }

  const rem =
    used === null ? null : Math.max(0, Math.min(100, Math.round((100 - used) * 10) / 10));
  const resetAt = validResetDate ? new Date(resetsAtMs).toISOString() : null;
  return {
    rem,
    resetAt,
    expired: false,
    rawUsedPct: hasRawUsed ? used : null,
    rawResetsAtMs: validResetDate ? resetsAtMs : null,
  };
}

/**
 * @param {Record<string, unknown> | null | undefined} value
 * @returns {number | null}
 */
function numericOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Convert a located rate-limit record into normalized snapshot fields + raw windows.
 *
 * @param {{ record: Record<string, unknown>, rateLimits: Record<string, unknown> }} found
 * @param {number} mtimeMs
 * @param {number} now
 */
function extractSnapshotFromFound(found, mtimeMs, now) {
  const { record, rateLimits } = found;
  const primary = mapWindow(rateLimits.primary, now);
  const secondary = mapWindow(rateLimits.secondary, now);

  const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
  const rawTimestamp = record.timestamp ?? record.ts ?? payload.timestamp;
  const parsedTimestamp = rawTimestamp ? Date.parse(rawTimestamp) : Number.NaN;
  const observedMs = Number.isFinite(parsedTimestamp) ? parsedTimestamp : mtimeMs;

  const planType =
    payload.plan_type ?? rateLimits.plan_type ?? record.plan_type ?? null;

  const credits =
    (rateLimits.credits && typeof rateLimits.credits === 'object' && rateLimits.credits) ||
    (payload.credits && typeof payload.credits === 'object' && payload.credits) ||
    null;
  const creditsBalance = numericOrNull(
    credits?.balance ??
      credits?.remaining ??
      payload.credits_balance ??
      rateLimits.credits_balance,
  );

  const rawRateLimitReached = Boolean(
    payload.rate_limit_reached ??
      rateLimits.rate_limit_reached ??
      rateLimits.limit_reached ??
      false,
  );
  const hasAnyWindow = Boolean(rateLimits.primary || rateLimits.secondary);
  const allWindowsExpired =
    hasAnyWindow &&
    (!rateLimits.primary || primary.expired) &&
    (!rateLimits.secondary || secondary.expired);
  const rateLimitReached = rawRateLimitReached && !allWindowsExpired;

  return {
    observedMs,
    snapshot: {
      ok: true,
      planType: typeof planType === 'string' ? planType : null,
      rem5h: primary.rem,
      reset5hAt: primary.resetAt,
      rem7d: secondary.rem,
      reset7dAt: secondary.resetAt,
      creditsBalance,
      rateLimitReached,
      observedAt: new Date(observedMs).toISOString(),
      staleMin: Math.max(0, Math.round((now - observedMs) / 60000)),
    },
    rawWindows: {
      '5h': { usedPct: primary.rawUsedPct, resetsAtMs: primary.rawResetsAtMs },
      '7d': { usedPct: secondary.rawUsedPct, resetsAtMs: secondary.rawResetsAtMs },
    },
  };
}

const STRICT_EMAIL_DOMAIN_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * Mask an account email in Antigravity's `jo***@gmail.com` format.
 * Invalid or malformed inputs return null.
 *
 * @param {unknown} email
 * @returns {string | null}
 */
export function maskAccountEmail(email) {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!trimmed || /\s/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  const parts = trimmed.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (!local || !domain || !STRICT_EMAIL_DOMAIN_RE.test(domain)) return null;
  const chars = Array.from(local);
  const prefix = (chars.length >= 3 ? chars.slice(0, 2) : chars.slice(0, 1)).join('');
  return `${prefix}***@${domain}`;
}

/**
 * Read the local Codex auth token (read-only, no network) and return only the
 * masked account email derived from `tokens.id_token` payload. Never exposes
 * raw email or any token/auth field.
 *
 * @param {string} codexDir
 * @returns {string | null}
 */
export function readCodexAccountEmailMask(codexDir) {
  if (!codexDir || typeof codexDir !== 'string') return null;
  try {
    const raw = fs.readFileSync(path.join(codexDir, 'auth.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const idToken = parsed?.tokens?.id_token;
    if (typeof idToken !== 'string') return null;
    const segments = idToken.split('.');
    if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) return null;
    const header = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8'));
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null;
    const payloadJson = Buffer.from(segments[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return maskAccountEmail(payload.email);
  } catch {
    return null;
  }
}

/**
 * Probe local Codex session logs and return both the public snapshot and raw unrounded windows.
 *
 * @param {{ codexDir?: string, nowMs?: number }} [options]
 */
export function probeCodexWithRaw({ codexDir, nowMs } = {}) {
  const dir = codexDir || path.join(os.homedir(), '.codex');
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const sessionsDir = path.join(dir, 'sessions');
  const accountEmailMask = readCodexAccountEmailMask(dir);

  const files = collectSessionFiles(sessionsDir)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SESSION_FILES);

  let best = null;
  for (const { file, mtimeMs } of files) {
    const found = findLatestRateLimits(file);
    if (!found) {
      continue;
    }
    const candidate = extractSnapshotFromFound(found, mtimeMs, now);
    if (!best || candidate.observedMs > best.observedMs) {
      best = candidate;
    }
  }

  if (best) {
    best.snapshot.accountEmailMask = accountEmailMask;
    return { snapshot: best.snapshot, rawWindows: best.rawWindows };
  }

  return {
    snapshot:
      accountEmailMask !== null
        ? { ok: false, error: 'no_rate_limits', accountEmailMask }
        : { ok: false, error: 'no_rate_limits' },
    rawWindows: null,
  };
}

/**
 * List recent Codex session files with their latest rate-limit snapshot (basename only, never full paths).
 *
 * @param {{ codexDir?: string, nowMs?: number, limit?: number }} [options]
 */
export function listRecentCodexSessions({ codexDir, nowMs, limit = 5 } = {}) {
  const dir = codexDir || path.join(os.homedir(), '.codex');
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const maxItems = Number.isFinite(limit) && limit > 0 ? Math.min(MAX_SESSION_FILES, Math.floor(limit)) : 5;
  const sessionsDir = path.join(dir, 'sessions');

  const files = collectSessionFiles(sessionsDir)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SESSION_FILES);

  const items = [];
  for (const { file, mtimeMs } of files) {
    if (items.length >= maxItems) {
      break;
    }
    const found = findLatestRateLimits(file);
    if (!found) {
      items.push({
        fileName: path.basename(file),
        mtimeAt: new Date(mtimeMs).toISOString(),
        hasRateLimits: false,
        observedAt: null,
        staleMin: Math.max(0, Math.round((now - mtimeMs) / 60000)),
        planType: null,
        rem5h: null,
        reset5hAt: null,
        rem7d: null,
        reset7dAt: null,
        creditsBalance: null,
        rateLimitReached: false,
      });
      continue;
    }

    const { snapshot } = extractSnapshotFromFound(found, mtimeMs, now);
    items.push({
      fileName: path.basename(file),
      mtimeAt: new Date(mtimeMs).toISOString(),
      hasRateLimits: true,
      observedAt: snapshot.observedAt,
      staleMin: snapshot.staleMin,
      planType: snapshot.planType,
      rem5h: snapshot.rem5h,
      reset5hAt: snapshot.reset5hAt,
      rem7d: snapshot.rem7d,
      reset7dAt: snapshot.reset7dAt,
      creditsBalance: snapshot.creditsBalance,
      rateLimitReached: snapshot.rateLimitReached,
    });
  }

  return items;
}

/**
 * Probe local Codex session logs for the latest rate-limit snapshot.
 *
 * @param {{ codexDir?: string, nowMs?: number }} [options]
 * @returns {{
 *   ok: true,
 *   planType: string | null,
 *   rem5h: number | null,
 *   reset5hAt: string | null,
 *   rem7d: number | null,
 *   reset7dAt: string | null,
 *   creditsBalance: number | null,
 *   rateLimitReached: boolean,
 *   observedAt: string,
 *   staleMin: number,
 *   accountEmailMask: string | null
 * } | { ok: false, error: string, accountEmailMask?: string }}
 */
export function probeCodex({ codexDir, nowMs } = {}) {
  return probeCodexWithRaw({ codexDir, nowMs }).snapshot;
}
