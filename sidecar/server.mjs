import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listRecentCodexSessions, probeCodexWithRaw } from './lib/codex.mjs';
import { EMBED_TARGETS, createEmbedManager } from './lib/embed-proxy.mjs';
import { normalizeDiagScope, queryHubDiagnostics, resolveAgyFx } from './lib/hub-diag.mjs';
import { buildHubOverview, probeAgyOverview } from './lib/hub-overview.mjs';
import { probeOpenCode } from './lib/opencode.mjs';
import { createPricingRegistry, sanitizeBrandSvg } from './lib/pricing.mjs';
import { createResetCardStore, decorateCards } from './lib/reset-cards.mjs';
import { createResetMonitor, normalizeResetPlatform } from './lib/reset-monitor.mjs';
import {
  acceptUpstreamBaseline,
  assertSafeBaselineWritePath,
  checkUpstreamDrift,
  sanitizeDriftString,
} from './lib/upstream-drift.mjs';
import {
  DEFAULT_OPENCODE_DB_PATH,
  collectCodexTokenAnalytics,
  collectHubTokenAnalytics,
  collectOpenCodeTokenAnalytics,
  normalizeDateList,
  normalizeTokenRange,
  normalizeTokenScope,
  probeAgyTokenAnalytics,
  toGmt8DateKey,
} from './lib/token-analytics.mjs';

const VERSION = '1.0.0';
const DEFAULT_PORT = 48321;
const MAX_BODY_BYTES = 1024 * 1024;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_DIR = path.join(__dirname, 'ui');

const STATIC_UI_ASSETS = {
  '/hub.css': { file: 'hub.css', type: 'text/css; charset=utf-8' },
  '/hub.js': { file: 'hub.js', type: 'application/javascript; charset=utf-8' },
  '/logo.svg': { file: 'logo.svg', type: 'image/svg+xml; charset=utf-8' },
  '/logo-diag.svg': { file: 'logo-diag.svg', type: 'image/svg+xml; charset=utf-8' },
  '/logo-token.svg': { file: 'logo-token.svg', type: 'image/svg+xml; charset=utf-8' },
  '/logo-reset.svg': { file: 'logo-reset.svg', type: 'image/svg+xml; charset=utf-8' },
};

const EMBED_TARGET_PATTERN = Object.keys(EMBED_TARGETS).join('|');
const EMBED_API_RE = new RegExp(`^\\/api\\/embed\\/(${EMBED_TARGET_PATTERN})(\\/.*)?$`);
const EMBED_PRELOAD_RE = new RegExp(`^\\/embed\\/(${EMBED_TARGET_PATTERN})\\/preload\\.js$`);
const EMBED_PAGE_RE = new RegExp(`^\\/embed\\/(${EMBED_TARGET_PATTERN})(?:\\/(shell)?)?$`);
const EMBED_ASSET_RE = new RegExp(`^\\/embed\\/(${EMBED_TARGET_PATTERN})(\\/.+)$`);

function isValidEmbedProxyParams(targetId, targetPath) {
  return Boolean(EMBED_TARGETS[targetId] && targetPath.startsWith('/api/'));
}

const PAGE_ROUTES = new Set(['/', '/global', '/pane']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function isProtectedRoute(pathname) {
  return (
    pathname.startsWith('/api/hub/') ||
    pathname.startsWith('/api/reset-monitor') ||
    pathname.startsWith('/api/embed/') ||
    pathname.startsWith('/embed/')
  );
}

function isTrustedOrigin(origin) {
  if (!origin) return true;
  const trimmed = String(origin).trim();
  if (!trimmed) return true;
  return (
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(trimmed) ||
    /^(?:vscode-file|vscode-webview|antigravity|file):\/\//i.test(trimmed)
  );
}

function corsHeadersFor(req, pathname) {
  const origin = req?.headers?.origin ? String(req.headers.origin).trim() : '';
  if (isProtectedRoute(pathname)) {
    if (!origin) {
      return {
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        Vary: 'Origin',
      };
    }
    if (!isTrustedOrigin(origin)) {
      return { Vary: 'Origin' };
    }
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };
  }
  return CORS_HEADERS;
}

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

const GPT_PLAN_SUBTITLES = Object.freeze({
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  team: 'ChatGPT Team',
  enterprise: 'ChatGPT Enterprise',
  free: 'ChatGPT Free',
  edu: 'ChatGPT Edu',
  go: 'ChatGPT Go',
});

function capitalizePlanLabel(text) {
  const value = String(text ?? '').trim();
  if (!value) return '';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Format the live official subscription plan label for a platform.
 *
 * @param {string} platformKey
 * @param {unknown} rawPlanType
 * @param {{ hasOpenCodeKey?: boolean }} [options]
 * @returns {string | null}
 */
export function formatOfficialPlanSubtitle(platformKey, rawPlanType, { hasOpenCodeKey } = {}) {
  const key = String(platformKey ?? '').trim().toUpperCase();
  if (key === 'GPT') {
    const trimmed = String(rawPlanType ?? '').trim();
    const raw = trimmed.toLowerCase();
    if (!raw) return null;
    if (Object.prototype.hasOwnProperty.call(GPT_PLAN_SUBTITLES, raw)) {
      return GPT_PLAN_SUBTITLES[raw];
    }
    if (raw.startsWith('chatgpt ')) {
      const rest = trimmed.slice('chatgpt '.length).trim();
      const restLower = rest.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(GPT_PLAN_SUBTITLES, restLower)) {
        return GPT_PLAN_SUBTITLES[restLower];
      }
      return rest ? `ChatGPT ${capitalizePlanLabel(rest)}` : 'ChatGPT';
    }
    return capitalizePlanLabel(trimmed);
  }
  if (key === 'AGY') {
    const trimmed = String(rawPlanType ?? '').trim();
    const raw = trimmed.toLowerCase();
    if (!raw) return null;
    if (raw.startsWith('google ai ')) {
      const rest = trimmed.slice('google ai '.length).trim();
      return rest ? `Google AI ${capitalizePlanLabel(rest)}` : null;
    }
    return `Google AI ${capitalizePlanLabel(trimmed)}`;
  }
  if (key === 'OPC') {
    return hasOpenCodeKey === false ? 'OpenCode Zen' : 'OpenCode Go / Zen';
  }
  return null;
}

/**
 * Write an HTTP response with shared CORS and no-store headers.
 *
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {string} contentType
 * @param {string | Buffer} body
 */
function sendResponse(res, statusCode, contentType, body, extraHeaders = null, corsHeaders = CORS_HEADERS) {
  if (res.headersSent) {
    return;
  }
  const length = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body);
  res.writeHead(statusCode, {
    ...corsHeaders,
    'Content-Type': contentType,
    'Content-Length': length,
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

/**
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} body
 * @param {Record<string, string> | null} [extraHeaders]
 * @param {Record<string, string>} [corsHeaders]
 */
function sendJson(res, statusCode, body, extraHeaders = null, corsHeaders = CORS_HEADERS) {
  sendResponse(res, statusCode, 'application/json; charset=utf-8', JSON.stringify(body), extraHeaders, corsHeaders);
}

/**
 * @param {http.ServerResponse} res
 * @param {Record<string, string>} [corsHeaders]
 */
function sendOptions(res, corsHeaders = CORS_HEADERS) {
  if (res.headersSent) {
    return;
  }
  res.writeHead(204, corsHeaders);
  res.end();
}

/**
 * Read the raw request body into a Buffer with a hard size cap.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        req.pause();
        reject(httpError(400, 'body_too_large'));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    });
  });
}

/**
 * Read and parse a JSON request body with a hard size cap.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<unknown>}
 */
async function readJsonBody(req) {
  const raw = await readRawBody(req);
  const text = raw.toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, 'invalid_json');
  }
}

/**
 * Validate that a parsed request payload is a non-null plain object.
 *
 * @param {unknown} body
 * @returns {Record<string, unknown>}
 */
function assertJsonObjectBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'invalid_body');
  }
  return /** @type {Record<string, unknown>} */ (body);
}

/**
 * Create shared quota runtime state and business handlers so HTTP loopback
 * and Antigravity SidecarApp channels share one source of truth.
 *
 * @param {{
 *   dataDir?: string,
 *   codexDir?: string,
 *   fetchImpl?: typeof fetch,
 *   resetMonitorFetchImpl?: typeof fetch,
 *   execImpl?: (args: string[], timeoutMs: number) => Promise<string> | string,
 *   cacheTtlMs?: number,
 *   resetMonitorTtlMs?: number,
 *   resetMonitorTimeoutMs?: number,
 *   nowFn?: () => number,
 *   pluginsDir?: string,
 *   agyQuotaCachePath?: string,
 *   openCodeDbPath?: string,
 *   embedBackends?: Record<string, unknown>,
 *   embedFetchImpl?: typeof fetch,
 *   embedManager?: ReturnType<typeof createEmbedManager>
 * }} [options]
 */
