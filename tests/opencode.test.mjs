import assert from 'node:assert/strict';
import { test } from 'node:test';

import { probeOpenCode } from '../sidecar/lib/opencode.mjs';

const FAKE_KEY = 'sk-test-not-a-real-key';

/**
 * @param {unknown} data
 * @param {number} [status]
 */
function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

/**
 * @param {unknown} data
 */
function usageResponse(data) {
  return jsonResponse({ usage: data });
}

/**
 * Mock `opencode stats` runner keyed by the `--days` value.
 *
 * @param {Record<string, unknown>} byDays
 */
function makeExec(byDays) {
  const calls = [];
  const run = (args, timeoutMs) => {
    calls.push({ args, timeoutMs });
    const index = args.indexOf('--days');
    const days = index === -1 ? '' : args[index + 1];
    if (!(days in byDays)) {
      throw new Error(`stats unavailable for --days ${days}`);
    }
    const value = byDays[days];
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
  run.calls = calls;
  return run;
}

test('maps OpenCode Go usage windows and parses Zen stats', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return usageResponse({
      rolling: { status: 'ok', percent: 12.3, resetsAt: '2026-05-01T17:00:00.000Z' },
      weekly: { status: 'warning', percent: 50, resetsAt: '2026-05-08T12:00:00.000Z' },
      monthly: { status: 'ok', percent: 100, resetsAt: '2026-05-31T12:00:00.000Z' },
    });
  };
  const execImpl = makeExec({
    0: { prompts: 5, tokens: 1000, activeTokens: 800 },
    7: { prompts: 35, tokens: 7000, activeTokens: 5000 },
    30: { prompts: 150, tokens: 30000, activeTokens: 20000 },
  });

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://opencode.ai/inference/go/v1/usage');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`);

  assert.equal(result.ok, true);
  assert.equal(result.go.ok, true);
  assert.equal(result.go.rolling.usedPct, 12.3);
  assert.equal(result.go.rolling.remPct, 87.7);
  assert.equal(result.go.rolling.status, 'ok');
  assert.equal(result.go.rolling.resetsAt, '2026-05-01T17:00:00.000Z');
  assert.equal(result.go.weekly.remPct, 50);
  assert.equal(result.go.monthly.remPct, 0);

  assert.equal(result.rem5h, 87.7);
  assert.equal(result.reset5hAt, '2026-05-01T17:00:00.000Z');
  assert.equal(result.rem7d, 50);
  assert.equal(result.reset7dAt, '2026-05-08T12:00:00.000Z');

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 5);
  assert.equal(result.zen.weeklyRequests, 35);
  assert.equal(result.zen.monthlyRequests, 150);
  assert.equal(result.zen.todayTokens, 1000);
  assert.equal(result.zen.todaySteps, null);
  assert.equal(result.zen.weeklySteps, null);
  assert.equal(result.zen.monthlySteps, null);
  assert.equal(result.zen.weeklyTokens, 7000);
  assert.equal(result.zen.monthlyTokens, 30000);

  assert.equal(execImpl.calls.length, 3);
  for (const call of execImpl.calls) {
    assert.equal(call.timeoutMs, 5000);
    assert.ok(call.args.includes('--models'));
    assert.ok(call.args.includes('--json'));
  }
});

test('reports missing_api_key without invoking fetch', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return usageResponse({});
  };
  const execImpl = makeExec({ 0: { prompts: 1, tokens: 2, activeTokens: 1 } });

  const result = await probeOpenCode({ apiKey: '', fetchImpl, execImpl });

  assert.equal(fetchCalls, 0);
  assert.equal(result.go.ok, false);
  assert.equal(result.go.error, 'missing_api_key');
  assert.equal(result.zen.ok, true);
  assert.equal(result.ok, true);
  assert.equal(result.rem5h, null);
  assert.equal(result.reset5hAt, null);
});

test('degrades gracefully on non-2xx responses', async () => {
  const fetchImpl = async () => jsonResponse({ error: 'rate limited' }, 429);
  const execImpl = makeExec({});

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl });

  assert.equal(result.go.ok, false);
  assert.equal(result.go.statusCode, 429);
  assert.equal(result.go.error, 'http_429');
  assert.equal(result.zen.ok, false);
  assert.deepEqual(result.zen, {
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
  });
  assert.equal(result.ok, false);
});

test('never throws when the network fails', async () => {
  const fetchImpl = async () => {
    throw new Error('network down');
  };
  const execImpl = makeExec({ 0: { prompts: 2, tokens: 20, activeTokens: 10 } });

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl });

  assert.equal(result.go.ok, false);
  assert.match(result.go.error, /network down/);
  assert.equal(result.zen.ok, true);
  assert.equal(result.ok, true);
});

