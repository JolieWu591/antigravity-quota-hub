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

test('shortDiagModelName maps trailing parenthetical effort/plan segments to middle-dot suffixes', () => {
  const js = fs.readFileSync(HUB_JS_PATH, 'utf8');
  const match = js.match(/function shortDiagModelName\(model\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(match, 'shortDiagModelName must exist in hub.js');
  const shortDiagModelName = new Function(`${match[0]}; return shortDiagModelName;`)();

  assert.equal(shortDiagModelName('Gemini Neon (High)'), 'Gemini Neon · High');
  assert.equal(shortDiagModelName('GPT-6.3 Astra (High)'), 'GPT-6.3 Astra · High');
  assert.equal(shortDiagModelName('DeepSeek V4.1 Flash (High)'), 'DeepSeek V4.1 Flash · High');
  assert.equal(shortDiagModelName('DeepSeek V4.1 Flash (Free · High)'), 'DeepSeek V4.1 Flash · Free · High');
  assert.equal(shortDiagModelName('DeepSeek V4.1 Flash (Free)'), 'DeepSeek V4.1 Flash · Free');
  assert.equal(shortDiagModelName('GPT-6.3 Astra'), 'GPT-6.3 Astra');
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

test('diag toolbar pins 模型单价 left of permanent controls and Token toolbar dedupes to 实时配额 + refresh', () => {
  const { html } = readHubUi();

  const diagStart = html.indexOf('<div class="diag-top-right">');
  const diagEnd = html.indexOf('<div id="qh-diag-error"', diagStart);
  assert.ok(diagStart >= 0 && diagEnd > diagStart, 'missing .diag-top-right toolbar');
  const diagActions = html.slice(diagStart, diagEnd);
  const diagOrder = ['id="qh-diag-ds-pill"', 'id="qh-diag-pricing-btn"', 'id="qh-diag-curr-sw"', 'id="qh-diag-fx-pill"', 'id="qh-diag-refresh"'];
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
  const taOrder = ['id="qh-ta-quota-toggle"', 'id="qh-ta-refresh"'];
  const taPositions = taOrder.map((marker) => {
    const idx = taActions.indexOf(marker);
    assert.ok(idx >= 0, `tokens toolbar missing ${marker}`);
    return idx;
  });
  for (let i = 1; i < taPositions.length; i += 1) {
    assert.ok(taPositions[i] > taPositions[i - 1], `tokens toolbar order broken around ${taOrder[i]}`);
  }
  for (const gone of ['id="qh-ta-ds-pill"', 'id="qh-ta-curr-sw"', 'id="qh-ta-fx-pill"', 'id="qh-ta-pricing-btn"']) {
    assert.equal(taActions.includes(gone), false, `tokens toolbar must not contain duplicate control ${gone}`);
    assert.equal(html.includes(gone), false, `index.html must not contain duplicate control ${gone}`);
  }
  assert.ok(taActions.includes('data-qh-tip="按需查询或展开/收起实时配额（默认折叠，绝不后台轮询）"'));
  assert.ok(taActions.includes('class="ta-quota-pill-btn" data-active="0" aria-expanded="false"'));
  assert.ok(taActions.includes('<span class="ta-quota-pill-dot" aria-hidden="true"></span>'));
  assert.ok(taActions.includes('id="qh-ta-quota-toggle-label"'));
  assert.ok(html.includes('<section id="qh-ta-quota-section" class="ta-quota-zone" aria-label="实时配额"></section>'));
  const noticeIdx = html.indexOf('id="qh-ta-notice"');
  const quotaSectionIdx = html.indexOf('id="qh-ta-quota-section"');
  const kpiIdx = html.indexOf('id="qh-ta-kpi-grid"');
  assert.ok(noticeIdx > 0 && quotaSectionIdx > noticeIdx && quotaSectionIdx < kpiIdx, 'quota zone must sit between #qh-ta-notice and #qh-ta-kpi-grid');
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
        ['font-weight', '600'],
        ['line-height', '20px'],
        ['letter-spacing', '-0.01em'],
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
        ['line-height', '16px'],
        ['color', 'var(--qh-muted)'],
      ],
      selector,
    );
  }
});

test('hub CSS locks 28px diagnostics toolbar geometry, section spacing, and pending embed reveal', () => {
  const { css } = readHubUi();

  for (const selector of ['.diag-brand-line', '.ta-brand-line']) {
    assertCssDeclarations(
      cssRuleBlock(css, selector),
      [
        ['min-height', '20px'],
        ['gap', '6px'],
      ],
      selector,
    );
  }

  assertCssDeclarations(cssRuleBlock(css, '.diag-seg'), [['height', '28px']], '.diag-seg');
  assertCssDeclarations(
    cssRuleBlock(css, '.diag-seg-btn'),
    [
      ['height', '22px'],
      ['line-height', '1'],
    ],
    '.diag-seg-btn',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '#qh-diag-curr-sw'),
    [
      ['display', 'inline-grid'],
      ['grid-auto-columns', 'minmax(56px, 1fr)'],
    ],
    '#qh-diag-curr-sw',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '#qh-diag-range-sw'),
    [
      ['display', 'inline-grid'],
      ['grid-auto-flow', 'column'],
      ['grid-auto-columns', 'minmax(44px, 1fr)'],
    ],
    '#qh-diag-range-sw',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '#qh-diag-range-sw .diag-seg-btn'),
    [
      ['width', '100%'],
      ['padding', '0 8px'],
    ],
    '#qh-diag-range-sw .diag-seg-btn',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '#qh-diag-status-sw .diag-seg-btn'),
    [
      ['min-width', '48px'],
      ['padding', '0 9px'],
    ],
    '#qh-diag-status-sw .diag-seg-btn',
  );
  const narrowMedia = css.match(/@media \(max-width: 560px\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
  assert.ok(narrowMedia, 'hub.css must keep the 560px narrow-pane media query');
  assert.match(
    narrowMedia,
    /#qh-diag-status-sw,\s*#qh-diag-range-sw\s*\{[^}]*height:\s*auto;[^}]*max-width:\s*100%;/s,
    'narrow diagnostics segmented controls must allow wrapping and never overflow horizontally',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '.qh-pricing-tabs'),
    [
      ['flex-wrap', 'wrap'],
      ['height', 'auto'],
      ['min-height', '28px'],
      ['flex-shrink', '1'],
      ['max-width', '100%'],
    ],
    '.qh-pricing-tabs',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '.diag-local-sec > .diag-sec-bar'),
    [['margin-bottom', '0']],
    '.diag-local-sec > .diag-sec-bar',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '.diag-fx-pill'),
    [
      ['height', '28px'],
      ['font-size', '11.5px'],
      ['display', 'inline-flex'],
    ],
    '.diag-fx-pill',
  );
  assertCssDeclarations(cssRuleBlock(css, '.qh-ds-pill'), [['height', '28px']], '.qh-ds-pill');
  assertCssDeclarations(
    cssRuleBlock(css, '.diag-sec-bar'),
    [
      ['gap', '6px 10px'],
      ['margin-bottom', '7px'],
    ],
    '.diag-sec-bar',
  );
  assertCssDeclarations(cssRuleBlock(css, '.diag-sec-title'), [['font-weight', '600']], '.diag-sec-title');
  assertCssDeclarations(cssRuleBlock(css, '.qh-embed-frame.is-pending'), [['opacity', '0']], '.qh-embed-frame.is-pending');
});

test('bundled logo-token.svg keeps flat inline family colors without linearGradient', () => {
  const svg = fs.readFileSync(new URL('../sidecar/ui/logo-token.svg', import.meta.url), 'utf8');
  for (const color of ['#14202B', '#38BDF8', '#34D399', '#FB923C', '#FDE047', '#FEF08A']) {
    assert.ok(svg.includes(color), `logo-token.svg must include ${color}`);
  }
  assert.equal(svg.includes('<linearGradient'), false, 'logo-token.svg must stay flat inline without linearGradient');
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
    'qh-diag-pricing-btn': { hidden: false },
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
  return { title: elements['qh-diag-title'].textContent, pricingHidden: elements['qh-diag-pricing-btn'].hidden };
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
    taRenderQuotaZone: () => {},
  };
  vm.runInNewContext(`${match[0]}\nthis.sync = taSyncControls;`, context);
  context.sync();
  return elements['qh-ta-title'].textContent;
}

