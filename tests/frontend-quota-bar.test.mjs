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
      style: {
        setProperty(k, v) {
          this[k] = String(v);
        },
        getPropertyValue(k) {
          return Object.prototype.hasOwnProperty.call(this, k) ? String(this[k]) : '';
        },
        removeProperty(k) {
          if (Object.prototype.hasOwnProperty.call(this, k)) delete this[k];
          return '';
        },
      },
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
      get firstElementChild() {
        return this.children && this.children.length ? this.children[0] : null;
      },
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
      cloneNode(deep = false) {
        const copy = createEl(this.tagName);
        copy._id = this._id;
        copy._className = this._className;
        copy.textContent = this.textContent;
        if (this._rect) copy._rect = { ...this._rect };
        if (this._computedStyle) copy._computedStyle = { ...this._computedStyle };
        for (const [k, v] of attrs) copy.setAttribute(k, v);
        if (deep) {
          for (const child of children) copy.appendChild(child.cloneNode(true));
        }
        return copy;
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
    agyText.textContent = '5h 90% · 7d 80%';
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
  const src = fs.readFileSync(BAR_JS_PATH, 'utf8');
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

test('frontend bar has semicolon boundary protection and avoids flex layout oscillation', () => {
  const env = bootBar();
  try {
    assert.equal(typeof env.windowObj.userPreloadMarker, 'object');
    assert.equal(Object.keys(env.windowObj.userPreloadMarker).length, 0);
    // First mount sets data-ag-ext-qb-flex="1" on block sidebarParent
    assert.equal(env.sidebarParent.getAttribute('data-ag-ext-qb-flex'), '1');

    // Trigger second mount/render pass: must NOT strip data-ag-ext-qb-flex="1" when CSS made it flex
    const gptBtn = env.documentObj.getElementById('ag-ext-quota-gpt')?.querySelector('.ag-ext-btn');
    assert.ok(gptBtn);
    // Simulate re-render via polling or click
    env.sidebarParent.querySelector('.ag-ext-btn');
    assert.equal(env.sidebarParent.getAttribute('data-ag-ext-qb-flex'), '1');
    // Force syncTimer tick
    for (const it of env.intervals) {
      if (it.ms === 450) it.fn();
    }
    assert.equal(env.sidebarParent.getAttribute('data-ag-ext-qb-flex'), '1');
  } finally {
    env.teardown();
  }
});

function collectText(node) {
  let s = (node.textContent || '') + ' ';
  for (const c of node.children || []) s += collectText(c);
  return s;
}

test('frontend bar recomputes offline cached card expiry live and uses usedAt in history', async () => {
  const NOW = Date.parse('2026-08-01T12:00:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: false },
      resetCards: [
        {
          id: 'expired-cached',
          label: 'Past Card',
          type: 'full_reset',
          status: 'active',
          expired: false, // stale offline flag!
          urgency: 'crit',
          remainingMs: 1000,
          expiresAt: new Date(NOW - 60_000).toISOString(),
        },
        {
          id: 'used-card',
          label: 'Used Card',
          type: 'full_reset',
          status: 'used',
          expired: false,
          urgency: 'none',
          usedAt: '2026-07-31T02:15:00.000Z',
          expiresAt: '2026-08-10T10:30:00.000Z',
        },
      ],
    },
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });

  try {
    const gptBtn = env.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn');
    gptBtn.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    const serialized = collectText(tt);
    assert.ok(!serialized.includes('标记已用'), 'expired offline card must not offer 标记已用');
    assert.ok(serialized.includes('暂无可用重置卡'));

    // Expand history and verify usedAt is shown instead of expiresAt
    const histBtn = tt.querySelectorAll('.ag-ext-btn-xs').find((b) => b.textContent.includes('历史'));
    assert.ok(histBtn);
    histBtn.dispatch('click');
    const afterHist = collectText(tt);
    assert.ok(afterHist.includes('已使用'));
    const dUsed = new Date('2026-07-31T02:15:00.000Z');
    const expectedUsedClock = `${String(dUsed.getMonth() + 1).padStart(2, '0')}/${String(dUsed.getDate()).padStart(2, '0')} ${String(dUsed.getHours()).padStart(2, '0')}:${String(dUsed.getMinutes()).padStart(2, '0')}`;
    assert.ok(afterHist.includes(expectedUsedClock), `expected usedAt clock ${expectedUsedClock} in tooltip`);
  } finally {
    env.teardown();
  }
});

test('frontend bar preserves add-card form draft on poll, closes form on save, repositions tooltip, and surfaces action errors', async () => {
  const NOW = Date.parse('2026-08-01T12:00:00.000Z');
  let patchFails = true;
  const cardsState = [
    {
      id: 'active-1',
      label: 'Active Card',
      type: 'full_reset',
      status: 'active',
      expired: false,
      urgency: 'ok',
      expiresAt: new Date(NOW + 5 * 86400_000).toISOString(),
    },
  ];
  const env = bootBar({
    nowMs: NOW,
    cachedQuota: { ok: true, gpt: { ok: true, rem5h: 80, rem7d: 60 }, opc: { ok: false }, resetCards: cardsState },
    fetchImpl: async (url, opts) => {
      if (opts?.method === 'PATCH' && patchFails) {
        return { ok: false, status: 500, json: async () => ({ error: 'reset_cards_locked' }) };
      }
      if (opts?.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ ok: true, cards: cardsState }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, gpt: { ok: true, rem5h: 79, rem7d: 60 }, opc: { ok: false }, resetCards: cardsState }),
      };
    },
  });

  try {
    const gptBtn = env.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn');
    gptBtn.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    const initialTop = tt.style.top;

    // 1. Mark-used failure surfaces error instead of swallowing silently
    const useBtn = tt.querySelectorAll('.ag-ext-btn-xs').find((b) => b.textContent === '标记已用');
    assert.ok(useBtn);
    useBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(collectText(tt).includes('reset_cards_locked'));

    // 2. Open add form -> tooltip repositions (top changes as height increases)
    const addBtn = tt.querySelectorAll('.ag-ext-btn-xs').find((b) => b.textContent.includes('添加重置卡'));
    assert.ok(addBtn);
    addBtn.dispatch('click');
    assert.notEqual(tt.style.top, initialTop, 'expanding add form should reposition tooltip');

    // Type draft into label input and focus it -> background 60s poll must NOT wipe draft OR drop focus
    const inputs = tt.querySelectorAll('.ag-ext-input');
    const labelInput = inputs[0];
    labelInput.value = 'My Custom Draft';
    labelInput.dispatch('input');
    labelInput.focus();
    assert.equal(env.documentObj.activeElement, labelInput);

    for (const it of env.intervals) {
      if (it.ms === 60_000) it.fn();
    }
    await new Promise((r) => setTimeout(r, 20));

    const labelAfterPoll = tt.querySelectorAll('.ag-ext-input')[0];
    assert.equal(labelAfterPoll?.value, 'My Custom Draft');
    assert.equal(env.documentObj.activeElement, labelInput, '60s poll must keep activeElement focused');

    // 3. Failed save (503 reset_cards_locked) reopens form with draft intact and surfaces error
    patchFails = false; // POST below will fail on first try
    cardsState._failPostOnce = true;
    // Actually trigger POST via a dedicated test below; verify save works here then cover expired cache + failed POST
    const saveBtn = tt.querySelectorAll('.ag-ext-btn-xs').find((b) => b.textContent === '保存');
    assert.ok(saveBtn);
    saveBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tt.querySelectorAll('.ag-ext-rc-form').length, 0);
  } finally {
    env.teardown();
  }
});

test('frontend bar drops >24h expired localStorage cache and preserves add-card draft when POST fails', async () => {
  const NOW = Date.parse('2026-08-01T12:00:00.000Z');
  const HOUR = 3600 * 1000;
  let postShouldFail = true;
  const env = bootBar({
    nowMs: NOW,
    cachedQuota: {
      ok: true,
      cachedAt: NOW - 25 * HOUR,
      gpt: { ok: true, rem5h: 88, rem7d: 77 },
      opc: { ok: false },
      resetCards: [],
    },
    fetchImpl: async (_url, opts) => {
      if (opts?.method === 'POST' && postShouldFail) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: 'reset_cards_locked' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          fetchedAt: new Date(NOW).toISOString(),
          gpt: { ok: false, error: 'unavailable' },
          opc: { ok: false },
          resetCards: [],
        }),
      };
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 20));
    // Expired 25h cache must NOT stay displayed as 88% when live probe is unavailable
    assert.equal(collectText(env.sidebarParent).includes('88%'), false);

    // Open tooltip + add form, enter draft, submit while server returns 503 -> form stays open with draft + error
    const gptBtn = env.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn');
    gptBtn.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    tt.querySelectorAll('.ag-ext-btn-xs').find((b) => b.textContent.includes('添加重置卡')).dispatch('click');
    const inputs = tt.querySelectorAll('.ag-ext-input');
    inputs[0].value = 'Draft Surviving 503';
    inputs[0].dispatch('input');
    inputs[2].value = 'keep note';
    inputs[2].dispatch('input');
    tt.querySelectorAll('.ag-ext-btn-xs').find((b) => b.textContent === '保存').dispatch('click');
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(tt.querySelectorAll('.ag-ext-rc-form').length, 1);
    assert.ok(collectText(tt).includes('reset_cards_locked'));
    assert.equal(tt.querySelectorAll('.ag-ext-input')[0]?.value, 'Draft Surviving 503');
    assert.equal(tt.querySelectorAll('.ag-ext-input')[2]?.value, 'keep note');
  } finally {
    env.teardown();
  }
});

test('OPC Zen detail card shows only 今日 Step and 今日 Token with singular technical nouns and full 8-digit tokens', async () => {
  const NOW = Date.parse('2026-12-16T06:00:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: {
        ok: true,
        rem5h: 50,
        rem7d: 40,
        go: { ok: false },
        zen: {
          ok: true,
          dailyRequests: 9,
          weeklyRequests: 11,
          monthlyRequests: 22,
          todaySteps: 1234,
          todayTokens: 18568221,
        },
      },
      resetCards: [],
    },
  });
  try {
    const opcBtn = env.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn');
    opcBtn.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    const text = collectText(tt);
    assert.ok(text.includes('今日 Step'), 'should show singular 今日 Step');
    assert.ok(!text.includes('今日 Steps'), 'Chinese UI must not use plural Steps');
    assert.ok(text.includes('1,234'), 'should format daily steps');
    assert.ok(text.includes('今日 Token'), 'should show singular 今日 Token');
    assert.ok(!text.includes('今日 Tokens'), 'Chinese UI must not use plural Tokens');
    assert.ok(text.includes('18,568,221'), 'should format full token count');
    assert.ok(!text.includes('今日请求'));
    assert.ok(!text.includes('本周请求'));
    assert.ok(!text.includes('本月请求'));
    assert.ok(!text.includes('步数'), 'must never translate Steps to 步数');
    const zenGrid = tt.querySelector('.ag-ext-zen-grid');
    assert.ok(zenGrid);
    assert.equal(zenGrid.querySelectorAll('.ag-ext-zen-cell').length, 2);
  } finally {
    env.teardown();
  }
});

test('OPC Zen detail card uses plural Today Steps / Today Tokens in English mode', async () => {
  const NOW = Date.parse('2026-12-16T06:00:00.000Z');
  const env = bootBar({
    lang: 'en',
    nowMs: NOW,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: {
        ok: true,
        rem5h: 50,
        rem7d: 40,
        go: { ok: false },
        zen: {
          ok: true,
          todaySteps: 1234,
          todayTokens: 18568221,
        },
      },
      resetCards: [],
    },
  });
  try {
    const opcBtn = env.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn');
    opcBtn.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    const text = collectText(tt);
    assert.ok(text.includes('Today Steps'), 'English mode should keep Today Steps');
    assert.ok(text.includes('Today Tokens'), 'English mode should keep Today Tokens');
    assert.ok(!text.includes('今日 Step'), 'English mode must not show Chinese labels');
    assert.ok(!text.includes('今日 Token'), 'English mode must not show Chinese labels');
  } finally {
    env.teardown();
  }
});