test('tolerates partially failing Zen commands', async () => {
  const fetchImpl = async () =>
    usageResponse({
      rolling: { status: 'ok', percent: 10, resetsAt: '2026-05-01T17:00:00.000Z' },
      weekly: { status: 'ok', percent: 20, resetsAt: '2026-05-08T12:00:00.000Z' },
      monthly: { status: 'ok', percent: 30, resetsAt: '2026-05-31T12:00:00.000Z' },
    });
  const execImpl = makeExec({
    0: { prompts: 4, tokens: 400, activeTokens: 300 },
    30: { prompts: 90, tokens: 9000, activeTokens: 6000 },
  });

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 4);
  assert.equal(result.zen.weeklyRequests, null);
  assert.equal(result.zen.monthlyRequests, 90);
  assert.equal(result.zen.todayTokens, 400);
});

test('parses Zen output that includes surrounding log lines', async () => {
  const execImpl = makeExec({
    0: 'booting...\n{"prompts":7,"tokens":700,"activeTokens":600}\n',
    7: '{"prompts":14,"tokens":1400,"activeTokens":1200}',
    30: '{"prompts":28,"tokens":2800,"activeTokens":2400}',
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.go.ok, false);
  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 7);
  assert.equal(result.zen.weeklyRequests, 14);
  assert.equal(result.zen.monthlyRequests, 28);
  assert.equal(result.zen.todayTokens, 700);
});

test('handles an invalid usage payload without throwing', async () => {
  const fetchImpl = async () => jsonResponse({ not_usage: true });
  const execImpl = makeExec({});

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl });

  assert.equal(result.go.ok, false);
  assert.equal(result.go.error, 'invalid_response');
  assert.equal(result.ok, false);
});

test('parses real opencode stats CLI nested tokens and models array', async () => {
  const execImpl = makeExec({
    0: {
      prompts: 3,
      tokens: { input: 1000, output: 200, reasoning: 300, cache: { read: 5000, write: 0 } },
      models: [{ model: { id: 'deepseek-v4.1-flash-free' }, steps: 10, tokens: { input: 1000, output: 200 } }],
    },
    7: { prompts: 12, tokens: { input: 2000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } } },
    30: { prompts: 25, tokens: { input: 4000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 3);
  assert.equal(result.zen.weeklyRequests, 12);
  assert.equal(result.zen.monthlyRequests, 25);
  assert.equal(result.zen.todayTokens, 6500);
  assert.equal(result.zen.todaySteps, 10);
  assert.equal(result.zen.weeklySteps, null);
  assert.equal(result.zen.monthlySteps, null);
  assert.equal(result.zen.weeklyTokens, 2500);
  assert.equal(result.zen.monthlyTokens, 5000);
});

test('propagates weekly and monthly Zen steps and tokens alongside request counters', async () => {
  const execImpl = makeExec({
    0: { prompts: 5, steps: 11, tokens: 1000, activeTokens: 800 },
    7: { prompts: 35, steps: 77, tokens: 7000, activeTokens: 5000 },
    30: { prompts: 150, steps: 330, activeTokens: 20000 },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 5);
  assert.equal(result.zen.weeklyRequests, 35);
  assert.equal(result.zen.monthlyRequests, 150);
  assert.equal(result.zen.todaySteps, 11);
  assert.equal(result.zen.weeklySteps, 77);
  assert.equal(result.zen.monthlySteps, 330);
  assert.equal(result.zen.todayTokens, 1000);
  assert.equal(result.zen.weeklyTokens, 7000);
  assert.equal(result.zen.monthlyTokens, 20000, 'monthlyTokens falls back to activeTokens when tokens is absent');
});

test('retries probeGo once on transient TimeoutError or network failure and succeeds', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    return usageResponse({
      rolling: { status: 'ok', percent: 15, resetsAt: '2026-05-01T17:00:00.000Z' },
      weekly: { status: 'ok', percent: 30, resetsAt: '2026-05-08T12:00:00.000Z' },
      monthly: { status: 'ok', percent: 10, resetsAt: '2026-05-31T12:00:00.000Z' },
    });
  };
  const execImpl = makeExec({ 0: { prompts: 1, tokens: 100, activeTokens: 80 } });

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl, retryDelayMs: 0 });

  assert.equal(fetchCalls, 2);
  assert.equal(result.go.ok, true);
  assert.equal(result.rem5h, 85);
  assert.equal(result.rem7d, 70);
});

