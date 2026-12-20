import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'sidecar', 'ui', 'index.html');
const HUB_JS_PATH = path.join(REPO_ROOT, 'sidecar', 'ui', 'hub.js');
const HUB_CSS_PATH = path.join(REPO_ROOT, 'sidecar', 'ui', 'hub.css');
const BUILTIN_SNAPSHOT_PATH = path.join(REPO_ROOT, 'sidecar', 'lib', 'builtin-snapshot.json');

test('hub top bar removes #qh-status-pill and performs zero /api/health requests on boot', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const js = fs.readFileSync(HUB_JS_PATH, 'utf8');

  assert.equal(html.includes('qh-status-pill'), false, 'index.html must not contain #qh-status-pill');
  assert.equal(html.includes('连接中…'), false, 'index.html must not contain the connecting capsule copy');
  assert.equal(js.includes('qh-status-pill'), false, 'hub.js must not reference #qh-status-pill');
  assert.equal(js.includes('statusPillEl'), false, 'hub.js must not keep statusPillEl');
  assert.equal(js.includes('refreshShellStatus'), false, 'hub.js must not define or call refreshShellStatus');
  assert.equal(js.includes('已连接 · v'), false, 'hub.js must not render the connected version capsule');
  assert.equal(js.includes('/api/health'), false, 'hub.js must not issue /api/health status pill probes');
});

test('renderDiagQuotaZone renders Zen 2x3 Step/Token matrix in both all and opc scopes with null fallback', () => {
  const js = fs.readFileSync(HUB_JS_PATH, 'utf8');
  const zenBlockMatch = js.match(/if \(card\.id === 'opc-zen' && card\.zenSummary\) \{[\s\S]*?\n        \}/);
  assert.ok(zenBlockMatch, 'opc-zen card renderer branch must exist in hub.js');

  const renderZenCard = new Function(
    'card',
    'scope',
    'displayTitle',
    'cardIconHtml',
    'cardTierHtml',
    'escapeHtml',
    'diagFmtCost',
    'fmtTok',
    `${zenBlockMatch[0]}; return '';`,
  );
  const esc = (s) => String(s ?? '');
  const fmtCost = (v) => `$${Number(v || 0).toFixed(2)}`;
  const fmtTok = (n) => `${(Number(n) / 1e6).toFixed(2)}M`;

  const htmlFull = renderZenCard(
    {
      id: 'opc-zen',
      zenSummary: {
        ok: true,
        stale: false,
        savedCostUsd: 2.08,
        localCalls: 700,
        todaySteps: 124,
        weeklySteps: 890,
        monthlySteps: 3450,
        todayTokens: 12_950_000,
        weeklyTokens: 64_200_000,
        monthlyTokens: 184_100_000,
      },
    },
    'opc',
    'Zen',
    '<i></i>',
    '',
    esc,
    fmtCost,
    fmtTok,
  );
  const cellMatches = [...htmlFull.matchAll(/<div class="diag-zen-cell"><span>([^<]+)<\/span><strong>([^<]+)<\/strong><\/div>/g)];
  assert.deepEqual(
    cellMatches.map((m) => [m[1], m[2]]),
    [
      ['今日 Step', '124'],
      ['7 天 Step', '890'],
      ['30 天 Step', '3,450'],
      ['今日 Token', '12.95M'],
      ['7 天 Token', '64.20M'],
      ['30 天 Token', '184.10M'],
    ],
  );
  assert.equal(htmlFull.includes('请求'), false, 'Zen card must not render zero request cells');

  const htmlNull = renderZenCard(
    {
      id: 'opc-zen',
      zenSummary: {
        ok: false,
        stale: false,
        savedCostUsd: 0,
        localCalls: 0,
        todaySteps: null,
        weeklySteps: null,
        monthlySteps: null,
        todayTokens: null,
        weeklyTokens: null,
        monthlyTokens: null,
      },
    },
    'all',
    'OpenCode · Zen',
    '<i></i>',
    '',
    esc,
    fmtCost,
    fmtTok,
  );
  const nullCells = [...htmlNull.matchAll(/<div class="diag-zen-cell"><span>([^<]+)<\/span><strong>([^<]+)<\/strong><\/div>/g)];
  assert.equal(nullCells.length, 6);
  assert.ok(nullCells.every((m) => m[2] === '--'), 'missing Zen metrics must render --');
});

