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
  assert.equal(iconSpans.length, 10, 'expected 8 brand + 2 overview static .qh-subtab-icon spans across quota/tokens/reset subtabs');
  assert.equal((html.match(/\bdata-brand-logo="(?:agy|gpt|opc)"/g) || []).length, 8, 'every static brand subtab icon must declare data-brand-logo');

  for (const match of html.matchAll(/<span\b[^>]*class="qh-subtab-icon[^"]*"[^>]*>[\s\S]*?<\/span>/g)) {
    const chunk = match[0];
    if (chunk.includes('qh-logo-overview')) continue;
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

function readHubUi() {
  return {
    html: fs.readFileSync(INDEX_HTML_PATH, 'utf8'),
    css: fs.readFileSync(HUB_CSS_PATH, 'utf8'),
    js: fs.readFileSync(HUB_JS_PATH, 'utf8'),
  };
}

function cssRuleBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `CSS rule ${selector} must exist`);
  return match[1];
}

function assertCssDeclarations(ruleBody, declarations, label) {
  for (const [prop, value] of declarations) {
    const re = new RegExp(`${prop}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`);
    assert.match(ruleBody, re, `${label} must declare ${prop}: ${value};`);
  }
}

test('primary tabs render family logos and both 三端总览 subtabs use the light overview mark', () => {
  const { html, css } = readHubUi();
  const primaryStart = html.indexOf('id="qh-primary-tabs"');
  const primaryEnd = html.indexOf('</nav>', primaryStart);
  assert.ok(primaryStart >= 0 && primaryEnd > primaryStart, 'missing #qh-primary-tabs');
  const primaryHtml = html.slice(primaryStart, primaryEnd);

  for (const [tab, logoSrc, label] of [
    ['quota', '/logo-diag.svg', '额度与诊断'],
    ['tokens', '/logo-token.svg', 'Token 统计'],
    ['reset', '/logo-reset.svg', '重置监控'],
  ]) {
    const tabMatch = primaryHtml.match(new RegExp(`<button\\b[^>]*data-tab="${tab}"[^>]*>([\\s\\S]*?)<\\/button>`));
    assert.ok(tabMatch, `missing primary tab ${tab}`);
    const inner = tabMatch[1];
    assert.ok(
      inner.includes(`<img class="qh-tab-icon" src="${logoSrc}" width="15" height="15" alt="" aria-hidden="true" />`),
      `${tab} primary tab must render 15x15 ${logoSrc} icon`,
    );
    assert.ok(inner.includes(`<span class="qh-tab-label">${label}</span>`), `${tab} primary tab must render label ${label}`);
    assert.ok(inner.indexOf('<img') < inner.indexOf('<span class="qh-tab-label">'), `${tab} icon must precede label`);
  }

  for (const groupId of ['qh-subtabs-quota', 'qh-subtabs-tokens']) {
    const start = html.indexOf(`id="${groupId}"`);
    assert.ok(start >= 0, `missing #${groupId}`);
    const end = html.indexOf('</div>', start);
    const groupHtml = html.slice(start, end);
    const overview = groupHtml.match(/<button\b[^>]*data-subtab="all"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(overview, `${groupId} 三端总览 subtab must exist`);
    const inner = overview[1];
    assert.ok(
      inner.includes('<span class="qh-subtab-icon qh-logo-overview" aria-hidden="true">'),
      `${groupId} 三端总览 must use .qh-logo-overview icon`,
    );
    assert.ok(
      inner.includes('<svg class="qh-brand-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">'),
      'overview icon must be an inline 24x24 SVG',
    );
    for (const color of ['#38BDF8', '#6366F1', '#34D399']) {
      assert.ok(inner.includes(color), `overview icon must include balanced platform color ${color}`);
    }
    assert.equal((inner.match(/<rect\b/g) || []).length, 3, 'overview mark must use 3 rounded geometric tiles');
    assert.equal(inner.includes('<img'), false, 'overview mark must stay inline SVG (no dark box / external img)');
    assert.ok(inner.includes('<span class="qh-subtab-label">三端总览</span>'), 'overview subtab must keep label');
  }

  const subtabIconRule = cssRuleBlock(css, '.qh-subtab-icon');
  assertCssDeclarations(subtabIconRule, [['width', '15px'], ['height', '15px']], '.qh-subtab-icon');
  assert.equal(/background\s*:/.test(subtabIconRule), false, 'subtab icon wrapper must stay transparent (no dark box)');
  assert.match(css, /\.qh-subtab-icon \.qh-brand-svg\s*\{[^}]*width:\s*15px[^}]*height:\s*15px/s);
});