test('does not retry probeGo on HTTP 401/403/429 responses', async () => {
  for (const status of [401, 403, 429]) {
    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls += 1;
      return jsonResponse({ error: 'nope' }, status);
    };
    const execImpl = makeExec({});

    const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl, retryDelayMs: 0 });
    assert.equal(fetchCalls, 1, `expected no retry for HTTP ${status}`);
    assert.equal(result.go.ok, false);
    assert.equal(result.go.error, `http_${status}`);
  }
});

test('returns timeout error when probeGo times out on all attempts', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    const err = new Error('timed out');
    err.name = 'TimeoutError';
    throw err;
  };
  const execImpl = makeExec({});

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl, retryDelayMs: 0 });
  assert.equal(fetchCalls, 2);
  assert.equal(result.go.ok, false);
  assert.equal(result.go.error, 'timeout');
});

test('redacts apiKey and Authorization secrets from probeGo error strings', async () => {
  const secret = 'sk-opencode-secret-xyz987654';
  const fetchImpl = async () => {
    throw new Error(`Invalid header value Authorization: Bearer ${secret}`);
  };
  const execImpl = makeExec({});

  const result = await probeOpenCode({ apiKey: secret, fetchImpl, execImpl, retryDelayMs: 0 });
  assert.equal(result.go.ok, false);
  assert.equal(result.go.error.includes(secret), false);
  assert.match(result.go.error, /\[REDACTED\]/);
});

test('maps missing Go window percent to null instead of 100%', async () => {
  const fetchImpl = async () =>
    usageResponse({
      rolling: { status: 'ok', resetsAt: '2026-05-01T17:00:00.000Z' },
      weekly: { status: 'ok', percent: 25, resetsAt: '2026-05-08T12:00:00.000Z' },
    });
  const execImpl = makeExec({});

  const result = await probeOpenCode({ apiKey: FAKE_KEY, fetchImpl, execImpl, retryDelayMs: 0 });
  assert.equal(result.go.ok, true);
  assert.equal(result.go.rolling.usedPct, null);
  assert.equal(result.go.rolling.remPct, null);
  assert.equal(result.rem5h, null);
  assert.equal(result.rem7d, 75);
});

