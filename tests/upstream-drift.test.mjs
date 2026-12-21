import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_BASELINE_PATH,
  QUOTA_BAR_PRO_END,
  QUOTA_BAR_PRO_START,
  UPSTREAM_DRIFT_SCHEMA_VERSION,
  UPSTREAM_PLUGIN_SPECS,
  acceptUpstreamBaseline,
  buildAlignmentPrompt,
  checkUpstreamDrift,
  collectUpstreamSnapshot,
  compareUpstreamDrift,
  extractCssSignature,
  extractHtmlSignature,
  extractJsSignature,
  extractQuotaBarThemeRules,
  formatDriftReport,
  sanitizeDriftString,
} from '../sidecar/lib/upstream-drift.mjs';
import { parseDriftCliArgs, runDriftCli } from '../scripts/check-upstream-drift.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'check-upstream-drift.mjs');

const PROMPT_INSTRUCTION =
  '请先逐项帮我核对上面哪些上游改动需要同步到 external-quota-bar、给出具体修改方案等我确认后再动手，绝不要未经我同意直接改代码或更新基准指纹。';

const QBP_START_COMMENT = '/* __AG_PLUGIN_QUOTA_BAR_PRO_START__ */';
const QBP_END_COMMENT = '/* __AG_PLUGIN_QUOTA_BAR_PRO_END__ */';

/* ------------------------------------------------------------------ */
/* Fixture helpers                                                     */
/* ------------------------------------------------------------------ */

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function insertBeforeQbpEnd(filePath, snippet) {
  const text = fs.readFileSync(filePath, 'utf8');
  assert.ok(text.includes(QBP_END_COMMENT), `fixture missing QBP end marker in ${filePath}`);
  fs.writeFileSync(filePath, text.replace(QBP_END_COMMENT, `${snippet}\n${QBP_END_COMMENT}`), 'utf8');
}

function makeDiagFixture(env) {
  const base = path.join(env.pluginsRoot, 'chuanban-diag');
  env.paths.diag = {
    pluginJson: path.join(base, 'plugin.json'),
    html: path.join(base, 'sidecars', 'diag_server', 'ui', 'index.html'),
    css: path.join(base, 'sidecars', 'diag_server', 'ui', 'app.css'),
    appJs: path.join(base, 'sidecars', 'diag_server', 'ui', 'app.js'),
    logicJs: path.join(base, 'sidecars', 'diag_server', 'ui', 'diag-logic.js'),
    server: path.join(base, 'sidecars', 'diag_server', 'server.mjs'),
    diagnostics: path.join(base, 'sidecars', 'diag_server', 'lib', 'diagnostics.mjs'),
    parser: path.join(base, 'sidecars', 'diag_server', 'lib', 'parser.mjs'),
    pricing: path.join(base, 'sidecars', 'diag_server', 'lib', 'pricing.mjs'),
    quota: path.join(base, 'sidecars', 'diag_server', 'lib', 'quota.mjs'),
    quotaCli: path.join(base, 'sidecars', 'diag_server', 'lib', 'quota-cli.mjs'),
  };
  const p = env.paths.diag;
  writeFile(p.pluginJson, `${JSON.stringify({ name: 'chuanban-diag', version: '1.0.0' }, null, 2)}\n`);
  writeFile(p.server, [
    "import { buildDiagnostics } from './lib/diagnostics.mjs';",
    "const API_ROUTES = ['/api/health', '/api/update', '/api/quota', '/api/query'];",
    'export function startDiagServer() { return API_ROUTES; }',
    '',
  ].join('\n'));
  writeFile(p.html, [
    '<!doctype html>',
    '<html><head>',
    '  <link rel="stylesheet" href="/app.css">',
    '  <script src="/app.js"></script>',
    '  <script src="/diag-logic.js"></script>',
    '  <script src="https://cdn.example.com/analytics.js"></script>',
    '</head><body>',
    '  <!-- <div id="diag-commented-out"></div> -->',
    '  <div id="diag-app" data-view="overview">',
    '    <button id="diag-refresh-btn" data-action="refresh">刷新</button>',
    '  </div>',
    '</body></html>',
    '',
  ].join('\n'));
  writeFile(p.css, [
    '.diag-topbar { min-height: 44px; }',
    '#diag-app { --diag-gap: 6px; }',
    '',
  ].join('\n'));
  writeFile(p.appJs, [
    "const hook = '#diag-refresh-btn';",
    "fetch('/api/quota');",
    'export function bootDiag() { return hook; }',
    '',
  ].join('\n'));
  writeFile(p.logicJs, "export function explainDiagnostics(rows) { return rows.length; }\n");
  writeFile(p.diagnostics, 'export function buildDiagnostics(rows) { return rows; }\n');
  writeFile(p.parser, 'export function parseRequests(lines) { return lines; }\n');
  writeFile(p.pricing, 'export function computeCost(tokens, price) { return tokens * price; }\n');
  writeFile(p.quota, 'export function normalizeQuotaPools(pools) { return pools; }\n');
  writeFile(p.quotaCli, "export function readCliQuota() { return '/api/quota'; }\n");
}

function makeTokenFixture(env) {
  const base = path.join(env.pluginsRoot, 'chuanban-token-analytics');
  env.paths.token = {
    pluginJson: path.join(base, 'plugin.json'),
    html: path.join(base, 'sidecars', 'token_analytics', 'index.html'),
    css: path.join(base, 'sidecars', 'token_analytics', 'styles.css'),
    appJs: path.join(base, 'sidecars', 'token_analytics', 'app.js'),
    main: path.join(base, 'sidecars', 'token_analytics', 'main.mjs'),
    sqlite: path.join(base, 'sidecars', 'token_analytics', 'sqlite_reader.mjs'),
    quotaCli: path.join(base, 'sidecars', 'token_analytics', 'quota_cli.mjs'),
  };
  const p = env.paths.token;
  writeFile(p.pluginJson, `${JSON.stringify({ name: 'chuanban-token-analytics', version: '2.0.0' }, null, 2)}\n`);
  writeFile(p.main, [
    "const API_ROUTES = ['/api/health', '/api/analytics', '/api/quota'];",
    'export function startTokenServer() { return API_ROUTES; }',
    '',
  ].join('\n'));
  writeFile(p.html, [
    '<!doctype html>',
    '<html><head>',
    '  <link rel="stylesheet" href="/styles.css">',
    '  <script src="/app.js"></script>',
    '  <script src="data:text/javascript,void 0"></script>',
    '</head><body>',
    '  <div id="ta-app" data-metric="tokens">',
    '    <button id="ta-quota-toggle" data-action="toggle">实时配额</button>',
    '    <div id="cursor-tip" class="cursor-tip"></div>',
    '  </div>',
    '</body></html>',
    '',
  ].join('\n'));
  writeFile(p.css, [
    ':root { --ta-tip-radius: 8px; }',
    '.cursor-tip {',
    '  max-width: 280px;',
    '  border-radius: var(--ta-tip-radius);',
    '}',
    '#ta-app .ta-topbar { display: flex; }',
    '',
  ].join('\n'));
  writeFile(p.appJs, [
    "const tip = '#cursor-tip';",
    "export function bootTokenAnalytics() { fetch('/api/analytics'); return tip; }",
    '',
  ].join('\n'));
  writeFile(p.sqlite, 'export function readTokenRows(db) { return db; }\n');
  writeFile(p.quotaCli, 'export function probeRealtimeQuota() { return null; }\n');
}