test('CSS lays out Zen detail cells in a single non-wrapping column', () => {
  const css = fs.readFileSync(BAR_CSS_PATH, 'utf8');
  assert.match(css, /#ag-ext-quota-tooltip \.ag-ext-zen-grid\s*\{[^}]*display:\s*flex/);
  assert.match(css, /#ag-ext-quota-tooltip \.ag-ext-zen-grid\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css, /#ag-ext-quota-tooltip \.ag-ext-zen-cell \.ag-ext-detail-k\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /#ag-ext-quota-tooltip \.ag-ext-zen-cell \.ag-ext-detail-k\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(css, /#ag-ext-quota-tooltip \.ag-ext-zen-cell \.ag-ext-detail-v\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.ag-ext-temp-reset-dot\s*\{/);
  assert.match(css, /\.ag-ext-agy-companion-pill\s*\{/);
  assert.match(css, /\.ag-ext-temp-reset-card\s*\{/);
});

test('GPT temporary reset pill and popover card show when active and hide when expired or null', async () => {
  const NOW = Date.parse('2026-12-16T06:00:00.000Z');
  const HOUR = 3600 * 1000;
  const upcomingGpt = (deadlineAt) => ({
    id: 'gpt-reset-1',
    platform: 'codex',
    type: 'direct_reset',
    status: 'announced',
    timingText: '今晚 20:00',
    summaryZh: '官方临时重置预告',
    sourceText: '今晚将执行一次临时重置。',
    sourceUrl: 'https://x.com/thsottiaux/status/900',
    shortLabelZh: '今20:00',
    shortLabelEn: 'Today 20:00',
    deadlineAt,
  });
  const makeQuota = (gptUpcoming) => ({
    ok: true,
    gpt: { ok: true, rem5h: 80, rem7d: 60 },
    opc: { ok: false },
    resetCards: [],
    upcomingResets: { gpt: gptUpcoming, agy: null },
  });

  const env = bootBar({
    nowMs: NOW,
    cachedQuota: makeQuota(upcomingGpt('2026-12-16T12:00:00.000Z')),
  });
  try {
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    // Default prefs are bar style; switch to compact row to validate micro-pill rendering.
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    const pill = gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]');
    assert.ok(pill, 'active GPT upcoming reset must render a ⚡ pill');
    assert.ok(pill.className.split(/\s+/).includes('ag-ext-temp-reset-dot'));
    // Compact sidebar row renders the ⚡ micro-pill only; full label lives in data-short-label/aria-label (never native title).
    assert.equal(pill.textContent, '⚡');
    assert.equal(pill.getAttribute('data-compact-pill'), '1');
    assert.equal(pill.getAttribute('data-short-label'), '今20:00');
    assert.equal(pill.getAttribute('title'), null);
    assert.ok(String(pill.getAttribute('aria-label') || '').includes('今晚 20:00'));
    assert.ok(String(pill.getAttribute('aria-label') || '').includes('官方临时重置预告'));

    gptWrap.querySelector('.ag-ext-btn').dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    const text = collectText(tt);
    assert.ok(text.includes('官方临时重置预告'));
    assert.ok(text.includes('今晚 20:00'));
    // Temp-reset popover is slimmed down to heading + timing line; full details live in Quota Hub Reset Monitor.
    assert.equal(text.includes('今晚将执行一次临时重置。'), false);
    const card = tt.querySelector('.ag-ext-temp-reset-card');
    assert.ok(card);
    assert.equal(card.children.length, 2, 'temp-reset card renders only heading + timing line');
    assert.ok(card.children[0].className.split(/\s+/).includes('ag-ext-temp-reset-head'));
    assert.deepEqual(card.children[1].className.split(/\s+/), ['ag-ext-temp-reset-timing']);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-link'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-summary'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-source'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-scope'), null);
    assert.equal(card.querySelectorAll('a').length, 0, 'slimmed popover card must not render a source link');
  } finally {
    env.teardown();
  }

  const expiredEnv = bootBar({
    nowMs: NOW,
    cachedQuota: makeQuota(upcomingGpt(new Date(NOW - 1000).toISOString())),
  });
  try {
    const gptWrap = expiredEnv.documentObj.getElementById('ag-ext-quota-gpt');
    assert.equal(gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]'), null);
  } finally {
    expiredEnv.teardown();
  }

  const nullEnv = bootBar({ nowMs: NOW, cachedQuota: makeQuota(null) });
  try {
    const gptWrap = nullEnv.documentObj.getElementById('ag-ext-quota-gpt');
    assert.equal(gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]'), null);
  } finally {
    nullEnv.teardown();
  }
});

test('AGY companion pill mounts for upcoming direct_reset, opens AGY popover, and cleans up without touching QUOTA_BAR_PRO', async () => {
  const NOW = Date.parse('2026-12-16T06:00:00.000Z');
  const HOUR = 3600 * 1000;
  const upcomingAgy = {
    id: 'agy-reset-1',
    platform: 'antigravity',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 16:00',
    summaryZh: 'Antigravity 额度即将临时重置',
    sourceText: 'Antigravity 将临时重置额度。',
    sourceUrl: 'https://x.com/_mohansolo/status/2',
    shortLabelZh: '明16:00',
    shortLabelEn: 'Tmr 16:00',
    deadlineAt: '2026-12-17T08:00:00.000Z',
  };
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: false },
      resetCards: [],
      upcomingResets: { gpt: null, agy: upcomingAgy },
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    assert.ok(agyWrap);
    const thirdPartyChild = agyWrap.querySelector('[data-ag-ext-test-third-party="1"]');
    assert.ok(thirdPartyChild);
    const pill = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.ok(pill, 'AGY companion pill should mount');
    assert.equal(pill.parentElement, agyWrap);
    assert.equal(pill.getAttribute('data-ag-ext-quota-ui'), '1');
    assert.equal(pill.getAttribute('data-ag-ext-temp-reset'), 'agy');
    assert.ok(pill.className.split(/\s+/).includes('ag-ext-agy-companion-pill'));
    assert.ok(pill.textContent.includes('⚡明16:00'));
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-host'), '1');
    assert.equal(pill.getAttribute('title'), null);
    assert.ok(String(pill.getAttribute('aria-label') || '').includes('Antigravity 官方临时重置预告'));
    assert.equal(String(pill.getAttribute('aria-label') || '').includes('AGY'), false);

    pill.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    assert.equal(tt.getAttribute('data-open'), '1');
    const text = collectText(tt);
    assert.ok(text.includes('Antigravity 官方临时重置预告'));
    assert.ok(text.includes('明天 16:00'));
    assert.equal(text.includes('Antigravity 将临时重置额度。'), false);
    assert.equal(text.includes('AGY 官方临时重置预告'), false);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-link'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-summary'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-source'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-scope'), null);

    env.teardown();
    assert.equal(env.documentObj.getElementById('ag-ext-agy-temp-reset-pill'), null);
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-host'), null);
    assert.equal(agyWrap.querySelector('[data-ag-ext-test-third-party="1"]'), thirdPartyChild);
    assert.equal(agyWrap.children.length, 1, 'third-party AGY children must remain intact');
  } finally {
    env.teardown();
  }

  const noUpcomingEnv = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: false },
      resetCards: [],
      upcomingResets: {
        gpt: null,
        agy: { ...upcomingAgy, deadlineAt: new Date(NOW - 1000).toISOString() },
      },
    },
  });
  try {
    const agyWrap = noUpcomingEnv.documentObj.getElementById('ag-sidebar-quota-wrap');
    assert.equal(noUpcomingEnv.documentObj.getElementById('ag-ext-agy-temp-reset-pill'), null);
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-host'), null);
  } finally {
    noUpcomingEnv.teardown();
  }
});

test('upcoming reset recomputes GMT+8 relative label across midnight, closes pinned AGY tooltip on expiry, and updates even when quota probes fail', async () => {
  // 2026-12-19 23:50 GMT+8 -> deadline 2026-12-20 08:00 GMT+8 ("明08:00")
  let currentNow = Date.parse('2026-12-19T15:50:00.000Z');
  const deadlineIso = '2026-12-20T00:00:00.000Z';
  const upcomingAgy = {
    id: 'agy-midnight',
    platform: 'antigravity',
    type: 'direct_reset',
    status: 'announced',
    scope: 'Pro',
    summaryZh: '跨日预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: deadlineIso,
    windowFromAt: '2026-12-19T18:00:00.000Z',
    windowThroughAt: deadlineIso,
  };
  let fetchPayload = {
    ok: true,
    fetchedAt: new Date(currentNow).toISOString(),
    gpt: { ok: false, error: 'offline' },
    opc: { ok: false },
    resetCards: [],
    upcomingResets: { gpt: null, agy: upcomingAgy },
  };
  const env = bootBar({
    nowMs: currentNow,
    withAgyWrap: true,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => fetchPayload }),
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: false },
      resetCards: [],
      upcomingResets: { gpt: null, agy: null },
    },
  });
  try {
    // Allow initial fetchQuota to merge upcomingResets even though gpt/opc probes returned ok:false
    await new Promise((r) => setTimeout(r, 15));
    const pill = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.ok(pill, 'upcomingResets should update even when quota probes fail');
    assert.equal(pill.textContent, '⚡明08:00');
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-style'), 'bar');
    assert.equal(pill.getAttribute('data-compact-pill'), null);
    assert.equal(pill.textContent, '⚡明08:00');
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-style'), 'compact');
    assert.equal(pill.getAttribute('data-compact-pill'), '1');
    assert.equal(pill.textContent, '⚡');
    assert.equal(pill.getAttribute('data-short-label'), '明08:00');
    assert.equal(pill.getAttribute('title'), null);
    assert.ok(String(pill.getAttribute('aria-label') || '').includes('Antigravity 官方临时重置预告'));
    assert.ok(String(pill.getAttribute('aria-label') || '').includes('明08:00') || String(pill.getAttribute('aria-label') || '').includes('08:00'));

    // Click to pin AGY popover and verify slim heading + structured GMT+8 timing line (scope/summary removed)
    pill.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.equal(tt.getAttribute('data-open'), '1');
    const ttText = collectText(tt);
    assert.ok(ttText.includes('北京时间 12/20 02:00–08:00'));
    assert.equal(ttText.includes('适用范围：Pro'), false);
    assert.equal(ttText.includes('跨日预告'), false);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-scope'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-summary'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-source'), null);
    assert.equal(tt.querySelector('.ag-ext-temp-reset-link'), null);

    // Advance clock past GMT+8 midnight (2026-12-20 00:05 GMT+8) -> data-short-label flips live to 今08:00
    env.setNow(Date.parse('2026-12-19T16:05:00.000Z'));
    env.runSyncTick();
    const compactPill = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.equal(compactPill?.textContent, '⚡');
    assert.equal(compactPill?.getAttribute('data-compact-pill'), '1');
    assert.equal(compactPill?.getAttribute('data-short-label'), '今08:00');
    assert.equal(compactPill?.getAttribute('title'), null);
    assert.ok(String(compactPill?.getAttribute('aria-label') || '').includes('今08:00') || String(compactPill?.getAttribute('aria-label') || '').includes('08:00'));

    // Advance clock past deadline -> pill removes AND pinned AGY tooltip closes cleanly
    env.setNow(Date.parse('2026-12-20T00:05:00.000Z'));
    env.runSyncTick();
    assert.equal(env.documentObj.getElementById('ag-ext-agy-temp-reset-pill'), null);
    assert.notEqual(env.documentObj.getElementById('ag-ext-quota-tooltip')?.getAttribute('data-open'), '1');
  } finally {
    env.teardown();
  }

  // Verify CSS reserves clearance for the 16px AGY icon and disables pointer-events in drag states
  const css = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'external-quota-bar.css'), 'utf8');
  assert.match(css, /\.ag-ext-agy-companion-pill[\s\S]*right:\s*28px/);
  assert.match(css, /\.ag-qb-compact-text[\s\S]*padding-right:\s*28px/);
  assert.match(css, /#ag-ext-drag-ghost\s+\.ag-ext-agy-companion-pill[\s\S]*pointer-events:\s*none\s*!important/);
});

