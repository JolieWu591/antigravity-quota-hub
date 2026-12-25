import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import http from 'node:http';
import {
  BLOCK_END,
  BLOCK_START,
  QUOTA_BAR_PRO_END,
  QUOTA_BAR_PRO_START,
  REQUIRED_LIB_FILES,
  REQUIRED_UI_FILES,
  createInstaller,
  detectLeakedSecrets,
  extractMarkedBlock,
  removeMarkedBlock,
  upsertMarkedBlock,
  validateSidecarManifest,
} from '../install.mjs';
import { createQuotaServer } from '../sidecar/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-07-01T08:00:00.000Z');
const HOUR = 3600 * 1000;
const TEST_SECRET = 'oc_sk_test_install_verify_secret_987654';

test('REQUIRED_LIB_FILES includes pricing.mjs and builtin-snapshot.json and no longer includes ignored-records.mjs', () => {
  assert.ok(REQUIRED_LIB_FILES.includes('pricing.mjs'));
  assert.ok(REQUIRED_LIB_FILES.includes('builtin-snapshot.json'));
  assert.ok(REQUIRED_LIB_FILES.includes('upstream-drift.mjs'));
  assert.ok(REQUIRED_LIB_FILES.includes('upstream-baseline.json'));
  assert.equal(REQUIRED_LIB_FILES.includes('ignored-records.mjs'), false);
});

function createIsolatedEnv(t, { withChuanban = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-install-'));
  const homeDir = path.join(root, 'home');
  const geminiDir = path.join(homeDir, '.gemini');
  const pluginsRoot = path.join(geminiDir, 'config', 'plugins');
  const pluginDir = path.join(pluginsRoot, 'external-quota-bar');
  const themeUserDir = path.join(geminiDir, 'antigravity', 'theme-patch', 'user');
  const themePatchDir = path.join(geminiDir, 'antigravity', 'theme-patch');
  const upstreamBaselinePath = path.join(root, 'state', 'upstream-baseline.json');
  const themeBackupRoot = path.join(geminiDir, 'antigravity', 'theme-patch', 'backups', 'external-quota-bar');
  const configJsonPath = path.join(geminiDir, 'config', 'config.json');

  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.mkdirSync(themeUserDir, { recursive: true });

  const qbpJs = `/* __AG_PLUGIN_QUOTA_BAR_PRO_START__ */\nwindow.__QBP = { version: 3 };\n/* __AG_PLUGIN_QUOTA_BAR_PRO_END__ */`;
  const qbpCss = `/* __AG_PLUGIN_QUOTA_BAR_PRO_START__ */\n.qbp-pill { color: #0f0; }\n/* __AG_PLUGIN_QUOTA_BAR_PRO_END__ */`;
  fs.writeFileSync(path.join(themeUserDir, 'custom.js'), `${qbpJs}\n`, 'utf8');
  fs.writeFileSync(path.join(themeUserDir, 'custom.css'), `${qbpCss}\n`, 'utf8');

  const configPayload = {
    plugins: {
      'chuanban-diag': { enabled: true },
    },
  };
  fs.writeFileSync(configJsonPath, JSON.stringify(configPayload, null, 2), 'utf8');

  if (withChuanban) {
    fs.mkdirSync(path.join(pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server', 'server.mjs'),
      '// chuanban-diag sentinel\n',
      'utf8',
    );
    fs.mkdirSync(path.join(pluginsRoot, 'chuanban-token-analytics', 'sidecars', 'token_analytics'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(pluginsRoot, 'chuanban-token-analytics', 'sidecars', 'token_analytics', 'main.mjs'),
      '// chuanban-token-analytics sentinel\n',
      'utf8',
    );
  }

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    homeDir,
    geminiDir,
    pluginsRoot,
    pluginDir,
    themeUserDir,
    themePatchDir,
    upstreamBaselinePath,
    themeBackupRoot,
    configJsonPath,
    qbpJs,
    qbpCss,
    configRaw: JSON.stringify(configPayload, null, 2),
  };
}

async function startHostedStub(t, htmlBody) {
  const stub = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(htmlBody);
  });
  await new Promise((resolve, reject) => {
    stub.once('error', reject);
    stub.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => stub.close(resolve)));
  return `http://127.0.0.1:${stub.address().port}`;
}

async function startVerifyServer(t, env, { embedBackends } = {}) {
  const codexDir = path.join(env.root, 'codex');
  const sessionsDir = path.join(codexDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, 'session.jsonl'),
    `${JSON.stringify({
      timestamp: new Date(NOW).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        plan_type: 'plus',
        rate_limits: {
          primary: { used_percent: 15, resets_at: (NOW + 2 * HOUR) / 1000 },
          secondary: { used_percent: 30, resets_at: (NOW + 72 * HOUR) / 1000 },
        },
      },
    })}\n`,
    'utf8',
  );

  const resolvedEmbedBackends =
    embedBackends || {
      diag: { baseUrl: await startHostedStub(t, '<html><head></head><body>Diag</body></html>') },
      token: { baseUrl: await startHostedStub(t, '<html><head></head><body>Token</body></html>') },
    };

  const server = createQuotaServer({
    port: 0,
    dataDir: path.join(env.pluginDir, 'data'),
    codexDir,
    openCodeDbPath: path.join(env.root, 'missing-opencode.db'),
    pluginsDir: env.pluginsRoot,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    themePatchDir: env.themePatchDir,
    themeUserDir: env.themeUserDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    embedBackends: resolvedEmbedBackends,
    nowFn: () => NOW,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 10, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          weekly: { status: 'ok', percent: 20, resetsAt: new Date(NOW + 5 * 24 * HOUR).toISOString() },
          monthly: { status: 'ok', percent: 5, resetsAt: new Date(NOW + 20 * 24 * HOUR).toISOString() },
        },
      }),
    }),
    resetMonitorFetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        schemaVersion: 1,
        timezone: 'Asia/Shanghai',
        events: [],
        activities: [],
        monitor: { status: 'healthy' },
      }),
      headers: { get: () => null },
    }),
    execImpl: () => JSON.stringify({ prompts: 1, tokens: 100, activeTokens: 80 }),
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  return server.address().port;
}

