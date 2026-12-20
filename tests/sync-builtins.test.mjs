import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MODELS_DEV_API_URL,
  MODELS_DEV_PLACEHOLDER_PROBE_URL,
  PLATFORM_LOGO_URLS,
  PROVIDER_LOGO_URL,
  UPSTREAM_PROVIDERS,
  sanitizeBrandSvg,
} from '../sidecar/lib/pricing.mjs';
import { syncBuiltins } from '../scripts/sync-builtins.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'sync-builtins.mjs');

const PLACEHOLDER_SVG = '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" fill="#999999"/></svg>';

function makeSvg(tag) {
  return `<svg viewBox="0 0 24 24"><path id="${tag}" d="M0 0h24v24H0z" fill="#123456"/></svg>`;
}

function sanitizedSvg(tag) {
  const clean = sanitizeBrandSvg(makeSvg(tag));
  assert.ok(clean, `fixture svg ${tag} must sanitize`);
  return clean;
}

function makeTempRepo(t, seed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-sync-'));
  const snapshotPath = path.join(root, 'sidecar', 'lib', 'builtin-snapshot.json');
  fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
  if (seed !== undefined) {
    const text = typeof seed === 'string' ? seed : JSON.stringify(seed, null, 2) + '\n';
    fs.writeFileSync(snapshotPath, text, 'utf8');
  }
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, snapshotPath };
}

function makeSeedSnapshot() {
  const models = {
    'gpt-6.3-astra': {
      provider: 'openai',
      releaseDate: '2026-01-01',
      displayName: 'Old Astra',
      in: 1,
      cache: 0.1,
      cacheWrite: 1,
      out: 2,
    },
    'deepseek-v4.1-flash': {
      provider: 'deepseek',
      releaseDate: '2026-01-01',
      displayName: 'Old DeepSeek',
      supportsOffPeak: true,
      peak: { in: 1, cache: 0.1, out: 2 },
      offPeak: { in: 0.5, cache: 0.05, out: 1 },
    },
    'claude-opus-5-5': {
      provider: 'anthropic',
      releaseDate: '2026-01-01',
      displayName: 'Old Claude',
      in: 1,
      cache: 0.1,
      cacheWrite: 1,
      out: 2,
    },
  };
  for (let i = 1; i <= 12; i += 1) {
    const id = `retained-model-${String(i).padStart(2, '0')}`;
    models[id] = {
      provider: 'openai',
      releaseDate: '2025-01-01',
      displayName: `Retained ${i}`,
      in: i,
      cache: 0.1,
      out: i * 2,
    };
  }

  const providerNames = {
    openai: 'OpenAI',
    deepseek: 'DeepSeek',
    google: 'Google',
    anthropic: 'Anthropic',
    minimax: 'MiniMax',
    xai: 'xAI',
    moonshotai: 'Moonshot AI',
    zhipuai: 'Zhipu AI',
    alibaba: 'Alibaba',
    xiaomi: 'Xiaomi',
  };

  const platforms = {};
  for (const key of ['agy', 'gpt', 'opc']) platforms[key] = sanitizedSvg(`platform-${key}`);
  const providers = {};
  for (const id of UPSTREAM_PROVIDERS) providers[id] = sanitizedSvg(`provider-${id}`);

  return {
    schemaVersion: 1,
    providerNames,
    models,
    subscriptionModels: {
      AGY: ['gemini-4-neon', 'claude-opus-5-5'],
      GPT: ['gpt-5', 'gpt-6.3-astra'],
      OPC: ['deepseek-v4.1-flash'],
    },
    logos: {
      platforms,
      providers,
    },
  };
}

function makeUpstreamPayload() {
  return {
    openai: {
      name: 'OpenAI',
      models: {
        'gpt-6.3-astra': {
          name: 'Astra Live',
          release_date: '2026-12-01',
          cost: { input: 9, output: 45, cache_read: 0.9 },
        },
      },
    },
    deepseek: {
      name: 'DeepSeek',
      models: {
        'deepseek-v4.1-flash': {
          name: 'DeepSeek V4.1 Flash',
          release_date: '2026-11-25',
          cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
        },
      },
    },
    anthropic: {
      name: 'Anthropic',
      models: {
        'claude-opus-5-5': {
          name: 'Claude Opus 5.5',
          release_date: '2026-11-05',
          cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
        },
      },
    },
    google: { name: 'Google' },
    minimax: { name: 'MiniMax' },
    xai: { name: 'SpaceXSI' },
    moonshotai: { name: 'Moonshot AI' },
    zhipuai: { name: 'Zhipu AI' },
    alibaba: { name: 'Alibaba' },
    xiaomi: { name: 'Xiaomi' },
  };
}