test('sibling single-platform headers drop platform suffixes and match Antigravity title grammar', () => {
  const { js } = readHubUi();

  const diagAll = runDiagHeaderSync('all');
  const diagGpt = runDiagHeaderSync('gpt');
  const diagOpc = runDiagHeaderSync('opc');
  assert.equal(diagAll.title, '额度与请求诊断 · 三端总览');
  assert.equal(diagGpt.title, '额度与请求诊断');
  assert.equal(diagOpc.title, '额度与请求诊断');
  assert.equal(diagAll.pricingHidden, false, '#qh-diag-pricing-btn must be visible on 三端总览');
  assert.equal(diagGpt.pricingHidden, true, '#qh-diag-pricing-btn must hide on Codex single-platform diag');
  assert.equal(diagOpc.pricingHidden, true, '#qh-diag-pricing-btn must hide on OpenCode single-platform diag');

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

test('embedTargetOrigin falls back to * for opaque or missing window.location.origin', () => {
  const { js } = readHubUi();
  const helperMatch = js.match(/const embedTargetOrigin = \(\) =>[\s\S]*?;\n/);
  assert.ok(helperMatch, 'hub.js must define embedTargetOrigin helper');

  const runWith = (location) => {
    const context = { window: { location } };
    vm.runInNewContext(`${helperMatch[0]}\nthis.embedTargetOrigin = embedTargetOrigin;`, context);
    return context.embedTargetOrigin();
  };

  assert.equal(runWith({ origin: 'http://127.0.0.1:4321' }), 'http://127.0.0.1:4321');
  assert.equal(runWith({ origin: 'null' }), '*');
  assert.equal(runWith({}), '*');
  assert.equal(runWith(undefined), '*');
});

test('hub.js validates qh-embed-height by source and origin, clamps [320, 60000], dedupes unclamped deltas, and toggles scroll fallback', () => {
  const { js } = readHubUi();
  const match = js.match(/window\.addEventListener\('message', \(event\) => \{[\s\S]*?\n  \}\);/);
  assert.ok(match, 'hub.js must keep the window message handler');

  const helperMatch = js.match(/const embedTargetOrigin = \(\) =>[\s\S]*?;\n/);
  assert.ok(helperMatch, 'hub.js must define embedTargetOrigin helper');
  const clearFallbackMatch = js.match(/function clearEmbedHeightFallback\(target\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(clearFallbackMatch, 'hub.js must define clearEmbedHeightFallback');
  const maxHeightMatch = js.match(/const MAX_EMBED_HEIGHT = \d+;/);
  assert.equal(maxHeightMatch?.[0], 'const MAX_EMBED_HEIGHT = 60000;', 'hub.js must raise MAX_EMBED_HEIGHT to 60000');

  let listener = null;
  const posted = [];
  const attrs = new Map();
  const origin = 'http://127.0.0.1:4321';
  const frame = {
    style: { height: '', overflow: '' },
    contentWindow: {
      postMessage(msg, targetOrigin) {
        posted.push({ msg, targetOrigin });
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
  };
  const spoofedWindow = { postMessage() {} };
  const clearedTimers = [];
  const embedRuntime = {
    diag: { status: 'ready', frame, lastHeight: null, heightFallbackTimer: 77, overflowed: false },
  };
  const context = {
    window: {
      location: { origin },
      addEventListener(type, fn) {
        if (type === 'message') listener = fn;
      },
    },
    embedRuntime,
    broadcastThemeToEmbeds: () => {},
    applyHostVarsFromPayload: () => {},
    inferThemeFromMessage: () => null,
    syncHostTheme: () => {},
    clearTimeout: (id) => clearedTimers.push(id),
  };
  vm.runInNewContext(
    [
      'const embedRuntime = this.embedRuntime;',
      'const window = this.window;',
      'const clearTimeout = this.clearTimeout;',
      helperMatch[0],
      maxHeightMatch[0],
      clearFallbackMatch[0],
      match[0],
    ].join('\n'),
    context,
  );
  assert.equal(typeof listener, 'function', 'message listener must register');

  const send = (data, source = frame.contentWindow, eventOrigin = origin) =>
    listener({ data, source, origin: eventOrigin });

  send({ type: 'qh-embed-height', target: 'diag', height: 500.4 });
  assert.equal(frame.style.height, '501px', 'height must be ceiled and applied');
  assert.equal(embedRuntime.diag.lastHeight, 501);
  assert.deepEqual(clearedTimers, [77], 'valid height must clear pending fallback timer');
  assert.equal(embedRuntime.diag.heightFallbackTimer, null);
  assert.equal(attrs.get('scrolling'), 'no');
  assert.equal(frame.style.overflow, 'hidden');

  // Spoofed / stale source is ignored even with valid target and height.
  send({ type: 'qh-embed-height', target: 'diag', height: 900 }, spoofedWindow);
  assert.equal(frame.style.height, '501px', 'spoofed event.source must be ignored');
  assert.equal(embedRuntime.diag.lastHeight, 501);

  // Cross-origin messages are rejected when the host has a concrete origin.
  send({ type: 'qh-embed-height', target: 'diag', height: 900 }, frame.contentWindow, 'https://evil.example');
  assert.equal(frame.style.height, '501px', 'cross-origin event.origin must be ignored');
  assert.equal(embedRuntime.diag.lastHeight, 501);

  // Missing event.origin still passes source + same-origin checks, and <2px deltas are ignored.
  send({ type: 'qh-embed-height', target: 'diag', height: 500.2 }, frame.contentWindow, '');
  assert.equal(frame.style.height, '501px');
  assert.equal(embedRuntime.diag.lastHeight, 501);

  // Unknown or missing target is ignored.
  send({ type: 'qh-embed-height', target: 'unknown', height: 900 });
  send({ type: 'qh-embed-height', height: 900 });
  assert.equal(frame.style.height, '501px');

  // Invalid heights are ignored.
  for (const bad of [0, -1, NaN, 'abc', undefined, null, Infinity, -Infinity]) {
    send({ type: 'qh-embed-height', target: 'diag', height: bad });
  }
  assert.equal(frame.style.height, '501px', 'invalid heights must be ignored');
  assert.equal(embedRuntime.diag.lastHeight, 501);

  // Low clamp.
  send({ type: 'qh-embed-height', target: 'diag', height: 10 });
  assert.equal(frame.style.height, '320px');
  assert.equal(embedRuntime.diag.lastHeight, 320);

  // Unclamped 1px delta is deduped; 2px delta updates.
  send({ type: 'qh-embed-height', target: 'diag', height: 800 });
  assert.equal(frame.style.height, '800px');
  assert.equal(embedRuntime.diag.lastHeight, 800);

  send({ type: 'qh-embed-height', target: 'diag', height: 801 });
  assert.equal(frame.style.height, '800px', '1px delta must be deduped');
  assert.equal(embedRuntime.diag.lastHeight, 800);

  send({ type: 'qh-embed-height', target: 'diag', height: 802 });
  assert.equal(frame.style.height, '802px', '2px delta must update');
  assert.equal(embedRuntime.diag.lastHeight, 802);

  // Exact 60000px fits without overflow mode.
  send({ type: 'qh-embed-height', target: 'diag', height: 60000 });
  assert.equal(frame.style.height, '60000px');
  assert.equal(embedRuntime.diag.lastHeight, 60000);
  assert.equal(attrs.get('scrolling'), 'no');
  assert.equal(frame.style.overflow, 'hidden');
  assert.equal(posted.filter((p) => p.msg?.type === 'qh-embed-scroll-mode').length, 0);

  // Above 60000px clamps to cap and enables iframe-internal scrolling.
  send({ type: 'qh-embed-height', target: 'diag', height: 80000 });
  assert.equal(frame.style.height, '60000px');
  assert.equal(embedRuntime.diag.lastHeight, 60000);
  assert.equal(attrs.get('scrolling'), 'auto');
  assert.equal(frame.style.overflow, 'auto');
  let scrollMsgs = posted.filter((p) => p.msg?.type === 'qh-embed-scroll-mode');
  assert.equal(scrollMsgs.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(scrollMsgs[0])), {
    msg: { type: 'qh-embed-scroll-mode', scroll: true },
    targetOrigin: origin,
  });

  // Returning below the cap restores hidden overflow and notifies the iframe once.
  send({ type: 'qh-embed-height', target: 'diag', height: 700 });
  assert.equal(frame.style.height, '700px');
  assert.equal(embedRuntime.diag.lastHeight, 700);
  assert.equal(attrs.get('scrolling'), 'no');
  assert.equal(frame.style.overflow, 'hidden');
  scrollMsgs = posted.filter((p) => p.msg?.type === 'qh-embed-scroll-mode');
  assert.equal(scrollMsgs.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(scrollMsgs[1])), {
    msg: { type: 'qh-embed-scroll-mode', scroll: false },
    targetOrigin: origin,
  });

  // Normal updates do not re-post scroll:false when not previously overflowed.
  send({ type: 'qh-embed-height', target: 'diag', height: 702 });
  assert.equal(frame.style.height, '702px');
  assert.equal(posted.filter((p) => p.msg?.type === 'qh-embed-scroll-mode').length, 2);
});

function createEnsureEmbedMountedHarness({ pageOrigin = 'http://127.0.0.1:4321' } = {}) {
  const { js } = readHubUi();
  const fnMatch = js.match(/async function ensureEmbedMounted\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'ensureEmbedMounted must exist in hub.js');
  const helperMatch = js.match(/const embedTargetOrigin = \(\) =>[\s\S]*?;\n/);
  const clearWatchdogMatch = js.match(/function clearEmbedWatchdog\(target\)\s*\{[\s\S]*?\n  \}/);
  const clearFallbackMatch = js.match(/function clearEmbedHeightFallback\(target\)\s*\{[\s\S]*?\n  \}/);
  const scheduleFallbackMatch = js.match(/function scheduleEmbedHeightFallback\(target\)\s*\{[\s\S]*?\n  \}/);
  const clearRevealMatch = js.match(/function clearEmbedRevealTimer\(target\)\s*\{[\s\S]*?\n  \}/);
  const revealFrameMatch = js.match(/function revealEmbedFrame\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  const refreshEmbedMatch = js.match(/function refreshEmbed\(target\)\s*\{[\s\S]*?\n  \}/);
  const softResetMatch = js.match(/function softResetEmbed\(target\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(
    helperMatch && clearWatchdogMatch && clearFallbackMatch && scheduleFallbackMatch,
    'embed height origin/clamp/fallback helpers must exist in hub.js'
  );
  assert.ok(
    clearRevealMatch && revealFrameMatch && refreshEmbedMatch && softResetMatch,
    'embed reveal, refresh, and soft-reset helpers must exist in hub.js'
  );

  const posted = [];
  const timers = new Map();
  const clearedTimers = [];
  let timerSeq = 1;
  const setTimeoutMock = (fn, delay) => {
    const id = timerSeq++;
    timers.set(id, { fn, delay });
    return id;
  };
  const clearTimeoutMock = (id) => {
    clearedTimers.push(id);
    timers.delete(id);
  };

  const createFrame = () => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const frame = {
      className: '',
      title: '',
      src: '',
      style: {},
      attrs,
      listeners,
      classes,
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      contentWindow: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      contentDocument: {
        body: {},
        location: { href: 'http://127.0.0.1/embed/diag' },
        querySelector: () => null,
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
    };
    return frame;
  };
  const frames = [createFrame()];
  const frame = frames[0];
  const frameListeners = frame.listeners;
  const frameClasses = frame.classes;
  const stageEl = {
    hidden: true,
    innerHTML: 'stale',
    children: [],
    appendChild(node) {
      this.children.push(node);
    },
  };
  const stateEl = { hidden: false, innerHTML: '' };
  const embedRuntime = {
    diag: {
      status: 'idle',
      mountPromise: null,
      frame: null,
      watchdogTimer: null,
      needsReset: false,
      needsSoftReset: false,
      needsRefresh: false,
      revealTimer: null,
      lastHeight: null,
      heightFallbackTimer: null,
      overflowed: false,
    },
  };
  const context = {
    window: { location: { origin: pageOrigin } },
    embedRuntime,
    EMBED_META: { diag: { title: 'Antigravity 原版诊断', pluginName: 'chuanban-diag' } },
    buildEmbedUrl: (target, { shell = false } = {}) => `/embed/${target}${shell ? '/shell' : ''}?entrypoint=global`,
    apiFetch: async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) }),
    setEmbedBadge: () => {},
    renderEmbedMessageCard: () => {},
    handleEmbedCspFallback: () => {
      throw new Error('unexpected CSP fallback');
    },
    broadcastThemeToEmbeds: () => {},
    escapeHtml: (v) => String(v ?? ''),
    document: {
      querySelector: (sel) => {
        if (sel === '[data-embed-state="diag"]') return stateEl;
        if (sel === '[data-embed-stage="diag"]') return stageEl;
        return null;
      },
      createElement: (tag) => {
        assert.equal(tag, 'iframe');
        if (frames.length === 1 && !frames[0].created) {
          frames[0].created = true;
          return frame;
        }
        const nextFrame = createFrame();
        frames.push(nextFrame);
        return nextFrame;
      },
    },
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
  };
  vm.runInNewContext(
    [
      'const embedRuntime = this.embedRuntime;',
      'const window = this.window;',
      'const setTimeout = this.setTimeout;',
      'const clearTimeout = this.clearTimeout;',
      helperMatch[0],
      softResetMatch[0],
      refreshEmbedMatch[0],
      clearFallbackMatch[0],
      clearWatchdogMatch[0],
      scheduleFallbackMatch[0],
      clearRevealMatch[0],
      revealFrameMatch[0],
      fnMatch[0],
      'this.ensureEmbedMounted = ensureEmbedMounted;',
    ].join('\n'),
    context
  );

  return { context, frame, frames, frameListeners, frameClasses, stageEl, stateEl, embedRuntime, posted, timers, clearedTimers };
}

test('ensureEmbedMounted sets scrolling="no", resets lastHeight, and requests height on load and when re-showing ready embeds', async () => {
  const {
    context,
    frame,
    frameListeners,
    stageEl,
    embedRuntime,
    posted,
    timers,
  } = createEnsureEmbedMountedHarness();

  await context.ensureEmbedMounted('diag');
  assert.equal(frame.getAttribute('scrolling'), 'no', 'iframe must disable native inner scrolling');
  assert.equal(frame.getAttribute('loading'), 'eager');
  assert.equal(embedRuntime.diag.frame, frame);
  assert.equal(embedRuntime.diag.lastHeight, null, 'new iframe must reset cached lastHeight');
  assert.equal(stageEl.children[0], frame);
  assert.equal(posted.length, 0, 'height request must wait until the iframe load event reports ready');

  frameListeners.get('load')();
  assert.equal(embedRuntime.diag.status, 'ready');
  assert.equal(posted.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0])), {
    msg: { type: 'qh-embed-height-request' },
    targetOrigin: 'http://127.0.0.1:4321',
  });
  const fallbackTimerId = embedRuntime.diag.heightFallbackTimer;
  assert.ok(fallbackTimerId !== null, 'load must schedule a height fallback timer');
  assert.equal(timers.get(fallbackTimerId)?.delay, 1800, 'fallback timer must be 1800ms');

  // Re-showing an already-ready embed immediately requests a fresh height report.
  await context.ensureEmbedMounted('diag');
  assert.equal(posted.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[1])), {
    msg: { type: 'qh-embed-height-request' },
    targetOrigin: 'http://127.0.0.1:4321',
  });
});