test('validateSidecarManifest accepts valid Quota Hub manifest and rejects missing web UI or entrypoints', () => {
  const realManifest = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, 'plugin-template', 'sidecars', 'quota_bridge', 'sidecar.json'),
      'utf8',
    ),
  );
  const valid = validateSidecarManifest(realManifest);
  assert.equal(valid.ok, true);
  assert.equal(valid.hasWebUi, true);
  assert.equal(valid.hasSidebarView, true);
  assert.equal(valid.hasAuxPaneView, true);
  assert.equal(valid.displayName, '额度中枢');
  assert.deepEqual(valid.errors, []);

  const broken = validateSidecarManifest({
    display_name: 'Old Bridge',
    has_web_ui: false,
    ui_config: {
      display_name: 'Wrong',
      views: [{ path: '/global', entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR', title: 'Wrong' }],
    },
    env: {},
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.hasWebUi, false);
  assert.equal(broken.hasSidebarView, false);
  assert.equal(broken.hasAuxPaneView, false);
  assert.ok(broken.errors.length >= 3);

  assert.equal(validateSidecarManifest({ ...realManifest, env: { EXT_QUOTA_PORT: 'abc' } }).ok, false);
  assert.equal(validateSidecarManifest({ ...realManifest, env: { EXT_QUOTA_PORT: '0' } }).ok, false);
});

test('detectLeakedSecrets catches generic patterns and raw or URL-encoded known secrets without echoing them', () => {
  const secret = 'my-super-secret-value-987654';
  const clean = detectLeakedSecrets(
    [
      { source: '/api/quota', text: JSON.stringify({ ok: true, meta: { hasOpenCodeKey: true } }) },
      { source: '/api/hub/overview', text: JSON.stringify({ ok: true, diagnostics: { hasOpenCodeKey: true } }) },
    ],
    [secret],
  );
  assert.equal(clean.leaked, false);
  assert.deepEqual(clean.findings, []);

  const encoded = encodeURIComponent('tok/with+special=chars99');
  const dirty = detectLeakedSecrets(
    [
      { source: '/api/quota', text: `{"key":"${['oc', 'sk', 'abc123456'].join('_')}"}` },
      { source: '/api/hub/overview', text: `err: ${secret}` },
      { source: '/api/hub/tokens', text: `url=${encoded}` },
      { source: '/api/reset-monitor', text: '{"Authorization":"Bearer abcdefghijklmnop1234"}' },
    ],
    [secret, 'tok/with+special=chars99'],
  );
  assert.equal(dirty.leaked, true);
  assert.equal(dirty.findings.length, 4);
  const serialized = JSON.stringify(dirty);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(['oc', 'sk', 'abc123456'].join('_')), false);
  assert.equal(serialized.includes('abcdefghijklmnop1234'), false);
  assert.equal(serialized.includes(encoded), false);
});

test('extractMarkedBlock, upsertMarkedBlock, and removeMarkedBlock preserve unrelated blocks byte-for-byte', () => {
  const qbp = `${QUOTA_BAR_PRO_START}\nconsole.log("keep-me");\n${QUOTA_BAR_PRO_END}`;
  const ext = `${BLOCK_START}\nconsole.log("ext-v1");\n${BLOCK_END}`;
  const combined = `${qbp}\n\n${ext}\n`;

  assert.equal(extractMarkedBlock(combined, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END), qbp);
  assert.equal(extractMarkedBlock(combined, BLOCK_START, BLOCK_END), ext);
  assert.equal(extractMarkedBlock('only text', BLOCK_START, BLOCK_END), null);

  const updated = upsertMarkedBlock(combined, `${BLOCK_START}\nconsole.log("ext-v2");\n${BLOCK_END}`);
  assert.equal(extractMarkedBlock(updated, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END), qbp);
  assert.ok(updated.includes('ext-v2'));

  const removed = removeMarkedBlock(updated);
  assert.equal(removed.changed, true);
  assert.equal(extractMarkedBlock(removed.text, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END), qbp);
  assert.equal(extractMarkedBlock(removed.text, BLOCK_START, BLOCK_END), null);
});


test('install deploys all Quota Hub files idempotently, preserves QUOTA_BAR_PRO and secrets, and leaves Chuanban untouched', async (t) => {
  const env = createIsolatedEnv(t);
  const dataDir = path.join(env.pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const customCards = JSON.stringify({ version: 1, cards: [{ id: 'keep-1', label: 'Existing Card', status: 'active' }] });
  const secretsPayload = JSON.stringify({ opencodeGoApiKey: TEST_SECRET });
  fs.writeFileSync(path.join(dataDir, 'reset-cards.json'), customCards, 'utf8');
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), secretsPayload, 'utf8');

  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });

  const first = await installer.install();
  assert.equal(first.ok, true);
  assert.equal(first.seededResetCards, false);
  assert.equal(first.customJsChanged, true);
  assert.equal(first.customCssChanged, true);
  assert.equal(first.quotaBarProByteIdentical, true);
  assert.equal(first.externalQuotaByteIdentical, true);
  assert.equal(first.deployedAssetsComplete, true);
  assert.deepEqual(first.missingAssets, []);
  assert.equal(first.manifestCheck.ok, true);
  assert.ok(fs.existsSync(path.join(first.preBackupDir, 'custom.js')));
  assert.ok(fs.existsSync(path.join(first.postBackupDir, 'custom.css')));

  // Verify every backend module and UI static asset was deployed
  const sidecarDir = path.join(env.pluginDir, 'sidecars', 'quota_bridge');
  assert.ok(fs.existsSync(path.join(env.pluginDir, 'plugin.json')));
  assert.ok(fs.existsSync(path.join(sidecarDir, 'sidecar.json')));
  assert.ok(fs.existsSync(path.join(sidecarDir, 'server.mjs')));
  for (const libFile of REQUIRED_LIB_FILES) {
    assert.ok(fs.existsSync(path.join(sidecarDir, 'lib', libFile)), `missing lib/${libFile}`);
  }
  for (const uiFile of REQUIRED_UI_FILES) {
    assert.ok(fs.existsSync(path.join(sidecarDir, 'ui', uiFile)), `missing ui/${uiFile}`);
  }

  // Existing user data, config.json, and sibling Chuanban plugins are untouched
  assert.equal(fs.readFileSync(path.join(dataDir, 'reset-cards.json'), 'utf8'), customCards);
  assert.equal(fs.readFileSync(path.join(dataDir, 'secrets.local.json'), 'utf8'), secretsPayload);
  assert.equal(fs.readFileSync(env.configJsonPath, 'utf8'), env.configRaw);
  assert.equal(first.chuanbanCoexistence.diagInstalled, true);
  assert.equal(first.chuanbanCoexistence.tokenInstalled, true);
  assert.equal(first.chuanbanCoexistence.diagEnabled, true);
  assert.equal(first.chuanbanCoexistence.tokenEnabled, true);

  // QUOTA_BAR_PRO and EXTERNAL_QUOTA match byte-for-byte
  const installedJs = fs.readFileSync(path.join(env.themeUserDir, 'custom.js'), 'utf8');
  const installedCss = fs.readFileSync(path.join(env.themeUserDir, 'custom.css'), 'utf8');
  assert.equal(
    extractMarkedBlock(installedJs, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
    extractMarkedBlock(env.qbpJs, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
  );
  assert.equal(
    extractMarkedBlock(installedCss, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
    extractMarkedBlock(env.qbpCss, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
  );
  assert.equal(
    extractMarkedBlock(installedJs, BLOCK_START, BLOCK_END),
    fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'external-quota-bar.js'), 'utf8').trim(),
  );
  assert.equal(
    extractMarkedBlock(installedCss, BLOCK_START, BLOCK_END),
    fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'external-quota-bar.css'), 'utf8').trim(),
  );

  // Re-running install skips rewriting custom.js & custom.css when blocks are already identical
  const second = await installer.install();
  assert.equal(second.ok, true);
  assert.equal(second.customJsChanged, false);
  assert.equal(second.customCssChanged, false);
  assert.equal(second.quotaBarProByteIdentical, true);
});