function makeQuotaBarProFixture(env) {
  env.paths.qbp = {
    manifest: path.join(env.themePatchDir, 'core', 'manifest.json'),
    themeCss: path.join(env.themePatchDir, 'core', 'theme.css'),
    themesPlugin: path.join(env.pluginsRoot, 'chuanban-antigravity-themes', 'plugin.json'),
    customJs: path.join(env.themeUserDir, 'custom.js'),
    customCss: path.join(env.themeUserDir, 'custom.css'),
  };
  const p = env.paths.qbp;
  writeFile(p.manifest, `${JSON.stringify({ name: 'chuanban-antigravity-themes', version: '1.2.0' }, null, 2)}\n`);
  writeFile(p.themesPlugin, `${JSON.stringify({ name: 'chuanban-antigravity-themes', version: '1.5.0' }, null, 2)}\n`);
  writeFile(p.customJs, [
    QBP_START_COMMENT,
    '(function () {',
    "  const hook = '#ag-sidebar-quota-btn';",
    "  const cls = 'ag-qb-compact-row';",
    '  window.__QBP = { version: 3, hook, cls };',
    '})();',
    QBP_END_COMMENT,
    '',
    '/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */',
    'window.__EXTERNAL_QUOTA__ = { version: 1, label: "external quota" };',
    '/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */',
    '',
  ].join('\n'));
  writeFile(p.customCss, [
    QBP_START_COMMENT,
    '#ag-sidebar-quota-btn {',
    '  display: flex;',
    '  gap: 5px;',
    '}',
    '.ag-qb-compact-text {',
    '  white-space: nowrap;',
    '}',
    QBP_END_COMMENT,
    '',
    '/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */',
    '#ag-sidebar-quota-external { color: #fff; }',
    '/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */',
    '',
  ].join('\n'));
  writeFile(p.themeCss, [
    '/* base chat / wallpaper */',
    '.chat-wallpaper {',
    "  background-image: url('wallpaper.png');",
    '}',
    '',
    '#ag-sidebar-quota-btn {',
    '  opacity: 1;',
    '}',
    '',
    '.ag-qb-ring progress {',
    '  stroke: var(--ag-qb-ring-color);',
    '}',
    '',
    '@media (max-width: 720px) {',
    '  .ag-qb-compact-row {',
    '    padding: 2px 4px;',
    '  }',
    '  .chat-wallpaper {',
    '    display: none;',
    '  }',
    '}',
    '',
    '@supports (display: grid) {',
    '  #ag-sidebar-quota-wrap {',
    '    display: grid;',
    '  }',
    '}',
    '',
    '@keyframes ag-qb-spin {',
    '  from { transform: rotate(0deg); }',
    '  to { transform: rotate(360deg); }',
    '}',
    '',
    '.chat-message-bubble { color: inherit; }',
    '',
  ].join('\n'));
}

/**
 * Create an isolated temp "home" fixture.
 * @param {object} t node:test context
 * @param {object} [opts] { include?: Array<'qbp'|'diag'|'token'> }
 */
function createEnv(t, opts = {}) {
  const include = new Set(opts.include || ['qbp', 'diag', 'token']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-upstream-drift-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = root;
  const geminiDir = path.join(homeDir, '.gemini');
  const pluginsRoot = path.join(geminiDir, 'config', 'plugins');
  const themePatchDir = path.join(geminiDir, 'antigravity', 'theme-patch');
  const themeUserDir = path.join(themePatchDir, 'user');
  const baselinePath = path.join(root, 'state', 'upstream-baseline.json');
  const env = {
    root,
    homeDir,
    geminiDir,
    pluginsRoot,
    themePatchDir,
    themeUserDir,
    baselinePath,
    paths: {},
    options: { homeDir, baselinePath },
  };
  if (include.has('qbp')) makeQuotaBarProFixture(env);
  if (include.has('diag')) makeDiagFixture(env);
  if (include.has('token')) makeTokenFixture(env);
  return env;
}

function cliFixtureArgs(env, extra = []) {
  return [
    ...extra,
    '--baseline',
    env.baselinePath,
    '--plugins-root',
    env.pluginsRoot,
    '--theme-patch-dir',
    env.themePatchDir,
  ];
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
  };
}

function walkTree(root) {
  const entries = [];
  const walk = (dir) => {
    const names = fs
      .readdirSync(dir, { withFileTypes: true })
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (fs.statSync(full).isDirectory()) {
        entries.push(`d:${rel}`);
        walk(full);
      } else {
        entries.push(`f:${rel}`);
      }
    }
  };
  walk(root);
  return entries;
}

function snapshotFiles(root) {
  const files = {};
  for (const entry of walkTree(root)) {
    if (!entry.startsWith('f:')) continue;
    const rel = entry.slice(2);
    const full = path.join(root, ...rel.split('/'));
    files[rel] = {
      mtimeMs: fs.statSync(full).mtimeMs,
      content: fs.readFileSync(full, 'utf8'),
    };
  }
  return files;
}