test('filters Zen stats models by providerID to exclude opencode-go and other providers', async () => {
  const execImpl = makeExec({
    0: {
      prompts: 99,
      tokens: 99999,
      models: [
        { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free', prompts: 4, tokens: 400, activeTokens: 300 },
        { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash', prompts: 50, tokens: 50000, activeTokens: 40000 },
        { providerID: 'anthropic', modelID: 'claude-opus', prompts: 45, tokens: 49599, activeTokens: 30000 },
      ],
    },
    7: {
      prompts: 20,
      tokens: 2000,
      models: [
        { providerID: 'opencode-zen', modelID: 'big-pickle', prompts: 10, tokens: 1000, activeTokens: 800 },
        { providerID: 'opencode-go', modelID: 'glm-5', prompts: 10, tokens: 1000, activeTokens: 800 },
      ],
    },
    30: {
      prompts: 30,
      tokens: 3000,
      models: [
        { providerID: 'opencode-go', modelID: 'glm-5', prompts: 30, tokens: 3000, activeTokens: 2000 },
      ],
    },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 4);
  assert.equal(result.zen.todayTokens, 400);
  assert.equal(result.zen.weeklyRequests, 10);
  assert.equal(result.zen.monthlyRequests, 0);
});

test('Zen parser recognizes providerId, nested model.providerID, slash prefix, and top-level array entries', async () => {
  const execImpl = makeExec({
    0: {
      prompts: 99,
      tokens: 9999,
      models: [
        { providerId: 'opencode-zen', modelId: 'big-pickle', prompts: 3, tokens: 300, activeTokens: 200 },
        { model: { providerID: 'opencode-go', id: 'glm-5' }, prompts: 20, tokens: 2000 },
        { modelID: 'opencode/alpha', prompts: 2, tokens: 150, activeTokens: 100 },
        { id: 'opencode-go/kimi-k2', prompts: 10, tokens: 500 },
      ],
    },
    7: [
      { providerId: 'opencode', prompts: 6, tokens: 600, activeTokens: 400 },
      { providerId: 'opencode-go', prompts: 50, tokens: 5000, activeTokens: 4000 },
    ],
    30: {
      prompts: 1,
      tokens: 10,
      models: [{ modelID: 'opencode-go/glm-5', prompts: 1, tokens: 10 }],
    },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 5);
  assert.equal(result.zen.todayTokens, 450);
  assert.equal(result.zen.weeklyRequests, 6);
  assert.equal(result.zen.monthlyRequests, 0);
});

test('Zen model-scoped steps populate todaySteps and ignore opencode-go steps', async () => {
  const execImpl = makeExec({
    0: {
      prompts: 99,
      tokens: 99999,
      models: [
        { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free', prompts: 4, steps: 10, tokens: { input: 100, output: 20 }, activeTokens: 120 },
        { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash', prompts: 50, steps: 999, tokens: 50000 },
        { providerID: 'anthropic', modelID: 'claude-opus', prompts: 45, steps: 777, tokens: 49599 },
      ],
    },
    7: {
      prompts: 20,
      tokens: 2000,
      models: [
        { providerID: 'opencode-zen', modelID: 'big-pickle', prompts: 10, steps: 12, tokens: 1000 },
        { providerID: 'opencode-go', modelID: 'glm-5', prompts: 10, steps: 88, tokens: 1000 },
      ],
    },
    30: {
      prompts: 30,
      tokens: 3000,
      models: [
        { providerID: 'opencode-go', modelID: 'glm-5', prompts: 30, steps: 300, tokens: 3000 },
      ],
    },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 4);
  assert.equal(result.zen.todayTokens, 120);
  assert.equal(result.zen.todaySteps, 10);
  assert.equal(result.zen.weeklyRequests, 10);
  assert.equal(result.zen.monthlyRequests, 0);
});

test('Zen parser sums model steps without provider scoping', async () => {
  const execImpl = makeExec({
    0: { models: [{ steps: 3 }, { steps: 4 }] },
    7: { models: [{ steps: 8 }] },
    30: { prompts: 2, tokens: 20, models: [{ steps: 9 }] },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, null);
  assert.equal(result.zen.todaySteps, 7);
  assert.equal(result.zen.todayTokens, null);
  assert.equal(result.zen.weeklyRequests, null);
});

test('Zen parser keeps steps-only top-level objects', async () => {
  const execImpl = makeExec({
    0: { steps: 7 },
    7: { prompts: 1, steps: 9, tokens: 10 },
    30: { prompts: 2, steps: 11, tokens: 20 },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, null);
  assert.equal(result.zen.todaySteps, 7);
  assert.equal(result.zen.todayTokens, null);
});

test('Zen top-level array entries accumulate steps', async () => {
  const execImpl = makeExec({
    0: [
      { providerId: 'opencode', prompts: 2, steps: 5, tokens: 100 },
      { providerId: 'opencode-go', prompts: 10, steps: 50, tokens: 900 },
    ],
    7: [{ providerId: 'opencode', prompts: 4, steps: 8, tokens: 200 }],
    30: [{ providerId: 'opencode', prompts: 8, steps: 16, tokens: 400 }],
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.dailyRequests, 2);
  assert.equal(result.zen.todayTokens, 100);
  assert.equal(result.zen.todaySteps, 5);
});

test('Zen parser returns todaySteps=null (not fake 0) when Zen model lacks steps field', async () => {
  const execImpl = makeExec({
    0: {
      models: [
        { providerID: 'opencode', modelID: 'deepseek-free', tokens: 500 },
        { providerID: 'opencode-go', modelID: 'glm-5', steps: 42, tokens: 900 },
      ],
    },
    7: { models: [{ providerID: 'opencode', modelID: 'deepseek-free', tokens: 500 }] },
    30: { models: [{ providerID: 'opencode', modelID: 'deepseek-free', tokens: 500 }] },
  });

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.todayTokens, 500);
  assert.equal(result.zen.todaySteps, null);
});


test('provider-scoped Zen models fall back to activeTokens and return null (not fake 0) when token fields are missing', async () => {
  const execImpl = (args) => {
    const daysIdx = args.indexOf('--days');
    const days = daysIdx >= 0 ? args[daysIdx + 1] : '';
    if (days === '0' || days === '1') {
      return JSON.stringify({
        models: [
          { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free', steps: 10, activeTokens: 4200 },
        ],
      });
    }
    if (days === '7') {
      return JSON.stringify({
        models: [
          { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free', steps: 50 },
        ],
      });
    }
    return JSON.stringify({
      models: [
        { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free', steps: 120, tokens: 99000 },
      ],
    });
  };

  const result = await probeOpenCode({
    apiKey: '',
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
    execImpl,
  });

  assert.equal(result.zen.ok, true);
  assert.equal(result.zen.todayTokens, 4200);
  assert.equal(result.zen.weeklyTokens, null);
  assert.equal(result.zen.monthlyTokens, 99000);
});
