import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EMBED_TARGETS = {
  diag: {
    id: 'diag',
    pluginName: 'chuanban-diag',
    displayName: 'Antigravity 原版诊断',
    relativeEntry: ['sidecars', 'diag_server', 'server.mjs'],
    nodeFlags: ['--disable-warning=ExperimentalWarning'],
    staticAssets: ['/app.css', '/app.js', '/diag-logic.js', '/logo.svg'],
    apiRoutes: [
      ['/api/health', ['GET']],
      ['/api/update', ['GET', 'POST']],
      ['/api/update/check', ['POST']],
      ['/api/update/upgrade', ['POST']],
      ['/api/theme', ['GET', 'POST']],
      ['/api/fx', ['GET']],
      ['/api/fx/refresh', ['POST']],
      ['/api/config', ['POST']],
      ['/api/quota', ['GET', 'POST']],
      ['/api/query', ['GET', 'POST']],
    ],
  },
  token: {
    id: 'token',
    pluginName: 'chuanban-token-analytics',
    displayName: 'Antigravity 原版统计',
    relativeEntry: ['sidecars', 'token_analytics', 'main.mjs'],
    nodeFlags: [],
    staticAssets: ['/styles.css', '/app.js'],
    apiRoutes: [
      ['/api/health', ['GET']],
      ['/api/analytics', ['GET']],
      ['/api/quota', ['GET']],
    ],
  },
};

const HOST_THEME_VAR_KEYS = [
  '--background',
  '--foreground',
  '--card',
  '--card-border',
  '--border',
  '--muted',
  '--muted-foreground',
  '--secondary',
  '--secondary-foreground',
  '--primary',
  '--primary-foreground',
  '--accent',
  '--accent-foreground',
  '--error',
  '--warning',
  '--success',
  '--sidebar',
  '--sidebar-foreground',
  '--content',
  '--font-sans',
  '--vscode-font-family',
  '--editor-font-family',
];

const SIDECAR_HOST_ENV_KEYS = [
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
];

const DEFAULT_START_TIMEOUT_MS = 8000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 15000;

/**
 * Escape HTML special characters for safe fallback markup rendering.
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Rewrite hosted Chuanban HTML so /preload.js and root-relative static assets
 * resolve inside the isolated `/embed/<targetId>/` namespace without modifying
 * any file in the external plugin directory.
 *
 * @param {string} html
 * @param {string} targetId
 * @param {{ shellMode?: boolean }} [options]
 * @returns {string}
 */