test('all three native page headers render 22x22 family page logos and Token header drops qh-ta-updated', () => {
  const { html, css } = readHubUi();

  const diagStart = html.indexOf('data-panel="quota:diag-native"');
  const diagEnd = html.indexOf('data-panel="quota:agy-diag"');
  assert.ok(diagStart >= 0 && diagEnd > diagStart, 'missing quota:diag-native panel');
  const diagHtml = html.slice(diagStart, diagEnd);
  const diagBrand = diagHtml.slice(diagHtml.indexOf('<div class="diag-brand">'), diagHtml.indexOf('<div class="diag-top-right">'));
  const diagLogoMarkup = '<img class="qh-page-logo" src="/logo-diag.svg" width="22" height="22" alt="" aria-hidden="true" />';
  assert.ok(diagBrand.includes(diagLogoMarkup), 'diag header must render 22x22 /logo-diag.svg page logo');
  assert.ok(diagBrand.indexOf(diagLogoMarkup) < diagBrand.indexOf('<div class="diag-brand-copy">'), 'diag page logo must precede copy');

  const taStart = html.indexOf('data-panel="tokens:native"');
  const taEnd = html.indexOf('data-panel="tokens:agy-token"');
  assert.ok(taStart >= 0 && taEnd > taStart, 'missing tokens:native panel');
  const taHtml = html.slice(taStart, taEnd);
  const taBrand = taHtml.slice(taHtml.indexOf('<div class="ta-brand">'), taHtml.indexOf('<div class="ta-topbar-actions">'));
  const taLogoMarkup = '<img class="qh-page-logo" src="/logo-token.svg" width="22" height="22" alt="" aria-hidden="true" />';
  assert.ok(taBrand.includes(taLogoMarkup), 'tokens header must render 22x22 /logo-token.svg page logo');
  assert.ok(taBrand.indexOf(taLogoMarkup) < taBrand.indexOf('<div class="ta-brand-copy">'), 'tokens page logo must precede copy');
  assert.equal(taBrand.includes('qh-ta-updated'), false, 'Token header must not render #qh-ta-updated');
  assert.equal(taBrand.includes('等待加载'), false, 'Token header must not render 等待加载 placeholder');

  const resetStart = html.indexOf('data-panel="reset:main"');
  assert.ok(resetStart >= 0, 'missing reset:main panel');
  const resetHtml = html.slice(resetStart);
  const headMatch = resetHtml.match(/<div class="qh-rm-page-head">([\s\S]*?)<section id="qh-rm-banner"/);
  assert.ok(headMatch, 'reset page head must exist');
  const headHtml = headMatch[1];
  assert.ok(headHtml.includes('<div class="qh-rm-brand">'), 'reset header must wrap title+sub in .qh-rm-brand');
  const resetLogoMarkup = '<img class="qh-page-logo" src="/logo-reset.svg" width="22" height="22" alt="" aria-hidden="true" />';
  assert.ok(headHtml.includes(resetLogoMarkup), 'reset header must render 22x22 /logo-reset.svg page logo');
  assert.ok(headHtml.indexOf(resetLogoMarkup) < headHtml.indexOf('<div class="qh-rm-brand-copy">'), 'reset page logo must precede copy');
  assert.ok(headHtml.includes('<div class="qh-rm-brand-copy">'), 'reset header must use .qh-rm-brand-copy');
  assert.ok(headHtml.includes('id="qh-rm-page-sub"'), 'reset header must retain subtitle');

  assertCssDeclarations(
    cssRuleBlock(css, '.qh-page-logo'),
    [['width', '22px'], ['height', '22px'], ['flex-shrink', '0'], ['border-radius', '5px'], ['display', 'block']],
    '.qh-page-logo',
  );
});