function assertKeysSortedDeep(value, where = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertKeysSortedDeep(item, `${where}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    const sorted = [...keys].sort();
    assert.deepEqual(keys, sorted, `keys not sorted at ${where}`);
    for (const key of keys) assertKeysSortedDeep(value[key], `${where}.${key}`);
  }
}

/* ------------------------------------------------------------------ */
/* Extractor unit tests                                                */
/* ------------------------------------------------------------------ */

test('extractQuotaBarThemeRules keeps only quota rules incl. @media/@supports wrappers and ignores unrelated rules', () => {
  const css = [
    '/* comment with .ag-qb-commented { color: red; } */',
    '.chat-wallpaper { background: url("a}b.png"); }',
    '#ag-sidebar-quota-btn { gap: 5px; }',
    '.ag-qb-row, .other-row { content: "}"; }',
    '@media (max-width: 700px) {',
    '  .ag-qb-compact-row { padding: 1px; }',
    '  .dialog-box { display: none; }',
    '}',
    '@supports (display: grid) {',
    '  #ag-sidebar-quota-wrap { display: grid; }',
    '}',
    '@keyframes ag-qb-spin { from { opacity: 0; } to { opacity: 1; } }',
  ].join('\n');
  const rules = extractQuotaBarThemeRules(css);
  assert.ok(rules.includes('#ag-sidebar-quota-btn'));
  assert.ok(rules.includes('.ag-qb-row, .other-row'));
  assert.ok(rules.includes('@media (max-width: 700px)'));
  assert.ok(rules.includes('.ag-qb-compact-row'));
  assert.ok(rules.includes('@supports (display: grid)'));
  assert.ok(rules.includes('#ag-sidebar-quota-wrap'));
  assert.ok(!rules.includes('.chat-wallpaper'));
  assert.ok(!rules.includes('.dialog-box'));
  assert.ok(!rules.includes('@keyframes'));
  assert.ok(!rules.includes('.ag-qb-commented'));

  const reformatted = css.replace(/\n/g, '\r\n\r\n') + '\n/* trailing comment */\n';
  assert.equal(extractQuotaBarThemeRules(reformatted), rules);
});

test('extractQuotaBarThemeRules includes #ag-quota-tooltip and only --ag-qb-*/--ag-quota-* vars from non-quota selectors', () => {
  const css = [
    ':root { --chat-bg: red; --wallpaper-theme: dark; --ag-qb-ring-color: #22c55e; --ag-quota-tip-bg: #111; }',
    '[data-theme="dark"] {',
    '  --text-fg: #eee;',
    '  --ag-qb-ring-color: #16a34a;',
    '  --ag-quota-tip-border: #333;',
    '}',
    '#ag-quota-tooltip {',
    '  padding: 8px 10px;',
    '}',
    '@media (max-width: 700px) {',
    '  :root { --ag-qb-gap: 2px; --chat-bg: blue; }',
    '}',
    '.chat-message { --chat-bg: green; }',
  ].join('\n');
  const rules = extractQuotaBarThemeRules(css);
  assert.ok(rules.includes('--ag-qb-ring-color: #22c55e;'));
  assert.ok(rules.includes('--ag-quota-tip-bg: #111;'));
  assert.ok(rules.includes('--ag-qb-ring-color: #16a34a;'));
  assert.ok(rules.includes('--ag-quota-tip-border: #333;'));
  assert.ok(rules.includes('#ag-quota-tooltip'));
  assert.ok(rules.includes('--ag-qb-gap: 2px;'));
  assert.ok(rules.includes('[data-theme="dark"]'));
  assert.ok(rules.includes('@media (max-width: 700px)'));
  assert.ok(rules.includes(':root'));
  assert.ok(!rules.includes('--chat-bg'));
  assert.ok(!rules.includes('--wallpaper-theme'));
  assert.ok(!rules.includes('--text-fg'));
  assert.ok(!rules.includes('.chat-message'));

  const reformatted = css.replace(/\n/g, '\r\n').replace(/; /g, ';\n  ');
  assert.equal(extractQuotaBarThemeRules(reformatted), rules);
});

test('extractCssSignature returns sorted unique selectors + cssVars and skips keyframe/at-rule preludes', () => {
  const css = [
    '/* --commented-var: 1; */',
    '.zeta, .alpha { color: var(--a); --b: 1px; }',
    '.alpha { --a: 2px; }',
    '@media (max-width: 600px) { .inner { --c: 3px; } }',
    '@keyframes spin { from { opacity: 0; } 100% { opacity: 1; } }',
  ].join('\n');
  const sig = extractCssSignature(css);
  assert.deepEqual(sig.selectors, ['.alpha', '.inner', '.zeta']);
  assert.deepEqual(sig.cssVars, ['--a', '--b', '--c']);
});

test('extractHtmlSignature returns sorted unique ids, dataAttrs, local assets without comments or remote/data URLs', () => {
  const html = [
    '<!-- <div id="ghost" data-ghost="1"></div> -->',
    '<link rel="stylesheet" href="/app.css">',
    '<link rel="icon" href="https://cdn.example.com/favicon.ico">',
    '<script src="/app.js"></script>',
    '<script src="./local.js"></script>',
    '<script src="data:text/javascript,void 0"></script>',
    '<div id="b-root" data-zeta="1" data-alpha="2">',
    '  <span id="a-item" data-id="not-an-id"></span>',
    '</div>',
  ].join('\n');
  const sig = extractHtmlSignature(html);
  assert.deepEqual(sig.ids, ['a-item', 'b-root']);
  assert.deepEqual(sig.dataAttrs, ['data-alpha', 'data-id', 'data-zeta']);
  assert.deepEqual(sig.assets, ['./local.js', '/app.css', '/app.js']);
});

test('extractHtmlSignature captures local <img src> assets, strips query/hash, and excludes data/remote images', () => {
  const html = [
    '<img src="/logo.svg">',
    '<img src="./avatar.png?v=2#frag">',
    '<img src="https://cdn.example.com/a.png">',
    '<img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E">',
    '<script src="/app.js?token=sk-aaaaaaaaaaaaaaaaaaaaaaaa"></script>',
    '<link rel="stylesheet" href="/app.css?v=1">',
  ].join('\n');
  const sig = extractHtmlSignature(html);
  assert.deepEqual(sig.assets, ['./avatar.png', '/app.css', '/app.js', '/logo.svg']);
  assert.equal(JSON.stringify(sig).includes('sk-'), false);
  assert.equal(JSON.stringify(sig).includes('token='), false);
});

test('extractJsSignature returns sorted unique apiRoutes, exports, domHooks', () => {
  const js = [
    "const a = fetch('/api/zeta');",
    "const b = fetch('/api/alpha');",
    "const c = fetch('/api/zeta');",
    "export function zetaHelper() { return '#ag-qb-compact-row'; }",
    'export async function alphaHelper() { return ".cursor-tip"; }',
    'export const betaConst = 1;',
    'export class GammaClass {}',
    'const hook = "#diag-refresh-btn";',
  ].join('\n');
  const sig = extractJsSignature(js);
  assert.deepEqual(sig.apiRoutes, ['/api/alpha', '/api/zeta']);
  assert.deepEqual(sig.exports, ['GammaClass', 'alphaHelper', 'betaConst', 'zetaHelper']);
  assert.deepEqual(sig.domHooks, ['#ag-qb-compact-row', '#diag-refresh-btn', 'cursor-tip']);
});

test('extractJsSignature ignores mid-identifier DOM hook false positives while keeping real hooks', () => {
  const js = [
    "import './quota-cli.mjs';",
    "const a = 'quota-cli.mjs';",
    "const b = 'data-copy-key';",
    "const c = 'meta-index';",
    "const ok = ['#ag-sidebar-quota-wrap', '.ag-qb-compact-val', '#ag-quota-tooltip', 'ta-controls-row', 'diag-topbar', 'cursor-tip'];",
  ].join('\n');
  const sig = extractJsSignature(js);
  assert.deepEqual(sig.domHooks, [
    '#ag-quota-tooltip',
    '#ag-sidebar-quota-wrap',
    'ag-qb-compact-val',
    'cursor-tip',
    'diag-topbar',
    'ta-controls-row',
  ]);
  for (const bad of ['ta-cli', 'ta-copy-key', 'ta-index']) {
    assert.equal(sig.domHooks.some((hook) => hook.includes(bad)), false, `must not extract ${bad}`);
  }
});

test('phase drift plugin specs expose canonical display names and portable relative paths', () => {
  assert.equal(UPSTREAM_DRIFT_SCHEMA_VERSION, 1);
  assert.equal(QUOTA_BAR_PRO_START, '__AG_PLUGIN_QUOTA_BAR_PRO_START__');
  assert.equal(QUOTA_BAR_PRO_END, '__AG_PLUGIN_QUOTA_BAR_PRO_END__');
  assert.equal(DEFAULT_BASELINE_PATH, path.join(REPO_ROOT, 'sidecar', 'lib', 'upstream-baseline.json'));
  const ids = Object.keys(UPSTREAM_PLUGIN_SPECS);
  assert.deepEqual(ids, ['quota_bar_pro', 'chuanban_diag', 'chuanban_token_analytics']);
  for (const spec of Object.values(UPSTREAM_PLUGIN_SPECS)) {
    assert.ok(spec.displayName);
    assert.ok(spec.surfaces.length > 0);
    for (const surface of spec.surfaces) {
      assert.ok(!path.isAbsolute(surface.relativePath));
      assert.ok(!surface.relativePath.includes('\\'));
      assert.ok(surface.alignmentTargets.length > 0);
      assert.ok(surface.alignmentAdvice);
    }
  }
});

/* ------------------------------------------------------------------ */
/* 1. Clean state                                                      */
/* ------------------------------------------------------------------ */

test('1. clean state: all 3 plugins match baseline → clean, silent Chinese report, empty prompt', (t) => {
  const env = createEnv(t);
  const accepted = acceptUpstreamBaseline({ ...env.options, nowFn: () => '2026-12-21T00:00:00.000Z' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.changed, true);
  assert.equal(accepted.updatedAt, '2026-12-21T00:00:00.000Z');

  const res = checkUpstreamDrift({ ...env.options, nowFn: () => '2026-12-21T01:00:00.000Z' });
  assert.equal(res.ok, true);
  assert.equal(res.readOnly, true);
  assert.equal(res.schemaVersion, 1);
  assert.equal(res.status, 'clean');
  assert.equal(res.baselineUpdatedAt, '2026-12-21T00:00:00.000Z');
  assert.equal(res.checkedAt, '2026-12-21T01:00:00.000Z');
  assert.deepEqual(res.summary, {
    totalPlugins: 3,
    installedCount: 3,
    cleanCount: 3,
    driftedCount: 0,
    notInstalledCount: 0,
  });
  for (const plugin of Object.values(res.plugins)) {
    assert.equal(plugin.status, 'clean');
    assert.equal(plugin.changedSurfaces.length, 0);
    assert.equal(plugin.alignmentPlan.length, 0);
  }
  assert.equal(res.copyPrompt, '');
  assert.equal(res.reportText.includes('\n'), false);
  assert.match(res.reportText, /一致/);
  assert.match(res.reportText, /只读/);
  assert.match(res.reportText, /未修改任何文件/);
});

test('1b. snapshot captures versions, themesPluginVersion, portable relative paths and no bodies', (t) => {
  const env = createEnv(t);
  const snap = collectUpstreamSnapshot(env.options);
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.plugins.quota_bar_pro.version, '1.2.0');
  assert.equal(snap.plugins.quota_bar_pro.themesPluginVersion, '1.5.0');
  assert.equal(snap.plugins.chuanban_diag.version, '1.0.0');
  assert.equal(snap.plugins.chuanban_token_analytics.version, '2.0.0');

  const surface = snap.plugins.quota_bar_pro.surfaces.qbp_custom_js;
  assert.equal(surface.id, 'qbp_custom_js');
  assert.equal(surface.kind, 'js');
  assert.equal(surface.relativePath, 'theme-patch/user/custom.js#QUOTA_BAR_PRO');
  assert.equal(surface.present, true);
  assert.match(surface.hash, /^[0-9a-f]{64}$/);
  assert.ok(surface.bytes > 0);
  assert.deepEqual(surface.signature.exports, []);
  assert.ok(surface.signature.domHooks.includes('#ag-sidebar-quota-btn'));

  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes(env.root), false);
  assert.equal(serialized.includes('__AG_PLUGIN_QUOTA_BAR_PRO_START__'), false);
  assert.equal(serialized.includes('window.__QBP'), false);
  assert.equal(serialized.includes('background-image'), false);
});

/* ------------------------------------------------------------------ */
/* 2. Zero false positives                                             */
/* ------------------------------------------------------------------ */

test('2. zero false positives: editing EXTERNAL_QUOTA blocks and unrelated .chat-wallpaper rules stays clean', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);

  const extStart = '/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */';
  const extEnd = '/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */';
  const js = fs.readFileSync(env.paths.qbp.customJs, 'utf8');
  fs.writeFileSync(
    env.paths.qbp.customJs,
    js.replace(extStart, `${extStart}\nwindow.__EXTRA_EXTERNAL__ = { many: [1, 2, 3] };`),
    'utf8',
  );
  assert.ok(fs.readFileSync(env.paths.qbp.customJs, 'utf8').includes(extEnd));

  const css = fs.readFileSync(env.paths.qbp.customCss, 'utf8');
  fs.writeFileSync(
    env.paths.qbp.customCss,
    css.replace(extStart, `${extStart}\n#ag-sidebar-quota-external-2 { color: red; border-radius: 99px; }`),
    'utf8',
  );

  const theme = fs.readFileSync(env.paths.qbp.themeCss, 'utf8');
  fs.writeFileSync(
    env.paths.qbp.themeCss,
    `${theme}\n.chat-wallpaper-2 {\n  background: url("other.png");\n}\n.chat-composer {\n  --chat-var: 12px;\n}\n`,
    'utf8',
  );

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'clean');
  assert.equal(res.summary.driftedCount, 0);
  assert.equal(res.copyPrompt, '');
  for (const plugin of Object.values(res.plugins)) {
    assert.equal(plugin.status, 'clean');
    assert.equal(plugin.changedSurfaces.length, 0);
  }
});

