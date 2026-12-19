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

function createMockDom({ withAgyWrap = false } = {}) {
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
      title: '',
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

  function matchesSelector(el, sel) {
    if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const val = el.getAttribute(attrMatch[1]);
      return attrMatch[2] !== undefined ? val === attrMatch[2] : val !== null;
    }
    return false;
  }

  const body = createEl('body');
  const htmlEl = createEl('html');
  htmlEl.setAttribute('data-ag-lang', 'zh-CN');
  const sidebarParent = createEl('div');
  sidebarParent.id = 'sidebar-host';
  sidebarParent._rect = { left: 0, top: 600, right: 260, bottom: 780, width: 260, height: 180 };
  const settingsBtn = createEl('button');
  settingsBtn.setAttribute('data-testid', 'settings-button');
  sidebarParent.appendChild(settingsBtn);
  let agyWrap = null;
  if (withAgyWrap) {
    agyWrap = createEl('div');
    agyWrap.id = 'ag-sidebar-quota-wrap';
    agyWrap.setAttribute('data-ag-ext-test-third-party', '1');
    const agyInner = createEl('div');
    agyInner.setAttribute('data-ag-ext-test-third-party', '1');
    agyInner.textContent = 'AGY 5h 90% 7d 80%';
    agyWrap.appendChild(agyInner);
    sidebarParent.insertBefore(agyWrap, settingsBtn);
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

function bootBar({ cachedQuota = null, fetchImpl = null, nowMs = Date.now(), withAgyWrap = false } = {}) {
  const src = fs.readFileSync(BAR_JS_PATH, 'utf8');
  const { documentObj, windowObj, sidebarParent, storage, winListeners, agyWrap } = createMockDom({ withAgyWrap });
  if (cachedQuota) {
    const stamped =
      cachedQuota.cachedAt !== undefined || cachedQuota.fetchedAt
        ? cachedQuota
        : { cachedAt: nowMs, ...cachedQuota };
    storage.set('ag-ext-quota-cache-v1', JSON.stringify(stamped));
  }

  let nextTimerId = 1;
  const intervals = [];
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
    setTimeout: (fn) => {
      const id = nextTimerId++;
      void fn;
      return id;
    },
    clearTimeout: () => {},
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

test('OPC Zen detail card shows only 今日 Steps and 今日 Tokens with literal Steps and full 8-digit tokens', async () => {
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
    assert.ok(text.includes('今日 Steps'), 'should show literal 今日 Steps');
    assert.ok(text.includes('1,234'), 'should format daily steps');
    assert.ok(text.includes('今日 Tokens'));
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
    const pill = gptWrap.querySelector('[data-ag-ext-temp-reset="gpt"]');
    assert.ok(pill, 'active GPT upcoming reset must render a ⚡ pill');
    assert.ok(pill.className.split(/\s+/).includes('ag-ext-temp-reset-dot'));
    assert.ok(pill.textContent.includes('⚡今20:00'));
    assert.ok(String(pill.title).includes('今晚 20:00'));
    assert.ok(String(pill.title).includes('官方临时重置预告'));

    gptWrap.querySelector('.ag-ext-btn').dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    const text = collectText(tt);
    assert.ok(text.includes('官方临时重置预告'));
    assert.ok(text.includes('今晚 20:00'));
    assert.ok(text.includes('今晚将执行一次临时重置。'));
    const card = tt.querySelector('.ag-ext-temp-reset-card');
    assert.ok(card);
    const link = tt.querySelector('.ag-ext-temp-reset-link');
    assert.ok(link);
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.equal(link.href, 'https://x.com/thsottiaux/status/900');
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
    summaryZh: 'AGY 官方临时重置预告',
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
    assert.ok(String(pill.title).includes('AGY 官方临时重置预告'));

    pill.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.ok(tt);
    assert.equal(tt.getAttribute('data-open'), '1');
    const text = collectText(tt);
    assert.ok(text.includes('AGY 官方临时重置预告'));
    assert.ok(text.includes('明天 16:00'));
    assert.ok(text.includes('AGY 官方临时重置预告'));
    assert.ok(text.includes('Antigravity 将临时重置额度。'));
    assert.ok(tt.querySelector('.ag-ext-temp-reset-link'));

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
    env.storage.set('ag-local-ui-quota-prefs-v1', JSON.stringify({ style: 'compact' }));
    env.runSyncTick();
    assert.equal(agyWrap.getAttribute('data-ag-ext-agy-style'), 'compact');

    // Click to pin AGY popover and verify structured GMT+8 window + scope render
    pill.dispatch('click');
    const tt = env.documentObj.getElementById('ag-ext-quota-tooltip');
    assert.equal(tt.getAttribute('data-open'), '1');
    const ttText = collectText(tt);
    assert.ok(ttText.includes('北京时间 12/20 02:00–08:00'));
    assert.ok(ttText.includes('适用范围：Pro'));

    // Advance clock past GMT+8 midnight (2026-12-20 00:05 GMT+8) -> label flips live to 今08:00
    env.setNow(Date.parse('2026-12-19T16:05:00.000Z'));
    env.runSyncTick();
    assert.equal(env.documentObj.getElementById('ag-ext-agy-temp-reset-pill')?.textContent, '⚡今08:00');

    // Advance clock past deadline -> pill removes AND pinned AGY tooltip closes cleanly
    env.setNow(Date.parse('2026-12-20T00:05:00.000Z'));
    env.runSyncTick();
    assert.equal(env.documentObj.getElementById('ag-ext-agy-temp-reset-pill'), null);
    assert.notEqual(env.documentObj.getElementById('ag-ext-quota-tooltip')?.getAttribute('data-open'), '1');
  } finally {
    env.teardown();
  }

  // Verify CSS reserves clearance for AGY label and disables pointer-events in drag states
  const css = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'external-quota-bar.css'), 'utf8');
  assert.match(css, /\.ag-ext-agy-companion-pill[\s\S]*right:\s*34px/);
  assert.match(css, /#ag-ext-drag-ghost\s+\.ag-ext-agy-companion-pill[\s\S]*pointer-events:\s*none\s*!important/);
});