test('regression: compact temp-reset micro-pill shows ⚡ only while full label lives in data-short-label/aria-label; bar style keeps full label', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const deadlineIso = '2026-12-20T00:00:00.000Z';
  const upcomingGpt = {
    id: 'gpt-compact-1',
    platform: 'codex',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: deadlineIso,
  };
  const upcomingAgy = {
    id: 'agy-compact-1',
    platform: 'antigravity',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: deadlineIso,
  };
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: false },
      resetCards: [],
      upcomingResets: { gpt: upcomingGpt, agy: upcomingAgy },
    },
  });
  try {
    // Default bar style keeps the full ⚡明08:00 label on both Codex and Antigravity pills.
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const gptBarPill = gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]');
    assert.ok(gptBarPill, 'bar Codex card must render the upcoming reset pill');
    assert.equal(gptBarPill.textContent, '⚡明08:00');
    assert.equal(gptBarPill.getAttribute('data-compact-pill'), null);
    assert.equal(gptBarPill.getAttribute('data-short-label'), '明08:00');
    assert.equal(gptBarPill.getAttribute('title'), null);
    assert.ok(String(gptBarPill.getAttribute('aria-label') || '').includes('明08:00'));
    assert.ok(String(gptBarPill.getAttribute('aria-label') || '').includes('官方临时重置预告'));

    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    const agyPill = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.ok(agyPill);
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-style'), 'bar');
    assert.equal(agyPill.getAttribute('data-compact-pill'), null);
    assert.equal(agyPill.getAttribute('data-short-label'), '明08:00');
    assert.equal(agyPill.textContent, '⚡明08:00');
    assert.equal(agyPill.getAttribute('title'), null);
    assert.ok(String(agyPill.getAttribute('aria-label') || '').includes('Antigravity 官方临时重置预告'));
    assert.ok(String(agyPill.getAttribute('aria-label') || '').includes('明08:00'));

    // Compact style shrinks both Codex and Antigravity pills to pure ⚡ micro-pills.
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    const gptCompactPill = gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]');
    assert.ok(gptCompactPill, 'compact Codex row must render the upcoming reset micro-pill');
    assert.equal(gptCompactPill.textContent, '⚡');
    assert.equal(gptCompactPill.getAttribute('data-compact-pill'), '1');
    assert.equal(gptCompactPill.getAttribute('data-short-label'), '明08:00');
    assert.equal(gptCompactPill.getAttribute('title'), null);
    assert.ok(String(gptCompactPill.getAttribute('aria-label') || '').includes('明08:00'));

    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-style'), 'compact');
    assert.equal(agyPill.getAttribute('data-compact-pill'), '1');
    assert.equal(agyPill.getAttribute('data-short-label'), '明08:00');
    assert.equal(agyPill.textContent, '⚡');
    assert.equal(agyPill.getAttribute('title'), null);
    assert.ok(String(agyPill.getAttribute('aria-label') || '').includes('明08:00'));
  } finally {
    env.teardown();
  }

  // Review regression: vague upstream timingText ("明天") must still include exact live GMT+8 clock time in aria-label.
  const vagueEnv = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 100, rem7d: 100 },
      opc: { ok: false },
      resetCards: [{ id: 'rc-1', status: 'active', expiresAt: '2026-12-26T05:06:00.000Z', label: 'Full Reset' }],
      upcomingResets: {
        gpt: { ...upcomingGpt, timingText: '明天' },
        agy: { ...upcomingAgy, timingText: '约3小时后' },
      },
    },
  });
  try {
    vagueEnv.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    vagueEnv.runSyncTick();
    const gptPill = vagueEnv.documentObj.getElementById('ag-ext-quota-gpt').querySelector('[data-ag-ext-temp-reset="gpt"]');
    const agyPill = vagueEnv.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.equal(gptPill.textContent, '⚡');
    assert.equal(gptPill.getAttribute('title'), null);
    assert.ok(String(gptPill.getAttribute('aria-label') || '').includes('08:00'), 'vague timingText must still expose exact live clock time in Codex aria-label');
    assert.equal(agyPill.textContent, '⚡');
    assert.equal(agyPill.getAttribute('title'), null);
    assert.ok(String(agyPill.getAttribute('aria-label') || '').includes('08:00'), 'vague timingText must still expose exact live clock time in AGY aria-label');
  } finally {
    vagueEnv.teardown();
  }
});