test('2b. theme.css :root --chat-bg changes stay clean while --ag-qb-* value and #ag-quota-tooltip changes trigger drift', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);
  const baseTheme = fs.readFileSync(env.paths.qbp.themeCss, 'utf8');

  // Unrelated :root variables only -> zero drift.
  fs.writeFileSync(env.paths.qbp.themeCss, `${baseTheme}\n:root { --chat-bg: red; --wallpaper-noise: 1; }\n`, 'utf8');
  let res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'clean');

  // Adding a --ag-qb-* var inside :root -> drift.
  const withQbVar = `${baseTheme}\n:root { --ag-qb-tip-bg: #111; --chat-bg: red; }\n`;
  fs.writeFileSync(env.paths.qbp.themeCss, withQbVar, 'utf8');
  res = checkUpstreamDrift(env.options);
  assert.equal(res.plugins.quota_bar_pro.status, 'drifted');
  let surface = res.plugins.quota_bar_pro.surfaces.theme_css_quota_slice;
  assert.equal(surface.changed, true);
  assert.ok(surface.addedCssVars.includes('--ag-qb-tip-bg'));
  assert.equal(res.reportText.includes('--ag-qb-tip-bg'), true);
  assert.equal(res.reportText.includes('--chat-bg'), false);

  // Accept new baseline, then change the value of the same --ag-qb-* var -> hash drift.
  acceptUpstreamBaseline(env.options);
  fs.writeFileSync(env.paths.qbp.themeCss, `${withQbVar}\n:root { --ag-qb-tip-bg: #222; }\n`, 'utf8');
  res = checkUpstreamDrift(env.options);
  surface = res.plugins.quota_bar_pro.surfaces.theme_css_quota_slice;
  assert.equal(res.plugins.quota_bar_pro.status, 'drifted');
  assert.equal(surface.changed, true);

  // Restore var value, add #ag-quota-tooltip rule -> selector drift.
  const withTooltip = `${withQbVar}\n#ag-quota-tooltip { padding: 8px 10px; }\n`;
  fs.writeFileSync(env.paths.qbp.themeCss, withTooltip, 'utf8');
  res = checkUpstreamDrift(env.options);
  surface = res.plugins.quota_bar_pro.surfaces.theme_css_quota_slice;
  assert.equal(res.plugins.quota_bar_pro.status, 'drifted');
  assert.equal(surface.changed, true);
  assert.ok(surface.addedSelectors.includes('#ag-quota-tooltip'));
});

/* ------------------------------------------------------------------ */
/* 3. QUOTA_BAR_PRO drift                                              */
/* ------------------------------------------------------------------ */

test('3. QUOTA_BAR_PRO drift reports version, added selectors/css var and owned alignment targets', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);

  writeFile(
    env.paths.qbp.manifest,
    `${JSON.stringify({ name: 'chuanban-antigravity-themes', version: '1.3.0' }, null, 2)}\n`,
  );
  const theme = fs.readFileSync(env.paths.qbp.themeCss, 'utf8');
  fs.writeFileSync(
    env.paths.qbp.themeCss,
    `${theme}\n.ag-qb-compact-badge {\n  color: var(--ag-qb-badge-fg);\n}\n`,
    'utf8',
  );
  insertBeforeQbpEnd(
    env.paths.qbp.customCss,
    '.ag-qb-extra-pill {\n  border-radius: 999px;\n}',
  );

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'drifted');
  assert.equal(res.summary.driftedCount, 1);
  assert.equal(res.summary.cleanCount, 2);

  const qbp = res.plugins.quota_bar_pro;
  assert.equal(qbp.status, 'drifted');
  assert.equal(qbp.versionChanged, true);
  assert.equal(qbp.versionBefore, '1.2.0');
  assert.equal(qbp.versionAfter, '1.3.0');
  assert.equal(qbp.themesPluginVersion, '1.5.0');
  assert.equal(res.plugins.chuanban_diag.status, 'clean');
  assert.equal(res.plugins.chuanban_token_analytics.status, 'clean');

  const changedIds = qbp.changedSurfaces.map((s) => s.id).sort();
  assert.deepEqual(changedIds, ['qbp_custom_css', 'theme_css_quota_slice']);
  const customCss = qbp.surfaces.qbp_custom_css;
  assert.ok(customCss.addedSelectors.includes('.ag-qb-extra-pill'));
  assert.equal(customCss.hashChanged, true);
  const themeSlice = qbp.surfaces.theme_css_quota_slice;
  assert.ok(themeSlice.addedSelectors.includes('.ag-qb-compact-badge'));
  assert.ok(themeSlice.addedCssVars.includes('--ag-qb-badge-fg'));
  assert.equal(themeSlice.changed, true);

  const targets = qbp.alignmentPlan.map((entry) => entry.targetFile).sort();
  assert.deepEqual(targets, ['frontend/external-quota-bar.css', 'frontend/external-quota-bar.js']);
  for (const entry of qbp.alignmentPlan) {
    assert.ok(entry.reasons.length > 0);
    assert.ok(entry.advices.length > 0);
  }

  const report = res.reportText;
  assert.match(report, /v1\.2\.0 → v1\.3\.0/);
  assert.ok(report.includes('.ag-qb-compact-badge'));
  assert.ok(report.includes('.ag-qb-extra-pill'));
  assert.ok(report.includes('--ag-qb-badge-fg'));
  assert.ok(report.includes('theme-patch/core/theme.css#ag-qb'));
  assert.ok(report.includes('frontend/external-quota-bar.css'));
  assert.ok(report.includes('frontend/external-quota-bar.js'));
  assert.match(report, /只读/);
  assert.match(report, /node install\.mjs drift --accept-baseline/);

  assert.ok(res.copyPrompt.includes(PROMPT_INSTRUCTION));
  assert.ok(res.copyPrompt.includes('theme-patch/core/theme.css#ag-qb'));
  assert.equal(buildAlignmentPrompt(res), res.copyPrompt);
  assert.equal(buildAlignmentPrompt({ status: 'clean' }), '');
  assert.equal(buildAlignmentPrompt({ status: 'no_baseline' }), '');
});