test('shortDiagModelName preserves normalized official display names and only trims provider prefixes', () => {
  const js = fs.readFileSync(HUB_JS_PATH, 'utf8');
  const match = js.match(/function shortDiagModelName\(model\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(match, 'shortDiagModelName must exist in hub.js');
  const shortDiagModelName = new Function(`${match[0]}; return shortDiagModelName;`)();

  assert.equal(shortDiagModelName('Gemini Neon (High)'), 'Gemini Neon (High)');
  assert.equal(shortDiagModelName('GPT-6.3 Astra'), 'GPT-6.3 Astra');
  assert.equal(shortDiagModelName('DeepSeek V4.1 Flash (Free)'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(shortDiagModelName('Orchestrator (Neon)'), 'Orch · Neon');
  assert.equal(shortDiagModelName('google/gemini-4-neon'), 'gemini-4-neon');
  assert.equal(shortDiagModelName(''), '--');
});

test('hub CSS keeps .diag-zen-metrics as a 2x3 (3-column) matrix across desktop, pane, and narrow views', () => {
  const css = fs.readFileSync(HUB_CSS_PATH, 'utf8');
  const baseRule = css.match(/\.diag-zen-metrics\s*\{[^}]*\}/);
  assert.ok(baseRule, '.diag-zen-metrics rule must exist');
  assert.match(baseRule[0], /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /html\.is-pane\s+\.diag-zen-metrics\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /@media\s*\(max-width:\s*780px\)\s*\{[\s\S]*?\.diag-zen-metrics\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
});

test('index.html subtab icons carry data-brand-logo and official builtin-snapshot fallbacks, with 厂商 search placeholder', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const snapshot = JSON.parse(fs.readFileSync(BUILTIN_SNAPSHOT_PATH, 'utf8'));
  const platformSvgs = snapshot.logos.platforms;

  assert.ok(html.includes('placeholder="搜索模型名称、ID 或厂商…"'), 'pricing search placeholder must use 厂商');
  assert.equal(html.includes('placeholder="搜索模型名称、ID 或供应商…"'), false, 'old 供应商 placeholder must be removed');

  const iconSpans = [...html.matchAll(/<span\b[^>]*class="qh-subtab-icon[^"]*"[^>]*>[\s\S]*?<\/span>/g)];
  assert.equal(iconSpans.length, 8, 'expected 8 static .qh-subtab-icon spans across quota/tokens/reset subtabs');
  assert.equal((html.match(/\bdata-brand-logo="(?:agy|gpt|opc)"/g) || []).length, 8, 'every static subtab icon must declare data-brand-logo');

  for (const match of html.matchAll(/<span\b[^>]*class="qh-subtab-icon[^"]*"[^>]*>[\s\S]*?<\/span>/g)) {
    const chunk = match[0];
    const logoKey = (chunk.match(/\bqh-logo-(agy|gpt|opc)\b/) || [])[1];
    assert.ok(logoKey, `subtab icon missing qh-logo-* class: ${chunk.slice(0, 120)}`);
    assert.ok(
      new RegExp(`\\bdata-brand-logo="${logoKey}"`).test(chunk),
      `subtab icon ${logoKey} must declare data-brand-logo="${logoKey}"`,
    );
    if (logoKey === 'agy' || logoKey === 'gpt') {
      const expectedSrc = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(platformSvgs[logoKey])}`;
      assert.ok(
        chunk.includes(`<img class="qh-brand-img" alt="" aria-hidden="true" src="${expectedSrc}" />`),
        `${logoKey} subtab fallback must be an <img> data URI matching builtin-snapshot.json`,
      );
    } else {
      assert.ok(
        chunk.includes('<svg class="qh-brand-svg"') && chunk.includes(platformSvgs.opc.slice(platformSvgs.opc.indexOf('<path'))),
        'opc subtab fallback must inline the builtin-snapshot monochrome SVG mark',
      );
      assert.equal(chunk.includes('<img'), false, 'monochrome opc fallback must stay inline SVG for currentColor');
      assert.ok(chunk.includes('viewBox="0 0 24 24"'), 'inline subtab fallback must use the official 24x24 viewBox');
    }
    if (logoKey === 'agy' || logoKey === 'gpt') {
      const srcMatch = chunk.match(/src="data:image\/svg\+xml;charset=utf-8,([^"]+)"/);
      assert.ok(srcMatch, `${logoKey} subtab fallback must embed a data URI`);
      assert.ok(decodeURIComponent(srcMatch[1]).includes('viewBox="0 0 24 24"'), 'img fallback SVG must use the official 24x24 viewBox');
    }
  }

  // Subtabs in quota (agy/gpt/opc), tokens (agy/gpt/opc), and reset (gpt/agy) are all covered.
  for (const groupId of ['qh-subtabs-quota', 'qh-subtabs-tokens', 'qh-subtabs-reset']) {
    const start = html.indexOf(`id="${groupId}"`);
    assert.ok(start >= 0, `missing #${groupId}`);
    const end = html.indexOf('</div>', start);
    const groupHtml = html.slice(start, end);
    assert.ok(groupHtml.includes('data-brand-logo="agy"'));
    assert.ok(groupHtml.includes('data-brand-logo="gpt"'));
    if (groupId !== 'qh-subtabs-reset') {
      assert.ok(groupHtml.includes('data-brand-logo="opc"'));
    }
  }
});

test('hub.js defines brand logo sync helpers, safety guard, and unified platform capsule helpers', () => {
  const js = fs.readFileSync(HUB_JS_PATH, 'utf8');
  for (const marker of [
    'BUILTIN_BRAND_LOGOS',
    'brandLogosState',
    "qh_brand_logos_v1",
    'isSafeBrandSvg',
    'renderBrandLogoMarkup',
    'hydrateStaticBrandLogos',
    'platformBaseKey',
    'platformBaseDisplayName',
    'platformSubPoolTag',
    'pricingLogoSvg(id, kind)',
  ]) {
    assert.ok(js.includes(marker), `hub.js must define ${marker}`);
  }

  const extract = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n  \\}`);
    const match = js.match(re);
    assert.ok(match, `could not extract function ${name}`);
    return match[0];
  };
  const context = {};
  vm.runInNewContext(
    [
      extract('isSafeBrandSvg'),
      extract('platformBaseKey'),
      extract('platformBaseDisplayName'),
      extract('platformSubPoolTag'),
      'this.isSafeBrandSvg = isSafeBrandSvg;',
      'this.platformBaseKey = platformBaseKey;',
      'this.platformBaseDisplayName = platformBaseDisplayName;',
      'this.platformSubPoolTag = platformSubPoolTag;',
    ].join('\n'),
    context,
  );

  const { isSafeBrandSvg, platformBaseKey, platformBaseDisplayName, platformSubPoolTag } = context;
  assert.equal(isSafeBrandSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>'), true);
  for (const unsafe of [
    '<svg><script>alert(1)</script></svg>',
    '<svg onload="alert(1)"></svg>',
    '<svg><foreignObject><div></div></foreignObject></svg>',
    '<svg><a href="javascript:alert(1)"></a></svg>',
    '<svg><SCRIPT>x</SCRIPT></svg>',
    '<svg onclick="x()"></svg>',
    '<svg><foreignobject></foreignobject></svg>',
    '<svg><a href="JavaScript:alert(1)"></a></svg>',
    '',
  ]) {
    assert.equal(isSafeBrandSvg(unsafe), false, `isSafeBrandSvg must reject ${unsafe}`);
  }

  assert.equal(platformBaseKey('opc-go'), 'opc');
  assert.equal(platformBaseKey('opc-zen'), 'opc');
  assert.equal(platformBaseKey('opc'), 'opc');
  assert.equal(platformBaseKey('agy'), 'agy');
  assert.equal(platformBaseKey('gpt'), 'gpt');
  assert.equal(platformBaseKey('AGY'), 'agy');
  assert.equal(platformBaseDisplayName('agy'), 'Antigravity');
  assert.equal(platformBaseDisplayName('gpt'), 'Codex');
  assert.equal(platformBaseDisplayName('opc'), 'OpenCode');
  assert.equal(platformBaseDisplayName('opc-go'), 'OpenCode');
  assert.equal(platformBaseDisplayName('opc-zen'), 'OpenCode');
  assert.equal(platformSubPoolTag('opc-go'), 'Go');
  assert.equal(platformSubPoolTag('opc-zen'), 'Zen');
  assert.equal(platformSubPoolTag('opc'), '');
  assert.equal(platformSubPoolTag('agy'), '');
  assert.equal(platformSubPoolTag('gpt'), '');

  const css = fs.readFileSync(HUB_CSS_PATH, 'utf8');
  const brandImgRule = css.match(/\.qh-brand-img\s*\{[^}]*\}/);
  assert.ok(brandImgRule, '.qh-brand-img rule must exist');
  assert.match(brandImgRule[0], /width:\s*100%/);
  assert.match(brandImgRule[0], /height:\s*100%/);
  assert.match(brandImgRule[0], /display:\s*block/);
  assert.match(brandImgRule[0], /object-fit:\s*contain/);
  assert.match(css, /\.diag-price-pill--tier\s*\{[^}]*\}/, '.diag-price-pill--tier must be styled');
  assert.match(css, /\.ta-tier-tag\s*\{[^}]*\}/, '.ta-tier-tag must be styled');
});