test('regression: compact sidebar rows use vendor SVG icons instead of GPT/OPC text and CSS prevents clipping', () => {
  const env = bootBar({
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    // Default bar style renders a card brand with a 13px official platform icon + formal name.
    // Codex uses multicolor data:image/svg+xml <img>; OpenCode uses monochrome inline <svg>.
    for (const [wrapId, brand, formal] of [
      ['ag-ext-quota-gpt', 'gpt', 'Codex'],
      ['ag-ext-quota-opc', 'opc', 'OpenCode'],
    ]) {
      const wrap = env.documentObj.getElementById(wrapId);
      const cardBrand = wrap.querySelector('.ag-ext-card-brand');
      assert.ok(cardBrand, `${brand} bar card must render .ag-ext-card-brand`);
      const brandIcon = cardBrand.querySelector('.ag-ext-brand-icon');
      assert.ok(brandIcon);
      assert.equal(brandIcon.getAttribute('data-brand'), brand);
      assert.equal(brandIcon.getAttribute('title'), null);
      assert.equal(brandIcon.style.width, '13px');
      assert.equal(brandIcon.style.height, '13px');
      if (brand === 'gpt') {
        const cardImg = brandIcon.children.find((c) => c.tagName === 'IMG');
        assert.ok(cardImg, 'Codex multicolor platform icon must render as data-URI <img>');
        assert.equal(cardImg.className, 'ag-ext-brand-img');
        assert.ok(String(cardImg.getAttribute('src') || '').startsWith('data:image/svg+xml;charset=utf-8,'));
      } else {
        const cardSvg = brandIcon.children.find((c) => c.tagName === 'SVG');
        assert.ok(cardSvg);
        assert.equal(cardSvg.getAttribute('viewBox'), '0 0 24 24');
      }
      assert.ok(collectText(cardBrand).includes(formal));
      assert.equal(wrap.querySelector('.ag-ext-code-label'), null);
    }

    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    for (const [wrapId, brand, formal] of [
      ['ag-ext-quota-gpt', 'gpt', 'Codex'],
      ['ag-ext-quota-opc', 'opc', 'OpenCode'],
    ]) {
      const wrap = env.documentObj.getElementById(wrapId);
      const btn = wrap.querySelector('.ag-ext-btn');
      assert.equal(btn.getAttribute('data-style'), 'compact');
      const ringBtn = wrap.querySelector('.ag-ext-compact-ring-btn');
      assert.ok(ringBtn);
      assert.equal(ringBtn.getAttribute('title'), null, 'compact ring button must never set native title');
      assert.ok(String(ringBtn.getAttribute('aria-label') || '').includes(formal));
      const icon = wrap.querySelector(`[data-brand="${brand}"]`);
      assert.ok(icon, `${brand} compact row needs vendor icon instead of text label`);
      assert.ok(icon.className.split(/\s+/).includes('ag-ext-brand-icon'));
      assert.equal(icon.getAttribute('title'), null, 'compact vendor icon must never set native title');
      assert.equal(icon.style.width, '16px');
      assert.equal(icon.style.height, '16px');
      if (brand === 'gpt') {
        const img = icon.children.find((c) => c.tagName === 'IMG');
        assert.ok(img, 'Codex compact icon must render as multicolor <img>');
        assert.equal(img.className, 'ag-ext-brand-img');
        assert.ok(String(img.getAttribute('src') || '').startsWith('data:image/svg+xml;charset=utf-8,'));
      } else {
        const svg = icon.children.find((c) => c.tagName === 'SVG');
        assert.ok(svg, 'OpenCode compact icon must contain an inline SVG');
        assert.equal(svg.getAttribute('class'), 'ag-ext-brand-svg');
        assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
        assert.ok(svg.children.some((c) => c.tagName === 'PATH'));
      }
      assert.ok(String(btn.getAttribute('aria-label')).startsWith(formal));
      assert.equal(wrap.querySelector('.ag-ext-code-label'), null);
      const rowText = collectText(wrap);
      assert.equal(rowText.includes('GPT'), false, 'compact GPT row must not show bare GPT text');
      assert.equal(rowText.includes('OPC'), false, 'compact OPC row must not show bare OPC text');
    }
    auto: {
      // OPC icon carries the two-path mark including fill-opacity 0.4.
      const opcIcon = env.documentObj.getElementById('ag-ext-quota-opc').querySelector('[data-brand="opc"]');
      const svg = opcIcon.children.find((c) => c.tagName === 'SVG');
      assert.equal(svg.children.length, 2);
      assert.equal(svg.children[0].getAttribute('fill-opacity'), '0.4');
      assert.equal(svg.getAttribute('fill'), 'none');
    }
  } finally {
    env.teardown();
  }

  const css = fs.readFileSync(BAR_CSS_PATH, 'utf8');
  const compactBlock = (css.match(/\.ag-ext-wrap \.ag-ext-compact-text\s*\{[^}]*\}/) || [''])[0];
  assert.ok(compactBlock.length > 0, 'compact text block must exist');
  assert.match(compactBlock, /flex:\s*1 0 auto/);
  assert.match(compactBlock, /min-width:\s*max-content/);
  assert.match(compactBlock, /gap:\s*5px/);
  assert.match(compactBlock, /overflow:\s*visible/);
  assert.match(compactBlock, /white-space:\s*nowrap/);
  assert.equal(/text-overflow:\s*ellipsis/.test(compactBlock), false);
  assert.match(css, /\.ag-ext-wrap \.ag-ext-provider-tag\s*\{[^}]*gap:\s*3px/);
  assert.match(css, /\.ag-ext-brand-icon\s*\{[^}]*width:\s*16px[^}]*height:\s*16px/);
  assert.match(css, /\.ag-ext-card-brand \.ag-ext-brand-icon\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/);
  assert.match(css, /\.ag-ext-brand-svg\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/);
  assert.match(css, /\.ag-ext-brand-icon\[data-brand="agy"\]\s*\{[^}]*color:\s*#4285f4/);
  assert.match(css, /\.ag-ext-brand-icon\[data-brand="gpt"\]\s*\{[^}]*color:\s*var\(--ag-qb-text, #2C2A29\)/);
  assert.match(css, /\.ag-ext-brand-icon\[data-brand="opc"\]\s*\{[^}]*color:\s*var\(--primary, var\(--ag-qb-ok, #256847\)\)/);
  assert.match(css, /\.ag-ext-wrap \.ag-ext-rc-mini-dot\s*\{[^}]*padding:\s*0 3\.5px/);

  const barJs = fs.readFileSync(BAR_JS_PATH, 'utf8');
  assert.match(barJs, /BRAND_LOGO_FALLBACKS/);
  assert.match(barJs, /ag_ext_brand_logos_v1/);
  assert.match(barJs, /--ag-ext-agy-logo-url/);

  const agyAfterBlock = (css.match(/html body #ag-sidebar-quota-wrap:not\(\[data-compact="1"\]\) #ag-sidebar-quota-btn\[data-style="compact"\]::after[\s\S]*?\n\}/) || [''])[0];
  assert.ok(agyAfterBlock.length > 0, 'AGY compact ::after rule must exist');
  assert.match(agyAfterBlock, /content:\s*'' !important/);
  assert.match(agyAfterBlock, /width:\s*16px !important/);
  assert.match(agyAfterBlock, /min-width:\s*16px !important/);
  assert.match(agyAfterBlock, /max-width:\s*16px !important/);
  assert.match(agyAfterBlock, /height:\s*16px !important/);
  assert.match(agyAfterBlock, /var\(--ag-ext-agy-logo-url,\s*url\("data:image\/svg\+xml;charset=utf-8,/);
  assert.match(agyAfterBlock, /center \/ 16px 16px no-repeat !important/);
  assert.match(agyAfterBlock, /opacity:\s*1 !important/);
  assert.equal(/background:\s*transparent !important/.test(agyAfterBlock), false);
  assert.equal(/viewBox%3D'2%202%2036%2036'/.test(agyAfterBlock), false, 'AGY ::after must not use legacy Gemini sparkle SVG');

  const agyBeforeBlock = (css.match(/html body #ag-sidebar-quota-wrap:not\(\[data-compact="1"\]\) #ag-sidebar-quota-btn:not\(\[data-style="compact"\]\)::before[\s\S]*?\n\}/) || [''])[0];
  assert.ok(agyBeforeBlock.length > 0, 'AGY non-compact ::before rule must exist');
  assert.match(agyBeforeBlock, /content:\s*'Antigravity' !important/);
  assert.match(agyBeforeBlock, /display:\s*inline-flex !important/);
  assert.match(agyBeforeBlock, /align-items:\s*center !important/);
  assert.match(agyBeforeBlock, /padding-left:\s*17px !important/);
  assert.match(agyBeforeBlock, /min-height:\s*14px !important/);
  assert.match(agyBeforeBlock, /var\(--ag-ext-agy-logo-url,\s*url\("data:image\/svg\+xml;charset=utf-8,/);
  assert.equal(/viewBox%3D'2%202%2036%2036'/.test(agyBeforeBlock), false, 'AGY ::before must not use legacy Gemini sparkle SVG');
  assert.match(agyBeforeBlock, /left center \/ 13px 13px no-repeat !important/);
  assert.equal(/background:\s*transparent !important/.test(agyBeforeBlock), false);

  assert.match(css, /\.ag-ext-temp-reset-dot\[data-compact-pill="1"\]\s*\{[^}]*min-width:\s*15px[^}]*max-width:\s*24px[^}]*padding:\s*0 3px/);
  assert.match(css, /#ag-sidebar-quota-wrap\[data-ag-ext-agy-host="1"\]\[data-ag-ext-agy-style="compact"\] #ag-sidebar-quota-btn\[data-style="compact"\] \.ag-qb-compact-text,\s*\n\.ag-ext-drag-ghost\[data-ag-ext-ghost-key="agy"\]\[data-ag-ext-agy-host="1"\]\[data-ag-ext-agy-style="compact"\] \[data-style="compact"\] \.ag-qb-compact-text\s*\{[^}]*padding-right:\s*28px/);
  assert.match(css, /\.ag-ext-agy-companion-pill\s*\{[^}]*right:\s*28px/);
  assert.match(css, /body\[data-ag-ext-dragging="1"\] #ag-ext-quota-bridge\s*\{[^}]*display:\s*none !important[^}]*pointer-events:\s*none !important/);
  assert.match(css, /\.ag-ext-drag-ghost\[data-ag-ext-ghost-key="agy"\]:not\(\[data-compact="1"\]\) \[data-style="compact"\]::after/);
  assert.match(css, /\.ag-ext-drag-ghost\[data-ag-ext-ghost-key="agy"\]\[data-ag-ext-agy-host="1"\]:not\(\[data-ag-ext-agy-style="compact"\]\) \.ag-ext-agy-companion-pill\s*\{[^}]*top:\s*6px[^}]*right:\s*8px/);
  assert.match(agyBeforeBlock, /opacity:\s*1 !important/);
});

test('regression: sidebar popover titles use formal vendor names and stay text-only (no vendor icon in title wrap)', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const upcomingAgy = {
    id: 'agy-title-1',
    platform: 'antigravity',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 16:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明16:00',
    shortLabelEn: 'Tmr 16:00',
    deadlineAt: '2026-12-20T00:00:00.000Z',
  };
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 50, rem7d: 40 },
      resetCards: [],
      upcomingResets: { gpt: null, agy: upcomingAgy },
    },
  });
  try {
    for (const [wrapId, expected] of [
      ['ag-ext-quota-gpt', '模型配额'],
      ['ag-ext-quota-opc', '模型配额'],
    ]) {
      env.documentObj.getElementById(wrapId).querySelector('.ag-ext-btn').dispatch('click');
      const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
      assert.ok(tt, `${expected} popover must open`);
      const titleWrap = tt.querySelector('.ag-ext-tt-title-wrap');
      assert.ok(titleWrap);
      const titleEl = titleWrap.querySelector('.ag-ext-tt-title');
      assert.equal(titleEl.textContent, expected);
      assert.equal(titleWrap.querySelectorAll('.ag-ext-brand-icon').length, 0, `${expected} title wrap must be text-only`);
      assert.equal(titleWrap.querySelectorAll('svg').length, 0, `${expected} title wrap must not embed vendor SVG`);
      // Sidebar bar/ring card head (outside the popover) does carry the vendor brand icon.
      const rowBrand = env.documentObj.getElementById(wrapId).querySelector('.ag-ext-card-brand');
      assert.ok(rowBrand);
      assert.equal(rowBrand.querySelectorAll('.ag-ext-brand-icon').length, 1);
    }

    const agyPill = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.ok(agyPill);
    agyPill.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    const titleWrap = tt.querySelector('.ag-ext-tt-title-wrap');
    assert.equal(titleWrap.querySelector('.ag-ext-tt-title').textContent, 'Antigravity 官方临时重置');
    assert.equal(titleWrap.querySelector('.ag-ext-tier-badge').textContent, 'Antigravity');
    assert.equal(titleWrap.querySelectorAll('.ag-ext-brand-icon').length, 0);
    assert.equal(titleWrap.querySelectorAll('svg').length, 0);
    const text = collectText(tt);
    assert.ok(text.includes('Antigravity 官方临时重置预告'));
    assert.equal(text.includes('AGY 官方临时重置'), false);
  } finally {
    env.teardown();
  }
});

test('regression: all 3 compact sidebar rows share identical mirrored geometry with zero per-row badge divergence', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const upcomingGpt = {
    id: 'gpt-align-1',
    platform: 'codex',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: '2026-12-20T00:00:00.000Z',
  };
  const agyStyle = {
    height: 32,
    paddingLeft: '11px',
    paddingRight: '11px',
    gap: '8px',
    fontSize: '13px',
    fontWeight: '600',
    borderRadius: '9px',
  };
  const agyWrapStyle = {
    marginLeft: '4px',
    marginRight: '4px',
    paddingLeft: '2px',
    paddingRight: '2px',
  };
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: agyStyle,
    agyWrapStyle,
    agyRingWidth: 17,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [{ id: 'rc-align', status: 'active', expiresAt: new Date(NOW + 5 * 86400_000).toISOString(), label: 'Card' }],
      upcomingResets: { gpt: upcomingGpt, agy: null },
    },
  });
  try {
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = env.documentObj.getElementById('ag-ext-quota-opc');
    const gptBtn = gptWrap.querySelector('.ag-ext-btn');
    const opcBtn = opcWrap.querySelector('.ag-ext-btn');

    // Codex has BOTH an active temp-reset micro-pill AND an active reset-card badge; OpenCode has neither.
    assert.equal(gptWrap.querySelectorAll('.ag-ext-temp-reset-dot[data-compact-pill="1"]').length, 1);
    assert.equal(gptWrap.querySelectorAll('.ag-ext-rc-mini-dot').length, 1);
    assert.equal(opcWrap.querySelectorAll('.ag-ext-temp-reset-dot').length, 0);
    assert.equal(opcWrap.querySelectorAll('.ag-ext-rc-mini-dot').length, 0);

    for (const btn of [gptBtn, opcBtn]) {
      assert.equal(btn.style.height, '32px');
      assert.equal(btn.style.minHeight, '32px');
      assert.equal(btn.style.paddingLeft, '11px');
      assert.equal(btn.style.paddingRight, '11px');
      assert.equal(btn.style.gap, '8px');
      assert.equal(btn.style.fontSize, '13px');
      assert.equal(btn.style.fontWeight, '600');
      assert.equal(btn.style.borderRadius, '9px');
      const ringBtn = btn.parentElement.querySelector('.ag-ext-compact-ring-btn');
      assert.ok(ringBtn);
      assert.equal(ringBtn.style.width, '17px');
      assert.equal(ringBtn.style.height, '17px');
    }
    assert.deepEqual(
      [gptBtn.style.height, gptBtn.style.paddingLeft, gptBtn.style.paddingRight, gptBtn.style.gap, gptBtn.style.fontSize],
      [opcBtn.style.height, opcBtn.style.paddingLeft, opcBtn.style.paddingRight, opcBtn.style.gap, opcBtn.style.fontSize],
    );
    for (const wrap of [gptWrap, opcWrap]) {
      assert.equal(wrap.style.width, 'auto');
      assert.equal(wrap.style.marginLeft, '4px');
      assert.equal(wrap.style.marginRight, '4px');
      assert.equal(wrap.style.paddingLeft, '2px');
      assert.equal(wrap.style.paddingRight, '2px');
    }

    // Switching to bar style resets the mirrored wrapper horizontal styles.
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'bar' }));
    env.runSyncTick();
    for (const wrap of [gptWrap, opcWrap]) {
      assert.equal(wrap.style.width || '', '');
      assert.equal(wrap.style.marginLeft || '', '');
      assert.equal(wrap.style.marginRight || '', '');
      assert.equal(wrap.style.paddingLeft || '', '');
      assert.equal(wrap.style.paddingRight || '', '');
    }
  } finally {
    env.teardown();
  }

  // Fallback: when the real AGY compact button is not mounted, both companion rows mirror settings-button identically.
  const fallbackEnv = bootBar({
    nowMs: NOW,
    settingsStyle: { height: '30px', paddingLeft: '10px', paddingRight: '10px', gap: '6px', fontSize: '12px', fontWeight: '500', borderRadius: '7px' },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [{ id: 'rc-fb', status: 'active', expiresAt: new Date(NOW + 5 * 86400_000).toISOString(), label: 'Card' }],
      upcomingResets: { gpt: upcomingGpt, agy: null },
    },
  });
  try {
    fallbackEnv.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    fallbackEnv.runSyncTick();
    const gptBtn = fallbackEnv.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn');
    const opcBtn = fallbackEnv.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn');
    for (const btn of [gptBtn, opcBtn]) {
      assert.equal(btn.style.height, '30px');
      assert.equal(btn.style.paddingLeft, '10px');
      assert.equal(btn.style.paddingRight, '10px');
      assert.equal(btn.style.gap, '6px');
      assert.equal(btn.style.fontSize, '12px');
      assert.equal(btn.style.fontWeight, '500');
      assert.equal(btn.style.borderRadius, '7px');
    }
  } finally {
    fallbackEnv.teardown();
  }
});

test('regression: hover bridge seals the gap above the anchor row and sibling row hover is suppressed while popover is open', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const gptBtn = env.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn');
    const opcBtn = env.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn');
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    gptBtn._rect = { left: 20, top: 680, right: 250, bottom: 712, width: 230, height: 32 };
    opcBtn._rect = { left: 20, top: 716, right: 250, bottom: 748, width: 230, height: 32 };

    // Open unpinned Codex popover via hover intent.
    gptBtn.dispatch('mouseenter');
    assert.equal(env.pendingTimeouts(240).length, 1);
    env.runTimeouts(240);
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    assert.equal(tt.getAttribute('data-open'), '1');
    assert.ok(collectText(tt).includes('模型配额'));

    // Simulate the rendered tooltip sitting above the Codex row.
    tt._rect = { left: 20, top: 472, right: 338, bottom: 672, width: 318, height: 200 };
    env.dispatchWindowEvent('resize');

    const bridge = env.documentObj.getElementById('ag-ext-quota-bridge');
    assert.ok(bridge, 'hover bridge must mount while popover sits above anchor');
    assert.equal(bridge.parentElement, env.documentObj.body);
    assert.equal(bridge.getAttribute('data-ag-ext-quota-ui'), '1');
    assert.equal(bridge.style.position, 'fixed');
    assert.equal(bridge.style.zIndex, '2147483646');
    assert.equal(bridge.style.background, 'transparent');
    assert.equal(bridge.style.pointerEvents, 'auto');
    assert.equal(bridge.style.display, 'block');
    assert.equal(bridge.style.left, '20px');
    assert.equal(bridge.style.top, '670px');
    assert.equal(bridge.style.width, '318px');
    assert.equal(bridge.style.height, '12px');

    // Leaving the anchor schedules hover close; entering the bridge cancels it.
    gptBtn.dispatch('mouseleave');
    assert.equal(env.pendingTimeouts(180).length, 1);
    bridge.dispatch('mouseenter');
    assert.equal(env.pendingTimeouts(180).length, 0);
    env.runTimeouts(180);
    assert.equal(tt.getAttribute('data-open'), '1', 'bridge must keep open popover alive while traversing corridor');

    // AGY hover guard: hovering Antigravity while Codex popover is open must not dismiss/replace it or schedule AGY opening.
    agyWrap.dispatch('mouseenter');
    assert.equal(env.documentObj.body.getAttribute('data-ag-ext-agy-hover-wait'), '1');
    assert.equal(env.pendingTimeouts(240).length, 0, 'AGY hover wait must not release while sibling popover is open');
    env.runTimeouts(240);
    assert.equal(env.documentObj.body.getAttribute('data-ag-ext-agy-hover-wait'), '1');
    assert.equal(tt.getAttribute('data-open'), '1');
    assert.ok(collectText(tt).includes('模型配额'));
    assert.equal(collectText(tt).includes('Antigravity 官方临时重置'), false);

    // Pinned popover: sibling hover is ignored completely, even after delay.
    gptBtn.dispatch('click');
    assert.equal(env.documentObj.getElementById('ag-ext-quota-tooltip').getAttribute('data-open'), '1');
    const bridgePinned = env.documentObj.getElementById('ag-ext-quota-bridge');
    assert.ok(bridgePinned);
    opcBtn.dispatch('mouseenter');
    assert.equal(env.pendingTimeouts(240).length, 0);
    env.runTimeouts(240);
    assert.ok(collectText(env.documentObj.getElementById('ag-ext-quota-tooltip')).includes('模型配额'));
    assert.equal(collectText(env.documentObj.getElementById('ag-ext-quota-tooltip')).includes('OpenCode Go'), false);

    // Review regression: if upstream AGY sets data-open="1" while suppressed/pinned, syncTimer dismisses AGY instead of closing our popover.
    agyWrap.dispatch('mouseenter');
    const upstreamAgyTt = env.documentObj.createElement('div');
    upstreamAgyTt.id = 'ag-quota-tooltip';
    upstreamAgyTt.setAttribute('data-open', '1');
    upstreamAgyTt.setAttribute('data-visible', '1');
    env.documentObj.body.appendChild(upstreamAgyTt);
    env.runSyncTick();
    assert.equal(upstreamAgyTt.getAttribute('data-open'), null, 'syncTimer must dismiss suppressed AGY tooltip');
    assert.equal(env.documentObj.getElementById('ag-ext-quota-tooltip').getAttribute('data-open'), '1', 'pinned Codex popover must stay open');

    // Suppression marker clears on AGY mouseleave or when our popover closes.
    agyWrap.dispatch('mouseenter');
    assert.equal(env.documentObj.body.getAttribute('data-ag-ext-agy-hover-wait'), '1');
    agyWrap.dispatch('mouseleave');
    assert.equal(env.documentObj.body.getAttribute('data-ag-ext-agy-hover-wait'), null);
    agyWrap.dispatch('mouseenter');
    assert.equal(env.documentObj.body.getAttribute('data-ag-ext-agy-hover-wait'), '1');
    gptBtn.dispatch('click'); // pinned -> closes
    assert.equal(env.documentObj.getElementById('ag-ext-quota-tooltip').getAttribute('data-open'), null);
    assert.equal(env.documentObj.body.getAttribute('data-ag-ext-agy-hover-wait'), null);
    assert.equal(env.documentObj.getElementById('ag-ext-quota-bridge'), null);

    // Reopen pinned, ensure bridge re-mounts, then teardown removes it.
    gptBtn.dispatch('click');
    assert.ok(env.documentObj.getElementById('ag-ext-quota-bridge'));
    env.teardown();
    assert.equal(env.documentObj.getElementById('ag-ext-quota-bridge'), null);
  } finally {
    env.teardown();
  }
});

