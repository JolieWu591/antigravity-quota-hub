(() => {
  'use strict';

  const urlParams = new URLSearchParams(window.location.search);
  const sidecarToken = urlParams.get('token') || '';
  const isPane = window.location.pathname === '/pane';
  const embedTargetOrigin = () => (window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*');
  const MAX_EMBED_HEIGHT = 60000;

  const rootEl = document.documentElement;
  rootEl.dataset.entrypoint = isPane ? 'pane' : 'global';
  if (isPane) {
    rootEl.classList.add('is-pane');
  }

  const entrypointLabelEl = document.getElementById('qh-entrypoint-label');
  if (entrypointLabelEl) {
    entrypointLabelEl.textContent = isPane ? 'AUX_PANE' : 'SIDEBAR';
  }

  /* ------------------------------------------------------------------ */
  /* Host theme synchronization                                          */
  /* ------------------------------------------------------------------ */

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

  let isApplyingTheme = false;
  let lastExplicitTheme = null;
  let colorProbeCtx = null;

  function luminanceFromRgb(r, g, b) {
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  function luminanceFromHex(hex) {
    const clean = hex.startsWith('#') ? hex.slice(1) : hex;
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
    if (full.length !== 6) return null;
    return luminanceFromRgb(
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    );
  }

  function parseCssColorLuminance(raw) {
    const val = String(raw || '').trim();
    if (!val) return null;

    if (!colorProbeCtx && typeof document.createElement === 'function') {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        colorProbeCtx = canvas.getContext('2d');
      } catch {
        colorProbeCtx = null;
      }
    }

    if (colorProbeCtx) {
      try {
        colorProbeCtx.clearRect(0, 0, 1, 1);
        colorProbeCtx.fillStyle = '#000000';
        colorProbeCtx.fillStyle = val;
        const normalized = colorProbeCtx.fillStyle;
        if (normalized.startsWith('#')) {
          const lum = luminanceFromHex(normalized);
          if (lum !== null) return lum;
        }
        const m = normalized.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
        if (m) {
          return luminanceFromRgb(Number(m[1]), Number(m[2]), Number(m[3]));
        }
      } catch {}
    }

    const hex = val.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    return hex ? luminanceFromHex(hex[1]) : null;
  }

  const HOST_FONT_FALLBACK_VAR_KEYS = new Set(['--font-sans', '--vscode-font-family', '--editor-font-family']);

  function collectHostThemeSnapshot() {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(rootEl) : null;
    const vars = {};
    for (const key of HOST_THEME_VAR_KEYS) {
      const inlineVal = rootEl.style?.getPropertyValue?.(key) || '';
      let val = String(inlineVal || cs?.getPropertyValue(key) || '').trim();
      if (!val && HOST_FONT_FALLBACK_VAR_KEYS.has(key)) {
        try {
          const bodyVal =
            document.body && typeof getComputedStyle === 'function'
              ? getComputedStyle(document.body).getPropertyValue(key)
              : '';
          val = String(bodyVal || '').trim();
        } catch {}
      }
      if (val) vars[key] = val;
    }
    const mode = rootEl.dataset?.theme === 'dark' ? 'dark' : 'light';
    return { vars, mode };
  }

  function broadcastThemeToEmbeds() {
    const frames = document.querySelectorAll('.qh-embed-frame');
    if (!frames || frames.length === 0) return;
    const { vars, mode } = collectHostThemeSnapshot();
    const isDark = mode === 'dark';
    for (const frame of frames) {
      try {
        const win = frame.contentWindow;
        if (!win || typeof win.postMessage !== 'function') continue;
        win.postMessage({ type: 'theme-change', payload: { cssVariables: vars, themeType: mode } }, '*');
        win.postMessage({ type: 'ag-sidecar-theme', payload: { cssVariables: vars, themeType: mode, isDark } }, '*');
      } catch {}
    }
  }

  function applyThemeMode(mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    const prevGuard = isApplyingTheme;
    isApplyingTheme = true;
    try {
      if (rootEl.dataset.theme !== mode) {
        rootEl.dataset.theme = mode;
      }
      if (rootEl.style && rootEl.style.colorScheme !== mode) {
        rootEl.style.colorScheme = mode;
      }
    } finally {
      isApplyingTheme = prevGuard;
    }
    broadcastThemeToEmbeds();
  }

  function inferThemeFromMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (typeof msg.isDark === 'boolean') return msg.isDark ? 'dark' : 'light';
    for (const field of [msg.themeType, msg.mode, msg.colorScheme]) {
      const v = String(field || '').trim().toLowerCase();
      if (!v) continue;
      if (v.includes('dark') || v.includes('night')) return 'dark';
      if (v.includes('light') || v.includes('day')) return 'light';
    }
    return null;
  }

  function applyHostVarsFromPayload(vars) {
    if (!vars || typeof vars !== 'object') return;
    const prevGuard = isApplyingTheme;
    isApplyingTheme = true;
    try {
      for (const key of HOST_THEME_VAR_KEYS) {
        if (typeof vars[key] === 'string' && vars[key].trim()) {
          rootEl.style.setProperty(key, vars[key].trim());
        }
      }
    } finally {
      isApplyingTheme = prevGuard;
    }
  }

  function syncHostTheme(explicitMode = null) {
    if (isApplyingTheme) return;
    if (explicitMode === 'dark' || explicitMode === 'light') {
      lastExplicitTheme = explicitMode;
      applyThemeMode(explicitMode);
      return;
    }

    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(rootEl) : null;
    const rawBg = (
      cs?.getPropertyValue('--background') ||
      rootEl.style?.getPropertyValue?.('--background') ||
      ''
    ).trim();

    if (rawBg) {
      const lum = parseCssColorLuminance(rawBg);
      if (lum !== null) {
        applyThemeMode(lum < 0.5 ? 'dark' : 'light');
        return;
      }
    }

    if (lastExplicitTheme) {
      applyThemeMode(lastExplicitTheme);
      return;
    }

    const cls = `${rootEl.className || ''} ${document.body?.className || ''}`;
    if (/\b(dark|theme-dark|dark-theme)\b/i.test(cls)) {
      applyThemeMode('dark');
      return;
    }
    if (/\b(light|theme-light|light-theme)\b/i.test(cls)) {
      applyThemeMode('light');
      return;
    }

    const sysDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    applyThemeMode(sysDark ? 'dark' : 'light');
  }

  syncHostTheme();
  const themeObserver = new MutationObserver(() => syncHostTheme());
  themeObserver.observe(rootEl, { attributes: true, attributeFilter: ['style', 'class'] });
  if (document.body) {
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  }

  try {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    mq?.addEventListener?.('change', () => syncHostTheme());
  } catch {}

  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'qh-embed-height') {
      if (
        window.location?.origin &&
        window.location.origin !== 'null' &&
        event.origin &&
        event.origin !== window.location.origin
      ) {
        return;
      }
      const target = typeof data.target === 'string' ? data.target : '';
      const embedState = embedRuntime[target];
      if (
        !embedState ||
        !embedState.frame ||
        !embedState.frame.contentWindow ||
        event.source !== embedState.frame.contentWindow
      ) {
        return;
      }
      const rawH = Number(data.height);
      if (!Number.isFinite(rawH) || rawH <= 0) return;
      clearEmbedHeightFallback(target);
      const roundedH = Math.ceil(rawH);
      const overflow = roundedH > MAX_EMBED_HEIGHT;
      const clamped = Math.max(320, Math.min(MAX_EMBED_HEIGHT, roundedH));
      const frame = embedState.frame;
      if (overflow) {
        frame.setAttribute('scrolling', 'auto');
        frame.style.overflow = 'auto';
        embedState.overflowed = true;
        try {
          const win = frame.contentWindow;
          if (win && typeof win.postMessage === 'function') {
            win.postMessage({ type: 'qh-embed-scroll-mode', scroll: true }, embedTargetOrigin());
          }
        } catch {}
      } else {
        frame.setAttribute('scrolling', 'no');
        frame.style.overflow = 'hidden';
        if (embedState.overflowed) {
          embedState.overflowed = false;
          try {
            const win = frame.contentWindow;
            if (win && typeof win.postMessage === 'function') {
              win.postMessage({ type: 'qh-embed-scroll-mode', scroll: false }, embedTargetOrigin());
            }
          } catch {}
        }
      }
      if (!Number.isFinite(embedState.lastHeight) || Math.abs(clamped - embedState.lastHeight) >= 2) {
        frame.style.height = `${clamped}px`;
        embedState.lastHeight = clamped;
      }
      if (typeof revealEmbedFrame === 'function') revealEmbedFrame(target);
      return;
    }
    if (data.type === 'ag-sidecar-theme-request' || data.type === 'qh-embed-ready') {
      broadcastThemeToEmbeds();
      return;
    }
    const payload = data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (payload.vars && typeof payload.vars === 'object') {
      applyHostVarsFromPayload(payload.vars);
    }
    if (payload.cssVariables && typeof payload.cssVariables === 'object') {
      applyHostVarsFromPayload(payload.cssVariables);
    }
    const inferred = inferThemeFromMessage(payload);
    if (inferred) {
      syncHostTheme(inferred);
    } else if (payload.vars || payload.cssVariables) {
      syncHostTheme();
    }
  });

  if (typeof window.sidecar?.onTheme === 'function') {
    try {
      window.sidecar.onTheme((payload) => {
        if (payload?.vars) applyHostVarsFromPayload(payload.vars);
        syncHostTheme(inferThemeFromMessage(payload));
      });
    } catch {}
  }

  /* ------------------------------------------------------------------ */
  /* Shared transport & format helpers                                   */
  /* ------------------------------------------------------------------ */

  async function apiFetch(urlPath, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (sidecarToken) {
      headers['x-sidecar-token'] = sidecarToken;
    }
    const fetchFn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return fetchFn(urlPath, { ...options, headers });
  }

  async function readApiResponse(res) {
    if (res && typeof res.text === 'function') {
      const rawText = await res.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {}
      return { status: typeof res.status === 'number' ? res.status : 200, ok: res.ok !== false, json, rawText };
    }
    if (res && typeof res === 'object') {
      const status = typeof res.status === 'number' ? res.status : 200;
      const ok = typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
      return { status, ok, json: res, rawText: JSON.stringify(res) };
    }
    return { status: 500, ok: false, json: null, rawText: '' };
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHttpUrl(u) {
    const s = String(u || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function fmtCompact(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 10e6 ? 1 : 2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 100e3 ? 0 : 1)}K`;
    return String(Math.round(v));
  }

  function fmtTok(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function fmtPct(rate) {
    if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) return '--';
    return `${(Number(rate) * 100).toFixed(1)}%`;
  }

  /**
   * Format a per-1M-token unit price with smart precision so sub-cent rates
   * (e.g. DeepSeek cache $0.003 / $0.006 / ¥0.020) never round to 0.00.
   */
  function fmtUnitPrice(usd, currency = 'USD', fxRate = 7.25) {
    const cur = String(currency || 'USD').toUpperCase() === 'CNY' ? 'CNY' : 'USD';
    const rate = Number(fxRate) > 0 ? Number(fxRate) : 1;
    const raw = Math.max(0, Number(usd) || 0);
    const val = cur === 'CNY' ? raw * rate : raw;
    const sym = cur === 'CNY' ? '¥' : '$';
    if (val <= 0) return `${sym}0`;
    let decimals = 2;
    if (val < 0.001) decimals = 4;
    else if (val < 0.1) decimals = 3;
    return `${sym}${val.toFixed(decimals)}`;
  }

  function fmtDurSec(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
    const diff = Math.max(0, Math.round(sec));
    if (diff < 60) return '<1分钟';
    const m = Math.floor(diff / 60);
    if (m < 60) return `${m}分钟`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    if (h < 24) return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return rh > 0 ? `${d}天 ${rh}h` : `${d}天`;
  }

  function fmtCountdownFromSec(resetSec, nowSec = Math.floor(Date.now() / 1000)) {
    if (!resetSec || !Number.isFinite(resetSec)) return '满额未计时';
    if (resetSec <= nowSec) return '待刷新';
    return `${fmtDurSec(resetSec - nowSec)} 后重置`;
  }

  function fmtTimeShortSec(tsSec) {
    const d = new Date((Number(tsSec) || 0) * 1000);
    if (Number.isNaN(d.getTime())) return '--';
    const utcMs = d.getTime() + 8 * 3600 * 1000;
    const g = new Date(utcMs);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(g.getUTCMonth() + 1)}-${pad(g.getUTCDate())} ${pad(g.getUTCHours())}:${pad(g.getUTCMinutes())}`;
  }

  function fmtGmt8DateTime(value) {
    const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
    if (!Number.isFinite(ms)) return '--';
    const d = new Date(ms + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} GMT+8`;
  }

  function fmtGmt8MonthDayTime(value) {
    const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
    if (!Number.isFinite(ms)) return '--';
    const d = new Date(ms + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }

  function fmtShortDurationMs(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '已过期';
    if (ms < 60000) return '<1分钟';
    const mins = Math.floor(ms / 60000);
    const days = Math.floor(mins / (24 * 60));
    const hours = Math.floor((mins % (24 * 60)) / 60);
    const remMins = mins % 60;
    if (days > 0) return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
    if (hours > 0) return remMins > 0 ? `${hours}小时 ${remMins}分` : `${hours}小时`;
    return `${remMins}分钟`;
  }

  function toLocalDatetimeInputValue(iso) {
    const ms = Date.parse(String(iso || ''));
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fromLocalDatetimeInputValue(val) {
    const ms = Date.parse(String(val || ''));
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }

  async function copyTextSafe(text) {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Navigation state                                                    */
  /* ------------------------------------------------------------------ */

  const VALID_TABS = new Set(['quota', 'tokens', 'reset']);
  const DEFAULT_PRIMARY_TAB = 'quota';
  const DEFAULT_SUBTABS = Object.freeze({ quota: 'all', tokens: 'all', reset: 'codex' });
  const VALID_SUBTABS = {
    quota: new Set(['all', 'agy-diag', 'gpt', 'opc']),
    tokens: new Set(['all', 'agy-token', 'gpt', 'opc']),
    reset: new Set(['codex', 'antigravity']),
  };

  const initialTab = urlParams.get('tab');
  const initialSub = urlParams.get('sub');
  const navState = {
    primaryTab: VALID_TABS.has(initialTab) ? initialTab : DEFAULT_PRIMARY_TAB,
    subTabs: {
      quota: initialTab === 'quota' && VALID_SUBTABS.quota.has(initialSub) ? initialSub : DEFAULT_SUBTABS.quota,
      tokens: initialTab === 'tokens' && VALID_SUBTABS.tokens.has(initialSub) ? initialSub : DEFAULT_SUBTABS.tokens,
      reset: initialTab === 'reset' && VALID_SUBTABS.reset.has(initialSub) ? initialSub : DEFAULT_SUBTABS.reset,
    },
  };

  const PANEL_TO_EMBED = {
    'quota:agy-diag': 'diag',
    'tokens:agy-token': 'token',
  };

  const EMBED_META = {
    diag: { title: 'Antigravity 原版诊断', pluginName: 'chuanban-diag' },
    token: { title: 'Antigravity 原版统计', pluginName: 'chuanban-token-analytics' },
  };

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
    token: {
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

  function buildEmbedUrl(target, { shell = false } = {}) {
    const entrypoint = isPane ? 'pane' : 'global';
    const params = new URLSearchParams({ entrypoint });
    if (sidecarToken) params.set('token', sidecarToken);
    const suffix = shell ? '/shell' : '';
    return `/embed/${target}${suffix}?${params.toString()}`;
  }

  function setEmbedBadge(target, text, tone = 'neutral') {
    const badge = document.querySelector(`[data-embed-status="${target}"]`);
    if (!badge) return;
    badge.textContent = text;
    badge.className = `qh-pill qh-pill-${tone} qh-num`;
  }

  function clearEmbedHeightFallback(target) {
    const embedState = embedRuntime[target];
    if (embedState?.heightFallbackTimer) {
      clearTimeout(embedState.heightFallbackTimer);
      embedState.heightFallbackTimer = null;
    }
  }

  function scheduleEmbedHeightFallback(target) {
    const embedState = embedRuntime[target];
    if (!embedState) return;
    clearEmbedHeightFallback(target);
    embedState.heightFallbackTimer = setTimeout(() => {
      embedState.heightFallbackTimer = null;
      if (!embedState.frame || embedState.status !== 'ready' || embedState.lastHeight !== null) return;
      try {
        embedState.frame.setAttribute('scrolling', 'auto');
        embedState.frame.style.overflow = 'auto';
        embedState.frame.style.height = 'min(72vh, 680px)';
      } catch {}
    }, 1800);
  }

  function clearEmbedWatchdog(target) {
    const embedState = embedRuntime[target];
    if (embedState?.watchdogTimer) {
      clearTimeout(embedState.watchdogTimer);
      embedState.watchdogTimer = null;
    }
    clearEmbedHeightFallback(target);
  }

  function clearEmbedRevealTimer(target) {
    const embedState = embedRuntime[target];
    if (embedState?.revealTimer) {
      clearTimeout(embedState.revealTimer);
      embedState.revealTimer = null;
    }
  }

  function revealEmbedFrame(target, expectedFrame = null) {
    const embedState = embedRuntime[target];
    if (!embedState) return;
    if (expectedFrame && embedState.frame !== expectedFrame) return;
    clearEmbedRevealTimer(target);
    try {
      embedState.frame?.classList?.remove?.('is-pending');
    } catch {}
  }

  function refreshEmbed(target) {
    const embedState = embedRuntime[target];
    if (!embedState) return;
    if (embedState.status === 'ready') {
      const win = embedState.frame?.contentWindow;
      if (win && typeof win.postMessage === 'function') {
        try {
          win.postMessage({ type: 'qh-embed-refresh' }, embedTargetOrigin());
        } catch {}
      }
    }
    embedState.needsRefresh = false;
  }

  function softResetEmbed(target) {
    const embedState = embedRuntime[target];
    if (!embedState) return;
    const win = embedState.frame?.contentWindow;
    if (embedState.status === 'ready' && win && typeof win.postMessage === 'function') {
      try {
        win.postMessage({ type: 'qh-embed-soft-reset' }, embedTargetOrigin());
      } catch {}
      embedState.needsSoftReset = false;
      return;
    }
    if (embedState.status !== 'ready') {
      embedState.needsSoftReset = false;
    }
  }

  function renderEmbedMessageCard(target, { title, message, meta = '', showShellLink = false, showRetry = true }) {
    const stateEl = document.querySelector(`[data-embed-state="${target}"]`);
    const stageEl = document.querySelector(`[data-embed-stage="${target}"]`);
    if (stageEl) stageEl.hidden = true;
    if (!stateEl) return;
    stateEl.hidden = false;

    const shellHref = buildEmbedUrl(target, { shell: true });
    stateEl.innerHTML = `
      <div class="qh-embed-unavailable" role="status">
        <div class="qh-embed-unavailable-head">
          <strong>${escapeHtml(title)}</strong>
          ${meta ? `<span class="qh-pill qh-pill-warn qh-num">${escapeHtml(meta)}</span>` : ''}
        </div>
        <p class="qh-card-desc">${escapeHtml(message)}</p>
        <div class="qh-embed-unavailable-actions">
          ${showRetry ? `<button type="button" class="qh-embed-btn qh-embed-btn-primary" data-embed-action="reload" data-embed-target="${escapeHtml(target)}">重试连接</button>` : ''}
          ${showShellLink ? `<a class="qh-embed-btn" href="${escapeHtml(shellHref)}">在当前页打开同页降级视图</a>` : ''}
        </div>
      </div>
    `;
  }

  function handleEmbedCspFallback(target, reason) {
    clearEmbedWatchdog(target);
    if (typeof clearEmbedRevealTimer === 'function') clearEmbedRevealTimer(target);
    const embedState = embedRuntime[target];
    if (embedState) embedState.status = 'csp_fallback';
    setEmbedBadge(target, '同页降级', 'warn');
    renderEmbedMessageCard(target, {
      title: `${EMBED_META[target]?.title || target}内嵌 iframe 受 CSP 策略限制`,
      message: '当前宿主环境限制同源嵌套 iframe，请点击下方按钮切换至同页降级模式查看原版页面（顶部附带返回工作台导航栏）。',
      meta: reason,
      showShellLink: true,
      showRetry: true,
    });
  }

  window.addEventListener('securitypolicyviolation', (event) => {
    const directive = String(event?.violatedDirective || event?.effectiveDirective || '').toLowerCase();
    if (!directive.includes('frame-src') && !directive.includes('child-src')) return;
    const activeKey = `${navState.primaryTab}:${navState.subTabs[navState.primaryTab]}`;
    const activeTarget = PANEL_TO_EMBED[activeKey];
    if (activeTarget && embedRuntime[activeTarget]?.status === 'loading') {
      handleEmbedCspFallback(activeTarget, 'csp_blocked');
    }
  });

  async function ensureEmbedMounted(target, { force = false, reset = false } = {}) {
    const embedState = embedRuntime[target];
    if (!embedState) return;
    if (!force && embedState.status === 'ready') {
      let reloading = false;
      if ((reset || embedState.needsReset) && embedState.frame) {
        const reloadFrame = embedState.frame;
        embedState.needsReset = false;
        embedState.needsSoftReset = false;
        embedState.lastHeight = null;
        clearEmbedHeightFallback(target);
        if (typeof clearEmbedRevealTimer === 'function') clearEmbedRevealTimer(target);
        try {
          reloadFrame.classList?.add?.('is-pending');
          reloadFrame.src = buildEmbedUrl(target, { shell: false });
          reloading = true;
        } catch {}
        if (reloading) {
          embedState.revealTimer = setTimeout(() => {
            if (typeof revealEmbedFrame === 'function') revealEmbedFrame(target, reloadFrame);
          }, 600);
        }
      }
      if (!reloading) {
        if (embedState.needsSoftReset) {
          if (typeof softResetEmbed === 'function') softResetEmbed(target);
          else embedState.needsSoftReset = false;
        }
        if (embedState.needsRefresh) {
          if (typeof refreshEmbed === 'function') refreshEmbed(target);
          else embedState.needsRefresh = false;
        }
        try {
          const win = embedState.frame?.contentWindow;
          if (win && typeof win.postMessage === 'function') {
            win.postMessage({ type: 'qh-embed-height-request' }, embedTargetOrigin());
          }
        } catch {}
      }
      return;
    }
    if (!force && embedState.status === 'loading') return;
    if (!force && embedState.mountPromise) return embedState.mountPromise;
    embedState.needsReset = false;

    embedState.status = 'loading';
    clearEmbedWatchdog(target);
    setEmbedBadge(target, '按需启动中…', 'neutral');
    renderEmbedMessageCard(target, {
      title: `正在按需启动 ${EMBED_META[target]?.title || target}`,
      message: '首次访问时才会拉起对应 Chuanban 插件的本地独立服务，不会修改原插件文件。',
      showRetry: false,
      showShellLink: false,
    });

    const job = (async () => {
      try {
        const res = await apiFetch(`/api/embed/${target}/health`);
        const rawText = typeof res?.text === 'function' ? await res.text() : JSON.stringify(res || {});
        let data = {};
        try {
          data = JSON.parse(rawText);
        } catch {}

        const statusCode = typeof res?.status === 'number' ? res.status : data?.available === false ? 503 : 200;
        if (statusCode >= 400 || data?.available === false || data?.ok === false) {
          clearEmbedRevealTimer(target);
          embedState.status = 'unavailable';
          setEmbedBadge(target, '不可用', 'warn');
          renderEmbedMessageCard(target, {
            title: `${EMBED_META[target]?.title || target}暂不可用`,
            message: data?.message || `未能连接 ${EMBED_META[target]?.pluginName || target}，其余三端功能不受影响。`,
            meta: data?.reason || `HTTP ${statusCode}`,
            showRetry: true,
            showShellLink: false,
          });
          return;
        }

        const stageEl = document.querySelector(`[data-embed-stage="${target}"]`);
        const stateEl = document.querySelector(`[data-embed-state="${target}"]`);
        if (!stageEl) return;

        stageEl.innerHTML = '';
        const frame = document.createElement('iframe');
        frame.className = 'qh-embed-frame';
        frame.classList?.add?.('is-pending');
        frame.title = EMBED_META[target]?.title || target;
        frame.setAttribute('loading', 'eager');
        frame.setAttribute('scrolling', 'no');
        frame.src = buildEmbedUrl(target, { shell: false });
        clearEmbedRevealTimer(target);
        embedState.frame = frame;
        embedState.lastHeight = null;
        embedState.overflowed = false;
        embedState.heightFallbackTimer = null;

        frame.addEventListener('load', () => {
          if (embedState.frame !== frame) return;
          clearEmbedWatchdog(target);
          let blocked = false;
          let unavailableNode = null;
          try {
            const doc = frame.contentDocument;
            if (!doc || !doc.body || doc.location?.href === 'about:blank') {
              blocked = true;
            } else {
              unavailableNode = doc.querySelector?.('[data-unavailable-target]') || null;
            }
          } catch {
            blocked = true;
          }
          if (blocked) {
            handleEmbedCspFallback(target, 'iframe_blocked');
            return;
          }
          if (unavailableNode) {
            clearEmbedRevealTimer(target);
            embedState.status = 'unavailable';
            setEmbedBadge(target, '不可用', 'warn');
            const detailText = String(unavailableNode.textContent || '').replace(/\s+/g, ' ').trim();
            renderEmbedMessageCard(target, {
              title: `${EMBED_META[target]?.title || target}暂不可用`,
              message:
                detailText ||
                `未能加载 ${EMBED_META[target]?.pluginName || target} 原版页面，请重试连接或切换同页降级视图。`,
              meta: 'upstream_unavailable',
              showRetry: true,
              showShellLink: true,
            });
            return;
          }
          embedState.status = 'ready';
          setEmbedBadge(target, '已挂载', 'ok');
          if (stateEl) stateEl.hidden = true;
          stageEl.hidden = false;
          broadcastThemeToEmbeds();
          if (typeof revealEmbedFrame === 'function') revealEmbedFrame(target);
          scheduleEmbedHeightFallback(target);
          try {
            const win = frame.contentWindow;
            if (win && typeof win.postMessage === 'function') {
              win.postMessage({ type: 'qh-embed-height-request' }, embedTargetOrigin());
            }
          } catch {}
        });

        frame.addEventListener('error', () => {
          if (embedState.frame !== frame) return;
          handleEmbedCspFallback(target, 'iframe_load_error');
        });

        embedState.watchdogTimer = setTimeout(() => {
          if (embedState.status === 'loading') {
            handleEmbedCspFallback(target, 'frame_timeout');
          }
        }, 8000);

        stageEl.hidden = false;
        if (stateEl) stateEl.hidden = false;
        stageEl.appendChild(frame);
        embedState.revealTimer = setTimeout(() => {
          if (typeof revealEmbedFrame === 'function') revealEmbedFrame(target, frame);
        }, 1200);
      } catch (err) {
        clearEmbedRevealTimer(target);
        embedState.status = 'unavailable';
        setEmbedBadge(target, '不可用', 'warn');
        renderEmbedMessageCard(target, {
          title: `${EMBED_META[target]?.title || target}启动失败`,
          message: err?.message || '无法连接托管代理，请重试或检查外部插件状态。',
          meta: 'proxy_error',
          showRetry: true,
          showShellLink: false,
        });
      }
    })().finally(() => {
      if (embedState.mountPromise === job) {
        embedState.mountPromise = null;
      }
    });

    embedState.mountPromise = job;
    return job;
  }

  document.addEventListener('click', (event) => {
    const actionBtn = event.target?.closest?.('[data-embed-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.embedAction;
    const target = actionBtn.dataset.embedTarget;
    if (!EMBED_META[target]) return;

    if (action === 'reload') {
      void ensureEmbedMounted(target, { force: true });
    } else if (action === 'shell') {
      window.location.href = buildEmbedUrl(target, { shell: true });
    }
  });

  /* ------------------------------------------------------------------ */
  /* Tab 1: 额度与诊断（三端总览 / GPT / OPC 1:1 chuanban-diag）          */
  /* ------------------------------------------------------------------ */

  const CURRENCY_PREF_STORAGE_ID = 'qh-diag-currency-v1';
  const PAGESIZE_STORAGE_KEY = 'qh-diag-pagesize-v1';
  const ALLOWED_PAGE_SIZES = [20, 50, 100, 200];

  function readStoredCurrency() {
    try {
      return String(window.localStorage.getItem(CURRENCY_PREF_STORAGE_ID) || '').toUpperCase() === 'CNY' ? 'CNY' : 'USD';
    } catch {
      return 'USD';
    }
  }

  function readStoredPageSize() {
    try {
      const n = Number(window.localStorage.getItem(PAGESIZE_STORAGE_KEY));
      return ALLOWED_PAGE_SIZES.includes(n) ? n : 20;
    } catch {
      return 20;
    }
  }

  const diagState = {
    currency: readStoredCurrency(),
    fxRate: 7.25,
    rangePreset: '1h',
    sinceSec: 0,
    pinnedWindowKey: '',
    pinnedWindowLabel: '',
    pinnedPool: 'all',
    platform: 'all',
    project: 'all',
    model: 'all',
    status: 'all',
    sortBy: 'time_desc',
    search: '',
    page: 1,
    pageSize: readStoredPageSize(),
    expandedRowKey: '',
    reqCopiedKey: '',
    reportCopiedUntilMs: 0,
    jsonCopiedUntilMs: 0,
    loading: false,
    error: '',
    dataByScope: { all: null, gpt: null, opc: null },
    lastTierByScope: { gpt: '', opc: '' },
    fetchSeq: 0,
    cardsSeq: 0,
    abortController: null,
    searchTimer: null,
  };

  function resetDiagViewState() {
    if (diagState.searchTimer) {
      clearTimeout(diagState.searchTimer);
      diagState.searchTimer = null;
    }
    if (diagState.abortController) {
      try {
        diagState.abortController.abort();
      } catch {}
      diagState.abortController = null;
    }
    diagState.fetchSeq += 1;
    diagState.loading = false;
    diagState.error = '';
    const refreshBtn = document.getElementById('qh-diag-refresh');
    if (refreshBtn) refreshBtn.classList.remove('spinning');
    diagState.dataByScope = { all: null, gpt: null, opc: null };
    diagState.rangePreset = '1h';
    diagState.sinceSec = 0;
    diagState.pinnedWindowKey = '';
    diagState.pinnedWindowLabel = '';
    diagState.pinnedPool = 'all';
    diagState.platform = 'all';
    diagState.project = 'all';
    diagState.model = 'all';
    diagState.status = 'all';
    diagState.sortBy = 'time_desc';
    diagState.search = '';
    diagState.page = 1;
    diagState.expandedRowKey = '';
    diagState.reqCopiedKey = '';
  }

  function diagActiveScope() {
    const sub = navState.subTabs.quota;
    return sub === 'gpt' || sub === 'opc' ? sub : 'all';
  }

  function diagFmtCost(usd, { mode = 'cell' } = {}) {
    const u = Math.max(0, Number(usd) || 0);
    const isCny = diagState.currency === 'CNY' && diagState.fxRate > 0;
    const val = isCny ? u * diagState.fxRate : u;
    const sym = isCny ? '¥' : '$';
    if (val <= 0) return `${sym}0`;
    if (mode === 'exact') {
      if (val < 0.005) return `<${sym}0.01`;
      return `${sym}${val.toFixed(2)}`;
    }
    if (val < 0.01) return `<${sym}0.01`;
    if (val < 10) return `${sym}${val.toFixed(2)}`;
    if (val < 100) return `${sym}${val.toFixed(1)}`;
    return `${sym}${Math.round(val)}`;
  }

  function fmtMoney(usd) {
    // Token Analytics is locked to USD 1:1 with chuanban-token-analytics; only diagnostics & pricing drawer follow the shared currency pref.
    const val = Math.max(0, Number(usd) || 0);
    if (val <= 0) return '$0.00';
    if (val < 0.01) return '<$0.01';
    if (val < 10) return `$${val.toFixed(2)}`;
    return `$${val.toFixed(1)}`;
  }

  function fmtUnitPriceNow(usd) {
    return fmtUnitPrice(usd, diagState.currency, diagState.fxRate);
  }

  function shortDiagModelName(model) {
    let s = String(model || '').trim();
    if (!s) return '--';
    const orchMatch = s.match(/^Orchestrator\s*\((.+)\)$/i);
    if (orchMatch) return `Orch · ${orchMatch[1].trim()}`;
    s = s.replace(/^(?:google|anthropic|openai|deepseek|opencode|xai|meta|mistral)\s*[/:]\s*/i, '');
    // 1:1 chuanban-diag: trailing "(High)" / "(Free · High)" effort/plan suffix joins with middle dots.
    s = s.replace(/\s*\(([^()]+)\)$/, ' · $1');
    return s.trim();
  }

  function diagRowKey(it) {
    return `${it.platform || ''}:${it.cid || ''}:${it.reqId || ''}:${it.stepIdx || 0}:${it.ts || 0}`;
  }

  function diagHasNarrowFilter() {
    return Boolean(
      diagState.pinnedWindowLabel ||
        diagState.status !== 'all' ||
        diagState.platform !== 'all' ||
        diagState.project !== 'all' ||
        diagState.model !== 'all' ||
        diagState.search,
    );
  }

  function syncDiagHeaderControls() {
    const scope = diagActiveScope();
    const titleMap = {
      all: '额度与请求诊断 · 三端总览',
      gpt: '额度与请求诊断',
      opc: '额度与请求诊断',
    };
    const subMap = {
      all: '聚合 Antigravity · Codex · OpenCode 配额预测、掉缓存检测与本地请求明细',
      gpt: '只读扫描 Codex 本地会话日志 · 5h/7d 配额预测与掉缓存诊断',
      opc: '直连 OpenCode Go 实时配额 + OpenCode Zen 统计 + 本地 SQLite 请求诊断',
    };
    const titleEl = document.getElementById('qh-diag-title');
    if (titleEl) titleEl.textContent = titleMap[scope];
    const subEl = document.getElementById('qh-diag-sub');
    if (subEl) subEl.textContent = subMap[scope];

    syncCurrencyControls();
    syncDeepSeekPills();
    const pricingBtn = document.getElementById('qh-diag-pricing-btn');
    if (pricingBtn) pricingBtn.hidden = scope !== 'all';
    const rangeSw = document.getElementById('qh-diag-range-sw');
    if (rangeSw) {
      for (const btn of rangeSw.querySelectorAll('[data-drange]')) {
        const active = !diagState.sinceSec && btn.dataset.drange === diagState.rangePreset;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }
    const statusSw = document.getElementById('qh-diag-status-sw');
    if (statusSw) {
      for (const btn of statusSw.querySelectorAll('[data-dst]')) {
        const active = btn.dataset.dst === diagState.status;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }
    const searchEl = document.getElementById('qh-diag-search');
    if (searchEl && searchEl.value !== diagState.search) searchEl.value = diagState.search;
    const clearEl = document.getElementById('qh-diag-search-clear');
    if (clearEl) clearEl.hidden = !diagState.search;

    const resetBtn = document.getElementById('qh-diag-reset-all');
    if (resetBtn) resetBtn.hidden = !diagHasNarrowFilter();
  }

  function renderDiagQuotaZone(data) {
    const zone = document.getElementById('qh-diag-quota-zone');
    if (!zone) return;
    const cards = Array.isArray(data?.quotaCards) ? data.quotaCards : [];
    const nowSec = Math.floor(Date.now() / 1000);
    const scope = diagActiveScope();
    const tierBadge = document.getElementById('qh-diag-tier-badge');
    if (tierBadge) {
      let headerTier = '';
      if (scope !== 'all') {
        if (data) {
          const resolvedTier = cards.find((c) => c.tierBadge)?.tierBadge || '';
          if (diagState.lastTierByScope) diagState.lastTierByScope[scope] = resolvedTier;
          headerTier = resolvedTier;
        } else if (diagState.loading) {
          headerTier = diagState.lastTierByScope?.[scope] || '';
        }
      }
      tierBadge.textContent = headerTier;
      tierBadge.hidden = !headerTier;
    }

    const fallbackSource =
      scope === 'gpt'
        ? { label: 'JSONL', tooltip: '实时配额来源：只读扫描 Codex 本地会话日志（JSONL）' }
        : scope === 'opc'
          ? { label: 'API+CLI', tooltip: '实时配额来源：OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)' }
          : {
              label: 'CDP · JSONL · API+CLI',
              tooltip: '实时配额来源：Antigravity (CDP) · Codex (JSONL) · OpenCode Go (Usage API) · OpenCode Zen (opencode CLI)',
            };
    const sourceBadge =
      data?.quotaSourceBadge && data.quotaSourceBadge.label ? data.quotaSourceBadge : fallbackSource;
    const sourceTooltip = formalizeSourceTooltip(sourceBadge.tooltip || '');

    const headerHtml =
      `<div class="diag-sec-bar">` +
      `  <div class="diag-sec-left">` +
      `    <h3 class="diag-sec-title">实时模型池额度</h3>` +
      `    <span class="diag-badge diag-badge-tip" tabindex="0" data-tip="${escapeHtml(sourceTooltip)}" aria-label="${escapeHtml(sourceTooltip || sourceBadge.label)}">${escapeHtml(sourceBadge.label)}</span>` +
      `    <span class="diag-sec-hint">竖线 = 剩余时间比例（彩条过线即够用）· 点击进度条筛选该周期</span>` +
      `  </div>` +
      `</div>`;

    if (cards.length === 0) {
      zone.innerHTML = `${headerHtml}<div class="diag-card diag-notice-card"><div class="diag-muted-note">${diagState.loading ? '正在读取模型池额度…' : '暂无可用模型池配额快照'}</div></div>`;
      return;
    }

    const gridCls = cards.length === 1 ? 'diag-q-grid diag-q-grid--single' : 'diag-q-grid';
    const cardsHtml = cards
      .map((card) => {
        const displayTitle =
          scope === 'all' ? formalizePlatformPoolTitle(card.title) : String(card.title || '').replace(/^(AGY|GPT|OPC)\s*·\s*/, '');
        const cardPlatform = String(card.platform || '').trim().toLowerCase();
        const cardIconHtml =
          scope === 'all'
            ? platformIconHtml(cardPlatform, 'qh-inline-brand-icon')
            : `<span class="diag-pool-dot" data-pool="${escapeHtml(card.poolKey)}"></span>`;
        const cardTierHtml =
          scope === 'all' && card.tierBadge
            ? `<span class="diag-badge">${escapeHtml(card.tierBadge)}</span>`
            : '';

        if (card.id === 'opc-zen' && card.zenSummary) {
          const z = card.zenSummary;
          const savedStr = diagFmtCost(z.savedCostUsd || 0, { mode: 'cell' });
          return (
            `<div class="diag-card diag-q-card">` +
            `  <div class="diag-q-head">` +
            `    <div class="diag-q-title-wrap">` +
            `      ${cardIconHtml}` +
            `      <span class="diag-q-name">${escapeHtml(displayTitle)}</span>` +
            cardTierHtml +
            `    </div>` +
            `    <span class="diag-q-calls qh-num">${z.ok ? (z.stale ? 'Zen 缓存（已陈旧）' : 'Zen CLI 在线') : 'Zen CLI 离线'}</span>` +
            `  </div>` +
            `  <div class="diag-q-budget-bar">` +
            `    <span class="diag-q-bitem"><span class="diag-q-blbl">官方 API 等效价值</span><span class="diag-q-bval qh-num">≈ ${escapeHtml(savedStr)}</span></span>` +
            `    <span class="diag-q-bdivider"></span>` +
            `    <span class="diag-q-bstate-done">本地记录 ${Number(z.localCalls || 0)} 次 · 不消耗 Go 付费池</span>` +
            `  </div>` +
            `  <div class="diag-zen-metrics qh-num">` +
            `    <div class="diag-zen-cell"><span>今日 Step</span><strong>${z.todaySteps !== null && z.todaySteps !== undefined ? Number(z.todaySteps).toLocaleString() : '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>7 天 Step</span><strong>${z.weeklySteps !== null && z.weeklySteps !== undefined ? Number(z.weeklySteps).toLocaleString() : '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>30 天 Step</span><strong>${z.monthlySteps !== null && z.monthlySteps !== undefined ? Number(z.monthlySteps).toLocaleString() : '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>今日 Token</span><strong>${z.todayTokens !== null && z.todayTokens !== undefined ? fmtTok(z.todayTokens) : '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>7 天 Token</span><strong>${z.weeklyTokens !== null && z.weeklyTokens !== undefined ? fmtTok(z.weeklyTokens) : '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>30 天 Token</span><strong>${z.monthlyTokens !== null && z.monthlyTokens !== undefined ? fmtTok(z.monthlyTokens) : '--'}</strong></div>` +
            `  </div>` +
            `</div>`
          );
        }

        let budgetHtml;
        if (!card.available) {
          budgetHtml = `<span class="diag-q-bstate-done">暂未连接（${escapeHtml(card.unavailableReason || 'unavailable')}）</span>`;
        } else if (card.weekCalls > 0) {
          const usedStr = diagFmtCost(card.weekCostUsd, { mode: 'cell' });
          if (card.estTotalUsd && card.estRemainUsd !== null) {
            budgetHtml =
              `<span class="diag-q-bitem"><span class="diag-q-blbl">本周已用</span><span class="diag-q-bval qh-num">${escapeHtml(usedStr)}</span></span>` +
              `<span class="diag-q-bdivider"></span>` +
              `<span class="diag-q-bitem"><span class="diag-q-blbl">预计剩余</span><span class="diag-q-bval qh-num">≈ ${escapeHtml(diagFmtCost(card.estRemainUsd, { mode: 'cell' }))}</span></span>` +
              `<span class="diag-q-bdivider"></span>` +
              `<span class="diag-q-bitem"><span class="diag-q-blbl">预计总额</span><span class="diag-q-bval--muted qh-num">≈ ${escapeHtml(diagFmtCost(card.estTotalUsd, { mode: 'cell' }))}</span></span>`;
          } else {
            budgetHtml =
              `<span class="diag-q-bitem"><span class="diag-q-blbl">本周已用</span><span class="diag-q-bval qh-num">${escapeHtml(usedStr)}</span></span>` +
              `<span class="diag-q-bdivider"></span>` +
              `<span class="diag-q-bstate-done">消耗满 5% 后估算剩余与总额</span>`;
          }
        } else {
          budgetHtml = `<span class="diag-q-bstate-done">本周暂无本地调用记录</span>`;
        }

        const rightChips = [
          card.resetCardBadge ? `<span class="diag-badge diag-badge-ok">${escapeHtml(card.resetCardBadge)}</span>` : '',
          card.weekCalls > 0 ? `<span class="diag-q-calls qh-num">本周 ${card.weekCalls} 次调用</span>` : '',
        ]
          .filter(Boolean)
          .join('');

        const barsHtml = (card.bars || [])
          .map((b) => {
            const pct = b.remPct !== null && b.remPct !== undefined ? Math.round(b.remPct) : null;
            const pctText = b.locked || pct === null ? '--' : `${pct}%`;
            const resetRight = b.locked
              ? '周额度已用完'
              : b.resetSec > 0
                ? fmtCountdownFromSec(b.resetSec, nowSec)
                : '满额未计时';
            const clickable = !b.locked && b.sinceSec > 0;
            const isPinned = clickable && diagState.pinnedWindowKey === b.pinKey;
            const fillWidth = b.locked || pct === null || pct <= 0 ? 0 : Math.min(100, Math.max(2, pct));
            const showMarker = !b.locked && b.markerPct !== null && b.markerPct !== undefined && pct > 0;
            const clickAttrs = clickable
              ? `role="button" tabindex="0" aria-pressed="${isPinned ? 'true' : 'false'}" data-pin-pool="${escapeHtml(b.poolKey)}" data-pin-since="${b.sinceSec}" data-pin-key="${escapeHtml(b.pinKey)}" data-pin-lbl="${escapeHtml(`${formalizePlatformPoolTitle(card.title)} · ${b.label}`)}"`
              : '';
            const pinChip = clickable
              ? `<span class="diag-q-pin-chip">${isPinned ? '筛选中 ×' : '筛选此周期'}</span>`
              : '';
            const forecast = b.forecast;

            return (
              `<div class="diag-q-row ${isPinned ? 'active' : ''} ${b.locked ? 'diag-q-row--locked' : ''}" ${clickAttrs}>` +
              `  <div class="diag-q-top">` +
              `    <span class="diag-q-left"><span class="diag-q-lbl">${escapeHtml(b.label)}</span>${pinChip}</span>` +
              `    <span class="diag-q-right qh-num">` +
              `      <strong class="diag-q-pct" data-lvl="${escapeHtml(b.level)}">${escapeHtml(pctText)}</strong>` +
              `      <span class="diag-q-cd">${escapeHtml(resetRight)}</span>` +
              `    </span>` +
              `  </div>` +
              `  <div class="diag-q-track" data-empty="${fillWidth === 0 ? '1' : '0'}" data-locked="${b.locked ? '1' : '0'}">` +
              `    <div class="diag-q-track-clip"><div class="diag-q-fill" data-lvl="${escapeHtml(b.level)}" style="width:${fillWidth}%"></div></div>` +
              (showMarker ? `<span class="diag-q-marker" style="left:${b.markerPct}%"></span>` : '') +
              `  </div>` +
              (forecast
                ? `<div class="diag-q-forecast"><span class="diag-q-fbadge" data-lvl="${escapeHtml(forecast.level)}">${escapeHtml(forecast.badge)}</span><span class="diag-q-ftext" data-lvl="${escapeHtml(forecast.level)}">${escapeHtml(forecast.text)}</span></div>`
                : '') +
              `</div>`
            );
          })
          .join('<div class="diag-q-sep"></div>');

        return (
          `<div class="diag-card diag-q-card">` +
          `  <div class="diag-q-head">` +
          `    <div class="diag-q-title-wrap">` +
          `      ${cardIconHtml}` +
          `      <span class="diag-q-name">${escapeHtml(displayTitle)}</span>` +
          cardTierHtml +
          `    </div>` +
          `    <div class="diag-q-head-right">${rightChips}</div>` +
          `  </div>` +
          `  <div class="diag-q-budget-bar">${budgetHtml}</div>` +
          barsHtml +
          `</div>`
        );
      })
      .join('');

    zone.innerHTML = `${headerHtml}<div class="${gridCls}">${cardsHtml}</div>`;
  }

  function renderDiagKpiZone(summary) {
    const zone = document.getElementById('qh-diag-kpi-zone');
    if (!zone) return;
    if (!summary) {
      zone.innerHTML = '';
      return;
    }
    const isAll = diagState.status === 'all';
    const isComp = diagState.status === 'compaction';
    const isDrop = diagState.status === 'cache_drop';
    const hitStr = summary.avgCacheRate !== null && summary.avgCacheRate !== undefined
      ? `${(summary.avgCacheRate * 100).toFixed(1)}%`
      : '--';

    const srcParts = [];
    for (const [k, lbl] of [
      ['desktop', '桌面'],
      ['cli', 'CLI'],
      ['wsl', 'WSL'],
      ['codex', 'Codex'],
      ['opc-go', 'Go'],
      ['opc-zen', 'Zen'],
    ]) {
      if ((summary.bySource?.[k] || 0) > 0) srcParts.push(`${lbl} ${summary.bySource[k]}`);
    }
    if (srcParts.length === 0) srcParts.push('0 条');

    const dropExtra = summary.cacheDropCalls > 0
      ? `多花 ${diagFmtCost(summary.cacheDropWasteUsd, { mode: 'cell' })}`
      : diagFmtCost(0, { mode: 'cell' });

    zone.innerHTML =
      `<div class="diag-kpi-grid">` +
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isAll ? 'active' : ''}" data-kpi-status="all" aria-pressed="${isAll}">` +
      `    <div class="diag-kpi-top"><span class="diag-kpi-lbl">全部调用</span><span class="diag-kpi-chip">${isAll ? '当前' : '全部'}</span></div>` +
      `    <div class="diag-kpi-val-row"><span class="diag-kpi-val-main-wrap"><span class="diag-kpi-main qh-num">${summary.totalCalls}</span><span class="diag-kpi-unit">次</span></span><span class="diag-kpi-extra qh-num">${escapeHtml(diagFmtCost(summary.totalCostUsd))}</span></div>` +
      `    <div class="diag-kpi-sub qh-num">入 ${fmtCompact(summary.inTok)} · 缓 ${fmtCompact(summary.cacheRead)} · 出 ${fmtCompact(summary.outTok)}</div>` +
      `  </button>` +
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isComp ? 'active' : ''}" data-kpi-status="compaction" aria-pressed="${isComp}">` +
      `    <div class="diag-kpi-top"><span class="diag-kpi-lbl">上下文压缩</span><span class="diag-kpi-chip">${isComp ? '已选 ×' : '筛选'}</span></div>` +
      `    <div class="diag-kpi-val-row"><span class="diag-kpi-val-main-wrap"><span class="diag-kpi-main qh-num">${summary.compactionCalls}</span><span class="diag-kpi-unit">次</span></span><span class="diag-kpi-extra qh-num">${escapeHtml(diagFmtCost(summary.compactionCostUsd))}</span></div>` +
      `    <div class="diag-kpi-sub qh-num">压缩 ${fmtCompact(summary.compactionTok)} · 重建 ${summary.postCompactionCalls} 次</div>` +
      `  </button>` +
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isDrop ? 'active' : ''}" data-kpi-status="cache_drop" aria-pressed="${isDrop}">` +
      `    <div class="diag-kpi-top"><span class="diag-kpi-lbl">掉缓存</span><span class="diag-kpi-chip">${isDrop ? '已选 ×' : '筛选'}</span></div>` +
      `    <div class="diag-kpi-val-row"><span class="diag-kpi-val-main-wrap"><span class="diag-kpi-main qh-num" data-tone="${summary.cacheDropCalls > 0 ? 'err' : 'ok'}">${summary.cacheDropCalls}</span><span class="diag-kpi-unit">次</span></span><span class="diag-kpi-extra qh-num" data-tone="${summary.cacheDropCalls > 0 ? 'err' : 'ok'}">${escapeHtml(dropExtra)}</span></div>` +
      `    <div class="diag-kpi-sub qh-num">失效缓存 ${fmtCompact(summary.cacheDropLostTok)}</div>` +
      `  </button>` +
      `  <div class="diag-kpi-card">` +
      `    <div class="diag-kpi-top"><span class="diag-kpi-lbl">缓存命中率</span></div>` +
      `    <div class="diag-kpi-val-row"><span class="diag-kpi-main qh-num">${escapeHtml(hitStr)}</span></div>` +
      `    <div class="diag-kpi-sub qh-num">${escapeHtml(srcParts.join(' · '))}</div>` +
      `  </div>` +
      `</div>`;
  }

  function renderDiagFacets(facets) {
    const platSel = document.getElementById('qh-diag-platform-sel');
    if (platSel) {
      const scope = diagActiveScope();
      if (scope === 'all') {
        platSel.hidden = false;
        const opts = [
          ['all', '全部端'],
          ['agy', 'Antigravity'],
          ['gpt', 'Codex'],
          ['opc', 'OpenCode'],
        ];
        platSel.innerHTML = opts
          .map(([v, l]) => `<option value="${v}"${diagState.platform === v ? ' selected' : ''}>${escapeHtml(l)}</option>`)
          .join('');
      } else {
        platSel.hidden = true;
      }
    }

    const projSel = document.getElementById('qh-diag-project-sel');
    if (projSel) {
      const projects = facets?.projects || [];
      projSel.innerHTML =
        `<option value="all">全部项目</option>` +
        projects
          .map((p) => `<option value="${escapeHtml(p.key)}"${diagState.project === p.key ? ' selected' : ''}>${escapeHtml(p.name)} (${p.count})</option>`)
          .join('');
    }

    const modelSel = document.getElementById('qh-diag-model-sel');
    if (modelSel) {
      const models = facets?.models || [];
      modelSel.innerHTML =
        `<option value="all">全部模型</option>` +
        models
          .map((m) => `<option value="${escapeHtml(m)}"${diagState.model === m ? ' selected' : ''}>${escapeHtml(shortDiagModelName(m))}</option>`)
          .join('');
    }

    const sortSel = document.getElementById('qh-diag-sort-sel');
    if (sortSel) {
      const sortOpts = [
        ['time_desc', '按时间降序'],
        ['cost_desc', '按费用降序'],
        ['waste_desc', '按掉缓存损耗'],
        ['cache_asc', '低命中优先'],
      ];
      sortSel.innerHTML = sortOpts
        .map(([v, l]) => `<option value="${v}"${diagState.sortBy === v ? ' selected' : ''}>${escapeHtml(l)}</option>`)
        .join('');
    }
  }

  function renderDiagTableAndFoot(data) {
    const tbody = document.getElementById('qh-diag-tbody');
    const footZone = document.getElementById('qh-diag-foot-zone');
    const totalMeta = document.getElementById('qh-diag-total-meta');
    const pinsZone = document.getElementById('qh-diag-pins-zone');

    const totalItems = data?.pagination?.totalItems ?? 0;
    if (totalMeta) {
      totalMeta.classList.toggle('is-loading', Boolean(diagState.loading));
      totalMeta.textContent = diagState.loading
        ? data
          ? `共 ${totalItems} 条记录 · 切换中…`
          : '加载中…'
        : `共 ${totalItems} 条记录`;
    }
    if (pinsZone) {
      if (diagState.pinnedWindowLabel) {
        pinsZone.hidden = false;
        pinsZone.innerHTML = `<button type="button" class="diag-pin-chip" id="qh-diag-clear-pin">${escapeHtml(diagState.pinnedWindowLabel)} ×</button>`;
      } else {
        pinsZone.hidden = true;
        pinsZone.innerHTML = '';
      }
    }

    if (!tbody) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length === 0) {
      if (diagState.loading) {
        tbody.innerHTML = `<tr><td colspan="5" class="diag-empty">正在扫描本地请求记录…</td></tr>`;
      } else if (!diagHasNarrowFilter() && !diagState.sinceSec && diagState.rangePreset === '1h') {
        tbody.innerHTML =
          `<tr><td colspan="5" class="diag-empty">` +
          `  <div class="diag-empty-wrap">` +
          `    <span>近 1 小时内暂无调用记录，可切换更宽时间范围查看：</span>` +
          `    <div class="diag-empty-actions">` +
          `      <button type="button" class="diag-btn" data-drange="today">切到今天</button>` +
          `      <button type="button" class="diag-btn" data-drange="7d">切到 7 天</button>` +
          `      <button type="button" class="diag-btn" data-drange="all">查看全部</button>` +
          `    </div>` +
          `  </div>` +
          `</td></tr>`;
      } else {
        tbody.innerHTML =
          `<tr><td colspan="5" class="diag-empty">` +
          `  <div class="diag-empty-wrap">` +
          `    <span>当前筛选条件下暂无请求记录。</span>` +
          (diagHasNarrowFilter()
            ? `<div class="diag-empty-actions"><button type="button" class="diag-btn" id="qh-diag-empty-reset">重置全部筛选</button></div>`
            : '') +
          `  </div>` +
          `</td></tr>`;
      }
    } else {
      const scope = diagActiveScope();
      tbody.innerHTML = items
        .map((it) => {
          const key = diagRowKey(it);
          const expanded = diagState.expandedRowKey === key;
          const isDrop = it.diagStatus === 'cache_drop';
          const isComp = it.kind === 'compaction';
          const rowCls = [
            'diag-row-clickable',
            isDrop ? 'diag-row-drop' : isComp ? 'diag-row-comp' : '',
            expanded ? 'diag-row-expanded' : '',
          ]
            .filter(Boolean)
            .join(' ');
          const badge =
            it.diagStatus === 'compaction'
              ? `<span class="diag-tag diag-tag--comp">压缩</span>`
              : it.diagStatus === 'post_compaction'
                ? `<span class="diag-tag diag-tag--post">压缩重建</span>`
                : it.diagStatus === 'cache_drop'
                  ? `<span class="diag-tag diag-tag--drop">掉缓存</span>`
                  : '';
          const platBaseKey = platformBaseKey(it.platform) || String(it.platform || '').trim().toLowerCase();
          const platBadge = scope === 'all' && it.platform
            ? `<span class="diag-src-tag">${platformIconHtml(platBaseKey, 'qh-inline-brand-icon qh-inline-brand-icon--sm')}<span>${escapeHtml(platformBaseDisplayName(platBaseKey))}</span></span>`
            : '';
          const rateStr = it.cacheRate !== null && it.cacheRate !== undefined ? `${(it.cacheRate * 100).toFixed(1)}%` : '--';
          const deltaStr = it.deltaSec !== null && it.deltaSec !== undefined ? `${rateStr} · ${fmtDurSec(it.deltaSec)}` : rateStr;
          const dropSub =
            isDrop && it.prevCacheRate !== null && it.prevCacheRate !== undefined
              ? `<div class="diag-drop-sub qh-num">${Math.round(it.prevCacheRate * 100)}%→${Math.round((it.cacheRate || 0) * 100)}% · 多花 ${escapeHtml(diagFmtCost(it.wasteUsd, { mode: 'exact' }))}</div>`
              : '';

          const rateObj = it.rate && typeof it.rate === 'object' ? it.rate : null;
          const rateLine = rateObj
            ? `单价：入 ${fmtUnitPriceNow(rateObj.in)} / 缓 ${fmtUnitPriceNow(rateObj.cache)} / 出 ${fmtUnitPriceNow(rateObj.out)} 每 1M`
            : '';
          const reasonText = it.offPeakReason ? dsReasonLabel(it.offPeakReason, it.holidayName) : '';
          const subPool = platformSubPoolTag(it.platform);
          let pricePills = subPool
            ? `<span class="diag-price-pill diag-price-pill--tier">${escapeHtml(subPool)}</span>`
            : '';
          if (it.pricingPeriod === 'off_peak') {
            const tip = [reasonText, it.holidayName].filter(Boolean).join(' · ') || 'DeepSeek 闲时时段 5 折';
            pricePills += `<span class="diag-price-pill diag-price-pill--offpeak" tabindex="0" data-qh-tip="${escapeHtml(`闲时 5 折 · ${tip}`)}">闲时 5 折</span>`;
          } else if (it.pricingPeriod === 'peak') {
            pricePills += `<span class="diag-price-pill diag-price-pill--peak" tabindex="0" data-qh-tip="${escapeHtml(reasonText || 'DeepSeek 忙时时段')}">忙时</span>`;
          }
          if (it.longContextApplied === true) {
            const lcLabel = it.longContextThreshold
              ? fmtLongContextThresholdK(it.longContextThreshold)
              : '>272k';
            pricePills += `<span class="diag-price-pill diag-price-pill--long" tabindex="0" data-qh-tip="${escapeHtml(`本次请求触发长上下文阶梯价（${lcLabel}）`)}">${lcLabel}</span>`;
          }
          const costTitle = [rateLine, reasonText ? `时段：${reasonText}` : '', it.holidayName ? `节假日：${it.holidayName}` : '']
            .filter(Boolean)
            .join(' · ');

          let detailHtml = '';
          if (expanded) {
            const ctxChange =
              it.prevCtxTok !== null && it.prevCtxTok !== undefined
                ? `${fmtCompact(it.prevCtxTok)} → ${fmtCompact(it.ctxTok)}`
                : fmtCompact(it.ctxTok);
            const ctxUtil = it.ctxUtilPct ? ` (${it.ctxUtilPct}%${it.ctxLimitTok ? ` / ${fmtCompact(it.ctxLimitTok)}` : ''})` : '';
            const costBreak = `新入 ${diagFmtCost(it.inCostUsd, { mode: 'exact' })} · 缓读 ${diagFmtCost(it.cacheCostUsd, { mode: 'exact' })} · 输出 ${diagFmtCost(it.outCostUsd, { mode: 'exact' })}`;
            detailHtml =
              `<tr class="diag-detail-row"><td colspan="5"><div class="diag-detail-box"><div class="diag-detail-grid">` +
              `<div class="diag-detail-kv"><span class="diag-detail-k">模型与步号</span><span class="diag-detail-v qh-num">${escapeHtml(`${it.model} · #${it.stepIdx ?? 0} · ${fmtTimeShortSec(it.ts)}`)}</span></div>` +
              `<div class="diag-detail-kv"><span class="diag-detail-k">上下文变化 / 占比</span><span class="diag-detail-v qh-num">${escapeHtml(`${ctxChange}${ctxUtil}`)}</span></div>` +
              `<div class="diag-detail-kv"><span class="diag-detail-k">思考 / 正文输出</span><span class="diag-detail-v qh-num">${escapeHtml(`思考 ${fmtCompact(it.thinkTok)} · 正文 ${fmtCompact(it.respTok ?? it.outTok)}`)}</span></div>` +
              `<div class="diag-detail-kv"><span class="diag-detail-k">费用拆解</span><span class="diag-detail-v qh-num">${escapeHtml(costBreak)}</span></div>` +
              (rateLine
                ? `<div class="diag-detail-kv"><span class="diag-detail-k">应用单价（每 1M）</span><span class="diag-detail-v qh-num">${escapeHtml(rateLine.replace(/^单价：/, ''))}</span></div>`
                : '') +
              (it.reqId
                ? `<div class="diag-detail-kv"><span class="diag-detail-k">Request ID</span><span class="diag-detail-v qh-num diag-detail-req-line"><span class="diag-detail-req-id">${escapeHtml(it.reqId)}</span><button type="button" class="diag-mini-btn" data-copy-req="${escapeHtml(it.reqId)}" data-copy-key="${escapeHtml(key)}">${diagState.reqCopiedKey === key ? '已复制' : '复制'}</button></span></div>`
                : '') +
              `</div>` +
              (it.adviceZh ? `<div class="diag-advice-box" data-tone="${isDrop ? 'warn' : 'info'}">${escapeHtml(it.adviceZh)}</div>` : '') +
              `</div></td></tr>`;
          }

          return (
            `<tr class="${rowCls}" data-diag-row="${escapeHtml(key)}">` +
            `  <td class="qh-num diag-td-time">${escapeHtml(fmtTimeShortSec(it.ts))}</td>` +
            `  <td class="diag-td-sess">` +
            `    <div class="diag-sess-title">${escapeHtml(it.title || it.cid || '会话')}${platBadge}${badge}</div>` +
            `    <div class="diag-sess-sub qh-num"><span>${escapeHtml(`${shortDiagModelName(it.model)} · ${it.projectName || '未标注项目'}`)}</span>${pricePills}</div>` +
            `  </td>` +
            `  <td class="qh-num diag-td-num">${escapeHtml(`${fmtCompact(it.inTok)} / ${fmtCompact(it.cacheRead)} / ${fmtCompact(it.outTok)}`)}</td>` +
            `  <td class="qh-num diag-td-num"><div>${escapeHtml(deltaStr)}</div>${dropSub}</td>` +
            `  <td class="qh-num diag-td-num diag-td-cost"><div class="diag-cost-main" tabindex="0" data-tip-kind="diag-cost" data-tip-payload="${escapeHtml(costTitle)}"><strong>${escapeHtml(diagFmtCost(it.costUsd, { mode: 'exact' }))}</strong></div></td>` +
            `</tr>` +
            detailHtml
          );
        })
        .join('');
    }

    if (footZone) {
      const pag = data?.pagination || { page: 1, pageSize: diagState.pageSize, totalItems: 0, totalPages: 1 };
      const deg = Array.isArray(data?.degradedSources) ? data.degradedSources : [];
      const degFoot = deg.length > 0 ? ` · 部分来源降级 (${deg.join(', ')})` : '';
      footZone.innerHTML =
        `<div class="diag-foot-left qh-num">第 ${pag.page} / ${pag.totalPages} 页 · 共 ${pag.totalItems} 条${escapeHtml(degFoot)}</div>` +
        `<div class="diag-foot-right">` +
        `  <select id="qh-diag-pagesize" class="diag-select" aria-label="每页条数">` +
        ALLOWED_PAGE_SIZES.map((n) => `<option value="${n}"${diagState.pageSize === n ? ' selected' : ''}>${n} 条/页</option>`).join('') +
        `  </select>` +
        `  <button type="button" class="diag-btn" data-diag-page="${pag.page - 1}" ${pag.page <= 1 ? 'disabled' : ''}>上一页</button>` +
        `  <button type="button" class="diag-btn" data-diag-page="${pag.page + 1}" ${pag.page >= pag.totalPages ? 'disabled' : ''}>下一页</button>` +
        `</div>`;
    }
  }

  function renderDiagPanel() {
    const scope = diagActiveScope();
    const data = diagState.dataByScope[scope];
    syncDiagHeaderControls();
    const localSec = document.querySelector('.diag-local-sec');
    if (localSec) localSec.classList.toggle('is-loading', Boolean(diagState.loading));
    const kpiZone = document.getElementById('qh-diag-kpi-zone');
    if (kpiZone) kpiZone.setAttribute('aria-busy', diagState.loading ? 'true' : 'false');
    const reqSec = document.querySelector('.diag-req-sec');
    if (reqSec) reqSec.setAttribute('aria-busy', diagState.loading ? 'true' : 'false');
    const errEl = document.getElementById('qh-diag-error');
    if (errEl) {
      const deg = Array.isArray(data?.degradedSources) ? data.degradedSources : [];
      if (diagState.error) {
        errEl.hidden = false;
        errEl.textContent = `诊断加载失败：${diagState.error}`;
      } else if (deg.length > 0) {
        errEl.hidden = false;
        errEl.textContent = `部分数据源降级（${deg.join(', ')}），列表明细可能不完整`;
      } else {
        errEl.hidden = true;
        errEl.textContent = '';
      }
    }
    renderDiagQuotaZone(data);
    renderDiagKpiZone(data?.summary || null);
    renderDiagFacets(data?.facets || null);
    renderDiagTableAndFoot(data);
    if (cursorTipState.activeEl && cursorTipState.activeEl.isConnected === false) hideCursorTip();
  }

  async function loadDiag({ force = false } = {}) {
    const scope = diagActiveScope();
    if (diagState.abortController) {
      try {
        diagState.abortController.abort();
      } catch {}
    }
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    diagState.abortController = ac;
    const seq = ++diagState.fetchSeq;
    diagState.loading = true;
    diagState.error = '';
    const refreshBtn = document.getElementById('qh-diag-refresh');
    if (refreshBtn) refreshBtn.classList.add('spinning');
    renderDiagPanel();

    try {
      const params = new URLSearchParams({
        scope,
        rangePreset: diagState.rangePreset,
        platform: scope === 'all' ? diagState.platform : 'all',
        pool: diagState.pinnedPool,
        status: diagState.status,
        project: diagState.project,
        model: diagState.model,
        sortBy: diagState.sortBy,
        search: diagState.search,
        page: String(diagState.page),
        pageSize: String(diagState.pageSize),
      });
      if (diagState.sinceSec > 0) params.set('sinceSec', String(diagState.sinceSec));
      if (force) params.set('force', '1');

      const res = await apiFetch(
        `/api/hub/diag?${params.toString()}`,
        ac ? { signal: ac.signal } : {},
      );
      const { ok, json, status } = await readApiResponse(res);
      if (seq !== diagState.fetchSeq) return;
      if (!ok || !json || json.ok === false) {
        throw new Error(json?.error || `HTTP ${status}`);
      }
      diagState.dataByScope[scope] = json;
      applySharedFx(json.fx?.rate);
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== diagState.fetchSeq) return;
      diagState.error = err?.message || 'request_failed';
    } finally {
      if (seq === diagState.fetchSeq) {
        diagState.abortController = null;
        diagState.loading = false;
        if (refreshBtn) refreshBtn.classList.remove('spinning');
        renderDiagPanel();
      }
    }
  }

  function resetDiagFilters({ reload = true } = {}) {
    diagState.sinceSec = 0;
    diagState.pinnedWindowKey = '';
    diagState.pinnedWindowLabel = '';
    diagState.pinnedPool = 'all';
    diagState.platform = 'all';
    diagState.project = 'all';
    diagState.model = 'all';
    diagState.status = 'all';
    diagState.search = '';
    diagState.page = 1;
    if (reload) void loadDiag();
  }

  /* ------------------------------------------------------------------ */
  /* Tab 2: Token 统计（三端总览 / GPT / OPC 1:1 chuanban-token-analytics） */
  /* ------------------------------------------------------------------ */

  const SCENARIO_LABELS = {
    tools: '工具调用 (Tools)',
    chat: '对话生成 (Chat)',
    planning: '规划调度 (Planning)',
    subagent: '子 Agent 协作 (Subagent)',
    memory: '记忆与压缩 (Memory)',
    internal: '内部系统 / CLI (Internal)',
  };

  const METRIC_META = {
    weighted: { kpiTitle: '等效成本（默认）', label: '等效成本' },
    total: { kpiTitle: '总 Token 数', label: '总 Token' },
    billable: { kpiTitle: '净增消耗', label: '净增消耗' },
    calls: { kpiTitle: '总调用次数', label: '调用次数' },
  };

  const TA_QUOTA_DISMISSED_KEY = 'qh.taQuotaBarDismissed';

  function readTaQuotaDismissed() {
    try {
      const raw = window.localStorage.getItem(TA_QUOTA_DISMISSED_KEY);
      return raw === '1' || raw === 'true';
    } catch {
      return false;
    }
  }

  function writeTaQuotaDismissed(dismissed) {
    try {
      window.localStorage.setItem(TA_QUOTA_DISMISSED_KEY, dismissed ? '1' : '0');
    } catch {}
  }

  function setTaQuotaDismissed(dismissed) {
    const next = Boolean(dismissed);
    taState.quotaBarDismissed = next;
    writeTaQuotaDismissed(next);
  }

  const taState = {
    range: '30d',
    metric: 'weighted', // weighted | total | billable | calls
    dailyMode: 'heatmap', // heatmap | bars
    tab: 'models', // models | scenarios | projects | conversations
    modelGroup: 'models', // models | pools
    tier: 'all', // all | opc-go | opc-zen
    dates: new Set(),
    pool: '',
    model: '',
    modelPlatform: '',
    modelTier: '',
    project: '',
    projectName: '',
    searchQuery: '',
    projectSort: 'metric',
    convSort: 'metric',
    expandedConvs: new Set(),
    loading: false,
    error: '',
    dataByScope: { all: null, gpt: null, opc: null },
    filterKeyByScope: { all: '', gpt: '', opc: '' },
    fetchSeq: 0,
    cardsSeq: 0,
    abortController: null,
    searchTimer: null,
    // On-demand realtime quota zone (folded by default; zero background polling).
    quotaOpen: false,
    quotaBarDismissed: readTaQuotaDismissed(),
    quotaLoading: false,
    quotaData: null,
    quotaAgyOverview: null,
    quotaFetchedAtMs: 0,
    quotaError: '',
    quotaFetchSeq: 0,
  };

  function resetTokensViewState() {
    if (taState.searchTimer) {
      clearTimeout(taState.searchTimer);
      taState.searchTimer = null;
    }
    if (taState.abortController) {
      try {
        taState.abortController.abort();
      } catch {}
      taState.abortController = null;
    }
    taState.fetchSeq += 1;
    taState.loading = false;
    taState.error = '';
    const refreshBtn = document.getElementById('qh-ta-refresh');
    if (refreshBtn) refreshBtn.classList.remove('spinning');
    taState.range = '30d';
    taState.metric = 'weighted';
    taState.dailyMode = 'heatmap';
    taState.tab = 'models';
    taState.modelGroup = 'models';
    taState.tier = 'all';
    taState.dates = new Set();
    taState.pool = '';
    taState.model = '';
    taState.modelPlatform = '';
    taState.modelTier = '';
    taState.project = '';
    taState.projectName = '';
    taState.searchQuery = '';
    taState.projectSort = 'metric';
    taState.convSort = 'metric';
    taState.expandedConvs = new Set();
    for (const id of ['qh-ta-search', 'qh-ta-search-input']) {
      const inp = document.getElementById(id);
      if (inp) inp.value = '';
    }
    const clearEl = document.getElementById('qh-ta-search-clear');
    if (clearEl) clearEl.hidden = true;
  }

  function taActiveScope() {
    const sub = navState.subTabs.tokens;
    return sub === 'gpt' || sub === 'opc' ? sub : 'all';
  }

  function taFilterKey(scope = taActiveScope()) {
    return [
      taState.range,
      [...taState.dates].sort().join(','),
      taState.pool,
      taState.model,
      taState.modelPlatform,
      taState.modelTier,
      taState.project,
      scope === 'opc' ? taState.tier : '',
    ].join('|');
  }

  function taMetricVal(obj) {
    if (!obj || typeof obj !== 'object') return 0;
    if (taState.metric === 'calls') return Number(obj.calls) || 0;
    if (taState.metric === 'total') return Number(obj.total ?? obj.totalTokens) || 0;
    if (taState.metric === 'billable') return Number(obj.billable ?? obj.netTokens) || 0;
    return Number(obj.weighted) || 0;
  }

  function taFmtMetric(val) {
    return taState.metric === 'calls' ? `${Math.round(Number(val) || 0).toLocaleString()} 次` : fmtTok(val);
  }

  function taCacheRate(obj) {
    if (!obj) return null;
    const i = Number(obj.input) || 0;
    const c = Number(obj.cacheRead) || 0;
    const w = Number(obj.cacheWrite) || 0;
    if (i + c + w > 0) return c / (i + c + w);
    return Number.isFinite(Number(obj.cacheHitRate)) ? Number(obj.cacheHitRate) : null;
  }

  function taSyncControls() {
    const scope = taActiveScope();
    const titleEl = document.getElementById('qh-ta-title');
    if (titleEl) {
      titleEl.textContent = scope === 'all' ? 'Token 统计 · 三端总览' : 'Token 统计';
    }

    const tierGroup = document.getElementById('qh-ta-tier-group');
    if (tierGroup) {
      tierGroup.hidden = scope !== 'opc';
      for (const btn of tierGroup.querySelectorAll('[data-tatier]')) {
        btn.classList.toggle('active', btn.dataset.tatier === taState.tier);
      }
    }

    for (const btn of document.querySelectorAll('#qh-ta-range-group [data-tarange]')) {
      btn.classList.toggle('active', btn.dataset.tarange === taState.range);
    }
    for (const btn of document.querySelectorAll('#qh-ta-metric-group [data-tametric]')) {
      btn.classList.toggle('active', btn.dataset.tametric === taState.metric);
    }
    for (const btn of document.querySelectorAll('#qh-ta-dmode-group [data-dmode]')) {
      btn.classList.toggle('active', btn.dataset.dmode === taState.dailyMode);
    }
    for (const btn of document.querySelectorAll('#qh-ta-breakdown-tabs [data-tatab]')) {
      btn.classList.toggle('active', btn.dataset.tatab === taState.tab);
    }
    taRenderQuotaZone();
  }

  function taQuotaNumOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function taQuotaIsoToSec(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    const ms = Date.parse(String(v || ''));
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  }

  function taQuotaTone(remPct) {
    const raw = taQuotaNumOrNull(remPct);
    if (raw === null) return 'muted';
    const n = Math.round(raw);
    if (n <= 10) return 'crit';
    if (n <= 25) return 'warn';
    return 'ok';
  }

  function taQuotaWindowSec(explicit, labelHint) {
    const ws = Number(explicit);
    if (Number.isFinite(ws) && ws > 0) return Math.round(ws);
    const hay = String(labelHint || '').toLowerCase();
    if (/月|30d|month/.test(hay)) return 2592000;
    if (/周|7d|week/.test(hay)) return 604800;
    if (/5h|5\s*小时|five.?hour/.test(hay)) return 18000;
    return 0;
  }

  function taQuotaParseMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
    }
    const ms = Date.parse(String(value || ''));
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  function taQuotaResolveFetchedAtMs(data, agyOverview, overviewJson) {
    const scope = taActiveScope();
    const candidates = [];
    const push = (value) => {
      const ms = taQuotaParseMs(value);
      if (ms > 0) candidates.push(ms);
    };
    push(data?.fetchedAt);
    push(data?.observedAt);
    push(data?.staleAt);
    push(overviewJson?.fetchedAt);
    push(agyOverview?.fetchedAt);
    push(agyOverview?.updatedAt);
    if (scope === 'all' || scope === 'gpt') {
      push(data?.gpt?.observedAt);
      push(data?.gpt?.staleAt);
    }
    if (scope === 'all' || scope === 'opc') {
      push(data?.opc?.go?.observedAt);
      push(data?.opc?.go?.staleAt);
      push(data?.opc?.zen?.observedAt);
      push(data?.opc?.zen?.staleAt);
    }
    return candidates.length ? candidates[0] : Date.now();
  }

  function taQuotaClock(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '--:--';
    const g = new Date(n + 8 * 3600 * 1000);
    if (Number.isNaN(g.getTime())) return '--:--';
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(g.getUTCHours())}:${pad(g.getUTCMinutes())}`;
  }

  function taQuotaDerivePoolKey(platform, rawPoolKey, subPool, title) {
    const pk = String(rawPoolKey || '').trim();
    if (pk) return pk;
    if (platform === 'gpt') return 'GPT';
    if (platform === 'opc') {
      if (subPool === 'Go' || subPool === 'Zen') return `OPC · ${subPool}`;
      const text = String(title || '');
      if (/\bgo\b/i.test(text)) return 'OPC · Go';
      if (/\bzen\b/i.test(text)) return 'OPC · Zen';
      return '';
    }
    if (platform === 'agy') {
      const text = String(title || '');
      if (/gemini/i.test(text)) return 'Gemini';
      if (/claude/i.test(text)) return 'Claude';
    }
    return '';
  }

  function taQuotaNormalizeCard(card) {
    if (!card || typeof card !== 'object') return null;
    const platform = String(card.platform || '').toLowerCase();
    const rawTitle = card.title || platformBaseDisplayName(platform) || '';
    const bars = (Array.isArray(card.bars) ? card.bars : []).map((b) => {
      if (!b || typeof b !== 'object') return null;
      const label = String(b.label || '限额');
      const shortLabel =
        b.shortLabel ||
        (/月/.test(label) ? '月' : /周/.test(label) ? '周' : /5h/i.test(label) ? '5h' : label);
      const resetSec =
        b.resetSec !== undefined && b.resetSec !== null
          ? Number(b.resetSec) || 0
          : taQuotaIsoToSec(b.resetAt || b.resetsAt);
      return {
        label,
        shortLabel,
        remPct: taQuotaNumOrNull(b.remPct),
        resetSec,
        windowSec: taQuotaWindowSec(b.windowSec, `${shortLabel} ${label}`),
        locked: Boolean(b.locked),
      };
    }).filter(Boolean);
    return {
      platform,
      poolKey: taQuotaDerivePoolKey(platform, card.poolKey, String(card.subPool || ''), rawTitle),
      title: formalizePlatformPoolTitle(rawTitle),
      subPool: String(card.subPool || ''),
      tierBadge: String(card.tierBadge || ''),
      available: card.available !== false,
      stale: Boolean(card.stale),
      unavailableReason: String(card.unavailableReason || ''),
      resetCardBadge: String(card.resetCardBadge || ''),
      bars,
      zenSummary: card.zenSummary && typeof card.zenSummary === 'object' ? card.zenSummary : null,
    };
  }

  function taQuotaBuildGptCard(data) {
    const gpt = data?.gpt;
    if (!gpt || typeof gpt !== 'object') return null;
    const ok = Boolean(gpt.ok);
    const resetCards = Array.isArray(data?.resetCards) ? data.resetCards : [];
    const activeResetCount = resetCards.filter(
      (card) =>
        card &&
        card.status === 'active' &&
        !card.expired &&
        (!card.expiresAt || Date.parse(card.expiresAt) > Date.now()),
    ).length;
    const rem5h = ok ? taQuotaNumOrNull(gpt.rem5h) : null;
    const rem7d = ok ? taQuotaNumOrNull(gpt.rem7d) : null;
    const weeklyExhausted = ok && rem7d !== null && rem7d <= 0;
    return taQuotaNormalizeCard({
      platform: 'gpt',
      poolKey: 'GPT',
      title: 'Codex',
      available: ok,
      stale: Boolean(ok && gpt.stale),
      unavailableReason: ok ? '' : gpt.error || '',
      resetCardBadge: activeResetCount > 0 ? `${activeResetCount} 张重置卡` : '',
      bars: ok
        ? [
            {
              label: '5h 限额',
              shortLabel: '5h',
              remPct: rem5h,
              resetSec: taQuotaIsoToSec(gpt.reset5hAt),
              windowSec: 18000,
              locked: weeklyExhausted,
            },
            {
              label: '周限额',
              shortLabel: '周',
              remPct: rem7d,
              resetSec: taQuotaIsoToSec(gpt.reset7dAt),
              windowSec: 604800,
              locked: false,
            },
          ]
        : [],
    });
  }

  function taQuotaBuildOpcCards(data) {
    const opc = data?.opc || null;
    const go = opc?.go || null;
    const zen = opc?.zen || null;
    const cards = [];
    if (go && typeof go === 'object') {
      const ok = Boolean(go.ok);
      const readWin = (win, windowSec) => {
        if (!ok || !win || typeof win !== 'object') return { remPct: null, resetSec: 0, windowSec };
        return {
          remPct: taQuotaNumOrNull(win.remPct),
          resetSec: taQuotaIsoToSec(win.resetsAt ?? win.resetAt),
          windowSec,
        };
      };
      const rolling = readWin(go.rolling, 18000);
      const weekly = readWin(go.weekly, 604800);
      const monthly = readWin(go.monthly, 2592000);
      const weeklyExhausted = ok && weekly.remPct !== null && weekly.remPct <= 0;
      cards.push(
        taQuotaNormalizeCard({
          platform: 'opc',
          poolKey: 'OPC · Go',
          title: 'OpenCode',
          subPool: 'Go',
          available: ok,
          stale: Boolean(ok && go.stale),
          unavailableReason: ok ? '' : go.error || '',
          bars: ok
            ? [
                { label: '5h 限额', shortLabel: '5h', remPct: rolling.remPct, resetSec: rolling.resetSec, windowSec: 18000, locked: weeklyExhausted },
                { label: '周限额', shortLabel: '周', remPct: weekly.remPct, resetSec: weekly.resetSec, windowSec: 604800, locked: false },
                { label: '月限额', shortLabel: '月', remPct: monthly.remPct, resetSec: monthly.resetSec, windowSec: 2592000, locked: weeklyExhausted },
              ]
            : [],
        }),
      );
    }
    if (zen && typeof zen === 'object') {
      const ok = Boolean(zen.ok);
      cards.push(
        taQuotaNormalizeCard({
          platform: 'opc',
          poolKey: 'OPC · Zen',
          title: 'OpenCode',
          subPool: 'Zen',
          available: ok,
          stale: Boolean(ok && zen.stale),
          unavailableReason: ok ? '' : zen.error || '',
          bars: [],
          zenSummary: {
            ok,
            stale: Boolean(zen.stale),
            todaySteps: zen.todaySteps ?? null,
            weeklySteps: zen.weeklySteps ?? null,
            monthlySteps: zen.monthlySteps ?? null,
            todayTokens: zen.todayTokens ?? null,
            weeklyTokens: zen.weeklyTokens ?? null,
            monthlyTokens: zen.monthlyTokens ?? null,
          },
        }),
      );
    }
    return cards.filter(Boolean);
  }

  function taQuotaAgyCardsFromPoolMap(pools, meta = {}) {
    const out = [];
    if (!pools || typeof pools !== 'object') return out;
    const stale = Boolean(meta.stale);
    const banked = Math.max(0, Math.floor(Number(meta.bankedResetsCount) || 0));
    const readWin = (win, windowSec) => {
      if (!win || typeof win !== 'object' || win.available === false) return { remPct: null, resetSec: 0, windowSec };
      const wsMs = Number(win.windowMs);
      const wsSec = Number(win.windowSec);
      return {
        remPct: taQuotaNumOrNull(win.remPct),
        resetSec: taQuotaIsoToSec(win.resetAt ?? win.resetsAt ?? win.resetSec),
        windowSec: Number.isFinite(wsMs) && wsMs > 0
          ? Math.round(wsMs / 1000)
          : Number.isFinite(wsSec) && wsSec > 0
            ? Math.round(wsSec)
            : windowSec,
      };
    };
    for (const [key, poolKey, title] of [
      ['gemini', 'Gemini', 'Antigravity · Gemini'],
      ['claude', 'Claude', 'Antigravity · Claude & GPT'],
    ]) {
      const pool = pools[key];
      if (!pool || typeof pool !== 'object') continue;
      const w5 = readWin(pool.windows?.['5h'], 18000);
      const w7 = readWin(pool.windows?.['7d'], 604800);
      const available = w5.remPct !== null || w7.remPct !== null;
      const card = taQuotaNormalizeCard({
        platform: 'agy',
        poolKey,
        title,
        available,
        stale,
        unavailableReason: available ? '' : String(meta.unavailableReason || ''),
        resetCardBadge: banked > 0 ? `储备重置 ${banked} 次` : '',
        bars: [
          {
            label: '5h 限额',
            shortLabel: '5h',
            remPct: w5.remPct,
            resetSec: w5.resetSec,
            windowSec: w5.windowSec || 18000,
            locked: false,
          },
          {
            label: '周限额',
            shortLabel: '周',
            remPct: w7.remPct,
            resetSec: w7.resetSec,
            windowSec: w7.windowSec || 604800,
            locked: false,
          },
        ],
      });
      if (card) out.push(card);
    }
    return out;
  }

  function taQuotaAgyOverviewCards() {
    const agy = taState.quotaAgyOverview;
    if (!agy || typeof agy !== 'object' || !agy.pools || typeof agy.pools !== 'object') return [];
    return taQuotaAgyCardsFromPoolMap(agy.pools, {
      stale: Boolean(agy.stale),
      bankedResetsCount: agy.bankedResetsCount,
    });
  }

  function taQuotaAgyCardsFromPayload(data) {
    const raw = data?.agy;
    const out = [];
    const rawStale = Boolean(raw && typeof raw === 'object' ? raw.stale : false);
    const pushCard = (c) => {
      const n = taQuotaNormalizeCard(
        c && typeof c === 'object' ? { platform: 'agy', ...c, stale: Boolean(rawStale || c.stale) } : null,
      );
      if (n) out.push(n);
    };
    if (Array.isArray(raw)) {
      raw.forEach(pushCard);
      return out;
    }
    if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.quotaCards)) {
        raw.quotaCards.forEach(pushCard);
        return out;
      }
      if (Array.isArray(raw.cards)) {
        raw.cards.forEach(pushCard);
        return out;
      }
      if (raw.pools && typeof raw.pools === 'object') {
        out.push(
          ...taQuotaAgyCardsFromPoolMap(raw.pools, {
            stale: rawStale,
            bankedResetsCount: raw.bankedResetsCount,
          }),
        );
      }
    }
    return out;
  }

  function taQuotaDiagCardsByPlatform(platforms) {
    if (typeof diagState === 'undefined' || !diagState?.dataByScope) return [];
    const wanted = new Set(platforms);
    const scopes = [diagState.dataByScope.all, diagState.dataByScope[diagActiveScope()]];
    for (const payload of scopes) {
      const cards = Array.isArray(payload?.quotaCards) ? payload.quotaCards : [];
      const matched = cards
        .filter((c) => wanted.has(String(c?.platform || '').toLowerCase()))
        .map((c) => taQuotaNormalizeCard(c))
        .filter(Boolean);
      if (matched.length) return matched;
    }
    return [];
  }

  function taQuotaDiagAgyCards() {
    return taQuotaDiagCardsByPlatform(['agy']);
  }

  function taQuotaPayloadCards(data) {
    const list = Array.isArray(data?.quotaCards) ? data.quotaCards : Array.isArray(data?.cards) ? data.cards : [];
    return list.map((c) => taQuotaNormalizeCard(c)).filter(Boolean);
  }

  function taQuotaCardsForScope(scope) {
    const data = taState.quotaData;
    if (!data || typeof data !== 'object') return [];
    const generic = taQuotaPayloadCards(data);
    const genericOf = (platform) => generic.filter((c) => String(c.platform || '').toLowerCase() === platform);
    const cards = [];
    if (scope === 'all') {
      let agy = [];
      if (taState.quotaAgyOverview && typeof taState.quotaAgyOverview === 'object') {
        agy = taQuotaAgyOverviewCards();
      } else {
        agy = taQuotaAgyCardsFromPayload(data);
        if (!agy.length) agy = genericOf('agy');
        if (!agy.length) agy = taQuotaDiagAgyCards();
      }
      cards.push(...agy);
    }
    if (scope === 'all' || scope === 'gpt') {
      let gptCard = taQuotaBuildGptCard(data);
      if (!gptCard) gptCard = genericOf('gpt')[0] || null;
      if (!gptCard) gptCard = taQuotaDiagCardsByPlatform(['gpt'])[0] || null;
      if (gptCard) cards.push(gptCard);
    }
    if (scope === 'all' || scope === 'opc') {
      let opcCards = taQuotaBuildOpcCards(data);
      if (!opcCards.length) opcCards = genericOf('opc');
      if (!opcCards.length) opcCards = taQuotaDiagCardsByPlatform(['opc']);
      cards.push(...opcCards);
    }
    return cards;
  }

  function taQuotaLowestRemaining(scope) {
    let min = null;
    for (const card of taQuotaCardsForScope(scope)) {
      if (card.available === false) continue;
      for (const b of card.bars || []) {
        if (b.locked) continue;
        const n = taQuotaNumOrNull(b.remPct);
        if (n === null) continue;
        const rounded = Math.round(n);
        if (min === null || rounded < min) min = rounded;
      }
    }
    return min;
  }

  function taQuotaCardShortName(card) {
    const platform = String(card.platform || '').toLowerCase();
    if (platform === 'gpt') return 'Codex';
    if (platform === 'opc') return card.subPool ? `OpenCode ${card.subPool}` : formalizePlatformPoolTitle(card.title || 'OpenCode');
    if (platform === 'agy') {
      const poolKey = String(card.poolKey || '').trim();
      if (poolKey) return formalizePlatformPoolTitle(poolKey);
      const title = formalizePlatformPoolTitle(card.title || '');
      const match = title.match(/·\s*(.+)$/);
      return match ? match[1].trim() : title || 'Antigravity';
    }
    return formalizePlatformPoolTitle(card.title || platformBaseDisplayName(platform));
  }

  function taQuotaCardMainBar(card) {
    const bars = Array.isArray(card?.bars) ? card.bars : [];
    if (!bars.length) return null;
    const week = bars.find((b) => /周|7d|week/i.test(`${b.shortLabel || ''} ${b.label || ''}`));
    if (week) return week;
    const fiveHour = bars.find((b) => /5h|5\s*小时|five.?hour/i.test(`${b.shortLabel || ''} ${b.label || ''}`));
    if (fiveHour) return fiveHour;
    return bars[0];
  }

  function taQuotaSnapshotText(scope) {
    const cards = taQuotaCardsForScope(scope);
    const parts = [];
    for (const card of cards) {
      const name = taQuotaCardShortName(card);
      const mainBar = taQuotaCardMainBar(card);
      if (mainBar) {
        const pct = taQuotaNumOrNull(mainBar.remPct);
        const pctText = mainBar.locked || pct === null ? '--' : `${Math.round(pct)}%`;
        const lbl = mainBar.shortLabel || mainBar.label || '限额';
        const staleTag = card.stale ? '（缓存）' : '';
        parts.push(`${name} ${lbl} ${pctText}${staleTag}`);
      } else if (card.zenSummary) {
        const z = card.zenSummary;
        const stale = Boolean(card.stale || z.stale);
        const statusText = !z.ok ? '离线' : stale ? '缓存' : '在线';
        parts.push(`${name} ${statusText}`);
      } else if (card.available === false) {
        parts.push(`${name} 未连接`);
      }
    }
    if (!parts.length) return '暂无可用实时配额';
    return parts.join(' · ');
  }

  function taUpdateQuotaToggleBtn() {
    const btn = document.getElementById('qh-ta-quota-toggle');
    if (!btn) return;
    const open = Boolean(taState.quotaOpen);
    const activeVal = open ? '1' : '0';
    btn.dataset.active = activeVal;
    btn.setAttribute('data-active', activeVal);
    const expandedVal = open ? 'true' : 'false';
    btn.dataset.expanded = expandedVal;
    btn.setAttribute('aria-expanded', expandedVal);
    let dot = null;
    try {
      dot = btn.querySelector?.('.ta-quota-pill-dot') || null;
    } catch {}
    if (!dot) {
      try {
        dot = document.querySelector?.('#qh-ta-quota-toggle .ta-quota-pill-dot') || null;
      } catch {}
    }
    if (dot) {
      const tone = taState.quotaData ? taQuotaTone(taQuotaLowestRemaining(taActiveScope())) : 'muted';
      dot.dataset.tone = tone;
      dot.setAttribute('data-tone', tone);
    }
  }

  function taQuotaRestBarHtml() {
    const hasData = Boolean(taState.quotaData);
    const sub = hasData
      ? `${escapeHtml(taQuotaSnapshotText(taActiveScope()))}（${escapeHtml(taQuotaClock(taState.quotaFetchedAtMs))} 手动快照）`
      : '可选按需 · 仅手动点击时查询当前作用域实时配额（默认纯离线零请求）';
    const errHtml =
      taState.quotaError && !taState.quotaLoading
        ? `<span class="ta-q-rest-err">查询失败：${escapeHtml(taState.quotaError)}</span>`
        : '';
    const actions = hasData
      ? `<button type="button" class="ta-q-btn" data-ta-quota-action="expand">展开详情</button>` +
        `<button type="button" class="ta-q-btn" data-ta-quota-action="dismiss">隐藏</button>`
      : `<button type="button" class="ta-q-btn" data-ta-quota-action="query">查询实时配额</button>` +
        `<button type="button" class="ta-q-btn" data-ta-quota-action="dismiss">隐藏</button>`;
    return (
      `<div class="ta-q-rest-bar">` +
      `<div class="ta-q-rest-left"><span class="ta-q-rest-title">官方实时配额</span><span class="ta-q-rest-sub">${sub}</span>${errHtml}</div>` +
      `<div class="ta-q-actions">${actions}</div>` +
      `</div>`
    );
  }

  function renderTaQuotaCard(card) {
    const nowSec = Math.floor(Date.now() / 1000);
    const platform = String(card.platform || '').toLowerCase();
    const icon = platformIconHtml(platform, 'qh-inline-brand-icon qh-inline-brand-icon--sm');
    const title = formalizePlatformPoolTitle(card.title || platformBaseDisplayName(platform) || '配额');
    const subPool = card.subPool ? `<span class="ta-q-subpool-tag">${escapeHtml(card.subPool)}</span>` : '';
    const tierBadge = card.tierBadge ? `<span class="ta-q-badge">${escapeHtml(card.tierBadge)}</span>` : '';
    const staleBadge = card.stale ? `<span class="ta-q-badge ta-q-badge-stale">缓存</span>` : '';
    const headRightParts = [];
    if (staleBadge) headRightParts.push(staleBadge);
    if (card.resetCardBadge) {
      headRightParts.push(`<span class="ta-q-reset-chip qh-num">${escapeHtml(card.resetCardBadge)}</span>`);
    }
    const headRight = headRightParts.length
      ? `<div class="ta-q-head-right">${headRightParts.join('')}</div>`
      : '';
    const barsHtml =
      card.available === false
        ? ''
        : (card.bars || [])
            .filter((b) => {
              if (!b) return false;
              const rem = taQuotaNumOrNull(b.remPct);
              const resetSec = Number(b.resetSec) || 0;
              if (b.locked) return true;
              return !(rem === null && !(resetSec > 0));
            })
            .map((b) => {
              const pctNum = taQuotaNumOrNull(b.remPct);
              const pct = pctNum === null ? null : Math.round(pctNum);
              const tone = taQuotaTone(pct);
              const pctText = b.locked || pct === null ? '--' : `${pct}%`;
              const resetSec = Number(b.resetSec) || 0;
              const resetRight = b.locked
                ? '周额度已用完'
                : resetSec > 0
                  ? fmtCountdownFromSec(resetSec, nowSec)
                  : pct !== null && pct >= 100
                    ? '满额未计时'
                    : '暂不可用';
              const fillWidth = b.locked || pct === null || pct <= 0 ? 0 : Math.min(100, Math.max(2, pct));
              const windowSec = taQuotaWindowSec(b.windowSec, `${b.shortLabel || ''} ${b.label || ''}`);
              let markerHtml = '';
              let forecastHtml = '';
              if (resetSec > nowSec && windowSec > 0) {
                const markerPct = Math.max(
                  0,
                  Math.min(100, Math.round(((resetSec - nowSec) / windowSec) * 1000) / 10),
                );
                markerHtml = `<span class="ta-q-marker" style="left:${markerPct}%"></span>`;
                if (pct !== null && !b.locked) {
                  let pace = 'ok';
                  let paceText = '节奏够用';
                  if (pct < markerPct) {
                    if (pct >= markerPct * 0.75) {
                      pace = 'warn';
                      paceText = '消耗偏快';
                    } else {
                      pace = 'crit';
                      paceText = '预计提前用完';
                    }
                  }
                  forecastHtml = `<div class="ta-q-forecast" data-pace="${pace}">${paceText} · 时间标线 ${markerPct}%</div>`;
                }
              }
              return (
                `<div class="ta-q-bar-row">` +
                `<div class="ta-q-bar-top"><span class="ta-q-bar-lbl">${escapeHtml(b.label || '限额')}</span>` +
                `<span class="ta-q-bar-right qh-num"><strong class="ta-q-bar-pct" data-tone="${tone}">${escapeHtml(pctText)}</strong><span class="ta-q-bar-cd">${escapeHtml(resetRight)}</span></span></div>` +
                `<div class="ta-q-bar-track"><div class="ta-q-bar-fill" data-tone="${tone}" style="width:${fillWidth}%"></div>${markerHtml}</div>` +
                forecastHtml +
                `</div>`
              );
            })
            .join('');
    let zenHtml = '';
    if (card.zenSummary && typeof card.zenSummary === 'object') {
      const z = card.zenSummary;
      const fmtSteps = (v) =>
        v === null || v === undefined || !Number.isFinite(Number(v)) ? '--' : Number(v).toLocaleString();
      const fmtT = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '--' : fmtTok(v));
      const cells = [
        ['今日 Step', fmtSteps(z.todaySteps)],
        ['7 天 Step', fmtSteps(z.weeklySteps)],
        ['30 天 Step', fmtSteps(z.monthlySteps)],
        ['今日 Token', fmtT(z.todayTokens)],
        ['7 天 Token', fmtT(z.weeklyTokens)],
        ['30 天 Token', fmtT(z.monthlyTokens)],
      ];
      const stale = Boolean(card.stale || z.stale);
      const status = z.ok ? (stale ? 'Zen 缓存（已陈旧）' : 'Zen CLI 在线') : 'Zen CLI 离线';
      zenHtml =
        `<div class="ta-q-card-note">${escapeHtml(status)}</div>` +
        `<div class="ta-q-zen-grid qh-num">` +
        cells
          .map(([label, value]) => `<div class="ta-q-zen-cell"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`)
          .join('') +
        `</div>`;
    }
    const noteHtml =
      card.available === false
        ? `<div class="ta-q-card-note">暂未连接${card.unavailableReason ? `（${escapeHtml(card.unavailableReason)}）` : ''}</div>`
        : '';
    const poolKey = String(card.poolKey || '').trim();
    const poolActive = Boolean(poolKey && taState.pool === poolKey);
    const poolAttr = poolKey ? ` data-ta-quota-pool="${escapeHtml(poolKey)}"` : '';
    return (
      `<div class="ta-q-card${poolActive ? ' is-pool-active' : ''}" data-platform="${escapeHtml(platform)}"${poolAttr}>` +
      `<div class="ta-q-head"><div class="ta-q-title-wrap">${icon}<span class="ta-q-name">${escapeHtml(title)}</span>${subPool}${tierBadge}</div>${headRight}</div>` +
      barsHtml +
      noteHtml +
      zenHtml +
      `</div>`
    );
  }

  function taQuotaOpenHtml() {
    const clock = taQuotaClock(taState.quotaFetchedAtMs);
    const meta = taState.quotaLoading
      ? '正在查询实时配额…'
      : taState.quotaData
        ? `手动快照 ${clock}`
        : '尚未查询';
    const head =
      `<div class="ta-q-sec-bar">` +
      `<div class="ta-q-sec-left"><h3 class="ta-q-sec-title">官方实时模型池额度</h3><span class="ta-q-sec-meta qh-num">${escapeHtml(meta)}</span></div>` +
      `<div class="ta-q-actions"><button type="button" class="ta-q-btn" data-ta-quota-action="refresh"${taState.quotaLoading ? ' disabled' : ''}>刷新配额</button>` +
      `<button type="button" class="ta-q-btn" data-ta-quota-action="collapse">收起</button></div>` +
      `</div>`;
    let body = '';
    const hasData = Boolean(taState.quotaData);
    if (taState.quotaError && hasData) {
      const cards = taQuotaCardsForScope(taActiveScope());
      const gridHtml = cards.length
        ? `<div class="ta-q-grid">${cards.map((c) => renderTaQuotaCard(c)).join('')}</div>`
        : `<div class="ta-q-note">当前作用域暂无实时配额数据。</div>`;
      body =
        `<div class="ta-q-note is-error" role="status">实时配额查询失败：${escapeHtml(taState.quotaError)}（以下展示上次成功快照）</div>` +
        gridHtml;
    } else if (taState.quotaLoading) {
      body = `<div class="ta-q-note">正在查询实时配额，请稍候…</div>`;
    } else if (taState.quotaError) {
      body = `<div class="ta-q-note is-error" role="status">实时配额查询失败：${escapeHtml(taState.quotaError)}</div>`;
    } else if (!taState.quotaData) {
      body = `<div class="ta-q-note">尚未查询实时配额，点击「刷新配额」按需读取当前作用域快照。</div>`;
    } else {
      const cards = taQuotaCardsForScope(taActiveScope());
      body = cards.length
        ? `<div class="ta-q-grid">${cards.map((c) => renderTaQuotaCard(c)).join('')}</div>`
        : `<div class="ta-q-note">当前作用域暂无实时配额数据。</div>`;
    }
    return head + body;
  }

  function taRenderQuotaZone() {
    taUpdateQuotaToggleBtn();
    const section = document.getElementById('qh-ta-quota-section');
    if (!section) return;
    if (!taState.quotaOpen && taState.quotaBarDismissed) {
      section.hidden = true;
      section.innerHTML = '';
      return;
    }
    section.hidden = false;
    section.innerHTML = taState.quotaOpen ? taQuotaOpenHtml() : taQuotaRestBarHtml();
  }

  async function loadTaQuota({ force = false } = {}) {
    if (taState.quotaLoading && !force) return;
    const seq = ++taState.quotaFetchSeq;
    taState.quotaLoading = true;
    taState.quotaError = '';
    taRenderQuotaZone();
    const qs = force ? '?force=1' : '';
    const scope = taActiveScope();
    try {
      const quotaPromise = apiFetch(`/api/quota${qs}`).then((res) => readApiResponse(res));
      const overviewPromise =
        scope === 'all'
          ? apiFetch(`/api/hub/overview${qs}`)
              .then((res) => readApiResponse(res))
              .catch(() => null)
          : Promise.resolve(null);
      const [quotaRes, overviewRes] = await Promise.all([quotaPromise, overviewPromise]);
      if (seq !== taState.quotaFetchSeq) return;
      const { ok, json, status } = quotaRes;
      if (!ok || !json || json.ok === false) {
        throw new Error(json?.error || `HTTP ${status}`);
      }
      const overviewJson =
        overviewRes && overviewRes.ok && overviewRes.json && overviewRes.json.ok !== false
          ? overviewRes.json
          : null;
      const agyOverview = overviewJson?.platforms?.agy;
      if (agyOverview && typeof agyOverview === 'object') {
        taState.quotaAgyOverview = agyOverview;
      }
      taState.quotaData = json;
      taState.quotaFetchedAtMs = taQuotaResolveFetchedAtMs(json, agyOverview, overviewJson);
    } catch (err) {
      if (seq !== taState.quotaFetchSeq) return;
      taState.quotaError = err?.message || 'request_failed';
    } finally {
      if (seq === taState.quotaFetchSeq) {
        taState.quotaLoading = false;
        taRenderQuotaZone();
      }
    }
  }

  function taRenderActiveFilters() {
    const bar = document.getElementById('qh-ta-active-filters');
    if (!bar) return;
    const chips = [];
    const sortedDates = [...taState.dates].sort();
    if (sortedDates.length > 0) {
      const label = sortedDates.length > 2 ? `日期：${sortedDates[0]} 等 ${sortedDates.length} 天` : `日期：${sortedDates.join('、')}`;
      chips.push({ kind: 'date', label });
    }
    if (taState.pool) chips.push({ kind: 'pool', label: `配额池：${formalizePlatformPoolTitle(taState.pool)}` });
    if (taState.model) chips.push({ kind: 'model', label: `模型：${taState.model}` });
    if (taState.project) chips.push({ kind: 'project', label: `项目：${taState.projectName || taState.project}` });
    if (chips.length === 0) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML =
      `<span class="ta-filters-label">当前联动筛选</span>` +
      chips.map((c) => `<button type="button" class="ta-filter-chip" data-ta-clear="${c.kind}">${escapeHtml(c.label)} ×</button>`).join('') +
      `<button type="button" class="ta-filter-clear-all" data-ta-clear="all">${chips.length > 1 ? '清除全部筛选' : '清除'}</button>`;
  }

  function taRenderKpis(kpi) {
    const grid = document.getElementById('qh-ta-kpi-grid');
    if (!grid) return;
    if (!kpi) {
      grid.innerHTML = '';
      return;
    }
    const primaryVal = taMetricVal(kpi);
    const primaryStr = taState.metric === 'calls' ? Math.round(primaryVal).toLocaleString() : fmtTok(primaryVal);
    const totalInput =
      (Number(kpi.inputTokens) || 0) +
      (Number(kpi.cacheReadTokens) || 0) +
      (Number(kpi.cacheWriteTokens) || 0);
    const rate = Number(kpi.cacheHitRate) || 0;
    const rateTone =
      totalInput === 0 ? '' : rate >= 0.7 ? 'good' : rate >= 0.4 ? 'warn' : 'low';
    const peak = (kpi.peakByMetric && kpi.peakByMetric[taState.metric]) || kpi.peakDay;
    const peakLine = peak
      ? `峰值 <strong>${escapeHtml(taFmtMetric(taMetricVal(peak)))}</strong>（${escapeHtml(peak.date)}）`
      : '暂无单日峰值';

    grid.innerHTML = `
      <div class="ta-kpi-card">
        <div class="ta-kpi-label"><span>${escapeHtml(METRIC_META[taState.metric].kpiTitle)}</span><span class="ta-kpi-help-dot" tabindex="0" data-tip-kind="metric" data-metric="${taState.metric}" aria-label="口径说明">?</span></div>
        <div class="ta-kpi-main-row">
          <div class="ta-kpi-value qh-num"><span>${escapeHtml(primaryStr)}</span>${taState.metric === 'calls' ? '<span class="ta-kpi-unit">次</span>' : ''}</div>
          <div class="ta-kpi-cost-pill"><span class="ta-kpi-cost-lbl">API 参考价</span><span class="qh-num">≈ ${escapeHtml(fmtMoney(kpi.costUsd))}</span></div>
        </div>
        <div class="ta-kpi-meta qh-num">新入 <strong>${fmtTok(kpi.inputTokens)}</strong> · 缓读 <strong>${fmtTok(kpi.cacheReadTokens)}</strong> · 输出 <strong>${fmtTok(kpi.outputTokens)}</strong></div>
      </div>
      <div class="ta-kpi-card">
        <div class="ta-kpi-label"><span>平均缓存命中率</span><span class="ta-kpi-help-dot" tabindex="0" data-tip-kind="cache-hit" aria-label="缓存命中率说明">?</span></div>
        <div class="ta-kpi-value qh-num" data-tone="${rateTone}">${totalInput > 0 ? fmtPct(rate) : '--'}</div>
        <div class="ta-kpi-meta qh-num">总输入 <strong>${fmtTok(totalInput)}</strong> · 思考 <strong>${fmtTok(kpi.thinkingTokens)}</strong></div>
      </div>
      <div class="ta-kpi-card">
        <div class="ta-kpi-label"><span>活跃天数 &amp; 单日峰值</span></div>
        <div class="ta-kpi-value qh-num"><span>${kpi.activeDays || 0}</span><span class="ta-kpi-unit">/ ${kpi.windowDays || 1} 天</span></div>
        <div class="ta-kpi-meta qh-num">${peakLine}</div>
      </div>
      <div class="ta-kpi-card">
        <div class="ta-kpi-label"><span>归因覆盖范围</span></div>
        <div class="ta-kpi-value qh-num"><span>${Number(kpi.conversations || 0).toLocaleString()}</span><span class="ta-kpi-unit">主会话</span></div>
        <div class="ta-kpi-meta qh-num">覆盖 <strong>${kpi.projectCount || 0}</strong> 项目 · <strong>${kpi.subagentConversations || 0}</strong> 子 Agent · <strong>${Number(kpi.calls || 0).toLocaleString()}</strong> 次调用</div>
      </div>
    `;
  }

  function taRenderDailyTrend(view) {
    const days = Array.isArray(view?.daily) ? view.daily : [];
    const kpi = view?.kpi || {};
    const hmWrap = document.getElementById('qh-ta-heatmap-wrap');
    const barsWrap = document.getElementById('qh-ta-bars-wrap');
    if (hmWrap) hmWrap.hidden = taState.dailyMode !== 'heatmap';
    if (barsWrap) barsWrap.hidden = taState.dailyMode !== 'bars';

    const hasSelectedDates = taState.dates.size > 0;
    const active26w = days.filter((d) => (d.calls || 0) > 0 || taMetricVal(d) > 0).length;
    const subEl = document.getElementById('qh-ta-heatmap-sub');
    if (subEl) {
      subEl.textContent =
        taState.dailyMode === 'heatmap'
          ? `近 26 周共活跃 ${active26w} 天（高亮当前时间窗 · 点击方格可多选日期筛选）`
          : '最近 14 个自然日明细（点击柱条可多选日期筛选）';
    }

    const weeks = [];
    let curWeek = new Array(7).fill(null);
    let maxVal = 0;
    for (const d of days) {
      const val = taMetricVal(d);
      if (val > maxVal) maxVal = val;
      curWeek[d.dayOfWeek] = { ...d, metricVal: val };
      if (d.dayOfWeek === 6) {
        weeks.push(curWeek);
        curWeek = new Array(7).fill(null);
      }
    }
    if (curWeek.some(Boolean)) weeks.push(curWeek);

    const streakEl = document.getElementById('qh-ta-heatmap-streak');
    if (streakEl) {
      streakEl.textContent = `连续活跃 ${kpi.streakDays || 0} 天 · 26 周峰值 ${taFmtMetric(maxVal)}`;
    }

    const wdEl = document.getElementById('qh-ta-heatmap-weekdays');
    if (wdEl) {
      wdEl.innerHTML = ['', '一', '', '三', '', '五', ''].map((w) => `<span>${w}</span>`).join('');
    }

    let lastMonth = -1;
    const monthsHtml = [];
    const colsHtml = [];
    for (const wk of weeks) {
      const first = wk.find(Boolean);
      let mLbl = '';
      if (first && first.month !== lastMonth) {
        mLbl = `${first.month}月`;
        lastMonth = first.month;
      }
      monthsHtml.push(`<span class="ta-hm-month-lbl">${mLbl}</span>`);
      colsHtml.push(
        `<div class="ta-hm-col">` +
          wk
            .map((d) => {
              if (!d) return `<i class="ta-hm-pad"></i>`;
              let lv = 0;
              if (d.metricVal > 0 && maxVal > 0) {
                const r = d.metricVal / maxVal;
                lv = r > 0.72 ? 4 : r > 0.42 ? 3 : r > 0.16 ? 2 : 1;
              }
              const isSel = taState.dates.has(d.date);
              const cls = [
                'ta-hm-cell',
                `lv-${lv}`,
                isSel ? 'selected' : '',
                hasSelectedDates ? (!isSel ? 'unselected-dim' : '') : !d.inRange ? 'out-range' : '',
              ]
                .filter(Boolean)
                .join(' ');
              return `<i class="${cls}" tabindex="0" data-hm-date="${d.date}" aria-pressed="${isSel}"></i>`;
            })
            .join('') +
          `</div>`,
      );
    }
    const monthsEl = document.getElementById('qh-ta-heatmap-months');
    const gridEl = document.getElementById('qh-ta-heatmap-grid');
    if (monthsEl) monthsEl.innerHTML = monthsHtml.join('');
    if (gridEl) gridEl.innerHTML = colsHtml.join('');

    const barsChart = document.getElementById('qh-ta-bars-chart');
    if (barsChart) {
      const last14 = days.slice(-14).map((d) => ({ ...d, metricVal: taMetricVal(d) }));
      const max14 = Math.max(1, ...last14.map((d) => d.metricVal));
      barsChart.innerHTML = last14
        .map((d) => {
          const pct = d.metricVal > 0 ? Math.max(5, Math.round((d.metricVal / max14) * 100)) : 2;
          const isSel = taState.dates.has(d.date);
          const cls = ['ta-day-bar-col', isSel ? 'selected' : '', hasSelectedDates && !isSel ? 'unselected-dim' : '']
            .filter(Boolean)
            .join(' ');
          return (
            `<div class="${cls}" tabindex="0" data-hm-date="${d.date}">` +
            `  <div class="ta-day-bar-track"><div class="ta-day-bar-fill" style="height:${pct}%"></div></div>` +
            `  <span class="ta-day-bar-lbl qh-num">${String(d.dayOfMonth || d.date.slice(8)).padStart(2, '0')}</span>` +
            `</div>`
          );
        })
        .join('');
    }
  }

  function taRowOutput(row) {
    if (!row || typeof row !== 'object') return 0;
    if (row.billableOutput !== undefined && row.billableOutput !== null) return Number(row.billableOutput) || 0;
    if (row.outputTokens !== undefined && row.outputTokens !== null) return Number(row.outputTokens) || 0;
    return (Number(row.output) || 0) + (Number(row.reasoning) || 0);
  }

  function taRenderStackedBar(row, maxMetric) {
    const val = taMetricVal(row);
    const outerPct = maxMetric > 0 ? Math.max(2, (val / maxMetric) * 100) : 0;
    const outTok = taRowOutput(row);
    const cacheRead = (Number(row.cacheRead) || 0) + (Number(row.cacheWrite) || 0);
    const sumTok = Math.max(1, (Number(row.input) || 0) + cacheRead + outTok);
    const inPct = ((Number(row.input) || 0) / sumTok) * outerPct;
    const cachePct = (cacheRead / sumTok) * outerPct;
    const outPct = Math.max(0, outerPct - inPct - cachePct);
    return (
      `<div class="ta-bar-track">` +
      `  <div class="ta-bar-seg-in" style="width:${inPct.toFixed(2)}%"></div>` +
      `  <div class="ta-bar-seg-cache" style="width:${cachePct.toFixed(2)}%"></div>` +
      `  <div class="ta-bar-seg-out" style="width:${outPct.toFixed(2)}%"></div>` +
      `</div>`
    );
  }

  function taRenderBreakdown(view) {
    const tb = document.getElementById('qh-ta-tab-toolbar');
    const panel = document.getElementById('qh-ta-tab-panel');
    if (!tb || !panel) return;
    if (!view) {
      tb.hidden = true;
      panel.innerHTML = `<div class="ta-empty">${taState.loading ? '正在统计…' : '暂无记录'}</div>`;
      return;
    }

    if (taState.tab === 'models') {
      tb.hidden = false;
      tb.innerHTML =
        `<div class="ta-segmented compact" role="group">` +
        `  <button type="button" class="ta-seg-btn${taState.modelGroup === 'models' ? ' active' : ''}" data-mgroup="models">按模型</button>` +
        `  <button type="button" class="ta-seg-btn${taState.modelGroup === 'pools' ? ' active' : ''}" data-mgroup="pools">按配额池</button>` +
        `</div>` +
        `<span id="qh-ta-filter-hint" class="ta-col-hint">点击行可联动筛选 · 悬停查看单价与构成</span>`;

      const pools = [...(view.pools || [])].sort((a, b) => taMetricVal(b) - taMetricVal(a));
      const poolsHtml = pools.length
        ? `<div class="ta-pool-pills">${pools
            .map((p) => {
              const active = taState.pool === p.pool ? ' active' : '';
              return `<button type="button" class="ta-pool-pill${active}" data-filter-pool="${escapeHtml(p.pool)}"><span>${escapeHtml(formalizePlatformPoolTitle(p.pool))}</span><strong class="qh-num">${escapeHtml(taFmtMetric(taMetricVal(p)))}</strong><span class="ta-pool-cost qh-num">≈${escapeHtml(fmtMoney(p.costUsd))}</span></button>`;
            })
            .join('')}</div>`
        : '';

      const rows =
        taState.modelGroup === 'pools'
          ? pools
          : [...(view.models || [])].sort((a, b) => taMetricVal(b) - taMetricVal(a));
      if (rows.length === 0) {
        panel.innerHTML = `${poolsHtml}<div class="ta-empty">当前筛选条件下暂无记录</div>`;
        return;
      }
      const sumVal = Math.max(1, rows.reduce((s, r) => s + taMetricVal(r), 0));
      const maxVal = Math.max(1, ...rows.map((r) => taMetricVal(r)));
      panel.innerHTML =
        poolsHtml +
        `<div class="ta-bar-list">` +
        rows
          .map((r) => {
            const isPool = taState.modelGroup === 'pools';
            const name = isPool ? formalizePlatformPoolTitle(r.pool) : r.model;
            const val = taMetricVal(r);
            const hit = taCacheRate(r);
            const isSel = isPool
              ? taState.pool === r.pool
              : taState.model === r.model &&
                (!taState.modelPlatform || taState.modelPlatform === (r.platform || '')) &&
                (!taState.modelTier || taState.modelTier === (r.tier || ''));
            let rawPoolTag = '';
            let subPoolTag = '';
            let inferredBaseKey = '';
            if (!isPool) {
              const directBaseKey = platformBaseKey(r.platform) || platformBaseKey(r.tier);
              const poolText = `${r.pool || ''} ${r.label || ''}`.trim().toLowerCase();
              inferredBaseKey =
                directBaseKey ||
                (/\b(?:agy|antigravity)\b/.test(poolText)
                  ? 'agy'
                  : /\b(?:gpt|codex)\b/.test(poolText)
                    ? 'gpt'
                    : /\b(?:opc|opencode)\b/.test(poolText)
                      ? 'opc'
                      : '');
              rawPoolTag = inferredBaseKey ? platformBaseDisplayName(inferredBaseKey) : '';
              subPoolTag =
                platformSubPoolTag(r.tier) ||
                (/\bopc\b\s*·\s*go\b|\bopencode\b\s*·\s*go\b/i.test(poolText)
                  ? 'Go'
                  : /\bopc\b\s*·\s*zen\b|\bopencode\b\s*·\s*zen\b/i.test(poolText)
                    ? 'Zen'
                    : '');
            }
            const poolBadge = rawPoolTag
              ? `<span class="ta-pool-tag">${taActiveScope() === 'all' ? platformIconHtml(inferredBaseKey, 'qh-inline-brand-icon qh-inline-brand-icon--sm') : ''}<span>${escapeHtml(rawPoolTag)}</span></span>`
              : '';
            const tierBadge = subPoolTag ? `<span class="ta-tier-tag">${escapeHtml(subPoolTag)}</span>` : '';
            const attr = isPool
              ? `data-filter-pool="${escapeHtml(r.pool)}" data-tip-kind="ta-pool"`
              : `data-filter-model="${escapeHtml(r.model)}" data-model-platform="${escapeHtml(r.platform || '')}" data-model-tier="${escapeHtml(r.tier || '')}" data-tip-kind="ta-model"`;
            return (
              `<div class="ta-bar-item clickable${isSel ? ' selected' : ''}" tabindex="0" ${attr}>` +
              `  <div class="ta-bar-head">` +
              `    <div class="ta-bar-name-wrap"><span class="ta-bar-name">${escapeHtml(name)}</span>${poolBadge}${tierBadge}</div>` +
              `    <div class="ta-bar-stats qh-num"><strong>${escapeHtml(taFmtMetric(val))}</strong><span class="ta-cost-val">≈${escapeHtml(fmtMoney(r.costUsd))}</span><span>${fmtPct(val / sumVal)}</span></div>` +
              `  </div>` +
              taRenderStackedBar(r, maxVal) +
              `  <div class="ta-bar-sub qh-num"><span>${Number(r.calls || 0).toLocaleString()} 次调用 · 命中 ${hit !== null ? fmtPct(hit) : '--'}</span><span>入 ${fmtTok(r.input)} / 缓 ${fmtTok(r.cacheRead)} / 出 ${fmtTok(taRowOutput(r))}</span></div>` +
              `</div>`
            );
          })
          .join('') +
        `</div>`;
      return;
    }

    if (taState.tab === 'scenarios') {
      tb.hidden = true;
      tb.innerHTML = '';
      const rows = [...(view.scenarios || [])].sort((a, b) => taMetricVal(b) - taMetricVal(a));
      if (rows.length === 0) {
        panel.innerHTML = `<div class="ta-empty">当前筛选条件下暂无记录</div>`;
        return;
      }
      const sumVal = Math.max(1, rows.reduce((s, r) => s + taMetricVal(r), 0));
      const maxVal = Math.max(1, ...rows.map((r) => taMetricVal(r)));
      panel.innerHTML =
        `<div class="ta-bar-list">` +
        rows
          .map((r) => {
            const val = taMetricVal(r);
            const hit = taCacheRate(r);
            return (
              `<div class="ta-bar-item">` +
              `  <div class="ta-bar-head"><span class="ta-bar-name">${escapeHtml(SCENARIO_LABELS[r.scenario] || r.scenario)}</span><div class="ta-bar-stats qh-num"><strong>${escapeHtml(taFmtMetric(val))}</strong><span class="ta-cost-val">≈${escapeHtml(fmtMoney(r.costUsd))}</span><span>${fmtPct(val / sumVal)}</span></div></div>` +
              taRenderStackedBar(r, maxVal) +
              `  <div class="ta-bar-sub qh-num"><span>${Number(r.calls || 0).toLocaleString()} 次调用 · 命中 ${hit !== null ? fmtPct(hit) : '--'}</span><span>入 ${fmtTok(r.input)} / 缓 ${fmtTok(r.cacheRead)} / 出 ${fmtTok(taRowOutput(r))}</span></div>` +
              `</div>`
            );
          })
          .join('') +
        `</div>`;
      return;
    }

    const isProj = taState.tab === 'projects';
    const curSort = isProj ? taState.projectSort : taState.convSort;
    const sortOpts = isProj
      ? [['metric', '按主指标排序'], ['cost', '按参考估价排序'], ['lowCache', '低缓存命中优先'], ['convs', '按会话数排序']]
      : [['metric', '按主指标排序'], ['recent', '按最近活跃排序'], ['cost', '按参考估价排序'], ['lowCache', '低缓存命中优先']];

    tb.hidden = false;
    const modeKey = isProj ? 'projects' : 'conversations';
    if (tb.dataset.mode !== modeKey || !document.getElementById('qh-ta-search-input')) {
      tb.dataset.mode = modeKey;
      tb.innerHTML =
        `<div class="ta-search-box"><input id="qh-ta-search-input" class="ta-search-input" type="text" value="${escapeHtml(taState.searchQuery)}" placeholder="${isProj ? '搜索项目名…' : '搜索会话标题、项目或模型…'}" autocomplete="off" /><button type="button" id="qh-ta-search-clear" class="ta-search-clear"${taState.searchQuery ? '' : ' hidden'}>×</button></div>` +
        `<select id="qh-ta-sort-select" class="diag-select">${sortOpts.map(([v, l]) => `<option value="${v}"${curSort === v ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>` +
        (isProj ? `<span id="qh-ta-filter-hint" class="ta-col-hint">点击行可联动筛选 · 悬停查看单价与构成</span>` : '');
    } else {
      const inp = document.getElementById('qh-ta-search-input');
      if (inp && inp !== document.activeElement && inp.value !== taState.searchQuery) {
        inp.value = taState.searchQuery;
      }
      const clr = document.getElementById('qh-ta-search-clear');
      if (clr) clr.hidden = !taState.searchQuery;
      const sel = document.getElementById('qh-ta-sort-select');
      if (sel && sel.value !== curSort) sel.value = curSort;
    }

    const q = taState.searchQuery.trim().toLowerCase();
    if (isProj) {
      let rows = [...(view.projects || [])];
      if (q) rows = rows.filter((p) => String(p.name || p.projectName || '').toLowerCase().includes(q));
      rows.sort((a, b) => {
        if (taState.projectSort === 'cost') return b.costUsd - a.costUsd;
        if (taState.projectSort === 'convs') return (b.conversations || 0) - (a.conversations || 0);
        if (taState.projectSort === 'lowCache') return (taCacheRate(a) ?? 2) - (taCacheRate(b) ?? 2);
        return taMetricVal(b) - taMetricVal(a);
      });
      if (rows.length === 0) {
        panel.innerHTML = `<div class="ta-empty">当前筛选条件下暂无项目记录</div>`;
        return;
      }
      const sumVal = Math.max(1, rows.reduce((s, r) => s + taMetricVal(r), 0));
      const maxVal = Math.max(1, ...rows.map((r) => taMetricVal(r)));
      panel.innerHTML =
        `<div class="ta-bar-list">` +
        rows
          .map((p) => {
            const name = p.name || p.projectName || '未标注项目';
            const key = p.key || p.projectKey || name;
            const val = taMetricVal(p);
            const hit = taCacheRate(p);
            const isSel = taState.project === key;
            return (
              `<div class="ta-bar-item clickable${isSel ? ' selected' : ''}" tabindex="0" data-filter-project="${escapeHtml(key)}" data-project-name="${escapeHtml(name)}" data-tip-kind="ta-project">` +
              `  <div class="ta-bar-head"><span class="ta-bar-name">${escapeHtml(name)}</span><div class="ta-bar-stats qh-num"><strong>${escapeHtml(taFmtMetric(val))}</strong><span class="ta-cost-val">≈${escapeHtml(fmtMoney(p.costUsd))}</span><span>${fmtPct(val / sumVal)}</span></div></div>` +
              taRenderStackedBar(p, maxVal) +
              `  <div class="ta-bar-sub qh-num"><span>${p.conversations || 0} 会话 · ${p.calls || 0} 次调用 · 命中 ${hit !== null ? fmtPct(hit) : '--'}</span></div>` +
              `</div>`
            );
          })
          .join('') +
        `</div>`;
      return;
    }

    let list = [...(view.topConversations || [])];
    if (q) {
      list = list.filter(
        (c) =>
          String(c.title || '').toLowerCase().includes(q) ||
          String(c.project || '').toLowerCase().includes(q) ||
          String(c.topModel || '').toLowerCase().includes(q) ||
          String(c.pool || '').toLowerCase().includes(q),
      );
    }
    const convMetric = (c) => {
      if (taState.metric === 'calls') return c.callsWithSubagents ?? c.calls ?? 0;
      if (taState.metric === 'total') return c.totalWithSubagents ?? c.total ?? 0;
      if (taState.metric === 'billable') return c.billableWithSubagents ?? c.billable ?? 0;
      return c.weightedWithSubagents ?? c.weighted ?? 0;
    };
    list.sort((a, b) => {
      if (taState.convSort === 'recent') return (b.lastTs || 0) - (a.lastTs || 0);
      if (taState.convSort === 'cost') return (b.costWithSubagents ?? b.costUsd) - (a.costWithSubagents ?? a.costUsd);
      if (taState.convSort === 'lowCache') return (taCacheRate(a) ?? 2) - (taCacheRate(b) ?? 2);
      return convMetric(b) - convMetric(a);
    });
    if (list.length === 0) {
      panel.innerHTML = `<div class="ta-empty">当前筛选条件下暂无会话记录</div>`;
      return;
    }
    const maxVal = Math.max(1, ...list.map((c) => convMetric(c)));
    panel.innerHTML =
      `<div class="ta-bar-list">` +
      list
        .map((c) => {
          const val = convMetric(c);
          const subs = Array.isArray(c.subagents) ? c.subagents : [];
          const expanded = taState.expandedConvs.has(c.id);
          const hit = taCacheRate(c);
          const subsHtml =
            expanded && subs.length > 0
              ? `<div class="ta-subagent-list">${subs
                  .map(
                    (s) =>
                      `<div class="ta-subagent-row"><span class="ta-sub-title">${escapeHtml(s.title || s.id)}</span><span class="ta-sub-meta qh-num">${escapeHtml(s.topModel || '')} · ${escapeHtml(taFmtMetric(taMetricVal(s)))} · ≈${escapeHtml(fmtMoney(s.costUsd))}</span></div>`,
                  )
                  .join('')}</div>`
              : '';
          return (
            `<div class="ta-bar-item">` +
            `  <div class="ta-bar-head">` +
            `    <div class="ta-bar-name-wrap">` +
            `      <span class="ta-bar-name" tabindex="0" data-qh-tip="${escapeHtml(c.title)}">${escapeHtml(c.title)}</span>` +
            (c.pool ? `<span class="ta-pool-tag">${escapeHtml(formalizePlatformPoolTitle(c.pool))}</span>` : '') +
            (subs.length > 0 ? `<button type="button" class="ta-sub-toggle qh-num" data-toggle-conv="${escapeHtml(c.id)}">${expanded ? '收起' : `+${subs.length} 子Agent`}</button>` : '') +
            `    </div>` +
            `    <div class="ta-bar-stats qh-num"><strong>${escapeHtml(taFmtMetric(val))}</strong><span class="ta-cost-val">≈${escapeHtml(fmtMoney(c.costWithSubagents ?? c.costUsd))}</span></div>` +
            `  </div>` +
            taRenderStackedBar({ ...c, weighted: convMetric(c), total: c.totalWithSubagents ?? c.total, billable: c.billableWithSubagents ?? c.billable }, maxVal) +
            `  <div class="ta-bar-sub qh-num"><span>${escapeHtml(c.project || '未标注项目')} · ${escapeHtml(c.topModel || '')} · ${c.callsWithSubagents ?? c.calls} 次</span><span>命中 ${hit !== null ? fmtPct(hit) : '--'} · ${c.lastTs ? fmtTimeShortSec(c.lastTs) : ''}</span></div>` +
            subsHtml +
            `</div>`
          );
        })
        .join('') +
      `</div>`;
  }

  function renderTokensPanel() {
    const scope = taActiveScope();
    const payload = taState.dataByScope[scope];
    const view = payload?.view || null;
    taSyncControls();
    taRenderActiveFilters();

    const errEl = document.getElementById('qh-ta-error');
    if (errEl) {
      errEl.hidden = !taState.error;
      errEl.textContent = taState.error ? `统计加载失败：${taState.error}` : '';
    }

    const noticeEl = document.getElementById('qh-ta-notice');
    if (noticeEl) {
      if (scope === 'all' && payload?.sources?.agy && !payload.sources.agy.available) {
        noticeEl.hidden = false;
        noticeEl.textContent = 'Antigravity 托管统计当前未启动，暂展示本地 Codex + OpenCode 统计；切换「Antigravity」子页或启动 Antigravity 后刷新即可合入。';
      } else {
        noticeEl.hidden = true;
      }
    }

    taRenderKpis(view?.kpi || null);
    taRenderDailyTrend(view);
    taRenderBreakdown(view);
    if (cursorTipState.activeEl && cursorTipState.activeEl.isConnected === false) hideCursorTip();
  }

  async function loadTokens({ force = false } = {}) {
    const scope = taActiveScope();
    if (taState.abortController) {
      try {
        taState.abortController.abort();
      } catch {}
    }
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    taState.abortController = ac;
    const seq = ++taState.fetchSeq;
    const requestFilterKey = taFilterKey(scope);
    taState.loading = true;
    taState.error = '';
    const refreshBtn = document.getElementById('qh-ta-refresh');
    if (refreshBtn) refreshBtn.classList.add('spinning');
    renderTokensPanel();

    try {
      const params = new URLSearchParams({ scope, range: taState.range });
      if (taState.dates.size > 0) params.set('dates', [...taState.dates].sort().join(','));
      if (taState.pool) params.set('pool', taState.pool);
      if (taState.model) {
        params.set('model', taState.model);
        if (taState.modelPlatform) params.set('modelPlatform', taState.modelPlatform);
        if (taState.modelTier) params.set('modelTier', taState.modelTier);
      }
      if (taState.project) params.set('project', taState.project);
      if (scope === 'opc' && taState.tier !== 'all') params.set('tier', taState.tier);
      if (force) params.set('force', '1');

      const res = await apiFetch(
        `/api/hub/tokens?${params.toString()}`,
        ac ? { signal: ac.signal } : {},
      );
      const { ok, json, status } = await readApiResponse(res);
      if (seq !== taState.fetchSeq) return;
      if (!ok || !json || json.ok === false) {
        throw new Error(json?.error || `HTTP ${status}`);
      }
      taState.dataByScope[scope] = json;
      taState.filterKeyByScope[scope] = requestFilterKey;
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== taState.fetchSeq) return;
      taState.error = err?.message || 'request_failed';
    } finally {
      if (seq === taState.fetchSeq) {
        taState.abortController = null;
        taState.loading = false;
        if (refreshBtn) refreshBtn.classList.remove('spinning');
        renderTokensPanel();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Tab 3: 重置监控（1:1 AIHOT codex-reset & antigravity-reset）       */
  /* ------------------------------------------------------------------ */

  const rmState = {
    dataByPlatform: { codex: null, antigravity: null },
    monthByPlatform: { codex: null, antigravity: null },
    selectedDateByPlatform: { codex: null, antigravity: null },
    pendingSelectedDateByPlatform: { codex: null, antigravity: null },
    cards: [],
    loading: false,
    error: '',
    fetchSeq: 0,
    cardsSeq: 0,
    abortController: null,
    showDismissed: false,
    showInactiveCards: false,
    editingCardId: null,
    formError: '',
  };

  function decorateCardLive(card, nowMs = Date.now()) {
    if (!card || typeof card !== 'object') return card;
    const parsed = Date.parse(card.expiresAt);
    const valid = Number.isFinite(parsed);
    const expired = valid ? parsed <= nowMs : true;
    const remainingMs = valid ? Math.max(0, parsed - nowMs) : 0;
    const dayMs = 24 * 3600 * 1000;
    let urgency;
    if (expired || card.status === 'used') urgency = 'none';
    else if (remainingMs <= dayMs) urgency = 'crit';
    else if (remainingMs <= 2 * dayMs) urgency = 'warn';
    else urgency = 'ok';
    return { ...card, expired, remainingMs, urgency };
  }

  function sortedActiveCards(cards, nowMs = Date.now()) {
    return (Array.isArray(cards) ? cards : [])
      .map((c) => decorateCardLive(c, nowMs))
      .filter((c) => c && c.status === 'active' && !c.expired)
      .sort((a, b) => {
        const ta = Date.parse(a.expiresAt);
        const tb = Date.parse(b.expiresAt);
        return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
      });
  }

  function rmActivePlatform() {
    return navState.subTabs.reset === 'antigravity' ? 'antigravity' : 'codex';
  }

  function renderRmBanner(data, platform) {
    const badgeTextEl = document.getElementById('qh-rm-banner-pill-text');
    const bannerEl = document.getElementById('qh-rm-banner');
    const syncPillEl = document.getElementById('qh-rm-sync-pill');
    const titleEl = document.getElementById('qh-rm-banner-title');
    const scopeEl = document.getElementById('qh-rm-banner-scope');
    const noteEl = document.getElementById('qh-rm-banner-note');
    const postEl = document.getElementById('qh-rm-hero-post');

    const banner = data?.banner || null;
    const sync = data?.sync || {};
    if (syncPillEl) {
      if (sync.feedStatus === 'aihot_live') {
        syncPillEl.textContent = 'AIHOT 实时';
        syncPillEl.className = 'qh-pill qh-pill-ok qh-num';
      } else if (sync.feedStatus === 'aihot_cached') {
        syncPillEl.textContent = 'AIHOT 缓存';
        syncPillEl.className = 'qh-pill qh-pill-neutral qh-num';
      } else if (sync.feedStatus === 'offline_cache') {
        syncPillEl.textContent = '离线缓存';
        syncPillEl.className = 'qh-pill qh-pill-warn qh-num';
      } else {
        syncPillEl.textContent = rmState.loading ? '同步中…' : '暂无缓存';
        syncPillEl.className = 'qh-pill qh-pill-neutral qh-num';
      }
    }

    if (bannerEl) bannerEl.dataset.state = banner?.state || 'idle';
    if (badgeTextEl) badgeTextEl.textContent = banner?.pill || '暂无新的待生效预告';
    if (titleEl) titleEl.textContent = banner?.headline || '正在读取官方重置动态…';
    if (scopeEl) scopeEl.textContent = banner?.scopeText || '';
    if (noteEl) noteEl.textContent = banner?.noteText || '';

    const post = banner?.latestPost || null;
    if (postEl) {
      if (!post) {
        postEl.hidden = true;
        postEl.innerHTML = '';
        if (bannerEl) bannerEl.classList.remove('qh-rm-hero--split');
      } else {
        if (bannerEl) bannerEl.classList.add('qh-rm-hero--split');
        postEl.hidden = false;
        const authorName =
          post.author === '_mohansolo'
            ? 'Varun'
            : post.author === 'thsottiaux'
              ? 'Tibo'
              : post.author || (platform === 'antigravity' ? 'Varun' : 'OpenAI');
        const bodyText = post.fullText || post.text || '';
        const origText = post.fullOriginalText || post.originalText || '';
        const postHref = safeHttpUrl(post.url);
        const stagePill = post.stage ? `<span class="qh-rm-stage-pill">${escapeHtml(`${post.stage}原贴`)}</span>` : '';
        postEl.innerHTML =
          `<div class="qh-rm-post-head">` +
          `  <div class="qh-rm-post-author"><strong>${escapeHtml(authorName)}</strong><span>${escapeHtml(post.authorDisplay || '')}</span></div>` +
          stagePill +
          `</div>` +
          `<div class="qh-rm-post-body">${escapeHtml(bodyText).replace(/\n/g, '<br />')}</div>` +
          `<div class="qh-rm-post-meta qh-num">${post.publishedAt ? escapeHtml(fmtGmt8MonthDayTime(post.publishedAt)) : ''}</div>` +
          `<div class="qh-rm-post-foot">` +
          (origText ? `<details class="qh-rm-orig-details"><summary>英文原文</summary><p>${escapeHtml(origText).replace(/\n/g, '<br />')}</p></details>` : '<span></span>') +
          (postHref ? `<a class="qh-rm-ext-link" href="${escapeHtml(postHref)}" target="_blank" rel="noopener noreferrer">在 X 查看 ↗</a>` : '') +
          `</div>`;
      }
    }
  }

  function renderRmHandbar(data, platform) {
    const handbarEl = document.getElementById('qh-rm-handbar');
    const agyBankedEl = document.getElementById('qh-rm-agy-banked');
    const agyTextEl = document.getElementById('qh-rm-agy-banked-text');

    if (platform === 'antigravity') {
      if (handbarEl) handbarEl.hidden = true;
      const bankedCount = Number(data?.bankedResetsCount || 0);
      if (agyBankedEl) {
        agyBankedEl.hidden = bankedCount <= 0;
        if (agyTextEl) agyTextEl.textContent = `当前账户检测到可用储备重置：${bankedCount} 次`;
      }
      return;
    }

    if (agyBankedEl) agyBankedEl.hidden = true;
    if (handbarEl) handbarEl.hidden = false;

    const activeCards = sortedActiveCards(rmState.cards, Date.now());
    const nearest = activeCards[0] || null;
    const summaryEl = document.getElementById('qh-rm-handbar-summary');
    const expiryEl = document.getElementById('qh-rm-handbar-expiry');
    const useBtn = document.getElementById('qh-rm-quick-use');

    handbarEl?.classList.remove('qh-handbar-warn', 'qh-handbar-crit');
    if (activeCards.length === 0) {
      if (summaryEl) summaryEl.textContent = '可用个人重置卡：0 张';
      if (expiryEl) expiryEl.textContent = '可点击「+ 添加」记录 Codex 客户端发放的个人重置卡';
      if (useBtn) useBtn.disabled = true;
    } else {
      if (summaryEl) summaryEl.textContent = `可用个人重置卡：${activeCards.length} 张`;
      if (expiryEl && nearest) {
        const typeLabel = nearest.type === 'window_5h' ? '5h 重置卡' : nearest.type === 'custom' ? '自定义卡片' : '全额重置卡';
        expiryEl.textContent = `最近到期「${nearest.label}」(${typeLabel}) · 剩 ${fmtShortDurationMs(nearest.remainingMs)}`;
      }
      if (nearest?.urgency === 'crit') handbarEl?.classList.add('qh-handbar-crit');
      else if (nearest?.urgency === 'warn') handbarEl?.classList.add('qh-handbar-warn');
      if (useBtn) useBtn.disabled = false;
    }
  }

  function renderRmKpis(data, platform) {
    const kpisEl = document.getElementById('qh-rm-kpis');
    if (!kpisEl) return;
    const stats = data?.stats || {};
    const resets = stats.directResetCount ?? stats.officialResetCount90d ?? 0;
    const cards = stats.cardDropCount ?? stats.officialCardDropCount90d ?? 0;
    const med = stats.typicalIntervalDays?.median;
    const intervalText = med !== null && med !== undefined ? `${med} 天` : '--';
    let lastLabel = '--';
    if (stats.lastReset?.dateKey) {
      const m = Number(stats.lastReset.dateKey.slice(5, 7));
      const d = Number(stats.lastReset.dateKey.slice(8, 10));
      lastLabel = `${m}月${d}日`;
    }

    if (platform === 'antigravity') {
      kpisEl.className = 'qh-card qh-rm-kpi-strip qh-rm-kpi-strip--3';
      kpisEl.innerHTML =
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">近 90 天额度重置</div><div class="qh-rm-kpi-value qh-num">${resets} 次</div></div>` +
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">通常间隔</div><div class="qh-rm-kpi-value qh-num">${escapeHtml(intervalText)}</div></div>` +
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">上次额度重置</div><div class="qh-rm-kpi-value qh-num">${escapeHtml(lastLabel)}</div></div>`;
    } else {
      kpisEl.className = 'qh-card qh-rm-kpi-strip qh-rm-kpi-strip--4';
      kpisEl.innerHTML =
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">近 90 天额度重置</div><div class="qh-rm-kpi-value qh-num">${resets} 次</div></div>` +
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">近 90 天发重置卡</div><div class="qh-rm-kpi-value qh-num">${cards} 次</div></div>` +
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">通常间隔</div><div class="qh-rm-kpi-value qh-num">${escapeHtml(intervalText)}</div></div>` +
        `<div class="qh-rm-kpi-cell"><div class="qh-rm-kpi-label">上次额度重置</div><div class="qh-rm-kpi-value qh-num">${escapeHtml(lastLabel)}</div></div>`;
    }
  }

  function renderRmCalendarAndDetail(data, platform) {
    const cal = data?.calendar || null;
    const monthLabelEl = document.getElementById('qh-rm-month-label');
    const monthSummaryEl = document.getElementById('qh-rm-month-summary');
    const jumpBtn = document.getElementById('qh-rm-jump-latest');
    const weekdaysEl = document.getElementById('qh-rm-cal-weekdays');
    const gridEl = document.getElementById('qh-rm-cal-grid');
    const legendEl = document.getElementById('qh-rm-legend');
    const detailTitle = document.getElementById('qh-rm-detail-title');
    const detailYear = document.getElementById('qh-rm-detail-year');
    const detailList = document.getElementById('qh-rm-detail-list');
    const dismissedToggle = document.getElementById('qh-rm-toggle-dismissed');
    const dismissedList = document.getElementById('qh-rm-dismissed-list');

    if (legendEl) {
      legendEl.innerHTML =
        `<span class="qh-rm-legend-item"><i class="qh-rm-dot qh-rm-dot-reset"></i>额度重置</span>` +
        (platform === 'codex'
          ? `<span class="qh-rm-legend-item"><i class="qh-rm-dot qh-rm-dot-card"></i>发重置卡</span>`
          : '') +
        `<span class="qh-rm-legend-item"><i class="qh-rm-dot qh-rm-dot-announced"></i>已预告或推算，到账未核实</span>` +
        (platform === 'codex' && (data?.localEvents || []).length > 0
          ? `<span class="qh-rm-legend-item"><i class="qh-rm-dot qh-rm-dot-local"></i>本机实测</span>`
          : '');
    }

    if (!cal) {
      if (monthLabelEl) monthLabelEl.textContent = rmState.loading ? '正在加载…' : '暂无日历数据';
      if (monthSummaryEl) monthSummaryEl.textContent = '';
      if (jumpBtn) jumpBtn.disabled = true;
      if (gridEl) gridEl.innerHTML = '';
      if (detailTitle) detailTitle.textContent = '--';
      if (detailYear) detailYear.textContent = '';
      if (detailList) detailList.innerHTML = '';
      if (dismissedToggle) dismissedToggle.hidden = true;
      if (dismissedList) {
        dismissedList.hidden = true;
        dismissedList.innerHTML = '';
      }
      return;
    }
    if (monthLabelEl) monthLabelEl.textContent = `${cal.year} 年 ${cal.month} 月`;
    if (monthSummaryEl) {
      const ms = cal.monthSummary || {};
      const parts = [`本月 额度重置 ${ms.directResetCount || 0} 次`];
      if (platform === 'codex' && (ms.cardDropCount || 0) > 0) parts.push(`发重置卡 ${ms.cardDropCount} 次`);
      if ((ms.pendingCount || 0) > 0) parts.push(`预告/推算 ${ms.pendingCount} 条`);
      monthSummaryEl.textContent = parts.join(' · ');
    }
    if (jumpBtn) jumpBtn.disabled = !cal.latestEventDateKey;

    if (weekdaysEl) {
      weekdaysEl.innerHTML = (cal.weekdays || ['一', '二', '三', '四', '五', '六', '日'])
        .map((w) => `<div class="qh-rm-weekday">${escapeHtml(w)}</div>`)
        .join('');
    }

    const days = Array.isArray(cal.days) ? cal.days : [];
    const pendingKey = rmState.pendingSelectedDateByPlatform[platform];
    let selectedKey = rmState.selectedDateByPlatform[platform];
    if (pendingKey && days.some((d) => d.dateKey === pendingKey)) {
      selectedKey = pendingKey;
      rmState.selectedDateByPlatform[platform] = selectedKey;
      rmState.pendingSelectedDateByPlatform[platform] = null;
    } else if (!pendingKey && (!selectedKey || !days.some((d) => d.dateKey === selectedKey))) {
      selectedKey = days.find((d) => d.isToday)?.dateKey || days.find((d) => d.inMonth)?.dateKey || days[0]?.dateKey;
      rmState.selectedDateByPlatform[platform] = selectedKey;
    }

    if (gridEl) {
      gridEl.innerHTML = days
        .map((d) => {
          const badges = Array.isArray(d.badges) ? d.badges : [];
          const primaryBadge = badges[0] || null;
          let toneCls = '';
          if (primaryBadge) {
            if (primaryBadge.kind === 'direct_reset') toneCls = 'qh-rm-cell--reset';
            else if (primaryBadge.kind === 'reset_credit') toneCls = 'qh-rm-cell--card';
            else if (primaryBadge.kind === 'local_verified') toneCls = 'qh-rm-cell--local';
            else toneCls = 'qh-rm-cell--announced';
          }
          const cls = [
            'qh-rm-day',
            !d.inMonth ? 'is-outside' : '',
            d.isToday ? 'is-today' : '',
            d.dateKey === selectedKey ? 'is-selected' : '',
            toneCls,
          ]
            .filter(Boolean)
            .join(' ');
          const badgeHtml = badges
            .slice(0, 2)
            .map((b) => `<span class="qh-rm-cell-tag qh-rm-cell-tag--${escapeHtml(b.kind)}">${escapeHtml(b.label)}</span>`)
            .join('');
          return (
            `<button type="button" class="${cls}" data-rm-date="${escapeHtml(d.dateKey)}" aria-pressed="${d.dateKey === selectedKey}">` +
            `  <span class="qh-rm-day-num qh-num">${d.day}${d.isToday ? '<i class="qh-rm-today-dot"></i>' : ''}</span>` +
            (badgeHtml ? `<div class="qh-rm-cell-tags">${badgeHtml}</div>` : '') +
            `</button>`
          );
        })
        .join('');
    }

    const selectedDay = days.find((d) => d.dateKey === selectedKey) || null;

    if (selectedDay && detailTitle) {
      const m = Number(selectedDay.dateKey.slice(5, 7));
      const dayNum = Number(selectedDay.dateKey.slice(8, 10));
      detailTitle.textContent = `${m}月${dayNum}日${selectedDay.isToday ? ' 今天' : ''}`;
      if (detailYear) detailYear.textContent = selectedDay.dateKey.slice(0, 4);
    }

    const dismissedEvents = selectedDay?.dismissedEvents || [];
    if (dismissedToggle) {
      dismissedToggle.hidden = dismissedEvents.length === 0;
      dismissedToggle.textContent = rmState.showDismissed ? '收起已忽略' : `查看已忽略 (${dismissedEvents.length})`;
    }
    if (dismissedList) {
      dismissedList.hidden = !rmState.showDismissed || dismissedEvents.length === 0;
      dismissedList.innerHTML = dismissedEvents
        .map(
          (ev) =>
            `<div class="qh-rm-event qh-rm-event--dismissed"><div class="qh-rm-event-head"><strong>${escapeHtml(ev.summaryZh)}</strong><button type="button" class="qh-embed-btn" data-rm-restore="${escapeHtml(ev.id)}">恢复事件</button></div><p class="qh-card-desc">${escapeHtml(ev.sourceText)}</p></div>`,
        )
        .join('');
    }

    if (detailList) {
      const activeEvents = selectedDay?.events || [];
      if (activeEvents.length === 0) {
        const latestAct = (data?.activities || [])[0] || null;
        const actLine = latestAct
          ? `${latestAct.author === '_mohansolo' ? 'Varun' : latestAct.author || (platform === 'antigravity' ? 'Varun' : 'Andrew')} 最近一条相关帖子：${fmtGmt8MonthDayTime(latestAct.publishedAt)}`
          : '';
        detailList.innerHTML =
          `<div class="qh-rm-empty-detail">` +
          `  <div class="qh-rm-empty-icon">📅</div>` +
          `  <strong>这一天没有记录</strong>` +
          (actLine ? `<div class="qh-rm-empty-act qh-num">${escapeHtml(actLine)}</div>` : '') +
          `  <p>暂未收录这一天的重置或发卡记录。点日历上有标签的日期查看已有记录，或点击「最近记录」跳转。</p>` +
          `</div>`;
      } else {
        detailList.innerHTML = activeEvents
          .map((ev) => {
            const postsHtml = (ev.posts || [])
              .map((p) => {
                const href = safeHttpUrl(p.url);
                const orig = p.fullOriginalText || p.originalText || '';
                return (
                  `<div class="qh-rm-detail-post">` +
                  `  <div class="qh-rm-post-head"><strong>${escapeHtml(p.authorDisplay || p.author || '官方')}</strong>${p.stage ? `<span class="qh-rm-stage-pill">${escapeHtml(p.stage)}</span>` : ''}<span class="qh-num">${p.publishedAt ? escapeHtml(fmtGmt8MonthDayTime(p.publishedAt)) : ''}</span></div>` +
                  `  <p>${escapeHtml(p.fullText || p.text || '').replace(/\n/g, '<br />')}</p>` +
                  (orig ? `<details class="qh-rm-orig-details"><summary>英文原文</summary><p>${escapeHtml(orig).replace(/\n/g, '<br />')}</p></details>` : '') +
                  (href ? `<a class="qh-rm-ext-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">在 X 查看 ↗</a>` : '') +
                  `</div>`
                );
              })
              .join('');

            const isLocal = ev.kind === 'local_verified_reset';
            return (
              `<article class="qh-rm-event">` +
              `  <div class="qh-rm-event-head">` +
              `    <span class="qh-rm-cell-tag qh-rm-cell-tag--${escapeHtml(ev.badgeKind || (isLocal ? 'local_verified' : 'direct_reset'))}">${escapeHtml(ev.badgeLabel || ev.displayLabel || (isLocal ? '本机实测提前到账' : '额度重置'))}</span>` +
              `    <strong>${escapeHtml(ev.title || ev.summaryZh || '')}</strong>` +
              (isLocal ? `<button type="button" class="qh-embed-btn" data-rm-dismiss="${escapeHtml(ev.id)}">标为误报</button>` : '') +
              `  </div>` +
              (ev.scope || ev.presentation?.audienceZh ? `<div class="qh-rm-event-scope">适用范围：${escapeHtml(ev.presentation?.audienceZh || ev.scope)}</div>` : '') +
              (ev.timingText ? `<div class="qh-rm-event-timing qh-num">${escapeHtml(ev.timingText)}</div>` : '') +
              ((isLocal || (ev.posts || []).length === 0) && ev.sourceText ? `<p class="qh-card-desc">${escapeHtml(ev.sourceText)}</p>` : '') +
              postsHtml +
              `</article>`
            );
          })
          .join('');
      }
    }
  }

  function renderRmPanel() {
    const platform = rmActivePlatform();
    const data = rmState.dataByPlatform[platform];

    const subEl = document.getElementById('qh-rm-page-sub');
    if (subEl) {
      subEl.textContent =
        platform === 'antigravity'
          ? '盯着 Google 的 Varun 公布的 Antigravity 额度重置：什么时候生效、谁能用上、原话怎么说'
          : '盯着 OpenAI 的 Tibo 和 Andrew 公布的 Codex 额度重置和重置卡发放：什么时候生效、谁能用上、原话怎么说';
    }
    const aihotLink = document.getElementById('qh-rm-aihot-link');
    if (aihotLink) {
      aihotLink.href = platform === 'antigravity' ? 'https://aihot.news/antigravity-reset' : 'https://aihot.news/codex-reset';
    }

    const errEl = document.getElementById('qh-rm-error');
    if (errEl) {
      errEl.hidden = !rmState.error;
      errEl.textContent = rmState.error ? `同步提示：${rmState.error}` : '';
    }

    renderRmBanner(data, platform);
    renderRmHandbar(data, platform);
    renderRmKpis(data, platform);
    renderRmCalendarAndDetail(data, platform);

    const footEl = document.getElementById('qh-rm-monitor-foot');
    if (footEl) {
      const checkedAt = data?.monitor?.lastVerifiedAt || data?.sync?.checkedAt || data?.sync?.lastSyncedAt;
      const monText = data?.monitor?.status === 'healthy' ? '监控正常' : data?.sync?.offlineFallback ? '离线缓存' : '已同步';
      footEl.textContent = checkedAt ? `● ${monText} · 最近检查 ${fmtGmt8MonthDayTime(checkedAt)}` : `● ${monText}`;
    }
  }

  async function loadResetMonitor({ force = false, month = null } = {}) {
    const platform = rmActivePlatform();
    const targetMonth = month || rmState.monthByPlatform[platform];
    if (rmState.abortController) {
      try {
        rmState.abortController.abort();
      } catch {}
    }
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    rmState.abortController = ac;
    const seq = ++rmState.fetchSeq;
    const cardsReqSeq = ++rmState.cardsSeq;
    rmState.loading = true;
    rmState.error = '';
    const refreshBtn = document.getElementById('qh-rm-refresh');
    if (refreshBtn) refreshBtn.disabled = true;
    renderRmPanel();

    try {
      const params = new URLSearchParams({ platform });
      if (targetMonth) params.set('month', targetMonth);
      const url = force ? `/api/reset-monitor/refresh?${params.toString()}` : `/api/reset-monitor?${params.toString()}`;
      const fetchOpts = ac ? { signal: ac.signal } : {};
      const [monRes, cardsRes] = await Promise.all([
        apiFetch(
          url,
          force
            ? { ...fetchOpts, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, month: targetMonth }) }
            : { ...fetchOpts, method: 'GET' },
        ),
        apiFetch('/api/reset-cards', fetchOpts),
      ]);
      const monOut = await readApiResponse(monRes);
      const cardsOut = await readApiResponse(cardsRes);
      if (seq !== rmState.fetchSeq) return;
      if (monOut.ok && monOut.json?.ok !== false) {
        rmState.dataByPlatform[platform] = monOut.json;
        rmState.monthByPlatform[platform] = monOut.json.calendar?.monthKey || targetMonth;
      } else {
        rmState.error = monOut.json?.error || `HTTP ${monOut.status}`;
      }
      if (cardsOut.ok && Array.isArray(cardsOut.json?.cards) && cardsReqSeq === rmState.cardsSeq) {
        rmState.cards = cardsOut.json.cards;
      }
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== rmState.fetchSeq) return;
      rmState.error = err?.message || 'network_error';
    } finally {
      if (seq === rmState.fetchSeq) {
        rmState.abortController = null;
        rmState.loading = false;
        if (refreshBtn) refreshBtn.disabled = false;
        renderRmPanel();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Personal reset-card drawer CRUD                                     */
  /* ------------------------------------------------------------------ */

  function renderRmDrawerList() {
    const listEl = document.getElementById('qh-rm-drawer-list');
    const countEl = document.getElementById('qh-rm-drawer-count');
    if (!listEl) return;

    const allCards = (rmState.cards || []).map((c) => decorateCardLive(c, Date.now()));
    const activeCount = allCards.filter((c) => c.status === 'active' && !c.expired).length;
    if (countEl) countEl.textContent = `${activeCount} 张有效`;

    const visible = rmState.showInactiveCards ? allCards : allCards.filter((c) => c.status === 'active' && !c.expired);
    if (visible.length === 0) {
      listEl.innerHTML = `<p class="qh-card-desc">暂无个人重置卡，可在上方表单新增。</p>`;
      return;
    }

    listEl.innerHTML = visible
      .map((c) => {
        const typeText = c.type === 'window_5h' ? '5 小时重置' : c.type === 'custom' ? '自定义卡片' : '全额重置（5h + 周）';
        const statusText = c.status === 'used' ? '已使用' : c.expired ? '已过期' : `剩 ${fmtShortDurationMs(c.remainingMs)}`;
        return (
          `<div class="qh-rm-drawer-item">` +
          `  <div class="qh-rm-drawer-item-main">` +
          `    <strong>${escapeHtml(c.label)}</strong>` +
          `    <div class="qh-card-desc qh-num">${escapeHtml(typeText)} · ${escapeHtml(statusText)} · ${escapeHtml(fmtGmt8DateTime(c.expiresAt))}</div>` +
          (c.note ? `<div class="qh-card-desc">${escapeHtml(c.note)}</div>` : '') +
          `  </div>` +
          `  <div class="qh-rm-drawer-item-actions">` +
          (c.status === 'active' && !c.expired ? `<button type="button" class="qh-embed-btn" data-card-use="${escapeHtml(c.id)}">已用</button>` : '') +
          (c.status === 'used' && !c.expired ? `<button type="button" class="qh-embed-btn" data-card-restore="${escapeHtml(c.id)}">恢复有效</button>` : '') +
          `    <button type="button" class="qh-embed-btn" data-card-edit="${escapeHtml(c.id)}">编辑</button>` +
          `    <button type="button" class="qh-embed-btn" data-card-delete="${escapeHtml(c.id)}">删除</button>` +
          `  </div>` +
          `</div>`
        );
      })
      .join('');
  }

  function openRmDrawer({ focusForm = false } = {}) {
    const backdrop = document.getElementById('qh-rm-drawer-backdrop');
    const drawer = document.getElementById('qh-rm-drawer');
    if (backdrop) backdrop.hidden = false;
    if (drawer) drawer.hidden = false;
    const expEl = document.getElementById('qh-rm-card-expires');
    if (expEl && !expEl.value) {
      expEl.value = toLocalDatetimeInputValue(new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString());
    }
    renderRmDrawerList();
    if (focusForm) document.getElementById('qh-rm-card-label')?.focus();
  }

  function closeRmDrawer() {
    const backdrop = document.getElementById('qh-rm-drawer-backdrop');
    const drawer = document.getElementById('qh-rm-drawer');
    if (backdrop) backdrop.hidden = true;
    if (drawer) drawer.hidden = true;
    rmState.editingCardId = null;
    rmState.formError = '';
    const labelEl = document.getElementById('qh-rm-card-label');
    if (labelEl) labelEl.value = '';
    const typeEl = document.getElementById('qh-rm-card-type');
    if (typeEl) typeEl.value = 'full_reset';
    const expEl = document.getElementById('qh-rm-card-expires');
    if (expEl) expEl.value = '';
    const noteEl = document.getElementById('qh-rm-card-note');
    if (noteEl) noteEl.value = '';
    const errEl = document.getElementById('qh-rm-form-error');
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }
    const cancelBtn = document.getElementById('qh-rm-form-cancel');
    if (cancelBtn) cancelBtn.hidden = true;
    const formTitle = document.getElementById('qh-rm-form-title');
    if (formTitle) formTitle.textContent = '新增个人重置卡';
  }

  function resetResetMonitorViewState() {
    closeRmDrawer();
    if (rmState.abortController) {
      try {
        rmState.abortController.abort();
      } catch {}
      rmState.abortController = null;
    }
    rmState.fetchSeq += 1;
    rmState.loading = false;
    rmState.error = '';
    const refreshBtn = document.getElementById('qh-rm-refresh');
    if (refreshBtn) refreshBtn.disabled = false;
    rmState.dataByPlatform = { codex: null, antigravity: null };
    rmState.monthByPlatform = { codex: null, antigravity: null };
    rmState.selectedDateByPlatform = { codex: null, antigravity: null };
    rmState.pendingSelectedDateByPlatform = { codex: null, antigravity: null };
    rmState.showDismissed = false;
    rmState.showInactiveCards = false;
    const inactiveToggle = document.getElementById('qh-rm-show-inactive');
    if (inactiveToggle) inactiveToggle.checked = false;
  }

  async function saveCardForm(event) {
    event.preventDefault();
    const labelEl = document.getElementById('qh-rm-card-label');
    const typeEl = document.getElementById('qh-rm-card-type');
    const expEl = document.getElementById('qh-rm-card-expires');
    const noteEl = document.getElementById('qh-rm-card-note');
    const errEl = document.getElementById('qh-rm-form-error');

    const expiresAt = fromLocalDatetimeInputValue(expEl?.value);
    if (!expiresAt) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = '请选择有效的到期时间';
      }
      return;
    }
    if (errEl) errEl.hidden = true;

    const payload = {
      label: String(labelEl?.value || '').trim(),
      type: typeEl?.value || 'full_reset',
      expiresAt,
      note: String(noteEl?.value || '').trim(),
    };

    const isEdit = Boolean(rmState.editingCardId);
    const res = await apiFetch('/api/reset-cards', {
      method: isEdit ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isEdit ? { id: rmState.editingCardId, ...payload } : payload),
    });
    const out = await readApiResponse(res);
    if (!out.ok || out.json?.ok === false) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = out.json?.error || `保存失败 (${out.status})`;
      }
      return;
    }
    rmState.cardsSeq += 1;
    rmState.cards = out.json.cards || [];
    rmState.editingCardId = null;
    document.getElementById('qh-rm-card-form')?.reset();
    const cancelBtn = document.getElementById('qh-rm-form-cancel');
    if (cancelBtn) cancelBtn.hidden = true;
    const formTitle = document.getElementById('qh-rm-form-title');
    if (formTitle) formTitle.textContent = '新增个人重置卡';
    renderRmDrawerList();
    renderRmHandbar(rmState.dataByPlatform[rmActivePlatform()], rmActivePlatform());
  }

  /* ------------------------------------------------------------------ */
  /* Shared currency / DeepSeek live status / Official API pricing drawer */
  /* ------------------------------------------------------------------ */

  const DS_REASON_LABELS = {
    off_peak_hour: '非忙时时段',
    peak_hour: '忙时时段',
    weekend: '周末闲时',
    holiday: '法定节假日',
    workday_swap_peak: '周末调休补班（忙时）',
    workday_swap_off_peak: '周末调休补班（闲时）',
  };

  const PRICING_DEEPSEEK_SCHEDULE_HINT =
    '忙时：工作日 09-12 / 14-18（北京时间，含法定调休补班）；其余时段及周末/节假日为闲时 5 折';
  const PRICING_FAVORITES_STORAGE_ID = 'qh-pricing-favorites-v1';
  const DEFAULT_PRICING_FAVORITES = Object.freeze([
    'AGY:gemini-4-neon',
    'GPT:gpt-6.3-astra',
    'OPC:deepseek-v4.1-flash',
  ]);
  const LEGACY_BARE_FAV_PLATFORM = Object.freeze({
    'gemini-4-neon': 'AGY',
    'gemini-4-carbon': 'AGY',
    'gemini-4-hydrogen': 'AGY',
    'gemini-4-argon': 'AGY',
    'gemini-helium': 'AGY',
    'claude-opus-5-5': 'AGY',
    'claude-sonnet-5-5': 'AGY',
    'gpt-6.3-astra': 'GPT',
    'gpt-6.2-astra': 'GPT',
    'gpt-6.2-sol': 'GPT',
    'gpt-6.1-sol': 'GPT',
    'gpt-6-astra': 'GPT',
    'gpt-6-sol': 'GPT',
    'deepseek-v4.1-flash': 'OPC',
    'deepseek-v4-flash': 'OPC',
    'deepseek-v4-pro': 'OPC',
  });
  const PRICING_SUBSCRIPTION_ORDER = ['AGY', 'GPT', 'OPC'];
  const PRICING_SUBSCRIPTION_META = {
    AGY: { id: 'AGY', name: 'Antigravity', subtitle: 'Google AI Pro' },
    GPT: { id: 'GPT', name: 'Codex', subtitle: 'ChatGPT Plus' },
    OPC: { id: 'OPC', name: 'OpenCode', subtitle: 'OpenCode Go / Zen' },
  };
  const PRICING_PROVIDER_ORDER = [
    'openai',
    'anthropic',
    'google',
    'deepseek',
    'minimax',
    'xai',
    'alibaba',
    'moonshotai',
    'zhipuai',
    'xiaomi',
  ];
  const PRICING_PROVIDER_LABELS = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    google: 'Google',
    deepseek: 'DeepSeek',
    minimax: 'MiniMax (minimax.io)',
    xai: 'SpaceXSI',
    alibaba: 'Alibaba',
    moonshotai: 'Moonshot AI',
    zhipuai: 'Zhipu AI',
    xiaomi: 'Xiaomi',
  };

  function normalizePricingFavoriteKey(raw, fallbackPlatform = '') {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    const scoped = text.match(/^([A-Za-z0-9_-]+):(.+)$/);
    if (scoped && /^(agy|gpt|opc)$/i.test(scoped[1])) {
      const plat = scoped[1].toUpperCase();
      const canon = scoped[2].trim().toLowerCase();
      return canon ? `${plat}:${canon}` : '';
    }
    const canon = text.toLowerCase();
    const inferredPlat =
      (typeof fallbackPlatform === 'string' && /^(agy|gpt|opc)$/i.test(fallbackPlatform.trim())
        ? fallbackPlatform.trim().toUpperCase()
        : LEGACY_BARE_FAV_PLATFORM[canon]) ||
      (canon.startsWith('gemini') || canon.startsWith('claude')
        ? 'AGY'
        : canon.startsWith('gpt') || /^o[34]\b/.test(canon)
          ? 'GPT'
          : 'OPC');
    return `${inferredPlat}:${canon}`;
  }

  function parsePricingFavoriteKey(rawKey) {
    const normalized = normalizePricingFavoriteKey(rawKey);
    if (!normalized) return null;
    const idx = normalized.indexOf(':');
    if (idx <= 0) return null;
    return {
      key: normalized,
      platform: normalized.slice(0, idx),
      canonicalId: normalized.slice(idx + 1),
    };
  }

  function isScopedPricingFavoriteKey(raw) {
    const text = String(raw ?? '').trim();
    const m = text.match(/^(AGY|GPT|OPC):(.+)$/i);
    return Boolean(m && m[2].trim());
  }

  function normalizePricingFavoritesList(list, { deferBare = false } = {}) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key =
        deferBare && !isScopedPricingFavoriteKey(trimmed)
          ? trimmed.toLowerCase()
          : normalizePricingFavoriteKey(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  }

  function resolveLegacyFavoritePlatform(canon, subs) {
    const matching = [];
    if (subs && typeof subs === 'object') {
      for (const plat of PRICING_SUBSCRIPTION_ORDER) {
        const list = subs[plat]?.models || [];
        if (list.some((m) => (m.canonicalId || m.id) === canon)) {
          matching.push(plat);
        }
      }
    }
    if (matching.length === 1) return matching[0];
    const hinted =
      LEGACY_BARE_FAV_PLATFORM[canon] ||
      (canon.startsWith('gemini') || canon.startsWith('claude')
        ? 'AGY'
        : canon.startsWith('gpt') || /^o[34]\b/.test(canon)
          ? 'GPT'
          : 'OPC');
    if (matching.length > 1) {
      return matching.includes(hinted) ? hinted : matching[0];
    }
    return hinted;
  }

  function reconcileLegacyPricingFavorites(data) {
    const current = Array.isArray(pricingState.favorites) ? pricingState.favorites : [];
    if (!current.some((item) => !isScopedPricingFavoriteKey(item))) return;
    const allModels = Array.isArray(data?.allModels) ? data.allModels : [];
    const subs = pricingSubscriptions(data, allModels);
    const out = [];
    const seen = new Set();
    for (const item of current) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      let key;
      if (isScopedPricingFavoriteKey(trimmed)) {
        key = normalizePricingFavoriteKey(trimmed);
      } else {
        const canon = trimmed.toLowerCase();
        const plat = resolveLegacyFavoritePlatform(canon, subs);
        key = `${plat}:${canon}`;
      }
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    pricingState.favorites = out;
    writePricingFavorites(out);
  }

  function readPricingFavorites() {
    try {
      const raw = window.localStorage.getItem(PRICING_FAVORITES_STORAGE_ID);
      if (raw === null || raw === undefined) return [...DEFAULT_PRICING_FAVORITES];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [...DEFAULT_PRICING_FAVORITES];
      // Keep bare legacy entries until subscription catalog loads so OPC-only
      // models (e.g. claude-haiku-5-5) migrate to their true subscription channel.
      return normalizePricingFavoritesList(parsed, { deferBare: true });
    } catch {
      return [...DEFAULT_PRICING_FAVORITES];
    }
  }

  function writePricingFavorites(list) {
    try {
      window.localStorage.setItem(PRICING_FAVORITES_STORAGE_ID, JSON.stringify(list));
    } catch {}
  }

  const pricingState = {
    open: false,
    loading: false,
    refreshing: false,
    error: '',
    data: null,
    tab: 'favorites', // favorites | subscriptions | all
    subscriptionPlatform: '', // '' | AGY | GPT | OPC
    provider: '', // '' | provider id
    search: '',
    favorites: readPricingFavorites(),
    fetchSeq: 0,
    transitionTimer: null,
    previouslyFocused: null,
    lastCard: null,
  };

  function focusPricingElement(scopeEl, selector, fallbackRoot) {
    for (const root of [scopeEl, fallbackRoot]) {
      try {
        if (!root || typeof root.querySelector !== 'function') continue;
        const el = root.querySelector(selector);
        if (el && typeof el.focus === 'function') {
          el.focus();
          return true;
        }
      } catch {}
    }
    return false;
  }

  function restorePricingFavoriteFocus(canonicalId) {
    if (!pricingState.open) return;
    const tbodyEl = document.getElementById('qh-pricing-tbody');
    const drawer = document.getElementById('qh-pricing-drawer');
    if (canonicalId && focusPricingElement(tbodyEl, `[data-fav-id="${canonicalId}"]`, drawer)) return;
    if (focusPricingElement(tbodyEl, '[data-fav-id]', drawer)) return;
    if (focusPricingElement(tbodyEl, 'button', drawer)) return;
    try {
      drawer?.focus?.();
    } catch {}
  }

  function focusPricingBackButton() {
    if (!pricingState.open) return;
    const byId = document.getElementById('qh-pricing-back-btn');
    if (byId && typeof byId.focus === 'function') {
      try {
        byId.focus();
        return;
      } catch {}
    }
    focusPricingElement(document.getElementById('qh-pricing-breadcrumb'), '#qh-pricing-back-btn', null);
  }

  function focusPricingCard(backTarget) {
    if (!pricingState.open) return;
    const cardsEl = document.getElementById('qh-pricing-cards');
    const kind = backTarget === 'subscriptions' ? 'platform' : 'provider';
    const last = pricingState.lastCard;
    if (last && last.kind === kind && last.value) {
      if (focusPricingElement(cardsEl, `[data-pricing-${kind}="${last.value}"]`, null)) return;
    }
    focusPricingElement(cardsEl, `[data-pricing-${kind}]`, null);
  }

  function togglePricingFavorite(rawKey) {
    const k = normalizePricingFavoriteKey(rawKey);
    if (!k) return;
    // Re-read the latest persisted favorites so multiple open Quota Hub views
    // never clobber each other's toggles.
    pricingState.favorites = readPricingFavorites();
    if (pricingState.data) reconcileLegacyPricingFavorites(pricingState.data);
    const current = [...pricingState.favorites];
    const idx = current.indexOf(k);
    if (idx >= 0) current.splice(idx, 1);
    else current.push(k);
    pricingState.favorites = current;
    writePricingFavorites(current);
    renderPricingDrawer();
    restorePricingFavoriteFocus(k);
  }

  function scheduleDsTransitionRefresh(status) {
    if (pricingState.transitionTimer) {
      clearTimeout(pricingState.transitionTimer);
      pricingState.transitionTimer = null;
    }
    const transitionMs = Date.parse(String(status?.nextTransitionAt || ''));
    if (!Number.isFinite(transitionMs)) return;
    const delay = transitionMs - Date.now();
    if (delay <= 0 || delay > 7 * 24 * 3600 * 1000) return;
    const timer = setTimeout(() => {
      pricingState.transitionTimer = null;
      void loadPricing({ force: false });
    }, delay + 500);
    if (timer && typeof timer.unref === 'function') timer.unref();
    pricingState.transitionTimer = timer;
  }

  function dsReasonLabel(reason, holidayName) {
    if (!reason) return '';
    const base = DS_REASON_LABELS[reason] || String(reason);
    if (reason === 'holiday' && holidayName) return `法定节假日（${holidayName}）`;
    return base;
  }

  function dsIsOffPeak(status) {
    return Boolean(status && typeof status === 'object' && (status.offPeak ?? status.isOffPeak));
  }

  function dsTooltip(status) {
    if (!status || typeof status !== 'object') {
      return `DeepSeek 分时计价状态读取中 · ${PRICING_DEEPSEEK_SCHEDULE_HINT}`;
    }
    const parts = [dsIsOffPeak(status) ? '当前 DeepSeek 闲时 5 折' : '当前 DeepSeek 忙时'];
    const reason = dsReasonLabel(status.reason, status.holidayName);
    if (reason) parts.push(`原因：${reason}`);
    if (status.nextTransitionAt) parts.push(`下次切换：${fmtGmt8DateTime(status.nextTransitionAt)}`);
    parts.push(PRICING_DEEPSEEK_SCHEDULE_HINT);
    return parts.join(' · ');
  }

  function syncCurrencyControls() {
    const cur = diagState.currency === 'CNY' ? 'CNY' : 'USD';
    for (const btn of document.querySelectorAll('[data-diag-cur]')) {
      const active = btn.dataset.diagCur === cur;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    for (const btn of document.querySelectorAll('[data-pricing-cur]')) {
      const active = btn.dataset.pricingCur === cur;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const fxText = `$1 ≈ ¥${Number(diagState.fxRate || 7.25).toFixed(2)}`;
    for (const id of ['qh-diag-fx-pill', 'qh-pricing-fx-pill']) {
      const el = document.getElementById(id);
      if (el) el.textContent = fxText;
    }
  }

  function syncDeepSeekPills() {
    const status = pricingState.data?.deepseekStatus || null;
    const tip = dsTooltip(status);
    const diagHidden = diagActiveScope() === 'gpt';
    const el = document.getElementById('qh-diag-ds-pill');
    if (!el) return;
    let text = 'DeepSeek …';
    let cls = 'qh-ds-pill diag-badge-tip qh-ds-tip';
    if (status && typeof status === 'object') {
      if (dsIsOffPeak(status)) {
        text = 'DeepSeek 闲时 5 折';
        cls = 'qh-ds-pill diag-badge-tip qh-ds-tip is-offpeak';
      } else {
        text = 'DeepSeek 忙时';
        cls = 'qh-ds-pill diag-badge-tip qh-ds-tip is-peak';
      }
    }
    el.textContent = text;
    el.className = cls;
    el.hidden = diagHidden;
    el.removeAttribute?.('title');
    el.setAttribute('data-tip', tip);
    el.setAttribute('aria-label', tip);
  }

  function setSharedCurrency(next) {
    const cur = next === 'CNY' ? 'CNY' : 'USD';
    diagState.currency = cur;
    try {
      window.localStorage.setItem(CURRENCY_PREF_STORAGE_ID, cur);
    } catch {}
    syncCurrencyControls();
    renderDiagPanel();
    renderTokensPanel();
    renderPricingDrawer();
  }

  function applySharedFx(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) return false;
    if (Math.abs(n - diagState.fxRate) < 1e-9) return false;
    diagState.fxRate = n;
    syncCurrencyControls();
    return true;
  }

  function buildRateSummaryTag(rs) {
    if (!rs || typeof rs !== 'object') return '';
    // Token Analytics hover copy is always USD (independent of the diagnostics currency toggle).
    const cur = 'USD';
    const fx = 1;
    if (rs.supportsOffPeak) {
      const off = rs.offPeakRate || { in: rs.in, cache: rs.cache, out: rs.out };
      const peak = rs.peakRate;
      const offStr = `${fmtUnitPrice(off.in, cur, fx)}/${fmtUnitPrice(off.cache, cur, fx)}/${fmtUnitPrice(off.out, cur, fx)}`;
      let peakPart = '';
      if (peak && Number(off.in) > 0 && Number.isFinite(Number(peak.in) / Number(off.in))) {
        const mult = Number(peak.in) / Number(off.in);
        peakPart = `忙时 ${Number.isInteger(mult) ? mult : mult.toFixed(1)}×`;
      }
      return peakPart ? `闲时 ${offStr} · ${peakPart}` : `闲时 ${offStr}`;
    }
    const base = `入 ${fmtUnitPrice(rs.in, cur, fx)} / 缓 ${fmtUnitPrice(rs.cache, cur, fx)} / 出 ${fmtUnitPrice(rs.out, cur, fx)}`;
    const extra = [];
    if (rs.longContextThreshold) extra.push(`${fmtLongContextThresholdK(rs.longContextThreshold)} 阶梯`);
    if (rs.approx) extra.push('≈估算');
    return extra.length ? `${base} · ${extra.join(' · ')}` : base;
  }

  function pricingSourceLabel(source) {
    const s = String(source || '').toLowerCase();
    if (s === 'models.dev') return 'models.dev';
    if (s === 'baseline') return '官方基线';
    if (s === 'override') return '自定义';
    if (s === 'fallback') return '回退基准';
    return source ? String(source) : '未知来源';
  }

  function fmtLongContextThresholdK(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) return '长上下文';
    if (num >= 1000000) return `>${(num / 1000000).toFixed(num % 1000000 === 0 ? 0 : 1)}M`;
    if (num % 1000 === 0) return `>${num / 1000}k`;
    return `>${Math.round(num / 1000)}k`;
  }

  function pricingNormalizeReleaseDate(value) {
    const text = String(value ?? '').trim().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function pricingExtractVersion(value) {
    const text = String(value ?? '').toLowerCase();
    if (!text) return [];
    const dotted = text.match(/(\d+(?:\.\d+)+)/);
    if (dotted) return dotted[1].split('.').map((n) => Number(n) || 0);
    const claudeMajorMinor = text.match(/claude-(?:opus|sonnet|haiku)-(\d+)-(\d+)/);
    if (claudeMajorMinor) return [Number(claudeMajorMinor[1]) || 0, Number(claudeMajorMinor[2]) || 0];
    const single = text.match(/(\d+)/);
    return single ? [Number(single[1]) || 0] : [];
  }

  function pricingCompareNewestFirst(a, b) {
    const da = pricingNormalizeReleaseDate(a?.releaseDate);
    const db = pricingNormalizeReleaseDate(b?.releaseDate);
    if (da !== db) {
      if (!da) return 1;
      if (!db) return -1;
      return da < db ? 1 : -1;
    }
    const idA = a?.canonicalId || a?.id || a?.displayName;
    const idB = b?.canonicalId || b?.id || b?.displayName;
    const va = pricingExtractVersion(idA);
    const vb = pricingExtractVersion(idB);
    const len = Math.max(va.length, vb.length);
    for (let i = 0; i < len; i += 1) {
      const x = va[i] || 0;
      const y = vb[i] || 0;
      if (x !== y) return y - x;
    }
    const na = String(a?.displayName || idA || '');
    const nb = String(b?.displayName || idB || '');
    if (na !== nb) return na.localeCompare(nb);
    return String(idA || '').localeCompare(String(idB || ''));
  }

  function pricingHumanizeId(id) {
    const text = String(id || '')
      .replace(/[-_/]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '未知模型';
    return text
      .split(' ')
      .map((part) => {
        if (/^(gpt|ai|api)$/i.test(part)) return part.toUpperCase();
        if (/^o\d+$/i.test(part)) return part.toLowerCase();
        return part.charAt(0).toUpperCase() + part.slice(1);
      })
      .join(' ');
  }

  function pricingCleanDisplayName(entry) {
    const canonical = entry?.canonicalId || entry?.id || '';
    let name = String(entry?.displayName || '').trim();
    if (!name) return pricingHumanizeId(canonical);
    if (/^orchestrator\b/i.test(name)) return pricingHumanizeId(canonical);
    name = name.replace(/\s*\((?:high|medium|low|orchestrator[^)]*)\)\s*$/gi, '').trim();
    name = name.replace(/\s*\([^)]*\)\s*$/g, '').trim();
    return name || pricingHumanizeId(canonical);
  }

  function pricingProviderLabel(provider, data) {
    const id = String(provider || '').trim();
    if (!id) return '';
    const custom = Array.isArray(data?.providers)
      ? data.providers.find((p) => String(p?.id || '').toLowerCase() === id.toLowerCase())
      : null;
    if (custom?.name) return String(custom.name);
    if (PRICING_PROVIDER_LABELS[id.toLowerCase()]) return PRICING_PROVIDER_LABELS[id.toLowerCase()];
    return id.charAt(0).toUpperCase() + id.slice(1);
  }

  function matchPricingSearch(entry, query, data = null) {
    if (!entry || typeof entry !== 'object') return false;
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return true;
    const providerRaw = String(entry.provider || '').trim();
    const providerKey = providerRaw.toLowerCase();
    const providerLabel = pricingProviderLabel(providerRaw, data);
    const fallbackLabel = PRICING_PROVIDER_LABELS[providerKey] || '';
    const fields = [
      entry.displayName,
      pricingCleanDisplayName(entry),
      entry.canonicalId,
      entry.id,
      providerRaw,
      providerKey,
      providerLabel,
      fallbackLabel,
      entry.platform,
    ];
    return fields.some((value) => String(value || '').toLowerCase().includes(q));
  }

  const BRAND_LOGOS_STORAGE_ID = 'qh_brand_logos_v1';
  const BRAND_LOGO_PLATFORM_IDS = ['agy', 'gpt', 'opc'];
  const UNSAFE_BRAND_LOGO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  // Offline fallback SVGs mirrored from sidecar/lib/builtin-snapshot.json (logos.platforms / logos.providers).
  const BUILTIN_BRAND_LOGOS = Object.freeze({
    platforms: Object.freeze({
      agy: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><mask height=\"23\" id=\"lobe-icons-antigravity-0-_R_0_\" maskUnits=\"userSpaceOnUse\" width=\"24\" x=\"0\" y=\"1\"><path d=\"M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z\" fill=\"#fff\"></path></mask><g mask=\"url(#lobe-icons-antigravity-0-_R_0_)\"><g filter=\"url(#lobe-icons-antigravity-1-_R_0_)\"><path d=\"M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z\" fill=\"#FFE432\"></path></g><g filter=\"url(#lobe-icons-antigravity-2-_R_0_)\"><path d=\"M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z\" fill=\"#FC413D\"></path></g><g filter=\"url(#lobe-icons-antigravity-3-_R_0_)\"><path d=\"M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z\" fill=\"#00B95C\"></path></g><g filter=\"url(#lobe-icons-antigravity-4-_R_0_)\"><path d=\"M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z\" fill=\"#00B95C\"></path></g><g filter=\"url(#lobe-icons-antigravity-5-_R_0_)\"><path d=\"M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z\" fill=\"#00B95C\"></path></g><g filter=\"url(#lobe-icons-antigravity-6-_R_0_)\"><path d=\"M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z\" fill=\"#3186FF\"></path></g><g filter=\"url(#lobe-icons-antigravity-7-_R_0_)\"><path d=\"M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z\" fill=\"#FBBC04\"></path></g><g filter=\"url(#lobe-icons-antigravity-8-_R_0_)\"><path d=\"M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z\" fill=\"#3186FF\"></path></g><g filter=\"url(#lobe-icons-antigravity-9-_R_0_)\"><path d=\"M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z\" fill=\"#749BFF\"></path></g><g filter=\"url(#lobe-icons-antigravity-10-_R_0_)\"><path d=\"M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z\" fill=\"#FC413D\"></path></g><g filter=\"url(#lobe-icons-antigravity-11-_R_0_)\"><path d=\"M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z\" fill=\"#FFEE48\"></path></g></g><defs><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"17.587\" id=\"lobe-icons-antigravity-1-_R_0_\" width=\"19.838\" x=\"-3.288\" y=\"-11.917\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"1.117\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"38.565\" id=\"lobe-icons-antigravity-2-_R_0_\" width=\"38.9\" x=\"4.251\" y=\"-13.493\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"5.4\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"36.517\" id=\"lobe-icons-antigravity-3-_R_0_\" width=\"40.955\" x=\"-21.889\" y=\"-10.592\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.591\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"36.517\" id=\"lobe-icons-antigravity-4-_R_0_\" width=\"40.955\" x=\"-21.889\" y=\"-10.592\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.591\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"36.595\" id=\"lobe-icons-antigravity-5-_R_0_\" width=\"36.632\" x=\"-19.099\" y=\"-10.278\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.591\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"34.087\" id=\"lobe-icons-antigravity-6-_R_0_\" width=\"33.533\" x=\".981\" y=\"8.758\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.363\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"35.276\" id=\"lobe-icons-antigravity-7-_R_0_\" width=\"35.978\" x=\"-6.143\" y=\"-21.659\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.954\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"46.523\" id=\"lobe-icons-antigravity-8-_R_0_\" width=\"45.114\" x=\"-11.96\" y=\"-.46\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.531\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"24.054\" id=\"lobe-icons-antigravity-9-_R_0_\" width=\"25.094\" x=\"10.485\" y=\".58\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.159\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"30.007\" id=\"lobe-icons-antigravity-10-_R_0_\" width=\"33.508\" x=\"5.833\" y=\"-12.467\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"2.669\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"26.151\" id=\"lobe-icons-antigravity-11-_R_0_\" width=\"22.194\" x=\"-8.355\" y=\"-8.876\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.303\"></feGaussianBlur></filter></defs></svg>", multicolor: true }),
      gpt: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z\" fill=\"#fff\"></path><path d=\"M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z\" fill=\"url(#lobe-icons-codex-_R_0_)\"></path><defs><linearGradient gradientUnits=\"userSpaceOnUse\" id=\"lobe-icons-codex-_R_0_\" x1=\"12\" x2=\"12\" y1=\"3\" y2=\"21\"><stop stop-color=\"#B1A7FF\"></stop><stop offset=\".5\" stop-color=\"#7A9DFF\"></stop><stop offset=\"1\" stop-color=\"#3941FF\"></stop></linearGradient></defs></svg>", multicolor: true }),
      opc: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" fill=\"none\"><path d=\"M15.6 17.4H8.4V10.2H15.6V17.4Z\" fill=\"currentColor\" fill-opacity=\"0.4\"/><path d=\"M15.6 6.6H8.4V17.4H15.6V6.6ZM19.2 21H4.8V3H19.2V21Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
    }),
    providers: Object.freeze({
      alibaba: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M37.9998 23.021C33.7998 25.2889 29.5698 27.3649 24.8614 28.3069C23.8114 28.5154 22.6474 28.5154 21.5809 28.3714C20.5639 28.2439 20.0554 27.3484 20.4169 26.4064C20.7619 25.5289 21.2209 24.635 21.8119 23.9C23.0899 22.3025 24.5329 20.849 25.8289 19.268C26.6203 18.2991 27.3335 17.2689 27.9618 16.187C28.4208 15.4205 28.2078 14.4935 27.4038 14.111C26.0584 13.4556 24.6154 12.9936 23.1889 12.4986C23.0239 12.4341 22.7779 12.6096 22.4509 12.7221C22.8604 13.0881 23.1559 13.3596 23.5654 13.727C19.3339 14.447 15.3305 15.467 11.4455 16.874C11.4275 16.9535 11.396 17.0165 11.411 17.0495C11.9855 17.927 11.723 18.5975 10.886 19.1405C10.5611 19.3531 10.2732 19.6176 10.034 19.9235C12.593 20.6735 14.873 20.243 17.0539 18.821C16.9234 18.6305 16.7914 18.455 16.6609 18.263C17.4799 18.407 17.9719 18.854 18.0379 19.556C18.0544 19.7165 17.9569 19.8755 17.9074 20.036C17.7919 19.907 17.6449 19.781 17.5474 19.6355C17.4799 19.5395 17.4634 19.4285 17.4154 19.268C14.8235 20.993 12.035 21.425 8.96751 20.531C8.96751 21.137 8.93451 21.6485 8.98401 22.1435C9.01701 22.574 8.83701 22.766 8.44401 22.9895C7.55752 23.5325 6.63803 24.092 5.90003 24.8105C5.01504 25.6879 5.34354 26.7589 6.54053 27.2059C7.90102 27.7159 9.329 27.7309 10.7555 27.5569C12.4445 27.3484 14.1005 27.0769 15.9394 26.8219C13.79 27.8269 11.6735 28.5319 9.4445 28.8169C7.88452 29.0269 6.32753 29.1379 4.78554 28.6909C2.57156 28.0684 1.58607 26.4394 2.16057 24.251C2.70206 22.2065 4.01455 20.5775 5.42454 19.076C10.133 14.078 16.0864 11.5401 22.9744 11.0286C24.5824 10.9176 26.2069 11.1246 27.7143 11.7951C29.8308 12.7536 30.7173 14.78 29.6838 16.826C29.0118 18.1835 28.0758 19.4285 27.1413 20.6585C26.2234 21.872 25.1899 22.9895 24.2224 24.155C23.9434 24.506 23.6809 24.875 23.4679 25.2724C23.0569 26.0224 23.3359 26.5174 24.2059 26.4394C26.0254 26.2624 27.8808 26.1199 29.6358 25.6729C32.2098 25.0174 34.7193 24.092 37.2618 23.2775C37.5243 23.213 37.7703 23.117 37.9998 23.0225V23.021Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      anthropic: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M26.9568 9.88184H22.1265L30.7753 31.7848H35.4917L26.9568 9.88184ZM13.028 9.88184L4.4917 31.7848H9.32203L11.2305 27.1793H20.2166L22.0126 31.6724H26.8444L18.0832 9.88184H13.028ZM12.5783 23.1361L15.4987 15.3853L18.5315 23.1361H12.5783Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      deepseek: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M35.6638 9.91965C35.3251 9.75432 35.1785 10.0703 34.9811 10.2316C34.9131 10.2836 34.8558 10.3516 34.7985 10.413C34.3025 10.9423 33.7238 11.289 32.9678 11.2476C31.8625 11.1863 30.9186 11.533 30.0839 12.3783C29.9066 11.3356 29.3173 10.7143 28.4213 10.3143C27.9519 10.1063 27.4773 9.89965 27.148 9.44766C26.9186 9.12633 26.856 8.76767 26.7413 8.41568C26.668 8.20235 26.5946 7.98502 26.3506 7.94902C26.084 7.90769 25.98 8.13035 25.876 8.31702C25.4587 9.07967 25.2973 9.91965 25.3133 10.7703C25.3493 12.6849 26.1573 14.2102 27.764 15.2942C27.9466 15.4182 27.9933 15.5435 27.9359 15.7249C27.8266 16.0982 27.696 16.4609 27.5813 16.8355C27.508 17.0742 27.3986 17.1248 27.1426 17.0222C26.2777 16.6504 25.4919 16.1164 24.828 15.4489C23.6854 14.3449 22.6534 13.1263 21.3654 12.1716C21.067 11.9511 20.7606 11.7416 20.4468 11.5436C19.1335 10.2676 20.6201 9.21967 20.9641 9.09567C21.3241 8.965 21.0881 8.51968 19.9254 8.52501C18.7628 8.53035 17.6988 8.91834 16.3428 9.43699C16.1413 9.51421 15.934 9.57529 15.7229 9.61966C14.4557 9.38091 13.1598 9.33506 11.8789 9.48366C9.36565 9.76365 7.35902 10.953 5.88305 12.9809C4.10975 15.4182 3.69243 18.1888 4.20308 21.0768C4.74041 24.122 6.29504 26.6433 8.683 28.6139C11.1603 30.6579 14.0122 31.6592 17.2668 31.4672C19.2428 31.3539 21.4441 31.0886 23.9254 28.9873C24.552 29.2993 25.208 29.4233 26.2986 29.5166C27.1386 29.5953 27.9466 29.4766 28.5719 29.3459C29.5519 29.1379 29.4839 28.23 29.1306 28.0646C26.2573 26.726 26.888 27.2713 26.3133 26.83C27.7746 25.102 29.9746 23.3074 30.8359 17.4928C30.9026 17.0302 30.8452 16.7395 30.8359 16.3662C30.8306 16.1395 30.8826 16.0502 31.1426 16.0249C31.8639 15.95 32.5637 15.7349 33.2025 15.3915C35.0638 14.3742 35.8158 12.7049 35.9931 10.7023C36.0198 10.3956 35.9878 10.081 35.6638 9.91965ZM19.4414 27.9433C16.6562 25.754 15.3055 25.0327 14.7482 25.0634C14.2256 25.0954 14.3202 25.6913 14.4349 26.0807C14.5549 26.4647 14.7109 26.7286 14.9295 27.066C15.0815 27.2886 15.1855 27.6206 14.7789 27.87C13.8816 28.4246 12.3229 27.6833 12.2496 27.6473C10.435 26.578 8.91632 25.1673 7.84834 23.2381C6.81637 21.3808 6.21638 19.3888 6.11771 17.2622C6.09105 16.7475 6.24171 16.5662 6.7537 16.4729C7.42583 16.3442 8.11451 16.3267 8.79233 16.4209C11.6349 16.8368 14.0536 18.1075 16.0828 20.1194C17.2402 21.2661 18.1161 22.6354 19.0188 23.974C19.9788 25.3953 21.0108 26.75 22.3254 27.8593C22.7894 28.2486 23.1587 28.5446 23.5134 28.7619C22.4441 28.8819 20.6601 28.9086 19.4414 27.9433ZM20.7748 19.3568C20.7745 19.2906 20.7904 19.2253 20.8211 19.1666C20.8517 19.1078 20.8962 19.0575 20.9507 19.0198C21.0052 18.9821 21.068 18.9583 21.1337 18.9503C21.1995 18.9424 21.2662 18.9505 21.3281 18.9741C21.407 19.0024 21.475 19.0546 21.5228 19.1235C21.5706 19.1923 21.5958 19.2743 21.5947 19.3581C21.5949 19.4123 21.5843 19.4659 21.5636 19.5159C21.5428 19.5659 21.5123 19.6113 21.4738 19.6494C21.4354 19.6875 21.3897 19.7176 21.3395 19.7378C21.2893 19.7581 21.2356 19.7682 21.1814 19.7675C21.1277 19.7676 21.0745 19.7571 21.0248 19.7365C20.9752 19.7158 20.9302 19.6855 20.8925 19.6473C20.8548 19.609 20.825 19.5636 20.805 19.5138C20.785 19.4639 20.7739 19.4105 20.7748 19.3568ZM24.9213 21.4848C24.6547 21.5928 24.3893 21.6861 24.1347 21.6981C23.7516 21.7114 23.3756 21.5918 23.0707 21.3594C22.7054 21.0528 22.4441 20.8821 22.3347 20.3488C22.297 20.0881 22.3042 19.823 22.3561 19.5648C22.4494 19.1288 22.3454 18.8488 22.0374 18.5955C21.7881 18.3875 21.4694 18.3302 21.1201 18.3302C21.0005 18.3232 20.8843 18.2875 20.7814 18.2262C20.6348 18.1542 20.5148 17.9728 20.6294 17.7488C20.6668 17.6768 20.8428 17.5008 20.8854 17.4688C21.3601 17.1995 21.9081 17.2875 22.4134 17.4902C22.8827 17.6822 23.2374 18.0342 23.748 18.5328C24.2694 19.1341 24.364 19.3008 24.6613 19.7515C24.896 20.1048 25.1093 20.4674 25.2547 20.8821C25.344 21.1421 25.2293 21.3541 24.9213 21.4848Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      google: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M37 20.034C27.8809 20.5837 20.5808 27.8809 20.0326 37H19.966C19.4163 27.8809 12.1177 20.5837 3 20.034V19.9674C12.1191 19.4163 19.4163 12.1191 19.966 3H20.0326C20.5822 12.1191 27.8809 19.4163 37 19.9674V20.034Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      minimax: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M17.8758 9.20865C17.8758 8.59461 17.3777 8.09634 16.7663 8.09634C16.155 8.09634 15.6567 8.59575 15.6567 9.20865V27.6446C15.6567 29.0714 14.4985 30.2324 13.0755 30.2324C11.6523 30.2324 10.4941 29.0714 10.4941 27.6446V15.8167C10.4941 15.2027 9.99591 14.7044 9.38453 14.7044C8.77316 14.7044 8.275 15.2038 8.275 15.8167V20.8301C8.275 22.2567 7.11678 23.4179 5.69364 23.4179C4.2705 23.4179 3.1123 22.2567 3.1123 20.8301V19.0129C3.1123 18.6054 3.44177 18.2752 3.84822 18.2752C4.25467 18.2752 4.58413 18.6054 4.58413 19.0129V20.8301C4.58413 21.4441 5.08227 21.9424 5.69364 21.9424C6.30502 21.9424 6.80317 21.443 6.80317 20.8301V15.8167C6.80317 14.39 7.96139 13.2289 9.38453 13.2289C10.8077 13.2289 11.9659 14.39 11.9659 15.8167V27.6446C11.9659 28.2587 12.4641 28.7569 13.0755 28.7569C13.6868 28.7569 14.1849 28.2575 14.1849 27.6446V20.4123V9.20865C14.1849 7.78194 15.3431 6.62082 16.7663 6.62082C18.1894 6.62082 19.3476 7.78194 19.3476 9.20865V24.4746C19.3476 24.8821 19.0182 25.2123 18.6117 25.2123C18.2053 25.2123 17.8758 24.8821 17.8758 24.4746V9.20865ZM31.531 13.2289C30.1079 13.2289 28.9496 14.39 28.9496 15.8167V25.6969C28.9496 26.311 28.4515 26.8093 27.8401 26.8093C27.2287 26.8093 26.7306 26.3099 26.7306 25.6969V9.20865C26.7306 7.78194 25.5723 6.62082 24.1492 6.62082C22.7261 6.62082 21.5679 7.78194 21.5679 9.20865V30.1383C21.5679 30.7523 21.0697 31.2506 20.4583 31.2506C19.8469 31.2506 19.3488 30.7511 19.3488 30.1383V27.5471C19.3488 27.1396 19.0194 26.8093 18.6129 26.8093C18.2065 26.8093 17.877 27.1396 17.877 27.5471V30.1383C17.877 31.565 19.0352 32.7261 20.4583 32.7261C21.8815 32.7261 23.0397 31.565 23.0397 30.1383V9.20865C23.0397 8.59461 23.5378 8.09634 24.1492 8.09634C24.7605 8.09634 25.2587 8.59575 25.2587 9.20865V25.6969C25.2587 27.1237 26.417 28.2848 27.8401 28.2848C29.2632 28.2848 30.4215 27.1237 30.4215 25.6969V15.8167C30.4215 15.2027 30.9196 14.7044 31.531 14.7044C32.1424 14.7044 32.6405 15.2038 32.6405 15.8167V24.4746C32.6405 24.8821 32.97 25.2123 33.3764 25.2123C33.7829 25.2123 34.1123 24.8821 34.1123 24.4746V15.8167C34.1123 14.39 32.9541 13.2289 31.531 13.2289Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      moonshotai: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M5.85893 26.3499L18.1801 29.6463C18.1635 30.5223 18.1894 31.3987 18.2576 32.2722L25.9507 34.3298C23.669 35.2716 21.1952 35.6547 18.7355 35.4471L18.503 35.4265L18.4462 35.4213L18.3377 35.4097L18.2163 35.3968C18.1486 35.3886 18.081 35.38 18.0135 35.3709L17.8753 35.3528L17.7332 35.3322C17.5951 35.3121 17.4573 35.2901 17.3198 35.2663L17.2656 35.256L17.1687 35.2392L17.0305 35.2133L16.9401 35.194L16.82 35.1694L16.7231 35.1488L16.6004 35.1229L16.4751 35.0932L16.3537 35.0648L16.2659 35.0428L16.1522 35.0144L16.0359 34.9834L15.9132 34.9511L15.8073 34.9214L15.6665 34.8827L15.5864 34.8568L15.4779 34.8245L15.3578 34.7884L15.2222 34.7445L15.1473 34.7199L15.0439 34.6863L14.9277 34.6463L14.8424 34.6153C14.8235 34.6089 14.8045 34.6025 14.7856 34.5959L14.6978 34.5636L14.5673 34.5158L14.4937 34.4874L14.3904 34.4487L14.278 34.4035L14.1643 34.3583L14.0623 34.3169L13.9396 34.2653L13.8582 34.2291L13.7768 34.1942C13.7591 34.1865 13.7415 34.1788 13.7239 34.171L13.6386 34.1322L13.5056 34.0715L13.4384 34.0405L13.3144 33.9811L13.2343 33.9423L13.1258 33.8907L13.0147 33.8338L12.8946 33.7731L12.8274 33.7383L12.6944 33.6672L12.6208 33.6285L12.5459 33.5871C12.526 33.576 12.5062 33.5648 12.4864 33.5536L12.365 33.4851L12.2875 33.4412L12.2217 33.4024L12.1287 33.3495L12.0227 33.2849L11.9026 33.2126L11.8354 33.1712L11.7269 33.1028L11.6482 33.0524L11.5461 32.9878L11.4557 32.9271L11.3872 32.8819C11.3639 32.8665 11.3407 32.851 11.3175 32.8354L11.2607 32.7966L11.2038 32.7579C11.1866 32.7459 11.1693 32.7338 11.1522 32.7217L11.0785 32.6701L10.9804 32.6003L10.8912 32.5357L10.7957 32.466L10.7233 32.4117L10.6252 32.3381L10.527 32.2619L10.4159 32.1753L10.3578 32.1301L10.2751 32.063L10.1795 31.9855L10.0646 31.8912L10.0052 31.8408L9.94575 31.7904C9.92717 31.7746 9.90866 31.7586 9.8902 31.7426L9.83208 31.691L9.75329 31.6225L9.66287 31.5424L9.57504 31.4649L9.49496 31.39L9.40841 31.3099L9.33996 31.2453L9.22629 31.1368C9.18345 31.0953 9.14082 31.0535 9.09842 31.0116L9.06096 30.9754L9.008 30.9211L8.91887 30.8307L8.85429 30.7648L8.78971 30.6964C8.71592 30.6207 8.64357 30.5436 8.57271 30.4652L8.46938 30.3515L8.38929 30.2611L8.29758 30.1578L8.24333 30.0945L8.17488 30.0144L8.09996 29.9266L8.04054 29.8542C8.02888 29.8401 8.01725 29.8258 8.00567 29.8116L7.94754 29.7406L7.86229 29.6346L7.80934 29.5675L7.74475 29.4848L7.71892 29.4525C6.97985 28.4945 6.3556 27.4532 5.85893 26.3499ZM4.54143 18.8661L19.2057 22.7888C18.9602 23.6439 18.758 24.5109 18.5999 25.3864L32.5718 29.1244C31.8777 30.0748 31.0782 30.9436 30.1887 31.7142L5.34872 25.0673L5.32805 25.0079L5.28284 24.8736C5.26087 24.8078 5.23934 24.742 5.21826 24.676L5.20922 24.6462C5.1098 24.3302 5.02063 24.011 4.94184 23.6891L4.90309 23.5264L4.87984 23.423L4.85272 23.2978L4.82947 23.1931L4.80622 23.0769L4.78426 22.9684L4.76101 22.847C4.72743 22.6648 4.69643 22.4814 4.6693 22.2967L4.64735 22.1443L4.63314 22.0371L4.61635 21.9053C4.6077 21.8361 4.59952 21.7668 4.5918 21.6974L4.58535 21.6367C4.48884 20.7162 4.47414 19.7891 4.54143 18.8661ZM6.59905 12.214L22.0318 16.3421C21.5565 17.1236 21.1212 17.9322 20.7273 18.764L35.3166 22.6674C35.1332 23.7266 34.8413 24.7496 34.4538 25.7222L19.5351 21.731L4.66026 17.7526L4.67964 17.6235L4.68997 17.5602L4.70289 17.4736L4.72226 17.3613L4.74551 17.2347C4.7791 17.0435 4.81785 16.8536 4.85918 16.6638L4.89534 16.5036L4.92118 16.3938L4.95218 16.2685C4.98059 16.1523 5.0103 16.036 5.04259 15.9224L5.07876 15.7906L5.10847 15.6834L5.14722 15.5542L5.17951 15.4483L5.21826 15.3243L5.25184 15.2184L5.29189 15.0957C5.62637 14.0924 6.06355 13.1262 6.59646 12.2127L6.59905 12.214ZM12.3366 6.53068L26.913 10.4289C26.1438 11.1271 25.4158 11.8693 24.7327 12.6519L34.8374 15.3553C35.1823 16.4558 35.4083 17.608 35.5 18.7976L7.22034 11.2336L7.27846 11.1497L7.31334 11.098L7.365 11.027L7.42442 10.943L7.49546 10.8448L7.56521 10.7518L7.64788 10.6407L7.71246 10.5568L7.78609 10.4625L7.85713 10.3721L7.93463 10.2765L8.00567 10.1874L8.08963 10.0879L8.15938 10.0027L8.24463 9.90321L8.31308 9.82571L8.40608 9.71979L8.47454 9.64229L8.56108 9.54671L8.63083 9.47179L8.72512 9.37104L8.80004 9.29354L8.88142 9.207L9.09842 8.98742L9.22758 8.86084L9.30379 8.7885L9.40196 8.69679C10.2922 7.86254 11.2771 7.13554 12.3366 6.53068ZM20.022 4.50018H20.1473L20.2532 4.50147L20.3423 4.50277L20.4121 4.50535L20.4999 4.50793L20.5593 4.50922L20.6575 4.5131L20.7182 4.51568L20.7957 4.51956L20.8655 4.52214L20.9778 4.5286L21.1135 4.53764L21.2995 4.55185L21.4131 4.56089L21.47 4.56606L21.5694 4.57639L21.6753 4.58672L21.736 4.59318L21.8678 4.60868L21.9324 4.61643L22.0719 4.63452L22.1765 4.64743L22.2308 4.65518L22.3147 4.6681L22.5821 4.70943L22.6725 4.72493L22.7565 4.73914L22.9373 4.77272L23.0561 4.79597L23.1982 4.82439L23.2576 4.83731L23.3545 4.85797L23.4075 4.87089L23.4875 4.88768L23.5418 4.9006L23.6257 4.91997L23.689 4.93547L23.7807 4.95743L23.9047 4.98843L24.0494 5.02718L24.1954 5.06593L24.3413 5.10726L24.4059 5.12664L24.4963 5.15247L24.5971 5.18347L24.6914 5.21318L24.756 5.23385L24.8205 5.25451L24.9187 5.28681L25.0466 5.32943L25.1783 5.37593L25.2403 5.39789L25.323 5.4276L25.4431 5.47151L25.5852 5.52447L25.735 5.5826L25.8642 5.63426L25.9249 5.6601L26.0024 5.6911L26.0554 5.71435L26.1367 5.74793L26.1884 5.77118L26.262 5.80347L26.4041 5.86547L26.5333 5.92489L26.6289 5.97009L26.7257 6.01659L26.8032 6.05276L26.9221 6.11218L27.0396 6.1703L27.1714 6.23747L27.2398 6.27364L27.3031 6.30722L27.3625 6.33822L27.44 6.38084L27.493 6.40926L27.5602 6.44672L27.6738 6.5113L27.8107 6.5888L27.9231 6.65468L27.9967 6.69859L28.0652 6.73993L28.1892 6.81613L28.3029 6.88718L28.4294 6.96726L28.4759 6.99826L28.5586 7.05122L28.6671 7.12355L28.7188 7.15842L28.7989 7.21267L28.8789 7.26822L28.9086 7.29017C28.9784 7.33797 29.0481 7.38705 29.1166 7.43742L29.2238 7.51492L29.3078 7.57692L29.3801 7.63246L29.4912 7.71642L29.5971 7.79909L29.6488 7.83784L29.7134 7.8908L29.8244 7.97992L29.9265 8.06388L30.0363 8.15559C30.9559 8.93059 31.7839 9.81279 32.5021 10.779L13.8285 5.7841L13.9086 5.74922L13.9925 5.71305L14.0971 5.66914L14.2082 5.62393C14.3542 5.5658 14.5014 5.50768 14.6487 5.45472L14.7727 5.40951L14.8928 5.36689L15.0013 5.32814L15.1253 5.2881C15.2377 5.24935 15.3526 5.21318 15.4663 5.17831L15.5839 5.14343L15.6949 5.11114L15.8267 5.07239L15.9365 5.04268L16.0656 5.0091L16.1767 4.9781L16.293 4.94839L16.4105 4.91997L16.5332 4.89156L16.6495 4.86572L16.7761 4.8386L16.8936 4.81276L17.0163 4.78951L17.1351 4.76627L17.2643 4.74302L17.3818 4.72235L17.5084 4.70039L17.6273 4.68231L17.7526 4.66293L17.8714 4.64614L18.0031 4.62935L18.1207 4.61385L18.2563 4.59835L18.3726 4.58543L18.5082 4.57252C18.6283 4.5596 18.7484 4.54927 18.8698 4.54152L19.0068 4.53118L19.123 4.52472L19.2651 4.51697L19.3852 4.51181L19.5144 4.50664L19.6397 4.50406L19.7675 4.50147L20.022 4.49889V4.50018Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      openai: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M32.8377 17.282C33.2127 16.25 33.3072 15.218 33.2127 14.1875C33.1197 13.1571 32.7447 12.1251 32.2752 11.1876C31.4322 9.78209 30.2127 8.6571 28.8072 8.0001C27.3072 7.34461 25.7127 7.15711 24.1197 7.53211C23.3698 6.78212 22.5253 6.12512 21.5878 5.65713C20.6503 5.18913 19.5253 5.00013 18.4948 5.00013C16.8851 4.99074 15.3125 5.48246 13.9948 6.40712C12.6824 7.34311 11.7449 8.6571 11.2754 10.1571C10.1504 10.4376 9.21289 10.9071 8.27539 11.4696C7.4324 12.1251 6.77541 12.9696 6.21291 13.8126C5.36992 15.2195 5.08792 16.8125 5.27542 18.407C5.46399 19.9968 6.11605 21.496 7.1504 22.718C6.79608 23.7086 6.66795 24.7659 6.77541 25.8124C6.86991 26.8444 7.2449 27.8749 7.7129 28.8124C8.55739 30.2194 9.77538 31.3444 11.1824 31.9999C12.6824 32.6569 14.2753 32.8444 15.8698 32.4694C16.6198 33.2194 17.4628 33.8749 18.4003 34.3444C19.3378 34.8139 20.4628 34.9999 21.4948 34.9999C23.1043 35.0097 24.6769 34.5185 25.9947 33.5944C27.3072 32.6569 28.2447 31.3444 28.7127 29.8444C29.7719 29.6432 30.7682 29.1934 31.6197 28.5319C32.4627 27.8749 33.2127 27.1249 33.6822 26.1874C34.5251 24.7819 34.8071 23.1875 34.6196 21.5945C34.4322 20 33.8697 18.5015 32.8377 17.282ZM21.5878 33.0304C20.0878 33.0304 18.9628 32.5609 17.9323 31.7179C17.9323 31.7179 18.0253 31.6234 18.1198 31.6234L24.1197 28.1554C24.2862 28.0803 24.4196 27.9469 24.4947 27.7804C24.5698 27.636 24.6021 27.4731 24.5877 27.3109V18.875L27.1197 20.375V27.3124C27.1455 28.0547 27.0215 28.7945 26.755 29.4878C26.4885 30.181 26.085 30.8134 25.5687 31.3473C25.0523 31.8811 24.4337 32.3054 23.7497 32.5949C23.0658 32.8843 22.3305 33.0314 21.5878 33.0304ZM9.49488 27.8749C8.83789 26.7499 8.55739 25.4374 8.83789 24.125C8.83789 24.125 8.93239 24.2195 9.02539 24.2195L15.0253 27.6874C15.1693 27.7638 15.3325 27.7966 15.4948 27.7819C15.6823 27.7819 15.8698 27.7819 15.9628 27.6874L23.2753 23.4695V26.3749L17.1823 29.9374C16.5506 30.3042 15.8527 30.5427 15.1287 30.6393C14.4046 30.7358 13.6686 30.6884 12.9629 30.4999C11.4629 30.1249 10.2449 29.1874 9.49488 27.8749ZM7.9004 14.8445C8.56239 13.7234 9.58826 12.8627 10.8074 12.4056V19.532C10.8074 19.718 10.8074 19.907 10.9004 20C10.9755 20.1665 11.1089 20.2998 11.2754 20.375L18.5878 24.5944L16.0573 26.0944L10.0574 22.625C9.41842 22.2639 8.85742 21.7797 8.40684 21.2004C7.95627 20.6211 7.62506 19.9582 7.4324 19.25C7.05741 17.8445 7.1504 16.157 7.9004 14.8445ZM28.6197 19.625L21.3073 15.407L23.8377 13.9071L29.8377 17.375C30.7752 17.9375 31.5252 18.6875 31.9947 19.625C32.4642 20.5625 32.7447 21.5945 32.6502 22.7195C32.5603 23.7755 32.1699 24.7837 31.5252 25.6249C30.8697 26.4694 30.0252 27.1249 28.9947 27.4999V20.375C28.9947 20.1875 28.9947 20 28.9002 19.907C28.9002 19.907 28.8072 19.718 28.6197 19.625ZM31.1502 15.875C31.1502 15.875 31.0572 15.782 30.9627 15.782L24.9627 12.3126C24.7752 12.2196 24.6822 12.2196 24.4947 12.2196C24.3072 12.2196 24.1197 12.2196 24.0252 12.3126L16.7128 16.532V13.6251L22.8073 10.0626C23.7448 9.50009 24.7752 9.31259 25.9002 9.31259C26.9322 9.31259 27.9627 9.68759 28.9002 10.3446C29.7447 11.0001 30.4947 11.8446 30.8697 12.7821C31.2447 13.7196 31.3377 14.8445 31.1502 15.875ZM15.4003 21.125L12.8699 19.625V12.5946C12.8699 11.5626 13.1503 10.4376 13.7128 9.59459C14.2753 8.6571 15.1198 8.0001 16.0573 7.53211C17.0127 7.05249 18.0956 6.88812 19.1503 7.06261C20.1823 7.15711 21.2128 7.62511 22.0573 8.2821C22.0573 8.2821 21.9628 8.3751 21.8698 8.3751L15.8698 11.8446C15.7033 11.9197 15.57 12.0531 15.4948 12.2196C15.4003 12.4071 15.4003 12.5001 15.4003 12.6876V21.125ZM16.7128 18.125L19.9948 16.25L23.2753 18.125V21.875L19.9948 23.75L16.7128 21.875V18.125Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      xai: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M12.4579 15.6036L26.1529 35H20.0656L6.37059 15.6036H12.4579ZM12.4524 26.3764L15.4974 30.6909L12.4551 35H6.36377L12.4524 26.3764ZM33.6365 7.15727V35H28.647V14.2236L33.6365 7.15727ZM33.6365 5L20.0656 24.2205L17.0206 19.9073L27.5451 5H33.6365Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      xiaomi: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M17.3598 5.03522C13.6378 5.20577 11.3905 5.78765 9.47432 7.07179C8.10992 7.97471 7.10668 9.14849 6.38435 10.6935C5.59179 12.389 5.24066 14.255 5.09017 17.7262C4.90959 21.6087 5.17043 25.4812 5.75231 27.5378C6.27399 29.4039 7.10668 30.8285 8.38079 32.0223C9.95588 33.487 11.7216 34.2595 14.4604 34.6709C16.9685 35.0421 22.7773 35.0621 25.3154 34.711C28.4054 34.2896 30.3718 33.4168 31.987 31.7414C32.7896 30.9187 33.1608 30.377 33.6824 29.2835C34.4951 27.5679 34.8261 25.7922 34.9867 22.2407C35.107 19.7026 34.9867 16.0909 34.7358 14.4055C34.1439 10.4527 32.4585 7.88441 29.519 6.39962C27.964 5.62713 25.6766 5.17567 22.4963 5.02519C20.0986 4.91483 19.7776 4.91483 17.3598 5.03522ZM21.0617 14.3854C22.386 14.6964 23.0281 15.1378 23.4494 16.0407C23.8808 16.9637 23.951 17.7262 23.951 21.8896V25.8022L22.5264 25.7721L21.0918 25.742L21.0417 21.9297C20.9915 17.7663 20.9714 17.6359 20.3895 17.1844C19.8679 16.7731 19.4264 16.7229 16.5772 16.7129H13.8685L13.8183 21.2275L13.7682 25.742H10.9591L10.929 20.0336C10.909 15.5291 10.939 14.2951 11.0293 14.2349C11.0996 14.1847 13.2365 14.1647 15.7747 14.1847C19.4967 14.2249 20.52 14.265 21.0617 14.3854ZM28.9472 14.3252C29.0174 14.4657 29.0475 25.3708 28.9773 25.722C28.9773 25.7621 28.3252 25.7822 27.5426 25.7721L26.108 25.742L26.0779 20.0838C26.0679 15.9906 26.0879 14.3854 26.1682 14.2951C26.2585 14.1847 26.6096 14.1546 27.5727 14.1546C28.6964 14.1546 28.8669 14.1747 28.9472 14.3252ZM18.9349 22.2307V25.8022L17.4601 25.7721L15.9753 25.742L15.9452 22.331C15.9352 20.455 15.9452 18.8598 15.9753 18.7996C16.0054 18.6993 16.3967 18.6692 17.4802 18.6692H18.9349V22.2307Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
      zhipuai: Object.freeze({ svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\" aria-hidden=\"true\"><path d=\"M20.1312 7.50002L17.4088 11.1913H5.81625L8.5375 7.50002H20.1325H20.1312ZM34.0675 28.81L31.3475 32.5H19.795L22.5125 28.81H34.0675ZM35 7.50002L16.58 32.5H5L23.42 7.50002H35Z\" fill=\"currentColor\"/></svg>", multicolor: false }),
    }),
  });

  function isMulticolorBrandSvg(svg) {
    if (typeof svg !== 'string' || !svg) return false;
    if (/<(?:linearGradient|radialGradient)\b/i.test(svg)) return true;
    return /#[0-9a-f]{3,8}\b/i.test(svg) || /\brgba?\s*\(/i.test(svg) || /\bhsla?\s*\(/i.test(svg);
  }

  function isSafeBrandSvg(svg) {
    if (typeof svg !== 'string') return false;
    const text = svg.trim();
    if (!text || text.length > 32768) return false;
    if (!text.startsWith('<svg') || !text.endsWith('</svg>')) return false;
    if (/<\?|<!/.test(text)) return false;
    const allowedTags = new Set([
      'svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'polygon', 'polyline', 'line',
      'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'filter',
      'fegaussianblur', 'feflood', 'feblend', 'fecolormatrix', 'fecomposite', 'feoffset',
      'femerge', 'femergenode',
    ]);
    const allowedAttrs = new Set([
      'aria-hidden', 'class', 'clip-path', 'clip-rule', 'color', 'color-interpolation-filters',
      'cx', 'cy', 'd', 'dx', 'dy', 'fill', 'fill-opacity', 'fill-rule', 'filter', 'filterunits',
      'flood-color', 'flood-opacity', 'fr', 'fx', 'fy', 'gradienttransform', 'gradientunits',
      'height', 'href', 'id', 'in', 'in2', 'mask', 'mask-type', 'maskunits', 'mode', 'offset',
      'opacity', 'operator', 'points', 'preserveaspectratio', 'r', 'result', 'rx', 'ry',
      'shape-rendering', 'spreadmethod', 'stddeviation', 'stop-color', 'stop-opacity', 'stroke',
      'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin',
      'stroke-miterlimit', 'stroke-opacity', 'stroke-width', 'transform', 'type', 'values',
      'viewbox', 'width', 'x', 'x1', 'x2', 'xlink:href', 'xmlns', 'xmlns:xlink', 'y', 'y1', 'y2',
    ]);
    const decodeEntities = (value) =>
      String(value || '')
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
          const cp = parseInt(hex, 16);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        })
        .replace(/&#(\d+);?/g, (_, dec) => {
          const cp = parseInt(dec, 10);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        })
        .replace(/&colon;/gi, ':')
        .replace(/&tab;|&newline;/gi, '');
    const tagRe = /<\/?([A-Za-z][A-Za-z0-9:.-]*)([^<>]*)>/g;
    let m;
    let lastIndex = 0;
    let svgOpen = 0;
    let svgClose = 0;
    let rootClosed = false;
    let hasViewBox = false;
    while ((m = tagRe.exec(text))) {
      if (text.slice(lastIndex, m.index).trim()) return false;
      lastIndex = tagRe.lastIndex;
      const full = m[0];
      const isClose = full.startsWith('</');
      const tagLower = m[1].toLowerCase();
      if (!allowedTags.has(tagLower)) return false;
      if (isClose) {
        if (String(m[2] || '').trim()) return false;
        if (tagLower === 'svg') {
          svgClose += 1;
          if (svgClose > 1) return false;
          rootClosed = true;
        }
        continue;
      }
      if (rootClosed) return false;
      const attrText = String(m[2] || '').replace(/\/\s*$/, '').trim();
      if (tagLower === 'svg') {
        svgOpen += 1;
        if (svgOpen > 1) return false;
      } else if (svgOpen !== 1) {
        return false;
      }
      let pos = 0;
      while (pos < attrText.length) {
        while (pos < attrText.length && /\s/.test(attrText[pos])) pos += 1;
        if (pos >= attrText.length) break;
        const nm = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(attrText.slice(pos));
        if (!nm) return false;
        const attrName = nm[1];
        const attrLower = attrName.toLowerCase();
        pos += attrName.length;
        while (pos < attrText.length && /\s/.test(attrText[pos])) pos += 1;
        if (attrText[pos] !== '=') return false;
        pos += 1;
        while (pos < attrText.length && /\s/.test(attrText[pos])) pos += 1;
        const q = attrText[pos];
        if (q !== '"' && q !== "'") return false;
        pos += 1;
        const end = attrText.indexOf(q, pos);
        if (end === -1) return false;
        const val = attrText.slice(pos, end);
        pos = end + 1;
        if (/^on[a-z]+$/i.test(attrName) || attrLower === 'style' || !allowedAttrs.has(attrLower)) {
          return false;
        }
        const decoded = decodeEntities(val);
        const compact = decoded.replace(/[\u0000-\u0020]+/g, '');
        if (/(?:javascript:|vbscript:|data:|expression\s*\(|@import)/i.test(decoded) || /(?:javascript:|vbscript:|data:|expression\s*\(|@import)/i.test(compact)) {
          return false;
        }
        if (attrLower === 'xmlns' || attrLower === 'xmlns:xlink') {
          const ns = decoded.trim();
          if (ns !== 'http://www.w3.org/2000/svg' && ns !== 'http://www.w3.org/1999/xlink') return false;
        } else {
          if (/https?:\/\//i.test(decoded) || /https?:\/\//i.test(compact)) return false;
          if (attrLower === 'href' || attrLower === 'xlink:href') {
            const target = decoded.trim();
            if (!target.startsWith('#') || /[\s"'()<>]/.test(target)) return false;
          }
          const urlRe = /url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi;
          let um;
          while ((um = urlRe.exec(decoded))) {
            const target = String(um[2] || '').trim();
            if (!target.startsWith('#') || /[\s"'()<>]/.test(target)) return false;
          }
          if (/url\s*\(/i.test(decoded.replace(urlRe, ''))) return false;
        }
        if (tagLower === 'svg' && attrLower === 'viewbox') hasViewBox = true;
      }
    }
    if (svgOpen !== 1 || svgClose !== 1 || !rootClosed || !hasViewBox) return false;
    if (text.slice(lastIndex).trim()) return false;
    return true;
  }

  function platformBaseKey(id) {
    const raw = String(id || '').trim().toLowerCase();
    if (raw === 'opc' || raw === 'opc-go' || raw === 'opc-zen') return 'opc';
    if (raw === 'agy') return 'agy';
    if (raw === 'gpt') return 'gpt';
    return '';
  }

  function platformBaseDisplayName(id) {
    const key = platformBaseKey(id);
    if (key === 'agy') return 'Antigravity';
    if (key === 'gpt') return 'Codex';
    if (key === 'opc') return 'OpenCode';
    return String(id || '');
  }

  function platformSubPoolTag(id) {
    const raw = String(id || '').trim().toLowerCase();
    if (raw === 'opc-go') return 'Go';
    if (raw === 'opc-zen') return 'Zen';
    return '';
  }

  function inlineBrandSvgMarkup(svg) {
    const text = String(svg || '').trim();
    if (!text) return '';
    const withClass = /<svg\b[^>]*\sclass\s*=/i.test(text)
      ? text.replace(/<svg\b([^>]*?)\sclass\s*=\s*(["'])[^"']*\2/i, '<svg class="qh-brand-svg"$1')
      : text.replace(/<svg\b/i, '<svg class="qh-brand-svg"');
    return withClass.replace(/\s+xmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1/i, '');
  }

  function normalizeBrandLogoEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const svg = typeof raw.svg === 'string' ? raw.svg.trim() : '';
    if (!isSafeBrandSvg(svg)) return null;
    // Always recompute multicolor from the validated SVG instead of trusting persisted flags.
    const multicolor = isMulticolorBrandSvg(svg);
    return { svg, multicolor };
  }

  function cloneOfflineBrandLogos() {
    const out = { platforms: {}, providers: {} };
    for (const mapKind of ['platforms', 'providers']) {
      const source = BUILTIN_BRAND_LOGOS[mapKind] || {};
      for (const id of Object.keys(source)) {
        const entry = source[id];
        out[mapKind][id] = { svg: entry.svg, multicolor: Boolean(entry.multicolor) };
      }
    }
    return out;
  }

  function readPersistedBrandLogos(rawOverride) {
    const persisted = { platforms: {}, providers: {} };
    const readMap = (kind, source, allowedIds) => {
      if (!source || typeof source !== 'object' || Array.isArray(source)) return;
      for (const id of Object.keys(source)) {
        if (!id || UNSAFE_BRAND_LOGO_KEYS.has(id)) continue;
        if (allowedIds && !allowedIds.includes(id)) continue;
        const entry = normalizeBrandLogoEntry(source[id]);
        if (entry) persisted[kind][id] = entry;
      }
    };
    try {
      const raw = rawOverride !== undefined ? rawOverride : window.localStorage.getItem(BRAND_LOGOS_STORAGE_ID);
      if (!raw) return persisted;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return persisted;
      if (parsed.platforms || parsed.providers) {
        readMap('platforms', parsed.platforms, BRAND_LOGO_PLATFORM_IDS);
        readMap('providers', parsed.providers, null);
      } else {
        readMap('platforms', parsed, BRAND_LOGO_PLATFORM_IDS);
      }
    } catch {}
    return persisted;
  }

  const persistedBrandLogos = readPersistedBrandLogos();
  const brandLogosState = cloneOfflineBrandLogos();
  for (const mapKind of ['platforms', 'providers']) {
    for (const id of Object.keys(persistedBrandLogos[mapKind])) {
      brandLogosState[mapKind][id] = persistedBrandLogos[mapKind][id];
    }
  }
  writeBrandLogosState();

  function writeBrandLogosState() {
    try {
      window.localStorage.setItem(
        BRAND_LOGOS_STORAGE_ID,
        JSON.stringify({ platforms: brandLogosState.platforms, providers: brandLogosState.providers }),
      );
    } catch {}
  }

  function applyBrandLogosPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    let changed = false;
    const applyMap = (kind, source, allowedIds) => {
      if (!source || typeof source !== 'object' || Array.isArray(source)) return;
      const target = brandLogosState[kind];
      for (const id of Object.keys(source)) {
        if (!id || UNSAFE_BRAND_LOGO_KEYS.has(id)) continue;
        if (allowedIds && !allowedIds.includes(id)) continue;
        const entry = normalizeBrandLogoEntry(source[id]);
        if (!entry) continue;
        const prev = target[id];
        if (!prev || prev.svg !== entry.svg || Boolean(prev.multicolor) !== entry.multicolor) {
          target[id] = entry;
          changed = true;
        }
      }
    };
    if (payload.platforms || payload.providers) {
      applyMap('platforms', payload.platforms, BRAND_LOGO_PLATFORM_IDS);
      applyMap('providers', payload.providers, null);
    } else {
      // /api/quota returns { agy, gpt, opc } directly as platform logos.
      applyMap('platforms', payload, BRAND_LOGO_PLATFORM_IDS);
    }
    return changed;
  }

  function renderBrandLogoMarkup(kind, id) {
    const mapKind = kind === 'platform' ? 'platforms' : 'providers';
    const raw = String(id || '').trim().toLowerCase();
    const key = mapKind === 'platforms' ? platformBaseKey(raw) || raw : raw;
    if (!key || UNSAFE_BRAND_LOGO_KEYS.has(key)) return '';
    const pick = (map) => {
      if (!map || !Object.prototype.hasOwnProperty.call(map, key)) return null;
      return normalizeBrandLogoEntry(map[key]);
    };
    const entry = pick(brandLogosState[mapKind]) || pick(BUILTIN_BRAND_LOGOS[mapKind]);
    if (!entry) return '';
    if (entry.multicolor === true) {
      return '<img class="qh-brand-img" alt="" aria-hidden="true" src="data:image/svg+xml;charset=utf-8,' + encodeURIComponent(entry.svg) + '" />';
    }
    return inlineBrandSvgMarkup(entry.svg);
  }

  function hydrateStaticBrandLogos() {
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll('[data-brand-logo]') || []);
    } catch {
      return;
    }
    for (const el of nodes) {
      if (!el) continue;
      const kindRaw = String(el.dataset?.brandLogoKind || el.getAttribute?.('data-brand-logo-kind') || '').trim().toLowerCase();
      const kind = kindRaw === 'provider' ? 'provider' : 'platform';
      const raw = String(el.dataset?.brandLogo || el.getAttribute?.('data-brand-logo') || '').trim().toLowerCase();
      if (!raw) continue;
      const markup = renderBrandLogoMarkup(kind, raw);
      if (markup) el.innerHTML = markup;
    }
  }

  function resetBrandLogosStateFromStorage(rawOverride) {
    const persisted = readPersistedBrandLogos(rawOverride);
    const next = cloneOfflineBrandLogos();
    for (const mapKind of ['platforms', 'providers']) {
      for (const id of Object.keys(persisted[mapKind])) next[mapKind][id] = persisted[mapKind][id];
    }
    brandLogosState.platforms = next.platforms;
    brandLogosState.providers = next.providers;
    hydrateStaticBrandLogos();
    if (diagState.dataByScope[diagActiveScope()]) renderDiagPanel();
    if (taState.dataByScope[taActiveScope()]?.view) renderTokensPanel();
    if (pricingState.open) renderPricingDrawer();
  }

  function pricingLogoSvg(id, kind) {
    const markup = renderBrandLogoMarkup(kind, id);
    if (markup) return markup;
    return '<svg class="qh-pricing-logo-svg qh-brand-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M12 3 20.5 8v8L12 21 3.5 16V8L12 3Z"/></svg>';
  }

  function platformDisplayName(id) {
    const key = String(id || '').trim().toLowerCase();
    if (key === 'agy') return 'Antigravity';
    if (key === 'gpt') return 'Codex';
    if (key === 'opc') return 'OpenCode';
    if (key === 'opc-go') return 'OpenCode · Go';
    if (key === 'opc-zen') return 'OpenCode · Zen';
    return String(id || '');
  }

  function platformIconHtml(id, sizeClass = 'qh-inline-brand-icon') {
    const baseKey = platformBaseKey(id);
    if (!baseKey) return '';
    const markup = renderBrandLogoMarkup('platform', baseKey);
    if (!markup) return '';
    return `<span class="${escapeHtml(sizeClass)} qh-logo-${baseKey}" aria-hidden="true">${markup}</span>`;
  }

  function formalizePlatformPoolTitle(title) {
    const raw = String(title || '').trim();
    if (!raw) return '';
    if (/^GPT\s*·\s*Codex$/i.test(raw)) return 'Codex';
    return raw
      .replace(/^AGY\b/, 'Antigravity')
      .replace(/^GPT\b/, 'Codex')
      .replace(/^OPC\b/, 'OpenCode');
  }

  function formalizeSourceTooltip(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    return raw
      .replace(/\bAGY\b/g, 'Antigravity')
      .replace(/\bGPT\s*\(Codex JSONL\)/g, 'Codex (JSONL)')
      .replace(/\bGPT\b/g, 'Codex')
      .replace(/\bOPC\b/g, 'OpenCode');
  }

  function pricingSubscriptions(data, allModels) {
    const out = {};
    const provided = data?.subscriptions && typeof data.subscriptions === 'object' ? data.subscriptions : {};
    for (const plat of PRICING_SUBSCRIPTION_ORDER) {
      const meta = PRICING_SUBSCRIPTION_META[plat];
      const src = provided[plat] || provided[plat.toLowerCase()] || {};
      const hasExplicitModels = Array.isArray(src.models);
      let models = hasExplicitModels ? [...src.models] : [];
      if (!hasExplicitModels) {
        // Fallback derivation ONLY for older payloads without subscriptions[plat].models.
        if (plat === 'AGY') {
          models = allModels.filter((m) => ['google', 'anthropic'].includes(String(m?.provider || '').toLowerCase()));
        } else if (plat === 'GPT') {
          models = allModels.filter((m) => String(m?.provider || '').toLowerCase() === 'openai');
        } else {
          models = allModels.filter((m) => !['google', 'anthropic', 'openai'].includes(String(m?.provider || '').toLowerCase()));
        }
      }
      out[plat] = {
        id: plat,
        name: String(src.name || meta.name),
        subtitle: String(src.subtitle || meta.subtitle),
        models: models.map((m) => ({ ...m, platform: plat })).sort(pricingCompareNewestFirst),
      };
    }
    return out;
  }

  function pricingProviderList(data, allModels) {
    const provided = Array.isArray(data?.providers) ? data.providers : [];
    const providedById = new Map();
    for (const p of provided) {
      if (!p || !p.id) continue;
      providedById.set(String(p.id).toLowerCase(), p);
    }
    const counts = new Map();
    for (const entry of allModels) {
      const prov = String(entry?.provider || '').trim().toLowerCase();
      if (!prov) continue;
      counts.set(prov, (counts.get(prov) || 0) + 1);
    }
    for (const [id, p] of providedById.entries()) {
      if (!counts.has(id) || counts.get(id) === 0) counts.set(id, Number(p.count) || 0);
    }
    const out = PRICING_PROVIDER_ORDER.map((id) => {
      const found = providedById.get(id);
      const liveName = typeof found?.name === 'string' ? found.name.trim() : '';
      return {
        id,
        name: liveName || PRICING_PROVIDER_LABELS[id],
        count: Number(found?.count ?? counts.get(id) ?? 0) || 0,
      };
    });
    for (const [id, count] of counts.entries()) {
      if (PRICING_PROVIDER_ORDER.includes(id)) continue;
      const found = providedById.get(id);
      const liveName = typeof found?.name === 'string' ? found.name.trim() : '';
      out.push({ id, name: liveName || id.charAt(0).toUpperCase() + id.slice(1), count });
    }
    return out;
  }

  function pricingPlatformForEntry(entry, subs) {
    const canon = entry?.canonicalId || entry?.id || '';
    for (const plat of PRICING_SUBSCRIPTION_ORDER) {
      if ((subs[plat]?.models || []).some((m) => (m.canonicalId || m.id) === canon)) return plat;
    }
    const prov = String(entry?.provider || '').toLowerCase();
    if (prov === 'google' || prov === 'anthropic') return 'AGY';
    if (prov === 'openai') return 'GPT';
    return 'OPC';
  }

  function pricingSubtitleHtml(entry, data) {
    const canonical = entry?.canonicalId || entry?.id || '';
    const providerName = pricingProviderLabel(entry?.provider, data);
    const label = [canonical, providerName].filter(Boolean).join(' · ');
    const dateTag = pricingNormalizeReleaseDate(entry?.releaseDate)
      ? ` · <span class="qh-pricing-date-tag qh-num">${escapeHtml(pricingNormalizeReleaseDate(entry.releaseDate))}</span>`
      : '';
    return `<div class="qh-pricing-model-id qh-num">${escapeHtml(label)}${dateTag}</div>`;
  }

  function renderPricingStatus(data) {
    const el = document.getElementById('qh-pricing-status');
    if (!el) return;
    const errHtml = pricingState.error
      ? `<div class="qh-pricing-error" role="alert">定价目录加载失败：${escapeHtml(pricingState.error)}</div>`
      : '';
    if (!data) {
      el.innerHTML =
        `<div class="qh-pricing-status-empty">${pricingState.loading ? '正在读取官方定价目录…' : '暂无定价目录数据'}</div>` + errHtml;
      return;
    }
    const sourceLabel = data.source === 'models.dev' ? 'models.dev' : '内置基线';
    const syncText = data.syncedAt
      ? `${sourceLabel} · 同步于 ${fmtGmt8DateTime(data.syncedAt)}`
      : data.source === 'models.dev'
        ? `${sourceLabel} · 尚未同步`
        : `${sourceLabel} · 断网或首次启动时自动回退`;
    const staleBadge = data.stale
      ? `<span class="qh-pricing-status-pill is-muted">${data.source === 'models.dev' ? '缓存' : '离线基线'}</span>`
      : `<span class="qh-pricing-status-pill is-ok">实时</span>`;
    const years = Array.isArray(data.holidayYears) ? data.holidayYears.map((y) => String(y)).filter(Boolean).sort() : [];
    const yearText =
      years.length === 0
        ? '待同步'
        : years.length > 1
          ? `${years[0]}–${years[years.length - 1]}`
          : years[0];
    const holidaySyncText = data.holidaySyncedAt
      ? `已同步 ${fmtGmt8DateTime(data.holidaySyncedAt)}`
      : '内置基线';
    const ds = data.deepseekStatus && typeof data.deepseekStatus === 'object' ? data.deepseekStatus : null;
    const hasSearch = String(pricingState.search || '').trim().length > 0;
    let hideDsBanner = false;
    if (!hasSearch) {
      if (pricingState.tab === 'subscriptions') {
        const plat = String(pricingState.subscriptionPlatform || '').toUpperCase();
        if (plat === 'AGY' || plat === 'GPT') hideDsBanner = true;
      } else if (pricingState.tab === 'all') {
        const prov = String(pricingState.provider || '').toLowerCase();
        if (prov && prov !== 'deepseek') hideDsBanner = true;
      }
    }
    let dsBanner = '';
    if (ds && !hideDsBanner) {
      const reason = dsReasonLabel(ds.reason, ds.holidayName) || '--';
      const dsOff = dsIsOffPeak(ds);
      dsBanner =
        `<div class="qh-pricing-ds-banner ${dsOff ? 'is-offpeak' : 'is-peak'}">` +
        `  <div class="qh-pricing-ds-main">` +
        `    <strong>${dsOff ? '当前 DeepSeek 闲时 5 折' : '当前 DeepSeek 忙时'}</strong>` +
        `    <span class="qh-pricing-ds-reason">${escapeHtml(reason)}</span>` +
        `  </div>` +
        `  <div class="qh-pricing-ds-meta qh-num">${ds.nextTransitionAt ? `下次切换 ${escapeHtml(fmtGmt8DateTime(ds.nextTransitionAt))} · ` : ''}${escapeHtml(PRICING_DEEPSEEK_SCHEDULE_HINT)}</div>` +
        `</div>`;
    }
    el.innerHTML =
      `<div class="qh-pricing-status-grid">` +
      `  <div class="qh-pricing-status-item"><span class="qh-pricing-status-k">定价来源</span><span class="qh-pricing-status-v"><span class="qh-num">${escapeHtml(syncText)}</span> ${staleBadge}</span></div>` +
      `  <div class="qh-pricing-status-item"><span class="qh-pricing-status-k">节假日日历</span><span class="qh-pricing-status-v qh-num">中国节假日 ${escapeHtml(yearText)} · ${escapeHtml(holidaySyncText)}</span></div>` +
      `</div>` +
      dsBanner +
      errHtml;
  }

  function pricingRateCells(rate, cur, fx) {
    const r = rate && typeof rate === 'object' ? rate : {};
    return (
      `<td class="qh-pricing-rate qh-num">${escapeHtml(fmtUnitPrice(r.in, cur, fx))}</td>` +
      `<td class="qh-pricing-rate qh-num">${escapeHtml(fmtUnitPrice(r.cache, cur, fx))}</td>` +
      `<td class="qh-pricing-rate qh-num">${escapeHtml(fmtUnitPrice(r.out, cur, fx))}</td>`
    );
  }

  function pricingStarBtnHtml(favoriteKey, favorite) {
    if (!favoriteKey) return '';
    return (
      `<button type="button" class="qh-pricing-star-btn${favorite ? ' is-fav' : ''}" ` +
      `data-pricing-fav-toggle="${escapeHtml(favoriteKey)}" data-fav-id="${escapeHtml(favoriteKey)}" aria-pressed="${favorite ? 'true' : 'false'}" ` +
      `aria-label="${favorite ? '取消常用模型' : '加入常用模型'}" data-qh-tip="${favorite ? '取消常用模型' : '加入常用模型'}">${favorite ? '★' : '☆'}</button>`
    );
  }

  function renderPricingEntryHtml(entry, dsStatus, data, options = {}) {
    if (!entry || typeof entry !== 'object') return '';
    const opts = options && typeof options === 'object' ? options : {};
    const cur = diagState.currency === 'CNY' ? 'CNY' : 'USD';
    const fx = diagState.fxRate;
    const canonical = entry.canonicalId || entry.id || '';
    const displayName = pricingCleanDisplayName(entry);
    const showStar = opts.showStar !== false;
    const scopedPlatform =
      typeof opts.favoritePlatform === 'string' && /^(AGY|GPT|OPC)$/i.test(opts.favoritePlatform)
        ? opts.favoritePlatform.toUpperCase()
        : '';
    const favoriteKey =
      showStar && canonical && scopedPlatform ? `${scopedPlatform}:${canonical.toLowerCase()}` : '';
    const favorite = favoriteKey ? (pricingState.favorites || []).includes(favoriteKey) : false;
    const starBtn = showStar ? pricingStarBtnHtml(favoriteKey, favorite) : '';
    const subtitleHtml = pricingSubtitleHtml(entry, data);
    const badgeList = [];
    if (Array.isArray(opts.platformBadges)) {
      for (const badge of opts.platformBadges) {
        const text = String(badge || '').trim();
        if (text && !badgeList.includes(text)) badgeList.push(text);
      }
    } else if (opts.platformBadge) {
      badgeList.push(String(opts.platformBadge));
    }
    const platformBadge = badgeList
      .map((badge) => {
        const baseKey = platformBaseKey(badge);
        const icon = baseKey ? platformIconHtml(baseKey, 'qh-inline-brand-icon qh-inline-brand-icon--sm') : '';
        const label = baseKey ? platformBaseDisplayName(baseKey) : platformDisplayName(badge);
        return `<span class="qh-pricing-badge qh-pricing-badge-platform">${icon}<span>${escapeHtml(label)}</span></span>`;
      })
      .join('');
    const badges =
      platformBadge +
      `<span class="qh-pricing-badge qh-pricing-badge-src">${escapeHtml(pricingSourceLabel(entry.source))}</span>` +
      (entry.approx ? `<span class="qh-pricing-badge qh-pricing-badge-approx">≈ 估算</span>` : '');
    const modelCellTop =
      `<div class="qh-pricing-model-row">${starBtn}<div class="qh-pricing-model-main">` +
      `<div class="qh-pricing-model-name">${escapeHtml(displayName)}</div>${subtitleHtml}` +
      `</div></div>`;
    let rows = '';
    if (entry.supportsOffPeak) {
      const peak = entry.peakRate || { in: entry.in, cache: entry.cache, out: entry.out };
      const off = entry.offPeakRate || { in: entry.in, cache: entry.cache, out: entry.out };
      const activeOff = dsIsOffPeak(dsStatus);
      const tiers = [
        { key: 'peak', label: '忙时', sub: '', rate: peak, active: !activeOff },
        { key: 'off_peak', label: '闲时 5 折', sub: '↳ 闲时 5 折', rate: off, active: activeOff },
      ];
      rows = tiers
        .map((t, idx) => {
          const modelCell =
            idx === 0
              ? modelCellTop
              : `<div class="qh-pricing-subrow-lbl">${escapeHtml(t.sub)}</div>`;
          return (
            `<tr class="qh-pricing-row qh-pricing-ds-row${t.active ? ' is-active-tier' : ''}${t.key === 'off_peak' ? ' is-offpeak-tier' : ''}">` +
            `  <td class="qh-pricing-model-cell">${modelCell}</td>` +
            pricingRateCells(t.rate, cur, fx) +
            `  <td class="qh-pricing-src-cell"><div class="qh-pricing-badges">${badges}<span class="qh-pricing-tier-pill${t.key === 'off_peak' ? ' is-offpeak' : ''}">${escapeHtml(t.label)}</span>${t.active ? '<span class="qh-pricing-active-pill">当前</span>' : ''}</div></td>` +
            `</tr>`
          );
        })
        .join('');
    } else {
      rows =
        `<tr class="qh-pricing-row">` +
        `  <td class="qh-pricing-model-cell">${modelCellTop}</td>` +
        pricingRateCells(entry, cur, fx) +
        `  <td class="qh-pricing-src-cell"><div class="qh-pricing-badges">${badges}</div></td>` +
        `</tr>`;
    }
    const longRate = entry.longContextRate;
    if (longRate && entry.longContextThreshold) {
      rows +=
        `<tr class="qh-pricing-tier-row"><td colspan="5"><div class="qh-pricing-tier-line">` +
        `  <span class="qh-pricing-tier-tag">${fmtLongContextThresholdK(entry.longContextThreshold)}</span>` +
        `  <span class="qh-pricing-tier-vals qh-num">入 ${escapeHtml(fmtUnitPrice(longRate.in, cur, fx))} / 缓 ${escapeHtml(fmtUnitPrice(longRate.cache, cur, fx))} / 出 ${escapeHtml(fmtUnitPrice(longRate.out, cur, fx))}</span>` +
        `  <span class="qh-pricing-tier-note">长上下文阶梯价（每百万 Token ${cur}）</span>` +
        `</div></td></tr>`;
    }
    return rows;
  }

  function renderPricingDrawer() {
    syncCurrencyControls();
    syncDeepSeekPills();
    const data = pricingState.data;
    const curLabel = diagState.currency === 'CNY' ? 'CNY' : 'USD';
    const unitEl = document.getElementById('qh-pricing-unit');
    if (unitEl) unitEl.textContent = `每百万 Token（${curLabel}）`;
    for (const btn of document.querySelectorAll('[data-pricing-tab]')) {
      const active = btn.dataset.pricingTab === pricingState.tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const searchEl = document.getElementById('qh-pricing-search');
    if (searchEl && document.activeElement !== searchEl && searchEl.value !== pricingState.search) {
      searchEl.value = pricingState.search;
    }
    const clearEl = document.getElementById('qh-pricing-search-clear');
    if (clearEl) clearEl.hidden = !pricingState.search;

    renderPricingStatus(data);

    const tbody = document.getElementById('qh-pricing-tbody');
    const footEl = document.getElementById('qh-pricing-foot');
    const cardsEl = document.getElementById('qh-pricing-cards');
    const breadcrumbEl = document.getElementById('qh-pricing-breadcrumb');
    const tableWrap = document.getElementById('qh-pricing-table-wrap');
    const hideCardsAndBreadcrumb = () => {
      if (cardsEl) {
        cardsEl.hidden = true;
        cardsEl.innerHTML = '';
      }
      if (breadcrumbEl) {
        breadcrumbEl.hidden = true;
        breadcrumbEl.innerHTML = '';
      }
      if (tableWrap) tableWrap.hidden = false;
    };
    const showTable = (html) => {
      if (cardsEl) {
        cardsEl.hidden = true;
        cardsEl.innerHTML = '';
      }
      if (tableWrap) tableWrap.hidden = false;
      if (tbody) tbody.innerHTML = html;
      if (breadcrumbEl && pricingState.tab === 'favorites') {
        breadcrumbEl.hidden = true;
        breadcrumbEl.innerHTML = '';
      }
    };
    const showCards = (html) => {
      if (tbody) tbody.innerHTML = '';
      if (tableWrap) tableWrap.hidden = true;
      if (breadcrumbEl) {
        breadcrumbEl.hidden = true;
        breadcrumbEl.innerHTML = '';
      }
      if (cardsEl) {
        cardsEl.innerHTML = html;
        cardsEl.hidden = false;
      }
    };
    const setFoot = (countText) => {
      if (footEl) {
        footEl.textContent = `${countText} · 每百万 Token 官方 API 单价（${curLabel}）· 仅作 API 等效价值标尺，不代表实际账单扣款`;
      }
    };
    if (!tbody) {
      if (footEl) footEl.textContent = '';
      return;
    }
    if (!data) {
      hideCardsAndBreadcrumb();
      tbody.innerHTML = `<tr><td colspan="5" class="qh-pricing-empty">${pricingState.loading ? '正在读取官方定价目录…' : '暂无定价数据'}</td></tr>`;
      if (footEl) footEl.textContent = '';
      return;
    }
    const dsStatus = data.deepseekStatus || null;
    const allModels = (Array.isArray(data.allModels) ? [...data.allModels] : []).sort(pricingCompareNewestFirst);
    const subs = pricingSubscriptions(data, allModels);
    const providers = pricingProviderList(data, allModels);
    const q = String(pricingState.search || '').trim().toLowerCase();
    const renderRow = (entry, platform, { platformBadge = false, showStar = true } = {}) =>
      renderPricingEntryHtml(entry, dsStatus, data, {
        showStar,
        favoritePlatform: showStar ? platform : '',
        ...(platformBadge ? { platformBadge: platform } : {}),
      });
    const emptyRow = (text) => `<tr><td colspan="5" class="qh-pricing-empty">${escapeHtml(text)}</td></tr>`;

    if (pricingState.tab === 'favorites') {
      hideCardsAndBreadcrumb();
      const rows = [];
      const seenFav = new Set();
      for (const rawKey of pricingState.favorites || []) {
        const parsed = parsePricingFavoriteKey(rawKey);
        if (!parsed || seenFav.has(parsed.key)) continue;
        seenFav.add(parsed.key);
        const plat = parsed.platform;
        const canon = parsed.canonicalId;
        let entry =
          (subs[plat]?.models || []).find((m) => (m.canonicalId || m.id) === canon) ||
          allModels.find((m) => (m.canonicalId || m.id) === canon);
        if (!entry) continue;
        const searchEntry = { ...entry, platform: plat };
        if (q && !matchPricingSearch(searchEntry, q, data)) continue;
        rows.push({ entry, platform: plat });
      }
      rows.sort((a, b) => pricingCompareNewestFirst(a.entry, b.entry));
      if (rows.length === 0) {
        if (q) {
          showTable(emptyRow('没有匹配的常用模型'));
        } else if ((pricingState.favorites || []).length === 0) {
          showTable(
            `<tr><td colspan="5" class="qh-pricing-empty"><div class="qh-pricing-empty-wrap">` +
              `<span>还没有常用模型，去「我的订阅」挑选或点击星标收藏</span>` +
              `<button type="button" class="diag-btn" data-pricing-goto="subscriptions">去「我的订阅」挑选</button>` +
              `</div></td></tr>`,
          );
        } else {
          showTable(emptyRow('暂无匹配的常用模型'));
        }
      } else {
        showTable(
          rows
            .map(({ entry, platform }) =>
              renderPricingEntryHtml(entry, dsStatus, data, {
                showStar: true,
                favoritePlatform: platform,
                platformBadge: platform,
              }),
            )
            .join(''),
        );
      }
      setFoot(`共 ${rows.length} 个常用模型`);
      return;
    }

    if (pricingState.tab === 'subscriptions') {
      if (q) {
        hideCardsAndBreadcrumb();
        const seen = new Set();
        const rows = [];
        for (const plat of PRICING_SUBSCRIPTION_ORDER) {
          const sub = subs[plat];
          for (const entry of sub.models) {
            const key = `${plat}:${entry.canonicalId || entry.id}`;
            if (seen.has(key)) continue;
            if (!matchPricingSearch(entry, q, data)) continue;
            seen.add(key);
            rows.push({ entry, platform: plat });
          }
        }
        rows.sort((a, b) => pricingCompareNewestFirst(a.entry, b.entry));
        showTable(
          rows.length
            ? rows.map(({ entry, platform }) => renderRow(entry, platform, { platformBadge: true })).join('')
            : emptyRow('没有匹配的订阅模型'),
        );
        setFoot(`共 ${rows.length} 个模型`);
        return;
      }
      const drilled = pricingState.subscriptionPlatform && subs[pricingState.subscriptionPlatform];
      if (drilled) {
        const plat = pricingState.subscriptionPlatform;
        const sub = subs[plat];
        if (cardsEl) {
          cardsEl.hidden = true;
          cardsEl.innerHTML = '';
        }
        if (tableWrap) tableWrap.hidden = false;
        if (breadcrumbEl) {
          breadcrumbEl.hidden = false;
          breadcrumbEl.innerHTML =
            `<button type="button" id="qh-pricing-back-btn" class="qh-pricing-back-btn" data-pricing-back="subscriptions">← 返回订阅平台</button>` +
            `<span class="qh-pricing-logo qh-logo-${plat.toLowerCase()}" aria-hidden="true">${pricingLogoSvg(plat.toLowerCase(), 'platform')}</span>` +
            `<span class="qh-pricing-crumb-title">${escapeHtml(sub.name)}</span>` +
            `<span class="qh-pricing-crumb-sub">${escapeHtml(sub.subtitle)}</span>` +
            `<span class="qh-pricing-crumb-count qh-num">${sub.models.length} 个模型</span>`;
        }
        showTable(
          sub.models.length
            ? sub.models.map((entry) => renderRow(entry, plat, { platformBadge: true })).join('')
            : emptyRow('该订阅平台下暂无已收录模型'),
        );
        setFoot(`共 ${sub.models.length} 个模型`);
        return;
      }
      const totalSubModels = PRICING_SUBSCRIPTION_ORDER.reduce((sum, plat) => sum + subs[plat].models.length, 0);
      showCards(
        `<div class="qh-pricing-sub-grid">` +
          PRICING_SUBSCRIPTION_ORDER.map((plat) => {
            const sub = subs[plat];
            return (
              `<button type="button" class="qh-pricing-sub-card" data-pricing-platform="${plat}">` +
              `  <span class="qh-pricing-logo qh-pricing-logo--lg qh-logo-${plat.toLowerCase()}" aria-hidden="true">${pricingLogoSvg(plat.toLowerCase(), 'platform')}</span>` +
              `  <span class="qh-pricing-sub-card-body">` +
              `    <span class="qh-pricing-sub-card-title">${escapeHtml(sub.name)}</span>` +
              `    <span class="qh-pricing-sub-card-sub">${escapeHtml(sub.subtitle)} · ${sub.models.length} 个模型</span>` +
              `  </span>` +
              `  <span class="qh-pricing-card-arrow" aria-hidden="true">›</span>` +
              `</button>`
            );
          }).join('') +
          `</div>`,
      );
      setFoot(`共 3 个订阅平台 · ${totalSubModels} 个模型`);
      return;
    }

    // Tab: 全部模型 (pure upstream provider catalog — no channel-specific star buttons)
    if (q) {
      hideCardsAndBreadcrumb();
      const rows = allModels.filter((entry) => matchPricingSearch(entry, q, data));
      rows.sort(pricingCompareNewestFirst);
      showTable(
        rows.length
          ? rows.map((entry) => renderRow(entry, '', { showStar: false })).join('')
          : emptyRow('没有匹配的模型'),
      );
      setFoot(`共 ${rows.length} 个模型`);
      return;
    }
    if (pricingState.provider) {
      const provId = String(pricingState.provider).toLowerCase();
      const prov =
        providers.find((p) => p.id === provId) || {
          id: provId,
          name: pricingProviderLabel(provId, data),
          count: 0,
        };
      const list = allModels
        .filter((entry) => String(entry?.provider || '').toLowerCase() === provId)
        .sort(pricingCompareNewestFirst);
      if (cardsEl) {
        cardsEl.hidden = true;
        cardsEl.innerHTML = '';
      }
      if (tableWrap) tableWrap.hidden = false;
      if (breadcrumbEl) {
        breadcrumbEl.hidden = false;
        breadcrumbEl.innerHTML =
          `<button type="button" id="qh-pricing-back-btn" class="qh-pricing-back-btn" data-pricing-back="all">← 返回模型原厂</button>` +
          `<span class="qh-pricing-logo qh-logo-${escapeHtml(prov.id)}" aria-hidden="true">${pricingLogoSvg(prov.id, 'provider')}</span>` +
          `<span class="qh-pricing-crumb-title">${escapeHtml(prov.name)}</span>` +
          `<span class="qh-pricing-crumb-count qh-num">${list.length} 个模型</span>`;
      }
      showTable(
        list.length
          ? list.map((entry) => renderRow(entry, '', { showStar: false })).join('')
          : emptyRow('该模型原厂下暂无已收录模型'),
      );
      setFoot(`共 ${list.length} 个模型`);
      return;
    }
    showCards(
      `<div class="qh-pricing-provider-grid">` +
        providers
          .map(
            (prov) =>
              `<button type="button" class="qh-pricing-provider-card" data-pricing-provider="${escapeHtml(prov.id)}">` +
              `  <span class="qh-pricing-logo qh-pricing-logo--lg qh-logo-${escapeHtml(prov.id)}" aria-hidden="true">${pricingLogoSvg(prov.id, 'provider')}</span>` +
              `  <span class="qh-pricing-provider-name">${escapeHtml(prov.name)}</span>` +
              `  <span class="qh-pricing-provider-count qh-num">${prov.count} 个模型</span>` +
              `</button>`,
          )
          .join('') +
        `</div>`,
    );
    setFoot(`共 ${providers.length} 家模型原厂 · 实时同步自 models.dev`);
  }

  async function loadPricing({ force = false } = {}) {
    const seq = ++pricingState.fetchSeq;
    pricingState.loading = true;
    if (force) pricingState.refreshing = true;
    pricingState.error = '';
    const refreshBtn = document.getElementById('qh-pricing-refresh');
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.classList.add('spinning');
      if (force) refreshBtn.textContent = '刷新中…';
    }
    if (pricingState.open) renderPricingDrawer();
    try {
      const res = await apiFetch(`/api/hub/pricing${force ? '?force=1' : ''}`);
      const { ok, json, status } = await readApiResponse(res);
      if (seq !== pricingState.fetchSeq) return;
      if (!ok || !json || json.ok === false) {
        throw new Error(json?.error || `HTTP ${status}`);
      }
      pricingState.data = json;
      reconcileLegacyPricingFavorites(json);
      const brandLogosChanged = applyBrandLogosPayload(json.brandLogos);
      hydrateStaticBrandLogos();
      if (brandLogosChanged) {
        writeBrandLogosState();
        if (diagState.dataByScope[diagActiveScope()]) renderDiagPanel();
        if (taState.dataByScope[taActiveScope()]?.view) renderTokensPanel();
      }
      scheduleDsTransitionRefresh(json.deepseekStatus);
      const fxChanged = applySharedFx(json.fx?.rate);
      if (fxChanged) {
        renderDiagPanel();
        renderTokensPanel();
      }
      if (force) {
        // Catalog refresh changes pricing: update active diag/tokens views too.
        if (diagState.dataByScope[diagActiveScope()]) void loadDiag();
        if (taState.dataByScope[taActiveScope()]) void loadTokens();
      }
      syncDeepSeekPills();
      syncCurrencyControls();
      renderPricingDrawer();
    } catch (err) {
      if (seq !== pricingState.fetchSeq) return;
      pricingState.error = err?.message || 'pricing_load_failed';
      renderPricingDrawer();
    } finally {
      if (seq === pricingState.fetchSeq) {
        pricingState.loading = false;
        pricingState.refreshing = false;
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.classList.remove('spinning');
          refreshBtn.textContent = '刷新目录';
        }
        renderPricingDrawer();
      }
    }
  }

  function setShellInert(inert) {
    const shell = document.getElementById('qh-shell');
    if (!shell) return;
    try {
      shell.inert = Boolean(inert);
      if (inert) shell.setAttribute('inert', '');
      else shell.removeAttribute?.('inert');
    } catch {}
  }

  function getPricingDrawerFocusables(drawer) {
    if (!drawer || typeof drawer.querySelectorAll !== 'function') return [];
    try {
      return Array.from(
        drawer.querySelectorAll(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el && !el.hidden && el.getAttribute?.('aria-hidden') !== 'true');
    } catch {
      return [];
    }
  }

  function resetPricingDrilldown({ clearSearch = true } = {}) {
    pricingState.subscriptionPlatform = '';
    pricingState.provider = '';
    pricingState.lastCard = null;
    if (clearSearch) {
      pricingState.search = '';
      const inp = document.getElementById('qh-pricing-search');
      if (inp) inp.value = '';
      const clearEl = document.getElementById('qh-pricing-search-clear');
      if (clearEl) clearEl.hidden = true;
    }
  }

  function openPricingDrawer() {
    if (!pricingState.open) {
      pricingState.previouslyFocused = document.activeElement || null;
      pricingState.tab = 'favorites';
      resetPricingDrilldown();
      pricingState.search = '';
    }
    pricingState.open = true;
    const backdrop = document.getElementById('qh-pricing-backdrop');
    const drawer = document.getElementById('qh-pricing-drawer');
    if (backdrop) backdrop.hidden = false;
    if (drawer) drawer.hidden = false;
    setShellInert(true);
    renderPricingDrawer();
    void loadPricing();
    try {
      drawer?.focus?.();
    } catch {}
  }

  function closePricingDrawer({ restoreFocus = true } = {}) {
    hideCursorTip();
    pricingState.open = false;
    pricingState.tab = 'favorites';
    resetPricingDrilldown();
    const backdrop = document.getElementById('qh-pricing-backdrop');
    const drawer = document.getElementById('qh-pricing-drawer');
    if (backdrop) backdrop.hidden = true;
    if (drawer) drawer.hidden = true;
    setShellInert(false);
    const target = restoreFocus ? pricingState.previouslyFocused : null;
    pricingState.previouslyFocused = null;
    if (target) {
      try {
        if (typeof target.focus === 'function') target.focus();
      } catch {}
    }
  }

  /* ------------------------------------------------------------------ */
  /* Strictly read-only upstream drift advisory badge & drawer           */
  /* ------------------------------------------------------------------ */

  const driftState = {
    open: false,
    loading: false,
    data: null,
    error: '',
    recheckError: false,
    fetchSeq: 0,
    copyFeedbackTimer: null,
    lastTrigger: null,
    acceptArmed: false,
    accepting: false,
  };

  const DRIFT_RECHECK_ERROR_TEXT = '重新检测失败（网络或接口暂不可用），下方仍为上次检测快照，请稍后重试。';
  const DRIFT_BOOT_ERROR_TEXT = '暂时无法读取上游漂移检测结果（严格只读，未修改任何文件），请稍后点击「重新检测」重试。';

  function hideDriftCopyFallback() {
    const wrap = document.getElementById('qh-drift-copy-fallback-wrap');
    const ta = document.getElementById('qh-drift-copy-fallback');
    if (wrap) wrap.hidden = true;
    if (ta) ta.value = '';
  }

  const DRIFT_FIELD_LABELS = Object.freeze({
    selectors: '选择器',
    cssVars: 'CSS 变量',
    ids: 'DOM ID',
    dataAttrs: 'data 属性',
    assets: '静态资源',
    apiRoutes: 'API 路由',
    exports: '导出符号',
    domHooks: 'DOM 钩子',
  });

  function driftNormalizePlugins(data) {
    const raw = data?.plugins;
    if (Array.isArray(raw)) return raw.filter((plugin) => plugin && typeof plugin === 'object');
    if (raw && typeof raw === 'object') {
      return Object.values(raw).filter((plugin) => plugin && typeof plugin === 'object');
    }
    return [];
  }

  function driftFormatVersion(version) {
    const text = version === null || version === undefined ? '' : String(version).trim();
    return text ? `v${text}` : '';
  }

  function driftPluginVersionBefore(plugin) {
    return plugin?.versionBefore ?? plugin?.baselineVersion ?? null;
  }

  function driftPluginVersionAfter(plugin) {
    return plugin?.versionAfter ?? plugin?.currentVersion ?? null;
  }

  function driftFormatTime(iso) {
    const raw = String(iso || '').trim();
    if (!raw) return '--';
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return raw;
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function driftCapField(field) {
    const text = String(field || '');
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  }

  function driftFieldLabel(field) {
    return DRIFT_FIELD_LABELS[field] || String(field || '');
  }

  function driftCollectSurfaceDiffs(surface) {
    const out = [];
    const seen = new Set();
    const sources = [surface && typeof surface === 'object' ? surface : {}];
    if (surface && typeof surface === 'object' && surface.diff && typeof surface.diff === 'object') {
      sources.push(surface.diff);
    }
    const pushEntry = (field, added, removed) => {
      const add = Array.isArray(added) ? added.map((v) => String(v)).filter(Boolean) : [];
      const rem = Array.isArray(removed) ? removed.map((v) => String(v)).filter(Boolean) : [];
      if (add.length === 0 && rem.length === 0) return;
      const key = `${field}|\u0000${add.join('\u0001')}|\u0000${rem.join('\u0001')}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ field, label: driftFieldLabel(field), added: add, removed: rem });
    };
    const signatureChanges = Array.isArray(surface?.signatureChanges) ? surface.signatureChanges : [];
    for (const change of signatureChanges) {
      if (!change || typeof change !== 'object') continue;
      pushEntry(String(change.field || ''), change.added, change.removed);
    }
    const fields = Object.keys(DRIFT_FIELD_LABELS);
    for (const source of sources) {
      for (const field of fields) {
        const cap = driftCapField(field);
        const added = source[`added${cap}`];
        const removed = source[`removed${cap}`];
        if (Array.isArray(added) || Array.isArray(removed)) pushEntry(field, added, removed);
      }
    }
    return out;
  }

  function driftDriftedPlugins(data) {
    return driftNormalizePlugins(data).filter((plugin) => plugin?.status === 'drifted');
  }

  function driftBadgeTipText(data) {
    const drifted = driftDriftedPlugins(data);
    if (drifted.length === 0) {
      return '检测到第三方上游插件版本或关键结构变化，点击查看只读差异与对齐建议';
    }
    const preview = drifted.map((plugin) => {
      const name = String(plugin.displayName || plugin.id || '第三方插件');
      const before = driftFormatVersion(driftPluginVersionBefore(plugin));
      const after = driftFormatVersion(driftPluginVersionAfter(plugin));
      if (plugin.versionChanged && before && after && before !== after) return `${name} ${before} → ${after}`;
      const cur = after || before;
      return cur ? `${name} ${cur} · 内容变动` : `${name} 内容变动`;
    });
    return `检测到第三方上游插件变化（点击查看只读差异与对齐建议）：${preview.join('；')}`;
  }

  function buildDriftBadgeTipHtml() {
    const data = driftState.data;
    if (data?.status === 'no_baseline') {
      return qhTipShell({
        title: '待建上游基准',
        formula: '点击查看 · 可一键保存当前基准',
        desc: '尚未保存第三方上游基准指纹；打开抽屉即可一键保存当前快照，绝不修改业务代码。',
      });
    }
    const drifted = driftDriftedPlugins(data);
    const rows = drifted.map((plugin) => {
      const name = String(plugin.displayName || plugin.id || '第三方插件');
      const before = driftFormatVersion(driftPluginVersionBefore(plugin));
      const after = driftFormatVersion(driftPluginVersionAfter(plugin));
      let delta = '内容变动';
      if (plugin.versionChanged && before && after && before !== after) delta = `${before} → ${after}`;
      else if (before || after) delta = `${after || before} · 内容变动`;
      return [name, delta];
    });
    const count = Number(data?.summary?.driftedCount || drifted.length || 0);
    return qhTipShell({
      title: `上游有更新 (${count})`,
      formula: '不改代码 · 点击查看差异与对齐建议',
      desc: '仅展示第三方上游插件变化与自有插件对齐目标，可在验收后手动一键刷新基准快照。',
      rows,
    });
  }

  function buildDriftAcceptTipHtml() {
    return qhTipShell({
      title: driftState.acceptArmed ? '确认更新基准快照' : '接受当前基准',
      formula: '两步确认 · 仅写 upstream-baseline.json',
      desc: '将当前本机第三方上游指纹保存为已对齐基准并隐藏提示徽标，绝不修改任何业务代码或第三方插件。',
    });
  }

  function updateDriftBadge(data) {
    const badge = document.getElementById('qh-drift-badge');
    if (!badge) return;
    const drifted = data?.ok && data.status === 'drifted' && Number(data.summary?.driftedCount || 0) > 0;
    const noBaseline = data?.ok && data.status === 'no_baseline';
    if (!drifted && !noBaseline) {
      badge.hidden = true;
      badge.textContent = '';
      return;
    }
    if (noBaseline) {
      badge.textContent = '待建上游基准';
      badge.setAttribute('data-qh-tip', '尚未建立第三方上游基准指纹，点击打开抽屉保存基准');
      badge.hidden = false;
      return;
    }
    const count = Number(data.summary.driftedCount);
    badge.textContent = `上游有更新 (${count})`;
    badge.setAttribute('data-qh-tip', driftBadgeTipText(data));
    badge.hidden = false;
  }

  function renderDriftPluginCard(plugin) {
    const displayName = String(plugin?.displayName || plugin?.id || '第三方插件');
    const pluginId = String(plugin?.id || '');
    const before = driftPluginVersionBefore(plugin);
    const after = driftPluginVersionAfter(plugin);
    const beforeText = driftFormatVersion(before);
    const afterText = driftFormatVersion(after);
    const versionChanged = Boolean(plugin?.versionChanged) && beforeText !== afterText;
    let versionBadge = '内容变动';
    if (versionChanged && beforeText && afterText) versionBadge = `${beforeText} → ${afterText}`;
    else if (versionChanged && afterText) versionBadge = `→ ${afterText}`;
    else if (versionChanged && beforeText) versionBadge = `${beforeText} → 已移除`;
    else {
      const current = afterText || beforeText;
      if (current) versionBadge = `${current} · 内容变动`;
    }

    const surfaces = Array.isArray(plugin?.changedSurfaces) ? plugin.changedSurfaces.filter(Boolean) : [];
    const surfaceHtml =
      surfaces.length > 0
        ? surfaces
            .map((surface) => {
              const rel = String(surface?.relativePath || '');
              const kind = String(surface?.kind || 'file');
              const chips = [];
              if (surface?.presentChanged) {
                const presentAfter = Boolean(surface.presentAfter);
                chips.push(
                  `<span class="qh-drift-diff-chip is-${presentAfter ? 'add' : 'remove'}">${presentAfter ? '+ 表面新增' : '- 表面移除'}</span>`,
                );
              }
              for (const diff of driftCollectSurfaceDiffs(surface)) {
                for (const item of diff.added) {
                  chips.push(
                    `<span class="qh-drift-diff-chip is-add" data-drift-field="${escapeHtml(diff.field)}">+ ${escapeHtml(diff.label)}：${escapeHtml(item)}</span>`,
                  );
                }
                for (const item of diff.removed) {
                  chips.push(
                    `<span class="qh-drift-diff-chip is-remove" data-drift-field="${escapeHtml(diff.field)}">- ${escapeHtml(diff.label)}：${escapeHtml(item)}</span>`,
                  );
                }
              }
              const chipsHtml = chips.length
                ? `<div class="qh-drift-chips">${chips.join('')}</div>`
                : '<div class="qh-drift-surface-note">内容哈希变化（选择器 / CSS 变量等语义签名未变，可能是样式值或实现细节变化）</div>';
              return (
                `<div class="qh-drift-surface">` +
                `<div class="qh-drift-surface-head"><span class="qh-drift-surface-kind">${escapeHtml(kind)}</span><code class="qh-drift-surface-path">${escapeHtml(rel)}</code></div>` +
                chipsHtml +
                `</div>`
              );
            })
            .join('')
        : '<div class="qh-drift-surface-note">仅版本号变化，受监控表面内容指纹未变。</div>';

    const plan = Array.isArray(plugin?.alignmentPlan) ? plugin.alignmentPlan.filter(Boolean) : [];
    const planHtml =
      plan.length > 0
        ? plan
            .map((entry) => {
              const targetFile = String(entry?.targetFile || '');
              const reasons = Array.isArray(entry?.reasons) ? entry.reasons.map((v) => String(v)).filter(Boolean) : [];
              const advices = Array.isArray(entry?.advices) ? entry.advices.map((v) => String(v)).filter(Boolean) : [];
              return (
                `<div class="qh-drift-target">` +
                `<div class="qh-drift-target-head"><code class="qh-drift-target-file">${escapeHtml(targetFile)}</code></div>` +
                (reasons.length > 0 ? `<div class="qh-drift-target-reasons">涉及上游：${escapeHtml(reasons.join('；'))}</div>` : '') +
                (advices.length > 0 ? `<ul class="qh-drift-advices">${advices.map((advice) => `<li>${escapeHtml(advice)}</li>`).join('')}</ul>` : '') +
                `</div>`
              );
            })
            .join('')
        : '<div class="qh-drift-surface-note">暂无自动对齐条目，请结合上方「第三方改了哪里」人工核对自有插件。</div>';

    return (
      `<article class="qh-drift-card" data-drift-plugin="${escapeHtml(pluginId)}">` +
      `<div class="qh-drift-card-head">` +
      `<div class="qh-drift-card-title-wrap"><h3 class="qh-drift-card-title">${escapeHtml(displayName)}</h3><span class="qh-drift-card-id">${escapeHtml(pluginId)}</span></div>` +
      `<span class="qh-drift-version-badge">${escapeHtml(versionBadge)}</span>` +
      `</div>` +
      `<section class="qh-drift-section">` +
      `<h4 class="qh-drift-section-title">第三方改了哪里</h4>` +
      surfaceHtml +
      `</section>` +
      `<section class="qh-drift-section">` +
      `<h4 class="qh-drift-section-title">自有插件若要对齐，建议检查 / 修改哪里</h4>` +
      planHtml +
      `</section>` +
      `</article>`
    );
  }

  function renderDriftDrawer() {
    const banner = document.getElementById('qh-drift-banner');
    const body = document.getElementById('qh-drift-body');
    const copyBtn = document.getElementById('qh-drift-copy');
    const recheckBtn = document.getElementById('qh-drift-recheck');
    const acceptBtn = document.getElementById('qh-drift-accept');
    const cancelBtn = document.getElementById('qh-drift-accept-cancel');
    const data = driftState.data;

    if (recheckBtn) {
      recheckBtn.disabled = Boolean(driftState.loading || driftState.accepting);
      recheckBtn.textContent = driftState.loading ? '检测中…' : '重新检测';
    }
    if (copyBtn) {
      const canCopy = Boolean(data?.copyPrompt) && !driftState.recheckError;
      copyBtn.disabled = !canCopy || Boolean(driftState.accepting);
      copyBtn.setAttribute('aria-disabled', canCopy ? 'false' : 'true');
    }
    const canAccept = Boolean(
      data?.ok && (data.status === 'drifted' || data.status === 'no_baseline') && !driftState.recheckError,
    );
    if (acceptBtn) {
      acceptBtn.hidden = !canAccept;
      acceptBtn.disabled = !canAccept || Boolean(driftState.loading || driftState.accepting);
      acceptBtn.classList.toggle('is-armed', Boolean(driftState.acceptArmed && canAccept && !driftState.accepting));
      acceptBtn.textContent = driftState.accepting
        ? '更新基准中…'
        : driftState.acceptArmed
          ? '确认更新基准'
          : '接受当前基准';
    }
    if (cancelBtn) {
      cancelBtn.hidden = !(canAccept && driftState.acceptArmed && !driftState.accepting);
      cancelBtn.disabled = Boolean(driftState.accepting);
    }

    if (banner) {
      const summary = data?.summary || {};
      const status = data?.status || '';
      let tone = 'is-neutral';
      let headline = '尚未取得上游漂移检测结果';
      if (driftState.error && !data) {
        tone = 'is-drifted';
        headline = '暂时无法读取上游漂移检测结果';
      } else if (status === 'drifted') {
        tone = 'is-drifted';
        headline = `检测到 ${Number(summary.driftedCount || 0)} 个第三方上游插件有变化`;
      } else if (status === 'clean') {
        tone = 'is-clean';
        headline = `全部 ${Number(summary.installedCount || 0)} 个已安装第三方上游插件与基准一致`;
      } else if (status === 'no_baseline') {
        tone = 'is-neutral';
        headline = '尚未保存上游基准指纹';
      }
      const metaParts = [];
      if (data?.checkedAt) metaParts.push(`检测于 ${driftFormatTime(data.checkedAt)}`);
      if (data?.baselineUpdatedAt) metaParts.push(`基准保存于 ${driftFormatTime(data.baselineUpdatedAt)}`);
      else if (data) metaParts.push('尚未保存基准');
      const meta = metaParts.join(' · ');
      banner.className = `qh-drift-banner ${tone}`;
      const recheckWarnHtml =
        driftState.recheckError && data
          ? `<div class="qh-drift-banner-note qh-drift-banner-warn" role="status">${escapeHtml(driftState.error || DRIFT_RECHECK_ERROR_TEXT)}</div>`
          : '';
      banner.innerHTML =
        `<div class="qh-drift-banner-main"><strong>${escapeHtml(headline)}</strong>${meta ? `<span class="qh-drift-banner-meta">${escapeHtml(meta)}</span>` : ''}</div>` +
        recheckWarnHtml +
        `<div class="qh-drift-banner-note">安全提示：本面板绝不自动修改任何业务代码或第三方插件；点击「接受当前基准」仅刷新本机基准快照文件。</div>`;
    }

    if (!body) return;
    if (!data) {
      body.innerHTML = driftState.loading
        ? '<div class="qh-drift-empty">正在只读扫描第三方上游插件指纹…</div>'
        : `<div class="qh-drift-empty">${escapeHtml(driftState.error || '暂无上游漂移检测结果。')}</div>`;
      return;
    }

    const plugins = driftNormalizePlugins(data);
    const drifted = plugins.filter((plugin) => plugin.status === 'drifted');
    const clean = plugins.filter((plugin) => plugin.status === 'clean');
    const noBaseline = plugins.filter((plugin) => plugin.status === 'no_baseline');
    const notInstalled = plugins.filter((plugin) => !plugin.installed || plugin.status === 'not_installed');
    const parts = [];

    if (driftState.error) {
      parts.push(`<div class="qh-drift-error-note" role="status">${escapeHtml(driftState.error)}</div>`);
    }

    if (drifted.length === 0) {
      let emptyText = '当前没有检测到第三方上游变化。';
      if (data.status === 'no_baseline') {
        emptyText = '尚未保存上游基准指纹；确认已完成上游对齐后，可点击左下角「接受当前基准」一键保存快照（或手动运行 node install.mjs drift --accept-baseline）。';
      } else if (data.status === 'clean') {
        emptyText = '本机第三方插件与基准指纹完全一致，无需对齐。';
      }
      parts.push(`<div class="qh-drift-empty">${escapeHtml(emptyText)}</div>`);
    } else {
      parts.push(drifted.map((plugin) => renderDriftPluginCard(plugin)).join(''));
    }

    const summaryLines = [];
    if (clean.length > 0) {
      const names = clean.map((plugin) => String(plugin.displayName || plugin.id || '')).filter(Boolean);
      summaryLines.push(`<div class="qh-drift-clean-line"><span>其余已对齐：</span><strong>${escapeHtml(names.join(' · '))}</strong></div>`);
    }
    if (noBaseline.length > 0) {
      const names = noBaseline.map((plugin) => String(plugin.displayName || plugin.id || '')).filter(Boolean);
      summaryLines.push(`<div class="qh-drift-clean-line"><span>尚无基准：</span><strong>${escapeHtml(names.join(' · '))}</strong></div>`);
    }
    if (notInstalled.length > 0) {
      const names = notInstalled.map((plugin) => String(plugin.displayName || plugin.id || '')).filter(Boolean);
      summaryLines.push(`<div class="qh-drift-clean-line"><span>未安装：</span><strong>${escapeHtml(names.join(' · '))}</strong></div>`);
    }
    if (summaryLines.length > 0) {
      parts.push(`<div class="qh-drift-clean-foot">${summaryLines.join('')}</div>`);
    }
    body.innerHTML = parts.join('');
  }

  function setDriftFootStatus(text, { isError = false, autoClearMs = 0 } = {}) {
    if (driftState.copyFeedbackTimer) {
      clearTimeout(driftState.copyFeedbackTimer);
      driftState.copyFeedbackTimer = null;
    }
    const statusEl = document.getElementById('qh-drift-copy-status');
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('is-error', Boolean(isError));
    if (autoClearMs > 0) {
      const timer = setTimeout(() => {
        driftState.copyFeedbackTimer = null;
        const el = document.getElementById('qh-drift-copy-status');
        if (el) {
          el.textContent = '';
          el.classList.remove('is-error');
        }
      }, autoClearMs);
      try {
        timer?.unref?.();
      } catch {}
      driftState.copyFeedbackTimer = timer;
    }
  }

  function disarmDriftAccept({ clearStatus = false } = {}) {
    driftState.acceptArmed = false;
    if (clearStatus) setDriftFootStatus('');
    if (driftState.open) renderDriftDrawer();
  }

  async function acceptCurrentDriftBaseline() {
    if (driftState.loading || driftState.accepting || driftState.recheckError) return;
    const data = driftState.data;
    if (!(data?.ok && (data.status === 'drifted' || data.status === 'no_baseline'))) return;
    if (!driftState.acceptArmed) {
      driftState.acceptArmed = true;
      renderDriftDrawer();
      setDriftFootStatus('仅刷新基准快照，绝不改代码；再次点击确认');
      return;
    }
    const seq = ++driftState.fetchSeq;
    driftState.accepting = true;
    renderDriftDrawer();
    setDriftFootStatus('正在更新基准快照…');
    let ok = false;
    let conflict = false;
    let json = null;
    try {
      const payload = { confirm: true };
      if (typeof data.snapshotToken === 'string' && data.snapshotToken) {
        payload.expectedSnapshotToken = data.snapshotToken;
      }
      const res = await apiFetch('/api/hub/upstream-drift/accept-baseline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const out = await readApiResponse(res);
      json = out.json;
      conflict = Boolean(out.status === 409 && json && json.error === 'snapshot_changed' && json.drift?.ok);
      ok = Boolean(
        out.ok &&
          json &&
          json.ok === true &&
          json.drift &&
          json.drift.ok === true &&
          json.drift.status === 'clean',
      );
    } catch {
      ok = false;
    }
    driftState.accepting = false;
    driftState.acceptArmed = false;
    if (seq !== driftState.fetchSeq) return;
    if (conflict) {
      driftState.error = '';
      driftState.recheckError = false;
      driftState.data = json.drift;
      updateDriftBadge(json.drift);
      hideDriftCopyFallback();
      renderDriftDrawer();
      setDriftFootStatus('检测到上游刚有新变化，已刷新列表，请核对后再确认', { isError: true });
      return;
    }
    if (ok) {
      driftState.error = '';
      driftState.recheckError = false;
      driftState.data = json.drift;
      updateDriftBadge(json.drift);
      hideDriftCopyFallback();
      renderDriftDrawer();
      if (json.sourceBaselineSyncStatus === 'failed') {
        setDriftFootStatus('运行基准已更新，但源码仓同步失败，请稍后手动同步', { isError: true });
      } else {
        setDriftFootStatus('基准已更新 ✓', { autoClearMs: 2500 });
      }
    } else {
      renderDriftDrawer();
      setDriftFootStatus('更新基准失败，请稍后重试（原有快照未变）', { isError: true });
    }
  }

  async function loadUpstreamDrift({ force = false } = {}) {
    if (driftState.accepting) return;
    const seq = ++driftState.fetchSeq;
    driftState.loading = true;
    driftState.acceptArmed = false;
    setDriftFootStatus('');
    if (driftState.open) renderDriftDrawer();
    let nextData = null;
    let failed = false;
    try {
      const res = await apiFetch(force ? '/api/hub/upstream-drift?force=1' : '/api/hub/upstream-drift');
      const out = await readApiResponse(res);
      const json = out.json;
      if (out.ok && json && typeof json === 'object' && json.ok !== false) nextData = json;
      else failed = true;
    } catch {
      failed = true;
    }
    if (seq !== driftState.fetchSeq) return;
    driftState.loading = false;
    if (failed) {
      if (driftState.data) {
        // Preserve the last successful snapshot and keep the badge entry point visible.
        driftState.recheckError = true;
        driftState.error = DRIFT_RECHECK_ERROR_TEXT;
      } else {
        updateDriftBadge(null);
        driftState.recheckError = false;
        driftState.error = DRIFT_BOOT_ERROR_TEXT;
      }
    } else {
      driftState.error = '';
      driftState.recheckError = false;
      driftState.data = nextData;
      updateDriftBadge(nextData);
      hideDriftCopyFallback();
    }
    renderDriftDrawer();
  }

  function openDriftDrawer(triggerEl = null) {
    const badge = document.getElementById('qh-drift-badge');
    driftState.lastTrigger = triggerEl || badge || null;
    driftState.open = true;
    const backdrop = document.getElementById('qh-drift-backdrop');
    const drawer = document.getElementById('qh-drift-drawer');
    if (backdrop) backdrop.hidden = false;
    if (drawer) drawer.hidden = false;
    setShellInert(true);
    renderDriftDrawer();
    try {
      drawer?.focus?.();
    } catch {}
    if (!driftState.data && !driftState.loading) {
      void loadUpstreamDrift();
    }
  }

  function closeDriftDrawer({ restoreFocus = true } = {}) {
    hideCursorTip();
    const wasOpen = driftState.open;
    driftState.open = false;
    driftState.acceptArmed = false;
    const backdrop = document.getElementById('qh-drift-backdrop');
    const drawer = document.getElementById('qh-drift-drawer');
    if (backdrop) backdrop.hidden = true;
    if (drawer) drawer.hidden = true;
    if (!pricingState.open) setShellInert(false);
    if (driftState.copyFeedbackTimer) {
      clearTimeout(driftState.copyFeedbackTimer);
      driftState.copyFeedbackTimer = null;
    }
    const statusEl = document.getElementById('qh-drift-copy-status');
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.classList.remove('is-error');
    }
    hideDriftCopyFallback();
    const target = restoreFocus && wasOpen ? driftState.lastTrigger || document.getElementById('qh-drift-badge') : null;
    driftState.lastTrigger = null;
    if (target && !target.hidden) {
      try {
        if (typeof target.focus === 'function') target.focus();
      } catch {}
    }
  }

  async function copyDriftPrompt() {
    const prompt = driftState.data?.copyPrompt || '';
    if (!prompt || driftState.recheckError) return;
    const ok = await copyTextSafe(prompt);
    const wrap = document.getElementById('qh-drift-copy-fallback-wrap');
    const ta = document.getElementById('qh-drift-copy-fallback');
    if (ok) {
      hideDriftCopyFallback();
      setDriftFootStatus('已复制 ✓', { autoClearMs: 2500 });
    } else {
      if (ta) ta.value = prompt;
      if (wrap) wrap.hidden = false;
      if (ta) {
        try {
          ta.focus?.();
        } catch {}
        try {
          ta.select?.();
        } catch {}
      }
      setDriftFootStatus('自动复制受限，已展开下方指令框，请按 Ctrl+C 复制', { autoClearMs: 2500 });
    }
  }

  document.getElementById('qh-drift-badge')?.addEventListener('click', (event) => {
    openDriftDrawer(event?.currentTarget || document.getElementById('qh-drift-badge'));
  });
  document.getElementById('qh-drift-backdrop')?.addEventListener('click', () => closeDriftDrawer());
  document.getElementById('qh-drift-close')?.addEventListener('click', () => closeDriftDrawer());
  document.getElementById('qh-drift-recheck')?.addEventListener('click', () => {
    void loadUpstreamDrift({ force: true });
  });
  document.getElementById('qh-drift-copy')?.addEventListener('click', () => {
    void copyDriftPrompt();
  });
  document.getElementById('qh-drift-accept')?.addEventListener('click', () => {
    void acceptCurrentDriftBaseline();
  });
  document.getElementById('qh-drift-accept-cancel')?.addEventListener('click', () => {
    disarmDriftAccept({ clearStatus: true });
  });

  /* ------------------------------------------------------------------ */
  /* Primary & Sub-tab navigation + Event wiring                         */
  /* ------------------------------------------------------------------ */

  const primaryTabsEl = document.getElementById('qh-primary-tabs');
  const subTabGroups = {
    quota: document.getElementById('qh-subtabs-quota'),
    tokens: document.getElementById('qh-subtabs-tokens'),
    reset: document.getElementById('qh-subtabs-reset'),
  };
  const panels = Array.from(document.querySelectorAll('.qh-panel'));

  function activePanelKey() {
    const tab = navState.primaryTab;
    const sub = navState.subTabs[tab];
    if (tab === 'quota') return sub === 'agy-diag' ? 'quota:agy-diag' : 'quota:diag-native';
    if (tab === 'tokens') return sub === 'agy-token' ? 'tokens:agy-token' : 'tokens:native';
    return 'reset:main';
  }

  function renderNav({ resetEmbed = false } = {}) {
    hideCursorTip();
    if (primaryTabsEl) {
      for (const btn of primaryTabsEl.querySelectorAll('[data-tab]')) {
        const active = btn.dataset.tab === navState.primaryTab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
    }

    for (const [groupKey, groupEl] of Object.entries(subTabGroups)) {
      if (!groupEl) continue;
      groupEl.hidden = groupKey !== navState.primaryTab;
      for (const btn of groupEl.querySelectorAll('[data-subtab]')) {
        const active = btn.dataset.subtab === navState.subTabs[groupKey];
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
    }

    const panelKey = activePanelKey();
    for (const panel of panels) {
      panel.hidden = panel.dataset.panel !== panelKey;
    }

    const embedKey = `${navState.primaryTab}:${navState.subTabs[navState.primaryTab]}`;
    const embedTarget = PANEL_TO_EMBED[embedKey];
    if (embedTarget) {
      void ensureEmbedMounted(embedTarget, { reset: resetEmbed });
    }

    if (panelKey === 'quota:diag-native') {
      void loadDiag();
    } else if (panelKey === 'tokens:native') {
      const tScope = taActiveScope();
      if (!taState.dataByScope[tScope] || taState.filterKeyByScope[tScope] !== taFilterKey(tScope)) {
        void loadTokens();
      } else {
        renderTokensPanel();
      }
    } else if (panelKey === 'reset:main') {
      void loadResetMonitor();
    }
  }

  const TAB_STATE_RESETTERS = {
    quota: resetDiagViewState,
    tokens: resetTokensViewState,
    reset: resetResetMonitorViewState,
  };

  primaryTabsEl?.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('[data-tab]');
    if (!btn) return;
    const nextTab = btn.dataset.tab;
    if (!VALID_TABS.has(nextTab)) return;
    if (pricingState.open) closePricingDrawer({ restoreFocus: false });
    if (driftState.open) closeDriftDrawer({ restoreFocus: false });
    closeRmDrawer();
    resetHubScrollPositions();
    const prevEmbedKey = `${navState.primaryTab}:${navState.subTabs[navState.primaryTab]}`;
    const prevEmbedTarget = PANEL_TO_EMBED[prevEmbedKey];
    navState.primaryTab = nextTab;
    navState.subTabs[nextTab] = DEFAULT_SUBTABS[nextTab];
    const nextEmbedKey = `${navState.primaryTab}:${navState.subTabs[navState.primaryTab]}`;
    const nextEmbedTarget = PANEL_TO_EMBED[nextEmbedKey];
    if (prevEmbedTarget && prevEmbedTarget === nextEmbedTarget) {
      softResetEmbed(nextEmbedTarget);
      refreshEmbed(nextEmbedTarget);
    } else if (prevEmbedTarget) {
      embedRuntime[prevEmbedTarget].needsRefresh = true;
      softResetEmbed(prevEmbedTarget);
    }
    TAB_STATE_RESETTERS[nextTab]?.();
    renderNav();
  });

  for (const [groupKey, groupEl] of Object.entries(subTabGroups)) {
    groupEl?.addEventListener('click', (event) => {
      const btn = event.target?.closest?.('[data-subtab]');
      if (!btn) return;
      const nextSub = btn.dataset.subtab;
      if (!VALID_SUBTABS[groupKey].has(nextSub)) return;
      if (pricingState.open) closePricingDrawer({ restoreFocus: false });
      if (driftState.open) closeDriftDrawer({ restoreFocus: false });
      closeRmDrawer();
      resetHubScrollPositions();
      const prevEmbedKey = `${navState.primaryTab}:${navState.subTabs[navState.primaryTab]}`;
      const prevEmbedTarget = PANEL_TO_EMBED[prevEmbedKey];
      navState.primaryTab = groupKey;
      navState.subTabs[groupKey] = nextSub;
      const nextEmbedKey = `${navState.primaryTab}:${navState.subTabs[navState.primaryTab]}`;
      const nextEmbedTarget = PANEL_TO_EMBED[nextEmbedKey];
      if (prevEmbedTarget && prevEmbedTarget === nextEmbedTarget) {
        softResetEmbed(nextEmbedTarget);
        refreshEmbed(nextEmbedTarget);
      } else if (prevEmbedTarget) {
        embedRuntime[prevEmbedTarget].needsRefresh = true;
        softResetEmbed(prevEmbedTarget);
      }
      TAB_STATE_RESETTERS[groupKey]?.();
      renderNav();
    });
  }

  // Shared currency switchers for diagnostics & the pricing drawer (Token Analytics is USD-locked)
  for (const id of ['qh-diag-curr-sw', 'qh-pricing-curr-sw']) {
    document.getElementById(id)?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-diag-cur],[data-pricing-cur]');
      if (!btn) return;
      const next = btn.dataset.diagCur || btn.dataset.pricingCur || 'USD';
      setSharedCurrency(next);
    });
  }

  // Keep DeepSeek themed popover inside the viewport even when the pill wraps to the left edge.
  function syncDsTipAlignment(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    try {
      const rect = el.getBoundingClientRect();
      el.classList.toggle('tip-align-left', Boolean(rect && rect.left < 240));
    } catch {}
  }
  {
    const pill = document.getElementById('qh-diag-ds-pill');
    if (pill) {
      pill.addEventListener('mouseenter', () => syncDsTipAlignment(pill));
      pill.addEventListener('focusin', () => syncDsTipAlignment(pill));
    }
  }

  // Pricing drawer entry point (ONLY the single 模型单价 button in 额度与诊断 · 三端总览; DeepSeek status pill is read-only) & modal controls
  document.getElementById('qh-diag-pricing-btn')?.addEventListener('click', openPricingDrawer);
  document.getElementById('qh-pricing-close')?.addEventListener('click', closePricingDrawer);
  document.getElementById('qh-pricing-backdrop')?.addEventListener('click', closePricingDrawer);
  document.getElementById('qh-pricing-refresh')?.addEventListener('click', () => {
    void loadPricing({ force: true });
  });
  document.getElementById('qh-pricing-tabs')?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-pricing-tab]');
    if (!btn) return;
    const nextTab = btn.dataset.pricingTab;
    if (!['favorites', 'subscriptions', 'all'].includes(nextTab)) return;
    pricingState.tab = nextTab;
    resetPricingDrilldown();
    renderPricingDrawer();
  });
  document.getElementById('qh-pricing-cards')?.addEventListener('click', (e) => {
    const platformBtn = e.target?.closest?.('[data-pricing-platform]');
    if (platformBtn) {
      const plat = String(platformBtn.dataset.pricingPlatform || '').toUpperCase();
      if (PRICING_SUBSCRIPTION_ORDER.includes(plat)) {
        pricingState.subscriptionPlatform = plat;
        pricingState.lastCard = { kind: 'platform', value: plat };
        renderPricingDrawer();
        focusPricingBackButton();
      }
      return;
    }
    const providerBtn = e.target?.closest?.('[data-pricing-provider]');
    if (providerBtn) {
      const prov = String(providerBtn.dataset.pricingProvider || '').toLowerCase();
      if (prov) {
        pricingState.provider = prov;
        pricingState.lastCard = { kind: 'provider', value: prov };
        renderPricingDrawer();
        focusPricingBackButton();
      }
    }
  });
  document.getElementById('qh-pricing-breadcrumb')?.addEventListener('click', (e) => {
    const backBtn = e.target?.closest?.('[data-pricing-back]');
    if (!backBtn) return;
    const target = backBtn.dataset.pricingBack;
    if (target === 'subscriptions') pricingState.subscriptionPlatform = '';
    else if (target === 'all') pricingState.provider = '';
    renderPricingDrawer();
    focusPricingCard(target);
  });
  try {
    window.addEventListener('storage', (event) => {
      const key = event?.key;
      if (key === PRICING_FAVORITES_STORAGE_ID || key === null || key === undefined) {
        let next = null;
        if (key === PRICING_FAVORITES_STORAGE_ID && typeof event?.newValue === 'string') {
          try {
            const parsed = JSON.parse(event.newValue);
            if (Array.isArray(parsed)) next = normalizePricingFavoritesList(parsed, { deferBare: true });
          } catch {}
        } else if (key === PRICING_FAVORITES_STORAGE_ID && event?.newValue === null) {
          next = [...DEFAULT_PRICING_FAVORITES];
        }
        pricingState.favorites = next || readPricingFavorites();
        if (pricingState.data) reconcileLegacyPricingFavorites(pricingState.data);
        if (pricingState.open) renderPricingDrawer();
      }
      if (key === CURRENCY_PREF_STORAGE_ID || key === null || key === undefined) {
        const rawNew =
          key === CURRENCY_PREF_STORAGE_ID && typeof event?.newValue === 'string'
            ? event.newValue.trim().toUpperCase()
            : '';
        const cur = rawNew === 'CNY' || rawNew === 'USD' ? rawNew : readStoredCurrency();
        diagState.currency = cur === 'CNY' ? 'CNY' : 'USD';
        syncCurrencyControls();
        renderDiagPanel();
        renderTokensPanel();
        if (pricingState.open) renderPricingDrawer();
      }
      if (key === BRAND_LOGOS_STORAGE_ID) {
        resetBrandLogosStateFromStorage(typeof event?.newValue === 'string' ? event.newValue : null);
      } else if (key === null || key === undefined) {
        resetBrandLogosStateFromStorage();
      }
    });
  } catch {}
  document.getElementById('qh-pricing-tbody')?.addEventListener('click', (e) => {
    const favBtn = e.target?.closest?.('[data-pricing-fav-toggle]');
    if (favBtn) {
      e.stopPropagation?.();
      togglePricingFavorite(favBtn.dataset.pricingFavToggle);
      return;
    }
    const gotoBtn = e.target?.closest?.('[data-pricing-goto]');
    if (gotoBtn) {
      const nextTab = gotoBtn.dataset.pricingGoto;
      if (['favorites', 'subscriptions', 'all'].includes(nextTab)) {
        pricingState.tab = nextTab;
        resetPricingDrilldown();
        renderPricingDrawer();
      }
    }
  });
  document.getElementById('qh-pricing-search')?.addEventListener('input', (e) => {
    pricingState.search = e.target?.value || '';
    const clearEl = document.getElementById('qh-pricing-search-clear');
    if (clearEl) clearEl.hidden = !pricingState.search;
    renderPricingDrawer();
  });
  document.getElementById('qh-pricing-search-clear')?.addEventListener('click', () => {
    pricingState.search = '';
    const inp = document.getElementById('qh-pricing-search');
    if (inp) inp.value = '';
    renderPricingDrawer();
    try {
      inp?.focus?.();
    } catch {}
  });
  document.addEventListener('keydown', (e) => {
    if (driftState.open) {
      if (e.key === 'Escape') {
        closeDriftDrawer();
        return;
      }
      if (e.key === 'Tab') {
        const drawer = document.getElementById('qh-drift-drawer');
        const focusables = getPricingDrawerFocusables(drawer);
        if (focusables.length === 0) {
          e.preventDefault?.();
          try {
            drawer?.focus?.();
          } catch {}
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (!active || active === first || active === drawer || !focusables.includes(active)) {
            e.preventDefault?.();
            try {
              last.focus?.();
            } catch {}
          }
        } else if (!active || active === last || active === drawer || !focusables.includes(active)) {
          e.preventDefault?.();
          try {
            first.focus?.();
          } catch {}
        }
      }
      return;
    }
    if (!pricingState.open) return;
    if (e.key === 'Escape') {
      closePricingDrawer();
      return;
    }
    if (e.key === 'Tab') {
      const drawer = document.getElementById('qh-pricing-drawer');
      const focusables = getPricingDrawerFocusables(drawer);
      if (focusables.length === 0) {
        e.preventDefault?.();
        try {
          drawer?.focus?.();
        } catch {}
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (!active || active === first || active === drawer || !focusables.includes(active)) {
          e.preventDefault?.();
          try {
            last.focus?.();
          } catch {}
        }
      } else if (!active || active === last || active === drawer || !focusables.includes(active)) {
        e.preventDefault?.();
        try {
          first.focus?.();
        } catch {}
      }
    }
  });

  // Tab 1 (Diag) interactions
  document.getElementById('qh-diag-refresh')?.addEventListener('click', (e) => {
    void loadDiag({ force: Boolean(e.shiftKey) });
    void loadPricing();
  });

  document.querySelector('[data-panel="quota:diag-native"]')?.addEventListener('click', async (e) => {
    const pinRow = e.target?.closest?.('[data-pin-key]');
    if (pinRow) {
      const key = pinRow.dataset.pinKey;
      const since = Number(pinRow.dataset.pinSince) || 0;
      const pool = pinRow.dataset.pinPool || 'all';
      const lbl = pinRow.dataset.pinLbl || '';
      if (diagState.pinnedWindowKey === key) {
        diagState.pinnedWindowKey = '';
        diagState.pinnedWindowLabel = '';
        diagState.pinnedPool = 'all';
        diagState.sinceSec = 0;
      } else {
        diagState.pinnedWindowKey = key;
        diagState.pinnedWindowLabel = lbl;
        diagState.pinnedPool = pool;
        diagState.sinceSec = since;
      }
      diagState.page = 1;
      void loadDiag();
      return;
    }

    if (e.target?.closest?.('#qh-diag-clear-pin')) {
      diagState.pinnedWindowKey = '';
      diagState.pinnedWindowLabel = '';
      diagState.pinnedPool = 'all';
      diagState.sinceSec = 0;
      diagState.page = 1;
      void loadDiag();
      return;
    }

    const rangeBtn = e.target?.closest?.('[data-drange]');
    if (rangeBtn) {
      diagState.rangePreset = rangeBtn.dataset.drange || '1h';
      diagState.sinceSec = 0;
      diagState.pinnedWindowKey = '';
      diagState.pinnedWindowLabel = '';
      diagState.pinnedPool = 'all';
      diagState.page = 1;
      void loadDiag();
      return;
    }

    const kpiBtn = e.target?.closest?.('[data-kpi-status]');
    if (kpiBtn) {
      const next = kpiBtn.dataset.kpiStatus || 'all';
      diagState.status = diagState.status === next && next !== 'all' ? 'all' : next;
      diagState.page = 1;
      void loadDiag();
      return;
    }

    const stBtn = e.target?.closest?.('[data-dst]');
    if (stBtn) {
      diagState.status = stBtn.dataset.dst || 'all';
      diagState.page = 1;
      void loadDiag();
      return;
    }

    if (e.target?.closest?.('#qh-diag-reset-all') || e.target?.closest?.('#qh-diag-empty-reset')) {
      resetDiagFilters();
      return;
    }

    const copyReqBtn = e.target?.closest?.('[data-copy-req]');
    if (copyReqBtn) {
      e.stopPropagation();
      const ok = await copyTextSafe(copyReqBtn.dataset.copyReq || '');
      if (ok) {
        diagState.reqCopiedKey = copyReqBtn.dataset.copyKey || '';
        renderDiagPanel();
      }
      return;
    }

    const rowEl = e.target?.closest?.('[data-diag-row]');
    if (rowEl) {
      const k = rowEl.dataset.diagRow || '';
      diagState.expandedRowKey = diagState.expandedRowKey === k ? '' : k;
      renderDiagPanel();
      return;
    }

    const pageBtn = e.target?.closest?.('[data-diag-page]');
    if (pageBtn && !pageBtn.disabled) {
      diagState.page = Math.max(1, Number(pageBtn.dataset.diagPage) || 1);
      void loadDiag();
    }
  });

  document.getElementById('qh-diag-search')?.addEventListener('input', (e) => {
    diagState.search = e.target.value || '';
    const clearEl = document.getElementById('qh-diag-search-clear');
    if (clearEl) clearEl.hidden = !diagState.search;
    clearTimeout(diagState.searchTimer);
    diagState.searchTimer = setTimeout(() => {
      diagState.page = 1;
      void loadDiag();
    }, 150);
  });
  document.getElementById('qh-diag-search-clear')?.addEventListener('click', () => {
    diagState.search = '';
    diagState.page = 1;
    void loadDiag();
  });
  document.getElementById('qh-diag-platform-sel')?.addEventListener('change', (e) => {
    diagState.platform = e.target.value || 'all';
    diagState.page = 1;
    void loadDiag();
  });
  document.getElementById('qh-diag-project-sel')?.addEventListener('change', (e) => {
    diagState.project = e.target.value || 'all';
    diagState.page = 1;
    void loadDiag();
  });
  document.getElementById('qh-diag-model-sel')?.addEventListener('change', (e) => {
    diagState.model = e.target.value || 'all';
    diagState.page = 1;
    void loadDiag();
  });
  document.getElementById('qh-diag-sort-sel')?.addEventListener('change', (e) => {
    diagState.sortBy = e.target.value || 'time_desc';
    diagState.page = 1;
    void loadDiag();
  });
  document.getElementById('qh-diag-foot-zone')?.addEventListener('change', (e) => {
    if (e.target?.id === 'qh-diag-pagesize') {
      const n = Number(e.target.value) || 20;
      diagState.pageSize = n;
      try {
        window.localStorage.setItem(PAGESIZE_STORAGE_KEY, String(n));
      } catch {}
      diagState.page = 1;
      void loadDiag();
    }
  });

  document.getElementById('qh-diag-copy-report')?.addEventListener('click', async (e) => {
    const data = diagState.dataByScope[diagActiveScope()];
    if (!data) return;
    const s = data.summary || {};
    const hit = s.avgCacheRate !== null && s.avgCacheRate !== undefined ? `${(s.avgCacheRate * 100).toFixed(1)}%` : '--';
    const scopeLabel = diagActiveScope() === 'all' ? '三端总览' : platformDisplayName(diagActiveScope());
    const lines = [
      `## 额度与请求诊断报告（${scopeLabel}）`,
      `- 范围：${diagState.pinnedWindowLabel || diagState.rangePreset}`,
      `- 调用汇总：${s.totalCalls || 0} 次（压缩 ${s.compactionCalls || 0} 次，掉缓存 ${s.cacheDropCalls || 0} 次）`,
      `- 估算费用：${diagFmtCost(s.totalCostUsd, { mode: 'exact' })} ｜ 掉缓存多花：${diagFmtCost(s.cacheDropWasteUsd, { mode: 'exact' })} ｜ 缓存命中率：${hit}`,
    ];
    if (await copyTextSafe(lines.join('\n'))) {
      e.target.textContent = '已复制';
      setTimeout(() => {
        e.target.textContent = '复制报告';
      }, 1500);
    }
  });

  document.getElementById('qh-diag-copy-json')?.addEventListener('click', async (e) => {
    const data = diagState.dataByScope[diagActiveScope()];
    if (!data) return;
    const out = JSON.stringify(
      {
        scope: data.scope,
        rangePreset: data.rangePreset,
        currency: diagState.currency,
        fxRate: diagState.fxRate,
        summary: data.summary,
        quotaCards: data.quotaCards,
      },
      null,
      2,
    );
    if (await copyTextSafe(out)) {
      e.target.textContent = '已复制';
      setTimeout(() => {
        e.target.textContent = 'JSON';
      }, 1500);
    }
  });

  // Tab 2 (Token Analytics) interactions
  document.getElementById('qh-ta-refresh')?.addEventListener('click', (e) => {
    void loadTokens({ force: Boolean(e.shiftKey) });
  });

  // On-demand realtime quota zone: only manual clicks ever hit /api/quota.
  document.getElementById('qh-ta-quota-toggle')?.addEventListener('click', () => {
    if (taState.quotaOpen) {
      taState.quotaOpen = false;
      taRenderQuotaZone();
      return;
    }
    taState.quotaOpen = true;
    setTaQuotaDismissed(false);
    if (!taState.quotaData) void loadTaQuota({ force: false });
    else taRenderQuotaZone();
  });
  document.getElementById('qh-ta-quota-section')?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-ta-quota-action]');
    if (btn) {
      const action = btn.dataset.taQuotaAction;
      if (action === 'query') {
        taState.quotaOpen = true;
        setTaQuotaDismissed(false);
        if (!taState.quotaData) void loadTaQuota({ force: false });
        else taRenderQuotaZone();
      } else if (action === 'expand') {
        taState.quotaOpen = true;
        setTaQuotaDismissed(false);
        taRenderQuotaZone();
      } else if (action === 'refresh') {
        taState.quotaOpen = true;
        setTaQuotaDismissed(false);
        void loadTaQuota({ force: true });
      } else if (action === 'collapse') {
        taState.quotaOpen = false;
        taRenderQuotaZone();
      } else if (action === 'dismiss') {
        taState.quotaOpen = false;
        setTaQuotaDismissed(true);
        taRenderQuotaZone();
      }
      return;
    }
    const poolCard = e.target?.closest?.('[data-ta-quota-pool]');
    if (poolCard) {
      const poolKey = poolCard.dataset.taQuotaPool || '';
      if (!poolKey) return;
      taState.pool = taState.pool === poolKey ? '' : poolKey;
      taRenderQuotaZone();
      const scope = taActiveScope();
      if (!taState.dataByScope[scope] || taState.filterKeyByScope[scope] !== taFilterKey(scope)) {
        void loadTokens();
      } else {
        renderTokensPanel();
      }
    }
  });

  document.querySelector('[data-panel="tokens:native"]')?.addEventListener('click', (e) => {
    const rBtn = e.target?.closest?.('[data-tarange]');
    if (rBtn) {
      taState.range = rBtn.dataset.tarange || '30d';
      taState.dates.clear();
      void loadTokens();
      return;
    }
    const mBtn = e.target?.closest?.('[data-tametric]');
    if (mBtn) {
      taState.metric = mBtn.dataset.tametric || 'weighted';
      renderTokensPanel();
      return;
    }
    const tBtn = e.target?.closest?.('[data-tatier]');
    if (tBtn) {
      taState.tier = tBtn.dataset.tatier || 'all';
      void loadTokens();
      return;
    }
    const dBtn = e.target?.closest?.('[data-dmode]');
    if (dBtn) {
      taState.dailyMode = dBtn.dataset.dmode === 'bars' ? 'bars' : 'heatmap';
      renderTokensPanel();
      return;
    }
    const tabBtn = e.target?.closest?.('[data-tatab]');
    if (tabBtn) {
      taState.tab = tabBtn.dataset.tatab || 'models';
      taState.searchQuery = '';
      renderTokensPanel();
      return;
    }
    const mgBtn = e.target?.closest?.('[data-mgroup]');
    if (mgBtn) {
      taState.modelGroup = mgBtn.dataset.mgroup === 'pools' ? 'pools' : 'models';
      renderTokensPanel();
      return;
    }
    const hmCell = e.target?.closest?.('[data-hm-date]');
    if (hmCell) {
      const dk = hmCell.dataset.hmDate;
      if (dk) {
        if (taState.dates.has(dk)) taState.dates.delete(dk);
        else taState.dates.add(dk);
        void loadTokens();
      }
      return;
    }
    const clearBtn = e.target?.closest?.('[data-ta-clear]');
    if (clearBtn) {
      const kind = clearBtn.dataset.taClear;
      if (kind === 'date' || kind === 'all') taState.dates.clear();
      if (kind === 'pool' || kind === 'all') taState.pool = '';
      if (kind === 'model' || kind === 'all') {
        taState.model = '';
        taState.modelPlatform = '';
        taState.modelTier = '';
      }
      if (kind === 'project' || kind === 'all') {
        taState.project = '';
        taState.projectName = '';
      }
      void loadTokens();
      return;
    }
    const poolBtn = e.target?.closest?.('[data-filter-pool]');
    if (poolBtn) {
      const p = poolBtn.dataset.filterPool || '';
      taState.pool = taState.pool === p ? '' : p;
      void loadTokens();
      return;
    }
    const modelBtn = e.target?.closest?.('[data-filter-model]');
    if (modelBtn) {
      const m = modelBtn.dataset.filterModel || '';
      const mp = modelBtn.dataset.modelPlatform || '';
      const mt = modelBtn.dataset.modelTier || '';
      const isSame = taState.model === m && taState.modelPlatform === mp && taState.modelTier === mt;
      if (isSame) {
        taState.model = '';
        taState.modelPlatform = '';
        taState.modelTier = '';
      } else {
        taState.model = m;
        taState.modelPlatform = mp;
        taState.modelTier = mt;
      }
      void loadTokens();
      return;
    }
    const projBtn = e.target?.closest?.('[data-filter-project]');
    if (projBtn) {
      const pk = projBtn.dataset.filterProject || '';
      if (taState.project === pk) {
        taState.project = '';
        taState.projectName = '';
      } else {
        taState.project = pk;
        taState.projectName = projBtn.dataset.projectName || pk;
      }
      void loadTokens();
      return;
    }
    const subBtn = e.target?.closest?.('[data-toggle-conv]');
    if (subBtn) {
      const cid = subBtn.dataset.toggleConv || '';
      if (taState.expandedConvs.has(cid)) taState.expandedConvs.delete(cid);
      else taState.expandedConvs.add(cid);
      renderTokensPanel();
    }
  });

  document.getElementById('qh-ta-tab-toolbar')?.addEventListener('input', (e) => {
    if (e.target?.id === 'qh-ta-search-input') {
      taState.searchQuery = e.target.value || '';
      clearTimeout(taState.searchTimer);
      taState.searchTimer = setTimeout(() => {
        taRenderBreakdown(taState.dataByScope[taActiveScope()]?.view || null);
      }, 80);
    }
  });
  document.getElementById('qh-ta-tab-toolbar')?.addEventListener('click', (e) => {
    if (e.target?.id === 'qh-ta-search-clear') {
      taState.searchQuery = '';
      taRenderBreakdown(taState.dataByScope[taActiveScope()]?.view || null);
    }
  });
  document.getElementById('qh-ta-tab-toolbar')?.addEventListener('change', (e) => {
    if (e.target?.id === 'qh-ta-sort-select') {
      if (taState.tab === 'projects') taState.projectSort = e.target.value;
      else taState.convSort = e.target.value;
      taRenderBreakdown(taState.dataByScope[taActiveScope()]?.view || null);
    }
  });

  // Tab 3 (Reset Monitor) interactions
  document.getElementById('qh-rm-refresh')?.addEventListener('click', () => {
    void loadResetMonitor({ force: true });
  });
  document.getElementById('qh-rm-manage-btn')?.addEventListener('click', () => openRmDrawer());
  document.getElementById('qh-rm-quick-add')?.addEventListener('click', () => openRmDrawer({ focusForm: true }));
  document.getElementById('qh-rm-quick-use')?.addEventListener('click', async () => {
    const active = sortedActiveCards(rmState.cards, Date.now());
    if (!active[0]) return;
    const res = await apiFetch('/api/reset-cards', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: active[0].id, status: 'used' }),
    });
    const out = await readApiResponse(res);
    if (out.ok && Array.isArray(out.json?.cards)) {
      rmState.cardsSeq += 1;
      rmState.cards = out.json.cards;
      renderRmPanel();
    }
  });
  document.getElementById('qh-rm-drawer-close')?.addEventListener('click', closeRmDrawer);
  document.getElementById('qh-rm-drawer-backdrop')?.addEventListener('click', closeRmDrawer);
  document.getElementById('qh-rm-card-form')?.addEventListener('submit', saveCardForm);
  document.getElementById('qh-rm-form-cancel')?.addEventListener('click', () => {
    rmState.editingCardId = null;
    document.getElementById('qh-rm-card-form')?.reset();
    document.getElementById('qh-rm-form-cancel').hidden = true;
    document.getElementById('qh-rm-form-title').textContent = '新增个人重置卡';
  });
  document.getElementById('qh-rm-show-inactive')?.addEventListener('change', (e) => {
    rmState.showInactiveCards = Boolean(e.target.checked);
    renderRmDrawerList();
  });
  document.getElementById('qh-rm-drawer-list')?.addEventListener('click', async (e) => {
    const useBtn = e.target?.closest?.('[data-card-use]');
    if (useBtn) {
      const res = await apiFetch('/api/reset-cards', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: useBtn.dataset.cardUse, status: 'used' }),
      });
      const out = await readApiResponse(res);
      if (out.ok && out.json?.cards) {
        rmState.cardsSeq += 1;
        rmState.cards = out.json.cards;
        renderRmDrawerList();
        renderRmHandbar(rmState.dataByPlatform[rmActivePlatform()], rmActivePlatform());
      }
      return;
    }
    const restoreBtn = e.target?.closest?.('[data-card-restore]');
    if (restoreBtn) {
      const res = await apiFetch('/api/reset-cards', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: restoreBtn.dataset.cardRestore, status: 'active' }),
      });
      const out = await readApiResponse(res);
      if (out.ok && out.json?.cards) {
        rmState.cardsSeq += 1;
        rmState.cards = out.json.cards;
        renderRmDrawerList();
        renderRmHandbar(rmState.dataByPlatform[rmActivePlatform()], rmActivePlatform());
      }
      return;
    }
    const editBtn = e.target?.closest?.('[data-card-edit]');
    if (editBtn) {
      const card = (rmState.cards || []).find((c) => c.id === editBtn.dataset.cardEdit);
      if (!card) return;
      rmState.editingCardId = card.id;
      document.getElementById('qh-rm-card-label').value = card.label || '';
      document.getElementById('qh-rm-card-type').value = card.type || 'full_reset';
      document.getElementById('qh-rm-card-expires').value = toLocalDatetimeInputValue(card.expiresAt);
      document.getElementById('qh-rm-card-note').value = card.note || '';
      document.getElementById('qh-rm-form-title').textContent = '编辑个人重置卡';
      document.getElementById('qh-rm-form-cancel').hidden = false;
      return;
    }
    const delBtn = e.target?.closest?.('[data-card-delete]');
    if (delBtn) {
      const res = await apiFetch('/api/reset-cards/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: delBtn.dataset.cardDelete }),
      });
      const out = await readApiResponse(res);
      if (out.ok && out.json?.cards) {
        rmState.cardsSeq += 1;
        rmState.cards = out.json.cards;
        renderRmDrawerList();
        renderRmHandbar(rmState.dataByPlatform[rmActivePlatform()], rmActivePlatform());
      }
    }
  });

  document.querySelector('[data-panel="reset:main"]')?.addEventListener('click', async (e) => {
    const platform = rmActivePlatform();
    const data = rmState.dataByPlatform[platform];
    const actBtn = e.target?.closest?.('[data-rm-action]');
    if (actBtn && data?.calendar) {
      const act = actBtn.dataset.rmAction;
      if (act === 'prev-month') {
        void loadResetMonitor({ month: data.calendar.prevMonthKey });
      } else if (act === 'next-month') {
        void loadResetMonitor({ month: data.calendar.nextMonthKey });
      } else if (act === 'jump-latest' && data.calendar.latestEventDateKey) {
        if (data.calendar.latestEventMonth && data.calendar.latestEventMonth !== data.calendar.monthKey) {
          rmState.pendingSelectedDateByPlatform[platform] = data.calendar.latestEventDateKey;
          rmState.selectedDateByPlatform[platform] = data.calendar.latestEventDateKey;
          void loadResetMonitor({ month: data.calendar.latestEventMonth });
        } else {
          rmState.pendingSelectedDateByPlatform[platform] = null;
          rmState.selectedDateByPlatform[platform] = data.calendar.latestEventDateKey;
          renderRmPanel();
        }
      }
      return;
    }

    const dayBtn = e.target?.closest?.('[data-rm-date]');
    if (dayBtn) {
      rmState.selectedDateByPlatform[platform] = dayBtn.dataset.rmDate || null;
      renderRmCalendarAndDetail(data, platform);
      return;
    }

    if (e.target?.id === 'qh-rm-toggle-dismissed') {
      rmState.showDismissed = !rmState.showDismissed;
      renderRmCalendarAndDetail(data, platform);
      return;
    }

    const dismissBtn = e.target?.closest?.('[data-rm-dismiss]');
    if (dismissBtn) {
      await apiFetch('/api/reset-monitor/local-events', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: dismissBtn.dataset.rmDismiss, dismissed: true }),
      });
      void loadResetMonitor();
      return;
    }

    const restoreBtn = e.target?.closest?.('[data-rm-restore]');
    if (restoreBtn) {
      await apiFetch('/api/reset-monitor/local-events', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: restoreBtn.dataset.rmRestore, dismissed: false }),
      });
      void loadResetMonitor();
    }
  });

  /* ------------------------------------------------------------------ */
  /* Unified cursor tooltip (#qh-cursor-tip)                             */
  /* ------------------------------------------------------------------ */

  const cursorTipState = { activeEl: null };

  const TA_METRIC_TIPS = {
    weighted: {
      formula: '新输入 × 1 + 缓存读取 × 0.1 + 输出(含思考) × 6',
      desc: '综合折算缓存省钱（0.1 倍）与生成昂贵（6 倍），最贴近真实额度压力。',
    },
    total: {
      formula: '总 Token = 新输入 + 缓存读取 + 缓存写入 + 输出',
      desc: '包含全部输入与输出 Token，不做折扣。',
    },
    billable: {
      formula: '净增消耗 = 总 Token − 缓存读取 − 缓存写入',
      desc: '剔除缓存读取与缓存写入，只统计真正新增的输入与计费输出。',
    },
    calls: {
      formula: '调用次数 = 统计窗口内全部模型请求次数',
      desc: '按请求条数计数，不受单次 Token 数量影响。',
    },
  };

  function qhTipShell(opts = {}) {
    const titleText = opts.title ? String(opts.title) : '';
    const formulaText = opts.formula ? String(opts.formula) : '';
    const descText = opts.desc ? String(opts.desc) : '';
    const rows = Array.isArray(opts.rows) ? opts.rows : [];
    return (
      (titleText ? `<div class="qh-tt-title">${escapeHtml(titleText)}</div>` : '') +
      (formulaText ? `<div class="qh-tt-formula">${escapeHtml(formulaText)}</div>` : '') +
      (descText ? `<div class="qh-tt-desc">${escapeHtml(descText)}</div>` : '') +
      rows
        .map(
          ([k, v]) =>
            `<div class="qh-tt-row"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`,
        )
        .join('')
    );
  }

  function buildMetricTipHtml(metricKey) {
    const key = Object.prototype.hasOwnProperty.call(METRIC_META, metricKey) ? metricKey : 'weighted';
    const meta = METRIC_META[key];
    const tips = TA_METRIC_TIPS[key];
    return qhTipShell({
      title: meta.kpiTitle,
      formula: tips.formula,
      desc: tips.desc,
    });
  }

  function buildCacheHitTipHtml() {
    return qhTipShell({
      title: '平均缓存命中率',
      formula: '缓存读取 ÷（新输入 + 缓存读取 + 缓存写入）',
      desc: '缓存读取命中可显著降低等效成本；新输入按全价计费。',
    });
  }

  function buildTaModelTipHtml(elOrModelName) {
    const isEl = elOrModelName && typeof elOrModelName === 'object';
    const ds = isEl ? elOrModelName.dataset || {} : {};
    const name = String(isEl ? ds.filterModel || '' : elOrModelName || '').trim();
    const plat = String(ds.modelPlatform || '').trim();
    const tier = String(ds.modelTier || '').trim();
    const view = taState.dataByScope[taActiveScope()]?.view || null;
    const models = view?.models || [];
    const row =
      models.find(
        (m) =>
          String(m?.model || '') === name &&
          (!plat || String(m?.platform || '') === plat) &&
          (!tier || String(m?.tier || '') === tier),
      ) ||
      models.find((m) => String(m?.model || '') === name) ||
      null;
    const rs = row?.rateSummary || null;
    const rate = rs ? buildRateSummaryTag(rs) : '';
    const sourceDesc =
      rs?.source === 'override'
        ? '自定义覆盖单价（每 1M Token · USD）'
        : rs?.approx
          ? '估算 API 单价（每 1M Token · USD）'
          : '官方 API 单价（每 1M Token · USD）';
    const rows = [];
    if (rs?.longContextThreshold && rs?.longContextRate) {
      const lc = rs.longContextRate;
      rows.push([
        `${fmtLongContextThresholdK(rs.longContextThreshold)} 阶梯`,
        `入 ${fmtUnitPrice(lc.in, 'USD', 1)} / 缓 ${fmtUnitPrice(lc.cache, 'USD', 1)} / 出 ${fmtUnitPrice(lc.out, 'USD', 1)}`,
      ]);
    }
    if (row) {
      rows.push(['新输入', fmtTok(row.input)]);
      rows.push(['缓存读取', fmtTok(row.cacheRead)]);
      if (Number(row.cacheWrite) > 0) rows.push(['缓存写入', fmtTok(row.cacheWrite)]);
      rows.push(['输出', fmtTok(taRowOutput(row))]);
    } else {
      rows.push(['新输入', '--'], ['缓存读取', '--'], ['输出', '--']);
    }
    const poolLabel = row
      ? row.pool
        ? formalizePlatformPoolTitle(row.pool)
        : row.label
          ? formalizePlatformPoolTitle(row.label)
          : row.tier
            ? platformDisplayName(row.tier)
            : ''
      : '';
    const title = poolLabel && name ? `${name} · ${poolLabel}` : name || '模型';
    return qhTipShell({
      title,
      formula: rate || '暂无官方 API 单价',
      desc: sourceDesc,
      rows,
    });
  }

  function buildTaPoolTipHtml(poolKey) {
    const key = String(poolKey || '').trim();
    const view = taState.dataByScope[taActiveScope()]?.view || null;
    const row = (view?.pools || []).find((p) => String(p?.pool || '') === key) || null;
    const title = formalizePlatformPoolTitle(key) || '配额池';
    if (!row) return qhTipShell({ title, desc: '点击可联动筛选该配额池' });
    const hit = taCacheRate(row);
    const rows = [
      ['新输入', fmtTok(row.input)],
      ['缓存读取', fmtTok(row.cacheRead)],
      ...(Number(row.cacheWrite) > 0 ? [['缓存写入', fmtTok(row.cacheWrite)]] : []),
      ['输出', fmtTok(taRowOutput(row))],
      ['缓存命中', hit !== null ? fmtPct(hit) : '--'],
    ];
    return qhTipShell({
      title,
      formula: `${taFmtMetric(taMetricVal(row))} · ≈${fmtMoney(row.costUsd)}`,
      desc: `${Number(row.calls || 0).toLocaleString()} 次调用 · 点击可联动筛选`,
      rows,
    });
  }

  function buildTaProjectTipHtml(projKey, projName) {
    const key = String(projKey || '').trim();
    const view = taState.dataByScope[taActiveScope()]?.view || null;
    const row = (view?.projects || []).find((p) => String(p?.key || p?.projectKey || p?.name || '') === key) || null;
    const title = String(projName || row?.name || row?.projectName || key || '项目');
    if (!row) return qhTipShell({ title, desc: '点击可联动筛选该项目' });
    const hit = taCacheRate(row);
    const rows = [
      ['新输入', fmtTok(row.input)],
      ['缓存读取', fmtTok(row.cacheRead)],
      ...(Number(row.cacheWrite) > 0 ? [['缓存写入', fmtTok(row.cacheWrite)]] : []),
      ['输出', fmtTok(taRowOutput(row))],
      ['缓存命中', hit !== null ? fmtPct(hit) : '--'],
    ];
    return qhTipShell({
      title,
      formula: `${taFmtMetric(taMetricVal(row))} · ≈${fmtMoney(row.costUsd)}`,
      desc: `${Number(row.conversations || 0)} 会话 · ${Number(row.calls || 0).toLocaleString()} 次调用 · 点击可联动筛选`,
      rows,
    });
  }

  function buildDayTipHtml(date) {
    const dk = String(date || '');
    const view = taState.dataByScope[taActiveScope()]?.view || null;
    const day = (view?.daily || []).find((d) => String(d?.date || '') === dk) || null;
    if (!day) {
      return qhTipShell({ title: dk || '当日明细', desc: '暂无当日明细' });
    }
    const hit = taCacheRate(day);
    return qhTipShell({
      title: dk,
      formula: `${taFmtMetric(taMetricVal(day))} · 调用 ${Number(day.calls || 0).toLocaleString()} 次`,
      desc: day.topProject ? `主要项目：${day.topProject}` : '',
      rows: [
        ['参考估价', `≈${fmtMoney(day.costUsd)}`],
        ['缓存命中', hit !== null ? fmtPct(hit) : '--'],
      ],
    });
  }

  function buildCursorTipHtml(el) {
    if (!el) return '';
    const ds = el.dataset || {};
    if (el.id === 'qh-drift-badge' && driftState.data) return buildDriftBadgeTipHtml();
    if (el.id === 'qh-drift-accept') return buildDriftAcceptTipHtml();
    const kind = ds.tipKind || '';
    if (kind === 'metric') return buildMetricTipHtml(ds.metric || taState.metric);
    if (kind === 'cache-hit') return buildCacheHitTipHtml();
    if (kind === 'ta-model') return buildTaModelTipHtml(el);
    if (kind === 'ta-pool') return buildTaPoolTipHtml(ds.filterPool || '');
    if (kind === 'ta-project') return buildTaProjectTipHtml(ds.filterProject || '', ds.projectName || '');
    if (kind === 'diag-cost') {
      return qhTipShell({
        title: '本次调用费用',
        formula: ds.tipPayload || '按公开 API 单价估算（无细分单价元数据）',
        desc: '单价随币种切换；展开该行可查看完整费用拆解。',
      });
    }
    if (ds.qhTip) {
      return qhTipShell({ desc: ds.qhTip });
    }
    if (ds.tametric) return buildMetricTipHtml(ds.tametric);
    if (ds.hmDate) return buildDayTipHtml(ds.hmDate);
    if (ds.filterModel) return buildTaModelTipHtml(el);
    if (ds.filterPool) return buildTaPoolTipHtml(ds.filterPool);
    if (ds.filterProject) return buildTaProjectTipHtml(ds.filterProject, ds.projectName || '');
    return '';
  }

  function findTipTarget(target) {
    if (!target || typeof target.closest !== 'function') return null;
    try {
      return target.closest('[data-tip-kind],[data-qh-tip],[data-tametric],[data-hm-date],[data-filter-model],[data-filter-pool],[data-filter-project]');
    } catch {
      return null;
    }
  }

  function isPeerSinglePlatformView(el) {
    if (pricingState.open) return false;
    if (driftState.open) return false;
    if (el && typeof el.closest === 'function' && (el.closest('#qh-pricing-drawer') || el.closest('#qh-drift-drawer'))) return false;
    return navState.primaryTab === 'tokens' && (taActiveScope() === 'gpt' || taActiveScope() === 'opc');
  }

  function placeCursorTip(x, y, { mode, targetEl } = {}) {
    const tip = document.getElementById('qh-cursor-tip');
    if (!tip) return;
    const cx = Number.isFinite(Number(x)) ? Number(x) : 0;
    const cy = Number.isFinite(Number(y)) ? Number(y) : 0;
    const vw = Number(window.innerWidth) || 1024;
    const vh = Number(window.innerHeight) || 768;
    const peer = mode === 'peer' || (mode !== 'enhanced' && isPeerSinglePlatformView(targetEl || cursorTipState.activeEl));
    if (!peer) {
      // Reset position to top-left before reading intrinsic width so prior right-edge placement cannot squish width.
      tip.style.left = '0px';
      tip.style.top = '0px';
    }
    const w = Number(tip.offsetWidth) || 240;
    const h = Number(tip.offsetHeight) || 80;
    if (peer) {
      // 1:1 upstream chuanban-token-analytics single-platform positioning.
      const left = Math.max(8, Math.min(vw - w - 8, cx + 12));
      const top = cy - h - 12 >= 8 ? cy - h - 12 : Math.min(vh - h - 8, cy + 14);
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
      return;
    }
    // Enhanced views (三端总览 / quota diag / pricing drawer / reset monitor): flip cleanly at viewport edges.
    const left = cx + 12 + w > vw - 8 ? Math.max(8, cx - w - 12) : Math.max(8, Math.min(vw - w - 8, cx + 12));
    const top = cy + 14 + h > vh - 8 ? Math.max(8, cy - h - 12) : Math.min(vh - h - 8, cy + 14);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function showCursorTip(el, x, y, options) {
    const tip = document.getElementById('qh-cursor-tip');
    if (!tip || !el) return;
    const html = buildCursorTipHtml(el);
    if (!html) return;
    tip.innerHTML = html;
    tip.hidden = false;
    cursorTipState.activeEl = el;
    placeCursorTip(x, y, { ...(options || {}), targetEl: el });
  }

  function hideCursorTip() {
    const tip = document.getElementById('qh-cursor-tip');
    cursorTipState.activeEl = null;
    if (!tip) return;
    tip.hidden = true;
    tip.innerHTML = '';
  }

  document.addEventListener('mouseover', (event) => {
    const el = findTipTarget(event?.target);
    if (!el) return;
    showCursorTip(el, event?.clientX, event?.clientY, { mode: 'auto' });
  });

  document.addEventListener('mousemove', (event) => {
    const el = cursorTipState.activeEl;
    if (!el) return;
    if (el.isConnected === false) {
      hideCursorTip();
      return;
    }
    const tip = document.getElementById('qh-cursor-tip');
    if (!tip || tip.hidden) return;
    placeCursorTip(event?.clientX, event?.clientY, { mode: 'auto', targetEl: el });
  });

  document.addEventListener('mouseout', (event) => {
    const el = cursorTipState.activeEl;
    if (!el) return;
    const target = findTipTarget(event?.target);
    if (target && target !== el) return;
    const related = event?.relatedTarget;
    if (related && typeof el.contains === 'function' && el.contains(related)) return;
    hideCursorTip();
  });

  document.addEventListener('focusin', (event) => {
    const el = findTipTarget(event?.target);
    if (!el) return;
    let x = 16;
    let y = 16;
    try {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect) {
        x = Number(rect.left) || 16;
        y = Number(rect.bottom ?? rect.top) || 16;
      }
    } catch {}
    showCursorTip(el, x, y, { mode: 'auto' });
  });

  document.addEventListener('focusout', () => {
    if (!cursorTipState.activeEl) return;
    hideCursorTip();
  });

  try {
    window.addEventListener('scroll', hideCursorTip, true);
    window.addEventListener('resize', hideCursorTip);
    window.addEventListener('blur', hideCursorTip);
  } catch {}

  /* ------------------------------------------------------------------ */
  /* Boot hooks                                                          */
  /* ------------------------------------------------------------------ */

  async function refreshResetCardsLive() {
    if (activePanelKey() !== 'reset:main') return;
    const seq = ++rmState.cardsSeq;
    try {
      const res = await apiFetch('/api/reset-cards');
      const out = await readApiResponse(res);
      if (seq !== rmState.cardsSeq) return;
      if (out.ok && Array.isArray(out.json?.cards)) {
        rmState.cards = out.json.cards;
        renderRmHandbar(rmState.dataByPlatform[rmActivePlatform()], rmActivePlatform());
        renderRmDrawerList();
      }
    } catch {}
  }

  setInterval(() => {
    if (activePanelKey() === 'reset:main') {
      void refreshResetCardsLive();
    }
  }, 60_000);
  window.addEventListener('focus', () => {
    if (activePanelKey() === 'reset:main') {
      void refreshResetCardsLive();
    }
  });

  function resetHubScrollPositions() {
    try {
      window.scrollTo?.(0, 0);
    } catch {}
    const resetElScroll = (el) => {
      if (!el) return;
      if ('scrollTop' in el) el.scrollTop = 0;
      if ('scrollLeft' in el) el.scrollLeft = 0;
    };
    for (const id of ['qh-pricing-table-wrap', 'qh-pricing-drawer', 'qh-rm-drawer', 'qh-ta-heatmap-wrap', 'qh-drift-drawer', 'qh-drift-body']) {
      try {
        resetElScroll(document.getElementById(id));
      } catch {}
    }
    const selectors = [
      '.diag-table-wrap',
      '.ta-heatmap-scroll',
      '.ta-tabs',
      '.qh-rm-drawer',
      '.qh-pricing-drawer',
      '.qh-pricing-table-wrap',
      '.qh-drift-drawer',
      '.qh-drift-body',
      '.qh-panel',
    ];
    for (const sel of selectors) {
      try {
        for (const el of document.querySelectorAll(sel)) resetElScroll(el);
      } catch {}
    }
  }

  let hubWasHidden = document.visibilityState === 'hidden';
  let shellWasCollapsed = false;
  let hubResetInProgress = false;
  function resetHubToDefaultView() {
    if (hubResetInProgress) return;
    hubResetInProgress = true;
    // Clear both re-entry flags atomically so a follow-up macrotask signal from the same
    // hide -> show transition (e.g. ResizeObserver firing 16ms after visibilitychange)
    // does not trigger a duplicate reset.
    hubWasHidden = false;
    shellWasCollapsed = false;
    try {
      hideCursorTip();
      if (pricingState.open) closePricingDrawer({ restoreFocus: false });
      if (driftState.open) closeDriftDrawer({ restoreFocus: false });
      closeRmDrawer();
      navState.primaryTab = DEFAULT_PRIMARY_TAB;
      navState.subTabs = { ...DEFAULT_SUBTABS };
      for (const [target, embedState] of Object.entries(embedRuntime)) {
        if (embedState && embedState.status === 'ready') {
          embedState.needsSoftReset = true;
          embedState.needsRefresh = true;
          softResetEmbed(target);
        }
      }
      resetDiagViewState();
      resetTokensViewState();
      taState.quotaOpen = false;
      taRenderQuotaZone();
      resetResetMonitorViewState();
      resetHubScrollPositions();
      renderNav();
      void loadPricing();
      void loadUpstreamDrift();
    } finally {
      Promise.resolve().then(() => {
        hubResetInProgress = false;
      });
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hubWasHidden = true;
      return;
    }
    if (document.visibilityState !== 'visible') return;
    if (hubWasHidden) {
      resetHubToDefaultView();
      return;
    }
    void loadPricing();
    if (activePanelKey() === 'reset:main') {
      void refreshResetCardsLive();
    }
  });

  // Antigravity hides the sidebar/aux pane with display:none (no visibilitychange event),
  // so also treat a collapsed -> expanded shell as a real hide -> show re-entry.
  const shellEl = document.getElementById('qh-shell');
  if (shellEl && typeof ResizeObserver === 'function') {
    try {
      const shellObserver = new ResizeObserver((entries) => {
        for (const entry of entries || []) {
          const rect = entry?.contentRect || entry?.target?.getBoundingClientRect?.() || null;
          if (!rect) continue;
          const width = Number(rect.width) || 0;
          const height = Number(rect.height) || 0;
          if (width === 0 || height === 0) {
            shellWasCollapsed = true;
          } else if (shellWasCollapsed) {
            resetHubToDefaultView();
          }
        }
      });
      shellObserver.observe(shellEl);
    } catch {}
  }

  hydrateStaticBrandLogos();
  renderNav();
  void loadPricing();
  void loadUpstreamDrift();
})();