test('uninstall removes only EXTERNAL_QUOTA blocks, recycles only external-quota-bar, and leaves zero residue', async (t) => {
  const env = createIsolatedEnv(t);
  const recycledPaths = [];
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
    recycleDirImpl: (target) => {
      recycledPaths.push(target);
      fs.rmSync(target, { recursive: true, force: true });
      return true;
    },
  });

  await installer.install();
  const res = await installer.uninstall();
  assert.equal(res.ok, true);
  assert.equal(res.jsRemoved, true);
  assert.equal(res.cssRemoved, true);
  assert.equal(res.quotaBarProByteIdentical, true);
  assert.equal(res.pluginRecycled, true);
  assert.equal(res.residualFree, true);
  assert.deepEqual(recycledPaths, [env.pluginDir]);

  // QUOTA_BAR_PRO and Chuanban plugins remain completely intact
  const jsAfter = fs.readFileSync(path.join(env.themeUserDir, 'custom.js'), 'utf8');
  const cssAfter = fs.readFileSync(path.join(env.themeUserDir, 'custom.css'), 'utf8');
  assert.equal(
    extractMarkedBlock(jsAfter, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
    extractMarkedBlock(env.qbpJs, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
  );
  assert.equal(
    extractMarkedBlock(cssAfter, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
    extractMarkedBlock(env.qbpCss, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
  );
  assert.equal(
    fs.readFileSync(path.join(env.pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server', 'server.mjs'), 'utf8'),
    '// chuanban-diag sentinel\n',
  );
  assert.equal(
    fs.readFileSync(
      path.join(env.pluginsRoot, 'chuanban-token-analytics', 'sidecars', 'token_analytics', 'main.mjs'),
      'utf8',
    ),
    '// chuanban-token-analytics sentinel\n',
  );

  // Guard refuses to recycle a directory that is not pluginsRoot/external-quota-bar
  // AND must not touch custom.js / custom.css when refusing.
  await installer.install();
  const jsBeforeGuarded = fs.readFileSync(path.join(env.themeUserDir, 'custom.js'), 'utf8');
  const cssBeforeGuarded = fs.readFileSync(path.join(env.themeUserDir, 'custom.css'), 'utf8');
  const guarded = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: path.join(env.pluginsRoot, 'chuanban-diag'),
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    recycleDirImpl: () => {
      throw new Error('must not be called');
    },
  });
  await assert.rejects(() => guarded.uninstall(), /Refusing recycle/);
  assert.equal(fs.readFileSync(path.join(env.themeUserDir, 'custom.js'), 'utf8'), jsBeforeGuarded);
  assert.equal(fs.readFileSync(path.join(env.themeUserDir, 'custom.css'), 'utf8'), cssBeforeGuarded);
});

test('verify passes end-to-end against real Quota Hub server and fails on broken manifest, missing route, or secret leak', async (t) => {
  const env = createIsolatedEnv(t);
  const dataDir = path.join(env.pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: TEST_SECRET }), 'utf8');

  const port = await startVerifyServer(t, env);
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port,
    waitForSidecarMs: 2000,
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  assert.equal(installed.restartRequired, false);

  const passRes = await installer.verify();
  assert.equal(passRes.verify, 'PASS');
  assert.equal(passRes.uiCheck.ok, true);
  assert.equal(passRes.quotaCheck.ok, true);
  assert.equal(passRes.quotaCheck.hasOpenCodeKey, true);
  assert.equal(passRes.overviewCheck.ok, true);
  assert.ok(passRes.overviewCheck.recommendedPlatform);
  assert.equal(passRes.diagCheck.ok, true);
  assert.equal(passRes.diagCheck.scope, 'gpt');
  assert.equal(passRes.pricingCheck.ok, true);
  assert.equal('ignoredRecordsCheck' in passRes, false);
  assert.equal(passRes.resetMonitorCheck.ok, true);
  assert.equal(passRes.resetMonitorCheck.antigravityOk, true);
  assert.ok(passRes.resetMonitorCheck.feedStatus);
  assert.equal(passRes.tokensCheck.ok, true);
  assert.equal(passRes.tokensCheck.opcOk, true);
  assert.equal(passRes.embedStatusCheck.ok, true);
  assert.equal(passRes.embedStatusCheck.diagInstalled, true);
  assert.equal(passRes.embedStatusCheck.tokenInstalled, true);
  assert.equal(passRes.embedStatusCheck.hostedPages?.length, 2);
  assert.equal(passRes.secretLeakCheck.leaked, false);

  // Truncated deployed server.mjs -> deployedAssetsComplete and verify must FAIL
  const deployedServerPath = path.join(env.pluginDir, 'sidecars', 'quota_bridge', 'server.mjs');
  const origServerText = fs.readFileSync(deployedServerPath, 'utf8');
  fs.writeFileSync(deployedServerPath, '', 'utf8');
  const truncatedRes = await installer.verify();
  assert.equal(truncatedRes.verify, 'FAIL');
  assert.equal(truncatedRes.status.deployedAssetsComplete, false);
  fs.writeFileSync(deployedServerPath, origServerText, 'utf8');

  // Missing/empty deployed builtin-snapshot.json -> verify must FAIL as a required lib file
  const deployedSnapshotPath = path.join(
    env.pluginDir,
    'sidecars',
    'quota_bridge',
    'lib',
    'builtin-snapshot.json',
  );
  const origSnapshotText = fs.readFileSync(deployedSnapshotPath, 'utf8');
  fs.writeFileSync(deployedSnapshotPath, '', 'utf8');
  const emptySnapshotRes = await installer.verify();
  assert.equal(emptySnapshotRes.verify, 'FAIL');
  assert.equal(emptySnapshotRes.status.deployedAssetsComplete, false);
  assert.ok(
    emptySnapshotRes.status.missingAssets.includes('sidecars/quota_bridge/lib/builtin-snapshot.json'),
  );
  fs.writeFileSync(deployedSnapshotPath, origSnapshotText, 'utf8');

  // Chuanban present on disk yet embed/status reports unavailable -> verify must FAIL
  const unreadyPort = await startVerifyServer(t, env, { embedBackends: { diag: null, token: null } });
  const unreadyInstaller = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: unreadyPort,
    waitForSidecarMs: 1000,
  });
  const unreadyRes = await unreadyInstaller.verify();
  assert.equal(unreadyRes.verify, 'FAIL');
  assert.equal(unreadyRes.embedStatusCheck.ok, false);

  // Corrupt sidecar.json -> verify must FAIL
  const manifestPath = path.join(env.pluginDir, 'sidecars', 'quota_bridge', 'sidecar.json');
  const originalManifest = fs.readFileSync(manifestPath, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify({ has_web_ui: false }), 'utf8');
  const badManifestRes = await installer.verify();
  assert.equal(badManifestRes.verify, 'FAIL');
  assert.equal(badManifestRes.status.manifestCheck.ok, false);
  fs.writeFileSync(manifestPath, originalManifest, 'utf8');

  // Server missing /api/hub/overview -> verify must FAIL
  const partialServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, version: '1.0.0', port: 0 }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  await new Promise((resolve) => partialServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => partialServer.close(resolve)));

  const partialInstaller = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: partialServer.address().port,
    waitForSidecarMs: 1000,
  });
  const missingEndpointRes = await partialInstaller.verify();
  assert.equal(missingEndpointRes.verify, 'FAIL');
  assert.equal(missingEndpointRes.overviewCheck.ok, false);

  // Server leaking TEST_SECRET -> verify must FAIL without echoing secret
  const leakyServer = http.createServer((req, res) => {
    if (req.url === '/global' || req.url === '/pane') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>额度中枢</title></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === '/api/quota') {
      res.end(JSON.stringify({ ok: true, gpt: {}, opc: {}, resetCards: [], leaked: TEST_SECRET }));
    } else if (req.url === '/api/hub/overview') {
      res.end(
        JSON.stringify({
          ok: true,
          platforms: { agy: {}, gpt: {}, opc: {} },
          recommendation: {},
          diagnostics: {},
        }),
      );
    } else if (req.url?.startsWith('/api/hub/diag')) {
      res.end(JSON.stringify({ ok: true, scope: 'gpt', quotaCards: [], summary: {}, items: [] }));
    } else if (req.url?.startsWith('/api/reset-monitor')) {
      const plat = req.url.includes('platform=antigravity') ? 'antigravity' : 'codex';
      res.end(JSON.stringify({ ok: true, platform: plat, banner: {}, stats: {}, calendar: {}, events: [] }));
    } else if (req.url?.startsWith('/api/hub/tokens')) {
      res.end(
        JSON.stringify({
          ok: true,
          sources: { agy: {}, gpt: {}, opc: {} },
          summary: { kpi: {}, platforms: {}, heatmap: {} },
          ext: { kpi: {} },
          view: { scope: 'opc', kpi: {}, daily: [] },
        }),
      );
    } else if (req.url === '/api/embed/status') {
      res.end(JSON.stringify({ ok: true, targets: { diag: {}, token: {} } }));
    } else {
      res.end('/* asset */');
    }
  });
  await new Promise((resolve) => leakyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => leakyServer.close(resolve)));

  const leakyInstaller = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: leakyServer.address().port,
    waitForSidecarMs: 1000,
  });
  const leakRes = await leakyInstaller.verify();
  assert.equal(leakRes.verify, 'FAIL');
  assert.equal(leakRes.secretLeakCheck.leaked, true);
  assert.equal(JSON.stringify(leakRes).includes(TEST_SECRET), false);

  // Server leaking TEST_SECRET on /health -> verify must FAIL and sidecarHealth must be redacted
  const leakyHealthServer = http.createServer((req, res) => {
    if (req.url === '/global' || req.url === '/pane') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>额度中枢</title></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, leaked: TEST_SECRET }));
    } else if (req.url === '/api/quota') {
      res.end(JSON.stringify({ ok: true, gpt: {}, opc: {}, resetCards: [] }));
    } else if (req.url === '/api/hub/overview') {
      res.end(
        JSON.stringify({
          ok: true,
          platforms: { agy: {}, gpt: {}, opc: {} },
          recommendation: { recommendedPlatform: 'gpt' },
          diagnostics: {},
        }),
      );
    } else if (req.url?.startsWith('/api/hub/diag')) {
      res.end(JSON.stringify({ ok: true, scope: 'gpt', quotaCards: [], summary: {}, items: [] }));
    } else if (req.url?.startsWith('/api/reset-monitor')) {
      const plat = req.url.includes('platform=antigravity') ? 'antigravity' : 'codex';
      res.end(JSON.stringify({ ok: true, platform: plat, sync: { feedStatus: 'aihot_live' }, banner: {}, stats: {}, calendar: {}, events: [] }));
    } else if (req.url?.startsWith('/api/hub/tokens')) {
      res.end(
        JSON.stringify({
          ok: true,
          sources: { agy: {}, gpt: {}, opc: {} },
          summary: { kpi: {}, platforms: {}, heatmap: {} },
          ext: { kpi: {} },
          view: { scope: 'opc', kpi: {}, daily: [] },
        }),
      );
    } else if (req.url === '/api/embed/status') {
      res.end(JSON.stringify({ ok: true, targets: { diag: { installed: true }, token: { installed: true } } }));
    } else if (req.url === '/embed/diag' || req.url === '/embed/token') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<html><script src="${req.url}/preload.js"></script></html>`);
    } else {
      res.end('/* asset */');
    }
  });
  await new Promise((resolve) => leakyHealthServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => leakyHealthServer.close(resolve)));

  const leakyHealthInstaller = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: leakyHealthServer.address().port,
    waitForSidecarMs: 1000,
  });
  const leakHealthRes = await leakyHealthInstaller.verify();
  assert.equal(leakHealthRes.verify, 'FAIL');
  assert.equal(leakHealthRes.secretLeakCheck.leaked, true);
  assert.ok(leakHealthRes.secretLeakCheck.findings.some((f) => f.source === '/health'));
  assert.equal(JSON.stringify(leakHealthRes).includes(TEST_SECRET), false);
});

test('install seeds empty reset-cards.json, rejects corrupt markers, rolls back on partial failure, and detects missing v2 diag route', async (t) => {
  // 1. Fresh install writes empty reset-cards.json (no fabricated personal card)
  const env1 = createIsolatedEnv(t);
  const inst1 = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env1.homeDir,
    geminiDir: env1.geminiDir,
    pluginsRoot: env1.pluginsRoot,
    pluginDir: env1.pluginDir,
    themeUserDir: env1.themeUserDir,
    themeBackupRoot: env1.themeBackupRoot,
    configJsonPath: env1.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  const res1 = await inst1.install();
  assert.equal(res1.ok, true);
  assert.equal(res1.seededResetCards, true);
  const seededJson = JSON.parse(fs.readFileSync(path.join(env1.pluginDir, 'data', 'reset-cards.json'), 'utf8'));
  assert.deepEqual(seededJson.cards, []);

  // 2. Corrupt/orphan markers refuse to overwrite and preserve user code
  const corruptJs = `/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */\nwindow.userCodeKeep = true;\n${BLOCK_START}\nold\n${BLOCK_END}\n`;
  fs.writeFileSync(path.join(env1.themeUserDir, 'custom.js'), corruptJs, 'utf8');
  await assert.rejects(() => inst1.install(), /Corrupt or duplicate/);
  assert.equal(fs.readFileSync(path.join(env1.themeUserDir, 'custom.js'), 'utf8'), corruptJs);

  // 3. Partial write failure on custom.css rolls back custom.js too
  const env2 = createIsolatedEnv(t);
  const origJs = fs.readFileSync(path.join(env2.themeUserDir, 'custom.js'), 'utf8');
  const origCss = fs.readFileSync(path.join(env2.themeUserDir, 'custom.css'), 'utf8');
  // Put an orphan marker only in custom.css so custom.js succeeds then custom.css throws
  const brokenCss = `${BLOCK_START}\n${origCss}`;
  fs.writeFileSync(path.join(env2.themeUserDir, 'custom.css'), brokenCss, 'utf8');
  const inst2 = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env2.homeDir,
    geminiDir: env2.geminiDir,
    pluginsRoot: env2.pluginsRoot,
    pluginDir: env2.pluginDir,
    themeUserDir: env2.themeUserDir,
    themeBackupRoot: env2.themeBackupRoot,
    configJsonPath: env2.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  await assert.rejects(() => inst2.install(), /Corrupt or duplicate/);
  assert.equal(fs.readFileSync(path.join(env2.themeUserDir, 'custom.js'), 'utf8'), origJs);
  assert.equal(fs.readFileSync(path.join(env2.themeUserDir, 'custom.css'), 'utf8'), brokenCss);

  // 4. Isolated v2 route check: legacy /api/embed/status & /global return 200 while only /api/hub/diag returns 404 -> restartRequired: true
  const env3 = createIsolatedEnv(t);
  const v1Server = http.createServer((req, res) => {
    if (req.url === '/global') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>额度中枢</title></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === '/api/embed/status') {
      res.end(JSON.stringify({ ok: true, targets: { diag: {}, token: {} } }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    }
  });
  await new Promise((resolve) => v1Server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => v1Server.close(resolve)));

  const inst3 = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env3.homeDir,
    geminiDir: env3.geminiDir,
    pluginsRoot: env3.pluginsRoot,
    pluginDir: env3.pluginDir,
    themeUserDir: env3.themeUserDir,
    themeBackupRoot: env3.themeBackupRoot,
    configJsonPath: env3.configJsonPath,
    port: v1Server.address().port,
    waitForSidecarMs: 1000,
  });
  const installV1Res = await inst3.install();
  assert.equal(installV1Res.ok, true);
  assert.equal(installV1Res.restartRequired, true);

  // 5. Secret copied into feedStatus / diagReason is redacted from verify() output too
  const leakyCopiedServer = http.createServer((req, res) => {
    if (req.url === '/global' || req.url === '/pane') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>额度中枢</title></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === '/api/quota') {
      res.end(JSON.stringify({ ok: true, gpt: {}, opc: {}, resetCards: [] }));
    } else if (req.url === '/api/hub/overview') {
      res.end(JSON.stringify({ ok: true, platforms: { agy: {}, gpt: {}, opc: {} }, recommendation: {}, diagnostics: {} }));
    } else if (req.url?.startsWith('/api/hub/diag')) {
      res.end(JSON.stringify({ ok: true, scope: 'gpt', quotaCards: [], summary: {}, items: [] }));
    } else if (req.url?.startsWith('/api/reset-monitor')) {
      const plat = req.url.includes('platform=antigravity') ? 'antigravity' : 'codex';
      res.end(JSON.stringify({ ok: true, platform: plat, sync: { feedStatus: `err_${TEST_SECRET}` }, banner: {}, stats: {}, calendar: {}, events: [] }));
    } else if (req.url?.startsWith('/api/hub/tokens')) {
      res.end(JSON.stringify({ ok: true, sources: { agy: {}, gpt: {}, opc: {} }, summary: { kpi: {}, platforms: {}, heatmap: {} }, ext: { kpi: {} }, view: { scope: 'opc', kpi: {}, daily: [] } }));
    } else if (req.url === '/api/embed/status') {
      res.end(JSON.stringify({ ok: true, targets: { diag: { unavailableReason: TEST_SECRET }, token: {} } }));
    } else {
      res.end('/* asset */');
    }
  });
  await new Promise((resolve) => leakyCopiedServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => leakyCopiedServer.close(resolve)));

  const env4 = createIsolatedEnv(t);
  const dataDir4 = path.join(env4.pluginDir, 'data');
  fs.mkdirSync(dataDir4, { recursive: true });
  fs.writeFileSync(path.join(dataDir4, 'secrets.local.json'), JSON.stringify({ opencodeGoApiKey: TEST_SECRET }), 'utf8');
  const inst4 = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env4.homeDir,
    geminiDir: env4.geminiDir,
    pluginsRoot: env4.pluginsRoot,
    pluginDir: env4.pluginDir,
    themeUserDir: env4.themeUserDir,
    themeBackupRoot: env4.themeBackupRoot,
    configJsonPath: env4.configJsonPath,
    port: leakyCopiedServer.address().port,
    waitForSidecarMs: 1000,
  });
  await inst4.install();
  const copiedLeakRes = await inst4.verify();
  assert.equal(copiedLeakRes.verify, 'FAIL');
  assert.equal(copiedLeakRes.secretLeakCheck.leaked, true);
  assert.equal(JSON.stringify(copiedLeakRes).includes(TEST_SECRET), false);

  // 6. Rollback deletes newly created custom.js when custom.js did not exist before install and custom.css fails
  const env6 = createIsolatedEnv(t);
  fs.unlinkSync(path.join(env6.themeUserDir, 'custom.js'));
  fs.writeFileSync(path.join(env6.themeUserDir, 'custom.css'), `${BLOCK_START}\n/* broken */`, 'utf8');
  const inst6 = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env6.homeDir,
    geminiDir: env6.geminiDir,
    pluginsRoot: env6.pluginsRoot,
    pluginDir: env6.pluginDir,
    themeUserDir: env6.themeUserDir,
    themeBackupRoot: env6.themeBackupRoot,
    configJsonPath: env6.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  await assert.rejects(() => inst6.install(), /Corrupt or duplicate/);
  assert.equal(fs.existsSync(path.join(env6.themeUserDir, 'custom.js')), false);
});

test('install deploys sidebar assets/logo.svg matching plugin.json and status detects missing assets/logo.svg', async (t) => {
  const pluginManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'plugin-template', 'plugin.json'), 'utf8'),
  );
  assert.equal(pluginManifest.logo, 'assets/logo.svg');

  const env = createIsolatedEnv(t);
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  assert.equal(installed.deployedAssetsComplete, true);
  assert.deepEqual(installed.missingAssets, []);

  const deployedLogoPath = path.join(env.pluginDir, 'assets', 'logo.svg');
  assert.ok(fs.existsSync(deployedLogoPath), 'expected deployed assets/logo.svg');
  const deployedLogo = fs.readFileSync(deployedLogoPath, 'utf8');
  const templateLogo = fs.readFileSync(path.join(REPO_ROOT, 'plugin-template', 'assets', 'logo.svg'), 'utf8');
  assert.ok(deployedLogo.includes('<svg'));
  assert.equal(deployedLogo, templateLogo);

  fs.unlinkSync(deployedLogoPath);
  const afterRemove = await installer.status();
  assert.equal(afterRemove.deployedAssetsComplete, false);
  assert.ok(afterRemove.missingAssets.includes('assets/logo.svg'));
});

test('install detects an old running sidecar missing /api/hub/pricing as restartRequired', async (t) => {
  const env = createIsolatedEnv(t);
  const oldSidecar = http.createServer((req, res) => {
    if (req.url === '/global') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>额度中枢</title></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === '/api/embed/status') {
      res.end(JSON.stringify({ ok: true, targets: { diag: {}, token: {} } }));
    } else if (req.url?.startsWith('/api/hub/diag')) {
      res.end(JSON.stringify({ ok: true, scope: 'gpt', quotaCards: [], summary: {}, items: [] }));
    } else if (req.url === '/api/hub/pricing') {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    }
  });
  await new Promise((resolve) => oldSidecar.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => oldSidecar.close(resolve)));

  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: oldSidecar.address().port,
    waitForSidecarMs: 1000,
  });
  const res = await installer.install();
  assert.equal(res.ok, true);
  assert.equal(res.sidecarHealth.ok, true);
  assert.equal(res.restartRequired, true, 'old sidecar without /api/hub/pricing must require restart');
});

test('install marks v1 sidecar restartRequired when pricing lacks v2 schema or ignored-records still responds 200', async (t) => {
  const startSidecar = async (handler) => {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return server;
  };
  const makeInstaller = (env, port) =>
    createInstaller({
      repoDir: REPO_ROOT,
      skipBuiltinSync: true,
      homeDir: env.homeDir,
      geminiDir: env.geminiDir,
      pluginsRoot: env.pluginsRoot,
      pluginDir: env.pluginDir,
      themeUserDir: env.themeUserDir,
      themeBackupRoot: env.themeBackupRoot,
      configJsonPath: env.configJsonPath,
      port,
      waitForSidecarMs: 1000,
    });
  const baseRoutes = (req, res, { pricing, ignoredStatus }) => {
    if (req.url === '/global') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>额度中枢</title></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === '/api/embed/status') {
      res.end(JSON.stringify({ ok: true, targets: { diag: {}, token: {} } }));
    } else if (req.url?.startsWith('/api/hub/diag')) {
      res.end(JSON.stringify({ ok: true, scope: 'gpt', quotaCards: [], summary: {}, items: [] }));
    } else if (req.url === '/api/hub/pricing') {
      res.end(JSON.stringify(pricing));
    } else if (req.url === '/api/hub/ignored-records') {
      res.statusCode = ignoredStatus;
      res.end(JSON.stringify({ ok: ignoredStatus === 200, records: [] }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    }
  };

  // Variant A: v1 pricing returns 200 but lacks subscriptions/providers.
  const envA = createIsolatedEnv(t);
  const oldPricingServer = await startSidecar((req, res) =>
    baseRoutes(req, res, {
      pricing: { ok: true, deepseekStatus: { offPeak: false }, allModels: [] },
      ignoredStatus: 404,
    }),
  );
  const resA = await makeInstaller(envA, oldPricingServer.address().port).install();
  assert.equal(resA.sidecarHealth.ok, true);
  assert.equal(resA.restartRequired, true, 'v1 pricing without subscriptions/providers must require restart');

  // Variant B: v2 pricing schema is present, but v1 ignored-records route still returns 200.
  const envB = createIsolatedEnv(t);
  const v1IgnoredServer = await startSidecar((req, res) =>
    baseRoutes(req, res, {
      pricing: {
        ok: true,
        deepseekStatus: { offPeak: false },
        subscriptionsSyncedAt: null,
        subscriptions: {
          AGY: { source: 'cli', models: [] },
          GPT: { source: 'codex_cache', models: [] },
          OPC: { source: 'cli', models: [] },
        },
        providers: [],
        allModels: [],
      },
      ignoredStatus: 200,
    }),
  );
  const resB = await makeInstaller(envB, v1IgnoredServer.address().port).install();
  assert.equal(resB.sidecarHealth.ok, true);
  assert.equal(resB.restartRequired, true, 'v1 ignored-records 200 must require restart');

  // Variant C: 89d56da-era sidecar has subscriptions/providers + 404 ignored-records,
  // but lacks live-subscription fields (subscriptionsSyncedAt / subscriptions.*.source).
  const envC = createIsolatedEnv(t);
  const preLiveSubServer = await startSidecar((req, res) =>
    baseRoutes(req, res, {
      pricing: {
        ok: true,
        deepseekStatus: { offPeak: false },
        subscriptions: { AGY: { models: [] }, GPT: { models: [] }, OPC: { models: [] } },
        providers: [],
        allModels: [],
      },
      ignoredStatus: 404,
    }),
  );
  const resC = await makeInstaller(envC, preLiveSubServer.address().port).install();
  assert.equal(resC.sidecarHealth.ok, true);
  assert.equal(
    resC.restartRequired,
    true,
    'sidecar lacking subscriptionsSyncedAt and per-subscription source must require restart',
  );
});

test('install invokes injected syncBuiltinsImpl before deploying lib and never fails when sync throws or is skipped', async (t) => {
  // 1. Default path calls injected sync with repoDir/quiet/timeoutMs and deploys snapshot
  const env1 = createIsolatedEnv(t);
  const calls1 = [];
  const inst1 = createInstaller({
    repoDir: REPO_ROOT,
    homeDir: env1.homeDir,
    geminiDir: env1.geminiDir,
    pluginsRoot: env1.pluginsRoot,
    pluginDir: env1.pluginDir,
    themeUserDir: env1.themeUserDir,
    themeBackupRoot: env1.themeBackupRoot,
    configJsonPath: env1.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
    syncBuiltinsImpl: async (opts) => {
      calls1.push(opts);
      return { ok: true, skipped: false, changed: false };
    },
  });
  const res1 = await inst1.install();
  assert.equal(res1.ok, true);
  assert.equal(calls1.length, 1);
  assert.deepEqual(calls1[0], { repoDir: REPO_ROOT, quiet: true, timeoutMs: 3000 });
  assert.equal(res1.builtinSnapshotSync.skipped, false);
  const deployedSnapshot = path.join(
    env1.pluginDir,
    'sidecars',
    'quota_bridge',
    'lib',
    'builtin-snapshot.json',
  );
  assert.ok(fs.existsSync(deployedSnapshot), 'builtin-snapshot.json must be deployed');
  assert.equal(
    fs.readFileSync(deployedSnapshot, 'utf8'),
    fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'lib', 'builtin-snapshot.json'), 'utf8'),
  );

  // 2. skipBuiltinSync: true bypasses sync entirely
  const env2 = createIsolatedEnv(t);
  let skippedCalls = 0;
  const inst2 = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env2.homeDir,
    geminiDir: env2.geminiDir,
    pluginsRoot: env2.pluginsRoot,
    pluginDir: env2.pluginDir,
    themeUserDir: env2.themeUserDir,
    themeBackupRoot: env2.themeBackupRoot,
    configJsonPath: env2.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
    syncBuiltinsImpl: async () => {
      skippedCalls += 1;
      throw new Error('must not be called');
    },
  });
  const res2 = await inst2.install();
  assert.equal(res2.ok, true);
  assert.equal(skippedCalls, 0);

  // 3. Thrown sync error is swallowed; install still succeeds
  const env3 = createIsolatedEnv(t);
  let errorCalls = 0;
  const inst3 = createInstaller({
    repoDir: REPO_ROOT,
    homeDir: env3.homeDir,
    geminiDir: env3.geminiDir,
    pluginsRoot: env3.pluginsRoot,
    pluginDir: env3.pluginDir,
    themeUserDir: env3.themeUserDir,
    themeBackupRoot: env3.themeBackupRoot,
    configJsonPath: env3.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
    syncBuiltinsImpl: async () => {
      errorCalls += 1;
      throw new Error('network exploded');
    },
  });
  const res3 = await inst3.install();
  assert.equal(res3.ok, true);
  assert.equal(errorCalls, 1);
  assert.equal(res3.builtinSnapshotSync.skipped, true);
  assert.equal(res3.builtinSnapshotSync.changed, false);
  assert.ok(fs.existsSync(path.join(env3.pluginDir, 'sidecars', 'quota_bridge', 'lib', 'builtin-snapshot.json')));

  // 4. EXT_QUOTA_NO_BUILTIN_SYNC=1 skips sync even without explicit option
  const env4 = createIsolatedEnv(t);
  const prevEnv = process.env.EXT_QUOTA_NO_BUILTIN_SYNC;
  process.env.EXT_QUOTA_NO_BUILTIN_SYNC = '1';
  try {
    let envSkippedCalls = 0;
    const inst4 = createInstaller({
      repoDir: REPO_ROOT,
      homeDir: env4.homeDir,
      geminiDir: env4.geminiDir,
      pluginsRoot: env4.pluginsRoot,
      pluginDir: env4.pluginDir,
      themeUserDir: env4.themeUserDir,
      themeBackupRoot: env4.themeBackupRoot,
      configJsonPath: env4.configJsonPath,
      port: 1,
      waitForSidecarMs: 0,
      fetchImpl: async () => {
        throw new Error('offline');
      },
      syncBuiltinsImpl: async () => {
        envSkippedCalls += 1;
        throw new Error('must not be called when env disables sync');
      },
    });
    const res4 = await inst4.install();
    assert.equal(res4.ok, true);
    assert.equal(envSkippedCalls, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.EXT_QUOTA_NO_BUILTIN_SYNC;
    else process.env.EXT_QUOTA_NO_BUILTIN_SYNC = prevEnv;
  }
});

test('installer.drift() is strictly read-only by default and only acceptBaseline updates the isolated baseline', async (t) => {
  const env = createIsolatedEnv(t);
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themePatchDir: env.themePatchDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });

  // Without a baseline: read-only check reports no_baseline and writes nothing.
  assert.equal(fs.existsSync(path.dirname(env.upstreamBaselinePath)), false);
  const noBaseline = installer.drift();
  assert.equal(noBaseline.ok, true);
  assert.equal(noBaseline.readOnly, true);
  assert.equal(noBaseline.status, 'no_baseline');
  assert.equal(noBaseline.baselinePath, env.upstreamBaselinePath);
  assert.equal(fs.existsSync(path.dirname(env.upstreamBaselinePath)), false);

  const accepted = installer.drift({ acceptBaseline: true });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.changed, true);
  assert.equal(accepted.baselinePath, env.upstreamBaselinePath);
  assert.ok(fs.existsSync(env.upstreamBaselinePath));
  const baselineRaw = fs.readFileSync(env.upstreamBaselinePath, 'utf8');

  const clean = installer.drift();
  assert.equal(clean.ok, true);
  assert.equal(clean.readOnly, true);
  assert.equal(clean.status, 'clean');
  assert.equal(clean.summary.installedCount, 3);
  assert.equal(clean.summary.driftedCount, 0);
  assert.equal(fs.readFileSync(env.upstreamBaselinePath, 'utf8'), baselineRaw);

  // Mutating a third-party surface flips subsequent checks to drifted, still read-only.
  const diagServerPath = path.join(
    env.pluginsRoot,
    'chuanban-diag',
    'sidecars',
    'diag_server',
    'server.mjs',
  );
  fs.writeFileSync(
    diagServerPath,
    "// chuanban-diag sentinel\nconst ROUTES = ['/api/new-drift-route'];\nexport function routes() { return ROUTES; }\n",
    'utf8',
  );
  const drifted = installer.drift();
  assert.equal(drifted.ok, true);
  assert.equal(drifted.readOnly, true);
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.summary.driftedCount, 1);
  assert.ok(drifted.reportText.includes('chuanban_diag'));
  assert.ok(drifted.copyPrompt.length > 0);
  assert.equal(fs.readFileSync(env.upstreamBaselinePath, 'utf8'), baselineRaw);

  // Accepting again updates the baseline and returns to clean.
  const reaccepted = installer.drift({ acceptBaseline: true });
  assert.equal(reaccepted.ok, true);
  assert.equal(reaccepted.changed, true);
  assert.notEqual(fs.readFileSync(env.upstreamBaselinePath, 'utf8'), baselineRaw);
  const cleanAgain = installer.drift();
  assert.equal(cleanAgain.status, 'clean');
  assert.equal(cleanAgain.summary.driftedCount, 0);
});

test('installer.verify() stays PASS with advisory upstreamDrift when drifted and stays silent when clean or upstream plugins are uninstalled', async (t) => {
  const env = createIsolatedEnv(t);
  const dataDir = path.join(env.pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await startVerifyServer(t, env);
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themePatchDir: env.themePatchDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port,
    waitForSidecarMs: 2000,
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  const accepted = installer.drift({ acceptBaseline: true });
  assert.equal(accepted.ok, true);

  const cleanRes = await installer.verify();
  assert.equal(cleanRes.verify, 'PASS');
  assert.equal(cleanRes.upstreamDriftCheck.ok, true);
  assert.equal(cleanRes.upstreamDriftCheck.readOnly, true);
  assert.equal(typeof cleanRes.upstreamDriftCheck.status, 'string');
  assert.equal(cleanRes.upstreamDrift.status, 'clean');
  assert.equal(cleanRes.upstreamDrift.readOnly, true);
  assert.equal(cleanRes.upstreamDrift.driftedCount, 0);
  assert.equal(cleanRes.upstreamDrift.installedCount, 3);
  assert.equal(cleanRes.upstreamDrift.hint, null);
  assert.deepEqual(cleanRes.upstreamDrift.driftedPlugins, []);

  // Upstream drift is advisory only: verify MUST still PASS while surfacing drift details.
  const diagServerPath = path.join(
    env.pluginsRoot,
    'chuanban-diag',
    'sidecars',
    'diag_server',
    'server.mjs',
  );
  fs.writeFileSync(
    diagServerPath,
    "// chuanban-diag sentinel\nconst R = ['/api/verify-drift-route'];\nexport function driftProbe() { return R; }\n",
    'utf8',
  );
  const driftedRes = await installer.verify();
  assert.equal(driftedRes.verify, 'PASS');
  assert.equal(driftedRes.upstreamDriftCheck.ok, true);
  assert.equal(driftedRes.upstreamDrift.status, 'drifted');
  assert.equal(driftedRes.upstreamDrift.readOnly, true);
  assert.equal(driftedRes.upstreamDrift.driftedCount, 1);
  assert.equal(driftedRes.upstreamDrift.driftedPlugins.length, 1);
  assert.equal(driftedRes.upstreamDrift.driftedPlugins[0].id, 'chuanban_diag');
  assert.equal(driftedRes.upstreamDrift.driftedPlugins[0].displayName, 'chuanban-diag（Antigravity 原版诊断）');
  assert.ok(driftedRes.upstreamDrift.driftedPlugins[0].changedSurfaceCount >= 1);
  assert.match(driftedRes.upstreamDrift.hint, /node install\.mjs drift/);

  // Uninstalled upstream plugins are reported as not_installed (silent clean), never crash.
  fs.rmSync(path.join(env.pluginsRoot, 'chuanban-diag'), { recursive: true, force: true });
  fs.rmSync(path.join(env.pluginsRoot, 'chuanban-token-analytics'), { recursive: true, force: true });
  const removedRes = await installer.verify();
  assert.equal(removedRes.verify, 'PASS');
  assert.equal(removedRes.upstreamDrift.status, 'clean');
  assert.equal(removedRes.upstreamDrift.readOnly, true);
  assert.equal(removedRes.upstreamDrift.driftedCount, 0);
  assert.equal(removedRes.upstreamDrift.installedCount, 1);
  assert.equal(removedRes.upstreamDrift.hint, null);
  assert.deepEqual(removedRes.upstreamDrift.driftedPlugins, []);
});

test('installer.drift({ acceptBaseline: true }) syncs the deployed sidecars/quota_bridge/lib/upstream-baseline.json after install()', async (t) => {
  const env = createIsolatedEnv(t);
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themePatchDir: env.themePatchDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  const deployedBaselinePath = path.join(
    env.pluginDir,
    'sidecars',
    'quota_bridge',
    'lib',
    'upstream-baseline.json',
  );
  assert.ok(fs.existsSync(deployedBaselinePath));
  const deployedBefore = fs.readFileSync(deployedBaselinePath, 'utf8');

  const diagServerPath = path.join(
    env.pluginsRoot,
    'chuanban-diag',
    'sidecars',
    'diag_server',
    'server.mjs',
  );
  fs.writeFileSync(
    diagServerPath,
    "// chuanban-diag changed\nconst R = ['/api/synced-baseline-route'];\nexport function syncedProbe() { return R; }\n",
    'utf8',
  );

  const accepted = installer.drift({ acceptBaseline: true });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.changed, true);
  assert.equal(accepted.deployedBaselineSynced, true);
  const repoBaseline = fs.readFileSync(env.upstreamBaselinePath, 'utf8');
  const deployedAfter = fs.readFileSync(deployedBaselinePath, 'utf8');
  assert.equal(deployedAfter, repoBaseline);
  assert.notEqual(deployedAfter, deployedBefore);

  const again = installer.drift({ acceptBaseline: true });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.deployedBaselineSynced, false);
});

test('verify() treats HTTP 200 degraded /api/hub/upstream-drift payload as healthy with degraded flag, no restartRequired', async (t) => {
  const env = createIsolatedEnv(t);
  const dataDir = path.join(env.pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await startVerifyServer(t, env);
  const degradedPayload = { ok: false, readOnly: true, canAcceptBaseline: true, status: 'error', plugins: [] };
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themePatchDir: env.themePatchDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port,
    waitForSidecarMs: 2000,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/hub/upstream-drift')) {
        return new Response(JSON.stringify(degradedPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return fetch(url, init);
    },
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  assert.equal(installed.restartRequired, false);
  const accepted = installer.drift({ acceptBaseline: true });
  assert.equal(accepted.ok, true);

  const res = await installer.verify();
  assert.equal(res.verify, 'PASS');
  assert.equal(res.upstreamDriftCheck.ok, true);
  assert.equal(res.upstreamDriftCheck.degraded, true);
  assert.equal(res.upstreamDriftCheck.status, 'error');
  assert.equal(res.upstreamDriftCheck.readOnly, true);
});

test('install detects an old running sidecar missing canAcceptBaseline capability as restartRequired', async (t) => {
  const env = createIsolatedEnv(t);
  const dataDir = path.join(env.pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await startVerifyServer(t, env);
  const legacyDriftPayload = { ok: true, readOnly: true, status: 'clean', plugins: [] };
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themePatchDir: env.themePatchDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port,
    waitForSidecarMs: 2000,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/hub/upstream-drift')) {
        return new Response(JSON.stringify(legacyDriftPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return fetch(url, init);
    },
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  assert.equal(installed.restartRequired, true);
});

test('install writes data/install-origin.json pointing to upstreamBaselinePath without touching QUOTA_BAR_PRO or source baseline', async (t) => {
  const env = createIsolatedEnv(t);
  const installer = createInstaller({
    repoDir: REPO_ROOT,
    skipBuiltinSync: true,
    homeDir: env.homeDir,
    geminiDir: env.geminiDir,
    pluginsRoot: env.pluginsRoot,
    pluginDir: env.pluginDir,
    themeUserDir: env.themeUserDir,
    themePatchDir: env.themePatchDir,
    upstreamBaselinePath: env.upstreamBaselinePath,
    themeBackupRoot: env.themeBackupRoot,
    configJsonPath: env.configJsonPath,
    port: 1,
    waitForSidecarMs: 0,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });

  const installed = await installer.install();
  assert.equal(installed.ok, true);
  assert.equal(fs.existsSync(env.upstreamBaselinePath), false, 'install must not create the source baseline');

  const originPath = path.join(env.pluginDir, 'data', 'install-origin.json');
  assert.ok(fs.existsSync(originPath), 'expected data/install-origin.json');
  const originRaw = fs.readFileSync(originPath, 'utf8');
  assert.deepEqual(JSON.parse(originRaw), {
    schemaVersion: 1,
    sourceBaselinePath: env.upstreamBaselinePath,
  });
  assert.equal(originRaw, `${JSON.stringify({ schemaVersion: 1, sourceBaselinePath: env.upstreamBaselinePath }, null, 2)}\n`);

  // QUOTA_BAR_PRO remains byte-identical and sibling plugins untouched.
  assert.equal(
    extractMarkedBlock(fs.readFileSync(path.join(env.themeUserDir, 'custom.js'), 'utf8'), QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
    extractMarkedBlock(env.qbpJs, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
  );
  assert.equal(
    extractMarkedBlock(fs.readFileSync(path.join(env.themeUserDir, 'custom.css'), 'utf8'), QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
    extractMarkedBlock(env.qbpCss, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END),
  );
  assert.equal(fs.readFileSync(env.configJsonPath, 'utf8'), env.configRaw);

  // Reinstall rewrites idempotently.
  const reinstalled = await installer.install();
  assert.equal(reinstalled.ok, true);
  assert.equal(fs.readFileSync(originPath, 'utf8'), originRaw);
});

test('install.mjs drift --exit-code returns exit code 2 on drift (matching scripts/check-upstream-drift.mjs)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-install-cli-drift-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const diagBase = path.join(homeDir, '.gemini', 'config', 'plugins', 'chuanban-diag');
  fs.mkdirSync(path.join(diagBase, 'sidecars', 'diag_server'), { recursive: true });
  fs.writeFileSync(
    path.join(diagBase, 'plugin.json'),
    `${JSON.stringify({ name: 'chuanban-diag', version: '999.0.0' }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(diagBase, 'sidecars', 'diag_server', 'server.mjs'),
    "const R = ['/api/cli-drift-probe'];\nexport function cliProbe() { return R; }\n",
    'utf8',
  );
  const childEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };

  const withExitCode = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'install.mjs'), 'drift', '--exit-code'],
    { cwd: REPO_ROOT, encoding: 'utf8', env: childEnv },
  );
  assert.equal(withExitCode.status, 2, withExitCode.stderr || withExitCode.stdout);

  const withoutExitCode = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'install.mjs'), 'drift'],
    { cwd: REPO_ROOT, encoding: 'utf8', env: childEnv },
  );
  assert.equal(withoutExitCode.status, 0, withoutExitCode.stderr || withoutExitCode.stdout);
});