test('regression: no native title tooltips on pills, compact ring buttons or compact vendor icons while aria-label keeps live GMT+8 details', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const upcomingGpt = {
    id: 'gpt-title-1',
    platform: 'codex',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: '2026-12-20T00:00:00.000Z',
  };
  const upcomingAgy = {
    id: 'agy-title-2',
    platform: 'antigravity',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: '2026-12-20T00:00:00.000Z',
  };
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [{ id: 'rc-title', status: 'active', expiresAt: new Date(NOW + 5 * 86400_000).toISOString(), label: 'Card' }],
      upcomingResets: { gpt: upcomingGpt, agy: upcomingAgy },
    },
  });
  try {
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const agyPill = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    const gptBarPill = gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]');
    assert.ok(gptBarPill);
    assert.ok(agyPill);
    assert.equal(gptBarPill.getAttribute('title'), null);
    assert.equal(agyPill.getAttribute('title'), null);
    assert.ok(String(gptBarPill.getAttribute('aria-label') || '').includes('08:00'));
    assert.ok(String(gptBarPill.getAttribute('data-short-label')).includes('明08:00'));
    assert.ok(String(agyPill.getAttribute('aria-label') || '').includes('Antigravity 官方临时重置预告'));
    assert.ok(String(agyPill.getAttribute('aria-label') || '').includes('08:00'));
    assert.equal(gptWrap.querySelector('.ag-ext-card-brand .ag-ext-brand-icon').getAttribute('title'), null);

    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    const gptPill = gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]');
    assert.ok(gptPill);
    assert.equal(gptPill.getAttribute('title'), null);
    assert.ok(String(gptPill.getAttribute('aria-label') || '').includes('08:00'));
    const agyPillCompact = env.documentObj.getElementById('ag-ext-agy-temp-reset-pill');
    assert.ok(agyPillCompact);
    assert.equal(agyPillCompact.getAttribute('title'), null);
    assert.ok(String(agyPillCompact.getAttribute('aria-label') || '').includes('08:00'));

    for (const [wrapId, formal] of [['ag-ext-quota-gpt', 'Codex'], ['ag-ext-quota-opc', 'OpenCode']]) {
      const wrap = env.documentObj.getElementById(wrapId);
      const btn = wrap.querySelector('.ag-ext-btn');
      const ringBtn = wrap.querySelector('.ag-ext-compact-ring-btn');
      const icon = wrap.querySelector('.ag-ext-brand-icon');
      assert.ok(btn && ringBtn && icon);
      assert.equal(btn.getAttribute('title'), null);
      assert.equal(ringBtn.getAttribute('title'), null);
      assert.equal(icon.getAttribute('title'), null);
      assert.ok(String(ringBtn.getAttribute('aria-label') || '').includes(formal));
      assert.ok(String(btn.getAttribute('aria-label') || '').startsWith(formal));
    }
  } finally {
    env.teardown();
  }
});