test('conditional DeepSeek pills sit leftmost in both native toolbars ahead of right-pinned controls', () => {
  const { html } = readHubUi();

  const diagStart = html.indexOf('<div class="diag-top-right">');
  const diagEnd = html.indexOf('<div id="qh-diag-error"', diagStart);
  assert.ok(diagStart >= 0 && diagEnd > diagStart, 'missing .diag-top-right toolbar');
  const diagActions = html.slice(diagStart, diagEnd);
  const diagOrder = ['id="qh-diag-ds-pill"', 'id="qh-diag-curr-sw"', 'id="qh-diag-fx-pill"', 'id="qh-diag-pricing-btn"', 'id="qh-diag-refresh"'];
  const diagPositions = diagOrder.map((marker) => {
    const idx = diagActions.indexOf(marker);
    assert.ok(idx >= 0, `diag toolbar missing ${marker}`);
    return idx;
  });
  for (let i = 1; i < diagPositions.length; i += 1) {
    assert.ok(diagPositions[i] > diagPositions[i - 1], `diag toolbar order broken around ${diagOrder[i]}`);
  }

  const taStart = html.indexOf('<div class="ta-topbar-actions">');
  const taEnd = html.indexOf('<div class="ta-controls-row">', taStart);
  assert.ok(taStart >= 0 && taEnd > taStart, 'missing .ta-topbar-actions toolbar');
  const taActions = html.slice(taStart, taEnd);
  const taOrder = ['id="qh-ta-ds-pill"', 'id="qh-ta-curr-sw"', 'id="qh-ta-fx-pill"', 'id="qh-ta-pricing-btn"', 'id="qh-ta-refresh"'];
  const taPositions = taOrder.map((marker) => {
    const idx = taActions.indexOf(marker);
    assert.ok(idx >= 0, `tokens toolbar missing ${marker}`);
    return idx;
  });
  for (let i = 1; i < taPositions.length; i += 1) {
    assert.ok(taPositions[i] > taPositions[i - 1], `tokens toolbar order broken around ${taOrder[i]}`);
  }
});

test('hub CSS locks zero-jitter header geometry, right-pinned toolbars, and scrollbar gutter', () => {
  const { css } = readHubUi();

  assertCssDeclarations(cssRuleBlock(css, 'html'), [['overflow-y', 'scroll'], ['scrollbar-gutter', 'stable']], 'html');

  assertCssDeclarations(
    cssRuleBlock(css, '.qh-tab'),
    [['display', 'inline-flex'], ['align-items', 'center'], ['gap', '5px']],
    '.qh-tab',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '.qh-tab-icon'),
    [['width', '15px'], ['height', '15px'], ['flex-shrink', '0'], ['border-radius', '3.5px'], ['display', 'block']],
    '.qh-tab-icon',
  );

  for (const selector of ['.diag-brand', '.ta-brand', '.qh-rm-brand']) {
    assertCssDeclarations(
      cssRuleBlock(css, selector),
      [['display', 'flex'], ['align-items', 'center'], ['gap', '9px'], ['min-width', '0']],
      selector,
    );
  }
  for (const selector of ['.diag-brand-copy', '.ta-brand-copy', '.qh-rm-brand-copy']) {
    assertCssDeclarations(
      cssRuleBlock(css, selector),
      [['display', 'flex'], ['flex-direction', 'column'], ['gap', '2px'], ['min-width', '0']],
      selector,
    );
  }

  for (const selector of ['.diag-topbar', '.ta-topbar-row', '.qh-rm-page-head']) {
    const rule = cssRuleBlock(css, selector);
    assertCssDeclarations(
      rule,
      [
        ['padding', '0'],
        ['min-height', '40px'],
        ['display', 'flex'],
        ['align-items', 'center'],
        ['justify-content', 'space-between'],
        ['gap', '8px 12px'],
        ['min-width', '0'],
      ],
      selector,
    );
    assert.equal(rule.includes('flex-end'), false, `${selector} must vertically center, not flex-end`);
    assert.equal(/padding:\s*2px 2px 6px/.test(rule), false, `${selector} must not keep asymmetrical padding`);
  }

  for (const selector of ['.diag-top-right', '.ta-topbar-actions']) {
    assertCssDeclarations(
      cssRuleBlock(css, selector),
      [
        ['display', 'flex'],
        ['align-items', 'center'],
        ['justify-content', 'flex-end'],
        ['flex-wrap', 'wrap'],
        ['flex', '0 1 auto'],
        ['max-width', '100%'],
        ['gap', '6px'],
        ['min-width', '0'],
      ],
      selector,
    );
  }

  for (const selector of ['.diag-brand-title', '.ta-brand-title', '.qh-rm-page-title']) {
    assertCssDeclarations(
      cssRuleBlock(css, selector),
      [
        ['margin', '0'],
        ['font-size', '14px'],
        ['font-weight', '650'],
        ['line-height', '1.3'],
        ['color', 'var(--qh-fg)'],
      ],
      selector,
    );
  }
  for (const selector of ['.diag-brand-sub', '.ta-brand-sub', '.qh-rm-page-sub']) {
    assertCssDeclarations(
      cssRuleBlock(css, selector),
      [
        ['margin', '0'],
        ['font-size', '11.5px'],
        ['line-height', '1.4'],
        ['color', 'var(--qh-muted)'],
      ],
      selector,
    );
  }
});