test('ensureEmbedMounted reset: true clears lastHeight and pending fallback timer, skips immediate request, and fallback restores scrollable min(72vh, 680px)', async () => {
  const {
    context,
    frame,
    frameListeners,
    embedRuntime,
    posted,
    timers,
    clearedTimers,
  } = createEnsureEmbedMountedHarness();

  await context.ensureEmbedMounted('diag');
  frameListeners.get('load')();
  assert.equal(embedRuntime.diag.status, 'ready');
  assert.equal(posted.length, 1);
  const firstFallbackId = embedRuntime.diag.heightFallbackTimer;
  assert.ok(firstFallbackId !== null, 'first load must schedule fallback timer');

  // Simulate a prior reported height so reset must explicitly clear it.
  embedRuntime.diag.lastHeight = 912;
  frame.style.height = '912px';
  frame.style.overflow = 'hidden';
  assert.ok(!clearedTimers.includes(firstFallbackId), 'fallback timer should still be pending before reset');

  await context.ensureEmbedMounted('diag', { reset: true });
  assert.equal(embedRuntime.diag.needsReset, false);
  assert.equal(embedRuntime.diag.lastHeight, null, 'reset must clear cached lastHeight before reloading src');
  assert.equal(embedRuntime.diag.heightFallbackTimer, null, 'reset must clear pending fallback timer');
  assert.ok(clearedTimers.includes(firstFallbackId), 'reset must cancel the old fallback timeout');
  assert.equal(posted.length, 1, 'reset must not send an immediate height request; new document load will request');

  // Reloaded document requests height on load and schedules a fresh fallback timer.
  frameListeners.get('load')();
  assert.equal(posted.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[1])), {
    msg: { type: 'qh-embed-height-request' },
    targetOrigin: 'http://127.0.0.1:4321',
  });
  const secondFallbackId = embedRuntime.diag.heightFallbackTimer;
  assert.ok(secondFallbackId !== null && secondFallbackId !== firstFallbackId);
  const fallbackTimer = timers.get(secondFallbackId);
  assert.equal(fallbackTimer.delay, 1800);

  // Preload never reports height: fallback restores full iframe scrollability.
  fallbackTimer.fn();
  assert.equal(embedRuntime.diag.heightFallbackTimer, null);
  assert.equal(frame.getAttribute('scrolling'), 'auto');
  assert.equal(frame.style.overflow, 'auto');
  assert.equal(frame.style.height, 'min(72vh, 680px)');
});

test('ensureEmbedMounted marks fresh/reset iframes is-pending and reveals on load or 1200ms/600ms safety timers', async () => {
  const { context, frameListeners, frameClasses, embedRuntime, stateEl, stageEl, timers } =
    createEnsureEmbedMountedHarness();

  await context.ensureEmbedMounted('diag');
  assert.equal(embedRuntime.diag.status, 'loading');
  assert.equal(frameClasses.has('is-pending'), true, 'fresh iframe must start with is-pending hidden state');
  assert.equal(stageEl.hidden, false, 'loading iframe stage must be visible');
  assert.equal(stateEl.hidden, false, 'loading state card must stay visible until iframe reports ready');
  const firstRevealId = embedRuntime.diag.revealTimer;
  assert.ok(firstRevealId !== null, 'fresh mount must schedule a reveal safety timer');
  assert.equal(timers.get(firstRevealId)?.delay, 1200, 'fresh mount safety reveal timer must be 1200ms');
  timers.get(firstRevealId).fn();
  assert.equal(frameClasses.has('is-pending'), false, '1200ms safety timer must clear is-pending');

  frameListeners.get('load')();
  assert.equal(embedRuntime.diag.status, 'ready');
  assert.equal(stateEl.hidden, true, 'state card must hide once iframe reports ready');
  assert.equal(stageEl.hidden, false, 'ready iframe stage must stay visible');
  assert.equal(frameClasses.has('is-pending'), false, 'load must leave pending class cleared');

  await context.ensureEmbedMounted('diag', { reset: true });
  assert.equal(frameClasses.has('is-pending'), true, 'reset reload must re-add is-pending until load');
  const resetRevealId = embedRuntime.diag.revealTimer;
  assert.ok(resetRevealId && resetRevealId !== firstRevealId, 'reset must schedule a fresh reveal timer');
  assert.equal(timers.get(resetRevealId)?.delay, 600);
  frameListeners.get('load')();
  assert.equal(frameClasses.has('is-pending'), false, 'reloaded iframe load must clear is-pending');
});

test('ensureEmbedMounted refreshes a ready embed when needsRefresh is set and clears the flag', async () => {
  const { context, frameListeners, embedRuntime, posted } = createEnsureEmbedMountedHarness();

  await context.ensureEmbedMounted('diag');
  frameListeners.get('load')();
  assert.equal(embedRuntime.diag.status, 'ready');
  posted.length = 0;

  embedRuntime.diag.needsRefresh = true;
  await context.ensureEmbedMounted('diag');

  assert.equal(embedRuntime.diag.needsRefresh, false, 'needsRefresh must clear after posting refresh');
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { msg: { type: 'qh-embed-refresh' }, targetOrigin: 'http://127.0.0.1:4321' },
    { msg: { type: 'qh-embed-height-request' }, targetOrigin: 'http://127.0.0.1:4321' },
  ]);
});

test('stale reveal timer from a replaced frame never strips is-pending from the newer frame', async () => {
  const { context, frames, embedRuntime, timers } = createEnsureEmbedMountedHarness();

  await context.ensureEmbedMounted('diag');
  const firstFrame = frames[0];
  const staleReveal = timers.get(embedRuntime.diag.revealTimer);
  assert.ok(staleReveal, 'first mount must have a reveal timer');

  await context.ensureEmbedMounted('diag', { force: true });
  const secondFrame = frames[1];
  assert.ok(secondFrame && secondFrame !== firstFrame, 'force remount must replace the iframe instance');
  assert.equal(embedRuntime.diag.frame, secondFrame);
  assert.equal(secondFrame.classes.has('is-pending'), true, 'new frame must start pending');

  staleReveal.fn();
  assert.equal(secondFrame.classes.has('is-pending'), true, 'stale frame-bound reveal must not clear the newer frame');
  const secondRevealId = embedRuntime.diag.revealTimer;
  assert.ok(secondRevealId && timers.has(secondRevealId), 'new frame must keep its own reveal timer intact');
  timers.get(secondRevealId).fn();
  assert.equal(secondFrame.classes.has('is-pending'), false, 'new frame reveal timer must clear is-pending');
});