export function rewriteHostedHtml(html, targetId, { shellMode = false } = {}) {
  if (!EMBED_TARGETS[targetId]) {
    throw new Error(`Unknown embed target: ${targetId}`);
  }

  let output = String(html || '');
  const preloadSrc = `/embed/${targetId}/preload.js`;
  const preloadTagRegex = /<script\b[^>]*\bsrc\s*=\s*["']\/preload\.js(?:\?[^"']*)?["'][^>]*>\s*<\/script>/i;

  if (preloadTagRegex.test(output)) {
    output = output.replace(preloadTagRegex, `<script src="${preloadSrc}"></script>`);
  } else if (/<head\b[^>]*>/i.test(output)) {
    output = output.replace(/<head\b[^>]*>/i, (match) => `${match}<script src="${preloadSrc}"></script>`);
  } else {
    output = `<script src="${preloadSrc}"></script>${output}`;
  }

  output = output.replace(
    /\b(href|src)\s*=\s*(["'])\/(?!\/|embed\/|api\/|preload\.js)([^"']*)\2/gi,
    (_full, attr, quote, rest) => `${attr}=${quote}/embed/${targetId}/${rest}${quote}`
  );

  if (shellMode) {
    const shellMeta = '<meta name="qh-embed-shell" content="1" />';
    if (/<head\b[^>]*>/i.test(output)) {
      output = output.replace(/<head\b[^>]*>/i, (match) => `${match}${shellMeta}`);
    } else {
      output = `${shellMeta}${output}`;
    }
  }

  return output;
}

/**
 * Build the thin browser `preload.js` injected into hosted Chuanban pages to:
 * 1) rewrite `/api/...` calls to `/api/embed/<targetId>/...` (with parent `window.sidecar.fetch`
 *    delegation + `/api/embed/proxy` forward-compatible fallback),
 * 2) synchronize host Antigravity theme variables and polarity, and
 * 3) render a top bar in same-page shell fallback mode.
 *
 * @param {string} targetId
 * @returns {string}
 */
export function buildEmbedPreloadScript(targetId) {
  if (!EMBED_TARGETS[targetId]) {
    throw new Error(`Unknown embed target: ${targetId}`);
  }

  const targetMeta = EMBED_TARGETS[targetId];
  const configJson = JSON.stringify({
    targetId,
    displayName: targetMeta.displayName,
    themeVarKeys: HOST_THEME_VAR_KEYS,
  });

  return `(function () {
  'use strict';

  var CFG = ${configJson};
  var TARGET_ID = CFG.targetId;
  var API_PREFIX = '/api/embed/' + TARGET_ID;
  var THEME_KEYS = CFG.themeVarKeys;
  var DEFAULT_TAB = TARGET_ID === 'token' ? 'tokens' : 'quota';
  var DEFAULT_SUB = TARGET_ID === 'token' ? 'agy-token' : 'agy-diag';

  function getSearchString() {
    if (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) {
      var s = window.__ANTIGRAVITY_SIDECAR_SEARCH__;
      return s.charAt(0) === '?' ? s : '?' + s;
    }
    return window.location && typeof window.location.search === 'string' ? window.location.search : '';
  }

  var searchParams = new URLSearchParams(getSearchString());
  var injectedConfig =
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
      ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
      : null;

  var token =
    (injectedConfig && typeof injectedConfig.token === 'string' ? injectedConfig.token : null) ||
    searchParams.get('token') ||
    '';

  function getParentSafe() {
    try {
      if (window.parent && window.parent !== window) {
        return window.parent;
      }
    } catch {}
    return null;
  }

  function getParentSidecar() {
    var parentWin = getParentSafe();
    if (!parentWin) return null;
    try {
      return parentWin.sidecar || null;
    } catch {
      return null;
    }
  }

  function rewriteApiUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return { url: rawUrl, originalApiPath: null };
    var trimmed = rawUrl.trim();
    if (trimmed.indexOf('/api/') !== 0) {
      return { url: rawUrl, originalApiPath: null };
    }
    if (trimmed.indexOf('/api/embed/') === 0) {
      return { url: rawUrl, originalApiPath: null };
    }
    var rest = trimmed.slice(4); // keep leading '/' after '/api'
    return {
      url: API_PREFIX + rest,
      originalApiPath: trimmed,
    };
  }

  var existingSidecar =
    typeof window.sidecar === 'object' && window.sidecar !== null ? window.sidecar : null;

  var nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : fetch;

  async function rawTransportFetch(url, options) {
    var parentSidecar = getParentSidecar();
    if (parentSidecar && typeof parentSidecar.fetch === 'function') {
      return parentSidecar.fetch(url, options);
    }
    if (existingSidecar && typeof existingSidecar.fetch === 'function') {
      return existingSidecar.fetch(url, options);
    }
    var headers = new Headers((options && options.headers) || {});
    if (token && !headers.has('X-Sidecar-Token') && !headers.has('x-sidecar-token')) {
      headers.set('X-Sidecar-Token', token);
    }
    return nativeFetch(url, Object.assign({}, options || {}, { headers: headers }));
  }

  async function bridgedFetch(rawUrl, options) {
    var opts = options ? Object.assign({}, options) : {};
    var mapped = rewriteApiUrl(rawUrl);
    var res = await rawTransportFetch(mapped.url, opts);

    if (mapped.originalApiPath && res && res.status === 404 && typeof res.clone === 'function') {
      try {
        var text = await res.clone().text();
        if (text === 'Not found' || text.indexOf('"not_found"') !== -1) {
          var fallbackUrl =
            '/api/embed/proxy?target=' +
            encodeURIComponent(TARGET_ID) +
            '&path=' +
            encodeURIComponent(mapped.originalApiPath);
          return rawTransportFetch(fallbackUrl, opts);
        }
      } catch {}
    }

    return res;
  }

  window.fetch = function (input, init) {
    var rawUrl = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
    if (rawUrl && rawUrl.indexOf('/api/') === 0 && rawUrl.indexOf('/api/embed/') !== 0) {
      return bridgedFetch(rawUrl, init);
    }
    return nativeFetch(input, init);
  };

  function applyThemeVars(vars) {
    if (!vars || typeof vars !== 'object') return;
    var docEl = document.documentElement;
    if (!docEl || !docEl.style || typeof docEl.style.setProperty !== 'function') return;
    for (var i = 0; i < THEME_KEYS.length; i += 1) {
      var key = THEME_KEYS[i];
      if (typeof vars[key] === 'string' && vars[key].trim()) {
        docEl.style.setProperty(key, vars[key].trim());
      }
    }
  }

  function applyThemeMode(mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    var docEl = document.documentElement;
    if (!docEl) return;
    if (docEl.dataset) docEl.dataset.theme = mode;
    if (docEl.style) docEl.style.colorScheme = mode;
  }

  function inferThemeMode(payload) {
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.isDark === 'boolean') return payload.isDark ? 'dark' : 'light';
    var fields = [payload.themeType, payload.mode, payload.colorScheme, payload.theme];
    for (var i = 0; i < fields.length; i += 1) {
      var val = String(fields[i] || '').trim().toLowerCase();
      if (!val) continue;
      if (val.indexOf('dark') !== -1 || val.indexOf('night') !== -1) return 'dark';
      if (val.indexOf('light') !== -1 || val.indexOf('day') !== -1) return 'light';
    }
    return null;
  }

  function syncFromParentDocument() {
    var parentWin = getParentSafe();
    if (!parentWin) return;
    try {
      var parentRoot = parentWin.document && parentWin.document.documentElement;
      if (!parentRoot) return;
      var computed =
        typeof parentWin.getComputedStyle === 'function' ? parentWin.getComputedStyle(parentRoot) : null;
      var vars = {};
      for (var i = 0; i < THEME_KEYS.length; i += 1) {
        var key = THEME_KEYS[i];
        var inlineVal =
          parentRoot.style && typeof parentRoot.style.getPropertyValue === 'function'
            ? parentRoot.style.getPropertyValue(key)
            : '';
        var val = String(inlineVal || (computed ? computed.getPropertyValue(key) : '') || '').trim();
        if (val) vars[key] = val;
      }
      applyThemeVars(vars);
      var parentTheme = parentRoot.dataset && parentRoot.dataset.theme;
      if (parentTheme === 'dark' || parentTheme === 'light') {
        applyThemeMode(parentTheme);
      }
    } catch {}
  }

  syncFromParentDocument();

  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object') return;
    var body = data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (
      data.type === 'theme-change' ||
      data.type === 'ag-sidecar-theme' ||
      data.type === 'qh-theme-sync'
    ) {
      if (body.cssVariables && typeof body.cssVariables === 'object') {
        applyThemeVars(body.cssVariables);
      }
      if (body.vars && typeof body.vars === 'object') {
        applyThemeVars(body.vars);
      }
      var mode = inferThemeMode(body) || inferThemeMode(data);
      if (mode) applyThemeMode(mode);
    }
  });

  function notifyParentReady() {
    var parentWin = getParentSafe();
    if (!parentWin || typeof parentWin.postMessage !== 'function') return;
    try {
      parentWin.postMessage({ type: 'ag-sidecar-theme-request' }, '*');
      parentWin.postMessage({ type: 'qh-embed-ready', target: TARGET_ID }, '*');
    } catch {}
  }

  notifyParentReady();

  var parentSidecar = getParentSidecar();
  var conversationId =
    (injectedConfig && typeof injectedConfig.conversationId === 'string' ? injectedConfig.conversationId : null) ||
    searchParams.get('conversationId') ||
    (parentSidecar && parentSidecar.conversationId) ||
    '';

  var activeSidecar = parentSidecar || existingSidecar;
  window.sidecar = {
    conversationId: conversationId,
    fetch: bridgedFetch,
    onTheme: activeSidecar && typeof activeSidecar.onTheme === 'function'
      ? activeSidecar.onTheme.bind(activeSidecar)
      : undefined,
    async getWorkspaceUris() {
      var ps = getParentSidecar() || existingSidecar;
      if (ps && typeof ps.getWorkspaceUris === 'function') {
        return ps.getWorkspaceUris();
      }
      return [];
    },
    onWorkspaceChange(listener) {
      var ps = getParentSidecar() || existingSidecar;
      if (ps && typeof ps.onWorkspaceChange === 'function') {
        return ps.onWorkspaceChange(listener);
      }
      return function () {};
    },
    onContextChange(listener) {
      var ps = getParentSidecar() || existingSidecar;
      if (ps && typeof ps.onContextChange === 'function') {
        return ps.onContextChange(listener);
      }
      return function () {};
    },
    ui: (activeSidecar && activeSidecar.ui) || {},
    agent: (activeSidecar && activeSidecar.agent) || {},
  };

  function isShellMode() {
    if (searchParams.get('shell') === '1') return true;
    try {
      return Boolean(document.querySelector && document.querySelector('meta[name="qh-embed-shell"][content="1"]'));
    } catch {
      return false;
    }
  }

  function buildShellHref(basePath, extraParams) {
    var params = new URLSearchParams();
    var entrypoint = searchParams.get('entrypoint') === 'pane' ? 'pane' : 'global';
    if (extraParams) {
      var keys = Object.keys(extraParams);
      for (var i = 0; i < keys.length; i += 1) {
        if (extraParams[keys[i]]) params.set(keys[i], extraParams[keys[i]]);
      }
    }
    if (token) params.set('token', token);
    if (basePath.indexOf('/embed/') === 0) {
      params.set('entrypoint', entrypoint);
    }
    var qs = params.toString();
    return qs ? basePath + '?' + qs : basePath;
  }

  function mountShellFallbackBar() {
    if (!isShellMode() || !document.body || document.getElementById('qh-shell-fallback-bar')) return;
    var entrypoint = searchParams.get('entrypoint') === 'pane' ? 'pane' : 'global';
    var bar = document.createElement('div');
    bar.id = 'qh-shell-fallback-bar';
    bar.style.cssText = [
      'position:sticky',
      'top:0',
      'z-index:9999',
      'display:flex',
      'flex-wrap:wrap',
      'align-items:center',
      'justify-content:space-between',
      'gap:8px',
      'padding:8px 14px',
      'background:var(--card, #ffffff)',
      'color:var(--foreground, #161a17)',
      'border-bottom:1px solid var(--border, rgba(128,128,128,0.28))',
      'font-family:var(--font-sans, system-ui, sans-serif)',
      'font-size:12px',
    ].join(';');

    var left = document.createElement('div');
    left.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';

    var backLink = document.createElement('a');
    backLink.href = buildShellHref('/' + entrypoint, { tab: DEFAULT_TAB });
    backLink.textContent = '← 返回额度中枢';
    backLink.style.cssText = [
      'text-decoration:none',
      'padding:4px 10px',
      'border-radius:6px',
      'font-weight:600',
      'background:var(--primary, #256847)',
      'color:var(--primary-foreground, #ffffff)',
    ].join(';');

    var label = document.createElement('span');
    label.textContent = '同页降级视图 · ' + CFG.displayName;
    label.style.cssText = 'opacity:0.85;';

    left.appendChild(backLink);
    left.appendChild(label);

    var right = document.createElement('div');
    right.style.cssText = 'display:flex;align-items:center;gap:6px;';
    var otherTarget = TARGET_ID === 'diag' ? 'token' : 'diag';
    var otherLabel = TARGET_ID === 'diag' ? '切换 Antigravity 原版统计' : '切换 Antigravity 原版诊断';
    var switchLink = document.createElement('a');
    switchLink.href = buildShellHref('/embed/' + otherTarget + '/shell');
    switchLink.textContent = otherLabel;
    switchLink.style.cssText = [
      'text-decoration:none',
      'padding:4px 9px',
      'border-radius:6px',
      'border:1px solid var(--border, rgba(128,128,128,0.3))',
      'color:var(--foreground, inherit)',
    ].join(';');
    right.appendChild(switchLink);

    bar.appendChild(left);
    bar.appendChild(right);
    document.body.insertBefore(bar, document.body.firstChild);
  }

  function resolveDiagSourceTip(rawText) {
    var text = String(rawText || '').trim();
    if (!text) return '';
    var low = text.toLowerCase();
    if (low === 'cdp') return '实时配额来源：Antigravity 调试协议（CDP）实时读取';
    if (low === 'agy cli' || low === 'agy-cli') return '实时配额来源：本机 agy usage 命令行（免 CDP 模式）';
    if (low === 'cache') return '实时配额来源：本地配额缓存';
    return '实时配额来源：' + text;
  }

  function mountDiagSourceChipTooltip() {
    if (TARGET_ID !== 'diag' || typeof document === 'undefined') return;
    try {
      if (
        typeof document.getElementById === 'function' &&
        typeof document.createElement === 'function' &&
        !document.getElementById('qh-diag-tip-style')
      ) {
        var styleParent = document.head || document.documentElement;
        if (styleParent && typeof styleParent.appendChild === 'function') {
          var styleEl = document.createElement('style');
          styleEl.id = 'qh-diag-tip-style';
          styleEl.textContent = [
            '.qh-diag-tip { position: relative; cursor: help; }',
            '.qh-diag-tip::after {',
            '  content: attr(data-tip);',
            '  position: absolute;',
            '  left: 0;',
            '  top: calc(100% + 6px);',
            '  z-index: 40;',
            '  width: max-content;',
            '  max-width: min(380px, calc(100vw - 130px));',
            '  padding: 6px 9px;',
            '  border-radius: 7px;',
            '  background: var(--diag-card, var(--card, #ffffff));',
            '  color: var(--diag-fg, var(--foreground, #161a17));',
            '  border: 1px solid var(--diag-border, var(--border, rgba(115, 125, 118, 0.22)));',
            '  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.14);',
            '  font-size: 11px;',
            '  font-weight: 450;',
            '  line-height: 1.45;',
            '  white-space: normal;',
            '  pointer-events: none;',
            '  opacity: 0;',
            '  transform: translateY(-2px);',
            '  transition: opacity 120ms ease, transform 120ms ease;',
            '}',
            ".qh-diag-tip[data-tip='']::after { display: none; }",
            '.qh-diag-tip:hover::after,',
            '.qh-diag-tip:focus-visible::after { opacity: 1; transform: translateY(0); }',
          ].join('\\n');
          styleParent.appendChild(styleEl);
        }
      }

      var decorateDiagSourceChips = function () {
        if (typeof document.querySelectorAll !== 'function') return;
        var chips = document.querySelectorAll('.diag-source-chip');
        if (!chips || !chips.length) return;
        for (var i = 0; i < chips.length; i += 1) {
          var el = chips[i];
          if (!el || typeof el.setAttribute !== 'function') continue;
          var tip = resolveDiagSourceTip(el.textContent);
          if (!tip) continue;
          var hasClass = Boolean(el.classList && typeof el.classList.contains === 'function' && el.classList.contains('qh-diag-tip'));
          var curTip = typeof el.getAttribute === 'function' ? el.getAttribute('data-tip') : null;
          if (!hasClass && el.classList && typeof el.classList.add === 'function') {
            el.classList.add('qh-diag-tip');
          }
          if (curTip !== tip) {
            el.setAttribute('tabindex', '0');
            el.setAttribute('data-tip', tip);
            el.setAttribute('aria-label', tip);
          }
        }
      };

      decorateDiagSourceChips();

      if (typeof MutationObserver === 'function' && document.body && !window.__qhDiagTipObserver) {
        var obs = new MutationObserver(function () {
          decorateDiagSourceChips();
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        window.__qhDiagTipObserver = obs;
      }
    } catch {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      syncFromParentDocument();
      notifyParentReady();
      mountShellFallbackBar();
      mountDiagSourceChipTooltip();
    });
  } else {
    mountShellFallbackBar();
    mountDiagSourceChipTooltip();
  }
})();
`;
}

/**
 * Create a structured unavailable payload for graceful degradation when a hosted
 * Chuanban plugin is missing, disabled, or failed to start.
 *
 * @param {string} targetId
 * @param {string} reason
 * @param {string} message
 * @param {boolean} [retryable]
 * @param {number | null} [retryAfterMs]
 */
function buildUnavailablePayload(targetId, reason, message, retryable = true, retryAfterMs = null) {
  const meta = EMBED_TARGETS[targetId] || {
    id: targetId,
    pluginName: targetId,
    displayName: targetId,
  };
  return {
    ok: false,
    available: false,
    target: meta.id,
    pluginName: meta.pluginName,
    displayName: meta.displayName,
    reason,
    message,
    retryable: Boolean(retryable),
    ...(retryAfterMs !== null ? { retryAfterMs } : {}),
  };
}

/**
 * Render an inline HTML fallback page for `/embed/<targetId>` when the upstream
 * plugin is missing or crashed so iframe/shell views degrade cleanly.
 *
 * @param {ReturnType<typeof buildUnavailablePayload>} payload
 * @returns {string}
 */
function renderUnavailableHtml(payload) {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(payload.displayName)}不可用</title>
    <style>
      body {
        margin: 0;
        padding: 20px;
        font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
        background: var(--background, #f6f7f5);
        color: var(--foreground, #161a17);
      }
      .qh-unavail {
        max-width: 560px;
        margin: 12px auto;
        padding: 16px 18px;
        border-radius: 10px;
        background: var(--card, #ffffff);
        border: 1px solid var(--border, rgba(128, 128, 128, 0.25));
      }
      .qh-unavail h2 { margin: 0 0 6px; font-size: 15px; }
      .qh-unavail p { margin: 4px 0; font-size: 13px; color: var(--muted-foreground, #616963); }
      .qh-unavail code { font-size: 12px; }
    </style>
  </head>
  <body>
    <div class="qh-unavail" data-unavailable-target="${escapeHtml(payload.target)}" data-reason="${escapeHtml(payload.reason)}">
      <h2>${escapeHtml(payload.displayName)}暂不可用</h2>
      <p>${escapeHtml(payload.message)}</p>
      <p>插件标识：<code>${escapeHtml(payload.pluginName)}</code> · 状态码：<code>${escapeHtml(payload.reason)}</code></p>
    </div>
  </body>
</html>`;
}

/**
 * Manage lazy standalone spawning, proxying, exponential backoff, and graceful
 * process cleanup for external Chuanban plugins without altering plugin files.
 *
 * @param {{
 *   pluginsDir?: string,
 *   embedBackends?: Record<string, unknown>,
 *   fetchImpl?: typeof fetch,
 *   nowFn?: () => number,
 *   startTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   backoffBaseMs?: number,
 *   backoffMaxMs?: number
 * }} [options]
 */
export function createEmbedManager(options = {}) {
  const pluginsDir =
    options.pluginsDir ||
    process.env.EXT_QUOTA_PLUGINS_DIR ||
    path.join(os.homedir(), '.gemini', 'config', 'plugins');
  const embedBackends =
    options.embedBackends && typeof options.embedBackends === 'object' ? options.embedBackends : {};
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const startTimeoutMs =
    Number.isFinite(options.startTimeoutMs) && options.startTimeoutMs > 0
      ? options.startTimeoutMs
      : DEFAULT_START_TIMEOUT_MS;
  const requestTimeoutMs =
    Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;
  const backoffBaseMs =
    Number.isFinite(options.backoffBaseMs) && options.backoffBaseMs >= 0
      ? options.backoffBaseMs
      : DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs =
    Number.isFinite(options.backoffMaxMs) && options.backoffMaxMs >= 0
      ? options.backoffMaxMs
      : DEFAULT_BACKOFF_MAX_MS;

  let closed = false;

  /** @type {Record<string, {
   *   child: import('node:child_process').ChildProcess | null,
   *   baseUrl: string | null,
   *   inflightStart: Promise<any> | null,
   *   failCount: number,
   *   nextRetryAt: number,
   *   lastError: ReturnType<typeof buildUnavailablePayload> | null,
   *   startedCount: number
   * }>} */
  const states = {};
  for (const id of Object.keys(EMBED_TARGETS)) {
    states[id] = {
      child: null,
      baseUrl: null,
      inflightStart: null,
      failCount: 0,
      nextRetryAt: 0,
      lastError: null,
      startedCount: 0,
    };
  }

  function resolveBackendSpec(targetId) {
    const meta = EMBED_TARGETS[targetId];
    if (!meta) return null;

    if (Object.prototype.hasOwnProperty.call(embedBackends, targetId)) {
      const override = embedBackends[targetId];
      if (override === null || override === false) {
        return {
          mode: 'unavailable',
          payload: buildUnavailablePayload(
            targetId,
            'plugin_not_installed',
            `未检测到 ${meta.pluginName} 插件（已禁用或未安装）。`,
            false
          ),
        };
      }
      if (typeof override === 'object') {
        if (override.available === false) {
          return {
            mode: 'unavailable',
            payload: buildUnavailablePayload(
              targetId,
              String(override.reason || 'plugin_unavailable'),
              String(override.message || `${meta.displayName}当前不可用。`),
              override.retryable !== false
            ),
          };
        }
        if (typeof override.baseUrl === 'string' && override.baseUrl.trim()) {
          return { mode: 'external', baseUrl: override.baseUrl.trim().replace(/\/+$/, '') };
        }
        if (typeof override.getBaseUrl === 'function') {
          return { mode: 'external-fn', getBaseUrl: override.getBaseUrl };
        }
        if (typeof override.scriptPath === 'string' && override.scriptPath.trim()) {
          return {
            mode: 'spawn',
            scriptPath: override.scriptPath.trim(),
            args: Array.isArray(override.args) ? override.args : [],
            env: override.env && typeof override.env === 'object' ? override.env : {},
          };
        }
      }
    }

    const scriptPath = path.join(pluginsDir, meta.pluginName, ...meta.relativeEntry);
    if (!fs.existsSync(scriptPath)) {
      return {
        mode: 'unavailable',
        payload: buildUnavailablePayload(
          targetId,
          'plugin_not_installed',
          `未检测到外部插件 ${meta.pluginName}，请确认已安装且目录完整。`,
          false
        ),
      };
    }

    return {
      mode: 'spawn',
      scriptPath,
      args: [...meta.nodeFlags, scriptPath, '--standalone', '--port', '0'],
      env: {},
    };
  }

  function syncKillAll() {
    for (const state of Object.values(states)) {
      if (state.child && state.child.exitCode === null && !state.child.killed) {
        try {
          state.child.kill('SIGTERM');
        } catch {}
      }
    }
  }

  process.on('exit', syncKillAll);

  async function terminateChild(child) {
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {}
        done();
      }, 1500);
      if (typeof killTimer.unref === 'function') killTimer.unref();

      child.once('exit', () => {
        clearTimeout(killTimer);
        done();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        done();
      }
    });
  }

  function spawnTargetProcess(targetId, spec) {
    const meta = EMBED_TARGETS[targetId];
    const state = states[targetId];

    const childEnv = { ...process.env, ...spec.env, NODE_USE_ENV_PROXY: '1' };
    for (const key of SIDECAR_HOST_ENV_KEYS) {
      delete childEnv[key];
    }

    const spawnArgs =
      spec.args && spec.args.length > 0
        ? spec.args
        : [...meta.nodeFlags, spec.scriptPath, '--standalone', '--port', '0'];

    return new Promise((resolve) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const child = spawn(process.execPath, spawnArgs, {
        cwd: path.dirname(spec.scriptPath),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      // Register immediately so close() during startup still terminates this child.
      state.child = child;

      const finishFail = (reason, message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (state.child === child) {
          state.child = null;
          state.baseUrl = null;
        }
        state.failCount += 1;
        const waitMs =
          backoffBaseMs > 0
            ? Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.max(0, state.failCount - 1))
            : 0;
        state.nextRetryAt = Number(nowFn()) + waitMs;
        const payload = buildUnavailablePayload(targetId, reason, message, true, waitMs);
        state.lastError = payload;
        if (child.exitCode === null && !child.killed) {
          try {
            child.kill('SIGTERM');
          } catch {}
        }
        resolve(payload);
      };

      const finishOk = (baseUrl) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (closed) {
          state.child = null;
          state.baseUrl = null;
          void terminateChild(child);
          resolve(buildUnavailablePayload(targetId, 'manager_closed', '托管代理已关闭。', false));
          return;
        }
        state.child = child;
        state.baseUrl = baseUrl;
        state.failCount = 0;
        state.nextRetryAt = 0;
        state.lastError = null;
        state.startedCount += 1;
        resolve({ ok: true, baseUrl, pid: child.pid });
      };

      const timer = setTimeout(() => {
        finishFail(
          'start_timeout',
          `${meta.displayName}启动超时（${startTimeoutMs}ms），请检查插件状态后重试。`
        );
      }, startTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      child.stdout?.on('data', (chunk) => {
        if (settled) {
          stdoutBuf = '';
          return;
        }
        stdoutBuf += chunk.toString('utf8');
        const match = stdoutBuf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) {
          stdoutBuf = '';
          finishOk(`http://127.0.0.1:${match[1]}`);
          return;
        }
        if (stdoutBuf.length > 4096) {
          stdoutBuf = stdoutBuf.slice(-4096);
        }
      });

      child.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 4096) {
          stderrBuf = stderrBuf.slice(-4096);
        }
      });

      child.on('error', (err) => {
        finishFail('spawn_error', `${meta.displayName}启动失败：${err?.message || 'spawn error'}`);
      });

      child.on('exit', (code, signal) => {
        if (!settled) {
          finishFail(
            'process_exited',
            `${meta.displayName}独立进程提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）。`
          );
          return;
        }
        if (state.child === child) {
          state.child = null;
          state.baseUrl = null;
          state.lastError = buildUnavailablePayload(
            targetId,
            'process_crashed',
            `${meta.displayName}进程已退出，下次请求将自动重启。`,
            true
          );
        }
      });
    });
  }

  /**
   * Lazily resolve or start the standalone backend for a target.
   *
   * @param {string} targetId
   */
  async function ensureTarget(targetId) {
    const meta = EMBED_TARGETS[targetId];
    if (!meta) {
      return buildUnavailablePayload(targetId, 'unknown_target', `未知托管目标：${targetId}`, false);
    }
    if (closed) {
      return buildUnavailablePayload(targetId, 'manager_closed', '托管代理已关闭。', false);
    }

    const spec = resolveBackendSpec(targetId);
    if (!spec) {
      return buildUnavailablePayload(targetId, 'unknown_target', `未知托管目标：${targetId}`, false);
    }
    if (spec.mode === 'unavailable') {
      return spec.payload;
    }
    if (spec.mode === 'external') {
      return { ok: true, baseUrl: spec.baseUrl };
    }
    if (spec.mode === 'external-fn') {
      try {
        const resolved = await spec.getBaseUrl();
        if (typeof resolved === 'string' && resolved.trim()) {
          return { ok: true, baseUrl: resolved.trim().replace(/\/+$/, '') };
        }
      } catch (err) {
        return buildUnavailablePayload(
          targetId,
          'backend_error',
          err?.message || `${meta.displayName}后端不可用`,
          true
        );
      }
      return buildUnavailablePayload(targetId, 'backend_unavailable', `${meta.displayName}后端未就绪`, true);
    }

    const state = states[targetId];
    if (state.child && state.child.exitCode === null && state.baseUrl) {
      return { ok: true, baseUrl: state.baseUrl };
    }
    if (state.inflightStart) {
      return state.inflightStart;
    }

    const now = Number(nowFn());
    if (state.nextRetryAt > now && state.lastError) {
      return {
        ...state.lastError,
        retryAfterMs: state.nextRetryAt - now,
      };
    }

    const job = spawnTargetProcess(targetId, spec).finally(() => {
      if (state.inflightStart === job) {
        state.inflightStart = null;
      }
    });
    state.inflightStart = job;
    return job;
  }

  function invalidateIfDead(targetId, state, expectedChild = null) {
    if (expectedChild && state.child !== expectedChild) {
      return;
    }
    if (state.child && state.child.exitCode === null) {
      try {
        state.child.kill('SIGTERM');
      } catch {}
    }
    state.child = null;
    state.baseUrl = null;
  }

  /**
   * Perform an upstream fetch against a target, retrying once if a spawned child
   * died mid-flight.
   *
   * @param {string} targetId
   * @param {string} upstreamPath
   * @param {{ method?: string, headers?: Record<string, string>, body?: string | Buffer }} [reqOptions]
   */
  async function fetchUpstream(targetId, upstreamPath, reqOptions = {}) {
    const meta = EMBED_TARGETS[targetId];
    const state = states[targetId];
    const spec = resolveBackendSpec(targetId);

    const method = String(reqOptions.method || 'GET').toUpperCase();
    const isIdempotent = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const target = await ensureTarget(targetId);
      if (!target.ok) {
        return { ok: false, payload: target };
      }

      const headers = { ...(reqOptions.headers || {}) };
      delete headers.origin;
      delete headers.Origin;
      delete headers['sec-fetch-site'];
      delete headers['Sec-Fetch-Site'];
      delete headers.host;
      delete headers.Host;

      const usedChild = state.child;
      try {
        const res = await fetchImpl(`${target.baseUrl}${upstreamPath}`, {
          method,
          headers,
          body: reqOptions.body,
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        const arrayBuf = await res.arrayBuffer();
        const body = Buffer.from(arrayBuf);
        const contentType = res.headers?.get?.('content-type') || 'application/octet-stream';
        return { ok: true, status: res.status, contentType, body };
      } catch (err) {
        const childExited = usedChild !== null && usedChild.exitCode !== null;
        const errMsg = String(err?.message || '');
        const isTimeout =
          err?.name === 'TimeoutError' ||
          err?.name === 'AbortError' ||
          /timeout|timed out|aborted/i.test(errMsg);
        if (!(isTimeout && !childExited) && attempt === 0 && spec?.mode === 'spawn' && (isIdempotent || childExited)) {
          invalidateIfDead(targetId, state, usedChild);
          continue;
        }
        return {
          ok: false,
          payload: buildUnavailablePayload(
            targetId,
            'upstream_unreachable',
            `${meta.displayName}请求失败：${err?.message || 'upstream unreachable'}`,
            true
          ),
        };
      }
    }

    return {
      ok: false,
      payload: buildUnavailablePayload(targetId, 'upstream_unreachable', `${meta.displayName}请求失败`, true),
    };
  }

  /**
   * Non-spawning status snapshot for `/api/embed/status`.
   */
  function getStatus() {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [id, meta] of Object.entries(EMBED_TARGETS)) {
      const spec = resolveBackendSpec(id);
      const state = states[id];
      const installed = spec !== null && spec.mode !== 'unavailable';
      const running =
        spec?.mode === 'external' ||
        Boolean(state.child && state.child.exitCode === null && state.baseUrl);
      out[id] = {
        id: meta.id,
        pluginName: meta.pluginName,
        displayName: meta.displayName,
        installed,
        running,
        pid: state.child && state.child.exitCode === null ? state.child.pid : null,
        startedCount: state.startedCount,
        lastError: state.lastError,
        unavailableReason: spec?.mode === 'unavailable' ? spec.payload.reason : null,
      };
    }
    return out;
  }

  function unknownTargetJson(targetId) {
    return {
      status: 404,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(buildUnavailablePayload(targetId, 'unknown_target', `未知托管目标：${targetId}`, false)),
    };
  }

  /**
   * Proxy the entry HTML of a hosted Chuanban plugin.
   *
   * @param {string} targetId
   * @param {{ shellMode?: boolean }} [options]
   */
  async function proxyPage(targetId, { shellMode = false } = {}) {
    if (!EMBED_TARGETS[targetId]) {
      const payload = buildUnavailablePayload(targetId, 'unknown_target', `未知托管目标：${targetId}`, false);
      return {
        ...unknownTargetJson(targetId),
        available: false,
        unavailablePayload: payload,
      };
    }

    const upstream = await fetchUpstream(targetId, '/global', { method: 'GET' });
    if (!upstream.ok) {
      return {
        status: 503,
        contentType: 'text/html; charset=utf-8',
        body: renderUnavailableHtml(upstream.payload),
        available: false,
        unavailablePayload: upstream.payload,
      };
    }

    if (upstream.status >= 500) {
      const payload = buildUnavailablePayload(
        targetId,
        'upstream_error',
        `${EMBED_TARGETS[targetId].displayName}返回错误状态 HTTP ${upstream.status}。`,
        true
      );
      return {
        status: 503,
        contentType: 'text/html; charset=utf-8',
        body: renderUnavailableHtml(payload),
        available: false,
        unavailablePayload: payload,
      };
    }

    const rewritten = rewriteHostedHtml(upstream.body.toString('utf8'), targetId, { shellMode });
    return {
      status: upstream.status,
      contentType: 'text/html; charset=utf-8',
      body: rewritten,
      available: true,
    };
  }

  /**
   * Serve `/preload.js` locally without spawning, or proxy an allowlisted static
   * asset from the hosted target.
   *
   * @param {string} targetId
   * @param {string} assetPath
   */
  async function proxyAsset(targetId, assetPath) {
    if (!EMBED_TARGETS[targetId]) {
      return unknownTargetJson(targetId);
    }

    const cleanPath = String(assetPath || '').split('?')[0];
    if (!cleanPath.startsWith('/') || cleanPath.includes('..') || cleanPath.includes('\\')) {
      return {
        status: 400,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ ok: false, error: 'invalid_asset_path' }),
      };
    }

    if (cleanPath === '/preload.js') {
      return {
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: buildEmbedPreloadScript(targetId),
      };
    }

    const upstream = await fetchUpstream(targetId, cleanPath, { method: 'GET' });
    if (!upstream.ok) {
      return {
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(upstream.payload),
      };
    }

    return {
      status: upstream.status,
      contentType: upstream.contentType,
      body: upstream.body,
    };
  }

  /**
   * Proxy an API request under `/api/embed/<targetId>/*` to `/api/*` on the
   * standalone child process.
   *
   * @param {string} targetId
   * @param {string} upstreamPathWithSearch
   * @param {{ method?: string, body?: string | Buffer, contentType?: string }} [reqOptions]
   */
  async function proxyApi(targetId, upstreamPathWithSearch, reqOptions = {}) {
    if (!EMBED_TARGETS[targetId]) {
      return unknownTargetJson(targetId);
    }

    const pathOnly = String(upstreamPathWithSearch || '').split('?')[0];
    if (!pathOnly.startsWith('/api/') || pathOnly.includes('..') || pathOnly.includes('\\')) {
      return {
        status: 400,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ ok: false, error: 'invalid_api_path' }),
      };
    }

    const method = String(reqOptions.method || 'GET').toUpperCase();
    /** @type {Record<string, string>} */
    const headers = {};
    if (reqOptions.contentType) {
      headers['Content-Type'] = reqOptions.contentType;
    } else if (method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
    }

    const upstream = await fetchUpstream(targetId, upstreamPathWithSearch, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : reqOptions.body,
    });

    if (!upstream.ok) {
      return {
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(upstream.payload),
      };
    }

    return {
      status: upstream.status,
      contentType: upstream.contentType,
      body: upstream.body,
    };
  }

  /**
   * Terminate all spawned child processes cleanly and detach process exit hook.
   */
  async function close() {
    if (closed) return;
    closed = true;
    process.off('exit', syncKillAll);

    const children = [];
    for (const state of Object.values(states)) {
      if (state.child) {
        children.push(state.child);
        state.child = null;
        state.baseUrl = null;
      }
    }
    await Promise.all(children.map((c) => terminateChild(c)));
  }

  return {
    getStatus,
    ensureTarget,
    proxyPage,
    proxyAsset,
    proxyApi,
    close,
  };
}