function createQuotaRuntime(options = {}) {
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const dataDir =
    options.dataDir ||
    process.env.EXT_QUOTA_DATA_DIR ||
    path.resolve(__dirname, '../../data');

  const codexDir = options.codexDir;
  const agyQuotaCachePath = options.agyQuotaCachePath;
  const openCodeDbPath = options.openCodeDbPath;
  const fetchImpl = options.fetchImpl || fetch;
  const execImpl = options.execImpl;
  const cacheTtlMs =
    Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? options.cacheTtlMs
      : 30000;

  const store = createResetCardStore(path.join(dataDir, 'reset-cards.json'));
  const disablePricingSync =
    options.disableAutoSync === true || options.disablePricingSync === true;
  const pricingFetchFn =
    typeof options.pricingFetchImpl === 'function'
      ? options.pricingFetchImpl
      : disablePricingSync || typeof options.fetchImpl === 'function'
        ? null
        : typeof fetch === 'function'
          ? fetch
          : null;
  const pricingLiveSubExec =
    typeof options.liveSubExec === 'function'
      ? options.liveSubExec
      : disablePricingSync || typeof options.fetchImpl === 'function' || typeof options.pricingFetchImpl === 'function'
        ? null
        : undefined;
  const pricingRegistry =
    options.pricingRegistry ||
    createPricingRegistry({
      dataDir,
      nowFn,
      fetchFn: pricingFetchFn,
      codexDir,
      liveSubExec: pricingLiveSubExec,
      disableAutoSync: disablePricingSync || !pricingFetchFn,
    });
  const observedPricingModels = new Map();
  const snapshotPath = path.join(dataDir, 'quota-snapshot.json');
  const resetMonitor = createResetMonitor({
    filePath: path.join(dataDir, 'reset-monitor.json'),
    fetchImpl: options.resetMonitorFetchImpl || fetchImpl,
    nowFn,
    remoteTtlMs: options.resetMonitorTtlMs,
    timeoutMs: options.resetMonitorTimeoutMs,
  });
  const secretsPath = path.join(dataDir, 'secrets.local.json');
  const openCodeRetryDelayMs = options.openCodeRetryDelayMs;
  const embedManager =
    options.embedManager ||
    createEmbedManager({
      pluginsDir: options.pluginsDir,
      embedBackends: options.embedBackends,
      fetchImpl: options.embedFetchImpl,
      nowFn,
    });

  const upstreamHomeDir = options.homeDir || os.homedir();
  const upstreamGeminiDir = options.geminiDir || path.join(upstreamHomeDir, '.gemini');
  const upstreamPluginsRoot =
    options.pluginsRoot || options.pluginsDir || path.join(upstreamGeminiDir, 'config', 'plugins');
  const upstreamThemePatchDir =
    options.themePatchDir || path.join(upstreamGeminiDir, 'antigravity', 'theme-patch');
  const upstreamThemeUserDir = options.themeUserDir || path.join(upstreamThemePatchDir, 'user');
  const upstreamBaselinePath =
    options.upstreamBaselinePath || path.join(__dirname, 'lib', 'upstream-baseline.json');
  const upstreamDriftTtlMs =
    Number.isFinite(options.upstreamDriftTtlMs) && options.upstreamDriftTtlMs >= 0
      ? options.upstreamDriftTtlMs
      : 5 * 60 * 1000;
  const runUpstreamDriftCheck =
    typeof options.checkUpstreamDriftImpl === 'function' ? options.checkUpstreamDriftImpl : checkUpstreamDrift;
  const runUpstreamDriftAccept =
    typeof options.acceptUpstreamBaselineImpl === 'function'
      ? options.acceptUpstreamBaselineImpl
      : acceptUpstreamBaseline;
  const explicitSourceBaselinePath =
    options.sourceBaselinePath || process.env.EXT_QUOTA_SOURCE_BASELINE_PATH || '';
  let upstreamDriftCache = null;

  function resolveSourceBaselinePath() {
    if (explicitSourceBaselinePath) {
      return path.resolve(String(explicitSourceBaselinePath));
    }
    try {
      const originPath = path.join(dataDir, 'install-origin.json');
      const parsed = JSON.parse(fs.readFileSync(originPath, 'utf8'));
      if (parsed && typeof parsed.sourceBaselinePath === 'string' && parsed.sourceBaselinePath.trim()) {
        return path.resolve(parsed.sourceBaselinePath);
      }
    } catch {
      // Missing or invalid install-origin.json: no source sync target.
    }
    return null;
  }

  const MAX_DISK_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
  const MAX_TOKENS_CACHE_ENTRIES = 64;

  function sanitizeLiveError(rawError, apiKey = '') {
    if (!rawError) return '';
    let text = String(rawError);
    if (apiKey) {
      text = text.split(apiKey).join('[REDACTED]');
    }
    text = text.replace(/\bBearer\s+[^\s,'";]+/gi, 'Bearer [REDACTED]');
    text = text.replace(/\bAuthorization\s*[:=]\s*[^\r\n,;]+/gi, 'Authorization: [REDACTED]');
    text = text.replace(/\b(?:sk-ant-|sk-|oc_sk_|ghp_|AIza)[A-Za-z0-9_-]{6,}/g, '[REDACTED]');
    return text.slice(0, 200);
  }

  function readApiKey() {
    try {
      const raw = fs.readFileSync(secretsPath, 'utf8');
      const parsed = JSON.parse(raw);
      return typeof parsed?.opencodeGoApiKey === 'string'
        ? parsed.opencodeGoApiKey.trim()
        : '';
    } catch {
      return '';
    }
  }

  function sanitizeSnapshotSource(src, apiKey = '') {
    if (!src || typeof src !== 'object') return src;
    const out = { ...src };
    if (typeof out.error === 'string') {
      out.error = sanitizeLiveError(out.error, apiKey);
    }
    if (typeof out.liveError === 'string') {
      out.liveError = sanitizeLiveError(out.liveError, apiKey);
    }
    return out;
  }

  function isWithinLkgAge(staleAtIso, fallbackAtMs, now) {
    const parsed = staleAtIso ? Date.parse(String(staleAtIso)) : Number.NaN;
    const baseMs = Number.isFinite(parsed) ? parsed : Number(fallbackAtMs);
    if (!Number.isFinite(baseMs)) return false;
    const age = now - baseMs;
    return age <= MAX_DISK_SNAPSHOT_AGE_MS && age >= -60_000;
  }

  function rolloverIsoWindow(resetsAt, now = Number(nowFn())) {
    if (!resetsAt) return false;
    const ms = Date.parse(String(resetsAt));
    return Number.isFinite(ms) && ms <= now;
  }

  function cloneGoWithRollover(go, now) {
    if (!go || typeof go !== 'object') return go;
    const fixWin = (w) => {
      if (!w || typeof w !== 'object') return w;
      if (w.resetsAt) {
        const ms = Date.parse(String(w.resetsAt));
        if (Number.isFinite(ms) && ms <= now) {
          return { ...w, usedPct: 0, remPct: 100, resetsAt: null };
        }
      }
      return { ...w };
    };
    return {
      ...go,
      rolling: fixWin(go.rolling),
      weekly: fixWin(go.weekly),
      monthly: fixWin(go.monthly),
    };
  }

  function cloneGptWithRollover(gpt, now) {
    if (!gpt || typeof gpt !== 'object') return gpt;
    const out = { ...gpt };
    let rolledAny = false;
    if (out.reset5hAt && rolloverIsoWindow(out.reset5hAt, now)) {
      out.rem5h = 100;
      out.reset5hAt = null;
      rolledAny = true;
    }
    if (out.reset7dAt && rolloverIsoWindow(out.reset7dAt, now)) {
      out.rem7d = 100;
      out.reset7dAt = null;
      rolledAny = true;
    }
    if (rolledAny && out.reset5hAt === null && out.reset7dAt === null) {
      out.rateLimitReached = false;
    }
    if (out.observedAt) {
      const obsMs = Date.parse(String(out.observedAt));
      if (Number.isFinite(obsMs)) {
        out.staleMin = Math.max(0, Math.round((now - obsMs) / 60000));
      }
    }
    return out;
  }

  function rolloverCoreSnapshot(core, now, apiKey = '') {
    if (!core || typeof core !== 'object') return core;
    const gpt = core.gpt?.ok
      ? isWithinLkgAge(core.gpt.staleAt, core.at, now)
        ? cloneGptWithRollover(core.gpt, now)
        : { ok: false, error: sanitizeLiveError(core.gpt.liveError || core.gpt.error || 'unavailable', apiKey) || 'unavailable' }
      : sanitizeSnapshotSource(core.gpt, apiKey);
    const go = core.opc?.go?.ok
      ? isWithinLkgAge(core.opc.go.staleAt, core.at, now)
        ? cloneGoWithRollover(core.opc.go, now)
        : { ok: false, error: sanitizeLiveError(core.opc.go.liveError || core.opc.go.error || 'offline', apiKey) || 'offline' }
      : sanitizeSnapshotSource(core.opc?.go, apiKey);
    const zen = core.opc?.zen?.ok
      ? isWithinLkgAge(core.opc.zen.staleAt, core.at, now)
        ? core.opc.zen
        : { ok: false, dailyRequests: null, weeklyRequests: null, monthlyRequests: null, todayTokens: null, todaySteps: null, weeklySteps: null, monthlySteps: null, weeklyTokens: null, monthlyTokens: null }
      : core.opc?.zen;
    const opc = core.opc
      ? {
          ...core.opc,
          ok: Boolean(go?.ok || zen?.ok),
          go,
          zen,
          rem5h: go?.ok ? go.rolling?.remPct ?? null : null,
          reset5hAt: go?.ok ? go.rolling?.resetsAt ?? null : null,
          rem7d: go?.ok ? go.weekly?.remPct ?? null : null,
          reset7dAt: go?.ok ? go.weekly?.resetsAt ?? null : null,
        }
      : core.opc;
    return { ...core, gpt, opc };
  }

  const SNAPSHOT_SCHEMA_VERSION = 2;

  function readDiskSnapshot(apiKey = '') {
    try {
      const raw = fs.readFileSync(snapshotPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        (parsed.version !== 1 && parsed.version !== SNAPSHOT_SCHEMA_VERSION) ||
        !Number.isFinite(parsed.at)
      ) {
        return null;
      }
      if (!parsed.gpt || typeof parsed.gpt !== 'object' || !parsed.opc || typeof parsed.opc !== 'object') {
        return null;
      }
      const now = Number(nowFn());
      if (!isWithinLkgAge(null, parsed.at, now)) {
        return null;
      }
      const gpt =
        parsed.gpt.ok && isWithinLkgAge(parsed.gpt.staleAt, parsed.at, now)
          ? sanitizeSnapshotSource(parsed.gpt, apiKey)
          : {
              ok: false,
              error: sanitizeLiveError(parsed.gpt.liveError || parsed.gpt.error || 'unavailable', apiKey) || 'unavailable',
            };
      const go =
        parsed.opc.go?.ok && isWithinLkgAge(parsed.opc.go.staleAt, parsed.at, now)
          ? sanitizeSnapshotSource(parsed.opc.go, apiKey)
          : {
              ok: false,
              error: sanitizeLiveError(parsed.opc.go?.liveError || parsed.opc.go?.error || 'offline', apiKey) || 'offline',
            };
      const zen =
        parsed.opc.zen?.ok && isWithinLkgAge(parsed.opc.zen.staleAt, parsed.at, now)
          ? sanitizeSnapshotSource(parsed.opc.zen, apiKey)
          : { ok: false, dailyRequests: null, weeklyRequests: null, monthlyRequests: null, todayTokens: null, todaySteps: null, weeklySteps: null, monthlySteps: null, weeklyTokens: null, monthlyTokens: null };
      if (!gpt.ok && !go.ok && !zen.ok) {
        return null;
      }
      return {
        at: parsed.at,
        gpt,
        opc: {
          ...parsed.opc,
          ok: Boolean(go.ok || zen.ok),
          go,
          zen,
          rem5h: go.ok ? go.rolling?.remPct ?? null : null,
          reset5hAt: go.ok ? go.rolling?.resetsAt ?? null : null,
          rem7d: go.ok ? go.weekly?.remPct ?? null : null,
          reset7dAt: go.ok ? go.weekly?.resetsAt ?? null : null,
        },
        hydratedFromDisk: true,
        staleSchema: parsed.version < SNAPSHOT_SCHEMA_VERSION,
      };
    } catch {
      return null;
    }
  }

  function writeDiskSnapshot(core, apiKey = '') {
    if (!core || (!core.gpt?.ok && !core.opc?.go?.ok && !core.opc?.zen?.ok)) {
      return;
    }
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const opc = core.opc && typeof core.opc === 'object'
        ? {
            ...core.opc,
            go: sanitizeSnapshotSource(core.opc.go, apiKey),
            zen: sanitizeSnapshotSource(core.opc.zen, apiKey),
          }
        : core.opc;
      const payload = JSON.stringify({
        version: SNAPSHOT_SCHEMA_VERSION,
        at: core.at,
        gpt: sanitizeSnapshotSource(core.gpt, apiKey),
        opc,
      });
      const tmp = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, snapshotPath);
    } catch {
      // Never block quota serving when snapshot persistence fails.
    }
  }

  function mergeWithLastGood(prev, next, now, apiKey = '') {
    if (!prev) return next;
    const prevAtIso = new Date(prev.at).toISOString();

    let gpt = next.gpt;
    if (!gpt?.ok && prev.gpt?.ok && isWithinLkgAge(prev.gpt.staleAt, prev.at, now)) {
      const liveMask = typeof next.gpt?.accountEmailMask === 'string' ? next.gpt.accountEmailMask : null;
      const prevMask = typeof prev.gpt?.accountEmailMask === 'string' ? prev.gpt.accountEmailMask : null;
      const switchedAccount = Boolean(liveMask && prevMask && liveMask !== prevMask);
      if (!switchedAccount) {
        const rolledGpt = cloneGptWithRollover(prev.gpt, now);
        gpt = {
          ...rolledGpt,
          accountEmailMask: liveMask,
          ok: true,
          stale: true,
          staleAt: prev.gpt.staleAt || prevAtIso,
          liveError: sanitizeLiveError(next.gpt?.error || 'unavailable', apiKey) || 'unavailable',
        };
      }
    }

    const nextGo = next.opc?.go;
    const prevGo = prev.opc?.go;
    let mergedGo = nextGo;
    if (!nextGo?.ok && prevGo?.ok && isWithinLkgAge(prevGo.staleAt, prev.at, now)) {
      const rolledGo = cloneGoWithRollover(prevGo, now);
      mergedGo = {
        ...rolledGo,
        ok: true,
        stale: true,
        staleAt: prevGo.staleAt || prevAtIso,
        liveError: sanitizeLiveError(nextGo?.error || 'offline', apiKey) || 'offline',
      };
    } else if (!nextGo?.ok && nextGo?.error) {
      mergedGo = { ...nextGo, error: sanitizeLiveError(nextGo.error, apiKey) };
    }

    const nextZen = next.opc?.zen;
    const prevZen = prev.opc?.zen;
    let mergedZen = nextZen;
    if (!nextZen?.ok && prevZen?.ok && isWithinLkgAge(prevZen.staleAt, prev.at, now)) {
      mergedZen = {
        ...prevZen,
        ok: true,
        stale: true,
        staleAt: prevZen.staleAt || prevAtIso,
      };
    }

    const opc = {
      ok: Boolean(mergedGo?.ok || mergedZen?.ok),
      go: mergedGo,
      zen: mergedZen,
      rem5h: mergedGo?.ok ? mergedGo.rolling?.remPct ?? null : null,
      reset5hAt: mergedGo?.ok ? mergedGo.rolling?.resetsAt ?? null : null,
      rem7d: mergedGo?.ok ? mergedGo.weekly?.remPct ?? null : null,
      reset7dAt: mergedGo?.ok ? mergedGo.weekly?.resetsAt ?? null : null,
    };

    return {
      at: next.at,
      gpt,
      opc,
    };
  }

  const initialDiskSnapshot = readDiskSnapshot(readApiKey());
  /** @type {{ at: number, gpt: unknown, opc: unknown, hydratedFromDisk?: boolean } | null} */
  let cache = initialDiskSnapshot;
  /** @type {{ at: number, gpt: unknown, opc: unknown } | null} */
  let lastGood = initialDiskSnapshot
    ? { at: initialDiskSnapshot.at, gpt: initialDiskSnapshot.gpt, opc: initialDiskSnapshot.opc }
    : null;
  /** @type {Promise<{ at: number, gpt: unknown, opc: unknown }> | null} */
  let inflightQuotaPromise = null;
  let quotaProbeEpoch = 0;
  let quotaAppliedEpoch = 0;
  /** @type {{ at: number, payload: unknown } | null} */
  let agyOverviewCache = null;
  /** @type {Promise<unknown> | null} */
  let inflightAgyOverviewPromise = null;
  let agyProbeEpoch = 0;
  let agyAppliedEpoch = 0;
  /** @type {Map<string, { at: number, epoch: number, payload: unknown, pricingVersion: number }>} */
  const tokensCache = new Map();
  let tokensRequestEpoch = 0;
  let mutationVersion = 0;
  let lastSeenPricingVersion = -1;

  /**
   * Placeholder comment kept; readApiKey moved above readDiskSnapshot.
   */

  /**
   * @param {number} [now]
   */
  function decoratedCards(now = Number(nowFn())) {
    return decorateCards(store.list(), now);
  }

  /**
   * @param {number} now
   * @param {string} apiKey
   */
  function startQuotaProbe(now, apiKey) {
    const myEpoch = ++quotaProbeEpoch;
    const job = (async () => {
      const [codexResult, opc] = await Promise.all([
        Promise.resolve()
          .then(() => probeCodexWithRaw({ codexDir, nowMs: now }))
          .catch((err) => ({
            snapshot: { ok: false, error: sanitizeLiveError(err?.message || 'codex_error', apiKey) },
            rawWindows: null,
          })),
        probeOpenCode({
          apiKey,
          fetchImpl,
          execImpl,
          nowMs: now,
          ...(openCodeRetryDelayMs !== undefined ? { retryDelayMs: openCodeRetryDelayMs } : {}),
        }),
      ]);
      const gpt = codexResult.snapshot;
      try {
        resetMonitor.observeCodexSnapshot(
          codexResult.rawWindows ? { ...gpt, rawWindows: codexResult.rawWindows } : gpt,
          now,
        );
      } catch {
        // Never block /api/quota when reset-monitor persistence fails.
      }
      const finishedNow = Number(nowFn());
      const rawNext = { at: finishedNow, gpt, opc };
      if (myEpoch < quotaAppliedEpoch) {
        return cache || rawNext;
      }
      quotaAppliedEpoch = myEpoch;
      const merged = mergeWithLastGood(lastGood || cache, rawNext, finishedNow, apiKey);
      cache = merged;
      if (gpt?.ok || opc?.go?.ok || opc?.zen?.ok) {
        lastGood = merged;
        writeDiskSnapshot(merged, apiKey);
      }
      return merged;
    })().finally(() => {
      if (inflightQuotaPromise === job) {
        inflightQuotaPromise = null;
      }
    });
    inflightQuotaPromise = job;
    return job;
  }

  /**
   * @param {boolean} [force]
   * @param {{ allowStale?: boolean }} [options]
   */
  async function getQuota(force = false, { allowStale = false } = {}) {
    const now = Number(nowFn());
    const apiKey = readApiKey();

    let core;
    if (!force && cache && !cache.hydratedFromDisk && !cache.staleSchema && now - cache.at < cacheTtlMs) {
      core = rolloverCoreSnapshot(cache, now, apiKey);
    } else if (!force && allowStale && cache) {
      core = rolloverCoreSnapshot(cache, now, apiKey);
      if (!inflightQuotaPromise) {
        void startQuotaProbe(now, apiKey).catch(() => {});
      }
    } else if (!force && inflightQuotaPromise) {
      core = rolloverCoreSnapshot(await inflightQuotaPromise, now, apiKey);
    } else {
      core = rolloverCoreSnapshot(await startQuotaProbe(now, apiKey), now, apiKey);
    }

    const postProbeNow = Number(nowFn());
    let upcomingResets = { gpt: null, agy: null };
    try {
      upcomingResets = resetMonitor.getUpcomingDirectResets({
        nowMs: postProbeNow,
        planTypes: { gpt: core.gpt?.planType ?? null, agy: null },
      });
    } catch {
      upcomingResets = { gpt: null, agy: null };
    }

    // Trigger non-blocking real-time brand logo refresh for sidebar-only users
    // (respects 24h TTL & 15m backoff when force=false; refreshes on manual force).
    if (
      !disablePricingSync &&
      pricingRegistry &&
      typeof pricingRegistry.ensureBrandLogosFresh === 'function'
    ) {
      void Promise.resolve(pricingRegistry.ensureBrandLogosFresh({ nowMs: now, force }))
        .then(() => syncPricingMutationVersion())
        .catch(() => {});
    }

    return {
      ok: true,
      fetchedAt: new Date(core.at).toISOString(),
      gpt: core.gpt,
      opc: core.opc,
      brandLogos: pricingRegistry.getBrandLogos().platforms,
      resetCards: decoratedCards(postProbeNow),
      upcomingResets,
      meta: { hasOpenCodeKey: Boolean(apiKey) },
    };
  }

  function startAgyOverviewProbe(now, force) {
    const myEpoch = ++agyProbeEpoch;
    const job = probeAgyOverview({
      embedManager,
      agyQuotaCachePath,
      nowMs: now,
      force,
    })
      .then((payload) => {
        if (myEpoch >= agyAppliedEpoch) {
          agyAppliedEpoch = myEpoch;
          agyOverviewCache = { at: Number(nowFn()), payload };
        }
        return agyOverviewCache?.payload ?? payload;
      })
      .catch(() => agyOverviewCache?.payload ?? null)
      .finally(() => {
        if (inflightAgyOverviewPromise === job) {
          inflightAgyOverviewPromise = null;
        }
      });
    inflightAgyOverviewPromise = job;
    return job;
  }

  async function getAgyOverviewCached({ force = false, allowStale = false, now = Number(nowFn()) } = {}) {
    if (!force && agyOverviewCache && now - agyOverviewCache.at < cacheTtlMs) {
      return agyOverviewCache.payload;
    }
    if (!force && allowStale && agyOverviewCache) {
      if (!inflightAgyOverviewPromise) {
        void startAgyOverviewProbe(now, false);
      }
      return agyOverviewCache.payload;
    }
    if (!force && inflightAgyOverviewPromise) {
      return inflightAgyOverviewPromise;
    }
    return startAgyOverviewProbe(now, force);
  }

  function listResetCards() {
    return {
      ok: true,
      cards: decoratedCards(Number(nowFn())),
    };
  }

  /**
   * @param {unknown} body
   */
  function addResetCard(body) {
    const card = store.add(assertJsonObjectBody(body));
    return {
      ok: true,
      card,
      cards: decoratedCards(Number(nowFn())),
    };
  }

  /**
   * @param {string} id
   * @param {unknown} body
   */
  function updateResetCard(id, body) {
    const card = store.update(id, assertJsonObjectBody(body));
    return {
      ok: true,
      card,
      cards: decoratedCards(Number(nowFn())),
    };
  }

  /**
   * @param {string} id
   */
  function removeResetCard(id) {
    store.remove(id);
    return {
      ok: true,
      cards: decoratedCards(Number(nowFn())),
    };
  }

  /**
   * @param {unknown} body
   */
  function updateResetCardFromBody(body) {
    const obj = assertJsonObjectBody(body);
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) {
      throw httpError(400, 'card_id_required');
    }
    return updateResetCard(id, obj);
  }

  /**
   * @param {unknown} body
   */
  function removeResetCardFromBody(body) {
    const obj = assertJsonObjectBody(body);
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) {
      throw httpError(400, 'card_id_required');
    }
    return removeResetCard(id);
  }

  /**
   * @param {{ platform?: string, force?: boolean, month?: string | null }} [params]
   */
  async function getResetMonitor({ platform = 'codex', force = false, month = null } = {}) {
    const now = Number(nowFn());
    const platformKey = normalizeResetPlatform(platform);
    if (platformKey === 'codex') {
      const codexResult = probeCodexWithRaw({ codexDir, nowMs: now });
      try {
        resetMonitor.observeCodexSnapshot(
          codexResult.rawWindows
            ? { ...codexResult.snapshot, rawWindows: codexResult.rawWindows }
            : codexResult.snapshot,
          now,
        );
      } catch {
        // Preserve read availability even if local observation persistence fails.
      }
      return resetMonitor.getSnapshot({ platform: platformKey, force, month, nowMs: now });
    }

    const [snapshot, agy] = await Promise.all([
      resetMonitor.getSnapshot({ platform: platformKey, force, month, nowMs: now }),
      probeAgyOverview({ embedManager, agyQuotaCachePath, nowMs: now, force: false }).catch(
        () => null,
      ),
    ]);
    return {
      ...snapshot,
      bankedResetsCount: agy?.bankedResetsCount ?? 0,
      bankedResets: Array.isArray(agy?.bankedResets) ? agy.bankedResets : [],
    };
  }

  /**
   * @param {unknown} body
   * @param {string | null} [queryMonth]
   * @param {string | null} [queryPlatform]
   */
  async function refreshResetMonitor(body, queryMonth = null, queryPlatform = null) {
    let parsed = {};
    if (body !== undefined && body !== null) {
      parsed = assertJsonObjectBody(body);
    }
    const month =
      (typeof parsed.month === 'string' && parsed.month.trim()) ||
      (typeof queryMonth === 'string' && queryMonth.trim()) ||
      null;
    const platform =
      (typeof parsed.platform === 'string' && parsed.platform.trim()) ||
      (typeof queryPlatform === 'string' && queryPlatform.trim()) ||
      'codex';
    return getResetMonitor({ platform, force: true, month });
  }

  /**
   * @param {string} id
   * @param {unknown} body
   */
  function setLocalResetEventDismissed(id, body) {
    const obj = assertJsonObjectBody(body);
    const event = resetMonitor.setLocalEventDismissed(id, obj.dismissed);
    return { ok: true, event };
  }

  /**
   * @param {unknown} body
   */
  function setLocalResetEventDismissedFromBody(body) {
    const obj = assertJsonObjectBody(body);
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) {
      throw httpError(400, 'local_event_id_required');
    }
    return setLocalResetEventDismissed(id, obj);
  }

  function normalizeObservedPlatform(platform = '') {
    const raw = typeof platform === 'string' ? platform.trim() : '';
    if (!raw) return '';
    if (/^agy\b|antigravity/i.test(raw)) return 'AGY';
    if (/^gpt\b|codex/i.test(raw) || /^openai$/i.test(raw)) return 'GPT';
    if (/^opc\b|^opencode/i.test(raw)) return 'OPC';
    return raw;
  }

  function rememberActivePricingModel(id, platform = '') {
    const rawId = typeof id === 'string' ? id.trim() : '';
    if (!rawId) return;
    const plat = normalizeObservedPlatform(platform);
    observedPricingModels.set(`${rawId}\u0000${plat}`, {
      id: rawId,
      ...(plat ? { platform: plat } : {}),
    });
  }

  function currentPricingVersion() {
    try {
      if (pricingRegistry && typeof pricingRegistry.getPricingVersion === 'function') {
        return Number(pricingRegistry.getPricingVersion()) || 0;
      }
      return Number(pricingRegistry?.pricingVersion) || 0;
    } catch {
      return 0;
    }
  }

  function syncPricingMutationVersion() {
    const pv = currentPricingVersion();
    if (pv !== lastSeenPricingVersion) {
      lastSeenPricingVersion = pv;
      mutationVersion += 1;
      // Pricing changed: cached analytics responses are now stale.
      tokensCache.clear();
    }
    return pv;
  }

  function triggerPricingRefresh(now) {
    if (disablePricingSync || !pricingRegistry || typeof pricingRegistry.ensureFresh !== 'function') {
      return;
    }
    try {
      Promise.resolve(pricingRegistry.ensureFresh({ nowMs: now }))
        .then(() => {
          syncPricingMutationVersion();
        })
        .catch(() => {});
    } catch {
      // Pricing refresh is optional; never block requests.
    }
  }

  /**
   * @param {{ force?: boolean }} [params]
   */
  async function getHubPricing({ force = false } = {}) {
    const now = Number(nowFn());
    if (force) {
      try {
        await pricingRegistry.refresh({ force: true, nowMs: now });
      } catch {
        // Offline fallback: keep baseline/cache snapshot.
      }
      syncPricingMutationVersion();
    } else {
      triggerPricingRefresh(now);
      syncPricingMutationVersion();
    }
    const ver = mutationVersion;
    const pricingVersionAtStart = currentPricingVersion();

    const activeMap = new Map(observedPricingModels);
    const addActive = (id, platform = '') => {
      const rawId = typeof id === 'string' ? id.trim() : '';
      if (!rawId) return;
      const plat = normalizeObservedPlatform(platform);
      activeMap.set(`${rawId}\u0000${plat}`, {
        id: rawId,
        ...(plat ? { platform: plat } : {}),
      });
    };

    try {
      const codex = collectCodexTokenAnalytics({
        codexDir,
        dataDir,
        nowMs: now,
        pricingRegistry,
      });
      for (const record of codex?.records || []) {
        addActive(record.model, 'GPT');
      }
    } catch {
      // ignore collector failure
    }
    const effectiveOpenCodeDbPath = openCodeDbPath || DEFAULT_OPENCODE_DB_PATH;
    if (effectiveOpenCodeDbPath && fs.existsSync(effectiveOpenCodeDbPath)) {
      try {
        const opc = await collectOpenCodeTokenAnalytics({
          openCodeDbPath: effectiveOpenCodeDbPath,
          execImpl,
          range: 'all',
          nowMs: now,
          pricingRegistry,
        });
        for (const record of opc?.records || []) {
          if (record.isRangeAggregate) continue;
          addActive(record.model, record.pool || record.tier || 'OPC');
        }
      } catch {
        // ignore collector failure
      }
    }
    if (embedManager) {
      try {
        const agy = await probeAgyTokenAnalytics({
          embedManager,
          range: '30d',
          nowMs: now,
          pricingRegistry,
        });
        if (agy?.available && Array.isArray(agy.models)) {
          for (const entry of agy.models) {
            addActive(entry?.model, entry?.platform || 'AGY');
          }
        }
      } catch {
        // ignore AGY failure
      }
    }

    let liveGptPlanType = cache?.gpt?.planType ?? null;
    if (!liveGptPlanType) {
      try {
        const codexSnap = await probeCodex({ codexDir, nowMs: now });
        liveGptPlanType = codexSnap?.planType ?? null;
      } catch {
        liveGptPlanType = null;
      }
    }
    let liveAgyTier = agyOverviewCache?.payload?.tier ?? null;
    if (!liveAgyTier && agyQuotaCachePath) {
      try {
        if (fs.existsSync(agyQuotaCachePath)) {
          const parsedAgy = JSON.parse(fs.readFileSync(agyQuotaCachePath, 'utf8'));
          liveAgyTier =
            parsedAgy?.tier ??
            parsedAgy?.user?.tier ??
            parsedAgy?.planType ??
            parsedAgy?.plan ??
            null;
        }
      } catch {
        liveAgyTier = null;
      }
    }

    const planSubtitles = {
      GPT: formatOfficialPlanSubtitle('GPT', liveGptPlanType),
      AGY: formatOfficialPlanSubtitle('AGY', liveAgyTier),
      OPC: formatOfficialPlanSubtitle('OPC', null, { hasOpenCodeKey: Boolean(readApiKey()) }),
    };
    const snapshot = pricingRegistry.getCatalogSnapshot({
      activeModels: [...activeMap.values()],
      nowMs: now,
      planSubtitles,
    });
    if (
      ver === mutationVersion &&
      pricingVersionAtStart === currentPricingVersion()
    ) {
      // Only remember active models when no mutation/pricing update raced us.
      for (const entry of snapshot.activeModels || []) {
        const rawId = typeof entry?.id === 'string' ? entry.id.trim() : '';
        if (!rawId) continue;
        const plat = typeof entry?.platform === 'string' ? entry.platform.trim() : '';
        if (plat) rememberActivePricingModel(rawId, plat);
      }
    }
    let fx = { rate: 7.25, mode: 'fallback', stale: true };
    try {
      fx = await resolveAgyFx(embedManager, { force: false, nowMs: now });
    } catch {
      // keep fallback FX
    }
    return { ...snapshot, fx };
  }

  function scrubUpstreamDriftPaths(value) {
    const needles = [
      upstreamBaselinePath,
      upstreamHomeDir,
      upstreamGeminiDir,
      upstreamPluginsRoot,
      upstreamThemePatchDir,
      upstreamThemeUserDir,
    ].filter((item) => typeof item === 'string' && item.length > 0);
    const replaceString = (input) => {
      let out = String(input);
      for (const needle of needles) {
        if (out.includes(needle)) out = out.split(needle).join('[redacted-path]');
        const escaped = needle.replace(/\\/g, '\\\\');
        if (escaped !== needle && out.includes(escaped)) {
          out = out.split(escaped).join('[redacted-path]');
        }
        const posix = needle.replace(/\\/g, '/');
        if (posix !== needle && out.includes(posix)) out = out.split(posix).join('[redacted-path]');
      }
      out = out.replace(/[A-Za-z]:\\{1,2}Users\\{1,2}[^\s"'`,;)]+/g, '[redacted-path]');
      out = out.replace(/\/(?:Users|home)\/[^\s"'`,;)]+/g, '[redacted-path]');
      out = sanitizeDriftString(out);
      return out;
    };
    const visit = (node) => {
      if (typeof node === 'string') return replaceString(node);
      if (Array.isArray(node)) return node.map(visit);
      if (node && typeof node === 'object') {
        const out = {};
        for (const [key, val] of Object.entries(node)) out[key] = visit(val);
        return out;
      }
      return node;
    };
    return visit(value);
  }

  function computeDriftSnapshotToken(pluginList) {
    const canonical = (Array.isArray(pluginList) ? pluginList : [])
      .map((p) => ({
        id: String(p?.id || ''),
        installed: Boolean(p?.installed),
        status: String(p?.status || ''),
        versionBefore: p?.versionBefore ?? null,
        versionAfter: p?.versionAfter ?? null,
        changedSurfaces: Array.isArray(p?.changedSurfaces)
          ? p.changedSurfaces.map((s) => ({
              id: String(s?.id || ''),
              hashAfter: s?.hashAfter ?? null,
              presentAfter: s?.presentAfter ?? null,
            }))
          : [],
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 16);
  }

  /**
   * Strictly read-only upstream fingerprint drift summary with a 5-minute
   * in-memory cache. Never mutates baseline or third-party plugin files.
   *
   * @param {{ force?: boolean }} [params]
   */
  async function getHubUpstreamDrift({ force = false } = {}) {
    const rawNow = Number(nowFn());
    const now = Number.isFinite(rawNow) ? rawNow : Date.now();
    if (
      !force &&
      upstreamDriftCache &&
      now >= upstreamDriftCache.at &&
      now - upstreamDriftCache.at < upstreamDriftTtlMs
    ) {
      return { ...upstreamDriftCache.payload, cached: true };
    }

    let payload;
    try {
      const raw = await Promise.resolve(
        runUpstreamDriftCheck({
          baselinePath: upstreamBaselinePath,
          homeDir: upstreamHomeDir,
          geminiDir: upstreamGeminiDir,
          pluginsRoot: upstreamPluginsRoot,
          themePatchDir: upstreamThemePatchDir,
          themeUserDir: upstreamThemeUserDir,
          nowFn,
        }),
      );
      const pluginList = raw?.plugins
        ? Array.isArray(raw.plugins)
          ? raw.plugins
          : Object.values(raw.plugins)
        : [];
      const snapshotToken = computeDriftSnapshotToken(pluginList);
      payload = scrubUpstreamDriftPaths({
        ok: true,
        readOnly: true,
        canAcceptBaseline: true,
        schemaVersion: raw?.schemaVersion ?? 1,
        status: raw?.status || 'error',
        snapshotToken,
        baselineUpdatedAt: raw?.baselineUpdatedAt ?? null,
        checkedAt: raw?.checkedAt ?? null,
        summary: raw?.summary ?? {
          totalPlugins: 3,
          installedCount: 0,
          cleanCount: 0,
          driftedCount: 0,
          notInstalledCount: 0,
        },
        plugins: pluginList,
        reportText: typeof raw?.reportText === 'string' ? raw.reportText : '',
        copyPrompt: typeof raw?.copyPrompt === 'string' ? raw.copyPrompt : '',
      });
    } catch {
      return {
        ok: false,
        readOnly: true,
        canAcceptBaseline: true,
        status: 'error',
        error: 'drift_check_failed',
        summary: {
          totalPlugins: 3,
          installedCount: 0,
          cleanCount: 0,
          driftedCount: 0,
          notInstalledCount: 0,
        },
        plugins: [],
        reportText: '',
        copyPrompt: '',
        cached: false,
      };
    }

    upstreamDriftCache = { at: now, payload };
    return { ...payload, cached: false };
  }

  /**
   * Accept the current upstream fingerprint snapshot as the new baseline.
   * Only writes upstream-baseline.json (plus the existing repo baseline when
   * install-origin.json points at a safe path), never third-party plugins.
   *
   * @param {Record<string, unknown>} [body]
   */
  async function acceptHubUpstreamBaseline(body = {}) {
    if (!body || body.confirm !== true) {
      throw httpError(400, 'confirmation_required');
    }

    const expectedToken =
      typeof body.expectedSnapshotToken === 'string' && body.expectedSnapshotToken.trim()
        ? body.expectedSnapshotToken.trim()
        : '';
    if (expectedToken) {
      const liveCheck = await getHubUpstreamDrift({ force: true });
      if (!liveCheck || liveCheck.ok !== true) {
        throw httpError(500, 'drift_check_failed');
      }
      if (liveCheck.snapshotToken !== expectedToken) {
        const conflictErr = httpError(409, 'snapshot_changed');
        conflictErr.payload = scrubUpstreamDriftPaths({
          ok: false,
          error: 'snapshot_changed',
          drift: liveCheck,
        });
        throw conflictErr;
      }
    }

    let raw;
    try {
      raw = await Promise.resolve(
        runUpstreamDriftAccept({
          baselinePath: upstreamBaselinePath,
          homeDir: upstreamHomeDir,
          geminiDir: upstreamGeminiDir,
          pluginsRoot: upstreamPluginsRoot,
          themePatchDir: upstreamThemePatchDir,
          themeUserDir: upstreamThemeUserDir,
          nowFn,
        }),
      );
    } catch (err) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      throw httpError(500, code ? `accept_baseline_write_failed:${code}` : 'accept_baseline_write_failed');
    }
    if (!raw || raw.ok !== true) {
      throw httpError(400, sanitizeDriftString(raw?.error || raw?.reason || 'accept_baseline_failed'));
    }

    let sourceBaselineSynced = false;
    let sourceBaselineSyncStatus = 'skipped';
    try {
      const sourcePath = resolveSourceBaselinePath();
      if (
        sourcePath &&
        path.basename(sourcePath) === 'upstream-baseline.json' &&
        path.resolve(sourcePath) !== path.resolve(upstreamBaselinePath) &&
        fs.existsSync(upstreamBaselinePath) &&
        fs.existsSync(sourcePath) &&
        assertSafeBaselineWritePath(sourcePath, {
          pluginsRoot: upstreamPluginsRoot,
          themePatchDir: upstreamThemePatchDir,
        }).ok === true
      ) {
        const nextText = fs.readFileSync(upstreamBaselinePath, 'utf8');
        const existingText = fs.readFileSync(sourcePath, 'utf8');
        if (nextText === existingText) {
          sourceBaselineSyncStatus = 'unchanged';
        } else {
          const tmpPath = `${sourcePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
          try {
            fs.writeFileSync(tmpPath, nextText, 'utf8');
            fs.renameSync(tmpPath, sourcePath);
            sourceBaselineSynced = true;
            sourceBaselineSyncStatus = 'synced';
          } catch {
            sourceBaselineSyncStatus = 'failed';
            try {
              fs.rmSync(tmpPath, { force: true });
            } catch {
              // ignore temp cleanup errors
            }
          }
        }
      }
    } catch {
      sourceBaselineSyncStatus = 'failed';
    }

    upstreamDriftCache = null;
    const drift = await getHubUpstreamDrift({ force: true });
    if (!drift || drift.ok !== true || drift.status !== 'clean') {
      throw httpError(500, 'baseline_recheck_not_clean');
    }
    return scrubUpstreamDriftPaths({
      ok: true,
      changed: Boolean(raw.changed),
      updatedAt: raw.updatedAt ?? drift?.baselineUpdatedAt ?? null,
      sourceBaselineSynced,
      sourceBaselineSyncStatus,
      drift,
    });
  }

  /**
   * @param {{ force?: boolean }} [params]
   */
  async function getHubOverview({ force = false } = {}) {
    const now = Number(nowFn());
    const [agy, quota, resetMonitor, recentCodexSessions] = await Promise.all([
      probeAgyOverview({
        embedManager,
        agyQuotaCachePath,
        nowMs: now,
        force,
      }),
      getQuota(force),
      getResetMonitor({ force: false }).catch(() => null),
      Promise.resolve().then(() =>
        listRecentCodexSessions({ codexDir, nowMs: now, limit: 5 }),
      ),
    ]);

    return buildHubOverview({
      agy,
      gpt: quota.gpt,
      opc: quota.opc,
      recentCodexSessions,
      resetCards: quota.resetCards,
      resetMonitor,
      hasOpenCodeKey: Boolean(quota.meta?.hasOpenCodeKey),
      nowMs: now,
    });
  }

  /**
   * @param {Record<string, unknown>} [params]
   */
  async function getHubDiag(params = {}) {
    const now = Number(nowFn());
    const scope = normalizeDiagScope(params.scope);
    const force = params.force === true || params.force === '1' || params.force === 'true';
    triggerPricingRefresh(now);
    syncPricingMutationVersion();
    const ver = mutationVersion;

    let quota;
    let agyOverview = null;
    if (scope === 'gpt' && !force && !cache) {
      const apiKey = readApiKey();
      if (!inflightQuotaPromise) {
        void startQuotaProbe(now, apiKey).catch(() => {});
      }
      const codexResult = await Promise.resolve()
        .then(() => probeCodexWithRaw({ codexDir, nowMs: now }))
        .catch((err) => ({
          snapshot: { ok: false, error: sanitizeLiveError(err?.message || 'codex_error', apiKey) },
          rawWindows: null,
        }));
      quota = {
        gpt: cloneGptWithRollover(codexResult.snapshot, now),
        opc: null,
        resetCards: decoratedCards(now),
      };
    } else {
      [quota, agyOverview] = await Promise.all([
        getQuota(force, { allowStale: !force }),
        scope === 'all'
          ? getAgyOverviewCached({ force, allowStale: !force, now })
          : Promise.resolve(null),
      ]);
    }

    const payload = await queryHubDiagnostics({
      ...params,
      scope,
      force,
      codexDir,
      dataDir,
      openCodeDbPath,
      agyQuotaCachePath,
      embedManager,
      gptSnapshot: quota.gpt,
      opcSnapshot: quota.opc,
      agyOverview,
      resetCards: quota.resetCards,
      nowMs: now,
      pricingRegistry,
    });
    if (ver === mutationVersion) {
      for (const item of payload?.items || []) {
        const platform = item?.platform || item?.pool || '';
        if (platform) rememberActivePricingModel(item?.model, platform);
      }
    }
    return payload;
  }

  /**
   * @param {{
   *   scope?: string,
   *   range?: string,
   *   dates?: string | string[],
   *   pool?: string,
   *   model?: string,
   *   project?: string,
   *   tier?: string,
   *   force?: boolean
   * }} [params]
   */
  async function getHubTokens({
    scope,
    range,
    dates,
    pool = '',
    model = '',
    modelPlatform = '',
    modelTier = '',
    project = '',
    tier = '',
    force = false,
  } = {}) {
    const now = Number(nowFn());
    const scopeNorm = normalizeTokenScope(scope);
    const normalizedRange = normalizeTokenRange(range);
    const datesList = normalizeDateList(dates);
    triggerPricingRefresh(now);
    const pricingVersion = syncPricingMutationVersion();
    const cacheKey = [
      scopeNorm,
      normalizedRange,
      datesList.join(','),
      String(pool || ''),
      String(model || ''),
      String(modelPlatform || ''),
      String(modelTier || ''),
      String(project || ''),
      String(tier || ''),
      toGmt8DateKey(now),
      `pv:${pricingVersion}`,
    ].join('|');
    const cached = tokensCache.get(cacheKey);
    if (
      !force &&
      cached &&
      cached.pricingVersion === pricingVersion &&
      now - cached.at < cacheTtlMs
    ) {
      return cached.payload;
    }

    const epoch = ++tokensRequestEpoch;
    const ver = mutationVersion;
    const payload = await collectHubTokenAnalytics({
      codexDir,
      dataDir,
      openCodeDbPath,
      embedManager,
      execImpl,
      scope: scopeNorm,
      range: normalizedRange,
      dates: datesList,
      pool: String(pool || ''),
      model: String(model || ''),
      modelPlatform: String(modelPlatform || ''),
      modelTier: String(modelTier || ''),
      project: String(project || ''),
      tier: String(tier || ''),
      force,
      nowMs: now,
      pricingRegistry,
    });
    if (ver !== mutationVersion || pricingVersion !== currentPricingVersion()) {
      // A mutation or pricing update happened while this query was in flight;
      // do not persist stale results into shared caches.
      return payload;
    }
    for (const entry of payload?.view?.models || []) {
      rememberActivePricingModel(entry?.model, entry?.platform || entry?.tier || '');
    }
    for (const entry of payload?.summary?.models || []) {
      rememberActivePricingModel(entry?.model, entry?.platform || entry?.tier || '');
    }
    const current = tokensCache.get(cacheKey);
    if (!current || epoch >= current.epoch) {
      for (const [k, v] of tokensCache.entries()) {
        if (now - v.at >= cacheTtlMs) {
          tokensCache.delete(k);
        }
      }
      while (tokensCache.size >= MAX_TOKENS_CACHE_ENTRIES) {
        const oldestKey = tokensCache.keys().next().value;
        if (oldestKey === undefined) break;
        tokensCache.delete(oldestKey);
      }
      tokensCache.set(cacheKey, { at: now, epoch, payload, pricingVersion });
    }
    return payload;
  }

  const MAX_EXTERNAL_ICON_SVG_BYTES = 64 * 1024;
  const externalIconCache = new Map();

  /**
   * Strictly sanitize a third-party SVG icon before serving it.
   * Reuses the same whitelist sanitizer as upstream brand logos so only a
   * single <svg>...</svg> root with whitelisted tags/attributes survives, and
   * guarantees xmlns so <img src="/logo-*.svg"> renders correctly.
   *
   * @param {unknown} rawSvg
   * @returns {string | null}
   */
  function sanitizeExternalIconSvg(rawSvg) {
    if (typeof rawSvg !== 'string') return null;
    if (Buffer.byteLength(rawSvg, 'utf8') > MAX_EXTERNAL_ICON_SVG_BYTES) return null;
    const svg = sanitizeBrandSvg(rawSvg);
    if (!svg) return null;
    const rootTagEnd = svg.indexOf('>');
    const rootTag = rootTagEnd >= 0 ? svg.slice(0, rootTagEnd + 1) : svg;
    if (!/\bxmlns\s*=/.test(rootTag)) {
      return svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    return svg;
  }

  /**
   * Extract the flat inline brand-logo SVG actually rendered by Token Analytics.
   * Requires the exact `brand-logo` class token (never `brand-logo-alt`).
   *
   * @param {unknown} html
   * @returns {string | null}
   */
  function extractInlineBrandLogoSvg(html) {
    if (typeof html !== 'string') return null;
    const match = html.match(
      /<svg\b[^>]*\bclass\s*=\s*(["'])(?:[^"']*\s)?brand-logo(?:\s[^"']*)?\1[^>]*>[\s\S]*?<\/svg>/i,
    );
    return match ? match[0] : null;
  }

  /**
   * @param {string} fileName
   * @returns {{ filePath: string, mode: 'file' | 'inline-brand-logo' }[]}
   */
  function getExternalIconCandidates(fileName) {
    if (fileName === 'logo-diag.svg') {
      return [
        {
          filePath: path.join(
            upstreamPluginsRoot,
            'chuanban-diag',
            'sidecars',
            'diag_server',
            'ui',
            'logo.svg',
          ),
          mode: 'file',
        },
        {
          filePath: path.join(upstreamPluginsRoot, 'chuanban-diag', 'assets', 'logo.svg'),
          mode: 'file',
        },
      ];
    }
    if (fileName === 'logo-token.svg') {
      return [
        {
          filePath: path.join(
            upstreamPluginsRoot,
            'chuanban-token-analytics',
            'sidecars',
            'token_analytics',
            'index.html',
          ),
          mode: 'inline-brand-logo',
        },
      ];
    }
    return [];
  }

  /**
   * Read-only live third-party icon resolver with a light stat cache
   * (mtime/ctime/size/inode) that never caches transient read failures.
   * Never writes to upstreamPluginsRoot; returns null on any fs error or
   * sanitizer rejection so the caller can fall back to bundled UI assets.
   *
   * @param {string} fileName
   * @returns {string | null}
   */
  function resolveExternalIconSvg(fileName) {
    for (const { filePath, mode } of getExternalIconCandidates(fileName)) {
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        externalIconCache.delete(fileName);
        continue;
      }
      if (!stat.isFile()) continue;
      const cached = externalIconCache.get(fileName);
      if (
        cached &&
        cached.filePath === filePath &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ctimeMs === stat.ctimeMs &&
        cached.ino === stat.ino &&
        cached.size === stat.size
      ) {
        if (cached.svg) return cached.svg;
        continue;
      }
      let raw;
      try {
        raw = fs.readFileSync(filePath, 'utf8');
      } catch {
        // Transient read failure (e.g. plugin being updated): never cache null.
        externalIconCache.delete(fileName);
        continue;
      }
      const svg = sanitizeExternalIconSvg(
        mode === 'inline-brand-logo' ? extractInlineBrandLogoSvg(raw) : raw,
      );
      externalIconCache.set(fileName, {
        filePath,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
        svg,
      });
      if (svg) return svg;
    }
    return null;
  }

  /**
   * @param {string} fileName
   * @returns {string}
   */
  function readUiAsset(fileName) {
    if (fileName === 'logo-diag.svg' || fileName === 'logo-token.svg') {
      const liveSvg = resolveExternalIconSvg(fileName);
      if (liveSvg) return liveSvg;
    }
    return fs.readFileSync(path.join(UI_DIR, fileName), 'utf8');
  }

  return {
    nowFn,
    dataDir,
    cacheTtlMs,
    embedManager,
    getQuota,
    warmup: () => getQuota(false, { allowStale: false }).catch(() => null),
    getHubOverview,
    getHubDiag,
    getHubTokens,
    getHubPricing,
    getHubUpstreamDrift,
    acceptHubUpstreamBaseline,
    pricingRegistry,
    listResetCards,
    addResetCard,
    updateResetCard,
    removeResetCard,
    updateResetCardFromBody,
    removeResetCardFromBody,
    getResetMonitor,
    refreshResetMonitor,
    setLocalResetEventDismissed,
    setLocalResetEventDismissedFromBody,
    readUiAsset,
  };
}

/**
 * Build the quota sidecar HTTP server.
 *
 * @param {{
 *   port?: number,
 *   dataDir?: string,
 *   codexDir?: string,
 *   fetchImpl?: typeof fetch,
 *   execImpl?: (args: string[], timeoutMs: number) => Promise<string> | string,
 *   cacheTtlMs?: number,
 *   nowFn?: () => number,
 *   pluginsDir?: string,
 *   agyQuotaCachePath?: string,
 *   openCodeDbPath?: string,
 *   embedBackends?: Record<string, unknown>,
 *   embedFetchImpl?: typeof fetch,
 *   embedManager?: ReturnType<typeof createEmbedManager>,
 *   runtime?: ReturnType<typeof createQuotaRuntime>
 * }} [options]
 * @returns {http.Server}
 */
export function createQuotaServer(options = {}) {
  const configuredPort =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(process.env.EXT_QUOTA_PORT || DEFAULT_PORT);

  const runtime = options.runtime || createQuotaRuntime(options);

  /**
   * Actual bound port (useful when the configured port is 0 in tests).
   *
   * @returns {number}
   */
  function effectivePort() {
    const address = server.address();
    if (address && typeof address === 'object') {
      return address.port;
    }
    return configuredPort;
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const corsHeaders = corsHeadersFor(req, pathname);
    const origin = req.headers.origin ? String(req.headers.origin).trim() : '';

    if (isProtectedRoute(pathname) && origin && !isTrustedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'forbidden_origin' }, null, corsHeaders);
      return;
    }

    if (req.method === 'OPTIONS') {
      sendOptions(res, corsHeaders);
      return;
    }

    const sendRes = (statusCode, contentType, body) =>
      sendResponse(res, statusCode, contentType, body, null, corsHeaders);
    const sendOkJson = (statusCode, body) =>
      sendJson(res, statusCode, body, null, corsHeaders);

    if (req.method === 'GET' && PAGE_ROUTES.has(pathname)) {
      sendRes(200, 'text/html; charset=utf-8', runtime.readUiAsset('index.html'));
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      sendRes(200, 'application/javascript; charset=utf-8', 'window.sidecar = window.sidecar || {};\n');
      return;
    }

    if (req.method === 'GET' && STATIC_UI_ASSETS[pathname]) {
      const asset = STATIC_UI_ASSETS[pathname];
      sendRes(200, asset.type, runtime.readUiAsset(asset.file));
      return;
    }

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
      sendOkJson(200, { ok: true, version: VERSION, port: effectivePort() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/quota') {
      const force = url.searchParams.get('force') === '1';
      sendOkJson(200, await runtime.getQuota(force, { allowStale: !force && runtime.cacheTtlMs > 0 }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hub/overview') {
      const force = url.searchParams.get('force') === '1';
      sendOkJson(200, await runtime.getHubOverview({ force }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hub/diag') {
      sendOkJson(
        200,
        await runtime.getHubDiag({
          scope: url.searchParams.get('scope') || 'all',
          rangePreset: url.searchParams.get('rangePreset') || url.searchParams.get('range') || '1h',
          sinceSec: Number(url.searchParams.get('sinceSec')) || 0,
          untilSec: Number(url.searchParams.get('untilSec')) || 0,
          pool: url.searchParams.get('pool') || 'all',
          platform: url.searchParams.get('platform') || 'all',
          status: url.searchParams.get('status') || 'all',
          project: url.searchParams.get('project') || 'all',
          model: url.searchParams.get('model') || 'all',
          search: url.searchParams.get('search') || '',
          sortBy: url.searchParams.get('sortBy') || 'time_desc',
          page: Number(url.searchParams.get('page')) || 1,
          pageSize: Number(url.searchParams.get('pageSize')) || 20,
          force: url.searchParams.get('force') === '1',
        }),
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hub/tokens') {
      const force = url.searchParams.get('force') === '1';
      const range = url.searchParams.get('range') || '30d';
      const scope = url.searchParams.get('scope') || 'all';
      const dates = url.searchParams.getAll('dates').join(',') || url.searchParams.get('dates') || '';
      const pool = url.searchParams.get('pool') || '';
      const model = url.searchParams.get('model') || '';
      const modelPlatform = url.searchParams.get('modelPlatform') || '';
      const modelTier = url.searchParams.get('modelTier') || '';
      const project = url.searchParams.get('project') || '';
      const tier = url.searchParams.get('tier') || '';
      sendOkJson(
        200,
        await runtime.getHubTokens({
          scope,
          range,
          dates,
          pool,
          model,
          modelPlatform,
          modelTier,
          project,
          tier,
          force,
        }),
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hub/pricing') {
      const force = url.searchParams.get('force') === '1';
      sendOkJson(200, await runtime.getHubPricing({ force }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hub/upstream-drift') {
      const forceParam = url.searchParams.get('force');
      sendOkJson(
        200,
        await runtime.getHubUpstreamDrift({ force: forceParam === '1' || forceParam === 'true' }),
      );
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hub/upstream-drift/accept-baseline') {
      const body = await readJsonBody(req);
      sendOkJson(200, await runtime.acceptHubUpstreamBaseline(body));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/reset-cards') {
      sendOkJson(200, runtime.listResetCards());
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reset-cards') {
      const body = await readJsonBody(req);
      sendOkJson(201, runtime.addResetCard(body));
      return;
    }

    if (req.method === 'PATCH' && pathname === '/api/reset-cards') {
      const body = await readJsonBody(req);
      sendOkJson(200, runtime.updateResetCardFromBody(body));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reset-cards/delete') {
      const body = await readJsonBody(req);
      sendOkJson(200, runtime.removeResetCardFromBody(body));
      return;
    }

    const cardRoute = pathname.match(/^\/api\/reset-cards\/([^/]+)$/);
    if (cardRoute && req.method === 'PATCH') {
      const id = decodeURIComponent(cardRoute[1]);
      const body = await readJsonBody(req);
      sendOkJson(200, runtime.updateResetCard(id, body));
      return;
    }

    if (cardRoute && req.method === 'DELETE') {
      const id = decodeURIComponent(cardRoute[1]);
      sendOkJson(200, runtime.removeResetCard(id));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/reset-monitor') {
      const force = url.searchParams.get('force') === '1';
      const month = url.searchParams.get('month') || null;
      const platform = url.searchParams.get('platform') || 'codex';
      sendOkJson(200, await runtime.getResetMonitor({ platform, force, month }));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reset-monitor/refresh') {
      const raw = await readRawBody(req);
      let body;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          throw httpError(400, 'invalid_json');
        }
      }
      sendOkJson(
        200,
        await runtime.refreshResetMonitor(
          body,
          url.searchParams.get('month'),
          url.searchParams.get('platform'),
        ),
      );
      return;
    }

    if (req.method === 'PATCH' && pathname === '/api/reset-monitor/local-events') {
      const body = await readJsonBody(req);
      sendOkJson(200, runtime.setLocalResetEventDismissedFromBody(body));
      return;
    }

    const localEventRoute = pathname.match(/^\/api\/reset-monitor\/local-events\/([^/]+)$/);
    if (localEventRoute && req.method === 'PATCH') {
      const id = decodeURIComponent(localEventRoute[1]);
      const body = await readJsonBody(req);
      sendOkJson(200, runtime.setLocalResetEventDismissed(id, body));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/embed/status') {
      sendOkJson(200, { ok: true, targets: runtime.embedManager.getStatus() });
      return;
    }

    if (pathname === '/api/embed/proxy' && ['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method || '')) {
      const targetId = String(url.searchParams.get('target') || '').trim();
      const targetPath = String(url.searchParams.get('path') || '').trim();
      if (!isValidEmbedProxyParams(targetId, targetPath)) {
        sendOkJson(400, { ok: false, error: 'invalid_embed_proxy_params' });
        return;
      }
      const body = req.method === 'GET' ? undefined : await readRawBody(req);
      const proxied = await runtime.embedManager.proxyApi(targetId, targetPath, {
        method: req.method,
        body,
        contentType: req.headers['content-type'],
      });
      sendRes(proxied.status, proxied.contentType, proxied.body);
      return;
    }

    const embedApiMatch = pathname.match(EMBED_API_RE);
    if (embedApiMatch && ['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method || '')) {
      const targetId = embedApiMatch[1];
      const restPath = embedApiMatch[2] || '/';
      const upstreamPath = `/api${restPath}${url.search}`;
      const body =
        req.method === 'GET' || req.method === 'HEAD' ? undefined : await readRawBody(req);
      const proxied = await runtime.embedManager.proxyApi(targetId, upstreamPath, {
        method: req.method,
        body,
        contentType: req.headers['content-type'],
      });
      sendRes(proxied.status, proxied.contentType, proxied.body);
      return;
    }

    const embedPreloadMatch = pathname.match(EMBED_PRELOAD_RE);
    if (embedPreloadMatch && req.method === 'GET') {
      const asset = await runtime.embedManager.proxyAsset(embedPreloadMatch[1], '/preload.js');
      sendRes(asset.status, asset.contentType, asset.body);
      return;
    }

    const embedPageMatch = pathname.match(EMBED_PAGE_RE);
    if (embedPageMatch && req.method === 'GET') {
      const targetId = embedPageMatch[1];
      const shellMode = embedPageMatch[2] === 'shell' || url.searchParams.get('shell') === '1';
      const pageRes = await runtime.embedManager.proxyPage(targetId, { shellMode });
      const accept = String(req.headers.accept || '').toLowerCase();
      if (!pageRes.available && accept.includes('application/json') && pageRes.unavailablePayload) {
        sendOkJson(pageRes.status, pageRes.unavailablePayload);
        return;
      }
      sendRes(pageRes.status, pageRes.contentType, pageRes.body);
      return;
    }

    const embedAssetMatch = pathname.match(EMBED_ASSET_RE);
    if (embedAssetMatch && req.method === 'GET') {
      const asset = await runtime.embedManager.proxyAsset(embedAssetMatch[1], embedAssetMatch[2]);
      sendRes(asset.status, asset.contentType, asset.body);
      return;
    }

    sendOkJson(404, { ok: false, error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const statusCode =
        Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
          ? error.statusCode
          : 500;
      const pathname = (() => {
        try {
          return new URL(req.url || '/', 'http://127.0.0.1').pathname;
        } catch {
          return '/';
        }
      })();
      const extraHeaders =
        error?.message === 'body_too_large' ? { Connection: 'close' } : null;
      sendJson(
        res,
        statusCode,
        error?.payload && typeof error.payload === 'object'
          ? error.payload
          : {
              ok: false,
              error: error?.message || 'internal_error',
            },
        extraHeaders,
        corsHeadersFor(req, pathname),
      );
      if (error?.message === 'body_too_large') {
        req.resume();
      }
    });
  });

  server.once('close', () => {
    void runtime.embedManager.close();
  });

  return server;
}

/**
 * Parse CLI flags (--standalone, --port, --data-dir).
 *
 * @param {string[]} argv
 */
export function parseCliArgs(argv = []) {
  const argsSet = new Set(argv);
  const readFlag = (name) => {
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === name) return argv[i + 1] ?? '';
      if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
    }
    return '';
  };

  const portRaw = readFlag('--port');
  const parsedPort = portRaw !== '' ? Number(portRaw) : null;
  const dataDir = readFlag('--data-dir').trim();

  return {
    standalone: argsSet.has('--standalone'),
    port: parsedPort !== null && Number.isFinite(parsedPort) ? parsedPort : null,
    dataDir: dataDir || null,
  };
}

function hasSidecarSdkEnv() {
  return Boolean(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
      process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN
  );
}

/**
 * Start the Quota Hub sidecar with both local loopback HTTP and (when active)
 * Antigravity native SidecarApp Web UI channels sharing one runtime.
 *
 * @param {{
 *   port?: number,
 *   dataDir?: string,
 *   codexDir?: string,
 *   fetchImpl?: typeof fetch,
 *   execImpl?: (args: string[], timeoutMs: number) => Promise<string> | string,
 *   cacheTtlMs?: number,
 *   nowFn?: () => number,
 *   pluginsDir?: string,
 *   agyQuotaCachePath?: string,
 *   openCodeDbPath?: string,
 *   embedBackends?: Record<string, unknown>,
 *   embedFetchImpl?: typeof fetch,
 *   embedManager?: ReturnType<typeof createEmbedManager>,
 *   standalone?: boolean,
 *   enableSidecarWebUi?: boolean,
 *   sidecarSdk?: { SidecarApp: any, Response: any }
 * }} [options]
 */
export async function startQuotaSidecar(options = {}) {
  const runtime = createQuotaRuntime(options);
  const hostWebUiActive = Boolean(
    options.sidecarSdk ||
      (!options.standalone && options.enableSidecarWebUi !== false && hasSidecarSdkEnv())
  );

  const requestedPort =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(process.env.EXT_QUOTA_PORT || DEFAULT_PORT);

  const httpServer = createQuotaServer({ ...options, port: requestedPort, runtime });

  const boundPort = await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (hostWebUiActive && err?.code === 'EADDRINUSE') {
        console.warn(
          `[external-quota-bar] loopback port ${requestedPort} already in use; continuing with SidecarApp Web UI`
        );
        resolve(null);
        return;
      }
      reject(err);
    };
    httpServer.once('error', onError);
    httpServer.listen(requestedPort, '127.0.0.1', () => {
      httpServer.off('error', onError);
      const addr = httpServer.address();
      resolve(addr && typeof addr === 'object' ? addr.port : requestedPort);
    });
  });

  let sidecarApp = null;
  if (hostWebUiActive) {
    const sdk = options.sidecarSdk || (await import('sidecar_sdk'));
    const { SidecarApp, Response } = sdk;
    sidecarApp = new SidecarApp();

    const serveHtml = () =>
      new Response(runtime.readUiAsset('index.html'), { contentType: 'text/html; charset=utf-8' });
    for (const route of PAGE_ROUTES) {
      sidecarApp.page(route, serveHtml);
    }

    for (const [route, asset] of Object.entries(STATIC_UI_ASSETS)) {
      const serveAsset = () => new Response(runtime.readUiAsset(asset.file), { contentType: asset.type });
      sidecarApp.page(route, serveAsset);
      sidecarApp.api(route, serveAsset, 'GET');
    }

    const healthPayload = () => ({
      ok: true,
      version: VERSION,
      port: boundPort,
      loopbackOk: boundPort !== null,
    });
    sidecarApp.api('/health', healthPayload, 'GET');
    sidecarApp.api('/api/health', healthPayload, 'GET');
    sidecarApp.api(
      '/api/quota',
      (data) => {
        const force = data?.force === true || data?.force === '1' || data?.force === 'true';
        return runtime.getQuota(force, { allowStale: !force && runtime.cacheTtlMs > 0 });
      },
      'GET'
    );
    sidecarApp.api(
      '/api/hub/overview',
      (data) =>
        runtime.getHubOverview({
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        }),
      'GET'
    );
    sidecarApp.api(
      '/api/hub/diag',
      (data) =>
        runtime.getHubDiag({
          scope: typeof data?.scope === 'string' ? data.scope : 'all',
          rangePreset:
            typeof data?.rangePreset === 'string'
              ? data.rangePreset
              : typeof data?.range === 'string'
                ? data.range
                : '1h',
          sinceSec: Number(data?.sinceSec) || 0,
          untilSec: Number(data?.untilSec) || 0,
          pool: typeof data?.pool === 'string' ? data.pool : 'all',
          platform: typeof data?.platform === 'string' ? data.platform : 'all',
          status: typeof data?.status === 'string' ? data.status : 'all',
          project: typeof data?.project === 'string' ? data.project : 'all',
          model: typeof data?.model === 'string' ? data.model : 'all',
          search: typeof data?.search === 'string' ? data.search : '',
          sortBy: typeof data?.sortBy === 'string' ? data.sortBy : 'time_desc',
          page: Number(data?.page) || 1,
          pageSize: Number(data?.pageSize) || 20,
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        }),
      'GET',
    );
    sidecarApp.api(
      '/api/hub/tokens',
      (data) =>
        runtime.getHubTokens({
          scope: typeof data?.scope === 'string' ? data.scope : 'all',
          range: typeof data?.range === 'string' ? data.range : '30d',
          dates: data?.dates || '',
          pool: typeof data?.pool === 'string' ? data.pool : '',
          model: typeof data?.model === 'string' ? data.model : '',
          modelPlatform: typeof data?.modelPlatform === 'string' ? data.modelPlatform : '',
          modelTier: typeof data?.modelTier === 'string' ? data.modelTier : '',
          project: typeof data?.project === 'string' ? data.project : '',
          tier: typeof data?.tier === 'string' ? data.tier : '',
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        }),
      'GET',
    );
    sidecarApp.api(
      '/api/hub/pricing',
      (data) =>
        runtime.getHubPricing({
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        }),
      'GET',
    );
    sidecarApp.api(
      '/api/hub/upstream-drift',
      (data) =>
        runtime.getHubUpstreamDrift({
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        }),
      'GET',
    );
    const withSdkErrorResponse = (fn) => async (data) => {
      try {
        return await fn(data);
      } catch (error) {
        const status =
          Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
            ? error.statusCode
            : 500;
        return new Response(
          JSON.stringify(
            error?.payload && typeof error.payload === 'object'
              ? error.payload
              : { ok: false, error: error?.message || 'internal_error' },
          ),
          { status, contentType: 'application/json; charset=utf-8' },
        );
      }
    };

    sidecarApp.api(
      '/api/hub/upstream-drift/accept-baseline',
      withSdkErrorResponse((data) => runtime.acceptHubUpstreamBaseline(data || {})),
      'POST',
    );

    sidecarApp.api('/api/reset-cards', () => runtime.listResetCards(), 'GET');
    sidecarApp.api('/api/reset-cards', withSdkErrorResponse((data) => runtime.addResetCard(data)), 'POST');
    sidecarApp.api(
      '/api/reset-cards',
      withSdkErrorResponse((data) => runtime.updateResetCardFromBody(data)),
      'PATCH',
    );
    sidecarApp.api(
      '/api/reset-cards/delete',
      withSdkErrorResponse((data) => runtime.removeResetCardFromBody(data)),
      'POST',
    );
    sidecarApp.api(
      '/api/reset-monitor',
      (data) =>
        runtime.getResetMonitor({
          platform: typeof data?.platform === 'string' && data.platform.trim() ? data.platform.trim() : 'codex',
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
          month: typeof data?.month === 'string' && data.month.trim() ? data.month.trim() : null,
        }),
      'GET',
    );
    sidecarApp.api(
      '/api/reset-monitor/refresh',
      withSdkErrorResponse((data) => runtime.refreshResetMonitor(data)),
      'POST',
    );
    sidecarApp.api(
      '/api/reset-monitor/local-events',
      withSdkErrorResponse((data) => runtime.setLocalResetEventDismissedFromBody(data)),
      'PATCH',
    );

    sidecarApp.api('/api/embed/status', () => ({ ok: true, targets: runtime.embedManager.getStatus() }), 'GET');

    const toSdkResponse = (proxied) =>
      new Response(proxied.body, { status: proxied.status, contentType: proxied.contentType });

    for (const [targetId, meta] of Object.entries(EMBED_TARGETS)) {
      const serveEmbedPage = async (shellMode) =>
        toSdkResponse(await runtime.embedManager.proxyPage(targetId, { shellMode }));
      sidecarApp.page(`/embed/${targetId}`, () => serveEmbedPage(false));
      sidecarApp.page(`/embed/${targetId}/`, () => serveEmbedPage(false));
      sidecarApp.page(`/embed/${targetId}/shell`, () => serveEmbedPage(true));

      const servePreload = async () =>
        toSdkResponse(await runtime.embedManager.proxyAsset(targetId, '/preload.js'));
      sidecarApp.page(`/embed/${targetId}/preload.js`, servePreload);
      sidecarApp.api(`/embed/${targetId}/preload.js`, servePreload, 'GET');

      for (const assetPath of meta.staticAssets) {
        const serveAsset = async () =>
          toSdkResponse(await runtime.embedManager.proxyAsset(targetId, assetPath));
        sidecarApp.page(`/embed/${targetId}${assetPath}`, serveAsset);
        sidecarApp.api(`/embed/${targetId}${assetPath}`, serveAsset, 'GET');
      }

      for (const [apiPath, methods] of meta.apiRoutes) {
        const route = `/api/embed/${targetId}${apiPath.slice('/api'.length)}`;
        for (const method of methods) {
          sidecarApp.api(
            route,
            async (data) => {
              if (method === 'GET') {
                const qs = new URLSearchParams();
                if (data && typeof data === 'object') {
                  for (const [k, v] of Object.entries(data)) {
                    if (v !== undefined && v !== null) qs.set(k, String(v));
                  }
                }
                const search = qs.toString();
                return toSdkResponse(
                  await runtime.embedManager.proxyApi(
                    targetId,
                    search ? `${apiPath}?${search}` : apiPath,
                    { method: 'GET' }
                  )
                );
              }
              return toSdkResponse(
                await runtime.embedManager.proxyApi(targetId, apiPath, {
                  method,
                  body: JSON.stringify(data || {}),
                  contentType: 'application/json',
                })
              );
            },
            method
          );
        }
      }
    }

    const handleSdkProxy = (method) => async (data) => {
      const payload = data && typeof data === 'object' ? { ...data } : {};
      const targetId = String(payload.target || '').trim();
      const targetPath = String(payload.path || '').trim();
      if (!isValidEmbedProxyParams(targetId, targetPath)) {
        return new Response(
          JSON.stringify({ ok: false, error: 'invalid_embed_proxy_params' }),
          { status: 400, contentType: 'application/json; charset=utf-8' }
        );
      }
      if (method === 'GET') {
        return toSdkResponse(
          await runtime.embedManager.proxyApi(targetId, targetPath, { method: 'GET' })
        );
      }
      delete payload.target;
      delete payload.path;
      return toSdkResponse(
        await runtime.embedManager.proxyApi(targetId, targetPath, {
          method,
          body: JSON.stringify(payload),
          contentType: 'application/json',
        })
      );
    };
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      sidecarApp.api('/api/embed/proxy', handleSdkProxy(method), method);
    }

    await sidecarApp.run();
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await runtime.embedManager.close();
    if (sidecarApp && typeof sidecarApp.close === 'function') {
      try {
        await sidecarApp.close();
      } catch {}
    }
    if (httpServer.listening) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
  }

  if (options.warmup === true) {
    void runtime.warmup();
  }

  return {
    httpServer,
    sidecarApp,
    port: boundPort,
    warmup: runtime.warmup,
    close,
  };
}

/**
 * Resolve the script path the same way on Windows (case-insensitive) and POSIX.
 *
 * @returns {boolean}
 */
function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }

  try {
    const realEntry = fs.realpathSync(entry);
    const realSelf = fs.realpathSync(__filename);
    return realEntry.toLowerCase() === realSelf.toLowerCase();
  } catch {
    return path.resolve(entry).toLowerCase() === path.resolve(__filename).toLowerCase();
  }
}

if (isDirectExecution()) {
  const cli = parseCliArgs(process.argv.slice(2));
  const port = cli.standalone
    ? (cli.port !== null ? cli.port : 0)
    : (cli.port !== null ? cli.port : Number(process.env.EXT_QUOTA_PORT || DEFAULT_PORT));

  const handle = await startQuotaSidecar({
    port,
    dataDir: cli.dataDir || undefined,
    standalone: cli.standalone,
    warmup: !cli.standalone,
  });

  if (cli.standalone) {
    console.log(`[external-quota-bar standalone] listening on http://127.0.0.1:${handle.port}/global`);
  } else if (handle.port) {
    console.log(`[external-quota-bar] sidecar listening on http://127.0.0.1:${handle.port}`);
  }

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
