#!/usr/bin/env node
/**
 * sync-builtins.mjs — One-click builtin snapshot sync for sidecar/lib/builtin-snapshot.json.
 *
 * Fetches upstream models.dev prices/names + brand SVGs, sanitizes every SVG through
 * the shared pricing.mjs whitelist sanitizer, merges deterministically (zero-churn
 * when upstream data is unchanged), and writes atomically only when bytes differ.
 *
 * CLI:
 *   node scripts/sync-builtins.mjs [--check-clean] [--dry-run] [--quiet] [--timeout-ms 4000]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  __internals as pricingInternals,
  KNOWN_PLACEHOLDER_SVG_SHA256,
  MODELS_DEV_API_URL,
  MODELS_DEV_PLACEHOLDER_PROBE_URL,
  PLATFORM_LOGO_URLS,
  PROVIDER_LOGO_URL,
  UPSTREAM_PROVIDERS,
  sanitizeBrandSvg,
} from '../sidecar/lib/pricing.mjs';

const { compactModelsDev } = pricingInternals;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_DIR = path.resolve(__dirname, '..');
const DEFAULT_TIMEOUT_MS = 4000;

const ROOT_KEY_ORDER = Object.freeze([
  'schemaVersion',
  'providerNames',
  'models',
  'subscriptionModels',
  'logos',
]);
const UNSAFE_STATIC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PLATFORM_KEYS = Object.freeze(['agy', 'gpt', 'opc']);
const MIN_MODEL_ENTRIES = 15;
const MIN_PROVIDER_NAMES = 8;
const JSON_ACCEPT = 'application/json';
const LOGO_ACCEPT = 'image/svg+xml,text/plain,*/*';

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hashSvgText(text) {
  return crypto.createHash('sha256').update(String(text ?? '').trim(), 'utf8').digest('hex');
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nonNegOrNull(value) {
  const n = toFiniteNumber(value);
  return n === null ? null : Math.max(0, n);
}

function nonNegOr(value, fallback = 0) {
  const n = nonNegOrNull(value);
  return n === null ? fallback : n;
}

function positiveFinite(value) {
  const n = toFiniteNumber(value);
  return n !== null && n > 0 ? n : null;
}

function pickNonEmptyString(primary, fallback) {
  if (typeof primary === 'string' && primary.trim()) return primary.trim();
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim();
  return '';
}

function normalizeReleaseDate(value) {
  const text = typeof value === 'string' ? value.trim().slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function normalizeRateShape(src, fallback) {
  const raw = isPlainObject(src) ? src : {};
  const fb = isPlainObject(fallback) ? fallback : {};
  const out = {};
  for (const key of ['in', 'cache', 'out']) {
    const n = nonNegOrNull(raw[key]);
    const f = nonNegOrNull(fb[key]);
    out[key] = n !== null ? n : f !== null ? f : 0;
  }
  const writeRaw = nonNegOrNull(raw.cacheWrite);
  const writeFallback = nonNegOrNull(fb.cacheWrite);
  const cacheWrite = writeRaw !== null ? writeRaw : writeFallback;
  if (cacheWrite !== null) out.cacheWrite = cacheWrite;
  return out;
}

/* ------------------------------------------------------------------ */
/* Deterministic serialization + atomic write                          */
/* ------------------------------------------------------------------ */

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (UNSAFE_STATIC_KEYS.has(key)) continue;
      out[key] = sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

function canonicalizeSnapshot(snapshot) {
  const sorted = sortKeysDeep(snapshot);
  const out = {};
  for (const key of ROOT_KEY_ORDER) {
    if (Object.prototype.hasOwnProperty.call(sorted, key)) out[key] = sorted[key];
  }
  for (const key of Object.keys(sorted)) {
    if (!ROOT_KEY_ORDER.includes(key)) out[key] = sorted[key];
  }
  return out;
}

export function serializeSnapshot(snapshot) {
  return JSON.stringify(canonicalizeSnapshot(snapshot), null, 2) + '\n';
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Git clean-worktree guard                                            */
/* ------------------------------------------------------------------ */

function defaultExecImpl(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
}

async function readGitStatus(execImpl, repoDir) {
  const result = await execImpl('git', ['status', '--porcelain'], {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result && typeof result === 'object' && 'stdout' in result) {
    return String(result.stdout ?? '');
  }
  return String(result ?? '');
}

/* ------------------------------------------------------------------ */
/* Network helpers (per-request timeout, injectable fetch)             */
/* ------------------------------------------------------------------ */

async function fetchTextWithTimeout(fetchImpl, url, timeoutMs, accept) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort?.();
      } catch {}
      reject(new Error('timeout'));
    }, ms);
  });
  try {
    const init = { headers: { Accept: accept } };
    if (controller) init.signal = controller.signal;
    const res = await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, init)),
      timeoutPromise,
    ]);
    if (!res) throw new Error('no_response');
    if (
      res.ok === false ||
      (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))
    ) {
      throw new Error(`http_${res.status || 'error'}`);
    }
    if (typeof res.text === 'function') {
      return String((await Promise.race([Promise.resolve().then(() => res.text()), timeoutPromise])) ?? '');
    }
    if (typeof res.json === 'function') {
      const json = await Promise.race([Promise.resolve().then(() => res.json()), timeoutPromise]);
      return JSON.stringify(json ?? null);
    }
    if (typeof res.body === 'string') return res.body;
    return '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Snapshot loading + merge                                            */