test('hub.js keeps hosted iframes mounted on subtab switches, soft-resets in place, and reveals qh-embed-height', () => {
  const { js } = readHubUi();

  const subTabBlock =
    js.match(/for \(const \[groupKey, groupEl\] of Object\.entries\(subTabGroups\)\) \{\s*groupEl\?\.addEventListener\('click',[\s\S]*?\n  \}/)?.[0] ||
    '';
  assert.ok(subTabBlock, 'hub.js must wire subTabGroups click handlers');
  assert.equal(subTabBlock.includes('resetEmbed'), false, 'subtab click must not pass resetEmbed to renderNav');
  assert.ok(subTabBlock.includes('softResetEmbed(nextEmbedTarget)'), 'subtab switch must soft-reset the next iframe in place');
  assert.ok(subTabBlock.includes('softResetEmbed(prevEmbedTarget)'), 'subtab switch must soft-reset the previous iframe in place');
  assert.ok(subTabBlock.includes('renderNav()'), 'subtab click must re-render nav instead of remounting embeds');

  const softResetSrc = js.match(/function softResetEmbed\(target\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(softResetSrc, 'hub.js must define softResetEmbed');
  assert.ok(
    softResetSrc.includes("win.postMessage({ type: 'qh-embed-soft-reset' }, embedTargetOrigin())"),
    'softResetEmbed must post qh-embed-soft-reset to ready iframes',
  );

  const resetHubSrc = js.match(/function resetHubToDefaultView\(\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(resetHubSrc, 'hub.js must define resetHubToDefaultView');
  assert.ok(resetHubSrc.includes('embedState.needsSoftReset = true;'), 'hub reset must mark ready embeds for soft reset');
  assert.ok(resetHubSrc.includes('embedState.needsRefresh = true;'), 'hub reset must mark ready embeds for data refresh');
  assert.ok(resetHubSrc.includes('softResetEmbed(target);'), 'hub reset must soft-reset ready embeds in place');
  assert.equal(resetHubSrc.includes('needsReset = true'), false, 'hub reset must not hard-reload embeds');

  const loadHandlerSrc = js.match(/frame\.addEventListener\('load', \(\) => \{[\s\S]*?\n        \}\);/)?.[0] || '';
  assert.ok(loadHandlerSrc.includes('revealEmbedFrame(target)'), 'iframe load must clear is-pending');

  const heightHandlerSrc = js.match(/if \(data\.type === 'qh-embed-height'\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(heightHandlerSrc, 'hub.js must handle qh-embed-height messages');
  assert.ok(heightHandlerSrc.includes('revealEmbedFrame(target)'), 'qh-embed-height must clear is-pending');

  const revealSrc = js.match(/function revealEmbedFrame\([^)]*\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(revealSrc, 'hub.js must define revealEmbedFrame');
  assert.ok(revealSrc.includes("if (expectedFrame && embedState.frame !== expectedFrame) return;"), 'revealEmbedFrame must ignore stale frame timers');
  assert.ok(revealSrc.includes("embedState.frame?.classList?.remove?.('is-pending')"), 'revealEmbedFrame must remove is-pending');
});

test('primary and subtab clicks reset hub scroll, mark left embeds for refresh, and refresh re-clicked embeds', () => {
  const { js } = readHubUi();

  const primaryBlock = js.match(/primaryTabsEl\?\.addEventListener\('click',[\s\S]*?\n  \}\);/)?.[0] || '';
  assert.ok(primaryBlock, 'hub.js must wire primaryTabsEl click handlers');
  assert.ok(primaryBlock.includes('resetHubScrollPositions();'), 'primary tab click must reset parent Hub scroll position');
  assert.ok(primaryBlock.includes('embedRuntime[prevEmbedTarget].needsRefresh = true;'), 'leaving an embed target must mark it for refresh');
  assert.ok(primaryBlock.includes('refreshEmbed(nextEmbedTarget);'), 're-clicking the active primary tab must refresh the active embed');

  const subTabBlock =
    js.match(/for \(const \[groupKey, groupEl\] of Object\.entries\(subTabGroups\)\) \{\s*groupEl\?\.addEventListener\('click',[\s\S]*?\n  \}/)?.[0] ||
    '';
  assert.ok(subTabBlock, 'hub.js must wire subTabGroups click handlers');
  assert.ok(subTabBlock.includes('resetHubScrollPositions();'), 'subtab click must reset parent Hub scroll position');
  assert.ok(subTabBlock.includes('embedRuntime[prevEmbedTarget].needsRefresh = true;'), 'leaving an embed subtab must mark it for refresh');
  assert.ok(subTabBlock.includes('refreshEmbed(nextEmbedTarget);'), 're-clicking the active subtab must refresh the active embed');

  const refreshSrc = js.match(/function refreshEmbed\(target\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(refreshSrc.includes("win.postMessage({ type: 'qh-embed-refresh' }, embedTargetOrigin())"), 'refreshEmbed must post qh-embed-refresh');
  assert.ok(refreshSrc.includes('embedState.needsRefresh = false;'), 'refreshEmbed must clear needsRefresh');
});

test('diagState.lastTierByScope persists across resetDiagViewState and drives anti-bounce header tier badge', () => {
  const { js } = readHubUi();

  assert.ok(js.includes("lastTierByScope: { gpt: '', opc: '' }"), 'diagState must declare lastTierByScope cache');

  const resetFn = js.match(/function resetDiagViewState\(\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(resetFn, 'hub.js must define resetDiagViewState');
  const resetState = {
    searchTimer: null,
    abortController: null,
    fetchSeq: 0,
    loading: true,
    error: 'stale',
    dataByScope: { all: {}, gpt: {}, opc: {} },
    lastTierByScope: { gpt: 'ChatGPT Plus', opc: 'OpenCode Go' },
    rangePreset: '7d',
    sinceSec: 123,
    pinnedWindowKey: 'pin',
    pinnedWindowLabel: 'label',
    pinnedPool: 'gpt',
    platform: 'gpt',
    project: 'proj',
    model: 'model',
    status: 'ok',
    sortBy: 'cost_desc',
    search: 'needle',
    page: 4,
    expandedRowKey: 'row',
    reqCopiedKey: 'req',
  };
  vm.runInNewContext(
    `${resetFn}\nresetDiagViewState();`,
    { diagState: resetState, clearTimeout: () => {}, document: { getElementById: () => null } },
  );
  assert.deepEqual(resetState.lastTierByScope, { gpt: 'ChatGPT Plus', opc: 'OpenCode Go' });

  const renderFn = js.match(/function renderDiagQuotaZone\(data\)\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(renderFn, 'hub.js must define renderDiagQuotaZone');
  let scope = 'gpt';
  const zone = { innerHTML: '' };
  const tierBadge = { textContent: '', hidden: true };
  const elements = {
    'qh-diag-quota-zone': zone,
    'qh-diag-tier-badge': tierBadge,
  };
  const renderState = {
    loading: true,
    pinnedWindowKey: '',
    lastTierByScope: { gpt: 'ChatGPT Plus', opc: 'OpenCode Go' },
  };
  const context = {
    diagState: renderState,
    diagActiveScope: () => scope,
    document: { getElementById: (id) => elements[id] || null },
    escapeHtml: (v) => String(v ?? ''),
    formalizeSourceTooltip: (v) => String(v ?? ''),
    formalizePlatformPoolTitle: (v) => String(v ?? ''),
    platformIconHtml: () => '',
    diagFmtCost: () => '$0.00',
    fmtTok: () => '--',
    fmtCountdownFromSec: () => '--',
  };
  vm.runInNewContext(`${renderFn}\nthis.renderDiagQuotaZone = renderDiagQuotaZone;`, context);

  // While loading without data, non-all scopes reuse their last resolved tier to avoid badge bounce.
  context.renderDiagQuotaZone(null);
  assert.equal(tierBadge.textContent, 'ChatGPT Plus');
  assert.equal(tierBadge.hidden, false);

  // scope === 'all' always clears headerTier even while loading or with card tiers present.
  scope = 'all';
  context.renderDiagQuotaZone(null);
  assert.equal(tierBadge.textContent, '');
  assert.equal(tierBadge.hidden, true);
  context.renderDiagQuotaZone({
    quotaCards: [{ id: 'g1', title: 'Codex', platform: 'codex', poolKey: 'gpt', available: false, tierBadge: 'ChatGPT Plus' }],
  });
  assert.equal(tierBadge.textContent, '');
  assert.equal(tierBadge.hidden, true);

  // Real data overwrites the cache, including hiding the badge when no tier is reported.
  scope = 'gpt';
  context.renderDiagQuotaZone({
    quotaCards: [{ id: 'g1', title: 'Codex', platform: 'codex', poolKey: 'gpt', available: false, tierBadge: '' }],
  });
  assert.equal(renderState.lastTierByScope.gpt, '');
  assert.equal(tierBadge.textContent, '');
  assert.equal(tierBadge.hidden, true);
  context.renderDiagQuotaZone(null);
  assert.equal(tierBadge.textContent, '');
  assert.equal(tierBadge.hidden, true);

  context.renderDiagQuotaZone({
    quotaCards: [{ id: 'g1', title: 'Codex', platform: 'codex', poolKey: 'gpt', available: false, tierBadge: 'ChatGPT Pro' }],
  });
  assert.equal(renderState.lastTierByScope.gpt, 'ChatGPT Pro');
  assert.equal(tierBadge.textContent, 'ChatGPT Pro');
  assert.equal(tierBadge.hidden, false);
});

test('hub.css embed stage/frame use content-driven height flow without rigid 72vh boxes', () => {
  const { css } = readHubUi();
  const stageRule = cssRuleBlock(css, '.qh-embed-stage');
  assertCssDeclarations(
    stageRule,
    [
      ['min-height', '360px'],
      ['overflow', 'visible'],
      ['border', '0'],
      ['border-radius', '0'],
      ['background', 'transparent'],
    ],
    '.qh-embed-stage',
  );
  const frameRule = cssRuleBlock(css, '.qh-embed-frame');
  assertCssDeclarations(
    frameRule,
    [
      ['min-height', '360px'],
      ['overflow', 'hidden'],
      ['width', '100%'],
    ],
    '.qh-embed-frame',
  );
  assert.equal(css.includes('min(72vh, 680px)'), false, 'rigid 72vh/680px embed box must be removed');
  assert.equal(css.includes('min(70vh, 560px)'), false, 'rigid pane 70vh/560px embed box must be removed');
  const paneBlock = css.match(/html\.is-pane\s+\.qh-embed-stage,\s*html\.is-pane\s+\.qh-embed-frame\s*\{([^}]*)\}/);
  assert.ok(paneBlock, 'pane embed rule must exist');
  assert.match(paneBlock[1], /min-height:\s*320px\s*;/);
});

/* ------------------------------------------------------------------ */
/* Slice B: header dedupe, on-demand quota zone, effort naming & USD   */
/* ------------------------------------------------------------------ */

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sampleQuotaRuntimePayload() {
  const nowSec = Math.floor(Date.now() / 1000);
  const iso = (offsetSec) => new Date((nowSec + offsetSec) * 1000).toISOString();
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    gpt: { ok: true, rem5h: 92, rem7d: 88, reset5hAt: iso(3600), reset7dAt: iso(86400) },
    opc: {
      ok: true,
      go: {
        ok: true,
        rolling: { remPct: 95, resetsAt: iso(3600) },
        weekly: { remPct: 90, resetsAt: iso(86400) },
        monthly: { remPct: 85, resetsAt: iso(86400 * 12) },
      },
      zen: {
        ok: true,
        stale: false,
        todaySteps: 12,
        weeklySteps: 120,
        monthlySteps: 480,
        todayTokens: 1_250_000,
        weeklyTokens: 5_200_000,
        monthlyTokens: 20_400_000,
      },
    },
    resetCards: [{ id: 'rc-1', status: 'active', expiresAt: iso(86400) }],
  };
}

function createHubRuntimeEnv({ quotaPayload, initialStorage = {}, diagPayload: diagPayloadOverride, overviewPayload } = {}) {
  const { html, js } = readHubUi();
  const elementsById = new Map();
  const docListeners = new Map();
  const windowListeners = new Map();
  const intervals = [];
  const resizeObservers = [];
  const localStorageMap = new Map(Object.entries(initialStorage));

  function makeEl(id = '', dataset = {}) {
    const attrs = new Map();
    const listeners = new Map();
    const classSet = new Set();
    const el = {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      value: '',
      checked: false,
      title: '',
      dataset: { ...dataset },
      style: {},
      className: '',
      classList: {
        add: (...c) => c.forEach((x) => classSet.add(x)),
        remove: (...c) => c.forEach((x) => classSet.delete(x)),
        toggle: (c, force) =>
          force === undefined
            ? classSet.has(c)
              ? classSet.delete(c)
              : classSet.add(c)
            : force
              ? classSet.add(c)
              : classSet.delete(c),
        contains: (c) => classSet.has(c),
      },
      children: [],
      set innerHTML(v) {
        this._innerHTML = String(v || '');
      },
      get innerHTML() {
        return this._innerHTML;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatch(t, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of [...(listeners.get(t) || [])]) fn(event);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      closest(sel) {
        for (const part of String(sel || '').split(',')) {
          const m = part.trim().match(/^\[data-([a-z-]+)\]$/);
          if (!m) continue;
          const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (Object.prototype.hasOwnProperty.call(el.dataset, key)) return el;
        }
        return null;
      },
      reset() {},
      scrollIntoView() {},
      focus() {},
    };
    return el;
  }

  for (const m of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const el = makeEl(m[1]);
    if (/\shidden(?=[\s>])/.test(m[0])) el.hidden = true;
    elementsById.set(m[1], el);
  }

  const quotaDotEl = makeEl('qh-ta-quota-dot');
  const quotaToggleEl = elementsById.get('qh-ta-quota-toggle');
  if (quotaToggleEl) {
    quotaToggleEl.querySelector = (sel) => (sel === '.ta-quota-pill-dot' ? quotaDotEl : null);
  }

  const panelDiag = makeEl('p-diag', { panel: 'quota:diag-native' });
  const panelTokens = makeEl('p-tokens', { panel: 'tokens:native' });
  const panelReset = makeEl('p-reset', { panel: 'reset:main' });
  const panels = [panelDiag, panelTokens, panelReset];

  const currencyButtons = [
    makeEl('', { diagCur: 'USD' }),
    makeEl('', { diagCur: 'CNY' }),
    makeEl('', { pricingCur: 'USD' }),
    makeEl('', { pricingCur: 'CNY' }),
  ];
  const pricingTabButtons = [
    makeEl('', { pricingTab: 'favorites' }),
    makeEl('', { pricingTab: 'subscriptions' }),
    makeEl('', { pricingTab: 'all' }),
  ];
  const tabButtons = [
    makeEl('', { tab: 'quota' }),
    makeEl('', { tab: 'tokens' }),
    makeEl('', { tab: 'reset' }),
  ];
  const primaryTabsEl = elementsById.get('qh-primary-tabs');
  primaryTabsEl.querySelectorAll = (sel) => (sel === '[data-tab]' ? tabButtons : []);
  const subTabButtons = {
    quota: ['all', 'agy-diag', 'gpt', 'opc'].map((subtab) => makeEl('', { subtab })),
    tokens: ['all', 'agy-token', 'gpt', 'opc'].map((subtab) => makeEl('', { subtab })),
    reset: ['codex', 'antigravity'].map((subtab) => makeEl('', { subtab })),
  };
  for (const [groupKey, btns] of Object.entries(subTabButtons)) {
    elementsById.get(`qh-subtabs-${groupKey}`).querySelectorAll = (sel) =>
      sel === '[data-subtab]' ? btns : [];
  }
  const brandLogoEls = [];
  for (const m of html.matchAll(/<span\b[^>]*\bdata-brand-logo="([^"]+)"[^>]*>/g)) {
    const el = makeEl('', { brandLogo: m[1] });
    brandLogoEls.push(el);
    elementsById.set(`brand-logo-${brandLogoEls.length}`, el);
  }

  const docQuerySelectorAll = (sel) => {
    if (sel === '.qh-panel') return panels;
    if (sel === '[data-diag-cur]') return currencyButtons.filter((b) => b.dataset.diagCur !== undefined);
    if (sel === '[data-pricing-cur]') return currencyButtons.filter((b) => b.dataset.pricingCur !== undefined);
    if (sel === '[data-pricing-tab]') return pricingTabButtons;
    if (sel === '[data-brand-logo]') return brandLogoEls;
    return [];
  };
  const docQuerySelector = (sel) => {
    if (sel === '[data-panel="quota:diag-native"]') return panelDiag;
    if (sel === '[data-panel="tokens:native"]') return panelTokens;
    if (sel === '[data-panel="reset:main"]') return panelReset;
    return null;
  };

  const documentObj = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    activeElement: null,
    visibilityState: 'visible',
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: docQuerySelector,
    querySelectorAll: docQuerySelectorAll,
    createElement: (tag) => makeEl(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const windowObj = {
    location: { search: '', pathname: '/global' },
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: (t, fn) => {
      if (!windowListeners.has(t)) windowListeners.set(t, []);
      windowListeners.get(t).push(fn);
    },
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => localStorageMap.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    scrollTo: () => {},
  };

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      resizeObservers.push(this);
    }
    observe(target) {
      this.targets.push(target);
    }
    unobserve() {}
    disconnect() {}
  }

  const jsonResponse = (obj) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(obj),
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const iso = (offsetSec) => new Date((nowSec + offsetSec) * 1000).toISOString();
  const pricingPayload = {
    ok: true,
    syncedAt: '2026-12-17T02:00:00.000Z',
    fx: { rate: 6.71, mode: 'live', stale: false },
    deepseekStatus: {
      offPeak: true,
      period: 'off_peak',
      reason: 'off_peak_hour',
      holidayName: null,
      nextTransitionAt: '2026-12-17T01:00:00.000Z',
    },
    allModels: [],
    activeModels: [],
    subscriptions: {
      AGY: { id: 'AGY', name: 'Antigravity', subtitle: 'Google AI Pro', models: [] },
      GPT: { id: 'GPT', name: 'Codex', subtitle: 'ChatGPT Plus', models: [] },
      OPC: { id: 'OPC', name: 'OpenCode', subtitle: 'OpenCode Go / Zen', models: [] },
    },
    providers: [],
  };
  const diagPayload = {
    ok: true,
    scope: 'all',
    rangePreset: '1h',
    quotaCards: [
      {
        id: 'agy-gemini',
        platform: 'agy',
        poolKey: 'Gemini',
        title: 'Antigravity · Gemini',
        tierBadge: null,
        available: true,
        weekCalls: 0,
        bars: [
          { label: '5h 限额', remPct: 8, resetSec: nowSec + 3600, level: 'crit', locked: false },
          { label: '周限额', remPct: 64, resetSec: nowSec + 86400, level: 'ok', locked: false },
        ],
      },
    ],
    summary: {
      totalCalls: 0,
      totalCostUsd: 0,
      compactionCalls: 0,
      cacheDropCalls: 0,
      avgCacheRate: null,
      inTok: 0,
      cacheRead: 0,
      outTok: 0,
    },
    facets: { projects: [], models: [] },
    pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 1 },
    items: [],
    fx: { rate: 6.71, mode: 'live', stale: false },
  };
  const tokensPayload = {
    ok: true,
    generatedAt: '2026-12-17T02:00:00.000Z',
    view: {
      kpi: {
        weighted: 15,
        total: 15,
        billable: 15,
        calls: 1,
        inputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 5,
        thinkingTokens: 0,
        cacheHitRate: 0,
        activeDays: 1,
        windowDays: 1,
        peakByMetric: null,
        peakDay: null,
        costUsd: 0.0123,
      },
      daily: [],
      pools: [],
      models: [
        {
          model: 'deepseek-v4.1-flash',
          pool: 'OPC · Zen',
          calls: 1,
          input: 10,
          cacheRead: 0,
          output: 5,
          total: 15,
          billable: 15,
          weighted: 15,
          costUsd: 0.0123,
          rateSummary: {
            in: 0.15,
            cache: 0.003,
            out: 0.6,
            supportsOffPeak: true,
            peakRate: { in: 0.3, cache: 0.006, out: 1.2 },
            offPeakRate: { in: 0.15, cache: 0.003, out: 0.6 },
            longContextThreshold: null,
            longContextRate: null,
            approx: false,
            source: 'models.dev',
          },
        },
      ],
      scenarios: [],
      projects: [],
      topConversations: [],
    },
  };

  const fetchCalls = [];
  const quotaCalls = [];
  const context = {
    window: windowObj,
    document: documentObj,
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Date,
    URLSearchParams,
    AbortController,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval: () => {},
    fetch: async (url) => {
      const s = String(url);
      fetchCalls.push(s);
      if (s.includes('/api/quota')) {
        quotaCalls.push(s);
        const payload = typeof quotaPayload === 'function' ? quotaPayload(s) : quotaPayload || sampleQuotaRuntimePayload();
        return jsonResponse(payload);
      }
      if (s.includes('/api/hub/pricing')) return jsonResponse(pricingPayload);
      if (s.includes('/api/hub/tokens')) return jsonResponse(tokensPayload);
      if (s.includes('/api/hub/diag')) return jsonResponse(diagPayloadOverride || diagPayload);
      if (s.includes('/api/hub/overview') && overviewPayload !== undefined) {
        return jsonResponse(typeof overviewPayload === 'function' ? overviewPayload(s) : overviewPayload);
      }
      if (s.includes('/api/reset-monitor')) return jsonResponse({ ok: true, banner: null, sync: {} });
      return jsonResponse({ ok: true, cards: [], events: [], dismissedEvents: [] });
    },
  };

  vm.runInNewContext(js, context);

  const clickEl = (id) => {
    const el = elementsById.get(id);
    assert.ok(el, `element #${id} should exist`);
    el.dispatch('click');
  };
  const clickDatasetOn = (containerId, dataset) => {
    const btn = documentObj.createElement('button');
    Object.assign(btn.dataset, dataset);
    const container = elementsById.get(containerId);
    assert.ok(container, `container #${containerId} should exist`);
    container.dispatch('click', { target: btn });
  };
  const fireVisibility = (state) => {
    documentObj.visibilityState = state;
    for (const fn of docListeners.get('visibilitychange') || []) fn({});
  };
  const dispatchDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  return {
    context,
    elementsById,
    localStorageMap,
    primaryTabsEl,
    tabButtons,
    quotaDotEl,
    fetchCalls,
    quotaCalls,
    clickEl,
    clickDatasetOn,
    fireVisibility,
    dispatchDoc,
  };
}

test('runtime header contracts: diag 模型单价 only on 三端总览, DeepSeek pill hides on Codex, and Token tab wires zero auto quota requests', async () => {
  const env = createHubRuntimeEnv({ quotaPayload: sampleQuotaRuntimePayload() });
  await waitMs(50);

  const diagDs = env.elementsById.get('qh-diag-ds-pill');
  const diagPricing = env.elementsById.get('qh-diag-pricing-btn');
  assert.equal(diagPricing.hidden, false, '模型单价 visible on 三端总览');
  assert.equal(diagDs.hidden, false, 'DeepSeek status visible on 三端总览');
  assert.equal(env.quotaCalls.length, 0, 'boot must never query /api/quota');

  env.clickDatasetOn('qh-subtabs-quota', { subtab: 'gpt' });
  await waitMs(35);
  assert.equal(diagPricing.hidden, true, '模型单价 hides on Codex diag');
  assert.equal(diagDs.hidden, true, 'DeepSeek status hides on Codex diag');

  env.clickDatasetOn('qh-subtabs-quota', { subtab: 'opc' });
  await waitMs(35);
  assert.equal(diagPricing.hidden, true, '模型单价 hides on OpenCode diag');
  assert.equal(diagDs.hidden, false, 'DeepSeek status stays visible on OpenCode diag');

  env.clickDatasetOn('qh-subtabs-quota', { subtab: 'all' });
  await waitMs(35);
  assert.equal(diagPricing.hidden, false, '模型单价 returns on 三端总览');
  assert.equal(diagDs.hidden, false);

  // Token topbar has no duplicate billing controls.
  for (const gone of ['qh-ta-ds-pill', 'qh-ta-curr-sw', 'qh-ta-fx-pill', 'qh-ta-pricing-btn']) {
    assert.equal(env.elementsById.has(gone), false, `Token tab must not register #${gone}`);
  }

  // Entering Token tab and switching every sub-tab never auto-fetches /api/quota.
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  assert.equal(env.quotaCalls.length, 0, 'opening Token tab must not query /api/quota');
  for (const subtab of ['gpt', 'opc', 'all']) {
    env.clickDatasetOn('qh-subtabs-tokens', { subtab });
    await waitMs(35);
  }
  assert.equal(env.quotaCalls.length, 0, 'switching Token sub-tabs must not query /api/quota');

  const section = env.elementsById.get('qh-ta-quota-section');
  const toggle = env.elementsById.get('qh-ta-quota-toggle');
  assert.equal(section.hidden, false);
  assert.ok(section.innerHTML.includes('class="ta-q-rest-bar"'), 'default collapsed state renders single-line rest bar');
  assert.ok(section.innerHTML.includes('官方实时配额'));
  assert.ok(section.innerHTML.includes('可选按需 · 仅手动点击时查询当前作用域实时配额（默认纯离线零请求）'));
  assert.ok(section.innerHTML.includes('data-ta-quota-action="query"') && section.innerHTML.includes('查询实时配额'));
  assert.ok(section.innerHTML.includes('data-ta-quota-action="dismiss"') && section.innerHTML.includes('隐藏'));
  assert.equal(toggle.getAttribute('data-active'), '0');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(env.quotaDotEl.getAttribute('data-tone'), 'muted');

  // Toggle opens & performs the single manual /api/quota request.
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(45);
  assert.equal(env.quotaCalls.length, 1);
  assert.equal(env.quotaCalls[0], '/api/quota', 'first manual query must not force');
  assert.equal(toggle.getAttribute('data-active'), '1');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(env.quotaDotEl.getAttribute('data-tone'), 'crit', 'all-scope lowest remaining (Antigravity 8%) maps to crit');
  assert.ok(section.innerHTML.includes('class="ta-q-sec-bar"'));
  assert.ok(section.innerHTML.includes('官方实时模型池额度'));
  assert.ok(section.innerHTML.includes('手动快照'));
  assert.ok(section.innerHTML.includes('data-ta-quota-action="refresh"') && section.innerHTML.includes('刷新配额'));
  assert.ok(section.innerHTML.includes('data-ta-quota-action="collapse"') && section.innerHTML.includes('收起'));
  assert.ok(section.innerHTML.includes('class="ta-q-grid"'));
  assert.ok(section.innerHTML.includes('Antigravity · Gemini'), 'all scope includes Antigravity cards');
  assert.ok(section.innerHTML.includes('Codex'), 'all scope includes Codex card');
  assert.ok(section.innerHTML.includes('OpenCode'), 'all scope includes OpenCode cards');
  assert.ok(section.innerHTML.includes('92%') && section.innerHTML.includes('88%'));
  assert.ok(section.innerHTML.includes('今日 Step') && section.innerHTML.includes('今日 Token'));

  // Switching scope re-renders from cached snapshot with zero new requests.
  env.clickDatasetOn('qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(35);
  assert.equal(env.quotaCalls.length, 1);
  assert.equal(env.quotaDotEl.getAttribute('data-tone'), 'ok', 'Codex-only lowest remaining (88%) maps to ok');
  assert.ok(section.innerHTML.includes('Codex · 5h') || section.innerHTML.includes('Codex'));
  assert.ok(section.innerHTML.includes('Codex') && section.innerHTML.includes('92%') && section.innerHTML.includes('88%'));
  assert.equal(section.innerHTML.includes('OpenCode'), false, 'Codex scope hides OpenCode cards');
  assert.equal(section.innerHTML.includes('Antigravity · Gemini'), false, 'Codex scope hides Antigravity cards');
  assert.ok(section.innerHTML.includes('张重置卡'), 'Codex card renders reset card chip');

  env.clickDatasetOn('qh-subtabs-tokens', { subtab: 'opc' });
  await waitMs(35);
  assert.equal(env.quotaCalls.length, 1);
  assert.ok(section.innerHTML.includes('OpenCode') && section.innerHTML.includes('Go') && section.innerHTML.includes('Zen'));
  assert.ok(section.innerHTML.includes('85%') && section.innerHTML.includes('90%') && section.innerHTML.includes('95%'));
  assert.equal(section.innerHTML.includes('Codex'), false, 'OpenCode scope hides Codex card');
  assert.equal(section.innerHTML.includes('Antigravity · Gemini'), false, 'OpenCode scope hides Antigravity cards');

  // Collapse -> snapshot rest bar; topbar toggle re-opens from cache without refetch.
  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'collapse' });
  assert.equal(toggle.getAttribute('data-active'), '0');
  assert.ok(section.innerHTML.includes('class="ta-q-rest-bar"'));
  assert.ok(section.innerHTML.includes('Codex') === false && section.innerHTML.includes('OpenCode Go'), 'collapsed snapshot reflects current OpenCode scope');
  assert.ok(section.innerHTML.includes('手动快照'));
  assert.ok(section.innerHTML.includes('data-ta-quota-action="expand"') && section.innerHTML.includes('展开详情'));

  env.clickEl('qh-ta-quota-toggle');
  await waitMs(20);
  assert.equal(env.quotaCalls.length, 1, 're-opening from cached snapshot must not refetch');
  assert.equal(toggle.getAttribute('data-active'), '1');
  assert.ok(section.innerHTML.includes('class="ta-q-grid"'));

  // Forced refresh hits ?force=1.
  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'refresh' });
  await waitMs(45);
  assert.equal(env.quotaCalls.length, 2);
  assert.ok(env.quotaCalls[1].includes('/api/quota?force=1'), `refresh must force: ${env.quotaCalls[1]}`);

  // Re-entry reset collapses zone but preserves user dismissal preference & cached data (no auto fetch).
  env.fireVisibility('hidden');
  env.fireVisibility('visible');
  await waitMs(70);
  assert.equal(env.quotaCalls.length, 2, 'hub reset must not auto-query /api/quota');
  assert.equal(toggle.getAttribute('data-active'), '0');
  assert.ok(section.innerHTML.includes('class="ta-q-rest-bar"'));
  assert.ok(section.innerHTML.includes('展开详情'), 'cached snapshot remains available after reset');

  // Dismiss persists and hides the quota zone entirely.
  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'dismiss' });
  assert.equal(env.localStorageMap.get('qh.taQuotaBarDismissed'), '1');
  assert.equal(section.hidden, true);
  assert.equal(section.innerHTML, '');
  assert.equal(toggle.getAttribute('data-active'), '0');
});

test('Token analytics money and hover pricing stay in USD even when diagnostics is switched to CNY', async () => {
  const env = createHubRuntimeEnv({
    quotaPayload: sampleQuotaRuntimePayload(),
    initialStorage: { 'qh-diag-currency-v1': 'CNY' },
  });
  await waitMs(50);

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);

  const kpiHtml = env.elementsById.get('qh-ta-kpi-grid').innerHTML;
  assert.ok(kpiHtml.includes('≈ $0.01'), `Token KPI cost pill must stay USD: ${kpiHtml}`);
  assert.equal(kpiHtml.includes('¥'), false, 'Token KPI must never render CNY');

  const modelHover = env.context.document.createElement('div');
  modelHover.dataset.tipKind = 'ta-model';
  modelHover.dataset.filterModel = 'deepseek-v4.1-flash';
  env.dispatchDoc('mouseover', { target: modelHover, clientX: 300, clientY: 200 });
  const tipEl = env.elementsById.get('qh-cursor-tip');
  assert.equal(tipEl.hidden, false, 'model hover shows the unified #qh-cursor-tip');
  assert.ok(tipEl.innerHTML.includes('官方 API 单价（每 1M Token · USD）'), `tip source must say USD: ${tipEl.innerHTML}`);
  assert.ok(tipEl.innerHTML.includes('闲时 $0.15/$0.003/$0.60 · 忙时 2×'), `tip rate summary must stay USD: ${tipEl.innerHTML}`);
  assert.equal(tipEl.innerHTML.includes('¥'), false, 'Token model hover tip must never render CNY');
  assert.equal(tipEl.innerHTML.includes('随币种切换'), false, 'Token tooltip copy must not mention currency switching');
  env.dispatchDoc('mouseout', { target: modelHover, relatedTarget: null });
  assert.equal(tipEl.hidden, true);

  // Diagnostics & pricing drawer still honor the shared CNY preference.
  env.clickEl('qh-diag-pricing-btn');
  await waitMs(25);
  assert.equal(env.elementsById.get('qh-pricing-unit').textContent, '每百万 Token（CNY）');
});

test('Token analytics topbar CSS locks three-column centering, folds on narrow screens, and styles the quota zone with themed tokens', () => {
  const { html, css, js } = readHubUi();
  const controlsRule = cssRuleBlock(css, '.ta-controls-row');
  assertCssDeclarations(
    controlsRule,
    [
      ['display', 'grid'],
      ['grid-template-columns', '1fr auto 1fr'],
      ['align-items', 'center'],
      ['gap', '8px'],
    ],
    '.ta-controls-row',
  );
  assertCssDeclarations(cssRuleBlock(css, '.ta-controls-row > #qh-ta-range-group'), [['justify-self', 'start']], 'range group');
  assertCssDeclarations(cssRuleBlock(css, '.ta-controls-row > #qh-ta-metric-group'), [['justify-self', 'center']], 'metric group');
  assertCssDeclarations(cssRuleBlock(css, '.ta-controls-row > #qh-ta-tier-group'), [['justify-self', 'end']], 'tier group');
  const narrowMatch = css.match(/@media\s*\(max-width:\s*820px\)\s*\{[\s\S]*?\.ta-controls-row\s*\{([^}]*)\}/);
  assert.ok(narrowMatch, '820px narrow-screen .ta-controls-row fallback must exist');
  for (const decl of [
    /display:\s*flex\s*;/,
    /flex-wrap:\s*wrap\s*;/,
    /align-items:\s*center\s*;/,
    /justify-content:\s*space-between\s*;/,
  ]) {
    assert.match(narrowMatch[1], decl, 'narrow .ta-controls-row must fall back to wrapping flex row');
  }

  const pillRule = cssRuleBlock(css, '.ta-quota-pill-btn');
  assertCssDeclarations(
    pillRule,
    [
      ['height', '26px'],
      ['padding', '0 9px'],
      ['border-radius', '999px'],
      ['border', '1px solid var(--ta-border)'],
      ['background', 'var(--ta-card)'],
      ['color', 'var(--ta-fg)'],
      ['font-size', '11.5px'],
      ['font-weight', '500'],
      ['gap', '5px'],
    ],
    '.ta-quota-pill-btn',
  );
  assert.match(css, /\.ta-quota-pill-btn\[data-active='1'\]\s*\{[^}]*\}/, 'active quota pill style must exist');
  const dotRule = cssRuleBlock(css, '.ta-quota-pill-dot');
  assertCssDeclarations(dotRule, [['width', '6px'], ['height', '6px']], '.ta-quota-pill-dot');
  for (const tone of ['ok', 'warn', 'crit', 'muted']) {
    assert.match(css, new RegExp(`\\.ta-quota-pill-dot\\[data-tone='${tone}'\\]`), `dot tone ${tone} must be styled`);
  }
  for (const selector of ['.ta-quota-zone', '.ta-q-rest-bar', '.ta-q-sec-bar', '.ta-q-grid', '.ta-q-card', '.ta-q-bar-row', '.ta-q-bar-track', '.ta-q-bar-fill', '.ta-q-note']) {
    assert.ok(css.includes(selector), `hub.css must style ${selector}`);
  }
  for (const gone of ['id="qh-ta-ds-pill"', 'id="qh-ta-curr-sw"', 'id="qh-ta-fx-pill"', 'id="qh-ta-pricing-btn"']) {
    assert.equal(html.includes(gone), false, `index.html must not contain ${gone}`);
  }
  for (const dead of ['qh-ta-ds-pill', 'qh-ta-curr-sw', 'qh-ta-fx-pill', 'qh-ta-pricing-btn', 'data-ta-cur']) {
    assert.equal(js.includes(dead), false, `hub.js must remove dead Token control reference ${dead}`);
  }
  assert.equal(/\btitle="/.test(html), false, 'index.html must never use native title tooltips');
  assert.equal(js.includes('title="'), false, 'hub.js must never emit native title tooltip attributes');
});

/* ------------------------------------------------------------------ */
/* Slice B1: 11 frontend review regression fixes                       */
/* ------------------------------------------------------------------ */

function hubJsonResponse(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(obj),
  };
}

function sampleAgyOverviewPayload() {
  const nowSec = Math.floor(Date.now() / 1000);
  const iso = (offsetSec) => new Date((nowSec + offsetSec) * 1000).toISOString();
  const win = (remPct, offsetSec, windowMs, windowSec) => ({
    available: true,
    remPct,
    resetAt: iso(offsetSec),
    windowMs,
    windowSec,
  });
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    platforms: {
      agy: {
        available: true,
        stale: false,
        bankedResetsCount: 2,
        pools: {
          gemini: {
            windows: {
              '5h': win(45, 3600, 18_000_000, 18000),
              '7d': win(72, 86400, 604_800_000, 604800),
            },
          },
          claude: {
            windows: {
              '5h': win(30, 3600, 18_000_000, 18000),
              '7d': win(64, 86400, 604_800_000, 604800),
            },
          },
        },
      },
    },
  };
}

function extractCssBlock(css, startIndex) {
  const open = css.indexOf('{', startIndex);
  assert.ok(open >= 0, 'CSS block must have an opening brace');
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return { open, close: i, text: css.slice(startIndex, i + 1) };
      }
    }
  }
  throw new Error('unbalanced CSS block');
}

