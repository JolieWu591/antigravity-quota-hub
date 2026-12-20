import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BAR_JS_PATH = path.join(REPO_ROOT, 'frontend', 'external-quota-bar.js');
const BAR_CSS_PATH = path.join(REPO_ROOT, 'frontend', 'external-quota-bar.css');

class MockNode {}
class MockElement extends MockNode {}

function createMockDom({
  withAgyWrap = false,
  withAgyCompactBtn = false,
  agyCompactStyle = null,
  agyWrapStyle = null,
  settingsStyle = null,
  agyRingWidth = 16,
  sidebarWidth = 260,
  lang = 'zh-CN',
} = {}) {
  const byId = new Map();
  const storage = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  function makeClassList(el) {
    const set = new Set();
    return {
      add: (...cls) => {
        for (const c of cls) set.add(c);
        el._className = [...set].join(' ');
      },
      remove: (...cls) => {
        for (const c of cls) set.delete(c);
        el._className = [...set].join(' ');
      },
      contains: (c) => set.has(c),
    };
  }

  function createEl(tagName) {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: String(tagName || 'div').toUpperCase(),
      _id: '',
      _className: '',
      get id() {
        return this._id;
      },
      set id(v) {
        if (this._id && byId.get(this._id) === this) byId.delete(this._id);
        this._id = String(v || '');
        if (this._id) byId.set(this._id, this);
      },
      get className() {
        return this._className;
      },
      set className(v) {
        this._className = String(v || '');
      },
      classList: null,
      style: {},
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      get title() {
        return attrs.has('title') ? attrs.get('title') : '';
      },
      set title(v) {
        if (v === null || v === undefined) attrs.delete('title');
        else attrs.set('title', String(v));
      },
      disabled: false,
      options: [],
      selectedIndex: 0,
      parentElement: null,
      children,
      isConnected: true,
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const sibs = this.parentElement.children;
        const idx = sibs.indexOf(this);
        return idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1] : null;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        if (child.parentElement) {
          const old = child.parentElement.children;
          const idx = old.indexOf(child);
          if (idx >= 0) old.splice(idx, 1);
        }
        child.parentElement = this;
        children.push(child);
        if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
          this.options.push(child);
          if (this.options.length === 1) this.value = child.value;
        }
        return child;
      },
      insertBefore(node, refNode) {
        if (node.parentElement) {
          const old = node.parentElement.children;
          const idx = old.indexOf(node);
          if (idx >= 0) old.splice(idx, 1);
        }
        node.parentElement = this;
        const idx = refNode ? children.indexOf(refNode) : -1;
        if (idx >= 0) children.splice(idx, 0, node);
        else children.push(node);
        return node;
      },
      replaceChildren(...nodes) {
        for (const c of children) c.parentElement = null;
        children.length = 0;
        for (const n of nodes) this.appendChild(n);
      },
      remove() {
        if (this.parentElement) {
          const sibs = this.parentElement.children;
          const idx = sibs.indexOf(this);
          if (idx >= 0) sibs.splice(idx, 1);
          this.parentElement = null;
        }
        if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of [...(listeners.get(type) || [])]) {
          fn(event);
        }
      },
      focus() {
        documentObj.activeElement = el;
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const results = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (matchesSelector(child, sel)) results.push(child);
            walk(child);
          }
        };
        walk(this);
        return results;
      },
      getBoundingClientRect() {
        if (this._rect) return this._rect;
        const textLen = findAllText(this).length;
        return {
          left: 12,
          top: 680,
          right: 240,
          bottom: 710,
          width: 228,
          height: Math.max(40, Math.min(400, 60 + textLen)),
        };
      },
    };
    el.classList = makeClassList(el);
    Object.setPrototypeOf(el, MockElement.prototype);
    return el;
  }

  function findAllText(node) {
    let s = node.textContent || '';
    for (const c of node.children) s += findAllText(c);
    return s;
  }

  function matchesSimpleSelector(el, sel) {
    let rest = String(sel || '').trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^([a-z][a-z0-9-]*)/i);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      let m;
      if ((m = rest.match(/^#([^#.[\]]+)/))) {
        if (el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if ((m = rest.match(/^\.([^#.[\]]+)/))) {
        if (!el.className.split(/\s+/).includes(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if ((m = rest.match(/^\[([^=\]]+)(?:="([^"]*)")?\]/))) {
        const val = el.getAttribute(m[1]);
        if (m[2] !== undefined ? val !== m[2] : val === null) return false;
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, sel) {
    const parts = String(sel || '').trim().split(/\s+/);
    if (!parts.length) return false;
    if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimpleSelector(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  const body = createEl('body');
  const htmlEl = createEl('html');
  htmlEl.setAttribute('data-ag-lang', lang);
  const sidebarParent = createEl('div');
  sidebarParent.id = 'sidebar-host';
  sidebarParent._rect = { left: 0, top: 600, right: sidebarWidth, bottom: 780, width: sidebarWidth, height: 180 };
  const settingsBtn = createEl('button');
  settingsBtn.setAttribute('data-testid', 'settings-button');
  if (settingsStyle) settingsBtn._computedStyle = settingsStyle;
  sidebarParent.appendChild(settingsBtn);
  let agyWrap = null;
  if (withAgyWrap) {
    agyWrap = createEl('div');
    agyWrap.id = 'ag-sidebar-quota-wrap';
    agyWrap.setAttribute('data-ag-ext-test-third-party', '1');
    if (agyWrapStyle) agyWrap._computedStyle = agyWrapStyle;
    const agyInner = createEl('div');
    agyInner.setAttribute('data-ag-ext-test-third-party', '1');
    agyInner.textContent = 'AGY 5h 90% 7d 80%';
    agyWrap.appendChild(agyInner);
    sidebarParent.insertBefore(agyWrap, settingsBtn);
  }
  if (withAgyCompactBtn) {
    const agyBtn = createEl('button');
    agyBtn.id = 'ag-sidebar-quota-btn';
    agyBtn.setAttribute('data-style', 'compact');
    agyBtn._rect = { left: 8, top: 640, right: 252, bottom: 672, width: 244, height: 32 };
    if (agyCompactStyle) agyBtn._computedStyle = agyCompactStyle;
    const agyRing = createEl('span');
    agyRing.className = 'ag-qb-compact-ring-btn';
    agyRing._rect = {
      left: 12,
      top: 648,
      right: 12 + agyRingWidth,
      bottom: 648 + agyRingWidth,
      width: agyRingWidth,
      height: agyRingWidth,
    };
    const agyText = createEl('span');
    agyText.className = 'ag-qb-compact-text';
    agyText.textContent = '5h 90% 路 7d 80%';
    agyBtn.appendChild(agyRing);
    agyBtn.appendChild(agyText);
    (agyWrap || sidebarParent).appendChild(agyBtn);
  }
  body.appendChild(sidebarParent);

  const documentObj = {
    documentElement: htmlEl,
    body,
    cookie: '',
    activeElement: null,
    visibilityState: 'visible',
    getElementById: (id) => {
      const el = byId.get(id) || null;
      return el && el.isConnected !== false ? el : null;
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    createElement: (tag) => createEl(tag),
    createElementNS: (_ns, tag) => createEl(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const list = docListeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    getComputedStyle: (el) => ({
      display: el.getAttribute('data-ag-ext-qb-flex') === '1' ? 'flex' : 'block',
      ...(el._computedStyle || {}),
    }),
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const list = winListeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  documentObj.defaultView = windowObj;

  return { documentObj, windowObj, sidebarParent, storage, winListeners, agyWrap };
}

function bootBar({
  cachedQuota = null,
  brandLogosStorage = undefined,
  exposeHooks = false,
  fetchImpl = null,
  nowMs = Date.now(),
  withAgyWrap = false,
  withAgyCompactBtn = false,
  agyCompactStyle = null,
  agyWrapStyle = null,
  settingsStyle = null,
  agyRingWidth = 16,
  sidebarWidth = 260,
  lang = 'zh-CN',
} = {}) {
  let src = fs.readFileSync(BAR_JS_PATH, 'utf8');
  if (exposeHooks) {
    const finalLine = "})(typeof ctx !== 'undefined' ? ctx : undefined);";
    const idx = src.lastIndexOf(finalLine);
    if (idx < 0) {
      throw new Error('external-quota-bar.js final line changed; update test hook injection');
    }
    const hookLine = '  window.__agTestHooks = { buildVendorIconEl, resolveBrandLogo };\n';
    src = src.slice(0, idx) + hookLine + src.slice(idx);
  }
  const { documentObj, windowObj, sidebarParent, storage, winListeners, agyWrap } = createMockDom({
    withAgyWrap,
    withAgyCompactBtn,
    agyCompactStyle,
    agyWrapStyle,
    settingsStyle,
    agyRingWidth,
    sidebarWidth,
    lang,
  });
  if (cachedQuota) {
    const stamped =
      cachedQuota.cachedAt !== undefined || cachedQuota.fetchedAt
        ? cachedQuota
        : { cachedAt: nowMs, ...cachedQuota };
    storage.set('ag-ext-quota-cache-v1', JSON.stringify(stamped));
  }
  if (brandLogosStorage !== undefined) {
    storage.set(
      'ag_ext_brand_logos_v1',
      typeof brandLogosStorage === 'string' ? brandLogosStorage : JSON.stringify(brandLogosStorage),
    );
  }

  let nextTimerId = 1;
  const intervals = [];
  const timeouts = new Map();
  const context = {
    window: windowObj,
    document: documentObj,
    Date: class extends Date {
      constructor(...args) {
        if (args.length === 0) super(nowMs);
        else super(...args);
      }
      static now() {
        return nowMs;
      }
      static parse(s) {
        return Date.parse(s);
      }
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timeouts.delete(id);
    },
    setInterval: (fn, ms) => {
      const entry = { id: nextTimerId++, fn, ms };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval: () => {},
    Node: MockNode,
    Element: MockElement,
    AbortSignal: { timeout: () => undefined },
    fetch:
      fetchImpl ||
      (async () => ({
        ok: true,
        status: 200,
        json: async () => cachedQuota || { ok: true, gpt: { ok: false }, opc: { ok: false }, resetCards: [] },
      })),
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakSet,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
  };
  // Prepend code without trailing semicolon to verify statement boundary safety (Base #4)
  vm.runInNewContext(`window.userPreloadMarker = {}\n${src}`, context);
  return {
    windowObj,
    documentObj,
    sidebarParent,
    storage,
    intervals,
    runSyncTick: () => {
      const syncEntry = intervals.find((e) => e.ms === 450);
      if (syncEntry) syncEntry.fn();
    },
    pendingTimeouts: (ms) => [...timeouts.values()].filter((t) => ms === undefined || t.ms === ms),
    runTimeouts: (ms) => {
      const due = [...timeouts.entries()].filter(([, t]) => ms === undefined || t.ms === ms);
      for (const [id, t] of due) {
        timeouts.delete(id);
        t.fn();
      }
    },
    dispatchWindowEvent: (type, ev = {}) => {
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
    winListeners,
    agyWrap,
    setNow(ms) {
      nowMs = ms;
    },
    teardown() {
      windowObj.__ag_teardown_external_quota_fn?.();
    },
  };
}

const BRAND_LOGOS_STORAGE_KEY = 'ag_ext_brand_logos_v1';
const DATA_URI_PREFIX = 'data:image/svg+xml;charset=utf-8,';
const SNAPSHOT_LOGOS = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'sidecar', 'lib', 'builtin-snapshot.json'), 'utf8'),
).logos.platforms;

const OLD_GEMINI_SPARKLE_PATH = 'M37 20.034C27.8809';
const OLD_OPENAI_BLOSSOM_PATH = 'M32.8377 17.282';

const CUSTOM_AGY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 2h20v20H2z" fill="#FF00AA"></path></svg>';
const CUSTOM_GPT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h18v18H3z" fill="#00AAFF"></path></svg>';
const CUSTOM_OPC_MONO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" aria-hidden="true" fill="none"><path d="M2 2h16v16H2Z" fill="currentColor" fill-opacity="0.5"></path></svg>';

function decodeBrandImgSrc(img) {
  const src = img.getAttribute('src');
  assert.ok(src, 'brand <img> must have src');
  assert.ok(src.startsWith(DATA_URI_PREFIX), `brand <img> src must use data:image/svg+xml URI, got ${src.slice(0, 40)}`);
  return decodeURIComponent(src.slice(DATA_URI_PREFIX.length));
}

function collectAllElements(node, out = []) {
  for (const child of node.children || []) {
    out.push(child);
    collectAllElements(child, out);
  }
  return out;
}

const DEFAULT_QUOTA = {
  ok: true,
  gpt: { ok: true, rem5h: 80, rem7d: 60 },
  opc: { ok: true, rem5h: 40, rem7d: 30 },
  resetCards: [],
};

test('offline fallback: agy & gpt render multicolor data:image/svg+xml <img> with official marks and opc renders monochrome inline <svg>', () => {
  const env = bootBar({ cachedQuota: DEFAULT_QUOTA, exposeHooks: true });
  try {
    const hooks = env.windowObj.__agTestHooks;
    assert.ok(hooks, 'test hook must be injected');

    // Fallback resolution matches sidecar/lib/builtin-snapshot.json exactly.
    assert.deepEqual(
      { svg: hooks.resolveBrandLogo('agy').svg, multicolor: hooks.resolveBrandLogo('agy').multicolor },
      { svg: SNAPSHOT_LOGOS.agy, multicolor: true },
    );
    assert.deepEqual(
      { svg: hooks.resolveBrandLogo('gpt').svg, multicolor: hooks.resolveBrandLogo('gpt').multicolor },
      { svg: SNAPSHOT_LOGOS.gpt, multicolor: true },
    );
    assert.deepEqual(
      { svg: hooks.resolveBrandLogo('opc').svg, multicolor: hooks.resolveBrandLogo('opc').multicolor },
      { svg: SNAPSHOT_LOGOS.opc, multicolor: false },
    );

    // Direct agy icon (Antigravity 4-color arch A) renders via encoded <img>.
    const agyIcon = hooks.buildVendorIconEl('agy', 16, '');
    assert.equal(agyIcon.className, 'ag-ext-brand-icon');
    assert.equal(agyIcon.getAttribute('data-brand'), 'agy');
    assert.equal(agyIcon.style.width, '16px');
    assert.equal(agyIcon.style.height, '16px');
    assert.equal(agyIcon.getAttribute('title'), null);
    const agyImg = agyIcon.children.find((c) => c.tagName === 'IMG');
    assert.ok(agyImg, 'agy must render multicolor <img>');
    assert.equal(agyImg.className, 'ag-ext-brand-img');
    assert.equal(agyImg.getAttribute('alt'), '');
    assert.equal(agyImg.getAttribute('aria-hidden'), 'true');
    assert.equal(agyImg.getAttribute('title'), null);
    assert.equal(agyImg.style.width, '100%');
    assert.equal(agyImg.style.height, '100%');
    assert.equal(agyImg.style.display, 'block');
    assert.equal(agyImg.style.objectFit, 'contain');
    const agySvg = decodeBrandImgSrc(agyImg);
    assert.equal(agySvg, SNAPSHOT_LOGOS.agy);
    assert.ok(agySvg.includes('lobe-icons-antigravity'), 'agy must use official Antigravity mark');
    assert.ok(agySvg.includes('#FFE432') && agySvg.includes('#3186FF'), 'agy must keep authentic 4-color palette');
    assert.equal(agySvg.includes(OLD_GEMINI_SPARKLE_PATH), false, 'agy must not use old Gemini sparkle');
    assert.equal(agyIcon.children.some((c) => c.tagName === 'SVG'), false, 'multicolor agy must not inline raw SVG');

    // Sidebar bar-style cards: 13px gpt <img>, 13px opc inline <svg>.
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = env.documentObj.getElementById('ag-ext-quota-opc');
    const gptCardIcon = gptWrap.querySelector('.ag-ext-card-brand .ag-ext-brand-icon');
    const opcCardIcon = opcWrap.querySelector('.ag-ext-card-brand .ag-ext-brand-icon');
    assert.equal(gptCardIcon.style.width, '13px');
    assert.equal(gptCardIcon.style.height, '13px');
    assert.equal(opcCardIcon.style.width, '13px');
    assert.equal(opcCardIcon.style.height, '13px');

    const gptImg = gptCardIcon.children.find((c) => c.tagName === 'IMG');
    assert.ok(gptImg, 'gpt card icon must render multicolor <img>');
    assert.equal(gptImg.className, 'ag-ext-brand-img');
    assert.equal(gptImg.style.display, 'block');
    assert.equal(gptImg.style.objectFit, 'contain');
    const gptSvg = decodeBrandImgSrc(gptImg);
    assert.equal(gptSvg, SNAPSHOT_LOGOS.gpt);
    assert.ok(gptSvg.includes('lobe-icons-codex'), 'gpt must use official Codex mark');
    assert.ok(gptSvg.includes('#7A9DFF') && gptSvg.includes('#3941FF'), 'gpt must keep blue-purple gradient');
    assert.equal(gptSvg.includes(OLD_OPENAI_BLOSSOM_PATH), false, 'gpt must not use old OpenAI blossom');
    assert.equal(gptCardIcon.children.some((c) => c.tagName === 'SVG'), false);

    const opcSvgEl = opcCardIcon.children.find((c) => c.tagName === 'SVG');
    assert.ok(opcSvgEl, 'opc must render monochrome inline <svg>');
    assert.equal(opcSvgEl.getAttribute('class'), 'ag-ext-brand-svg');
    assert.equal(opcSvgEl.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(opcSvgEl.getAttribute('fill'), 'none');
    assert.equal(opcSvgEl.getAttribute('aria-hidden'), 'true');
    assert.equal(opcSvgEl.children.length, 2);
    assert.ok(opcSvgEl.children.every((c) => c.tagName === 'PATH'));
    assert.ok(opcSvgEl.children.every((c) => c.getAttribute('fill') === 'currentColor'));
    assert.equal(opcSvgEl.children[0].getAttribute('fill-opacity'), '0.4');
    assert.equal(opcCardIcon.children.some((c) => c.tagName === 'IMG'), false, 'opc must not use <img>');

    // Compact rows keep exact 16px sizing while using the same brand icons.
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    for (const [wrap, brand] of [[gptWrap, 'gpt'], [opcWrap, 'opc']]) {
      const compactIcon = wrap.querySelector(`.ag-ext-provider-tag .ag-ext-brand-icon[data-brand="${brand}"]`);
      assert.ok(compactIcon, `${brand} compact icon must exist`);
      assert.equal(compactIcon.style.width, '16px');
      assert.equal(compactIcon.style.height, '16px');
      if (brand === 'gpt') {
        const img = compactIcon.children.find((c) => c.tagName === 'IMG');
        assert.ok(img);
        assert.equal(decodeBrandImgSrc(img), SNAPSHOT_LOGOS.gpt);
      } else {
        const svg = compactIcon.children.find((c) => c.tagName === 'SVG');
        assert.ok(svg);
        assert.equal(svg.getAttribute('class'), 'ag-ext-brand-svg');
      }
    }
  } finally {
    env.teardown();
  }
});

test('live /api/quota brandLogos updates visible sidebar icons, persists valid cache, and rejects unsafe SVG payloads', async () => {
  const unsafeScriptOpcSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><script>alert(1)</script><path d="M0 0h24v24H0z" fill="#000"></path></svg>';
  const payload = {
    ...DEFAULT_QUOTA,
    brandLogos: {
      agy: { svg: CUSTOM_AGY_SVG, multicolor: true },
      gpt: { svg: CUSTOM_GPT_SVG, multicolor: true },
      opc: { svg: unsafeScriptOpcSvg, multicolor: false },
    },
  };
  let resolveFetch;
  const env = bootBar({
    cachedQuota: DEFAULT_QUOTA,
    exposeHooks: true,
    fetchImpl: () => new Promise((resolve) => { resolveFetch = resolve; }),
  });
  try {
    // Before /api/quota resolves, visible icons use official offline fallback.
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = env.documentObj.getElementById('ag-ext-quota-opc');
    const beforeGptImg = gptWrap.querySelector('.ag-ext-brand-img');
    assert.ok(beforeGptImg);
    assert.equal(decodeBrandImgSrc(beforeGptImg), SNAPSHOT_LOGOS.gpt);

    resolveFetch({ ok: true, status: 200, json: async () => payload });
    await new Promise((r) => setTimeout(r, 25));

    // Visible gpt sidebar icons re-rendered to custom live multicolor logo.
    const afterGptImg = gptWrap.querySelector('.ag-ext-brand-img');
    assert.ok(afterGptImg, 'gpt icon must remain multicolor <img>');
    assert.equal(decodeBrandImgSrc(afterGptImg), CUSTOM_GPT_SVG, 'visible sidebar icon must update live');

    // Visible opc icon stays on safe offline fallback when payload contains <script>.
    const afterOpcSvg = opcWrap
      .querySelector('.ag-ext-brand-icon[data-brand="opc"]')
      .children.find((c) => c.tagName === 'SVG');
    assert.ok(afterOpcSvg, 'opc icon must stay inline monochrome <svg>');
    assert.equal(afterOpcSvg.getAttribute('class'), 'ag-ext-brand-svg');
    assert.equal(afterOpcSvg.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(afterOpcSvg.children.length, 2);
    assert.equal(opcWrap.querySelector('.ag-ext-brand-img'), null);

    // Hook-level resolution: agy live logo updated, opc unsafe payload rejected.
    const hooks = env.windowObj.__agTestHooks;
    const resolvedAgy = hooks.resolveBrandLogo('agy');
    assert.equal(resolvedAgy.svg, CUSTOM_AGY_SVG);
    assert.equal(resolvedAgy.multicolor, true);
    const resolvedOpc = hooks.resolveBrandLogo('opc');
    assert.equal(resolvedOpc.svg, SNAPSHOT_LOGOS.opc);
    assert.equal(resolvedOpc.multicolor, false);

    // Valid logos persisted to localStorage; unsafe SVG never persisted.
    const persistedRaw = env.storage.get(BRAND_LOGOS_STORAGE_KEY);
    assert.ok(persistedRaw, 'brandLogos must persist to localStorage');
    const persisted = JSON.parse(persistedRaw);
    assert.equal(persisted.gpt.svg, CUSTOM_GPT_SVG);
    assert.equal(persisted.gpt.multicolor, true);
    assert.equal(persisted.agy.svg, CUSTOM_AGY_SVG);
    assert.equal(persisted.agy.multicolor, true);
    assert.equal(String(persisted.opc?.svg || '').includes('<script'), false);
    assert.equal(persisted.opc, undefined);
  } finally {
    env.teardown();
  }
});

test('boot loads safe cached brand logos from localStorage and rejects unsafe or malformed cached SVGs', () => {
  const safeEnv = bootBar({
    cachedQuota: DEFAULT_QUOTA,
    exposeHooks: true,
    brandLogosStorage: {
      gpt: { svg: CUSTOM_GPT_SVG, multicolor: true },
      opc: { svg: CUSTOM_OPC_MONO_SVG, multicolor: false },
    },
  });
  try {
    const gptWrap = safeEnv.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = safeEnv.documentObj.getElementById('ag-ext-quota-opc');
    assert.equal(decodeBrandImgSrc(gptWrap.querySelector('.ag-ext-brand-img')), CUSTOM_GPT_SVG);
    const cachedOpcSvg = opcWrap
      .querySelector('.ag-ext-brand-icon[data-brand="opc"]')
      .children.find((c) => c.tagName === 'SVG');
    assert.ok(cachedOpcSvg);
    assert.equal(cachedOpcSvg.getAttribute('class'), 'ag-ext-brand-svg');
    assert.equal(cachedOpcSvg.getAttribute('viewBox'), '0 0 20 20');
    assert.equal(cachedOpcSvg.children.length, 1);
    assert.equal(cachedOpcSvg.children[0].getAttribute('fill-opacity'), '0.5');
  } finally {
    safeEnv.teardown();
  }

  const unsafeSvgs = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><path d="M0 0h1v1z"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><a href="javascript:alert(1)">x</a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><a href="vbscript:msgbox(1)">x</a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h1v1z"/></svg><extra/>',
    'not-an-svg',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${'M0 0h1v1z'.repeat(6000)}"/></svg>`,
  ];
  for (const badSvg of unsafeSvgs) {
    const env = bootBar({
      cachedQuota: DEFAULT_QUOTA,
      exposeHooks: true,
      brandLogosStorage: { gpt: { svg: badSvg, multicolor: true } },
    });
    try {
      const resolved = env.windowObj.__agTestHooks.resolveBrandLogo('gpt');
      assert.equal(resolved.svg, SNAPSHOT_LOGOS.gpt, `unsafe cached svg must be rejected: ${badSvg.slice(0, 48)}`);
      assert.equal(resolved.multicolor, true);
      const wrap = env.documentObj.getElementById('ag-ext-quota-gpt');
      assert.equal(decodeBrandImgSrc(wrap.querySelector('.ag-ext-brand-img')), SNAPSHOT_LOGOS.gpt);
    } finally {
      env.teardown();
    }
  }

  const malformedEnv = bootBar({
    cachedQuota: DEFAULT_QUOTA,
    exposeHooks: true,
    brandLogosStorage: '{not valid json',
  });
  try {
    assert.equal(malformedEnv.windowObj.__agTestHooks.resolveBrandLogo('gpt').svg, SNAPSHOT_LOGOS.gpt);
  } finally {
    malformedEnv.teardown();
  }
});

test('zero native title regressions across brand icons, sidebar rows and popover', () => {
  const barJs = fs.readFileSync(BAR_JS_PATH, 'utf8');
  assert.equal(/\.setAttribute\(\s*['"]title['"]/.test(barJs), false, 'JS must never assign native title via setAttribute');
  assert.equal(/\.title\s*=(?!=)/.test(barJs), false, 'JS must never assign a native .title property');

  const env = bootBar({ cachedQuota: DEFAULT_QUOTA, exposeHooks: true });
  try {
    const hooks = env.windowObj.__agTestHooks;
    for (const provider of ['agy', 'gpt', 'opc']) {
      const icon = hooks.buildVendorIconEl(provider, 16, '');
      assert.equal(icon.getAttribute('title'), null, `${provider} icon must not have native title`);
      for (const child of icon.children) {
        assert.equal(child.getAttribute('title'), null, `${provider} icon child must not have native title`);
      }
    }
    const agyLabeledIcon = hooks.buildVendorIconEl('agy', 16, 'Antigravity');
    assert.equal(agyLabeledIcon.getAttribute('aria-label'), 'Antigravity');
    assert.equal(agyLabeledIcon.getAttribute('title'), null);

    const assertNoNativeTitle = (stage) => {
      for (const el of collectAllElements(env.documentObj.body)) {
        assert.equal(el.getAttribute('title'), null, `${stage}: <${el.tagName}> must not carry native title`);
      }
    };

    assertNoNativeTitle('bar style');
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    assertNoNativeTitle('compact style');

    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    gptWrap.querySelector('.ag-ext-btn').dispatch('click');
    assert.ok(env.documentObj.getElementById('ag-ext-quota-tooltip'));
    assertNoNativeTitle('popover open');
  } finally {
    env.teardown();
  }
});
