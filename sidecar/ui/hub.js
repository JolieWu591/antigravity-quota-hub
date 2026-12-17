(() => {
  'use strict';

  const urlParams = new URLSearchParams(window.location.search);
  const sidecarToken = urlParams.get('token') || '';
  const isPane = window.location.pathname === '/pane';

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

  function collectHostThemeSnapshot() {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(rootEl) : null;
    const vars = {};
    for (const key of HOST_THEME_VAR_KEYS) {
      const inlineVal = rootEl.style?.getPropertyValue?.(key) || '';
      const val = String(inlineVal || cs?.getPropertyValue(key) || '').trim();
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
  const VALID_SUBTABS = {
    quota: new Set(['all', 'agy-diag', 'gpt', 'opc']),
    tokens: new Set(['all', 'agy-token', 'gpt', 'opc']),
    reset: new Set(['codex', 'antigravity']),
  };

  const initialTab = urlParams.get('tab');
  const initialSub = urlParams.get('sub');
  const navState = {
    primaryTab: VALID_TABS.has(initialTab) ? initialTab : 'quota',
    subTabs: {
      quota: initialTab === 'quota' && VALID_SUBTABS.quota.has(initialSub) ? initialSub : 'all',
      tokens: initialTab === 'tokens' && VALID_SUBTABS.tokens.has(initialSub) ? initialSub : 'all',
      reset: initialTab === 'reset' && VALID_SUBTABS.reset.has(initialSub) ? initialSub : 'codex',
    },
  };

  const PANEL_TO_EMBED = {
    'quota:agy-diag': 'diag',
    'tokens:agy-token': 'token',
  };

  const EMBED_META = {
    diag: { title: 'AGY 原版诊断', pluginName: 'chuanban-diag' },
    token: { title: 'AGY 原版统计', pluginName: 'chuanban-token-analytics' },
  };

  const embedRuntime = {
    diag: { status: 'idle', mountPromise: null, frame: null, watchdogTimer: null },
    token: { status: 'idle', mountPromise: null, frame: null, watchdogTimer: null },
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

  function clearEmbedWatchdog(target) {
    const embedState = embedRuntime[target];
    if (embedState?.watchdogTimer) {
      clearTimeout(embedState.watchdogTimer);
      embedState.watchdogTimer = null;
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

  async function ensureEmbedMounted(target, { force = false } = {}) {
    const embedState = embedRuntime[target];
    if (!embedState) return;
    if (!force && (embedState.status === 'ready' || embedState.status === 'loading')) return;
    if (!force && embedState.mountPromise) return embedState.mountPromise;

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
        frame.title = EMBED_META[target]?.title || target;
        frame.setAttribute('loading', 'eager');
        frame.src = buildEmbedUrl(target, { shell: false });
        embedState.frame = frame;

        frame.addEventListener('load', () => {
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
            embedState.status = 'unavailable';
            setEmbedBadge(target, '不可用', 'warn');
            return;
          }
          embedState.status = 'ready';
          setEmbedBadge(target, '已挂载', 'ok');
          if (stateEl) stateEl.hidden = true;
          stageEl.hidden = false;
          broadcastThemeToEmbeds();
        });

        frame.addEventListener('error', () => {
          handleEmbedCspFallback(target, 'iframe_load_error');
        });

        embedState.watchdogTimer = setTimeout(() => {
          if (embedState.status === 'loading') {
            handleEmbedCspFallback(target, 'frame_timeout');
          }
        }, 8000);

        stageEl.hidden = false;
        if (stateEl) stateEl.hidden = true;
        stageEl.appendChild(frame);
      } catch (err) {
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
    ignoredExpanded: false,
    reqCopiedKey: '',
    reportCopiedUntilMs: 0,
    jsonCopiedUntilMs: 0,
    loading: false,
    error: '',
    dataByScope: { all: null, gpt: null, opc: null },
    fetchSeq: 0,
    cardsSeq: 0,
    abortController: null,
    searchTimer: null,
  };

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
    const u = Math.max(0, Number(usd) || 0);
    const isCny = diagState.currency === 'CNY' && diagState.fxRate > 0;
    const val = isCny ? u * diagState.fxRate : u;
    const sym = isCny ? '¥' : '$';
    if (val <= 0) return `${sym}0.00`;
    if (val < 0.01) return `<${sym}0.01`;
    if (val < 10) return `${sym}${val.toFixed(2)}`;
    return `${sym}${val.toFixed(1)}`;
  }

  function fmtUnitPriceNow(usd) {
    return fmtUnitPrice(usd, diagState.currency, diagState.fxRate);
  }

  function shortDiagModelName(model) {
    let s = String(model || '').trim();
    if (!s) return '--';
    const orchMatch = s.match(/^Orchestrator\s*\((.+)\)$/i);
    if (orchMatch) return `Orch · ${orchMatch[1].trim()}`;
    s = s.replace(/^Gemini\s+4\s+/i, '').replace(/^Claude\s+/i, '');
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
      gpt: '额度与请求诊断 · GPT (Codex)',
      opc: '额度与请求诊断 · OPC (OpenCode)',
    };
    const subMap = {
      all: '聚合 AGY · GPT · OPC 配额预测、掉缓存检测与本地请求明细',
      gpt: '只读扫描 Codex 本地会话日志 · 5h/7d 配额预测与掉缓存诊断',
      opc: '直连 OpenCode Go 实时配额 + OPC · Zen 统计 + 本地 SQLite 请求诊断',
    };
    const titleEl = document.getElementById('qh-diag-title');
    if (titleEl) titleEl.textContent = titleMap[scope];
    const subEl = document.getElementById('qh-diag-sub');
    if (subEl) subEl.textContent = subMap[scope];

    syncCurrencyControls();
    syncDeepSeekPills();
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
      const headerTier = scope === 'all' ? '' : cards.find((c) => c.tierBadge)?.tierBadge || '';
      tierBadge.textContent = headerTier;
      tierBadge.hidden = !headerTier;
    }

    const fallbackSource =
      scope === 'gpt'
        ? { label: 'JSONL', tooltip: '实时配额来源：只读扫描 Codex 本地会话日志（JSONL）' }
        : scope === 'opc'
          ? { label: 'API+CLI', tooltip: '实时配额来源：OPC Go (Usage API) · OPC Zen (opencode CLI)' }
          : {
              label: 'CDP · JSONL · API+CLI',
              tooltip: '实时配额来源：AGY (CDP) · GPT (Codex JSONL) · OPC Go (Usage API) · OPC Zen (opencode CLI)',
            };
    const sourceBadge =
      data?.quotaSourceBadge && data.quotaSourceBadge.label ? data.quotaSourceBadge : fallbackSource;

    const headerHtml =
      `<div class="diag-sec-bar">` +
      `  <div class="diag-sec-left">` +
      `    <h3 class="diag-sec-title">实时模型池额度</h3>` +
      `    <span class="diag-badge diag-badge-tip" tabindex="0" data-tip="${escapeHtml(sourceBadge.tooltip || '')}" aria-label="${escapeHtml(sourceBadge.tooltip || sourceBadge.label)}">${escapeHtml(sourceBadge.label)}</span>` +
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
          scope === 'all' ? card.title : String(card.title || '').replace(/^(AGY|GPT|OPC)\s*·\s*/, '');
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
            `      <span class="diag-pool-dot" data-pool="OPC · Zen"></span>` +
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
            `    <div class="diag-zen-cell"><span>今日请求</span><strong>${z.dailyRequests ?? '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>7 天请求</span><strong>${z.weeklyRequests ?? '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>30 天请求</span><strong>${z.monthlyRequests ?? '--'}</strong></div>` +
            `    <div class="diag-zen-cell"><span>今日 Token</span><strong>${z.todayTokens !== null && z.todayTokens !== undefined ? fmtTok(z.todayTokens) : '--'}</strong></div>` +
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
              ? `role="button" tabindex="0" aria-pressed="${isPinned ? 'true' : 'false'}" data-pin-pool="${escapeHtml(b.poolKey)}" data-pin-since="${b.sinceSec}" data-pin-key="${escapeHtml(b.pinKey)}" data-pin-lbl="${escapeHtml(`${card.title} · ${b.label}`)}"`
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
          `      <span class="diag-pool-dot" data-pool="${escapeHtml(card.poolKey)}"></span>` +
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
          ['agy', 'AGY'],
          ['gpt', 'GPT'],
          ['opc', 'OPC'],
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

  function renderDiagIgnoredBar(data) {
    const bar = document.getElementById('qh-diag-ignored-bar');
    const toggle = document.getElementById('qh-diag-ignored-toggle');
    const list = document.getElementById('qh-diag-ignored-list');
    if (!bar || !toggle || !list) return;
    const records = Array.isArray(data?.ignoredRecords) ? data.ignoredRecords : [];
    if (records.length === 0) {
      bar.hidden = true;
      list.hidden = true;
      list.innerHTML = '';
      toggle.setAttribute('aria-expanded', 'false');
      return;
    }
    bar.hidden = false;
    const open = Boolean(diagState.ignoredExpanded);
    toggle.textContent = open
      ? `已忽略 ${records.length} 条记录 · 收起`
      : `已忽略 ${records.length} 条记录 · 管理/恢复`;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    list.hidden = !open;
    list.innerHTML = open
      ? records
          .map((rec) => {
            const id = String(rec?.id || '');
            const model = rec?.model ? String(rec.model) : '未知模型';
            const platform = rec?.platform ? String(rec.platform) : '未知来源';
            const note = rec?.note ? ` · ${escapeHtml(String(rec.note))}` : '';
            return (
              `<div class="diag-ignored-item">` +
              `  <div class="diag-ignored-item-main">` +
              `    <strong>${escapeHtml(model)}</strong>` +
              `    <span class="diag-ignored-meta qh-num">${escapeHtml(platform)} · ${escapeHtml(id)}${note}</span>` +
              `  </div>` +
              `  <button type="button" class="diag-mini-btn" data-restore-ignored="${escapeHtml(id)}">恢复</button>` +
              `</div>`
            );
          })
          .join('')
      : '';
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

    renderDiagIgnoredBar(data);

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
          const platBadge = scope === 'all' && it.platform
            ? `<span class="diag-src-tag">${escapeHtml(String(it.platform).toUpperCase())}</span>`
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
          let pricePills = '';
          if (it.pricingPeriod === 'off_peak') {
            const tip = [reasonText, it.holidayName].filter(Boolean).join(' · ') || 'DeepSeek 错峰时段 5 折';
            pricePills += `<span class="diag-price-pill diag-price-pill--offpeak" title="${escapeHtml(`错峰 5 折 · ${tip}`)}">错峰 5 折</span>`;
          } else if (it.pricingPeriod === 'peak') {
            pricePills += `<span class="diag-price-pill diag-price-pill--peak" title="${escapeHtml(reasonText || 'DeepSeek 高峰时段')}">高峰</span>`;
          }
          if (it.longContextApplied === true) {
            const lcLabel = it.longContextThreshold
              ? fmtLongContextThresholdK(it.longContextThreshold)
              : '>272k';
            pricePills += `<span class="diag-price-pill diag-price-pill--long" title="${escapeHtml(`本次请求触发长上下文阶梯价（${lcLabel}）`)}">${lcLabel}</span>`;
          }
          const costTitle = [rateLine, reasonText ? `时段：${reasonText}` : '', it.holidayName ? `节假日：${it.holidayName}` : '']
            .filter(Boolean)
            .join(' · ');
          const platLower = String(it.platform || '').toLowerCase();
          const canIgnore = Boolean(it.reqId) && platLower !== 'agy' && !platLower.startsWith('agy');
          const ignoreBtn = canIgnore
            ? `<button type="button" class="diag-ignore-btn" data-ignore-req="${escapeHtml(it.reqId)}" data-ignore-model="${escapeHtml(it.model || '')}" data-ignore-platform="${escapeHtml(it.platform || '')}" title="忽略这条误切模型或脏记录（可随时恢复）">忽略</button>`
            : '';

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
            `  <td class="qh-num diag-td-num diag-td-cost"><div class="diag-cost-main"><strong title="${escapeHtml(costTitle)}">${escapeHtml(diagFmtCost(it.costUsd, { mode: 'exact' }))}</strong>${ignoreBtn}</div></td>` +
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
    project: '',
    projectName: '',
    searchQuery: '',
    projectSort: 'metric',
    convSort: 'metric',
    expandedConvs: new Set(),
    hoveredDayDate: '',
    loading: false,
    error: '',
    dataByScope: { all: null, gpt: null, opc: null },
    filterKeyByScope: { all: '', gpt: '', opc: '' },
    fetchSeq: 0,
    cardsSeq: 0,
    abortController: null,
    searchTimer: null,
  };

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
      titleEl.textContent =
        scope === 'all'
          ? 'Token 统计 · 三端总览'
          : scope === 'gpt'
            ? 'Token 统计 · GPT (Codex)'
            : 'Token 统计 · OPC (OpenCode)';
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
    syncCurrencyControls();
    syncDeepSeekPills();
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
    if (taState.pool) chips.push({ kind: 'pool', label: `配额池：${taState.pool}` });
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
        <div class="ta-kpi-label"><span>${escapeHtml(METRIC_META[taState.metric].kpiTitle)}</span></div>
        <div class="ta-kpi-main-row">
          <div class="ta-kpi-value qh-num"><span>${escapeHtml(primaryStr)}</span>${taState.metric === 'calls' ? '<span class="ta-kpi-unit">次</span>' : ''}</div>
          <div class="ta-kpi-cost-pill"><span class="ta-kpi-cost-lbl">API 参考价</span><span class="qh-num">≈ ${escapeHtml(fmtMoney(kpi.costUsd))}</span></div>
        </div>
        <div class="ta-kpi-meta qh-num">新入 <strong>${fmtTok(kpi.inputTokens)}</strong> · 缓读 <strong>${fmtTok(kpi.cacheReadTokens)}</strong> · 输出 <strong>${fmtTok(kpi.outputTokens)}</strong></div>
      </div>
      <div class="ta-kpi-card">
        <div class="ta-kpi-label"><span>平均缓存命中率</span></div>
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
              return `<i class="${cls}" data-hm-date="${d.date}" title="${escapeHtml(`${d.date} · ${taFmtMetric(d.metricVal)} · ${d.calls} 次`)}" aria-pressed="${isSel}"></i>`;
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
            `<div class="${cls}" data-hm-date="${d.date}" title="${escapeHtml(`${d.date} · ${taFmtMetric(d.metricVal)} · ${d.calls} 次`)}">` +
            `  <div class="ta-day-bar-track"><div class="ta-day-bar-fill" style="height:${pct}%"></div></div>` +
            `  <span class="ta-day-bar-lbl qh-num">${String(d.dayOfMonth || d.date.slice(8)).padStart(2, '0')}</span>` +
            `</div>`
          );
        })
        .join('');
    }
  }

  function taRenderDayDetail() {
    const detailEl = document.getElementById('qh-ta-day-detail');
    if (!detailEl) return;
    const dk = taState.hoveredDayDate;
    if (!dk) {
      detailEl.textContent = '悬停或点击方格查看当日构成';
      return;
    }
    const view = taState.dataByScope[taActiveScope()]?.view;
    const day = (view?.daily || []).find((d) => d.date === dk);
    if (!day) {
      detailEl.textContent = '悬停或点击方格查看当日构成';
      return;
    }
    detailEl.textContent = `${day.date} · ${taFmtMetric(taMetricVal(day))} · 调用 ${day.calls || 0} 次 · ≈${fmtMoney(day.costUsd)}${day.topProject ? ` · ${day.topProject}` : ''}`;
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
        `<span class="ta-col-hint">点击行可联动筛选</span>`;

      const pools = [...(view.pools || [])].sort((a, b) => taMetricVal(b) - taMetricVal(a));
      const poolsHtml = pools.length
        ? `<div class="ta-pool-pills">${pools
            .map((p) => {
              const active = taState.pool === p.pool ? ' active' : '';
              return `<button type="button" class="ta-pool-pill${active}" data-filter-pool="${escapeHtml(p.pool)}"><span>${escapeHtml(p.pool)}</span><strong class="qh-num">${escapeHtml(taFmtMetric(taMetricVal(p)))}</strong><span class="ta-pool-cost qh-num">≈${escapeHtml(fmtMoney(p.costUsd))}</span></button>`;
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
            const name = isPool ? r.pool : r.model;
            const val = taMetricVal(r);
            const hit = taCacheRate(r);
            const isSel = isPool ? taState.pool === r.pool : taState.model === r.model;
            const poolBadge = !isPool && r.pool ? `<span class="ta-pool-tag">${escapeHtml(r.pool)}</span>` : '';
            const rateTag = !isPool && r.rateSummary ? buildRateSummaryTag(r.rateSummary) : '';
            const rateTagHtml = rateTag
              ? `<span class="ta-rate-tag qh-num" title="官方 API 单价（每百万 Token，随币种切换）">${rateTag}</span>`
              : '';
            const attr = isPool ? `data-filter-pool="${escapeHtml(r.pool)}"` : `data-filter-model="${escapeHtml(r.model)}"`;
            return (
              `<div class="ta-bar-item clickable${isSel ? ' selected' : ''}" ${attr}>` +
              `  <div class="ta-bar-head">` +
              `    <div class="ta-bar-name-wrap"><span class="ta-bar-name">${escapeHtml(name)}</span>${poolBadge}${rateTagHtml}</div>` +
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
        `<select id="qh-ta-sort-select" class="diag-select">${sortOpts.map(([v, l]) => `<option value="${v}"${curSort === v ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>`;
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
              `<div class="ta-bar-item clickable${isSel ? ' selected' : ''}" data-filter-project="${escapeHtml(key)}" data-project-name="${escapeHtml(name)}">` +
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
            `      <span class="ta-bar-name" title="${escapeHtml(c.title)}">${escapeHtml(c.title)}</span>` +
            (c.pool ? `<span class="ta-pool-tag">${escapeHtml(c.pool)}</span>` : '') +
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

    const updatedEl = document.getElementById('qh-ta-updated');
    if (updatedEl) {
      updatedEl.textContent = payload?.generatedAt ? `更新于 ${fmtGmt8DateTime(payload.generatedAt)}` : taState.loading ? '统计加载中…' : '等待加载…';
    }

    const noticeEl = document.getElementById('qh-ta-notice');
    if (noticeEl) {
      if (scope === 'all' && payload?.sources?.agy && !payload.sources.agy.available) {
        noticeEl.hidden = false;
        noticeEl.textContent = 'AGY 托管统计当前未启动，暂展示本地 GPT + OPC 统计；切换「AGY」子页或启动 AGY 后刷新即可合入。';
      } else {
        noticeEl.hidden = true;
      }
    }

    taRenderKpis(view?.kpi || null);
    taRenderDailyTrend(view);
    taRenderDayDetail();
    taRenderBreakdown(view);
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
      if (taState.model) params.set('model', taState.model);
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
    const cancelBtn = document.getElementById('qh-rm-form-cancel');
    if (cancelBtn) cancelBtn.hidden = true;
    const formTitle = document.getElementById('qh-rm-form-title');
    if (formTitle) formTitle.textContent = '新增个人重置卡';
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
    off_peak_hour: '非高峰时段',
    peak_hour: '工作日高峰时段',
    weekend: '周末',
    holiday: '法定节假日',
    workday_swap_peak: '调休补班高峰',
    workday_swap_off_peak: '调休补班日非高峰',
  };

  const pricingState = {
    open: false,
    loading: false,
    refreshing: false,
    error: '',
    data: null,
    view: 'active', // active | all
    search: '',
    fetchSeq: 0,
    transitionTimer: null,
    previouslyFocused: null,
  };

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
    if (reason === 'holiday' && holidayName) return `${base} · ${holidayName}`;
    return base;
  }

  function dsIsOffPeak(status) {
    return Boolean(status && typeof status === 'object' && (status.offPeak ?? status.isOffPeak));
  }

  function dsTooltip(status) {
    if (!status || typeof status !== 'object') {
      return 'DeepSeek 分时计价状态读取中 · 工作日 09-12 / 14-18（北京时间）为高峰，其余时段及周末/法定节假日错峰 5 折';
    }
    const parts = [dsIsOffPeak(status) ? '当前 DeepSeek 错峰时段（5 折）' : '当前 DeepSeek 高峰时段'];
    const reason = dsReasonLabel(status.reason, status.holidayName);
    if (reason) parts.push(`原因：${reason}`);
    if (status.nextTransitionAt) parts.push(`下次切换：${fmtGmt8DateTime(status.nextTransitionAt)}`);
    parts.push('高峰：工作日 09-12 / 14-18（北京时间）');
    return parts.join(' · ');
  }

  function syncCurrencyControls() {
    const cur = diagState.currency === 'CNY' ? 'CNY' : 'USD';
    for (const btn of document.querySelectorAll('[data-diag-cur]')) {
      const active = btn.dataset.diagCur === cur;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    for (const btn of document.querySelectorAll('[data-ta-cur]')) {
      const active = btn.dataset.taCur === cur;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    for (const btn of document.querySelectorAll('[data-pricing-cur]')) {
      const active = btn.dataset.pricingCur === cur;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const fxText = `$1 ≈ ¥${Number(diagState.fxRate || 7.25).toFixed(2)}`;
    for (const id of ['qh-diag-fx-pill', 'qh-ta-fx-pill', 'qh-pricing-fx-pill']) {
      const el = document.getElementById(id);
      if (el) el.textContent = fxText;
    }
  }

  function syncDeepSeekPills() {
    const status = pricingState.data?.deepseekStatus || null;
    for (const id of ['qh-diag-ds-pill', 'qh-ta-ds-pill']) {
      const el = document.getElementById(id);
      if (!el) continue;
      let text = 'DeepSeek …';
      let cls = 'qh-ds-pill';
      if (status && typeof status === 'object') {
        if (dsIsOffPeak(status)) {
          text = 'DeepSeek 错峰 5 折';
          cls = 'qh-ds-pill is-offpeak';
        } else {
          text = 'DeepSeek 高峰';
          cls = 'qh-ds-pill is-peak';
        }
      }
      el.textContent = text;
      el.className = cls;
      el.title = dsTooltip(status);
    }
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
    const cur = diagState.currency;
    const fx = diagState.fxRate;
    if (rs.supportsOffPeak) {
      const off = rs.offPeakRate || { in: rs.in, cache: rs.cache, out: rs.out };
      const peak = rs.peakRate;
      const offStr = `${fmtUnitPrice(off.in, cur, fx)}/${fmtUnitPrice(off.cache, cur, fx)}/${fmtUnitPrice(off.out, cur, fx)}`;
      let peakPart = '';
      if (peak && Number(off.in) > 0 && Number.isFinite(Number(peak.in) / Number(off.in))) {
        const mult = Number(peak.in) / Number(off.in);
        peakPart = `高峰 ${Number.isInteger(mult) ? mult : mult.toFixed(1)}×`;
      }
      return peakPart ? `错峰 ${offStr} · ${peakPart}` : `错峰 ${offStr}`;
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

  function pricingGroupFor(entry) {
    const p = String(entry?.platform || '').toLowerCase();
    if (p.includes('agy') || p.includes('antigravity')) return 'AGY';
    if (p.includes('gpt') || p.includes('codex') || p.includes('openai')) return 'GPT';
    if (p.includes('opc') || p.includes('zen') || p.includes('open')) return 'OPC';
    const prov = String(entry?.provider || '').toLowerCase();
    if (prov === 'google' || prov === 'anthropic') return 'AGY';
    if (prov === 'openai') return 'GPT';
    if (prov) return 'OPC';
    return '其他';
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
    let dsBanner = '';
    if (ds) {
      const reason = dsReasonLabel(ds.reason, ds.holidayName) || '--';
      const dsOff = dsIsOffPeak(ds);
      dsBanner =
        `<div class="qh-pricing-ds-banner ${dsOff ? 'is-offpeak' : 'is-peak'}">` +
        `  <div class="qh-pricing-ds-main">` +
        `    <strong>${dsOff ? '当前 DeepSeek 错峰 5 折' : '当前 DeepSeek 高峰时段'}</strong>` +
        `    <span class="qh-pricing-ds-reason">${escapeHtml(reason)}</span>` +
        `  </div>` +
        `  <div class="qh-pricing-ds-meta qh-num">${ds.nextTransitionAt ? `下次切换 ${escapeHtml(fmtGmt8DateTime(ds.nextTransitionAt))} · ` : ''}工作日 09-12 / 14-18（北京时间）为高峰</div>` +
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

  function renderPricingEntryHtml(entry, dsStatus) {
    if (!entry || typeof entry !== 'object') return '';
    const cur = diagState.currency === 'CNY' ? 'CNY' : 'USD';
    const fx = diagState.fxRate;
    const displayName = entry.displayName || entry.id || entry.canonicalId || '未知模型';
    const idParts = [];
    if (entry.id && entry.id !== displayName) idParts.push(entry.id);
    if (entry.canonicalId && entry.canonicalId !== entry.id) idParts.push(entry.canonicalId);
    if (entry.provider) idParts.push(entry.provider);
    const idLine = idParts.join(' · ');
    const badges =
      `<span class="qh-pricing-badge qh-pricing-badge-src">${escapeHtml(pricingSourceLabel(entry.source))}</span>` +
      (entry.approx ? `<span class="qh-pricing-badge qh-pricing-badge-approx">≈ 估算</span>` : '');
    let rows = '';
    if (entry.supportsOffPeak) {
      const peak = entry.peakRate || { in: entry.in, cache: entry.cache, out: entry.out };
      const off = entry.offPeakRate || { in: entry.in, cache: entry.cache, out: entry.out };
      const activeOff = dsIsOffPeak(dsStatus);
      const tiers = [
        { key: 'peak', label: '高峰', sub: '', rate: peak, active: !activeOff },
        { key: 'off_peak', label: '错峰 5 折', sub: '↳ 错峰 5 折', rate: off, active: activeOff },
      ];
      rows = tiers
        .map((t, idx) => {
          const modelCell =
            idx === 0
              ? `<div class="qh-pricing-model-name">${escapeHtml(displayName)}</div><div class="qh-pricing-model-id qh-num">${escapeHtml(idLine)}</div>`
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
        `  <td class="qh-pricing-model-cell"><div class="qh-pricing-model-name">${escapeHtml(displayName)}</div><div class="qh-pricing-model-id qh-num">${escapeHtml(idLine)}</div></td>` +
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
    for (const btn of document.querySelectorAll('[data-pricing-view]')) {
      const active = btn.dataset.pricingView === pricingState.view;
      btn.classList.toggle('active', active);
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
    if (!tbody) {
      if (footEl) footEl.textContent = '';
      return;
    }
    if (!data) {
      tbody.innerHTML = `<tr><td colspan="5" class="qh-pricing-empty">${pricingState.loading ? '正在读取官方定价目录…' : '暂无定价数据'}</td></tr>`;
      if (footEl) footEl.textContent = '';
      return;
    }
    const dsStatus = data.deepseekStatus || null;
    const entries =
      pricingState.view === 'all'
        ? Array.isArray(data.allModels)
          ? data.allModels
          : []
        : Array.isArray(data.activeModels)
          ? data.activeModels
          : [];
    const q = String(pricingState.search || '').trim().toLowerCase();
    const filtered = q
      ? entries.filter((e) =>
          [e?.displayName, e?.id, e?.canonicalId, e?.provider, e?.platform].some((v) =>
            String(v || '').toLowerCase().includes(q),
          ),
        )
      : entries;

    let html = '';
    let displayedCount = filtered.length;
    if (pricingState.view === 'active') {
      const groups = new Map();
      const seen = new Set();
      let activeCount = 0;
      for (const entry of filtered) {
        if (!entry || typeof entry !== 'object') continue;
        const group = pricingGroupFor(entry);
        const dedupeKey = `${group}:${entry.canonicalId || entry.id || ''}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        activeCount += 1;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(entry);
      }
      displayedCount = activeCount;
      for (const groupName of ['AGY', 'GPT', 'OPC', '其他']) {
        const list = groups.get(groupName);
        if (!list || list.length === 0) continue;
        html +=
          `<tr class="qh-pricing-group-row"><td colspan="5"><span class="qh-pricing-group-title">${escapeHtml(groupName)}</span><span class="qh-pricing-group-count qh-num">${list.length} 个模型</span></td></tr>` +
          list.map((entry) => renderPricingEntryHtml(entry, dsStatus)).join('');
      }
    } else {
      html = filtered.map((entry) => renderPricingEntryHtml(entry, dsStatus)).join('');
    }
    if (!html) {
      const emptyText = q
        ? '没有匹配的模型'
        : pricingState.view === 'all'
          ? '目录为空'
          : '暂无在用模型记录，可切换到「全部已收录模型」查看内置目录';
      html = `<tr><td colspan="5" class="qh-pricing-empty">${emptyText}</td></tr>`;
    }
    tbody.innerHTML = html;
    if (footEl) {
      footEl.textContent = `共 ${displayedCount} 个模型 · 每百万 Token 官方 API 单价（${curLabel}）· 仅作 API 等效价值标尺，不代表实际账单扣款`;
    }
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

  function openPricingDrawer() {
    if (!pricingState.open) {
      pricingState.previouslyFocused = document.activeElement || null;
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

  function closePricingDrawer() {
    pricingState.open = false;
    const backdrop = document.getElementById('qh-pricing-backdrop');
    const drawer = document.getElementById('qh-pricing-drawer');
    if (backdrop) backdrop.hidden = true;
    if (drawer) drawer.hidden = true;
    setShellInert(false);
    const target = pricingState.previouslyFocused;
    pricingState.previouslyFocused = null;
    try {
      if (target && typeof target.focus === 'function') target.focus();
    } catch {}
  }

  async function refreshAfterIgnoredChange() {
    taState.filterKeyByScope = { all: '', gpt: '', opc: '' };
    await Promise.allSettled([loadDiag(), loadTokens(), loadPricing({ force: false })]);
  }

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
  const statusPillEl = document.getElementById('qh-status-pill');

  function activePanelKey() {
    const tab = navState.primaryTab;
    const sub = navState.subTabs[tab];
    if (tab === 'quota') return sub === 'agy-diag' ? 'quota:agy-diag' : 'quota:diag-native';
    if (tab === 'tokens') return sub === 'agy-token' ? 'tokens:agy-token' : 'tokens:native';
    return 'reset:main';
  }

  function renderNav() {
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
      void ensureEmbedMounted(embedTarget);
    }

    if (panelKey === 'quota:diag-native') {
      diagState.platform = 'all';
      diagState.pinnedPool = 'all';
      diagState.pinnedWindowKey = '';
      diagState.pinnedWindowLabel = '';
      diagState.sinceSec = 0;
      diagState.project = 'all';
      diagState.model = 'all';
      diagState.search = '';
      diagState.page = 1;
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

  primaryTabsEl?.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('[data-tab]');
    if (!btn) return;
    const nextTab = btn.dataset.tab;
    if (!VALID_TABS.has(nextTab) || nextTab === navState.primaryTab) return;
    navState.primaryTab = nextTab;
    renderNav();
  });

  for (const [groupKey, groupEl] of Object.entries(subTabGroups)) {
    groupEl?.addEventListener('click', (event) => {
      const btn = event.target?.closest?.('[data-subtab]');
      if (!btn) return;
      const nextSub = btn.dataset.subtab;
      if (!VALID_SUBTABS[groupKey].has(nextSub) || nextSub === navState.subTabs[groupKey]) return;
      navState.subTabs[groupKey] = nextSub;
      renderNav();
    });
  }

  // Shared currency switchers across Tab 1, Tab 2 and the pricing drawer
  for (const id of ['qh-diag-curr-sw', 'qh-ta-curr-sw', 'qh-pricing-curr-sw']) {
    document.getElementById(id)?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-diag-cur],[data-ta-cur],[data-pricing-cur]');
      if (!btn) return;
      const next = btn.dataset.diagCur || btn.dataset.taCur || btn.dataset.pricingCur || 'USD';
      setSharedCurrency(next);
    });
  }

  // Pricing drawer entry points, DeepSeek live pills & modal controls
  for (const id of ['qh-diag-pricing-btn', 'qh-ta-pricing-btn', 'qh-diag-ds-pill', 'qh-ta-ds-pill']) {
    document.getElementById(id)?.addEventListener('click', openPricingDrawer);
  }
  document.getElementById('qh-pricing-close')?.addEventListener('click', closePricingDrawer);
  document.getElementById('qh-pricing-backdrop')?.addEventListener('click', closePricingDrawer);
  document.getElementById('qh-pricing-refresh')?.addEventListener('click', () => {
    void loadPricing({ force: true });
  });
  document.getElementById('qh-pricing-view-sw')?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-pricing-view]');
    if (!btn) return;
    pricingState.view = btn.dataset.pricingView === 'all' ? 'all' : 'active';
    renderPricingDrawer();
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
    const ignoredToggle = e.target?.closest?.('#qh-diag-ignored-toggle');
    if (ignoredToggle) {
      diagState.ignoredExpanded = !diagState.ignoredExpanded;
      renderDiagPanel();
      return;
    }

    const restoreIgnoredBtn = e.target?.closest?.('[data-restore-ignored]');
    if (restoreIgnoredBtn) {
      e.stopPropagation();
      const id = restoreIgnoredBtn.dataset.restoreIgnored || '';
      if (!id) return;
      restoreIgnoredBtn.disabled = true;
      try {
        const res = await apiFetch('/api/hub/ignored-records/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        const out = await readApiResponse(res);
        if (!out.ok || out.json?.ok === false) throw new Error(out.json?.error || `HTTP ${out.status}`);
        await refreshAfterIgnoredChange();
      } catch (err) {
        diagState.error = `恢复记录失败：${err?.message || 'request_failed'}`;
        renderDiagPanel();
      }
      return;
    }

    const ignoreRecordBtn = e.target?.closest?.('[data-ignore-req]');
    if (ignoreRecordBtn) {
      e.stopPropagation();
      const id = ignoreRecordBtn.dataset.ignoreReq || '';
      if (!id) return;
      ignoreRecordBtn.disabled = true;
      try {
        const res = await apiFetch('/api/hub/ignored-records', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id,
            model: ignoreRecordBtn.dataset.ignoreModel || '',
            platform: ignoreRecordBtn.dataset.ignorePlatform || '',
          }),
        });
        const out = await readApiResponse(res);
        if (!out.ok || out.json?.ok === false) throw new Error(out.json?.error || `HTTP ${out.status}`);
        await refreshAfterIgnoredChange();
      } catch (err) {
        diagState.error = `忽略记录失败：${err?.message || 'request_failed'}`;
        renderDiagPanel();
      }
      return;
    }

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
    const lines = [
      `## 额度与请求诊断报告（${diagActiveScope().toUpperCase()}）`,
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
      if (kind === 'model' || kind === 'all') taState.model = '';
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
      taState.model = taState.model === m ? '' : m;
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

  document.getElementById('qh-ta-heatmap-wrap')?.addEventListener('mouseover', (e) => {
    const cell = e.target?.closest?.('[data-hm-date]');
    if (!cell) return;
    const dk = cell.dataset.hmDate;
    if (!dk) return;
    taState.hoveredDayDate = dk;
    taRenderDayDetail();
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
  /* Health check & boot                                                 */
  /* ------------------------------------------------------------------ */

  async function refreshShellStatus() {
    if (!statusPillEl) return;
    try {
      const res = await apiFetch('/api/health');
      const { ok, json } = await readApiResponse(res);
      if (ok && json?.ok) {
        statusPillEl.textContent = `已连接 · v${json.version || '1.0.0'}`;
        statusPillEl.className = 'qh-pill qh-pill-ok qh-num';
        return;
      }
    } catch {}
    statusPillEl.textContent = '离线';
    statusPillEl.className = 'qh-pill qh-pill-warn qh-num';
  }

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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    void loadPricing();
    if (activePanelKey() === 'reset:main') {
      void refreshResetCardsLive();
    }
  });

  renderNav();
  void refreshShellStatus();
  void loadPricing();
})();