test('#3 三端总览 quota refresh concurrently requests /api/hub/overview for Antigravity cards while single-platform refresh stays /api/quota only', async () => {
  const emptyDiagPayload = {
    ok: true,
    scope: 'all',
    rangePreset: '1h',
    quotaCards: [],
    summary: {
      totalCalls: 0,
      totalCostUsd: 0,
      compactionCalls: 0,
      cacheDropCalls: 0,
      avgCacheRate: null,
      inTok: 0,
      cacheRead: 0,
      outTok: 0,
    },
    facets: { projects: [], models: [] },
    pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 1 },
    items: [],
    fx: { rate: 6.71, mode: 'live', stale: false },
  };
  const env = createHubRuntimeEnv({
    quotaPayload: sampleQuotaRuntimePayload(),
    diagPayload: emptyDiagPayload,
    overviewPayload: sampleAgyOverviewPayload(),
  });
  await waitMs(50);

  let resolveQuota;
  const deferredQuota = new Promise((resolve) => {
    resolveQuota = resolve;
  });
  let quotaRequestCount = 0;
  const originalFetch = env.context.fetch;
  env.context.fetch = async (url, options) => {
    const s = String(url);
    if (s.includes('/api/quota')) {
      env.fetchCalls.push(s);
      env.quotaCalls.push(s);
      quotaRequestCount += 1;
      if (quotaRequestCount === 1) return deferredQuota;
      return hubJsonResponse(sampleQuotaRuntimePayload());
    }
    return originalFetch(url, options);
  };

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  assert.equal(env.quotaCalls.length, 0, 'entering Token tab must not query /api/quota');

  env.clickEl('qh-ta-quota-toggle');
  await waitMs(10);
  const overviewCalls = () => env.fetchCalls.filter((u) => u.includes('/api/hub/overview'));
  assert.equal(env.quotaCalls.length, 1, 'toggle must request /api/quota');
  assert.equal(env.quotaCalls[0], '/api/quota');
  assert.equal(overviewCalls().length, 1, '三端总览 must request /api/hub/overview while /api/quota is still pending');
  assert.equal(overviewCalls()[0], '/api/hub/overview');

  const section = env.elementsById.get('qh-ta-quota-section');
  resolveQuota(hubJsonResponse(sampleQuotaRuntimePayload()));
  await waitMs(35);
  assert.equal(env.quotaCalls.length, 1);
  assert.ok(section.innerHTML.includes('Antigravity · Gemini'), 'overview must render Antigravity Gemini card');
  assert.ok(section.innerHTML.includes('Antigravity · Claude'), 'overview must render Antigravity Claude card');
  assert.ok(section.innerHTML.includes('72%'), 'Gemini card must use overview 7d value');
  assert.ok(section.innerHTML.includes('64%'), 'Claude card must use overview 7d value');
  assert.ok(section.innerHTML.includes('储备重置 2 次'), 'overview banked resets count must render');

  const quotaCallsBeforeGpt = env.quotaCalls.length;
  const overviewBeforeGpt = overviewCalls().length;
  env.clickDatasetOn('qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(35);
  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'refresh' });
  await waitMs(35);
  assert.equal(env.quotaCalls.length, quotaCallsBeforeGpt + 1, 'gpt refresh must send one /api/quota request');
  assert.ok(
    env.quotaCalls[env.quotaCalls.length - 1].includes('/api/quota?force=1'),
    `gpt refresh must force quota: ${env.quotaCalls[env.quotaCalls.length - 1]}`,
  );
  assert.equal(overviewCalls().length, overviewBeforeGpt, 'single-platform refresh must not request /api/hub/overview');
});