test('regression: compact rows use 5px text gap and identical 3-slot vertical rhythm without clobbering mirrored horizontal margins', () => {
  const css = fs.readFileSync(BAR_CSS_PATH, 'utf8');
  const compactBlock = (css.match(/\.ag-ext-wrap \.ag-ext-compact-text\s*\{[^}]*\}/) || [''])[0];
  assert.ok(compactBlock.length > 0, 'compact text block must exist');
  assert.match(compactBlock, /gap:\s*5px/);
  assert.equal(/gap:\s*4px/.test(compactBlock), false);

  const equalSpacingRule = (
    css.match(
      /html body #ag-sidebar-quota-wrap\[data-ag-ext-slot\]\[data-style-mode="compact"\]:not\(\[data-compact="1"\]\),\s*\nhtml body #ag-sidebar-quota-wrap\[data-ag-ext-slot\]:not\(\[data-compact="1"\]\):has\(> #ag-sidebar-quota-btn\[data-style="compact"\]\),\s*\nhtml body \.ag-ext-wrap\[data-ag-ext-slot\]\[data-style-mode="compact"\]:not\(\[data-compact="1"\]\)\s*\{[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(equalSpacingRule.length > 0, '3-row compact slot spacing rule must exist without requiring data-ag-ext-qb-flex');
  assert.match(equalSpacingRule, /margin-top:\s*1px !important/);
  assert.match(equalSpacingRule, /margin-bottom:\s*1px !important/);
  assert.equal(/(?:^|[\s{;])margin\s*:/.test(equalSpacingRule), false, 'slot spacing rule must never use shorthand margin');

  const lastSlotRule = (
    css.match(
      /html body #ag-sidebar-quota-wrap\[data-ag-ext-slot="2"\]\[data-style-mode="compact"\]:not\(\[data-compact="1"\]\),\s*\nhtml body #ag-sidebar-quota-wrap\[data-ag-ext-slot="2"\]:not\(\[data-compact="1"\]\):has\(> #ag-sidebar-quota-btn\[data-style="compact"\]\),\s*\nhtml body \.ag-ext-wrap\[data-ag-ext-slot="2"\]\[data-style-mode="compact"\]:not\(\[data-compact="1"\]\)\s*\{[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(lastSlotRule.length > 0, 'last slot bottom breathing-space rule must exist for both AGY and companion rows');
  assert.match(lastSlotRule, /margin-bottom:\s*4px !important/);
  assert.equal(/(?:^|[\s{;])margin\s*:/.test(lastSlotRule), false, 'last-slot rule must never use shorthand margin');

  // Dead slimmed temp-reset CSS rules must be cleaned up.
  for (const deadCls of ['.ag-ext-temp-reset-scope', '.ag-ext-temp-reset-summary', '.ag-ext-temp-reset-source', '.ag-ext-temp-reset-link']) {
    assert.equal(css.includes(deadCls), false, `dead temp-reset CSS rule ${deadCls} must be removed`);
  }

  const baseCompactRule = (
    css.match(/\.ag-ext-wrap\[data-style-mode="compact"\]:not\(\[data-compact="1"\]\)\s*\{[^}]*\}/) || ['']
  )[0];
  assert.ok(baseCompactRule.length > 0, 'compact wrapper base rule must exist');
  assert.equal(/(?:^|[\s{;])margin\s*:/.test(baseCompactRule), false, 'compact wrapper rule must use longhand margin-top/margin-bottom only');
});

test('regression: zero native title attributes across collapsed/expanded sidebar rows, vendor icons, temp-reset pills and popover refresh button', () => {
  const barJs = fs.readFileSync(BAR_JS_PATH, 'utf8');
  assert.equal(/\.setAttribute\(\s*['"]title['"]/.test(barJs), false, 'JS must never assign native title via setAttribute');
  assert.equal(/\.title\s*=(?!=)/.test(barJs), false, 'JS must never assign a native .title property');

  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const upcomingGpt = {
    id: 'gpt-notitle-1',
    platform: 'codex',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: '2026-12-20T00:00:00.000Z',
  };
  const upcomingAgy = {
    id: 'agy-notitle-1',
    platform: 'antigravity',
    type: 'direct_reset',
    status: 'announced',
    timingText: '明天 08:00',
    summaryZh: '官方临时重置预告',
    shortLabelZh: '明08:00',
    shortLabelEn: 'Tmr 08:00',
    deadlineAt: '2026-12-20T00:00:00.000Z',
  };
  const quota = {
    ok: true,
    gpt: { ok: true, rem5h: 80, rem7d: 60 },
    opc: { ok: true, rem5h: 40, rem7d: 30 },
    resetCards: [{ id: 'rc-notitle', status: 'active', expiresAt: new Date(NOW + 5 * 86400_000).toISOString(), label: 'Card' }],
    upcomingResets: { gpt: upcomingGpt, agy: upcomingAgy },
  };
  const collectAll = (node, out = []) => {
    for (const child of node.children || []) {
      out.push(child);
      collectAll(child, out);
    }
    return out;
  };
  const assertNoNativeTitle = (env, stage) => {
    for (const el of collectAll(env.documentObj.body)) {
      assert.equal(el.getAttribute('title'), null, `${stage}: <${el.tagName}> must not carry a native title attribute`);
    }
  };

  // Expanded sidebar, bar style: card brand icons, temp-reset pills and popover refresh button.
  const expandedBarEnv = bootBar({ nowMs: NOW, withAgyWrap: true, cachedQuota: quota });
  try {
    assertNoNativeTitle(expandedBarEnv, 'expanded bar');
    const gptWrap = expandedBarEnv.documentObj.getElementById('ag-ext-quota-gpt');
    assert.ok(gptWrap.querySelector('.ag-ext-temp-reset-dot'));
    assert.ok(gptWrap.querySelector('.ag-ext-card-brand .ag-ext-brand-icon'));
    assert.ok(expandedBarEnv.documentObj.getElementById('ag-ext-agy-temp-reset-pill'));

    gptWrap.querySelector('.ag-ext-btn').dispatch('click');
    const tt = expandedBarEnv.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    const refreshBtn = tt.querySelector('.ag-ext-icon-btn');
    assert.ok(refreshBtn, 'popover header must render refresh button');
    assert.equal(refreshBtn.getAttribute('title'), null);
    assert.equal(refreshBtn.getAttribute('aria-label'), '刷新配额');
    assertNoNativeTitle(expandedBarEnv, 'expanded bar with popover open');

    // Expanded sidebar, compact row style: compact ring buttons, vendor icons and pills.
    expandedBarEnv.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    expandedBarEnv.runSyncTick();
    assertNoNativeTitle(expandedBarEnv, 'expanded compact');
    for (const [wrapId, formal] of [['ag-ext-quota-gpt', 'Codex'], ['ag-ext-quota-opc', 'OpenCode']]) {
      const wrap = expandedBarEnv.documentObj.getElementById(wrapId);
      const btn = wrap.querySelector('.ag-ext-btn');
      const ringBtn = wrap.querySelector('.ag-ext-compact-ring-btn');
      const icon = wrap.querySelector('.ag-ext-brand-icon');
      assert.ok(btn && ringBtn && icon);
      assert.equal(btn.getAttribute('title'), null);
      assert.equal(ringBtn.getAttribute('title'), null);
      assert.equal(icon.getAttribute('title'), null);
      assert.ok(String(btn.getAttribute('aria-label') || '').startsWith(formal));
      assert.ok(String(ringBtn.getAttribute('aria-label') || '').includes(formal));
    }
  } finally {
    expandedBarEnv.teardown();
  }

  // Collapsed sidebar (<130px): rows render compact ring-only mode and must still carry zero native titles.
  const collapsedEnv = bootBar({ nowMs: NOW, sidebarWidth: 100, withAgyWrap: true, cachedQuota: quota });
  try {
    const gptWrap = collapsedEnv.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = collapsedEnv.documentObj.getElementById('ag-ext-quota-opc');
    assert.equal(gptWrap.getAttribute('data-compact'), '1');
    assert.equal(opcWrap.getAttribute('data-compact'), '1');
    for (const [wrapId, formal] of [['ag-ext-quota-gpt', 'Codex'], ['ag-ext-quota-opc', 'OpenCode']]) {
      const wrap = collapsedEnv.documentObj.getElementById(wrapId);
      const btn = wrap.querySelector('.ag-ext-btn');
      assert.ok(btn);
      assert.equal(btn.getAttribute('title'), null);
      assert.ok(String(btn.getAttribute('aria-label') || '').startsWith(formal));
    }
    assertNoNativeTitle(collapsedEnv, 'collapsed sidebar');
  } finally {
    collapsedEnv.teardown();
  }
});

test('sidecar popover header parity: Codex renders 模型配额 + live plan + masked email and never 上次使用', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  for (const [planType, expectedPlan] of [
    ['plus', 'Plus'],
    ['pro', 'Pro'],
  ]) {
    const env = bootBar({
      nowMs: NOW,
      cachedQuota: {
        ok: true,
        gpt: {
          ok: true,
          rem5h: 80,
          rem7d: 60,
          planType,
          accountEmailMask: 'jo***@gmail.com',
          staleMin: 33,
        },
        opc: { ok: true, rem5h: 50, rem7d: 40 },
        resetCards: [],
      },
    });
    try {
      env.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn').dispatch('click');
      const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
      assert.ok(tt, `Codex popover must open for plan ${planType}`);
      const titleWrap = tt.querySelector('.ag-ext-tt-title-wrap');
      assert.equal(titleWrap.querySelector('.ag-ext-tt-title').textContent, '模型配额');
      assert.equal(titleWrap.querySelector('.ag-ext-tier-badge').textContent, expectedPlan);
      const maskEls = titleWrap.querySelectorAll('.ag-ext-acct-mask');
      assert.equal(maskEls.length, 1);
      assert.equal(maskEls[0].textContent, 'jo***@gmail.com');
      const allText = collectText(tt);
      assert.equal(allText.includes('上次使用'), false, 'Codex header must never render 上次使用');
      assert.equal(allText.includes('33分钟'), false);
      assert.equal(allText.includes('Codex 配额'), false);
    } finally {
      env.teardown();
    }
  }
});

test('sidecar popover header parity: English Codex renders Model Quotas + Plus + mask and never Used 33m ago', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    lang: 'en',
    cachedQuota: {
      ok: true,
      gpt: {
        ok: true,
        rem5h: 80,
        rem7d: 60,
        planType: 'plus',
        accountEmailMask: 'jo***@gmail.com',
        staleMin: 33,
      },
      opc: { ok: true, rem5h: 50, rem7d: 40, go: { ok: true } },
      resetCards: [],
    },
  });
  try {
    env.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn').dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    const titleWrap = tt.querySelector('.ag-ext-tt-title-wrap');
    assert.equal(titleWrap.querySelector('.ag-ext-tt-title').textContent, 'Model Quotas');
    assert.equal(titleWrap.querySelector('.ag-ext-tier-badge').textContent, 'Plus');
    const maskEls = titleWrap.querySelectorAll('.ag-ext-acct-mask');
    assert.equal(maskEls.length, 1);
    assert.equal(maskEls[0].textContent, 'jo***@gmail.com');
    const allText = collectText(tt);
    assert.equal(allText.includes('Used 33m ago'), false);
    assert.equal(allText.includes('Used '), false);
    assert.equal(allText.includes('Codex Quotas'), false);
  } finally {
    env.teardown();
  }
});

test('sidecar popover header parity: OpenCode renders 模型配额 + Go/Zen with no account email slot', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const cases = [
    {
      name: 'Go ok -> Go',
      opc: {
        ok: true,
        rem5h: 50,
        rem7d: 40,
        go: { ok: true, rolling: { remPct: 50, resetsAt: null } },
        zen: { ok: true, todaySteps: 1, todayTokens: 100 },
      },
      expectedBadge: 'Go',
    },
    {
      name: 'Go not ok and Zen ok -> Zen',
      opc: {
        ok: true,
        rem5h: null,
        rem7d: null,
        go: { ok: false, error: 'offline' },
        zen: { ok: true, todaySteps: 1, todayTokens: 100 },
      },
      expectedBadge: 'Zen',
    },
    {
      name: 'neither ok -> default Go',
      opc: { ok: false, go: { ok: false }, zen: { ok: false } },
      expectedBadge: 'Go',
    },
  ];
  for (const testCase of cases) {
    const env = bootBar({
      nowMs: NOW,
      cachedQuota: {
        ok: true,
        gpt: { ok: true, rem5h: 80, rem7d: 60 },
        opc: testCase.opc,
        resetCards: [],
      },
    });
    try {
      env.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn').dispatch('click');
      const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
      assert.ok(tt, `${testCase.name}: popover must open`);
      const titleWrap = tt.querySelector('.ag-ext-tt-title-wrap');
      assert.equal(titleWrap.querySelector('.ag-ext-tt-title').textContent, '模型配额', testCase.name);
      assert.equal(titleWrap.querySelector('.ag-ext-tier-badge').textContent, testCase.expectedBadge, testCase.name);
      assert.equal(tt.querySelectorAll('.ag-ext-acct-mask').length, 0, `${testCase.name}: OpenCode must have no account mask`);
      assert.equal(collectText(tt).includes('上次使用'), false, testCase.name);
    } finally {
      env.teardown();
    }
  }

  const enEnv = bootBar({
    nowMs: NOW,
    lang: 'en',
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 50, rem7d: 40, go: { ok: true }, zen: { ok: true } },
      resetCards: [],
    },
  });
  try {
    enEnv.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn').dispatch('click');
    const tt = enEnv.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    const titleWrap = tt.querySelector('.ag-ext-tt-title-wrap');
    assert.equal(titleWrap.querySelector('.ag-ext-tt-title').textContent, 'Model Quotas');
    assert.equal(titleWrap.querySelector('.ag-ext-tier-badge').textContent, 'Go');
    assert.equal(tt.querySelectorAll('.ag-ext-acct-mask').length, 0);
  } finally {
    enEnv.teardown();
  }

  // Go user with hasOpenCodeKey=true keeps Go badge even if Go endpoint transiently times out
  const goTimeoutEnv = bootBar({
    nowMs: NOW,
    cachedQuota: {
      ok: true,
      meta: { hasOpenCodeKey: true },
      gpt: { ok: true, planType: 'chatgpt plus', rem5h: 80, rem7d: 60, accountEmailMask: 'jo***@gmail.com' },
      opc: {
        ok: true,
        rem5h: null,
        rem7d: null,
        go: { ok: false, error: 'timeout' },
        zen: { ok: true, todaySteps: 0, todayTokens: 0 },
      },
      resetCards: [],
    },
  });
  try {
    goTimeoutEnv.documentObj.getElementById('ag-ext-quota-opc').querySelector('.ag-ext-btn').dispatch('click');
    const opcTt = goTimeoutEnv.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.equal(opcTt.querySelector('.ag-ext-tier-badge').textContent, 'Go');

    goTimeoutEnv.documentObj.getElementById('ag-ext-quota-gpt').querySelector('.ag-ext-btn').dispatch('click');
    const gptTt = goTimeoutEnv.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.equal(gptTt.querySelector('.ag-ext-tier-badge').textContent, 'Plus');
  } finally {
    goTimeoutEnv.teardown();
  }
});

test('regression: compact sidebar CSS mirrors QUOTA_BAR_PRO 6px gap, upstream typography, local defaults and card-fade colors', () => {
  const css = fs.readFileSync(BAR_CSS_PATH, 'utf8');
  const compactBtnRule = (
    css.match(/\.ag-ext-wrap:not\(\[data-compact="1"\]\) \.ag-ext-btn\[data-style="compact"\]\s*\{[^}]*\}/) || ['']
  )[0];
  assert.ok(compactBtnRule.length > 0, 'compact button base rule must exist');
  assert.match(compactBtnRule, /gap:\s*6px/);
  assert.equal(/gap:\s*5px/.test(compactBtnRule), false, 'compact button gap must mirror QUOTA_BAR_PRO 6px');

  // Anti-clipping compact text rule stays intact.
  const compactTextRule = (css.match(/\.ag-ext-wrap \.ag-ext-compact-text\s*\{[^}]*\}/) || [''])[0];
  assert.ok(compactTextRule.length > 0, 'compact text block must exist');
  assert.match(compactTextRule, /gap:\s*5px/);
  assert.match(compactTextRule, /min-width:\s*max-content/);
  assert.match(compactTextRule, /overflow:\s*visible/);
  assert.match(compactTextRule, /white-space:\s*nowrap/);

  const fontStack = '"SF Compact Display", "Google Sans Flex", "仓耳云黑", "TsangerYunHei", "AgSarasaUI", "Sarasa UI SC", sans-serif';

  const upstreamBtnRule = (
    css.match(
      /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn,\s*\n#ag-ext-drag-ghost\[data-ui-skin="upstream"\] \.ag-ext-btn\s*\{[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(upstreamBtnRule.length > 0, 'upstream skin button font-family rule must exist');
  assert.ok(
    upstreamBtnRule.includes(`font-family: var(--ag-ext-btn-font-family, ${fontStack});`),
    'upstream button font stack must match QUOTA_BAR_PRO',
  );

  const upstreamValRule = (
    css.match(
      /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn \.ag-ext-compact-val,\s*\n#ag-ext-drag-ghost\[data-ui-skin="upstream"\] \.ag-ext-compact-val,\s*\n#ag-ext-drag-ghost\[data-ui-skin="upstream"\] \.ag-qb-compact-val\s*\{[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(upstreamValRule.length > 0, 'upstream compact-val typography rule must exist');
  assert.ok(upstreamValRule.includes(`font-family: var(--ag-ext-val-font-family, ${fontStack});`));
  assert.match(upstreamValRule, /font-size:\s*var\(--ag-ext-val-font-size,\s*12\.5px\)/);
  assert.match(upstreamValRule, /font-weight:\s*var\(--ag-ext-val-font-weight,\s*400\)/);
  assert.match(upstreamValRule, /font-variation-settings:\s*var\(--ag-ext-val-font-variation,\s*"wdth" 80\)/);
  assert.match(upstreamValRule, /letter-spacing:\s*var\(--ag-ext-val-letter-spacing,\s*0\.01em\)/);
  assert.match(upstreamValRule, /min-width:\s*var\(--ag-ext-val-min-width,\s*28px\)/);

  const localValRule = (
    css.match(
      /\.ag-ext-wrap:not\(\[data-ui-skin="upstream"\]\) \.ag-ext-btn \.ag-ext-compact-val,\s*\n#ag-ext-drag-ghost:not\(\[data-ui-skin="upstream"\]\) \.ag-ext-compact-val,\s*\n#ag-ext-drag-ghost:not\(\[data-ui-skin="upstream"\]\) \.ag-qb-compact-val\s*\{[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(localValRule.length > 0, 'local-skin compact-val typography rule must exist');
  assert.match(localValRule, /font-family:\s*var\(--ag-ext-val-font-family,\s*inherit\)/);
  assert.match(localValRule, /font-size:\s*var\(--ag-ext-val-font-size,\s*1em\)/);
  assert.match(localValRule, /font-weight:\s*var\(--ag-ext-val-font-weight,\s*inherit\)/);
  assert.match(localValRule, /font-variation-settings:\s*var\(--ag-ext-val-font-variation,\s*normal\)/);
  assert.match(localValRule, /letter-spacing:\s*var\(--ag-ext-val-letter-spacing,\s*normal\)/);
  assert.match(localValRule, /min-width:\s*var\(--ag-ext-val-min-width,\s*0\)/);

  // Narrow expanded sidebar relaxes 28px value floor so text + icon fit at ~130-165px.
  assert.match(
    css,
    /\.ag-ext-wrap\[data-narrow-compact="1"\] \.ag-ext-compact-val[\s\S]*?\{[^}]*min-width:\s*0/,
  );

  // Finding #8: upstream compact rows must not stack 0.62 shell opacity on top of rest-pct color fade.
  assert.match(
    css,
    /\.ag-ext-wrap\[data-card-fade="1"\]:not\(\[data-ui-skin="upstream"\]\[data-style-mode="compact"\]\) \.ag-ext-btn\s*\{[^}]*opacity:\s*0\.62/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\]\[data-style-mode="compact"\]\[data-card-fade="1"\] \.ag-ext-btn\s*\{[^}]*opacity:\s*1/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\]:not\(\[data-compact="1"\]\) \.ag-ext-btn\[data-style="compact"\]\s*\{[^}]*background:\s*var\(--ag-qb-sidebar-rest-bg,\s*transparent\)[^}]*box-shadow:\s*none/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\]:not\(\[data-compact="1"\]\) \.ag-ext-btn\[data-style="compact"\]:hover[\s\S]*?\{[^}]*background:\s*var\(--ag-qb-sidebar-hover-bg,\s*var\(--ag-qb-compact-hover-bg,\s*rgba\(54,\s*49,\s*43,\s*0\.065\)\)\)[^}]*box-shadow:\s*var\(--ag-qb-hover-shadow,\s*none\)/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\]:not\(\[data-compact="1"\]\) \.ag-ext-btn\[data-style="compact"\]:active[\s\S]*?\.ag-ext-btn\[data-style="compact"\]\[data-pressed="1"\]\s*\{[^}]*background:\s*var\(--ag-qb-sidebar-active-bg[^}]*box-shadow:\s*var\(--ag-qb-active-shadow,\s*none\)[^}]*transform:\s*translateY\(1\.2px\) scale\(0\.982\)/,
  );

  const fadeRestRule = (
    css.match(
      /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\] \.ag-ext-compact-val,\s*\n#ag-ext-drag-ghost\[data-ui-skin="upstream"\]\[data-card-fade="1"\] \.ag-ext-compact-val,\s*\n#ag-ext-drag-ghost\[data-ui-skin="upstream"\]\[data-card-fade="1"\] \.ag-qb-compact-val\s*\{[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(fadeRestRule.length > 0, 'upstream card-fade rest color rule must exist');
  assert.match(fadeRestRule, /color:\s*var\(--ag-qb-rest-pct,\s*inherit\)/);
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\] \.ag-ext-compact-val\[data-level="warn"\][^}]*\{[^}]*color:\s*color-mix\(in srgb,\s*var\(--ag-qb-rest-pct,\s*currentColor\) 76%,\s*var\(--ag-qb-warn,\s*#C9822B\) 24%\)/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\] \.ag-ext-compact-val\[data-level="crit"\][^}]*\{[^}]*color:\s*color-mix\(in srgb,\s*var\(--ag-qb-rest-pct,\s*currentColor\) 62%,\s*var\(--ag-qb-crit,\s*#C84B3E\) 38%\)/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\]:hover \.ag-ext-compact-val[^}]*\{[^}]*color:\s*var\(--ag-qb-text,\s*#2C2A29\)/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\]:hover \.ag-ext-compact-val\[data-level="warn"\][^}]*\{[^}]*color:\s*var\(--ag-qb-warn,\s*#C9822B\)/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\]:hover \.ag-ext-compact-val\[data-level="crit"\][^}]*\{[^}]*color:\s*var\(--ag-qb-crit,\s*#C84B3E\)/,
  );
  // Finding #8 muted override has higher specificity than the card-fade rest/hover rules.
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn\[data-card-fade="1"\] \.ag-ext-compact-val\[data-level="muted"\][\s\S]*?\{[^}]*color:\s*inherit;[^}]*opacity:\s*0\.56/,
  );

  // Finding #9: Antigravity drag ghost keeps upstream typography + colors for .ag-qb-compact-val.
  assert.match(
    css,
    /#ag-ext-drag-ghost\[data-ui-skin="upstream"\] \[data-style="compact"\]\s*\{[^}]*font-family:\s*var\(--ag-ext-btn-font-family/,
  );
  for (const selector of [
    '#ag-ext-drag-ghost[data-ui-skin="upstream"] .ag-ext-compact-val[data-level="warn"]',
    '#ag-ext-drag-ghost[data-ui-skin="upstream"] .ag-qb-compact-val[data-level="warn"]',
    '#ag-ext-drag-ghost[data-ui-skin="upstream"] .ag-ext-compact-val[data-level="crit"]',
    '#ag-ext-drag-ghost[data-ui-skin="upstream"] .ag-qb-compact-val[data-level="crit"]',
    '#ag-ext-drag-ghost[data-ui-skin="upstream"] .ag-qb-compact-val[data-level="muted"]',
  ]) {
    assert.ok(css.includes(selector), `ghost CSS must cover ${selector}`);
  }

  const warnRule = (
    css.match(
      /\.ag-ext-wrap \.ag-ext-compact-val\[data-level="warn"\],[\s\S]*?\{[^}]*color:\s*var\(--ag-qb-compact-warn,\s*#B8843B\)[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(warnRule.length > 0, 'warn compact-val rule must exist');
  assert.ok(warnRule.includes('.ag-ext-wrap[data-ui-skin="upstream"] .ag-ext-btn .ag-ext-compact-val[data-level="warn"]'));
  assert.match(warnRule, /color:\s*var\(--ag-qb-compact-warn,\s*#B8843B\)/);
  assert.match(warnRule, /opacity:\s*1/);
  assert.equal(/font-weight:\s*500/.test(warnRule), false, 'warn base rule must not force local 500 weight globally');

  const critRule = (
    css.match(
      /\.ag-ext-wrap \.ag-ext-compact-val\[data-level="crit"\],[\s\S]*?\{[^}]*color:\s*var\(--ag-qb-compact-crit,\s*#B84A3E\)[^}]*\}/,
    ) || ['']
  )[0];
  assert.ok(critRule.length > 0, 'crit compact-val rule must exist');
  assert.ok(critRule.includes('.ag-ext-wrap[data-ui-skin="upstream"] .ag-ext-btn .ag-ext-compact-val[data-level="crit"]'));
  assert.match(critRule, /color:\s*var\(--ag-qb-compact-crit,\s*#B84A3E\)/);
  assert.match(critRule, /opacity:\s*1/);
  assert.equal(/font-weight:\s*500/.test(critRule), false, 'crit base rule must not force local 500 weight globally');

  // Finding #7: only local skin forces 500 on warn/crit; upstream keeps mirrored var(..., 400).
  assert.match(
    css,
    /\.ag-ext-wrap:not\(\[data-ui-skin="upstream"\]\) \.ag-ext-btn \.ag-ext-compact-val\[data-level="warn"\],[\s\S]*?\{[^}]*font-weight:\s*500/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap:not\(\[data-ui-skin="upstream"\]\) \.ag-ext-btn \.ag-ext-compact-val\[data-level="crit"\],[\s\S]*?\{[^}]*font-weight:\s*500/,
  );
  assert.match(
    css,
    /\.ag-ext-wrap\[data-ui-skin="upstream"\] \.ag-ext-btn \.ag-ext-compact-val\[data-level="warn"\],[\s\S]*?\.ag-ext-compact-val\[data-level="crit"\][\s\S]*?\{[^}]*font-weight:\s*var\(--ag-ext-val-font-weight,\s*400\)/,
  );
  const allCssBlocks = css.match(/[^{}]+\{[^}]*\}/g) || [];
  const upstreamLevelRule =
    allCssBlocks.find(
      (block) =>
        block.includes('.ag-ext-wrap[data-ui-skin="upstream"] .ag-ext-btn .ag-ext-compact-val[data-level="warn"]') &&
        block.includes('font-weight: var(--ag-ext-val-font-weight, 400)'),
    ) || '';
  assert.ok(upstreamLevelRule.length > 0, 'upstream warn/crit weight rule must exist');
  assert.ok(upstreamLevelRule.includes('.ag-ext-compact-val[data-level="crit"]'));
  assert.match(upstreamLevelRule, /font-weight:\s*var\(--ag-ext-val-font-weight,\s*400\)/);
  assert.equal(/font-weight:\s*500/.test(upstreamLevelRule), false, 'upstream warn/crit must never force 500');
});

test('regression: compact rows sync live upstream skin, fontFamily and --ag-ext-val-* typography then clear on reset', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const agyBtnFontFamily =
    '"SF Compact Display", "Google Sans Flex", "仓耳云黑", "TsangerYunHei", "AgSarasaUI", "Sarasa UI SC", sans-serif';
  const valFontFamily = '"SF Compact Display", sans-serif';
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: {
      height: 32,
      paddingLeft: '11px',
      paddingRight: '11px',
      paddingTop: '6px',
      paddingBottom: '6px',
      gap: '6px',
      fontSize: '13px',
      fontWeight: '400',
      lineHeight: '20px',
      letterSpacing: '0.01em',
      fontFamily: agyBtnFontFamily,
      borderRadius: '9px',
    },
    agyWrapStyle: { marginLeft: '4px', marginRight: '4px', paddingLeft: '2px', paddingRight: '2px' },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    agyWrap.setAttribute('data-ui-skin', 'upstream');
    const agyBtn = env.documentObj.getElementById('ag-sidebar-quota-btn');
    const valEl = env.documentObj.createElement('span');
    valEl.className = 'ag-qb-compact-val';
    valEl._computedStyle = {
      fontFamily: valFontFamily,
      fontSize: '12.5px',
      fontWeight: '400',
      fontVariationSettings: '"wdth" 80',
      letterSpacing: '0.01em',
      minWidth: '28px',
    };
    agyBtn.appendChild(valEl);

    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', cardFade: true }));
    env.runSyncTick();

    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = env.documentObj.getElementById('ag-ext-quota-opc');
    const gptBtn = gptWrap.querySelector('.ag-ext-btn');
    const opcBtn = opcWrap.querySelector('.ag-ext-btn');
    for (const wrap of [gptWrap, opcWrap]) {
      assert.equal(wrap.getAttribute('data-ui-skin'), 'upstream');
      assert.equal(wrap.getAttribute('data-card-fade'), '1');
      const btn = wrap.querySelector('.ag-ext-btn');
      assert.equal(btn.getAttribute('data-card-fade'), '1');
      assert.equal(btn.style.fontFamily, agyBtnFontFamily);
      assert.equal(btn.style.paddingTop, '6px');
      assert.equal(btn.style.paddingBottom, '6px');
      assert.equal(btn.style.lineHeight, '20px');
      assert.equal(btn.style.letterSpacing, '0.01em');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-family'), valFontFamily);
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-size'), '12.5px');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-weight'), '400');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-variation'), '"wdth" 80');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-letter-spacing'), '0.01em');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-min-width'), '28px');
    }
    assert.deepEqual(
      [
        gptBtn.style.fontFamily,
        gptBtn.style.getPropertyValue('--ag-ext-val-font-family'),
        gptBtn.style.getPropertyValue('--ag-ext-val-min-width'),
      ],
      [
        opcBtn.style.fontFamily,
        opcBtn.style.getPropertyValue('--ag-ext-val-font-family'),
        opcBtn.style.getPropertyValue('--ag-ext-val-min-width'),
      ],
      'Codex and OpenCode rows must mirror live upstream typography identically',
    );

    // Removing .ag-qb-compact-val while STAYING in compact style must clear every previously mirrored var.
    valEl.remove();
    for (const wrap of [gptWrap, opcWrap]) {
      const btn = wrap.querySelector('.ag-ext-btn');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-family'), valFontFamily);
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-weight'), '400');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-min-width'), '28px');
    }
    // Change a non-style pref so the live sync tick re-renders while style stays compact.
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', click: 'refresh', cardFade: true }));
    env.runSyncTick();
    for (const wrap of [gptWrap, opcWrap]) {
      assert.equal(wrap.getAttribute('data-style-mode'), 'compact');
      assert.equal(wrap.querySelector('.ag-ext-btn').getAttribute('data-style'), 'compact');
      const btn = wrap.querySelector('.ag-ext-btn');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-family'), '');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-size'), '');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-weight'), '');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-variation'), '');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-letter-spacing'), '');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-min-width'), '');
    }
  } finally {
    env.teardown();
  }
});