test('3b. version-only QUOTA_BAR_PRO bump is drifted with unchanged surfaces; version source falls back to themes plugin', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);
  writeFile(
    env.paths.qbp.themesPlugin,
    `${JSON.stringify({ name: 'chuanban-antigravity-themes', version: '1.6.0' }, null, 2)}\n`,
  );

  let res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'clean', 'themesPluginVersion alone is recorded metadata, not a qbp surface/version change');

  fs.rmSync(env.paths.qbp.manifest);
  res = checkUpstreamDrift(env.options);
  const qbp = res.plugins.quota_bar_pro;
  assert.equal(qbp.status, 'drifted');
  assert.equal(qbp.versionChanged, true);
  assert.equal(qbp.versionBefore, '1.2.0');
  assert.equal(qbp.versionAfter, '1.6.0');
  assert.equal(qbp.changedSurfaces.length, 0);
  assert.ok(res.reportText.includes('v1.2.0 → v1.6.0'));
  assert.ok(res.reportText.includes('仅版本号变化'));
  assert.equal(res.copyPrompt.includes(PROMPT_INSTRUCTION), true);
});

test('3c. long added item lists are truncated at 12 with total count', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);
  const extraRules = Array.from({ length: 14 }, (_, i) => `.ag-qb-bulk-${String(i).padStart(2, '0')} { opacity: ${i}; }`).join('\n');
  const theme = fs.readFileSync(env.paths.qbp.themeCss, 'utf8');
  fs.writeFileSync(env.paths.qbp.themeCss, `${theme}\n${extraRules}\n`, 'utf8');

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'drifted');
  const themeSlice = res.plugins.quota_bar_pro.surfaces.theme_css_quota_slice;
  assert.equal(themeSlice.addedSelectors.length, 14);
  assert.ok(res.reportText.includes('… 共 14 项'));
  assert.ok(!res.reportText.includes('.ag-qb-bulk-13'));
});

/* ------------------------------------------------------------------ */
/* 4. chuanban-diag drift                                              */
/* ------------------------------------------------------------------ */

test('4. chuanban-diag drift reports version, new API route/id and embed-proxy + hub targets', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);

  writeFile(
    env.paths.diag.pluginJson,
    `${JSON.stringify({ name: 'chuanban-diag', version: '1.1.0' }, null, 2)}\n`,
  );
  const server = fs.readFileSync(env.paths.diag.server, 'utf8');
  fs.writeFileSync(env.paths.diag.server, `${server}const EXPORT_ROUTE = '/api/export';\n`, 'utf8');
  const html = fs.readFileSync(env.paths.diag.html, 'utf8');
  fs.writeFileSync(
    env.paths.diag.html,
    html.replace('</body>', '  <button id="diag-export-btn" data-export="1">导出</button>\n</body>'),
    'utf8',
  );

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'drifted');
  assert.equal(res.summary.driftedCount, 1);
  const diag = res.plugins.chuanban_diag;
  assert.equal(diag.status, 'drifted');
  assert.equal(diag.versionChanged, true);
  assert.equal(diag.versionBefore, '1.0.0');
  assert.equal(diag.versionAfter, '1.1.0');

  const serverSurface = diag.surfaces.diag_server;
  assert.ok(serverSurface.changed);
  assert.ok(serverSurface.addedApiRoutes.includes('/api/export'));
  const htmlSurface = diag.surfaces.diag_ui_html;
  assert.ok(htmlSurface.changed);
  assert.ok(htmlSurface.addedIds.includes('diag-export-btn'));
  assert.ok(htmlSurface.addedDataAttrs.includes('data-export'));
  assert.equal(diag.surfaces.diag_ui_css.changed, false);
  assert.equal(res.plugins.quota_bar_pro.status, 'clean');
  assert.equal(res.plugins.chuanban_token_analytics.status, 'clean');

  const serverPlan = diag.alignmentPlan.find((entry) => entry.targetFile === 'sidecar/lib/embed-proxy.mjs');
  const htmlPlan = diag.alignmentPlan.find((entry) => entry.targetFile === 'sidecar/ui/index.html');
  assert.ok(serverPlan, 'expected embed-proxy target');
  assert.ok(serverPlan.advices.some((a) => a.includes('EMBED_TARGETS.diag')));
  assert.ok(serverPlan.reasons.includes('chuanban-diag/sidecars/diag_server/server.mjs'));
  assert.ok(htmlPlan, 'expected ui index.html target');
  assert.ok(htmlPlan.reasons.includes('chuanban-diag/sidecars/diag_server/ui/index.html'));

  assert.ok(res.reportText.includes('/api/export'));
  assert.ok(res.reportText.includes('diag-export-btn'));
  assert.ok(res.reportText.includes('sidecar/lib/embed-proxy.mjs'));
  assert.ok(res.reportText.includes('sidecar/ui/index.html'));
  assert.ok(res.reportText.includes('EMBED_TARGETS.diag'));
  assert.ok(res.copyPrompt.includes(PROMPT_INSTRUCTION));
});

/* ------------------------------------------------------------------ */
/* 5. chuanban-token-analytics drift                                   */
/* ------------------------------------------------------------------ */