/* ------------------------------------------------------------------ */

function loadCurrentSnapshot(snapshotPath) {
  try {
    const raw = fs.readFileSync(snapshotPath, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return {
      raw,
      snapshot: isPlainObject(parsed) ? parsed : {},
    };
  } catch {
    return { raw: '', snapshot: {} };
  }
}

function mergeModelEntry(prevRaw, comp, id) {
  const prev = isPlainObject(prevRaw) ? { ...prevRaw } : {};
  const out = { ...prev };
  const provider = pickNonEmptyString(comp.provider, prev.provider);
  if (provider) out.provider = provider;
  else delete out.provider;

  const releaseDate = normalizeReleaseDate(comp.releaseDate) || normalizeReleaseDate(prev.releaseDate);
  if (releaseDate) out.releaseDate = releaseDate;
  else delete out.releaseDate;

  // Preserve curated first-party official display names (e.g. "Gemini Neon" for
  // legacy ID "gemini-4-neon") when lagging models.dev still echoes the older
  // ID-derived name ("Gemini 4 Neon", a strict superset of the curated words),
  // while still letting genuine upstream renames propagate.
  const prevDisplayName = pickNonEmptyString(prev.displayName);
  const compDisplayName = pickNonEmptyString(comp.displayName);
  const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const wordTokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
  const prevWords = wordTokens(prevDisplayName);
  const compWordSet = new Set(wordTokens(compDisplayName));
  const idLooksLikeComp = Boolean(id && compDisplayName && normKey(compDisplayName) === normKey(id));
  const prevIsCuratedSubname =
    prevWords.length >= 2 &&
    prevWords.length < compWordSet.size &&
    prevWords.every((w) => compWordSet.has(w));
  const displayName =
    prevIsCuratedSubname && idLooksLikeComp
      ? prevDisplayName
      : compDisplayName || prevDisplayName;
  if (displayName) out.displayName = displayName;
  else delete out.displayName;

  const compHasOffPeak = Boolean(
    comp.supportsOffPeak && isPlainObject(comp.peak) && isPlainObject(comp.offPeak),
  );
  const prevHasOffPeak = Boolean(
    prev.supportsOffPeak && isPlainObject(prev.peak) && isPlainObject(prev.offPeak),
  );

  if (compHasOffPeak) {
    out.supportsOffPeak = true;
    out.peak = normalizeRateShape(comp.peak, prev.peak);
    out.offPeak = normalizeRateShape(comp.offPeak, prev.offPeak);
    delete out.in;
    delete out.cache;
    delete out.cacheWrite;
    delete out.out;
  } else if (prevHasOffPeak) {
    // Upstream temporarily lacks off-peak data: retain prior peak/offPeak semantics.
    out.supportsOffPeak = true;
    out.peak = normalizeRateShape(prev.peak);
    out.offPeak = normalizeRateShape(prev.offPeak);
    delete out.in;
    delete out.cache;
    delete out.cacheWrite;
    delete out.out;
  } else {
    delete out.supportsOffPeak;
    delete out.peak;
    delete out.offPeak;
    out.in = nonNegOr(comp.in, nonNegOr(prev.in, 0));
    out.cache = nonNegOr(comp.cache, nonNegOr(prev.cache, 0));
    out.out = nonNegOr(comp.out, nonNegOr(prev.out, 0));
    const cacheWriteRaw = comp.cacheWrite !== undefined && comp.cacheWrite !== null
      ? comp.cacheWrite
      : prev.cacheWrite;
    const cacheWrite = nonNegOrNull(cacheWriteRaw);
    if (cacheWrite !== null) out.cacheWrite = cacheWrite;
    else delete out.cacheWrite;
  }

  const compThreshold = positiveFinite(comp.longContextThreshold);
  if (compThreshold !== null && isPlainObject(comp.longContext)) {
    out.longContextThreshold = compThreshold;
    out.longContext = normalizeRateShape(comp.longContext, prev.longContext);
  } else {
    const prevThreshold = positiveFinite(prev.longContextThreshold);
    if (prevThreshold !== null && isPlainObject(prev.longContext)) {
      out.longContextThreshold = prevThreshold;
      out.longContext = normalizeRateShape(prev.longContext, prev.longContext);
    } else {
      delete out.longContextThreshold;
      delete out.longContext;
    }
  }

  // Pure-data baseline semantics: never persist cache-only source markers.
  delete out.source;
  delete out.approx;
  return out;
}

function normalizeSubscriptionList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function mergeSnapshot(current, compacted, logoFetch) {
  const prevNames = isPlainObject(current.providerNames) ? current.providerNames : {};
  const providerNames = {};
  for (const [id, name] of Object.entries(prevNames)) {
    if (!id || UNSAFE_STATIC_KEYS.has(id)) continue;
    if (typeof name === 'string' && name.trim()) providerNames[id] = name.trim();
  }
  const compNames = isPlainObject(compacted.providerNames) ? compacted.providerNames : {};
  for (const [id, name] of Object.entries(compNames)) {
    if (!id || UNSAFE_STATIC_KEYS.has(id)) continue;
    if (typeof name === 'string' && name.trim()) providerNames[id] = name.trim();
  }

  const prevModels = isPlainObject(current.models) ? current.models : {};
  const prevModelIds = Object.keys(prevModels).filter((id) => id && !UNSAFE_STATIC_KEYS.has(id)).sort();
  const compModelIds = Object.keys(compacted).filter((id) => id && !UNSAFE_STATIC_KEYS.has(id)).sort();
  // Update existing baseline keys only; never grow the baseline by accident and
  // never wipe baseline keys that upstream omitted. When there is no existing
  // snapshot at all (fallback {}), seed from all compacted models.
  const targetIds = prevModelIds.length > 0 ? prevModelIds : compModelIds;
  const models = {};
  let updatedModels = 0;
  let retainedModels = 0;
  for (const id of targetIds) {
    const hasPrev = Object.prototype.hasOwnProperty.call(prevModels, id) && isPlainObject(prevModels[id]);
    const hasComp =
      Object.prototype.hasOwnProperty.call(compacted, id) && isPlainObject(compacted[id]);
    if (hasComp) {
      models[id] = mergeModelEntry(hasPrev ? prevModels[id] : null, compacted[id], id);
      updatedModels += 1;
    } else if (hasPrev) {
      models[id] = { ...prevModels[id] };
      retainedModels += 1;
    }
  }

  const prevSubs = isPlainObject(current.subscriptionModels) ? current.subscriptionModels : {};
  const compSubs = isPlainObject(compacted.subscriptions) ? compacted.subscriptions : {};
  const subscriptionModels = {};
  for (const [upper, lower] of [
    ['AGY', 'agy'],
    ['GPT', 'gpt'],
    ['OPC', 'opc'],
  ]) {
    const prevList = normalizeSubscriptionList(prevSubs[upper] ?? prevSubs[lower]);
    const compList = normalizeSubscriptionList(compSubs[upper] ?? compSubs[lower]);
    if (prevList && prevList.length > 0) subscriptionModels[upper] = prevList;
    else if (compList && compList.length > 0) subscriptionModels[upper] = compList;
    else subscriptionModels[upper] = prevList || compList || [];
  }

  const prevLogos = isPlainObject(current.logos) ? current.logos : {};
  const prevPlatforms = isPlainObject(prevLogos.platforms) ? prevLogos.platforms : {};
  const prevProviders = isPlainObject(prevLogos.providers) ? prevLogos.providers : {};

  const platforms = {};
  for (const key of PLATFORM_KEYS) {
    if (logoFetch.platforms[key]) {
      platforms[key] = logoFetch.platforms[key];
    } else {
      const kept = logoFetch.keepExisting(prevPlatforms[key]);
      if (kept) platforms[key] = kept;
    }
  }

  const providers = {};
  for (const [id, raw] of Object.entries(prevProviders)) {
    if (!id || UNSAFE_STATIC_KEYS.has(id)) continue;
    const kept = logoFetch.keepExisting(raw);
    if (kept) providers[id] = kept;
  }
  for (const id of UPSTREAM_PROVIDERS) {
    if (logoFetch.providers[id]) providers[id] = logoFetch.providers[id];
  }

  const schemaVersion =
    Number.isFinite(Number(current.schemaVersion)) && Number(current.schemaVersion) > 0
      ? Number(current.schemaVersion)
      : 1;

  const snapshot = {
    schemaVersion,
    providerNames,
    models,
    subscriptionModels,
    logos: {
      platforms,
      providers,
    },
  };

  return {
    snapshot,
    stats: {
      updatedModels,
      retainedModels,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Sync builtin snapshot from upstream models.dev + brand logo sources.
 *
 * @param {{
 *   repoDir?: string,
 *   snapshotPath?: string,
 *   checkClean?: boolean,
 *   dryRun?: boolean,
 *   quiet?: boolean,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   execImpl?: (command: string, args: string[], options?: object) => any
 * }} [options]
 */
export async function syncBuiltins(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const repoDir = path.resolve(
    typeof opts.repoDir === 'string' && opts.repoDir.trim() ? opts.repoDir : DEFAULT_REPO_DIR,
  );
  const snapshotPath =
    typeof opts.snapshotPath === 'string' && opts.snapshotPath.trim()
      ? path.resolve(opts.snapshotPath)
      : path.join(repoDir, 'sidecar', 'lib', 'builtin-snapshot.json');
  const checkClean = opts.checkClean === true;
  const dryRun = opts.dryRun === true;
  const parsedTimeout = Number(opts.timeoutMs);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;
  const fetchImpl =
    typeof opts.fetchImpl === 'function'
      ? opts.fetchImpl
      : typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : null;
  const execImpl = typeof opts.execImpl === 'function' ? opts.execImpl : defaultExecImpl;

  if (checkClean) {
    let statusOut = '';
    try {
      statusOut = await readGitStatus(execImpl, repoDir);
    } catch {
      return { ok: true, skipped: true, reason: 'git_unavailable', changed: false };
    }
    if (String(statusOut ?? '').trim().length > 0) {
      return { ok: true, skipped: true, reason: 'dirty_worktree', changed: false };
    }
  }

  const { raw: existingRaw, snapshot: current } = loadCurrentSnapshot(snapshotPath);

  const networkUnavailable = () => ({
    ok: true,
    skipped: true,
    reason: 'network_unavailable',
    changed: false,
  });

  if (!fetchImpl) return networkUnavailable();

  const deadlineMs = Date.now() + Math.max(timeoutMs * 2, 6000);
  const remainingBudgetMs = (cap = timeoutMs) => {
    const left = deadlineMs - Date.now();
    return left > 0 ? Math.min(cap, left) : 0;
  };

  let upstreamText = '';
  try {
    const budget = remainingBudgetMs(timeoutMs);
    if (budget <= 0) return networkUnavailable();
    upstreamText = await fetchTextWithTimeout(fetchImpl, MODELS_DEV_API_URL, budget, JSON_ACCEPT);
  } catch {
    return networkUnavailable();
  }

  let upstreamData = null;
  try {
    upstreamData = JSON.parse(String(upstreamText ?? '').replace(/^\uFEFF/, ''));
  } catch {
    return networkUnavailable();
  }

  const compacted = compactModelsDev(upstreamData);

  // Probe models.dev's placeholder-logo hash once (fallback to known constant).
  const placeholderHashes = new Set([KNOWN_PLACEHOLDER_SVG_SHA256]);
  try {
    const probeBudget = remainingBudgetMs(Math.min(timeoutMs, 2500));
    if (probeBudget > 0) {
      const probe = await fetchTextWithTimeout(
        fetchImpl,
        MODELS_DEV_PLACEHOLDER_PROBE_URL,
        probeBudget,
        LOGO_ACCEPT,
      );
      if (typeof probe === 'string' && probe.trim()) {
        placeholderHashes.add(hashSvgText(probe));
      }
    }
  } catch {
    // Keep the known upstream placeholder hash as fallback.
  }
  const isPlaceholder = (text) => placeholderHashes.has(hashSvgText(text));

  const platformLogos = {};
  const providerLogos = {};

  const fetchPlatformLogo = async (key) => {
    const urls = Array.isArray(PLATFORM_LOGO_URLS?.[key]) ? PLATFORM_LOGO_URLS[key] : [];
    for (const url of urls) {
      const budget = remainingBudgetMs(timeoutMs);
      if (budget <= 0) return;
      try {
        const text = await fetchTextWithTimeout(fetchImpl, url, budget, LOGO_ACCEPT);
        if (typeof text !== 'string' || !text.trim()) continue;
        if (isPlaceholder(text)) continue;
        const clean = sanitizeBrandSvg(text);
        if (!clean) continue;
        platformLogos[key] = clean;
        return;
      } catch {
        // Try next mirror.
      }
    }
  };

  const fetchProviderLogo = async (id) => {
    const budget = remainingBudgetMs(timeoutMs);
    if (budget <= 0) return;
    try {
      const text = await fetchTextWithTimeout(
        fetchImpl,
        PROVIDER_LOGO_URL(id),
        budget,
        LOGO_ACCEPT,
      );
      if (typeof text !== 'string' || !text.trim()) return;
      if (isPlaceholder(text)) return;
      const clean = sanitizeBrandSvg(text);
      if (!clean) return;
      providerLogos[id] = clean;
    } catch {
      // Keep last-known-good / builtin fallback for this provider.
    }
  };

  await Promise.all([
    ...PLATFORM_KEYS.map((key) => fetchPlatformLogo(key)),
    ...UPSTREAM_PROVIDERS.map((id) => fetchProviderLogo(id)),
  ]);

  const keepExisting = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    if (isPlaceholder(raw)) return null;
    return sanitizeBrandSvg(raw);
  };

  const { snapshot: merged, stats } = mergeSnapshot(current, compacted, {
    platforms: platformLogos,
    providers: providerLogos,
    keepExisting,
  });

  const modelCount = Object.keys(merged.models).length;
  const providerNameCount = Object.keys(merged.providerNames).length;
  const errors = [];
  if (modelCount < MIN_MODEL_ENTRIES) {
    errors.push(`models must have at least ${MIN_MODEL_ENTRIES} entries (got ${modelCount})`);
  }
  if (providerNameCount < MIN_PROVIDER_NAMES) {
    errors.push(
      `providerNames must have at least ${MIN_PROVIDER_NAMES} entries (got ${providerNameCount})`,
    );
  }
  if (errors.length > 0) {
    return {
      ok: false,
      skipped: true,
      reason: 'validation_failed',
      changed: false,
      errors,
    };
  }

  const nextText = serializeSnapshot(merged);
  if (nextText === existingRaw) {
    return { ok: true, skipped: false, changed: false };
  }

  const summary = {
    models: {
      total: modelCount,
      updated: stats.updatedModels,
      retained: stats.retainedModels,
    },
    providerNames: providerNameCount,
    logos: {
      platforms: Object.keys(merged.logos.platforms).length,
      providers: Object.keys(merged.logos.providers).length,
    },
    bytesBefore: Buffer.byteLength(existingRaw, 'utf8'),
    bytesAfter: Buffer.byteLength(nextText, 'utf8'),
  };

  if (dryRun) {
    return {
      ok: true,
      skipped: false,
      changed: true,
      dryRun: true,
      written: false,
      summary,
    };
  }

  try {
    writeFileAtomic(snapshotPath, nextText);
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      changed: false,
      reason: 'write_failed',
      error: err?.message || String(err),
    };
  }

  return {
    ok: true,
    skipped: false,
    changed: true,
    summary,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseCliArgs(argv = []) {
  const parsed = {
    checkClean: false,
    dryRun: false,
    quiet: false,
    verbose: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    repoDir: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--check-clean') {
      parsed.checkClean = true;
    } else if (token === '--dry-run') {
      parsed.dryRun = true;
    } else if (token === '--quiet') {
      parsed.quiet = true;
    } else if (token === '--verbose') {
      parsed.verbose = true;
    } else if (token === '--timeout-ms' && argv[i + 1] !== undefined) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n > 0) parsed.timeoutMs = n;
      i += 1;
    } else if (token.startsWith('--timeout-ms=')) {
      const n = Number(token.slice('--timeout-ms='.length));
      if (Number.isFinite(n) && n > 0) parsed.timeoutMs = n;
    } else if (token === '--repo-dir' && argv[i + 1] !== undefined) {
      parsed.repoDir = argv[i + 1];
      i += 1;
    } else if (token.startsWith('--repo-dir=')) {
      parsed.repoDir = token.slice('--repo-dir='.length);
    }
  }
  return parsed;
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const realEntry = fs.realpathSync(entry);
    const realSelf = fs.realpathSync(__filename);
    return realEntry.toLowerCase() === realSelf.toLowerCase();
  } catch {
    return path.resolve(entry).toLowerCase() === path.resolve(__filename).toLowerCase();
  }
}

if (isDirectExecution()) {
  const args = parseCliArgs(process.argv.slice(2));
  const result = await syncBuiltins(args);
  // Silent skip on offline / dirty worktree unless explicitly asked for --verbose.
  if (!args.quiet && (!result.skipped || args.verbose)) {
    console.log(JSON.stringify(result, null, 2));
  }
  if (!result.ok) process.exitCode = 1;
}