test('regression: live #ag-sidebar-quota-wrap skin dominates stale prefs and resyncs on attribute change', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: {
      height: 32,
      paddingLeft: '11px',
      paddingRight: '11px',
      gap: '6px',
      fontSize: '13px',
      fontWeight: '400',
      borderRadius: '9px',
    },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    agyWrap.setAttribute('data-ui-skin', 'local');
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', upstreamSkin: true, cardFade: true }));
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const wrap = env.documentObj.getElementById(id);
      assert.equal(wrap.getAttribute('data-ui-skin'), 'local');
      assert.equal(wrap.getAttribute('data-card-fade'), '0');
      assert.equal(wrap.querySelector('.ag-ext-btn').getAttribute('data-card-fade'), '0');
    }

    // Live attribute change must trigger re-sync on the 450ms tick.
    agyWrap.setAttribute('data-ui-skin', 'upstream');
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const wrap = env.documentObj.getElementById(id);
      assert.equal(wrap.getAttribute('data-ui-skin'), 'upstream');
      assert.equal(wrap.getAttribute('data-card-fade'), '1');
      assert.equal(wrap.querySelector('.ag-ext-btn').getAttribute('data-card-fade'), '1');
    }
  } finally {
    env.teardown();
  }
});

test('regression (#11): live #ag-sidebar-quota-wrap data-card-fade dominates stale prefs.cardFade', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: { height: 32, fontSize: '13px', fontWeight: '400', borderRadius: '9px' },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    agyWrap.setAttribute('data-ui-skin', 'upstream');
    agyWrap.setAttribute('data-card-fade', '0');
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', cardFade: true }));
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const wrap = env.documentObj.getElementById(id);
      assert.equal(wrap.getAttribute('data-card-fade'), '0');
      assert.equal(wrap.querySelector('.ag-ext-btn').getAttribute('data-card-fade'), '0');
    }

    agyWrap.setAttribute('data-card-fade', '1');
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const wrap = env.documentObj.getElementById(id);
      assert.equal(wrap.getAttribute('data-card-fade'), '1');
      assert.equal(wrap.querySelector('.ag-ext-btn').getAttribute('data-card-fade'), '1');
    }
  } finally {
    env.teardown();
  }
});