test('5. chuanban-token-analytics drift reports added css var/export and points to hub.css + token-analytics.mjs', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);

  const css = fs.readFileSync(env.paths.token.css, 'utf8');
  const driftedCss = css
    .replace(
      ':root { --ta-tip-radius: 8px; }',
      ':root { --ta-tip-radius: 8px; --ta-tip-shadow: 0 8px 24px rgba(0, 0, 0, 0.16); }',
    )
    .concat('\n.cursor-tip .tt-title { font-weight: 600; }\n');
  fs.writeFileSync(env.paths.token.css, driftedCss, 'utf8');
  const sqlite = fs.readFileSync(env.paths.token.sqlite, 'utf8');
  fs.writeFileSync(
    env.paths.token.sqlite,
    `${sqlite}export function mergeQuotaPools(rows) { return rows; }\n`,
    'utf8',
  );

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'drifted');
  assert.equal(res.summary.driftedCount, 1);
  const token = res.plugins.chuanban_token_analytics;
  assert.equal(token.status, 'drifted');
  assert.equal(token.versionChanged, false);

  const cssSurface = token.surfaces.token_ui_css;
  assert.equal(cssSurface.changed, true);
  assert.ok(cssSurface.addedCssVars.includes('--ta-tip-shadow'));
  assert.ok(cssSurface.addedSelectors.includes('.cursor-tip .tt-title'));
  const sqliteSurface = token.surfaces.token_sqlite_reader;
  assert.equal(sqliteSurface.changed, true);
  assert.ok(sqliteSurface.addedExports.includes('mergeQuotaPools'));
  assert.equal(token.surfaces.token_ui_html.changed, false);

  const targets = token.alignmentPlan.map((entry) => entry.targetFile).sort();
  assert.deepEqual(targets, [
    'sidecar/lib/embed-proxy.mjs',
    'sidecar/lib/pricing.mjs',
    'sidecar/lib/token-analytics.mjs',
    'sidecar/ui/hub.css',
  ]);
  assert.ok(res.reportText.includes('--ta-tip-shadow'));
  assert.ok(res.reportText.includes('mergeQuotaPools'));
  assert.ok(res.reportText.includes('.cursor-tip .tt-title'));
  assert.ok(res.reportText.includes('sidecar/ui/hub.css'));
  assert.ok(res.reportText.includes('sidecar/lib/token-analytics.mjs'));
  assert.ok(res.reportText.includes('版本未变（v2.0.0），局部内容变化'));
});

test('5b. upstream quota modules (diag quota.mjs / quota-cli.mjs, token quota_cli.mjs) are watched and point to hub-overview.mjs', (t) => {
  const env = createEnv(t);
  const snap = collectUpstreamSnapshot(env.options);
  assert.equal(snap.plugins.chuanban_diag.surfaces.diag_lib_quota.present, true);
  assert.equal(snap.plugins.chuanban_diag.surfaces.diag_lib_quota_cli.present, true);
  assert.equal(snap.plugins.chuanban_token_analytics.surfaces.token_quota_cli.present, true);
  acceptUpstreamBaseline(env.options);

  fs.appendFileSync(env.paths.diag.quota, 'export function extraQuotaPool() { return null; }\n', 'utf8');
  fs.appendFileSync(env.paths.diag.quotaCli, "export const EXTRA_ROUTE = '/api/quota-extra';\n", 'utf8');
  fs.appendFileSync(env.paths.token.quotaCli, 'export function probeExtra() { return null; }\n', 'utf8');

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'drifted');
  assert.equal(res.summary.driftedCount, 2);

  const diag = res.plugins.chuanban_diag;
  assert.equal(diag.surfaces.diag_lib_quota.changed, true);
  assert.ok(diag.surfaces.diag_lib_quota.addedExports.includes('extraQuotaPool'));
  assert.equal(diag.surfaces.diag_lib_quota_cli.changed, true);
  assert.ok(diag.surfaces.diag_lib_quota_cli.addedApiRoutes.includes('/api/quota-extra'));
  const diagOverview = diag.alignmentPlan.find((entry) => entry.targetFile === 'sidecar/lib/hub-overview.mjs');
  assert.ok(diagOverview, 'diag quota drift must point to sidecar/lib/hub-overview.mjs');
  assert.ok(diagOverview.reasons.includes('chuanban-diag/sidecars/diag_server/lib/quota.mjs'));
  assert.ok(diagOverview.reasons.includes('chuanban-diag/sidecars/diag_server/lib/quota-cli.mjs'));

  const token = res.plugins.chuanban_token_analytics;
  assert.equal(token.surfaces.token_quota_cli.changed, true);
  assert.ok(token.surfaces.token_quota_cli.addedExports.includes('probeExtra'));
  const tokenOverview = token.alignmentPlan.find((entry) => entry.targetFile === 'sidecar/lib/hub-overview.mjs');
  assert.ok(tokenOverview, 'token quota CLI drift must point to sidecar/lib/hub-overview.mjs');
  assert.ok(tokenOverview.reasons.includes('chuanban-token-analytics/sidecars/token_analytics/quota_cli.mjs'));
});

/* ------------------------------------------------------------------ */
/* 6. Uninstalled plugins                                              */
/* ------------------------------------------------------------------ */

test('6. absent plugins are reported not_installed (never drifted), zero crash', (t) => {
  const env = createEnv(t, { include: ['diag'] });

  const noBaseline = checkUpstreamDrift(env.options);
  assert.equal(noBaseline.status, 'no_baseline');
  assert.equal(noBaseline.baselineUpdatedAt, null);
  assert.equal(noBaseline.plugins.quota_bar_pro.status, 'not_installed');
  assert.equal(noBaseline.plugins.quota_bar_pro.installed, false);
  assert.equal(noBaseline.plugins.chuanban_diag.status, 'no_baseline');
  assert.equal(noBaseline.plugins.chuanban_token_analytics.status, 'not_installed');
  assert.deepEqual(noBaseline.summary, {
    totalPlugins: 3,
    installedCount: 1,
    cleanCount: 0,
    driftedCount: 0,
    notInstalledCount: 2,
  });
  assert.equal(noBaseline.copyPrompt, '');
  assert.ok(noBaseline.reportText.includes('node install.mjs drift --accept-baseline'));
  assert.match(noBaseline.reportText, /只读/);

  const accepted = acceptUpstreamBaseline(env.options);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.summary.installedCount, 1);
  assert.equal(accepted.summary.notInstalledCount, 2);

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'clean');
  assert.equal(res.summary.installedCount, 1);
  assert.equal(res.summary.cleanCount, 1);
  assert.equal(res.summary.driftedCount, 0);
  assert.equal(res.summary.notInstalledCount, 2);
  assert.equal(res.plugins.quota_bar_pro.status, 'not_installed');
  assert.equal(res.plugins.chuanban_token_analytics.status, 'not_installed');
  assert.equal(res.reportText.includes('\n'), false);
  assert.equal(noBaseline.plugins.quota_bar_pro.alignmentPlan.length, 0);
});

test('6b. reversed/missing QUOTA_BAR_PRO markers make the marked surface missing without leaking external blocks', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-upstream-drift-rev-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDir = path.join(root, '.gemini', 'antigravity', 'theme-patch', 'user');
  writeFile(
    path.join(userDir, 'custom.js'),
    [
      `${QUOTA_BAR_PRO_END}`,
      '/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */',
      'window.__EXTERNAL__ = "secret-body";',
      '/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */',
      `${QUOTA_BAR_PRO_START}`,
    ].join('\n'),
  );
  const snap = collectUpstreamSnapshot({ homeDir: root });
  const qbp = snap.plugins.quota_bar_pro;
  assert.equal(qbp.installed, false);
  assert.equal(qbp.surfaces.qbp_custom_js.present, false);
  assert.equal(qbp.surfaces.qbp_custom_js.hash, null);
  assert.equal(qbp.surfaces.qbp_custom_js.bytes, 0);
  assert.equal(qbp.surfaces.qbp_custom_js.signature, null);
  assert.equal(JSON.stringify(snap).includes('secret-body'), false);
  assert.equal(JSON.stringify(snap).includes('__AG_PLUGIN_EXTERNAL_QUOTA_START__'), false);
});

/* ------------------------------------------------------------------ */
/* 7. Strict read-only invariant                                       */
/* ------------------------------------------------------------------ */