function svgResponse(text, status = 200) {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    text: async () => text,
  };
}

function makeFetchImpl(upstream, opts = {}) {
  const calls = [];
  const platformOverrides = opts.platformLogos || {};
  const providerOverrides = opts.providerLogos || {};
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u === MODELS_DEV_API_URL) {
      if (opts.modelsError) throw new Error(opts.modelsError);
      if (opts.modelsStatus && opts.modelsStatus !== 200) {
        return svgResponse('upstream error', opts.modelsStatus);
      }
      return svgResponse(JSON.stringify(upstream));
    }
    if (u === MODELS_DEV_PLACEHOLDER_PROBE_URL) {
      if (opts.probeError) throw new Error('probe failed');
      return svgResponse(opts.probeSvg !== undefined ? opts.probeSvg : PLACEHOLDER_SVG);
    }
    for (const [key, urls] of Object.entries(PLATFORM_LOGO_URLS)) {
      if (urls.includes(u)) {
        if (Object.prototype.hasOwnProperty.call(platformOverrides, key)) {
          const override = platformOverrides[key];
          if (override instanceof Error) throw override;
          if (override && typeof override === 'object' && 'status' in override) {
            return svgResponse(override.body || '', override.status);
          }
          return svgResponse(String(override));
        }
        if (opts.platformError) throw new Error(opts.platformError);
        return svgResponse(makeSvg(`platform-${key}`));
      }
    }
    for (const id of UPSTREAM_PROVIDERS) {
      if (u === PROVIDER_LOGO_URL(id)) {
        if (Object.prototype.hasOwnProperty.call(providerOverrides, id)) {
          const override = providerOverrides[id];
          if (override instanceof Error) throw override;
          if (override && typeof override === 'object' && 'status' in override) {
            return svgResponse(override.body || '', override.status);
          }
          return svgResponse(String(override));
        }
        if (opts.providerError) throw new Error(opts.providerError);
        return svgResponse(makeSvg(`provider-${id}`));
      }
    }
    throw new Error(`unexpected fetch url: ${u}`);
  };
  return { fetchImpl, calls };
}

test('syncBuiltins checkClean skips dirty worktree with ok skip and zero reads/writes', async (t) => {
  const seedRaw = JSON.stringify(makeSeedSnapshot(), null, 2) + '\n';
  const repo = makeTempRepo(t, seedRaw);
  const past = new Date('2026-01-02T03:04:05.000Z');
  fs.utimesSync(repo.snapshotPath, past, past);
  const mtimeBefore = fs.statSync(repo.snapshotPath).mtimeMs;

  let fetchCalled = false;
  let execArgs = null;
  const res = await syncBuiltins({
    repoDir: repo.root,
    checkClean: true,
    quiet: true,
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('must not fetch when worktree is dirty');
    },
    execImpl: async (cmd, args, opts) => {
      execArgs = { cmd, args, opts };
      return ' M sidecar/lib/builtin-snapshot.json\n';
    },
  });

  assert.deepEqual(res, {
    ok: true,
    skipped: true,
    reason: 'dirty_worktree',
    changed: false,
  });
  assert.equal(fetchCalled, false);
  assert.equal(execArgs.cmd, 'git');
  assert.deepEqual(execArgs.args, ['status', '--porcelain']);
  assert.equal(path.resolve(execArgs.opts.cwd), path.resolve(repo.root));
  assert.equal(fs.readFileSync(repo.snapshotPath, 'utf8'), seedRaw);
  assert.equal(fs.statSync(repo.snapshotPath).mtimeMs, mtimeBefore);
});

