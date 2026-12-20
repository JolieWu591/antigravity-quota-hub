import { execFile } from 'node:child_process';

const GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const ZEN_TIMEOUT_MS = 5000;

/**
 * Quote a single argument for `cmd.exe /d /s /c` invocations.
 *
 * @param {string} arg
 * @returns {string}
 */
function quoteForCmd(arg) {
  if (/^[A-Za-z0-9_\-./:=]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Default command runner used for `opencode stats` probes.
 * On Windows the command goes through `ComSpec /d /s /c`; elsewhere it is
 * executed directly. Resolves with stdout text and rejects on failure/timeout.
 *
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function defaultExecImpl(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === 'win32';
    const command = isWindows ? process.env.ComSpec || 'cmd.exe' : 'opencode';
    const commandArgs = isWindows
      ? ['/d', '/s', '/c', ['opencode', ...args].map(quoteForCmd).join(' ')]
      : args;

    execFile(
      command,
      commandArgs,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function numericOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function sanitizeGoError(error, apiKey = '') {
  if (error?.name === 'TimeoutError') {
    return 'timeout';
  }
  let text = String(error?.message || error || 'request_failed');
  if (apiKey) {
    text = text.split(apiKey).join('[REDACTED]');
  }
  text = text.replace(/\bBearer\s+[^\s,'";]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\bAuthorization\s*[:=]\s*[^\r\n,;]+/gi, 'Authorization: [REDACTED]');
  text = text.replace(/\b(?:sk-ant-|sk-|ghp_|AIza)[A-Za-z0-9_-]{6,}/g, '[REDACTED]');
  return text;
}

/**
 * Map one OpenCode Go usage window (percent = used percent) into a quota window.
 *
 * @param {Record<string, unknown> | null | undefined} window
 * @returns {{ usedPct: number | null, remPct: number | null, resetsAt: string | null, status: string | null }}
 */
function mapUsageWindow(window) {
  if (!window || typeof window !== 'object') {
    return { usedPct: null, remPct: null, resetsAt: null, status: null };
  }

  const usedPct = numericOrNull(window.percent);
  const remPct =
    usedPct === null ? null : Math.max(0, Math.min(100, Math.round((100 - usedPct) * 10) / 10));

  return {
    usedPct,
    remPct,
    resetsAt: window.resetsAt ?? null,
    status: window.status ?? null,
  };
}

/**
 * Fetch OpenCode Go usage with lightweight retry on transient network/timeout errors.
 * Never throws; failures degrade to `{ ok: false }`.
 *
 * @param {{
 *   apiKey?: string,
 *   fetchImpl?: Function,
 *   timeoutMs: number,
 *   maxRetries?: number,
 *   retryDelayMs?: number
 * }} options
 * @returns {Promise<Record<string, unknown>>}
 */
async function probeGo({ apiKey, fetchImpl, timeoutMs, maxRetries = 1, retryDelayMs = 250 }) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    return { ok: false, error: 'missing_api_key' };
  }

  const totalAttempts = Math.max(1, 1 + Math.max(0, Math.floor(maxRetries)));
  let lastError = null;

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    const attemptTimeout =
      attempt === 0 ? Math.min(timeoutMs, 4500) : Math.min(Math.max(timeoutMs, 5000), 5000);
    try {
      const response = await fetchImpl(GO_USAGE_URL, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(attemptTimeout),
      });

      if (!response || !response.ok) {
        const statusCode = response?.status ?? null;
        return {
          ok: false,
          statusCode,
          error: statusCode ? `http_${statusCode}` : 'request_failed',
        };
      }

      const data = await response.json();
      const usage = data?.usage;
      if (!usage || typeof usage !== 'object') {
        return { ok: false, statusCode: response.status ?? 200, error: 'invalid_response' };
      }

      return {
        ok: true,
        rolling: mapUsageWindow(usage.rolling),
        weekly: mapUsageWindow(usage.weekly),
        monthly: mapUsageWindow(usage.monthly),
      };
    } catch (error) {
      lastError = error;
      if (attempt + 1 < totalAttempts && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  return {
    ok: false,
    statusCode: null,
    error: sanitizeGoError(lastError, key),
  };
}

/**
 * Parse `opencode stats --json` output into prompt/token counters.
 *
 * @param {unknown} raw
 * @returns {{ prompts: number | null, steps: number | null, tokens: number | null, activeTokens: number | null } | null}
 */
function parseZenOutput(raw) {
  if (raw && typeof raw === 'object') {
    return normalizeZenObject(raw);
  }

  const text = String(raw ?? '').trim();
  if (!text) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) {
      return null;
    }
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (Array.isArray(parsed)) {
    const totals = { prompts: 0, steps: 0, tokens: 0, activeTokens: 0 };
    const seen = { prompts: false, steps: false, tokens: false, activeTokens: false };
    let sawValue = false;
    for (const item of parsed) {
      const normalized = normalizeZenObject(item);
      if (!normalized) {
        continue;
      }
      sawValue = true;
      for (const field of Object.keys(totals)) {
        if (normalized[field] !== null && normalized[field] !== undefined) {
          totals[field] += normalized[field];
          seen[field] = true;
        }
      }
    }
    if (!sawValue) return null;
    return {
      prompts: seen.prompts ? totals.prompts : null,
      steps: seen.steps ? totals.steps : null,
      tokens: seen.tokens ? totals.tokens : null,
      activeTokens: seen.activeTokens ? totals.activeTokens : null,
    };
  }

  return normalizeZenObject(parsed);
}

/**
 * @param {unknown} value
 */
function extractOpenCodeCliProvider(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const item = /** @type {Record<string, unknown>} */ (entry);
  const modelObj = item.model && typeof item.model === 'object'
    ? /** @type {Record<string, unknown>} */ (item.model)
    : null;
  let providerRaw =
    item.providerID ??
    item.providerId ??
    item.provider_id ??
    (typeof item.provider === 'string' ? item.provider : undefined) ??
    modelObj?.providerID ??
    modelObj?.providerId ??
    modelObj?.provider ??
    item.provider;
  if (providerRaw && typeof providerRaw === 'object') {
    const pObj = /** @type {Record<string, unknown>} */ (providerRaw);
    providerRaw = pObj.providerID ?? pObj.providerId ?? pObj.id ?? pObj.name ?? '';
  }
  const modelID =
    item.modelID ??
    item.modelId ??
    item.model_id ??
    modelObj?.id ??
    modelObj?.modelID ??
    (typeof item.model === 'string' ? item.model : undefined) ??
    item.id ??
    item.name ??
    '';
  if ((!providerRaw || String(providerRaw).trim() === '') && typeof modelID === 'string' && modelID.includes('/')) {
    providerRaw = modelID.slice(0, modelID.indexOf('/'));
  }
  return String(providerRaw ?? '').trim().toLowerCase();
}

function isZenProviderId(pid) {
  return pid === 'opencode' || pid === 'opencode-zen';
}

function normalizeZenObject(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = /** @type {Record<string, unknown>} */ (value);
  const topPid = extractOpenCodeCliProvider(record);
  if (topPid && !isZenProviderId(topPid)) {
    return null;
  }

  const parseTokenField = (tok) => {
    const scalar = numericOrNull(tok);
    if (scalar !== null) {
      return { total: scalar, active: null };
    }
    if (tok && typeof tok === 'object') {
      const t = /** @type {Record<string, unknown>} */ (tok);
      const inp = numericOrNull(t.input) ?? 0;
      const out = numericOrNull(t.output) ?? 0;
      const reas = numericOrNull(t.reasoning) ?? 0;
      const cache = t.cache && typeof t.cache === 'object' ? /** @type {Record<string, unknown>} */ (t.cache) : {};
      const cr = numericOrNull(cache.read) ?? 0;
      const cw = numericOrNull(cache.write) ?? 0;
      const active = inp + out + reas;
      return { total: active + cr + cw, active };
    }
    return { total: null, active: null };
  };

  let prompts = numericOrNull(record.prompts) ?? numericOrNull(record.sessions);
  let steps = numericOrNull(record.steps);
  const tokParsed = parseTokenField(record.tokens);
  let tokens = tokParsed.total ?? numericOrNull(record.totalTokens);
  let activeTokens = numericOrNull(record.activeTokens) ?? tokParsed.active;

  const models = Array.isArray(record.models) ? record.models : null;
  const hasProviderScopedModels = Boolean(
    models &&
      models.some((m) => extractOpenCodeCliProvider(m) !== ''),
  );
  if (hasProviderScopedModels && models) {
    let sumPrompts = 0;
    let sumSteps = 0;
    let sumTokens = 0;
    let sumActive = 0;
    let sawZenModel = false;
    let sawZenSteps = false;
    let sawZenTokens = false;
    let sawZenActive = false;
    for (const model of models) {
      if (!model || typeof model !== 'object') continue;
      const item = /** @type {Record<string, unknown>} */ (model);
      const pid = extractOpenCodeCliProvider(item);
      if (!isZenProviderId(pid)) continue;
      sawZenModel = true;
      const mp = numericOrNull(item.prompts) ?? numericOrNull(item.sessions);
      if (mp !== null) sumPrompts += mp;
      const ms = numericOrNull(item.steps);
      if (ms !== null) {
        sumSteps += ms;
        sawZenSteps = true;
      }
      const mt = parseTokenField(item.tokens);
      const ma = numericOrNull(item.activeTokens) ?? mt.active;
      if (mt.total !== null) {
        sumTokens += mt.total;
        sawZenTokens = true;
      }
      if (ma !== null) {
        sumActive += ma;
        sawZenActive = true;
      }
    }
    return {
      prompts: sumPrompts,
      steps: sawZenSteps ? sumSteps : sawZenModel ? null : 0,
      tokens: sawZenTokens ? sumTokens : sawZenActive ? sumActive : sawZenModel ? null : 0,
      activeTokens: sawZenActive ? sumActive : sawZenModel ? null : 0,
    };
  }

  if (models && (prompts === null || tokens === null || steps === null)) {
    let sumPrompts = 0;
    let sumSteps = 0;
    let sumTokens = 0;
    let sumActive = 0;
    let sawModelPrompt = false;
    let sawModelSteps = false;
    let sawModelTok = false;
    for (const model of models) {
      if (!model || typeof model !== 'object') continue;
      const item = /** @type {Record<string, unknown>} */ (model);
      const mp = numericOrNull(item.prompts);
      if (mp !== null) {
        sumPrompts += mp;
        sawModelPrompt = true;
      }
      const ms = numericOrNull(item.steps);
      if (ms !== null) {
        sumSteps += ms;
        sawModelSteps = true;
      }
      const mt = parseTokenField(item.tokens);
      if (mt.total !== null) {
        sumTokens += mt.total;
        sumActive += numericOrNull(item.activeTokens) ?? mt.active ?? 0;
        sawModelTok = true;
      }
    }
    if (prompts === null && sawModelPrompt) prompts = sumPrompts;
    if (steps === null && sawModelSteps) steps = sumSteps;
    if (tokens === null && sawModelTok) {
      tokens = sumTokens;
      if (activeTokens === null) activeTokens = sumActive;
    }
  }

  if (prompts === null && steps === null && tokens === null && activeTokens === null) {
    return null;
  }

  return { prompts, steps, tokens, activeTokens };
}

/**
 * Collect OpenCode Zen counters. Failure of any individual window does not
 * reject the overall probe; all three windows failing marks `ok: false`.
 *
 * @param {Function} runner
 * @returns {Promise<Record<string, number | boolean | null>>}
 */
async function probeZen(runner) {
  const windows = [
    { key: 'daily', days: 0 },
    { key: 'weekly', days: 7 },
    { key: 'monthly', days: 30 },
  ];

  const results = await Promise.allSettled(
    windows.map(({ days }) =>
      Promise.resolve().then(() =>
        runner(['stats', '--days', String(days), '--models', '--json'], ZEN_TIMEOUT_MS),
      ),
    ),
  );

  const parsed = results.map((result) =>
    result.status === 'fulfilled' ? parseZenOutput(result.value) : null,
  );

  const [daily, weekly, monthly] = parsed;

  if (!daily && !weekly && !monthly) {
    return {
      ok: false,
      dailyRequests: null,
      weeklyRequests: null,
      monthlyRequests: null,
      todayTokens: null,
      todaySteps: null,
      weeklySteps: null,
      monthlySteps: null,
      weeklyTokens: null,
      monthlyTokens: null,
    };
  }

  return {
    ok: true,
    dailyRequests: daily?.prompts ?? null,
    weeklyRequests: weekly?.prompts ?? null,
    monthlyRequests: monthly?.prompts ?? null,
    todayTokens: daily?.tokens ?? daily?.activeTokens ?? null,
    todaySteps: daily?.steps ?? null,
    weeklySteps: weekly?.steps ?? null,
    monthlySteps: monthly?.steps ?? null,
    weeklyTokens: weekly?.tokens ?? weekly?.activeTokens ?? null,
    monthlyTokens: monthly?.tokens ?? monthly?.activeTokens ?? null,
  };
}

/**
 * Probe OpenCode Go (HTTP) and Zen (CLI) usage.
 *
 * @param {{
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 *   execImpl?: (args: string[], timeoutMs: number) => Promise<string> | string,
 *   timeoutMs?: number,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   nowMs?: number
 * }} [options]
 */
export async function probeOpenCode({
  apiKey,
  fetchImpl = fetch,
  execImpl,
  timeoutMs = 4500,
  maxRetries = 1,
  retryDelayMs = 250,
  nowMs,
} = {}) {
  const runner = typeof execImpl === 'function' ? execImpl : defaultExecImpl;
  const requestTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 4500;

  const [go, zen] = await Promise.all([
    probeGo({ apiKey, fetchImpl, timeoutMs: requestTimeout, maxRetries, retryDelayMs }),
    probeZen(runner),
  ]);

  return {
    ok: Boolean(go.ok || zen.ok),
    go,
    zen,
    rem5h: go.ok ? go.rolling?.remPct ?? null : null,
    reset5hAt: go.ok ? go.rolling?.resetsAt ?? null : null,
    rem7d: go.ok ? go.weekly?.remPct ?? null : null,
    reset7dAt: go.ok ? go.weekly?.resetsAt ?? null : null,
  };
}