test('7. checkUpstreamDrift + CLI (without --accept-baseline) leave every file mtime/content and tree untouched', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);

  const past = new Date('2024-01-02T03:04:05.000Z');
  for (const entry of walkTree(env.root)) {
    if (!entry.startsWith('f:')) continue;
    const full = path.join(env.root, ...entry.slice(2).split('/'));
    fs.utimesSync(full, past, past);
  }
  const treeBefore = walkTree(env.root);
  const filesBefore = snapshotFiles(env.root);

  const checkRes = checkUpstreamDrift({ ...env.options, nowFn: () => '2026-12-21T02:00:00.000Z' });
  assert.equal(checkRes.status, 'clean');
  collectUpstreamSnapshot(env.options);

  const io1 = captureIo();
  const code1 = runDriftCli(cliFixtureArgs(env), io1);
  assert.equal(code1, 0);
  assert.ok(io1.stdoutText().includes('未修改任何文件'));

  const io2 = captureIo();
  const code2 = runDriftCli(cliFixtureArgs(env, ['--json']), io2);
  assert.equal(code2, 0);
  const parsedJson = JSON.parse(io2.stdoutText());
  assert.equal(parsedJson.status, 'clean');
  assert.equal(parsedJson.readOnly, true);

  const missingBaseline = path.join(env.root, 'never-created', 'baseline.json');
  const io3 = captureIo();
  const code3 = runDriftCli(
    [
      '--baseline',
      missingBaseline,
      '--plugins-root',
      env.pluginsRoot,
      '--theme-patch-dir',
      env.themePatchDir,
    ],
    io3,
  );
  assert.equal(code3, 0);
  assert.ok(io3.stdoutText().includes('node install.mjs drift --accept-baseline'));
  assert.equal(fs.existsSync(path.dirname(missingBaseline)), false);

  const spawn = spawnSync(process.execPath, [CLI_PATH, ...cliFixtureArgs(env)], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(spawn.status, 0, spawn.stderr || spawn.stdout);
  assert.ok(spawn.stdout.includes('未修改任何文件'));

  const treeAfter = walkTree(env.root);
  const filesAfter = snapshotFiles(env.root);
  assert.deepEqual(treeAfter, treeBefore);
  assert.deepEqual(filesAfter, filesBefore, 'strict read-only check must not change any file content or mtime');
});

/* ------------------------------------------------------------------ */
/* 8. acceptUpstreamBaseline                                           */
/* ------------------------------------------------------------------ */

test('8. acceptUpstreamBaseline writes deterministic sorted JSON, is idempotent with 0 writes, and leaks no host paths/bodies/secrets', (t) => {
  const env = createEnv(t);
  assert.equal(fs.existsSync(env.baselinePath), false);

  const first = acceptUpstreamBaseline({ ...env.options, nowFn: () => '2026-12-21T03:00:00.000Z' });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.updatedAt, '2026-12-21T03:00:00.000Z');
  assert.equal(first.baselinePath, env.baselinePath);
  assert.equal(first.summary.installedCount, 3);
  assert.equal(fs.existsSync(env.baselinePath), true);

  const text = fs.readFileSync(env.baselinePath, 'utf8');
  assert.ok(text.endsWith('\n'));
  const parsed = JSON.parse(text);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.updatedAt, '2026-12-21T03:00:00.000Z');
  assert.deepEqual(Object.keys(parsed), ['plugins', 'schemaVersion', 'updatedAt']);
  assertKeysSortedDeep(parsed);

  // No absolute host paths, file bodies, markers, or secrets in the baseline.
  assert.equal(/[A-Za-z]:\\{1,2}Users\\{1,2}|\/Users\/|\/home\//.test(text), false);
  assert.equal(text.includes(env.root), false);
  assert.equal(text.includes(env.pluginsRoot), false);
  assert.equal(text.includes(env.themePatchDir), false);
  assert.equal(text.includes('__AG_PLUGIN_QUOTA_BAR_PRO_START__'), false);
  assert.equal(text.includes('window.__QBP'), false);
  assert.equal(text.includes('background-image'), false);
  assert.equal(text.includes('padding: 2px 4px'), false);
  assert.equal(text.includes('display: flex'), false);
  assert.equal(/\boc_sk_|sk-[a-zA-Z0-9._-]{16,}|Bearer\s+[a-zA-Z0-9._-]{16,}/i.test(text), false);
  assert.ok(text.includes('"theme-patch/user/custom.js#QUOTA_BAR_PRO"'));

  const afterFirst = checkUpstreamDrift({ ...env.options, nowFn: () => '2026-12-21T03:05:00.000Z' });
  assert.equal(afterFirst.status, 'clean');
  assert.equal(afterFirst.copyPrompt, '');

  // Second accept: identical plugins payload → changed:false, 0 disk writes, mtime untouched.
  const past = new Date('2024-05-06T07:08:09.000Z');
  fs.utimesSync(env.baselinePath, past, past);
  const mtimeBefore = fs.statSync(env.baselinePath).mtimeMs;
  const second = acceptUpstreamBaseline({ ...env.options, nowFn: () => '2026-12-21T04:00:00.000Z' });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(second.baselinePath, env.baselinePath);
  assert.equal(fs.statSync(env.baselinePath).mtimeMs, mtimeBefore);
  assert.equal(fs.readFileSync(env.baselinePath, 'utf8'), text);
  assert.equal(parsed.updatedAt, '2026-12-21T03:00:00.000Z');

  // Direct CLI accept on a fresh fixture also works and reports unchanged on second run.
  const env2 = createEnv(t);
  const io = captureIo();
  const code = runDriftCli(cliFixtureArgs(env2, ['--accept-baseline']), io);
  assert.equal(code, 0);
  assert.ok(fs.existsSync(env2.baselinePath));
  assert.ok(io.stdoutText().includes('已保存上游基准指纹'));
  const ioSecond = captureIo();
  const codeSecond = runDriftCli(cliFixtureArgs(env2, ['--accept-baseline', '--json']), ioSecond);
  assert.equal(codeSecond, 0);
  const secondJson = JSON.parse(ioSecond.stdoutText());
  assert.equal(secondJson.ok, true);
  assert.equal(secondJson.changed, false);
});

test('8b. acceptUpstreamBaseline refuses absolute user paths and secret patterns without writing', (t) => {
  const envPath = createEnv(t);
  writeFile(
    envPath.paths.qbp.manifest,
    `${JSON.stringify({ version: 'C:\\Users\\alice\\secret-version' }, null, 2)}\n`,
  );
  const resPath = acceptUpstreamBaseline(envPath.options);
  assert.equal(resPath.ok, false);
  assert.equal(resPath.changed, false);
  assert.equal(resPath.reason, 'absolute_user_path_in_baseline');
  assert.equal(fs.existsSync(envPath.baselinePath), false);

  const envSecret = createEnv(t);
  writeFile(
    envSecret.paths.diag.pluginJson,
    `${JSON.stringify({ version: `sk-${'a'.repeat(24)}` }, null, 2)}\n`,
  );
  const resSecret = acceptUpstreamBaseline(envSecret.options);
  assert.equal(resSecret.ok, false);
  assert.equal(resSecret.changed, false);
  assert.equal(resSecret.reason, 'secret_pattern_in_baseline');
  assert.equal(fs.existsSync(envSecret.baselinePath), false);
});