test('syncBuiltins clean worktree check proceeds when git status is empty', async (t) => {
  const repo = makeTempRepo(t, makeSeedSnapshot());
  let execCalls = 0;
  const res = await syncBuiltins({
    repoDir: repo.root,
    checkClean: true,
    quiet: true,
    timeoutMs: 40,
    execImpl: async () => {
      execCalls += 1;
      return '';
    },
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(execCalls, 1);
  assert.deepEqual(res, {
    ok: true,
    skipped: true,
    reason: 'network_unavailable',
    changed: false,
  });
});

test('syncBuiltins skips silently on network error, timeout, or non-OK models.dev response', async (t) => {
  const seedRaw = JSON.stringify(makeSeedSnapshot(), null, 2) + '\n';
  const cases = [
    {
      name: 'throw',
      timeoutMs: 200,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    },
    {
      name: 'timeout',
      timeoutMs: 30,
      fetchImpl: () => new Promise(() => {}),
    },
    {
      name: 'non-ok',
      timeoutMs: 200,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        text: async () => 'Service Unavailable',
      }),
    },
  ];

  for (const c of cases) {
    const repo = makeTempRepo(t, seedRaw);
    const past = new Date('2026-02-03T04:05:06.000Z');
    fs.utimesSync(repo.snapshotPath, past, past);
    const mtimeBefore = fs.statSync(repo.snapshotPath).mtimeMs;
    const startedAt = Date.now();
    const res = await syncBuiltins({
      repoDir: repo.root,
      quiet: true,
      timeoutMs: c.timeoutMs,
      fetchImpl: c.fetchImpl,
    });
    const elapsed = Date.now() - startedAt;

    assert.deepEqual(
      res,
      { ok: true, skipped: true, reason: 'network_unavailable', changed: false },
      `${c.name}: should silently skip`,
    );
    assert.equal(fs.readFileSync(repo.snapshotPath, 'utf8'), seedRaw, `${c.name}: bytes untouched`);
    assert.equal(fs.statSync(repo.snapshotPath).mtimeMs, mtimeBefore, `${c.name}: mtime untouched`);
    assert.deepEqual(
      fs.readdirSync(path.dirname(repo.snapshotPath)),
      ['builtin-snapshot.json'],
      `${c.name}: no tmp files`,
    );
    if (c.name === 'timeout') {
      assert.ok(elapsed < 1500, `timeout should be fast, took ${elapsed}ms`);
    }
  }
});

test('syncBuiltins updates baseline models/providers once, then identical upstream payload is zero-churn', async (t) => {
  const seed = makeSeedSnapshot();
  const repo = makeTempRepo(t, seed);
  const upstream = makeUpstreamPayload();
  const mock = makeFetchImpl(upstream);

  const first = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    timeoutMs: 2000,
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(first.ok, true);
  assert.equal(first.skipped, false);
  assert.equal(first.changed, true);
  assert.ok(first.summary && typeof first.summary === 'object');

  const rawAfterFirst = fs.readFileSync(repo.snapshotPath, 'utf8');
  assert.ok(rawAfterFirst.endsWith('\n'));
  const snapshot = JSON.parse(rawAfterFirst);
  assert.deepEqual(Object.keys(snapshot), [
    'schemaVersion',
    'providerNames',
    'models',
    'subscriptionModels',
    'logos',
  ]);

  // Provider rename / refresh comes from compacted.providerNames.
  assert.equal(snapshot.providerNames.xai, 'SpaceXSI');
  assert.equal(Object.keys(snapshot.providerNames).length, 10);

  // Existing baseline model keys are updated fresh from compacted, retaining
  // peak/offPeak/displayName/releaseDate semantics, and baseline keys absent
  // from upstream are never wiped.
  const astra = snapshot.models['gpt-6.3-astra'];
  assert.equal(astra.provider, 'openai');
  assert.equal(astra.in, 9);
  assert.equal(astra.out, 45);
  assert.equal(astra.cache, 0.9);
  assert.equal(astra.displayName, 'Astra Live');
  assert.equal(astra.releaseDate, '2026-12-01');

  const ds = snapshot.models['deepseek-v4.1-flash'];
  assert.equal(ds.supportsOffPeak, true);
  assert.equal(ds.peak.in, 0.3);
  assert.equal(ds.peak.out, 1.2);
  assert.equal(ds.offPeak.in, 0.15);
  assert.equal(ds.offPeak.out, 0.6);
  assert.equal(ds.displayName, 'DeepSeek V4.1 Flash');
  assert.equal(ds.releaseDate, '2026-11-25');

  const claude = snapshot.models['claude-opus-5-5'];
  assert.equal(claude.provider, 'anthropic');
  assert.equal(claude.in, 4);
  assert.equal(claude.out, 20);
  assert.equal(claude.cache, 0.2);
  assert.equal(claude.cacheWrite, 5);
  assert.equal(claude.displayName, 'Claude Opus 5.5');
  assert.equal(claude.releaseDate, '2026-11-05');

  assert.equal(Object.keys(snapshot.models).length, 15);
  assert.equal(snapshot.models['retained-model-01'].in, 1);
  assert.equal(snapshot.models['retained-model-12'].in, 12);

  // Curated subscription fallback lists are preserved intact.
  assert.deepEqual(snapshot.subscriptionModels, seed.subscriptionModels);

  // Logos fetched from upstream are sanitized pure data.
  assert.equal(snapshot.logos.platforms.agy, sanitizedSvg('platform-agy'));
  assert.equal(snapshot.logos.providers.openai, sanitizedSvg('provider-openai'));
  assert.deepEqual(
    fs.readdirSync(path.dirname(repo.snapshotPath)),
    ['builtin-snapshot.json'],
    'atomic write leaves no tmp file behind',
  );

  // Second run with identical upstream payload must be byte-for-byte zero-churn.
  const past = new Date('2026-03-04T05:06:07.000Z');
  fs.utimesSync(repo.snapshotPath, past, past);
  const mtimeBefore = fs.statSync(repo.snapshotPath).mtimeMs;
  const mock2 = makeFetchImpl(upstream);
  const second = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    timeoutMs: 2000,
    fetchImpl: mock2.fetchImpl,
  });
  assert.deepEqual(second, { ok: true, skipped: false, changed: false });
  assert.equal(fs.readFileSync(repo.snapshotPath, 'utf8'), rawAfterFirst);
  assert.equal(fs.statSync(repo.snapshotPath).mtimeMs, mtimeBefore);
});