test('regression (#11): settings-button fallback does not clobber compact typography/padding', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: false,
    withAgyCompactBtn: false,
    settingsStyle: {
      height: 30,
      paddingLeft: '10px',
      paddingRight: '10px',
      paddingTop: '9px',
      paddingBottom: '9px',
      borderRadius: '8px',
      fontSize: '13px',
      fontWeight: '400',
      lineHeight: '22px',
      letterSpacing: '0.05em',
      fontFamily: '"Settings Font", sans-serif',
      gap: '6px',
    },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const btn = env.documentObj.getElementById(id).querySelector('.ag-ext-btn');
      assert.equal(btn.style.height, '30px');
      assert.equal(btn.style.paddingTop || '', '');
      assert.equal(btn.style.paddingBottom || '', '');
      assert.equal(btn.style.lineHeight || '', '');
      assert.equal(btn.style.fontFamily || '', '');
      assert.equal(btn.style.letterSpacing || '', '');
    }
  } finally {
    env.teardown();
  }
});

test('regression (#7): mirrored weight prefers normal .ag-qb-compact-val and never borrows 500 from warn/crit', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: { height: 32, fontSize: '13px', fontWeight: '400', borderRadius: '9px' },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    agyWrap.setAttribute('data-ui-skin', 'upstream');
    const agyBtn = env.documentObj.getElementById('ag-sidebar-quota-btn');
    const warnVal = env.documentObj.createElement('span');
    warnVal.className = 'ag-qb-compact-val';
    warnVal.setAttribute('data-level', 'warn');
    warnVal._computedStyle = {
      fontFamily: 'Warn Family',
      fontSize: '12.5px',
      fontWeight: '500',
      fontVariationSettings: '"wdth" 80',
      letterSpacing: '0.01em',
      minWidth: '28px',
    };
    const normalVal = env.documentObj.createElement('span');
    normalVal.className = 'ag-qb-compact-val';
    normalVal._computedStyle = {
      fontFamily: 'Normal Family',
      fontSize: '12.5px',
      fontWeight: '400',
      fontVariationSettings: '"wdth" 80',
      letterSpacing: '0.01em',
      minWidth: '28px',
    };
    agyBtn.appendChild(warnVal);
    agyBtn.appendChild(normalVal);

    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', cardFade: true }));
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const btn = env.documentObj.getElementById(id).querySelector('.ag-ext-btn');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-family'), 'Normal Family');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-weight'), '400');
    }

    // Only a warn value remains: mirror its other metrics but never set weight (so local rows stay 400/inherit).
    normalVal.remove();
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', click: 'refresh', cardFade: true }));
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const btn = env.documentObj.getElementById(id).querySelector('.ag-ext-btn');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-family'), 'Warn Family');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-weight'), '');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-min-width'), '28px');
    }

    // Same for a crit-only source.
    warnVal.setAttribute('data-level', 'crit');
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', click: 'popover', cardFade: true }));
    env.runSyncTick();
    for (const id of ['ag-ext-quota-gpt', 'ag-ext-quota-opc']) {
      const btn = env.documentObj.getElementById(id).querySelector('.ag-ext-btn');
      assert.equal(btn.style.getPropertyValue('--ag-ext-val-font-weight'), '');
    }
  } finally {
    env.teardown();
  }
});

test('regression (#10): narrow expanded sidebar (~130px-165px) sets data-narrow-compact and normal width clears it', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: { height: 32, fontSize: '13px', fontWeight: '400', borderRadius: '9px' },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    agyWrap.setAttribute('data-ui-skin', 'upstream');
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', cardFade: true }));
    env.runSyncTick();
    const gptWrap = env.documentObj.getElementById('ag-ext-quota-gpt');
    const opcWrap = env.documentObj.getElementById('ag-ext-quota-opc');
    assert.equal(gptWrap.getAttribute('data-narrow-compact'), null);
    assert.equal(opcWrap.getAttribute('data-narrow-compact'), null);

    for (const wrap of [gptWrap, opcWrap]) {
      wrap._rect = { left: 0, top: 0, right: 140, bottom: 32, width: 140, height: 32 };
    }
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', click: 'refresh', cardFade: true }));
    env.runSyncTick();
    for (const wrap of [gptWrap, opcWrap]) {
      assert.equal(wrap.getAttribute('data-narrow-compact'), '1');
    }

    for (const wrap of [gptWrap, opcWrap]) {
      wrap._rect = { left: 0, top: 0, right: 228, bottom: 32, width: 228, height: 32 };
    }
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact', click: 'popover', cardFade: true }));
    env.runSyncTick();
    for (const wrap of [gptWrap, opcWrap]) {
      assert.equal(wrap.getAttribute('data-narrow-compact'), null);
    }
  } finally {
    env.teardown();
  }
});

test('regression (#9): Antigravity drag ghost copies fontFamily and letterSpacing from the compact button', () => {
  const NOW = Date.parse('2026-12-19T15:50:00.000Z');
  const env = bootBar({
    nowMs: NOW,
    withAgyWrap: true,
    withAgyCompactBtn: true,
    agyCompactStyle: {
      height: 32,
      paddingLeft: '11px',
      paddingRight: '11px',
      paddingTop: '6px',
      paddingBottom: '6px',
      gap: '6px',
      fontSize: '13px',
      fontWeight: '400',
      lineHeight: '20px',
      letterSpacing: '0.02em',
      fontFamily: '"SF Compact Display", sans-serif',
      borderRadius: '9px',
    },
    cachedQuota: {
      ok: true,
      gpt: { ok: true, rem5h: 80, rem7d: 60 },
      opc: { ok: true, rem5h: 40, rem7d: 30 },
      resetCards: [],
    },
  });
  try {
    const agyWrap = env.documentObj.getElementById('ag-sidebar-quota-wrap');
    const agyBtn = env.documentObj.getElementById('ag-sidebar-quota-btn');
    // Keep the compact button as the ghost's shell child (matches native AGY outer-wrapper layout).
    for (const child of [...agyWrap.children]) {
      if (child !== agyBtn) child.remove();
    }
    agyWrap.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 650 });
    for (const fn of [...(env.winListeners.get('pointermove') || [])]) {
      fn({ clientX: 40, clientY: 660, preventDefault() {}, stopPropagation() {} });
    }
    const ghost = env.documentObj.getElementById('ag-ext-drag-ghost');
    assert.ok(ghost, 'drag ghost must mount');
    const shell = ghost.firstElementChild;
    assert.equal(shell.style.fontFamily, '"SF Compact Display", sans-serif');
    assert.equal(shell.style.letterSpacing, '0.02em');
    assert.equal(ghost.style.fontFamily, '"SF Compact Display", sans-serif');
    assert.equal(ghost.style.letterSpacing, '0.02em');
    env.windowObj.__ag_teardown_external_quota_fn?.();
  } finally {
    env.teardown();
  }
});