test('#4 server fetchedAt is preserved and stale Zen is marked cached in both rest bar and expanded card', async () => {
  const historicalMs = Date.now() - 26 * 3600 * 1000;
  const base = sampleQuotaRuntimePayload();
  const payload = {
    ...base,
    fetchedAt: new Date(historicalMs).toISOString(),
    opc: {
      ...base.opc,
      zen: { ...base.opc.zen, ok: true, stale: true },
    },
  };
  const env = createHubRuntimeEnv({ quotaPayload: payload });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);

  const clockOf = (ms) => {
    const g = new Date(ms + 8 * 3600 * 1000);
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(g.getUTCHours())}:${pad(g.getUTCMinutes())}`;
  };
  const expectedClock = clockOf(historicalMs);
  const nowClock = clockOf(Date.now());
  assert.notEqual(expectedClock, nowClock, 'fixture historical clock must differ from current clock');

  const section = env.elementsById.get('qh-ta-quota-section');
  const openHtml = section.innerHTML;
  assert.ok(openHtml.includes(`手动快照 ${expectedClock}`), `expanded meta must show server fetchedAt ${expectedClock}`);
  assert.ok(openHtml.includes('ta-q-badge-stale'), 'stale card must render cached badge');
  assert.ok(openHtml.includes('Zen 缓存（已陈旧）'), 'stale Zen must be labeled cached');
  assert.equal(openHtml.includes('Zen CLI 在线'), false, 'stale Zen must not be labeled online');

  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'collapse' });
  const restHtml = section.innerHTML;
  assert.ok(restHtml.includes(`（${expectedClock} 手动快照）`), 'collapsed snapshot must keep server fetchedAt clock');
  assert.equal(restHtml.includes(`（${nowClock} 手动快照）`), false, 'collapsed snapshot must not fabricate current time');
  const restSub = restHtml.match(/<span class="ta-q-rest-sub">([\s\S]*?)<\/span>/)?.[1] || '';
  assert.ok(restSub.includes('OpenCode Zen 缓存'), 'collapsed snapshot must label stale Zen as cached');
  assert.equal(restSub.includes('OpenCode Zen 在线'), false, 'collapsed snapshot must not call stale Zen online');
});

test('#9 failed refresh keeps the last successful cards and prepends a .ta-q-note.is-error banner', async () => {
  let quotaAttempt = 0;
  const env = createHubRuntimeEnv({
    quotaPayload: () => {
      quotaAttempt += 1;
      if (quotaAttempt === 1) return sampleQuotaRuntimePayload();
      return { ok: false, error: 'upstream_500' };
    },
  });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);
  const section = env.elementsById.get('qh-ta-quota-section');
  assert.ok(section.innerHTML.includes('class="ta-q-card'), 'initial successful load renders cards');

  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'refresh' });
  await waitMs(35);
  const html = section.innerHTML;
  assert.ok(html.includes('class="ta-q-note is-error"'), 'failed refresh must render error note');
  assert.ok(html.includes('upstream_500'), 'failed refresh must show error reason');
  assert.ok(html.includes('上次成功快照'), 'failed refresh must explain retained snapshot');
  assert.ok(html.includes('class="ta-q-card'), 'failed refresh must retain last successful cards');
  assert.ok(html.includes('class="ta-q-grid"'), 'retained cards must stay inside the grid');
  assert.ok(html.includes('92%'), 'retained card data must stay visible');
});

test('#10 Codex reset-card badge counts only active non-expired cards', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const iso = (offsetSec) => new Date((nowSec + offsetSec) * 1000).toISOString();
  const payload = {
    ...sampleQuotaRuntimePayload(),
    resetCards: [
      { id: 'valid', status: 'active', expiresAt: iso(86400) },
      { id: 'expired-flag', status: 'active', expired: true, expiresAt: iso(86400) },
      { id: 'expired-at', status: 'active', expiresAt: iso(-3600) },
    ],
  };
  const env = createHubRuntimeEnv({ quotaPayload: payload });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickDatasetOn('qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(35);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);
  const html = env.elementsById.get('qh-ta-quota-section').innerHTML;
  assert.ok(html.includes('1 张重置卡'), 'only one active unexpired reset card may count');
  assert.equal(html.includes('2 张重置卡'), false, 'expired flag must be excluded');
  assert.equal(html.includes('3 张重置卡'), false, 'past expiresAt must be excluded');
});

test('#11 unavailable Go quota shows disconnected hint and never claims 满额未计时', async () => {
  const base = sampleQuotaRuntimePayload();
  const payload = {
    ...base,
    opc: {
      ...base.opc,
      go: { ok: false, error: 'no_api_key' },
    },
  };
  const env = createHubRuntimeEnv({ quotaPayload: payload });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickDatasetOn('qh-subtabs-tokens', { subtab: 'opc' });
  await waitMs(35);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);
  const html = env.elementsById.get('qh-ta-quota-section').innerHTML;
  assert.ok(html.includes('暂未连接（no_api_key）'), 'Go card must show disconnected reason');
  assert.equal(html.includes('满额未计时'), false, 'unconnected/missing window must not be labeled 满额未计时');
});

test('#12 .ta-q-grid uses auto-fit minmax(260px, 1fr) and the 820px override comes after the base rule', () => {
  const { css } = readHubUi();
  const baseMatch = /(?:^|\n)\.ta-q-grid\s*\{([^}]*)\}/.exec(css);
  assert.ok(baseMatch, 'base .ta-q-grid rule must exist');
  assert.match(baseMatch[1], /display:\s*grid\s*;/);
  assert.match(
    baseMatch[1],
    /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(260px,\s*1fr\)\)\s*;/,
    'base .ta-q-grid must use auto-fit minmax(260px, 1fr)',
  );
  const baseIndex = baseMatch.index + baseMatch[0].indexOf('.ta-q-grid');

  let mediaMatch = null;
  for (const m of css.matchAll(/@media\s*\(max-width:\s*820px\)\s*\{/g)) {
    const block = extractCssBlock(css, m.index);
    if (block.text.includes('.ta-q-grid')) {
      mediaMatch = { index: m.index, block };
      break;
    }
  }
  assert.ok(mediaMatch, '820px .ta-q-grid media override must exist');
  assert.ok(mediaMatch.index > baseIndex, '820px media override must appear after the base .ta-q-grid rule');
  const mediaGrid = /\.ta-q-grid\s*\{([^}]*)\}/.exec(mediaMatch.block.text);
  assert.ok(mediaGrid, '820px media block must contain .ta-q-grid');
  assert.match(mediaGrid[1], /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*;/);
  const mediaGridIndex = mediaMatch.block.text.indexOf(mediaGrid[0]) + mediaMatch.index;
  assert.ok(mediaGridIndex > baseIndex, 'responsive .ta-q-grid rule must be declared after base rule');
  const tail = css.slice(mediaMatch.block.close + 1);
  assert.equal(
    /(?:^|\n)\.ta-q-grid\s*\{/.test(tail),
    false,
    'no later top-level .ta-q-grid rule may clobber the 820px override',
  );
});

test('#13 expanded cards render pace marker/forecast and pool card click toggles active pool linkage', async () => {
  const env = createHubRuntimeEnv({ quotaPayload: sampleQuotaRuntimePayload() });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);
  const section = env.elementsById.get('qh-ta-quota-section');
  const html = section.innerHTML;
  assert.ok(html.includes('class="ta-q-marker"'), 'expanded bars must render cycle marker');
  assert.ok(html.includes('class="ta-q-forecast"'), 'expanded bars must render pace forecast');
  assert.ok(
    html.includes('data-pace="ok"') || html.includes('data-pace="warn"') || html.includes('data-pace="crit"'),
    'forecast must carry a pace tier',
  );
  assert.ok(html.includes('data-ta-quota-pool="GPT"'), 'Codex card must expose pool key');
  assert.ok(html.includes('data-ta-quota-pool="OPC · Go"'), 'OpenCode Go card must expose pool key');
  assert.ok(html.includes('data-ta-quota-pool="OPC · Zen"'), 'OpenCode Zen card must expose pool key');
  assert.equal(html.includes('is-pool-active'), false);

  env.clickDatasetOn('qh-ta-quota-section', { taQuotaPool: 'GPT' });
  await waitMs(45);
  const activeHtml = section.innerHTML;
  assert.ok(
    activeHtml.includes('class="ta-q-card is-pool-active" data-platform="gpt" data-ta-quota-pool="GPT"'),
    'clicking GPT pool card must mark it active',
  );
  const filters = env.elementsById.get('qh-ta-active-filters');
  assert.ok(filters.innerHTML.includes('配额池：Codex'), 'pool click must create linked filter chip');

  env.clickDatasetOn('qh-ta-quota-section', { taQuotaPool: 'GPT' });
  await waitMs(45);
  assert.equal(section.innerHTML.includes('is-pool-active'), false, 'clicking active pool card again must clear linkage');
});

test('#14 collapsed .ta-q-rest-bar summarizes only each pool main window with single-line ellipsis CSS', async () => {
  const env = createHubRuntimeEnv({
    quotaPayload: sampleQuotaRuntimePayload(),
    overviewPayload: sampleAgyOverviewPayload(),
  });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);
  const section = env.elementsById.get('qh-ta-quota-section');
  assert.ok(section.innerHTML.includes('Antigravity · Claude'), 'overview cards loaded before collapse');

  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'collapse' });
  const restHtml = section.innerHTML;
  assert.equal((restHtml.match(/class="ta-q-rest-bar"/g) || []).length, 1, 'collapsed view renders a single rest bar');
  const sub = restHtml.match(/<span class="ta-q-rest-sub">([\s\S]*?)<\/span>/)?.[1] || '';
  assert.ok(sub.includes('Gemini 周 72%'), `Gemini main window summary missing: ${sub}`);
  assert.ok(sub.includes('Claude 周 64%'), `Claude main window summary missing: ${sub}`);
  assert.ok(sub.includes('Codex 周 88%'), `Codex main window summary missing: ${sub}`);
  assert.ok(sub.includes('OpenCode Go 周 90%'), `OpenCode Go main window summary missing: ${sub}`);
  assert.ok(sub.includes('OpenCode Zen 在线'), `OpenCode Zen status summary missing: ${sub}`);
  assert.equal(sub.includes('5h'), false, 'collapsed summary must not list 5h windows');
  assert.equal(sub.includes('月'), false, 'collapsed summary must not list monthly windows');
  assert.equal(sub.includes('今日'), false, 'collapsed summary must not dump Zen step/token metrics');
  assert.equal(sub.split(' · ').length, 5, `expected one main-window segment per pool: ${sub}`);

  const { css } = readHubUi();
  assertCssDeclarations(
    cssRuleBlock(css, '.ta-q-rest-bar'),
    [['display', 'flex'], ['flex-wrap', 'nowrap']],
    '.ta-q-rest-bar',
  );
  assertCssDeclarations(
    cssRuleBlock(css, '.ta-q-rest-sub'),
    [['white-space', 'nowrap'], ['overflow', 'hidden'], ['text-overflow', 'ellipsis']],
    '.ta-q-rest-sub',
  );
});

test('#15 collapsing then re-expanding while the first quota query is pending does not send a second /api/quota', async () => {
  const env = createHubRuntimeEnv({ quotaPayload: sampleQuotaRuntimePayload() });
  await waitMs(50);
  let resolveQuota;
  const deferred = new Promise((resolve) => {
    resolveQuota = resolve;
  });
  let quotaCallsSeen = 0;
  const originalFetch = env.context.fetch;
  env.context.fetch = async (url, options) => {
    const s = String(url);
    if (s.includes('/api/quota')) {
      env.fetchCalls.push(s);
      env.quotaCalls.push(s);
      quotaCallsSeen += 1;
      return deferred;
    }
    return originalFetch(url, options);
  };

  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(10);
  assert.equal(env.quotaCalls.length, 1, 'first open must start one /api/quota query');
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(5);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(10);
  assert.equal(env.quotaCalls.length, 1, 're-expanding while pending must not issue a second /api/quota');
  assert.equal(quotaCallsSeen, 1);

  resolveQuota(hubJsonResponse(sampleQuotaRuntimePayload()));
  await waitMs(35);
  const section = env.elementsById.get('qh-ta-quota-section');
  const toggle = env.elementsById.get('qh-ta-quota-toggle');
  assert.equal(env.quotaCalls.length, 1);
  assert.equal(toggle.getAttribute('data-active'), '1');
  assert.ok(section.innerHTML.includes('class="ta-q-grid"'), 'resolved pending query renders cards');
  assert.ok(section.innerHTML.includes('Codex'));
});

test('#16 10.4% remaining rounds to 10 and maps to crit consistently in topbar dot and card bar', async () => {
  const base = sampleQuotaRuntimePayload();
  const payload = {
    ...base,
    gpt: { ...base.gpt, rem5h: 10.4, rem7d: 66 },
  };
  const env = createHubRuntimeEnv({ quotaPayload: payload });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  env.clickDatasetOn('qh-subtabs-tokens', { subtab: 'gpt' });
  await waitMs(35);
  env.clickEl('qh-ta-quota-toggle');
  await waitMs(35);
  assert.equal(
    env.quotaDotEl.getAttribute('data-tone'),
    'crit',
    '10.4% rounds to 10 and maps to crit in topbar dot',
  );
  const html = env.elementsById.get('qh-ta-quota-section').innerHTML;
  assert.ok(
    html.includes('<strong class="ta-q-bar-pct" data-tone="crit">10%</strong>'),
    'card bar percentage must render 10% with crit tone',
  );
  assert.ok(
    html.includes('<div class="ta-q-bar-fill" data-tone="crit" style="width:10%"></div>'),
    'card progress fill must render 10% with crit tone',
  );
  assert.equal(
    /data-tone="(?:warn|ok)">10%<\/strong>/.test(html),
    false,
    '10.4% must not be downgraded to warn/ok by floor-based rounding',
  );
});

test('#17 dismiss persists qh.taQuotaBarDismissed=1 and topbar toggle re-open clears it back to 0', async () => {
  const env = createHubRuntimeEnv({ quotaPayload: sampleQuotaRuntimePayload() });
  await waitMs(50);
  env.primaryTabsEl.dispatch('click', { target: env.tabButtons.find((b) => b.dataset.tab === 'tokens') });
  await waitMs(45);
  const section = env.elementsById.get('qh-ta-quota-section');
  const toggle = env.elementsById.get('qh-ta-quota-toggle');
  assert.equal(section.hidden, false);

  env.clickDatasetOn('qh-ta-quota-section', { taQuotaAction: 'dismiss' });
  assert.equal(env.localStorageMap.get('qh.taQuotaBarDismissed'), '1', 'dismiss must persist flag=1');
  assert.equal(section.hidden, true, 'dismissed zone must hide');
  assert.equal(section.innerHTML, '');
  assert.equal(toggle.getAttribute('data-active'), '0');

  env.clickEl('qh-ta-quota-toggle');
  assert.equal(
    env.localStorageMap.get('qh.taQuotaBarDismissed'),
    '0',
    're-opening from topbar toggle must clear persisted dismissal to 0',
  );
  assert.equal(section.hidden, false);
  assert.equal(toggle.getAttribute('data-active'), '1');
  await waitMs(35);
  assert.equal(env.quotaCalls.length, 1);
  assert.ok(section.innerHTML.includes('class="ta-q-grid"'));
});