test('8c. acceptUpstreamBaseline refuses unsafe write paths (third-party/plugins-root/theme-patch/unrelated JSON) without touching content', (t) => {
  const env = createEnv(t);
  const diagPluginJson = env.paths.diag.pluginJson;
  const before = fs.readFileSync(diagPluginJson, 'utf8');

  const res1 = acceptUpstreamBaseline({ ...env.options, baselinePath: diagPluginJson });
  assert.equal(res1.ok, false);
  assert.equal(res1.changed, false);
  assert.equal(res1.error, 'unsafe_baseline_path');
  assert.equal(typeof res1.reason, 'string');
  assert.equal(fs.readFileSync(diagPluginJson, 'utf8'), before);

  const io = captureIo();
  const code = runDriftCli(
    [
      '--accept-baseline',
      '--baseline',
      diagPluginJson,
      '--plugins-root',
      env.pluginsRoot,
      '--theme-patch-dir',
      env.themePatchDir,
    ],
    io,
  );
  assert.equal(code, 1);
  assert.equal(fs.readFileSync(diagPluginJson, 'utf8'), before);
  assert.ok(io.stderrText().length > 0);

  const unrelated = path.join(env.root, 'state', 'unrelated.json');
  writeFile(unrelated, '{"keep":"me"}\n');
  const res2 = acceptUpstreamBaseline({ ...env.options, baselinePath: unrelated });
  assert.equal(res2.ok, false);
  assert.equal(res2.changed, false);
  assert.equal(res2.error, 'unsafe_baseline_path');
  assert.equal(fs.readFileSync(unrelated, 'utf8'), '{"keep":"me"}\n');

  const txt = path.join(env.root, 'state', 'baseline.txt');
  const res3 = acceptUpstreamBaseline({ ...env.options, baselinePath: txt });
  assert.equal(res3.ok, false);
  assert.equal(res3.changed, false);
  assert.equal(res3.error, 'unsafe_baseline_path');
  assert.equal(fs.existsSync(txt), false);

  const themeBaseline = path.join(env.themePatchDir, 'upstream-baseline.json');
  const res4 = acceptUpstreamBaseline({ ...env.options, baselinePath: themeBaseline });
  assert.equal(res4.ok, false);
  assert.equal(res4.changed, false);
  assert.equal(res4.error, 'unsafe_baseline_path');
  assert.equal(fs.existsSync(themeBaseline), false);

  // The only allowed path under pluginsRoot is the deployed plugin baseline.
  const deployed = path.join(
    env.pluginsRoot,
    'external-quota-bar',
    'sidecars',
    'quota_bridge',
    'lib',
    'upstream-baseline.json',
  );
  const res5 = acceptUpstreamBaseline({ ...env.options, baselinePath: deployed });
  assert.equal(res5.ok, true);
  assert.equal(res5.changed, true);
  assert.ok(fs.existsSync(deployed));
});

test('8d. drift check sanitizes host paths and secrets in versions, HTML tokens, reports and copy prompts', (t) => {
  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);
  const secret = `sk-${'b'.repeat(24)}`;
  writeFile(
    env.paths.diag.pluginJson,
    `${JSON.stringify({ name: 'chuanban-diag', version: `C:\\Users\\alice\\leak-${secret}` }, null, 2)}\n`,
  );
  const html = fs.readFileSync(env.paths.diag.html, 'utf8');
  fs.writeFileSync(
    env.paths.diag.html,
    html
      .replace('</head>', `  <script src="/leak.js?token=${secret}"></script>\n</head>`)
      .replace('</body>', `  <div id="leak-${secret}"></div>\n</body>`),
    'utf8',
  );

  const res = checkUpstreamDrift(env.options);
  assert.equal(res.status, 'drifted');
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('alice'), false);
  assert.equal(serialized.includes(secret), false);
  assert.equal(res.reportText.includes('alice'), false);
  assert.equal(res.reportText.includes(secret), false);
  assert.equal(res.copyPrompt.includes('alice'), false);
  assert.equal(res.copyPrompt.includes(secret), false);
  assert.ok(res.reportText.includes('[REDACTED]'));

  const htmlSurface = res.plugins.chuanban_diag.surfaces.diag_ui_html;
  assert.ok(htmlSurface.addedAssets.includes('/leak.js'));
  assert.equal(JSON.stringify(htmlSurface).includes('token='), false);

  assert.equal(
    sanitizeDriftString('C:\\Users\\bob\\file /home/carol/x oc_sk_abcdef123456 Bearer abcdefghijklmnopqrstuvwx'),
    '[REDACTED] [REDACTED] [REDACTED] [REDACTED]',
  );
  assert.equal(sanitizeDriftString('clean version 1.2.3'), 'clean version 1.2.3');
});

/* ------------------------------------------------------------------ */
/* 9. CLI parsing + exit-code behaviour                                */
/* ------------------------------------------------------------------ */

test('9. parseDriftCliArgs + runDriftCli --exit-code exits 2 only when drifted', (t) => {
  assert.deepEqual(parseDriftCliArgs([]), {
    json: false,
    exitCode: false,
    acceptBaseline: false,
    baselinePath: undefined,
    pluginsRoot: undefined,
    themePatchDir: undefined,
    homeDir: undefined,
    geminiDir: undefined,
    themeUserDir: undefined,
  });
  const parsed = parseDriftCliArgs([
    '--json',
    '--exit-code',
    '--accept-baseline',
    '--baseline',
    '/tmp/b.json',
    '--plugins-root=/tmp/plugins',
    '--theme-patch-dir',
    '/tmp/theme',
  ]);
  assert.equal(parsed.json, true);
  assert.equal(parsed.exitCode, true);
  assert.equal(parsed.acceptBaseline, true);
  assert.equal(parsed.baselinePath, '/tmp/b.json');
  assert.equal(parsed.pluginsRoot, '/tmp/plugins');
  assert.equal(parsed.themePatchDir, '/tmp/theme');

  const env = createEnv(t);
  acceptUpstreamBaseline(env.options);

  const cleanIo = captureIo();
  assert.equal(runDriftCli(cliFixtureArgs(env, ['--exit-code']), cleanIo), 0);

  writeFile(
    env.paths.diag.pluginJson,
    `${JSON.stringify({ name: 'chuanban-diag', version: '1.2.0' }, null, 2)}\n`,
  );
  const driftIo = captureIo();
  assert.equal(runDriftCli(cliFixtureArgs(env), driftIo), 0);
  assert.ok(driftIo.stdoutText().includes('版本变化'));
  const driftExitIo = captureIo();
  assert.equal(runDriftCli(cliFixtureArgs(env, ['--exit-code']), driftExitIo), 2);

  const spawn = spawnSync(process.execPath, [CLI_PATH, ...cliFixtureArgs(env, ['--exit-code', '--json'])], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(spawn.status, 2, spawn.stderr || spawn.stdout);
  const jsonOut = JSON.parse(spawn.stdout);
  assert.equal(jsonOut.status, 'drifted');
  assert.ok(jsonOut.reportText.includes('chuanban_diag'));
  assert.ok(jsonOut.copyPrompt.includes(PROMPT_INSTRUCTION));

  // Direct formatDriftReport sanity for non-drifted / invalid inputs.
  assert.match(formatDriftReport({ status: 'clean', summary: { installedCount: 0 } }), /一致/);
  assert.match(formatDriftReport({ status: 'no_baseline' }), /node install\.mjs drift --accept-baseline/);
  assert.equal(typeof formatDriftReport({ status: 'drifted', plugins: {} }), 'string');
});

/* ------------------------------------------------------------------ */
/* 10. compareUpstreamDrift defensive edge cases                       */
/* ------------------------------------------------------------------ */

test('10. compareUpstreamDrift handles null baseline and newly installed plugin without baseline entry', (t) => {
  const env = createEnv(t);
  const snap = collectUpstreamSnapshot(env.options);
  const noBase = compareUpstreamDrift(null, snap, { nowFn: () => '2026-12-21T05:00:00.000Z' });
  assert.equal(noBase.status, 'no_baseline');
  assert.equal(noBase.readOnly, true);
  assert.equal(noBase.checkedAt, '2026-12-21T05:00:00.000Z');
  assert.equal(noBase.summary.installedCount, 3);
  assert.equal(noBase.summary.driftedCount, 0);

  const partialBaseline = { updatedAt: '2026-01-01T00:00:00.000Z', plugins: {} };
  const res = compareUpstreamDrift(partialBaseline, snap);
  assert.equal(res.status, 'drifted');
  assert.equal(res.summary.driftedCount, 3);
  for (const plugin of Object.values(res.plugins)) {
    assert.equal(plugin.status, 'drifted');
    assert.ok(plugin.changedSurfaces.length > 0);
  }
});