test('syncBuiltins applies upstream provider rename + valid new SVG atomically and rejects script/placeholder SVGs', async (t) => {
  const seed = makeSeedSnapshot();
  const repo = makeTempRepo(t, seed);
  const upstream = makeUpstreamPayload();
  upstream.xai = { name: 'SpaceXSI', models: {} };

  const newXaiSvg = '<svg viewBox="0 0 24 24"><path id="new-xai" d="M1 1h20v20H1z" fill="#ff5500"/></svg>';
  const maliciousSvg = '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>';
  const mock = makeFetchImpl(upstream, {
    providerLogos: {
      xai: newXaiSvg,
      openai: maliciousSvg,
      deepseek: PLACEHOLDER_SVG,
      google: '<svg viewBox="0 0 24 24"><foreignObject><div/></foreignObject></svg>',
    },
  });

  const res = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    timeoutMs: 2000,
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.changed, true);

  const raw = fs.readFileSync(repo.snapshotPath, 'utf8');
  const snapshot = JSON.parse(raw);
  assert.equal(snapshot.providerNames.xai, 'SpaceXSI');
  assert.equal(snapshot.logos.providers.xai, sanitizeBrandSvg(newXaiSvg));
  assert.notEqual(snapshot.logos.providers.xai, seed.logos.providers.xai);
  // Unsafe or placeholder SVGs are rejected and prior working logos preserved.
  assert.equal(snapshot.logos.providers.openai, seed.logos.providers.openai);
  assert.equal(snapshot.logos.providers.deepseek, seed.logos.providers.deepseek);
  assert.equal(snapshot.logos.providers.google, seed.logos.providers.google);
  assert.equal(raw.includes('<script'), false);
  assert.equal(raw.includes(PLACEHOLDER_SVG), false);
  assert.deepEqual(
    fs.readdirSync(path.dirname(repo.snapshotPath)),
    ['builtin-snapshot.json'],
    'no tmp artifacts remain after atomic write',
  );

  // Sanity: probe route is fetched exactly once per run.
  const probeCalls = mock.calls.filter((u) => u === MODELS_DEV_PLACEHOLDER_PROBE_URL);
  assert.equal(probeCalls.length, 1);
});

test('syncBuiltins preserves existing valid logos on logo fetch failure and honors dryRun without writing', async (t) => {
  const seed = makeSeedSnapshot();
  const seedRaw = JSON.stringify(seed, null, 2) + '\n';
  const repo = makeTempRepo(t, seedRaw);
  const past = new Date('2026-04-05T06:07:08.000Z');
  fs.utimesSync(repo.snapshotPath, past, past);
  const mtimeBefore = fs.statSync(repo.snapshotPath).mtimeMs;

  const upstream = makeUpstreamPayload();
  const mock = makeFetchImpl(upstream, {
    probeError: true,
    platformError: 'logo host blocked',
    providerError: 'logo host blocked',
  });

  const res = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    dryRun: true,
    timeoutMs: 2000,
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.changed, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.written, false);
  assert.equal(fs.readFileSync(repo.snapshotPath, 'utf8'), seedRaw, 'dryRun must not write');
  assert.equal(fs.statSync(repo.snapshotPath).mtimeMs, mtimeBefore, 'dryRun must not touch mtime');

  // Now run for real with logos failing: models update, all prior logos preserved.
  const mock2 = makeFetchImpl(upstream, {
    probeError: true,
    platformError: 'logo host blocked',
    providerError: 'logo host blocked',
  });
  const real = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    timeoutMs: 2000,
    fetchImpl: mock2.fetchImpl,
  });
  assert.equal(real.ok, true);
  assert.equal(real.changed, true);
  const snapshot = JSON.parse(fs.readFileSync(repo.snapshotPath, 'utf8'));
  assert.deepEqual(snapshot.logos, seed.logos);
  assert.equal(snapshot.models['gpt-6.3-astra'].in, 9);
});