test('#qh-ta-updated timestamp is fully removed from index.html and hub.js', () => {
  const { html, js } = readHubUi();
  assert.equal(html.includes('qh-ta-updated'), false, 'index.html must not contain qh-ta-updated');
  assert.equal(html.includes('更新于'), false, 'index.html must not contain 更新于');
  assert.equal(js.includes('qh-ta-updated'), false, 'hub.js must not look up #qh-ta-updated');
  assert.equal(js.includes('updatedEl'), false, 'hub.js must not keep updatedEl rendering logic');
  assert.equal(js.includes('更新于'), false, 'hub.js must not render 更新于 anywhere in Token Analytics');
});

function runDiagHeaderSync(scope) {
  const { js } = readHubUi();
  const match = js.match(/function syncDiagHeaderControls\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(match, 'syncDiagHeaderControls must exist in hub.js');
  const elements = {
    'qh-diag-title': { textContent: '' },
    'qh-diag-sub': { textContent: '' },
    'qh-diag-range-sw': { querySelectorAll: () => [] },
    'qh-diag-status-sw': { querySelectorAll: () => [] },
    'qh-diag-search': { value: '' },
    'qh-diag-search-clear': { hidden: false },
    'qh-diag-reset-all': { hidden: false },
  };
  const context = {
    document: { getElementById: (id) => elements[id] || null },
    diagActiveScope: () => scope,
    diagState: { rangePreset: '1h', status: 'all', search: '', platform: 'all', project: 'all', model: 'all' },
    diagHasNarrowFilter: () => false,
    syncCurrencyControls: () => {},
    syncDeepSeekPills: () => {},
  };
  vm.runInNewContext(`${match[0]}\nthis.sync = syncDiagHeaderControls;`, context);
  context.sync();
  return elements['qh-diag-title'].textContent;
}

function runTaSyncControls(scope) {
  const { js } = readHubUi();
  const match = js.match(/function taSyncControls\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(match, 'taSyncControls must exist in hub.js');
  const elements = {
    'qh-ta-title': { textContent: '' },
    'qh-ta-tier-group': { hidden: true, querySelectorAll: () => [] },
  };
  const context = {
    document: {
      getElementById: (id) => elements[id] || null,
      querySelectorAll: () => [],
    },
    taActiveScope: () => scope,
    taState: { tier: 'all', range: '30d', metric: 'weighted', dailyMode: 'heatmap', tab: 'models' },
    syncCurrencyControls: () => {},
    syncDeepSeekPills: () => {},
  };
  vm.runInNewContext(`${match[0]}\nthis.sync = taSyncControls;`, context);
  context.sync();
  return elements['qh-ta-title'].textContent;
}

test('sibling single-platform headers drop platform suffixes and match Antigravity title grammar', () => {
  const { js } = readHubUi();

  assert.equal(runDiagHeaderSync('all'), '额度与请求诊断 · 三端总览');
  assert.equal(runDiagHeaderSync('gpt'), '额度与请求诊断');
  assert.equal(runDiagHeaderSync('opc'), '额度与请求诊断');

  assert.equal(runTaSyncControls('all'), 'Token 统计 · 三端总览');
  assert.equal(runTaSyncControls('gpt'), 'Token 统计');
  assert.equal(runTaSyncControls('opc'), 'Token 统计');

  assert.equal(js.includes('额度与请求诊断 · Codex'), false, 'hub.js must not emit 额度与请求诊断 · Codex');
  assert.equal(js.includes('额度与请求诊断 · OpenCode'), false, 'hub.js must not emit 额度与请求诊断 · OpenCode');
  assert.equal(js.includes('Token 统计 · Codex'), false, 'hub.js must not emit Token 统计 · Codex');
  assert.equal(js.includes('Token 统计 · OpenCode'), false, 'hub.js must not emit Token 统计 · OpenCode');
});

test('Option B removes .qh-embed-bar from Antigravity panels while keeping borderless stage and fallback card actions', () => {
  const { html, css, js } = readHubUi();

  assert.equal(html.includes('qh-embed-bar'), false, 'index.html must not contain .qh-embed-bar (Option B seamless embed)');
  assert.equal(html.includes('data-embed-status'), false, 'index.html must not contain toolbar embed status pills');
  assert.ok(html.includes('data-embed-state="diag"') && html.includes('data-embed-state="token"'), 'embed state cards must remain');
  assert.ok(html.includes('data-embed-stage="diag"') && html.includes('data-embed-stage="token"'), 'embed stages must remain');
  assert.ok(html.includes('data-embed-host="diag"') && html.includes('data-embed-host="token"'), 'embed hosts must remain');

  const stageRule = cssRuleBlock(css, '.qh-embed-stage');
  assertCssDeclarations(
    stageRule,
    [['border', '0'], ['border-radius', '0'], ['background', 'transparent']],
    '.qh-embed-stage',
  );
  assert.equal(/background:\s*var\(--qh-card\)/.test(stageRule), false, '.qh-embed-stage must not paint a card background');
  assert.equal(/border:\s*1px solid/.test(stageRule), false, '.qh-embed-stage must not paint a card border');
  assert.match(css, /\.qh-embed-unavailable\s*\{[^}]*background:\s*var\(--qh-card\)[^}]*border:\s*1px solid/s, '.qh-embed-unavailable fallback card must stay intact');
  assert.equal(css.includes('.qh-embed-bar'), false, 'unused .qh-embed-bar CSS must be cleaned up');

  // renderEmbedMessageCard + handleEmbedCspFallback still expose retry + shell fallback actions.
  const renderMatch = js.match(/function renderEmbedMessageCard\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  const cspMatch = js.match(/function handleEmbedCspFallback\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  const badgeMatch = js.match(/function setEmbedBadge\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(renderMatch && cspMatch && badgeMatch, 'embed card, CSP fallback, and badge helpers must exist');

  const stateEl = { hidden: true, innerHTML: '' };
  const stageEl = { hidden: false };
  const embedRuntime = { diag: { status: 'loading', watchdogTimer: null } };
  const context = {
    document: {
      querySelector: (sel) => {
        if (sel === '[data-embed-state="diag"]') return stateEl;
        if (sel === '[data-embed-stage="diag"]') return stageEl;
        return null;
      },
    },
    embedRuntime,
    EMBED_META: { diag: { title: 'Antigravity 原版诊断' } },
    escapeHtml: (s) => String(s ?? ''),
    buildEmbedUrl: (target, { shell = false } = {}) => `/embed/${target}${shell ? '/shell' : ''}?entrypoint=global`,
    clearEmbedWatchdog: () => {},
  };
  vm.runInNewContext(
    `${badgeMatch[0]}\n${renderMatch[0]}\n${cspMatch[0]}\nthis.setEmbedBadge = setEmbedBadge; this.handleEmbedCspFallback = handleEmbedCspFallback;`,
    context,
  );

  // setEmbedBadge stays a safe no-op when the Option B toolbar badge is absent.
  assert.doesNotThrow(() => context.setEmbedBadge('diag', '已挂载', 'ok'));

  context.handleEmbedCspFallback('diag', 'csp_blocked');
  assert.equal(embedRuntime.diag.status, 'csp_fallback');
  assert.equal(stageEl.hidden, true, 'fallback card must hide the iframe stage');
  assert.equal(stateEl.hidden, false, 'fallback card must show the state container');
  assert.ok(stateEl.innerHTML.includes('data-embed-action="reload"'), 'fallback card must render the retry action');
  assert.ok(stateEl.innerHTML.includes('data-embed-target="diag"'), 'fallback retry must target diag');
  assert.ok(stateEl.innerHTML.includes('重试连接'), 'fallback card must label the retry action');
  assert.ok(stateEl.innerHTML.includes('/embed/diag/shell?'), 'fallback card must render the same-page shell link');
  assert.ok(stateEl.innerHTML.includes('在当前页打开同页降级视图'), 'fallback shell link must keep its label');
  assert.equal(js.includes('qh-embed-bar'), false, 'hub.js must not depend on .qh-embed-bar');
  assert.ok(
    js.includes("meta: 'upstream_unavailable'") && js.includes('if (unavailableNode)'),
    'unavailable iframe path must render outer diagnostic card with retry and shell link',
  );
});