test('syncBuiltins validates minimum models/providerNames counts before accepting upstream data', async (t) => {
  const repo = makeTempRepo(t); // missing snapshot -> fallback {}
  const upstream = {
    openai: {
      name: 'OpenAI',
      models: {
        'gpt-5': { name: 'GPT-5', cost: { input: 1, output: 2 } },
      },
    },
  };
  const mock = makeFetchImpl(upstream);
  const res = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    timeoutMs: 2000,
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'validation_failed');
  assert.equal(res.changed, false);
  assert.ok(Array.isArray(res.errors) && res.errors.length >= 1);
  assert.equal(fs.existsSync(repo.snapshotPath), false, 'invalid snapshot must not be written');
});

test('CLI --check-clean exits 0 with zero writes in a dirty worktree', (t) => {
  const seedRaw = JSON.stringify(makeSeedSnapshot(), null, 2) + '\n';
  const repo = makeTempRepo(t, seedRaw);
  const gitInit = spawnSync('git', ['init', '-q'], { cwd: repo.root, encoding: 'utf8' });
  assert.equal(gitInit.status, 0, `git init failed: ${gitInit.stderr}`);
  // Untracked file makes `git status --porcelain` non-empty.
  fs.writeFileSync(path.join(repo.root, 'in-progress.txt'), 'user work\n', 'utf8');
  const past = new Date('2026-05-06T07:08:09.000Z');
  fs.utimesSync(repo.snapshotPath, past, past);
  const mtimeBefore = fs.statSync(repo.snapshotPath).mtimeMs;

  const run = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--check-clean', '--repo-dir', repo.root],
    { encoding: 'utf8', timeout: 15000 },
  );

  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.stdout, '', 'skipped CLI run must stay completely silent by default');
  assert.equal(run.stderr, '');
  assert.equal(fs.readFileSync(repo.snapshotPath, 'utf8'), seedRaw);
  assert.equal(fs.statSync(repo.snapshotPath).mtimeMs, mtimeBefore);
  assert.equal(fs.readFileSync(path.join(repo.root, 'in-progress.txt'), 'utf8'), 'user work\n');
});

test('Codex review regression: syncBuiltins preserves curated Gemini Neon name against lagging models.dev Gemini 4 Neon and keeps DeepSeek cache rates', async (t) => {
  const seed = makeSeedSnapshot();
  seed.models['gemini-4-neon'] = {
    in: 3,
    cache: 0.15,
    out: 15,
    provider: 'google',
    displayName: 'Gemini Neon',
    releaseDate: '2026-12-01',
  };
  const repo = makeTempRepo(t, seed);
  const upstream = makeUpstreamPayload();
  upstream.google = {
    name: 'Google',
    models: {
      ...(upstream.google?.models || {}),
      'gemini-4-neon': {
        name: 'Gemini 4 Neon',
        cost: { input: 3, cache_read: 0.15, output: 15 },
        release_date: '2026-11-18',
      },
    },
  };
  upstream.deepseek = {
    name: 'DeepSeek',
    models: {
      ...(upstream.deepseek?.models || {}),
      'deepseek-v4.1-flash': {
        name: 'DeepSeek V4.1 Flash',
        cost: { input: 0.15, output: 0.6 },
        release_date: '2026-11-25',
      },
    },
  };
  const mock = makeFetchImpl(upstream);
  const res = await syncBuiltins({
    repoDir: repo.root,
    quiet: true,
    timeoutMs: 2000,
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(res.ok, true);
  const updated = JSON.parse(fs.readFileSync(repo.snapshotPath, 'utf8'));
  assert.equal(updated.models['gemini-4-neon'].displayName, 'Gemini Neon', 'lagging legacy-ID name must never downgrade curated Gemini Neon');
  assert.equal(updated.models['deepseek-v4.1-flash'].offPeak.cache, 0.003, 'omitted DeepSeek cache_read must preserve baseline offPeak cache');
  assert.equal(updated.models['deepseek-v4.1-flash'].peak.cache, 0.006, 'omitted DeepSeek cache_read must preserve baseline peak cache');
});
