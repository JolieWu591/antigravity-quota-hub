/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */
/**
 * external-quota-bar — 1:1 Native Parity Companion UI for GPT & OPC
 * Mounts #ag-ext-quota-gpt & #ag-ext-quota-opc beside #ag-sidebar-quota-wrap
 * with identical styling, copy & interactions + 3-item drag-to-reorder.
 */
;(function (ctx) {
  'use strict';

  try {
    if (typeof window.__ag_teardown_external_quota_fn === 'function') {
      window.__ag_teardown_external_quota_fn();
    }
  } catch (e) {}

  const BRIDGE_BASE = 'http://127.0.0.1:48321';
  const GPT_WRAP_ID = 'ag-ext-quota-gpt';
  const OPC_WRAP_ID = 'ag-ext-quota-opc';
  const AGY_WRAP_ID = 'ag-sidebar-quota-wrap';
  const TOOLTIP_ID = 'ag-ext-quota-tooltip';
  const BRIDGE_ID = 'ag-ext-quota-bridge';
  const AGY_TEMP_RESET_PILL_ID = 'ag-ext-agy-temp-reset-pill';
  const UPSTREAM_PREFS_KEY = 'ag-local-ui-quota-prefs-v1';
  const UPSTREAM_COOKIE_KEY = 'ag_local_qb_prefs';
  const ORDER_STORAGE_KEY = 'ag-ext-quota-order-v1';
  const CACHE_STORAGE_KEY = 'ag-ext-quota-cache-v1';
  const DEFAULT_ORDER = ['agy', 'gpt', 'opc'];
  const COMPACT_WIDTH_PX = 130;
  const POLL_INTERVAL_MS = 60_000;
  const FETCH_TIMEOUT_MS = 12_000;
  const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const COLD_BOOT_RETRY_SCHEDULE_MS = [600, 1200, 1800, 2500, 3500, 5000];
  const HOVER_OPEN_DELAY_MS = 240;
  const DRAG_THRESHOLD_PX = 4;
  const GHOST_ID = 'ag-ext-drag-ghost';
  const VENDOR_SVG_NS = 'http://www.w3.org/2000/svg';
  const PROVIDER_DISPLAY_NAMES = Object.freeze({
    agy: 'Antigravity',
    gpt: 'Codex',
    opc: 'OpenCode',
  });
  // Official brand logos: offline fallback mirrors sidecar/lib/builtin-snapshot.json
  // logos.platforms; live /api/quota brandLogos override these at runtime.
  const BRAND_LOGOS_STORAGE_KEY = 'ag_ext_brand_logos_v1';
  const BRAND_LOGO_MAX_BYTES = 32768;
  const BRAND_LOGO_KEYS = Object.freeze(['agy', 'gpt', 'opc']);
  const BRAND_LOGO_FALLBACKS = Object.freeze({
    agy: Object.freeze({
      svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><mask height=\"23\" id=\"lobe-icons-antigravity-0-_R_0_\" maskUnits=\"userSpaceOnUse\" width=\"24\" x=\"0\" y=\"1\"><path d=\"M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z\" fill=\"#fff\"></path></mask><g mask=\"url(#lobe-icons-antigravity-0-_R_0_)\"><g filter=\"url(#lobe-icons-antigravity-1-_R_0_)\"><path d=\"M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z\" fill=\"#FFE432\"></path></g><g filter=\"url(#lobe-icons-antigravity-2-_R_0_)\"><path d=\"M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z\" fill=\"#FC413D\"></path></g><g filter=\"url(#lobe-icons-antigravity-3-_R_0_)\"><path d=\"M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z\" fill=\"#00B95C\"></path></g><g filter=\"url(#lobe-icons-antigravity-4-_R_0_)\"><path d=\"M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z\" fill=\"#00B95C\"></path></g><g filter=\"url(#lobe-icons-antigravity-5-_R_0_)\"><path d=\"M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z\" fill=\"#00B95C\"></path></g><g filter=\"url(#lobe-icons-antigravity-6-_R_0_)\"><path d=\"M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z\" fill=\"#3186FF\"></path></g><g filter=\"url(#lobe-icons-antigravity-7-_R_0_)\"><path d=\"M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z\" fill=\"#FBBC04\"></path></g><g filter=\"url(#lobe-icons-antigravity-8-_R_0_)\"><path d=\"M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z\" fill=\"#3186FF\"></path></g><g filter=\"url(#lobe-icons-antigravity-9-_R_0_)\"><path d=\"M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z\" fill=\"#749BFF\"></path></g><g filter=\"url(#lobe-icons-antigravity-10-_R_0_)\"><path d=\"M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z\" fill=\"#FC413D\"></path></g><g filter=\"url(#lobe-icons-antigravity-11-_R_0_)\"><path d=\"M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z\" fill=\"#FFEE48\"></path></g></g><defs><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"17.587\" id=\"lobe-icons-antigravity-1-_R_0_\" width=\"19.838\" x=\"-3.288\" y=\"-11.917\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"1.117\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"38.565\" id=\"lobe-icons-antigravity-2-_R_0_\" width=\"38.9\" x=\"4.251\" y=\"-13.493\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"5.4\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"36.517\" id=\"lobe-icons-antigravity-3-_R_0_\" width=\"40.955\" x=\"-21.889\" y=\"-10.592\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.591\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"36.517\" id=\"lobe-icons-antigravity-4-_R_0_\" width=\"40.955\" x=\"-21.889\" y=\"-10.592\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.591\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"36.595\" id=\"lobe-icons-antigravity-5-_R_0_\" width=\"36.632\" x=\"-19.099\" y=\"-10.278\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.591\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"34.087\" id=\"lobe-icons-antigravity-6-_R_0_\" width=\"33.533\" x=\".981\" y=\"8.758\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"4.363\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"35.276\" id=\"lobe-icons-antigravity-7-_R_0_\" width=\"35.978\" x=\"-6.143\" y=\"-21.659\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.954\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"46.523\" id=\"lobe-icons-antigravity-8-_R_0_\" width=\"45.114\" x=\"-11.96\" y=\"-.46\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.531\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"24.054\" id=\"lobe-icons-antigravity-9-_R_0_\" width=\"25.094\" x=\"10.485\" y=\".58\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.159\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"30.007\" id=\"lobe-icons-antigravity-10-_R_0_\" width=\"33.508\" x=\"5.833\" y=\"-12.467\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"2.669\"></feGaussianBlur></filter><filter color-interpolation-filters=\"sRGB\" filterUnits=\"userSpaceOnUse\" height=\"26.151\" id=\"lobe-icons-antigravity-11-_R_0_\" width=\"22.194\" x=\"-8.355\" y=\"-8.876\"><feFlood flood-opacity=\"0\" result=\"BackgroundImageFix\"></feFlood><feBlend in=\"SourceGraphic\" in2=\"BackgroundImageFix\" result=\"shape\"></feBlend><feGaussianBlur result=\"effect1_foregroundBlur_977_115\" stdDeviation=\"3.303\"></feGaussianBlur></filter></defs></svg>",
      multicolor: true,
    }),
    gpt: Object.freeze({
      svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z\" fill=\"#fff\"></path><path d=\"M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z\" fill=\"url(#lobe-icons-codex-_R_0_)\"></path><defs><linearGradient gradientUnits=\"userSpaceOnUse\" id=\"lobe-icons-codex-_R_0_\" x1=\"12\" x2=\"12\" y1=\"3\" y2=\"21\"><stop stop-color=\"#B1A7FF\"></stop><stop offset=\".5\" stop-color=\"#7A9DFF\"></stop><stop offset=\"1\" stop-color=\"#3941FF\"></stop></linearGradient></defs></svg>",
      multicolor: true,
    }),
    opc: Object.freeze({
      svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" fill=\"none\"><path d=\"M15.6 17.4H8.4V10.2H15.6V17.4Z\" fill=\"currentColor\" fill-opacity=\"0.4\"/><path d=\"M15.6 6.6H8.4V17.4H15.6V6.6ZM19.2 21H4.8V3H19.2V21Z\" fill=\"currentColor\"/></svg>",
      multicolor: false,
    }),
  });
  const BRAND_SVG_UNSAFE_PATTERNS = [
    /<\s*script\b/i,
    /<\s*foreignObject\b/i,
    /on[a-z]+\s*=/i,
    /javascript\s*:/i,
    /vbscript\s*:/i,
  ];

  function utf8ByteLength(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  const ALLOWED_BRAND_SVG_TAGS = {
    svg: 1, g: 1, path: 1, circle: 1, ellipse: 1, rect: 1, polygon: 1, polyline: 1, line: 1,
    defs: 1, lineargradient: 1, radialgradient: 1, stop: 1, clippath: 1, mask: 1, filter: 1,
    fegaussianblur: 1, feflood: 1, feblend: 1, fecolormatrix: 1, fecomposite: 1, feoffset: 1,
    femerge: 1, femergenode: 1,
  };
  const ALLOWED_BRAND_SVG_ATTRS = {
    'aria-hidden': 1, class: 1, 'clip-path': 1, 'clip-rule': 1, color: 1,
    'color-interpolation-filters': 1, cx: 1, cy: 1, d: 1, dx: 1, dy: 1, fill: 1,
    'fill-opacity': 1, 'fill-rule': 1, filter: 1, filterunits: 1, 'flood-color': 1,
    'flood-opacity': 1, fr: 1, fx: 1, fy: 1, gradienttransform: 1, gradientunits: 1,
    height: 1, href: 1, id: 1, in: 1, in2: 1, mask: 1, 'mask-type': 1, maskunits: 1,
    mode: 1, offset: 1, opacity: 1, operator: 1, points: 1, preserveaspectratio: 1,
    r: 1, result: 1, rx: 1, ry: 1, 'shape-rendering': 1, spreadmethod: 1,
    stddeviation: 1, 'stop-color': 1, 'stop-opacity': 1, stroke: 1, 'stroke-dasharray': 1,
    'stroke-dashoffset': 1, 'stroke-linecap': 1, 'stroke-linejoin': 1, 'stroke-miterlimit': 1,
    'stroke-opacity': 1, 'stroke-width': 1, transform: 1, type: 1, values: 1,
    viewbox: 1, width: 1, x: 1, x1: 1, x2: 1, 'xlink:href': 1, xmlns: 1, 'xmlns:xlink': 1,
    y: 1, y1: 1, y2: 1,
  };

  function decodeBrandSvgEntities(value) {
    return String(value || '')
      .replace(/&#x([0-9a-f]+);?/gi, function (_, hex) {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);?/g, function (_, dec) {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&colon;/gi, ':')
      .replace(/&tab;|&newline;/gi, '');
  }

  function isMulticolorBrandSvgText(svg) {
    if (typeof svg !== 'string' || !svg) return false;
    if (/<(?:linearGradient|radialGradient)\b/i.test(svg)) return true;
    return /#[0-9a-f]{3,8}\b/i.test(svg) || /\brgba?\s*\(/i.test(svg) || /\bhsla?\s*\(/i.test(svg);
  }

  function isStrictSafeBrandSvg(svg) {
    if (typeof svg !== 'string') return false;
    const text = svg.trim();
    if (!text || !text.startsWith('<svg') || !text.endsWith('</svg>')) return false;
    if (utf8ByteLength(text) > BRAND_LOGO_MAX_BYTES) return false;
    if (/<\?|<!/.test(text)) return false;
    for (let i = 0; i < BRAND_SVG_UNSAFE_PATTERNS.length; i++) {
      if (BRAND_SVG_UNSAFE_PATTERNS[i].test(text)) return false;
    }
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
      if (!ALLOWED_BRAND_SVG_TAGS[tagLower]) return false;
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
      let attrText = String(m[2] || '').replace(/\/\s*$/, '').trim();
      if (tagLower === 'svg') {
        svgOpen += 1;
        if (svgOpen > 1) return false;
      } else if (svgOpen !== 1) {
        return false;
      }
      let pos = 0;
      while (pos < attrText.length) {
        while (pos < attrText.length && /\s/.test(attrText[pos])) pos++;
        if (pos >= attrText.length) break;
        const nm = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(attrText.slice(pos));
        if (!nm) return false;
        const attrName = nm[1];
        const attrLower = attrName.toLowerCase();
        pos += attrName.length;
        while (pos < attrText.length && /\s/.test(attrText[pos])) pos++;
        if (attrText[pos] !== '=') return false;
        pos++;
        while (pos < attrText.length && /\s/.test(attrText[pos])) pos++;
        const q = attrText[pos];
        if (q !== '"' && q !== "'") return false;
        pos++;
        const end = attrText.indexOf(q, pos);
        if (end === -1) return false;
        const val = attrText.slice(pos, end);
        pos = end + 1;
        if (/^on[a-z]+$/i.test(attrName) || attrLower === 'style' || !ALLOWED_BRAND_SVG_ATTRS[attrLower]) {
          return false;
        }
        const decoded = decodeBrandSvgEntities(val);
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

  function sanitizeBrandLogo(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.svg !== 'string') return null;
    const svg = raw.svg.trim();
    if (!isStrictSafeBrandSvg(svg)) return null;
    // Always recompute multicolor from the validated SVG rather than trusting storage flags.
    return { svg, multicolor: isMulticolorBrandSvgText(svg) };
  }

  function loadCachedBrandLogos() {
    const loaded = {};
    try {
      const raw = window.localStorage.getItem(BRAND_LOGOS_STORAGE_KEY);
      if (!raw) return loaded;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return loaded;
      for (let i = 0; i < BRAND_LOGO_KEYS.length; i++) {
        const key = BRAND_LOGO_KEYS[i];
        const clean = sanitizeBrandLogo(parsed[key]);
        if (clean) loaded[key] = clean;
      }
    } catch (e) {}
    return loaded;
  }

  let liveBrandLogos = loadCachedBrandLogos();

  function syncAgyCssLogoVar() {
    try {
      const agyLogo = resolveBrandLogo('agy');
      if (!agyLogo || !agyLogo.svg) return;
      const rootEl = document.documentElement;
      if (rootEl && rootEl.style && typeof rootEl.style.setProperty === 'function') {
        rootEl.style.setProperty(
          '--ag-ext-agy-logo-url',
          `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(agyLogo.svg)}")`,
        );
      }
    } catch (e) {}
  }

  function persistBrandLogos() {
    try {
      const out = {};
      for (let i = 0; i < BRAND_LOGO_KEYS.length; i++) {
        const key = BRAND_LOGO_KEYS[i];
        if (liveBrandLogos[key]) out[key] = liveBrandLogos[key];
      }
      window.localStorage.setItem(BRAND_LOGOS_STORAGE_KEY, JSON.stringify(out));
    } catch (e) {}
  }

  function applyBrandLogosFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    let changed = false;
    let sawValid = false;
    for (let i = 0; i < BRAND_LOGO_KEYS.length; i++) {
      const key = BRAND_LOGO_KEYS[i];
      const clean = sanitizeBrandLogo(payload[key]);
      if (!clean) continue;
      sawValid = true;
      const prev = liveBrandLogos[key] || BRAND_LOGO_FALLBACKS[key];
      if (!prev || prev.svg !== clean.svg || prev.multicolor !== clean.multicolor) {
        changed = true;
      }
      liveBrandLogos[key] = clean;
    }
    if (sawValid) {
      persistBrandLogos();
      syncAgyCssLogoVar();
    }
    return changed;
  }

  function resolveBrandLogo(provider) {
    const key = String(provider || '').toLowerCase();
    const live = liveBrandLogos[key];
    if (live && live.svg) return live;
    return BRAND_LOGO_FALLBACKS[key] || null;
  }

  syncAgyCssLogoVar();

  function parseSvgAttributes(attrText) {
    const attrs = [];
    const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = attrRe.exec(String(attrText || '')))) {
      attrs.push([m[1], m[2] !== undefined ? m[2] : m[3]]);
    }
    return attrs;
  }

  function buildInlineMonochromeSvg(rawSvg) {
    const svgText = String(rawSvg || '').trim();
    if (!svgText.startsWith('<svg') || !svgText.endsWith('</svg>')) return null;
    const root = document.createElementNS(VENDOR_SVG_NS, 'svg');
    const stack = [root];
    const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:.-]*)([^<>]*?)(\/?)>/g;
    let hasRoot = false;
    let m;
    while ((m = tagRe.exec(svgText))) {
      const isClose = m[1] === '/';
      const tagName = m[2];
      const attrText = m[3] || '';
      const selfClose = m[4] === '/';
      if (isClose) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const parent = stack[stack.length - 1];
      if (!parent) return null;
      const node =
        tagName.toLowerCase() === 'svg' && !hasRoot
          ? root
          : document.createElementNS(VENDOR_SVG_NS, tagName);
      if (node === root) {
        if (hasRoot) continue;
        hasRoot = true;
        node.setAttribute('class', 'ag-ext-brand-svg');
        node.setAttribute('aria-hidden', 'true');
      }
      const attrs = parseSvgAttributes(attrText);
      for (let i = 0; i < attrs.length; i++) {
        const name = attrs[i][0];
        const value = attrs[i][1];
        if (node === root && (name === 'class' || name === 'aria-hidden' || name === 'xmlns')) continue;
        node.setAttribute(name, value);
      }
      if (node !== root || parent !== root) {
        parent.appendChild(node);
      }
      if (!selfClose) stack.push(node);
    }
    if (!hasRoot) return null;
    return root;
  }

  function buildVendorIconEl(provider, size, titleText) {
    const key = String(provider || '').toLowerCase();
    const icon = document.createElement('span');
    icon.className = 'ag-ext-brand-icon';
    icon.setAttribute('data-brand', key);
    const dim = Number(size) > 0 ? Number(size) : 14;
    icon.style.width = `${dim}px`;
    icon.style.height = `${dim}px`;
    const label = titleText === null || titleText === undefined ? '' : String(titleText).trim();
    if (label) icon.setAttribute('aria-label', label);
    const logo = resolveBrandLogo(key);
    if (!logo || !logo.svg) return icon;
    if (logo.multicolor === true) {
      const img = document.createElement('img');
      img.className = 'ag-ext-brand-img';
      img.setAttribute('alt', '');
      img.setAttribute('aria-hidden', 'true');
      img.setAttribute('src', `data:image/svg+xml;charset=utf-8,${encodeURIComponent(logo.svg)}`);
      img.style.width = '100%';
      img.style.height = '100%';
      img.style.display = 'block';
      img.style.objectFit = 'contain';
      icon.appendChild(img);
      return icon;
    }
    const svgEl = buildInlineMonochromeSvg(logo.svg);
    if (svgEl) icon.appendChild(svgEl);
    return icon;
  }

  let disposed = false;
  let quotaData = readCachedQuota();
  let isFetching = false;
  let bridgeOk = Boolean(quotaData);
  let bridgeError = '';
  let lastSuccessFetchMs = 0;
  let consecutiveBridgeFailures = 0;
  let coldBootTimer = null;
  let coldBootRetryIdx = 0;
  let tooltipOpen = false;
  let tooltipPinned = false;
  let tooltipProvider = 'gpt'; // 'gpt' | 'opc' | 'agy'
  let tooltipAnchorEl = null;
  let addFormOpen = false;
  let addFormError = '';
  let addFormDraft = null;
  let cardActionError = '';
  let showInactiveCards = false;
  let activeDragCleanup = null;
  let hoverCloseTimer = null;
  let hoverOpenTimer = null;
  let agyHoverWaitTimer = null;
  let pointerPressedInBar = false;
  let postDragLocked = false;
  let postDragMoveListener = null;
  let postDragCleanupTimer = null;
  let pollTimer = null;
  let syncTimer = null;
  let sidebarCompact = false;
  let observedSidebarEl = null;
  let sidebarResizeObserver = null;
  let lastStateSig = '';
  let orderPrefs = readOrderPrefs();
  let dragSuppressUntil = 0;
  let activeDrag = null;
  const dragCleanups = [];
  const boundDragEls = new WeakSet();
  const boundAgyEls = new WeakSet();

  function getCurrentLang() {
    try {
      const attr = String(document.documentElement?.getAttribute('data-ag-lang') || '').trim();
      if (attr) {
        const low = attr.toLowerCase();
        if (low === 'en') return 'en';
        if (low.startsWith('ja')) return 'ja';
        if (low.startsWith('zh')) return 'zh-CN';
      }
    } catch (e) {}
    try {
      const rt = String(window.__ag_runtime_ui_lang || '').trim().toLowerCase();
      if (rt === 'en') return 'en';
      if (rt.startsWith('zh')) return 'zh-CN';
    } catch (e) {}
    if (ctx?.modules?.i18n === false) return 'en';
    const inst = String(ctx?.config?.installedLocale || 'zh-CN').trim().toLowerCase();
    if (inst === 'none') return 'en';
    if (inst.startsWith('ja')) return 'ja';
    return 'zh-CN';
  }

  function isZhLang() {
    return getCurrentLang() === 'zh-CN';
  }

  function normalizeStyle(v) {
    if (v === 'bar' || v === 'ring' || v === 'compact') return v;
    return 'bar';
  }

  function normalizeClick(v) {
    if (v === 'popover' || v === 'refresh' || v === 'settings') return v;
    return 'popover';
  }

  function readUpstreamPrefs() {
    try {
      const raw = window.localStorage.getItem(UPSTREAM_PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            style: normalizeStyle(parsed.style),
            click: normalizeClick(parsed.click),
            reset5h: Boolean(parsed.reset5h),
            upstreamSkin: parsed.upstreamSkin !== undefined ? Boolean(parsed.upstreamSkin) : Boolean(window.__ag_quota_bar_upstream_skin),
            cardFade: parsed.cardFade !== undefined ? Boolean(parsed.cardFade) : Boolean(window.__ag_quota_bar_card_fade)
          };
        }
      }
    } catch (e) {}

    try {
      const cookies = String(document.cookie || '').split(';');
      for (let i = 0; i < cookies.length; i++) {
        const part = cookies[i].trim();
        if (!part.startsWith(UPSTREAM_COOKIE_KEY + '=')) continue;
        const val = decodeURIComponent(part.slice(UPSTREAM_COOKIE_KEY.length + 1));
        const fields = val.split('|');
        return {
          style: normalizeStyle(fields[0]),
          click: normalizeClick(fields[1]),
          reset5h: fields[2] === '1',
          upstreamSkin: fields[4] !== undefined ? fields[4] === '1' : Boolean(window.__ag_quota_bar_upstream_skin),
          cardFade: fields[5] !== undefined ? fields[5] === '1' : Boolean(window.__ag_quota_bar_card_fade)
        };
      }
    } catch (e) {}

    return {
      style: normalizeStyle(window.__ag_quota_bar_style),
      click: normalizeClick(window.__ag_quota_bar_click),
      reset5h: Boolean(window.__ag_quota_bar_reset_5h),
      upstreamSkin: Boolean(window.__ag_quota_bar_upstream_skin),
      cardFade: Boolean(window.__ag_quota_bar_card_fade)
    };
  }

  function normalizeOrder(raw) {
    const valid = new Set(DEFAULT_ORDER);
    const out = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const k = String(raw[i] || '').toLowerCase();
        if (valid.has(k) && !out.includes(k)) out.push(k);
      }
    }
    for (let i = 0; i < DEFAULT_ORDER.length; i++) {
      if (!out.includes(DEFAULT_ORDER[i])) out.push(DEFAULT_ORDER[i]);
    }
    return out;
  }

  function readOrderPrefs() {
    try {
      const raw = window.localStorage.getItem(ORDER_STORAGE_KEY);
      if (raw) return normalizeOrder(JSON.parse(raw));
    } catch (e) {}
    return [...DEFAULT_ORDER];
  }

  function writeOrderPrefs(nextOrder) {
    orderPrefs = normalizeOrder(nextOrder);
    try {
      window.localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(orderPrefs));
    } catch (e) {}
  }

  function isCacheTimestampFresh(isoOrMs, nowMs = Date.now()) {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
    if (!Number.isFinite(ms)) return false;
    const age = nowMs - ms;
    return age <= CACHE_MAX_AGE_MS && age >= -60_000;
  }

  function sanitizeQuotaCacheAge(parsed, nowMs = Date.now()) {
    if (!parsed || typeof parsed !== 'object') return null;
    const topFresh =
      (parsed.cachedAt !== undefined && isCacheTimestampFresh(parsed.cachedAt, nowMs)) ||
      (parsed.fetchedAt && isCacheTimestampFresh(parsed.fetchedAt, nowMs));
    if (!topFresh) return null;
    const baseMs = Number.isFinite(Number(parsed.cachedAt))
      ? Number(parsed.cachedAt)
      : Date.parse(String(parsed.fetchedAt));
    const checkSource = (src) => {
      if (!src || !src.ok) return false;
      return isCacheTimestampFresh(src.staleAt || baseMs, nowMs);
    };
    const next = { ...parsed };
    if (next.gpt && !checkSource(next.gpt)) {
      next.gpt = { ok: false, error: next.gpt.liveError || next.gpt.error || 'expired' };
    }
    if (next.opc && typeof next.opc === 'object') {
      const goOk = checkSource(next.opc.go);
      const zenOk = checkSource(next.opc.zen);
      next.opc = {
        ...next.opc,
        ok: Boolean(goOk || zenOk),
        go: goOk ? next.opc.go : { ok: false, error: next.opc.go?.liveError || next.opc.go?.error || 'expired' },
        zen: zenOk
          ? next.opc.zen
          : { ok: false, dailyRequests: null, weeklyRequests: null, monthlyRequests: null, todaySteps: null, todayTokens: null },
      };
      if (!goOk) {
        next.opc.rem5h = null;
        next.opc.reset5hAt = null;
        next.opc.rem7d = null;
        next.opc.reset7dAt = null;
      }
    }
    return next.gpt?.ok || next.opc?.ok || hasLiveUpcomingResets(next.upcomingResets, nowMs) ? next : null;
  }

  function readCachedQuota() {
    try {
      const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return sanitizeQuotaCacheAge(parsed);
    } catch (e) {
      return null;
    }
  }

  function writeCachedQuota(payload) {
    try {
      const stamped = payload && typeof payload === 'object' ? { ...payload, cachedAt: Date.now() } : payload;
      window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(stamped));
    } catch (e) {}
  }

  function levelOfRemaining(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'muted';
    if (pct <= 15) return 'crit';
    if (pct <= 35) return 'warn';
    return 'ok';
  }

  function formatPctOneDecimal(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '--';
    return `${(Math.round(pct * 10) / 10).toFixed(1)}%`;
  }

  function formatCompactPct(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '--';
    return `${Math.round(pct)}%`;
  }

  function formatCompactCountdown(isoStr, nowMs, isZh) {
    if (!isoStr) return '';
    const target = Date.parse(isoStr);
    if (!Number.isFinite(target)) return '';
    const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
    if (diffSec < 60) return isZh ? '<1min' : '<1m';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isZh ? `${mins}min` : `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hours < 24) {
      if (isZh) return remM > 0 ? `${hours}h ${remM}min` : `${hours}h`;
      return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
    }
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    if (isZh) return remH > 0 ? `${days}天 ${remH}h` : `${days}天`;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function formatResetCountdown(isoStr, nowMs, isZh) {
    if (!isoStr) return '';
    const target = Date.parse(isoStr);
    if (!Number.isFinite(target)) return '';
    const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
    if (diffSec < 60) return isZh ? '<1分钟' : '<1m';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isZh ? `${mins}分钟` : `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hours < 24) {
      if (isZh) return remM > 0 ? `${hours}小时${remM}分` : `${hours}小时`;
      return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
    }
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    if (isZh) return remH > 0 ? `${days}天${remH}小时` : `${days}天`;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function formatClockTime(isoStr) {
    if (!isoStr) return '';
    const ms = Date.parse(isoStr);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `${hh}:${mm}`;
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${m}/${day} ${hh}:${mm}`;
  }

  function formatUpdatedClock(isoStr, nowMs, isZh) {
    if (!isoStr) return isZh ? '待同步' : 'Pending';
    const ms = Date.parse(isoStr);
    if (!Number.isFinite(ms)) return '';
    const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
    if (diffSec < 15) return isZh ? '刚刚更新' : 'Updated just now';
    if (diffSec < 60) return isZh ? `${diffSec}秒前更新` : `Updated ${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isZh ? `${mins}分钟前更新` : `Updated ${mins}m ago`;
    const hours = Math.floor(mins / 60);
    return isZh ? `${hours}小时前更新` : `Updated ${hours}h ago`;
  }

  function isHorizontalFlexRow(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return false;
    try {
      const cs = window.getComputedStyle(el);
      return (cs.display === 'flex' || cs.display === 'inline-flex') && String(cs.flexDirection || '').startsWith('row');
    } catch (e) {
      return false;
    }
  }

  function resolveSidebarMountTarget(settingsBtn) {
    if (!settingsBtn || !settingsBtn.parentElement) return null;
    const directParent = settingsBtn.parentElement;
    const bodyEl = document.body;
    const docEl = document.documentElement;
    let anchor = settingsBtn;
    let parent = directParent;
    let hops = 0;
    while (parent && parent !== bodyEl && parent !== docEl && hops < 4 && isHorizontalFlexRow(parent)) {
      const nextParent = parent.parentElement;
      if (!nextParent || nextParent === bodyEl || nextParent === docEl) {
        return { parent: directParent, anchor: settingsBtn };
      }
      anchor = parent;
      parent = nextParent;
      hops += 1;
    }
    return { parent, anchor };
  }

  function buildRingSvg(outerPct, innerPct, sizePx = 16, compactPalette = false) {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', compactPalette ? 'ag-ext-ring-svg ag-ext-compact-ring-svg' : 'ag-ext-ring-svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(sizePx));
    svg.setAttribute('height', String(sizePx));
    svg.setAttribute('aria-hidden', 'true');

    const addRing = (radius, strokeWidth, pct, slot) => {
      const track = document.createElementNS(SVG_NS, 'circle');
      track.setAttribute('class', 'ag-ext-ring-track');
      track.setAttribute('cx', '8');
      track.setAttribute('cy', '8');
      track.setAttribute('r', String(radius));
      track.setAttribute('stroke-width', String(strokeWidth));
      svg.appendChild(track);

      if (typeof pct === 'number' && Number.isFinite(pct) && pct > 0) {
        const C = 2 * Math.PI * radius;
        const offset = C * (1 - Math.max(0, Math.min(100, pct)) / 100);
        const arc = document.createElementNS(SVG_NS, 'circle');
        arc.setAttribute('class', 'ag-ext-ring-arc');
        arc.setAttribute('data-level', levelOfRemaining(pct));
        arc.setAttribute('data-ring-slot', slot);
        arc.setAttribute('cx', '8');
        arc.setAttribute('cy', '8');
        arc.setAttribute('r', String(radius));
        arc.setAttribute('stroke-width', String(strokeWidth));
        arc.setAttribute('stroke-dasharray', C.toFixed(3));
        arc.setAttribute('stroke-dashoffset', offset.toFixed(3));
        arc.setAttribute('transform', 'rotate(-90 8 8)');
        svg.appendChild(arc);
      }
    };

    let effOuter = outerPct;
    let effInner = innerPct;
    if ((effOuter === null || effOuter === undefined) && effInner !== null && effInner !== undefined) {
      effOuter = effInner;
      effInner = null;
    }

    if (effInner === null || effInner === undefined) {
      addRing(compactPalette ? 5.9 : 5.8, compactPalette ? 1.95 : 2.2, effOuter, 'outer');
    } else if (compactPalette) {
      addRing(6.3, 1.85, effOuter, 'outer');
      addRing(3.5, 1.7, effInner, 'inner');
    } else {
      addRing(6.2, 2.0, effOuter, 'outer');
      addRing(3.5, 1.9, effInner, 'inner');
    }
    return svg;
  }

  function buildRefreshIconSvg() {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p1 = document.createElementNS(SVG_NS, 'path');
    p1.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36');
    const p2 = document.createElementNS(SVG_NS, 'polyline');
    p2.setAttribute('points', '21 3 21 9 15 9');
    svg.appendChild(p1);
    svg.appendChild(p2);
    return svg;
  }

  function recomputeCardsLive(rawList, nowMs = Date.now()) {
    const list = Array.isArray(rawList) ? rawList : [];
    const dayMs = 24 * 3600 * 1000;
    return list
      .filter((c) => c && typeof c === 'object')
      .map((c) => {
        const parsed = Date.parse(c.expiresAt);
        const valid = Number.isFinite(parsed);
        const expired = valid ? parsed <= nowMs : true;
        const remainingMs = valid ? Math.max(0, parsed - nowMs) : 0;
        let urgency;
        if (expired || c.status === 'used') urgency = 'none';
        else if (remainingMs <= dayMs) urgency = 'crit';
        else if (remainingMs <= 2 * dayMs) urgency = 'warn';
        else urgency = 'ok';
        return { ...c, expired, remainingMs, urgency };
      })
      .sort((a, b) => {
        const ta = Date.parse(a.expiresAt);
        const tb = Date.parse(b.expiresAt);
        return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
      });
  }

  function getActiveCardsSummary() {
    const list = recomputeCardsLive(quotaData?.resetCards, Date.now());
    const active = list.filter((c) => c.status === 'active' && !c.expired);
    let worstUrgency = 'none';
    for (let i = 0; i < active.length; i++) {
      if (active[i].urgency === 'crit') {
        worstUrgency = 'crit';
        break;
      }
      if (active[i].urgency === 'warn') worstUrgency = 'warn';
      else if (worstUrgency === 'none') worstUrgency = 'ok';
    }
    return { active, count: active.length, worstUrgency };
  }

  function isLiveUpcomingResetItem(item, nowMs) {
    if (!item || typeof item !== 'object') return false;
    if (item.type !== 'direct_reset' || item.status !== 'announced') return false;
    const deadlineMs = Date.parse(item.deadlineAt);
    return Number.isFinite(deadlineMs) && deadlineMs > nowMs;
  }

  function hasLiveUpcomingResets(upcomingResets, nowMs) {
    if (!upcomingResets || typeof upcomingResets !== 'object') return false;
    return isLiveUpcomingResetItem(upcomingResets.gpt, nowMs) || isLiveUpcomingResetItem(upcomingResets.agy, nowMs);
  }

  function getLiveUpcomingReset(provider, nowMs) {
    const item = quotaData?.upcomingResets?.[provider];
    return isLiveUpcomingResetItem(item, nowMs) ? item : null;
  }

  function formatGmt8LiveShortLabel(deadlineAt, nowMs, isZh) {
    const deadlineMs = Date.parse(deadlineAt);
    if (!Number.isFinite(deadlineMs)) return '';
    const HOUR_MS = 3600 * 1000;
    const DAY_MS = 24 * HOUR_MS;
    const dIso = new Date(deadlineMs + 8 * HOUR_MS).toISOString();
    const dKey = dIso.slice(0, 10);
    const hhmm = dIso.slice(11, 16);
    const todayKey = new Date(nowMs + 8 * HOUR_MS).toISOString().slice(0, 10);
    const tmrKey = new Date(nowMs + DAY_MS + 8 * HOUR_MS).toISOString().slice(0, 10);
    if (dKey === todayKey) return isZh ? `今${hhmm}` : `Today ${hhmm}`;
    if (dKey === tmrKey) return isZh ? `明${hhmm}` : `Tmr ${hhmm}`;
    const mmdd = `${dIso.slice(5, 7)}/${dIso.slice(8, 10)}`;
    return `${mmdd} ${hhmm}`;
  }

  function formatGmt8StructuredWindow(item, isZh) {
    const HOUR_MS = 3600 * 1000;
    const throughMs = Date.parse(item.windowThroughAt || item.deadlineAt);
    if (!Number.isFinite(throughMs)) return '';
    const endIso = new Date(throughMs + 8 * HOUR_MS).toISOString();
    const endKey = endIso.slice(0, 10);
    const endMmdd = `${endIso.slice(5, 7)}/${endIso.slice(8, 10)}`;
    const endHhmm = endIso.slice(11, 16);
    const fromMs = Date.parse(item.windowFromAt);
    if (Number.isFinite(fromMs) && fromMs < throughMs) {
      const startIso = new Date(fromMs + 8 * HOUR_MS).toISOString();
      const startKey = startIso.slice(0, 10);
      const startMmdd = `${startIso.slice(5, 7)}/${startIso.slice(8, 10)}`;
      const startHhmm = startIso.slice(11, 16);
      if (startKey === endKey) {
        return isZh ? `北京时间 ${startMmdd} ${startHhmm}–${endHhmm}` : `GMT+8 ${startMmdd} ${startHhmm}–${endHhmm}`;
      }
      return isZh
        ? `北京时间 ${startMmdd} ${startHhmm}–${endMmdd} ${endHhmm}`
        : `GMT+8 ${startMmdd} ${startHhmm}–${endMmdd} ${endHhmm}`;
    }
    return isZh ? `北京时间预计 ${endMmdd} ${endHhmm} 前` : `Expected by ${endMmdd} ${endHhmm} GMT+8`;
  }

  function tempResetShortLabel(item, isZh, nowMs = Date.now()) {
    const live = formatGmt8LiveShortLabel(item.deadlineAt, nowMs, isZh);
    if (live) return live;
    return isZh ? String(item.shortLabelZh || '') : String(item.shortLabelEn || item.shortLabelZh || '');
  }

  function tempResetTimingText(item, isZh, nowMs = Date.now()) {
    return String(item.timingText || formatGmt8StructuredWindow(item, isZh) || tempResetShortLabel(item, isZh, nowMs) || '');
  }

  function tempResetSummaryText(item) {
    return String(item.summaryZh || item.title || '');
  }

  function tempResetLivePillTiming(item, isZh, nowMs = Date.now()) {
    const shortLabel = tempResetShortLabel(item, isZh, nowMs);
    const structured = formatGmt8StructuredWindow(item, isZh);
    const rawTiming = String(item.timingText || '').trim();
    const liveClock = shortLabel ? (isZh ? `预计 ${shortLabel} 前` : `By ${shortLabel}`) : '';
    const hasExactClock = /\d{1,2}:\d{2}/.test(rawTiming);
    if (hasExactClock && shortLabel) {
      // Ensure relative day (今/明) stays accurate across GMT+8 midnight even if cached timingText went stale.
      const hhmmMatch = shortLabel.match(/\d{2}:\d{2}/);
      if (hhmmMatch && rawTiming.includes(hhmmMatch[0]) && !/^(今天|明天|Today|Tmr)/i.test(rawTiming)) {
        return rawTiming;
      }
      return structured ? `${liveClock}（${structured}）` : `${liveClock} · ${rawTiming}`;
    }
    if (liveClock && structured) return `${liveClock}（${structured}）`;
    if (liveClock && rawTiming && rawTiming !== shortLabel) return `${liveClock}（${rawTiming}）`;
    return liveClock || structured || rawTiming || '';
  }

  function buildTempResetPill(item, isZh, platform, nowMs = Date.now(), opts = {}) {
    const pill = document.createElement('span');
    pill.className = 'ag-ext-temp-reset-dot';
    pill.setAttribute('data-ag-ext-temp-reset', platform);
    const shortLabel = tempResetShortLabel(item, isZh, nowMs);
    pill.setAttribute('data-short-label', shortLabel);
    if (opts.compact) {
      pill.setAttribute('data-compact-pill', '1');
      pill.textContent = '⚡';
    } else {
      pill.removeAttribute('data-compact-pill');
      pill.textContent = `⚡${shortLabel}`;
    }
    const timing = tempResetLivePillTiming(item, isZh, nowMs);
    const summary = tempResetSummaryText(item);
    const titleText = [timing, summary].filter(Boolean).join(' · ');
    // Never set a native `title`: full live GMT+8 timing & summary live in aria-label only.
    pill.removeAttribute('title');
    pill.setAttribute('aria-label', titleText || `⚡${shortLabel}`);
    return pill;
  }

  function buildTempResetCard(item, isZh, titleText, cardAttr, nowMs = Date.now()) {
    const card = document.createElement('div');
    card.className = 'ag-ext-pool-card ag-ext-temp-reset-card';
    card.setAttribute('data-ag-ext-temp-reset-card', cardAttr || item.platform || '');

    const head = document.createElement('div');
    head.className = 'ag-ext-pool-head ag-ext-temp-reset-head';
    head.textContent = titleText;
    card.appendChild(head);

    const timing = tempResetTimingText(item, isZh, nowMs);
    if (timing) {
      const el = document.createElement('div');
      el.className = 'ag-ext-temp-reset-timing';
      el.textContent = timing;
      card.appendChild(el);
    }

    return card;
  }

  function renderAgyTempResetPopoverBody(poolList, isZh, nowMs) {
    const upcoming = getLiveUpcomingReset('agy', nowMs);
    if (!upcoming) {
      const emptyCard = document.createElement('div');
      emptyCard.className = 'ag-ext-pool-card ag-ext-temp-reset-card';
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? '暂无 Antigravity 官方临时重置预告' : 'No upcoming Antigravity official reset';
      emptyCard.appendChild(empty);
      poolList.appendChild(emptyCard);
      return;
    }
    poolList.appendChild(
      buildTempResetCard(
        upcoming,
        isZh,
        isZh ? 'Antigravity 官方临时重置预告' : 'Antigravity Upcoming Official Reset',
        'agy',
        nowMs,
      ),
    );
  }

  function syncAgyTempResetPill(isZh, nowMs, stylePref = 'compact') {
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    const upcoming = !sidebarCompact ? getLiveUpcomingReset('agy', nowMs) : null;
    let pill = document.getElementById(AGY_TEMP_RESET_PILL_ID);
    if (!agyWrap || !upcoming) {
      pill?.remove();
      if (agyWrap) {
        agyWrap.removeAttribute('data-ag-ext-agy-host');
        agyWrap.removeAttribute('data-ag-ext-agy-style');
      }
      if (tooltipOpen && tooltipProvider === 'agy') {
        closeTooltip();
      }
      return;
    }

    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.id = AGY_TEMP_RESET_PILL_ID;
      pill.className = 'ag-ext-temp-reset-dot ag-ext-agy-companion-pill';
      pill.setAttribute('data-ag-ext-quota-ui', '1');
      pill.setAttribute('data-ag-ext-temp-reset', 'agy');
      pill.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      pill.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const live = getLiveUpcomingReset('agy', Date.now());
        if (!live) {
          syncAgyTempResetPill(isZhLang(), Date.now(), readUpstreamPrefs().style);
          return;
        }
        dismissAgyTooltip();
        tooltipProvider = 'agy';
        tooltipAnchorEl = pill;
        cancelHoverClose();
        tooltipOpen = true;
        tooltipPinned = true;
        renderTooltip();
        positionTooltip(pill);
      });
    }
    if (pill.parentElement !== agyWrap) {
      agyWrap.appendChild(pill);
    }
    agyWrap.setAttribute('data-ag-ext-agy-host', '1');
    agyWrap.setAttribute('data-ag-ext-agy-style', stylePref);
    const isCompactStyle = stylePref === 'compact';
    const shortLabel = tempResetShortLabel(upcoming, isZh, nowMs);
    pill.setAttribute('data-short-label', shortLabel);
    if (isCompactStyle) {
      pill.setAttribute('data-compact-pill', '1');
      if (pill.textContent !== '⚡') pill.textContent = '⚡';
    } else {
      pill.removeAttribute('data-compact-pill');
      const label = `⚡${shortLabel}`;
      if (pill.textContent !== label) pill.textContent = label;
    }
    const timing = tempResetLivePillTiming(upcoming, isZh, nowMs);
    const rawSummary = tempResetSummaryText(upcoming);
    const summary = String(rawSummary || '').replace(/\bAGY\b/g, PROVIDER_DISPLAY_NAMES.agy);
    const formalName = PROVIDER_DISPLAY_NAMES.agy;
    const heading = isZh
      ? `${formalName} 官方临时重置预告`
      : `${formalName} Upcoming Official Reset`;
    const detail = [timing, summary].filter(Boolean).join(' · ') || shortLabel;
    // Never set a native `title` on the AGY companion pill either; keep full details in aria-label.
    pill.removeAttribute('title');
    pill.setAttribute('aria-label', `${heading} · ${detail}`);
  }

  function getProviderData(provider) {
    if (provider === 'gpt') {
      const g = quotaData?.gpt || {};
      return {
        provider: 'gpt',
        code: 'GPT',
        ok: Boolean(g.ok),
        rem5h: typeof g.rem5h === 'number' ? g.rem5h : null,
        rem7d: typeof g.rem7d === 'number' ? g.rem7d : null,
        reset5hAt: g.reset5hAt || null,
        reset7dAt: g.reset7dAt || null,
        planType: g.planType || 'Plus',
        staleMin: g.staleMin ?? null,
        accountEmailMask: typeof g.accountEmailMask === 'string' ? g.accountEmailMask : null
      };
    }
    const o = quotaData?.opc || {};
    return {
      provider: 'opc',
      code: 'OPC',
      ok: Boolean(o.ok),
      rem5h: typeof o.rem5h === 'number' ? o.rem5h : null,
      rem7d: typeof o.rem7d === 'number' ? o.rem7d : null,
      reset5hAt: o.reset5hAt || null,
      reset7dAt: o.reset7dAt || null,
      go: o.go || null,
      zen: o.zen || null
    };
  }

  function clearReconnectTimer() {
    if (coldBootTimer) {
      clearTimeout(coldBootTimer);
      coldBootTimer = null;
    }
    coldBootRetryIdx = 0;
  }

  function scheduleReconnect() {
    if (disposed || coldBootTimer) return;
    const delay = COLD_BOOT_RETRY_SCHEDULE_MS[Math.min(coldBootRetryIdx, COLD_BOOT_RETRY_SCHEDULE_MS.length - 1)];
    coldBootRetryIdx += 1;
    coldBootTimer = setTimeout(() => {
      coldBootTimer = null;
      if (!disposed) void fetchQuota(false);
    }, delay);
  }

  function isEditingAddForm() {
    const ttEl = document.getElementById(TOOLTIP_ID);
    return Boolean(
      addFormOpen &&
        ttEl &&
        document.activeElement &&
        typeof ttEl.contains === 'function' &&
        ttEl.contains(document.activeElement)
    );
  }

  async function fetchQuota(force = false) {
    if (disposed || isFetching) return;
    isFetching = true;
    renderAllRows();
    if (tooltipOpen && !isEditingAddForm()) renderTooltip();
    try {
      const url = `${BRIDGE_BASE}/api/quota${force ? '?force=1' : ''}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json && json.ok) {
        const brandLogosChanged = applyBrandLogosFromPayload(json.brandLogos);
        if (brandLogosChanged && !disposed) {
          renderAllRows();
          if (tooltipOpen && !isEditingAddForm()) renderTooltip();
        }
        const nowMs = Date.now();
        const hasQuotaData = Boolean(json.gpt?.ok || json.opc?.ok);
        const hasUpcomingData = hasLiveUpcomingResets(json.upcomingResets, nowMs);
        const freshPrev = sanitizeQuotaCacheAge(quotaData, nowMs);
        const hadCachedQuota = Boolean(freshPrev && (freshPrev.gpt?.ok || freshPrev.opc?.ok));
        if (hasQuotaData || !hadCachedQuota) {
          quotaData = json;
          if (hasQuotaData || hasUpcomingData) {
            writeCachedQuota(json);
          } else {
            try { window.localStorage.removeItem(CACHE_STORAGE_KEY); } catch (e) {}
          }
        } else {
          const prevGptMask = typeof freshPrev?.gpt?.accountEmailMask === 'string' ? freshPrev.gpt.accountEmailMask : null;
          const liveGptMask = typeof json.gpt?.accountEmailMask === 'string' ? json.gpt.accountEmailMask : null;
          const switchedGptAccount = Boolean(prevGptMask && liveGptMask && prevGptMask !== liveGptMask);
          const mergedGpt = freshPrev?.gpt?.ok && !switchedGptAccount
            ? { ...freshPrev.gpt, accountEmailMask: liveGptMask }
            : json.gpt;
          quotaData = {
            ...freshPrev,
            gpt: mergedGpt,
            ...(json.meta && typeof json.meta === 'object' ? { meta: json.meta } : {}),
            ...(Array.isArray(json.resetCards) ? { resetCards: json.resetCards } : {}),
            ...(json.upcomingResets && typeof json.upcomingResets === 'object'
              ? { upcomingResets: json.upcomingResets }
              : {}),
          };
          writeCachedQuota(quotaData);
        }
        lastSuccessFetchMs = Date.now();
        consecutiveBridgeFailures = 0;
        clearReconnectTimer();
        bridgeOk = true;
        bridgeError = '';
      } else {
        consecutiveBridgeFailures += 1;
        bridgeError = json?.error || 'bridge_error';
        if (!quotaData || consecutiveBridgeFailures >= 2) {
          bridgeOk = false;
        }
        scheduleReconnect();
      }
    } catch (e) {
      consecutiveBridgeFailures += 1;
      bridgeError = e?.message || 'offline';
      if (!quotaData || consecutiveBridgeFailures >= 2) {
        bridgeOk = false;
      }
      scheduleReconnect();
    } finally {
      isFetching = false;
      if (!disposed) {
        renderAllRows();
        if (tooltipOpen && !isEditingAddForm()) renderTooltip();
      }
    }
  }

  async function mutateResetCards(method, pathSuffix, bodyObj) {
    const res = await fetch(`${BRIDGE_BASE}${pathSuffix}`, {
      method,
      headers: bodyObj ? { 'Content-Type': 'application/json' } : undefined,
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
      signal: AbortSignal.timeout(6000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    if (!quotaData || typeof quotaData !== 'object') quotaData = {};
    quotaData.resetCards = json.cards || [];
    writeCachedQuota(quotaData);
    renderAllRows();
    if (tooltipOpen) renderTooltip();
  }

  function openModelsSettingsTab() {
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    if (settingsBtn) settingsBtn.click();
    setTimeout(() => {
      const nav =
        document.querySelector('[data-testid="settings-nav-item-Models"]') ||
        document.querySelector('[data-testid="settings-nav-item-models"]') ||
        document.querySelector('[data-testid="settings-nav-item-Appearance"]');
      if (nav) (nav.querySelector('button') || nav).click();
    }, 120);
  }

  function dismissAgyTooltip() {
    const agyTt = document.getElementById('ag-quota-tooltip');
    if (agyTt && (agyTt.getAttribute('data-open') === '1' || agyTt.getAttribute('data-visible') === '1')) {
      agyTt.removeAttribute('data-open');
      agyTt.removeAttribute('data-visible');
    }
    const agyBtn = document.getElementById('ag-sidebar-quota-btn');
    if (agyBtn) {
      if (agyBtn.getAttribute('aria-expanded') === 'true') {
        agyBtn.setAttribute('aria-expanded', 'false');
      }
      try {
        agyBtn.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      } catch (e) {}
    }
  }

  function cancelHoverOpen() {
    if (hoverOpenTimer) {
      clearTimeout(hoverOpenTimer);
      hoverOpenTimer = null;
    }
  }

  function cancelAgyHoverWait() {
    if (agyHoverWaitTimer) {
      clearTimeout(agyHoverWaitTimer);
      agyHoverWaitTimer = null;
    }
    document.body?.removeAttribute('data-ag-ext-agy-hover-wait');
  }

  function isPointerInsideQuotaBars(clientX, clientY) {
    const ids = [AGY_WRAP_ID, GPT_WRAP_ID, OPC_WRAP_ID];
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let any = false;
    for (let i = 0; i < ids.length; i++) {
      const node = document.getElementById(ids[i]);
      if (!node || !node.isConnected) continue;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      any = true;
      if (r.left < left) left = r.left;
      if (r.top < top) top = r.top;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    if (!any) return false;
    const pad = 6;
    return clientX >= left - pad && clientX <= right + pad && clientY >= top - pad && clientY <= bottom + pad;
  }

  function exitPostDragLock() {
    postDragLocked = false;
    document.body?.removeAttribute('data-ag-ext-post-drag');
    if (postDragCleanupTimer) {
      clearTimeout(postDragCleanupTimer);
      postDragCleanupTimer = null;
    }
    if (postDragMoveListener) {
      window.removeEventListener('pointermove', postDragMoveListener, true);
      postDragMoveListener = null;
    }
  }

  function enterPostDragLock() {
    exitPostDragLock();
    postDragLocked = true;
    document.body?.setAttribute('data-ag-ext-post-drag', '1');
    closeTooltip();
    dismissAgyTooltip();
    postDragCleanupTimer = setTimeout(() => {
      postDragCleanupTimer = null;
      if (postDragLocked) {
        closeTooltip();
        dismissAgyTooltip();
      }
    }, 60);
    postDragMoveListener = (moveEv) => {
      if (!postDragLocked) return;
      if (!isPointerInsideQuotaBars(moveEv.clientX, moveEv.clientY)) {
        exitPostDragLock();
      }
    };
    window.addEventListener('pointermove', postDragMoveListener, true);
  }

  function cancelHoverClose() {
    if (hoverCloseTimer) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
  }

  function scheduleHoverClose() {
    cancelHoverClose();
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = null;
      if (!tooltipPinned) closeTooltip();
    }, 180);
  }

  let lastPointerX = null;
  let lastPointerY = null;

  function handleDocumentPointerMove(ev) {
    if (typeof ev?.clientX === 'number' && Number.isFinite(ev.clientX) && typeof ev?.clientY === 'number' && Number.isFinite(ev.clientY)) {
      lastPointerX = ev.clientX;
      lastPointerY = ev.clientY;
    }
  }

  function isPointerInsideOpenPopover(event) {
    let x = lastPointerX;
    let y = lastPointerY;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      if (typeof event?.clientX === 'number' && typeof event?.clientY === 'number') {
        x = event.clientX;
        y = event.clientY;
      }
    }
    for (const id of [TOOLTIP_ID, BRIDGE_ID]) {
      const el = document.getElementById(id);
      if (!el) continue;
      try {
        if (typeof el.matches === 'function' && el.matches(':hover')) return true;
      } catch (e) {}
      try {
        const r = el.getBoundingClientRect();
        if (
          r &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          r.width > 0 &&
          r.height > 0 &&
          x >= r.left &&
          x <= r.right &&
          y >= r.top &&
          y <= r.bottom
        ) {
          return true;
        }
      } catch (e) {}
    }
    return false;
  }

  function ensureHoverBridge() {
    let bridge = document.getElementById(BRIDGE_ID);
    if (bridge) return bridge;
    bridge = document.createElement('div');
    bridge.id = BRIDGE_ID;
    bridge.setAttribute('data-ag-ext-quota-ui', '1');
    bridge.setAttribute('aria-hidden', 'true');
    bridge.style.position = 'fixed';
    bridge.style.zIndex = '2147483646';
    bridge.style.background = 'transparent';
    bridge.style.pointerEvents = 'auto';
    bridge.addEventListener('mouseenter', () => {
      cancelHoverClose();
      cancelHoverOpen();
      cancelAgyHoverWait();
    });
    bridge.addEventListener('mouseleave', () => {
      if (!tooltipPinned) scheduleHoverClose();
    });
    document.body?.appendChild(bridge);
    return bridge;
  }

  function hideHoverBridge() {
    const bridge = document.getElementById(BRIDGE_ID);
    if (bridge) bridge.style.display = 'none';
  }

  function removeHoverBridge() {
    const bridge = document.getElementById(BRIDGE_ID);
    if (!bridge) return;
    bridge.style.display = 'none';
    bridge.remove();
  }

  function closeTooltip() {
    cancelHoverClose();
    removeHoverBridge();
    if (!tooltipOpen) return;
    cancelAgyHoverWait();
    tooltipOpen = false;
    tooltipPinned = false;
    tooltipAnchorEl = null;
    addFormOpen = false;
    addFormError = '';
    addFormDraft = null;
    cardActionError = '';
    const tt = document.getElementById(TOOLTIP_ID);
    if (tt) {
      tt.removeAttribute('data-open');
      tt.removeAttribute('data-visible');
    }
    [GPT_WRAP_ID, OPC_WRAP_ID].forEach((id) => {
      const w = document.getElementById(id);
      const b = w?.querySelector('.ag-ext-btn');
      if (b) b.setAttribute('aria-expanded', 'false');
    });
  }

  function positionTooltip(anchorEl) {
    const tt = document.getElementById(TOOLTIP_ID);
    if (!tt || !anchorEl) {
      hideHoverBridge();
      return;
    }
    const ar = anchorEl.getBoundingClientRect();
    if (ar.width <= 0 || ar.height <= 0) {
      hideHoverBridge();
      return;
    }

    tt.style.visibility = 'hidden';
    tt.setAttribute('data-open', '1');
    tt.setAttribute('data-visible', '1');
    const tr = tt.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;

    let left = sidebarCompact ? ar.right + 10 : ar.left;
    let top = sidebarCompact ? ar.bottom - tr.height : ar.top - tr.height - 8;
    if (!sidebarCompact && top < 10) {
      top = ar.bottom + 8;
    }

    left = Math.max(10, Math.min(left, vw - tr.width - 10));
    top = Math.max(10, Math.min(top, vh - tr.height - 10));
    tt.style.left = `${Math.round(left)}px`;
    tt.style.top = `${Math.round(top)}px`;
    tt.style.visibility = '';

    // Transparent fixed hover bridge sealing the corridor between an above-anchor
    // popover's bottom edge and the anchor row's top edge (prevents sibling hover theft).
    if (!sidebarCompact && top + tr.height <= ar.top + 1) {
      const bridge = ensureHoverBridge();
      const bridgeTop = Math.floor(top + tr.height) - 2;
      const bridgeBottom = Math.ceil(ar.top) + 2;
      const bridgeLeft = Math.floor(Math.min(left, ar.left));
      const bridgeRight = Math.ceil(Math.max(left + tr.width, ar.right));
      bridge.style.left = `${bridgeLeft}px`;
      bridge.style.top = `${bridgeTop}px`;
      bridge.style.width = `${Math.max(1, bridgeRight - bridgeLeft)}px`;
      bridge.style.height = `${Math.max(1, bridgeBottom - bridgeTop)}px`;
      bridge.style.display = 'block';
    } else {
      hideHoverBridge();
    }
  }

  function openTooltip(provider, anchorEl, pinned) {
    if (activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) return;
    cancelHoverOpen();
    cancelAgyHoverWait();
    dismissAgyTooltip();
    tooltipProvider = provider === 'opc' ? 'opc' : 'gpt';
    tooltipAnchorEl = anchorEl || tooltipAnchorEl;
    cancelHoverClose();
    tooltipOpen = true;
    tooltipPinned = Boolean(pinned);

    [GPT_WRAP_ID, OPC_WRAP_ID].forEach((id) => {
      const w = document.getElementById(id);
      const b = w?.querySelector('.ag-ext-btn');
      if (b) {
        b.setAttribute('aria-expanded', String(tooltipPinned && w.getAttribute('data-ag-ext-provider') === tooltipProvider));
      }
    });

    renderTooltip();
    positionTooltip(tooltipAnchorEl);
    if (!bridgeOk && !isFetching) {
      void fetchQuota(false);
    }
  }

  function handleTriggerClick(provider, btnEl, ev) {
    if (activeDrag || Date.now() < dragSuppressUntil) {
      ev?.preventDefault();
      ev?.stopPropagation();
      return;
    }
    if (postDragLocked) {
      exitPostDragLock();
    }
    cancelHoverOpen();
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    const { click } = readUpstreamPrefs();
    if (click === 'refresh') {
      if (tooltipOpen && (tooltipPinned || tooltipProvider !== provider)) closeTooltip();
      void fetchQuota(true);
      return;
    }
    if (click === 'settings') {
      closeTooltip();
      openModelsSettingsTab();
      return;
    }
    if (tooltipOpen && tooltipPinned && tooltipProvider === provider) {
      closeTooltip();
    } else {
      openTooltip(provider, btnEl, true);
    }
  }

  function bindBtnInteraction(btnEl, provider) {
    if (btnEl.__ag_ext_bound) return;
    btnEl.__ag_ext_bound = true;
    btnEl.addEventListener('pointerdown', () => {
      cancelHoverOpen();
      if (tooltipOpen && !tooltipPinned && tooltipProvider !== provider) {
        closeTooltip();
      }
    });
    btnEl.addEventListener('click', (ev) => {
      if (ev?.target instanceof Element && ev.target.closest('.ag-ext-compact-ring-btn')) return;
      handleTriggerClick(provider, btnEl, ev);
    });
    btnEl.addEventListener('keydown', (ev) => {
      if (ev?.target instanceof Element && ev.target.closest('.ag-ext-compact-ring-btn')) return;
      if (ev.key === 'Enter' || ev.key === ' ') handleTriggerClick(provider, btnEl, ev);
    });
    btnEl.addEventListener('mouseenter', (ev) => {
      if (activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) return;
      if (tooltipOpen && tooltipPinned) {
        if (tooltipProvider === provider) cancelHoverClose();
        // Never let sibling row hover steal a pinned popover.
        return;
      }
      if (tooltipOpen && tooltipProvider === provider) {
        // Pointer returned to the row that already owns the open hover popover; keep it alive.
        cancelHoverOpen();
        cancelHoverClose();
        return;
      }
      const siblingPopoverOpen = tooltipOpen && tooltipProvider !== provider;
      if (siblingPopoverOpen) cancelHoverClose();
      cancelHoverOpen();
      hoverOpenTimer = setTimeout(() => {
        hoverOpenTimer = null;
        if (disposed || activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) return;
        if (tooltipOpen && tooltipPinned) return;
        if (tooltipOpen && tooltipProvider === provider) return;
        if (siblingPopoverOpen && isPointerInsideOpenPopover(ev)) return;
        try {
          if (!btnEl.matches(':hover')) return;
        } catch (e) {}
        if (siblingPopoverOpen && isPointerInsideOpenPopover(ev)) return;
        const { style, click } = readUpstreamPrefs();
        if (click === 'refresh' || click === 'settings' || style === 'compact' || click === 'popover') {
          openTooltip(provider, btnEl, false);
        }
      }, HOVER_OPEN_DELAY_MS);
    });
    btnEl.addEventListener('mouseleave', () => {
      cancelHoverOpen();
      if (!tooltipPinned) scheduleHoverClose();
    });
  }

  function normalizeCssLength(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') return Number.isFinite(value) ? `${value}px` : '';
    const str = String(value).trim();
    if (!str || str === 'auto' || str === 'normal' || str === 'none') return '';
    if (/^-?\d+(\.\d+)?$/.test(str)) return `${str}px`;
    return str;
  }

  function measureCompactGap(container) {
    if (!container || typeof container.querySelector !== 'function') return '';
    try {
      const ringEl = container.querySelector('.ag-qb-compact-ring-btn') || container.querySelector('svg');
      const textEl = container.querySelector('.ag-qb-compact-text');
      if (!ringEl || !textEl) return '';
      const rr = ringEl.getBoundingClientRect();
      const tr = textEl.getBoundingClientRect();
      const gapPx = tr.left - rr.right;
      if (Number.isFinite(gapPx) && gapPx >= 0) return `${Math.round(gapPx)}px`;
    } catch (e) {}
    return '';
  }

  function measureSquareElementSize(el) {
    if (!el) return 0;
    try {
      const rect = el.getBoundingClientRect();
      const rw = rect && Number.isFinite(rect.width) ? rect.width : 0;
      const rh = rect && Number.isFinite(rect.height) ? rect.height : 0;
      if (rw >= 10 && rw <= 32) return Math.round(rw);
      if (rh >= 10 && rh <= 32) return Math.round(rh);
    } catch (e) {}
    try {
      if (typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        const w = parseFloat(cs.width);
        if (Number.isFinite(w) && w >= 10 && w <= 32) return Math.round(w);
        const h = parseFloat(cs.height);
        if (Number.isFinite(h) && h >= 10 && h <= 32) return Math.round(h);
      }
    } catch (e) {}
    return 0;
  }

  function setMirroredCssVar(btn, name, value) {
    if (!btn?.style) return;
    const clean = value === null || value === undefined ? '' : String(value).trim();
    if (typeof btn.style.setProperty === 'function') {
      if (!clean) btn.style.removeProperty(name);
      else btn.style.setProperty(name, clean);
    } else if (!clean) {
      delete btn.style[name];
    } else {
      btn.style[name] = clean;
    }
  }

  function clearMirroredValVars(btn) {
    [
      '--ag-ext-val-font-family',
      '--ag-ext-val-font-size',
      '--ag-ext-val-font-weight',
      '--ag-ext-val-font-variation',
      '--ag-ext-val-letter-spacing',
      '--ag-ext-val-min-width'
    ].forEach((name) => setMirroredCssVar(btn, name, ''));
  }

  function applyMirroredButtonGeometry(btn, sourceBtn, opts) {
    let iconSize = 0;
    const isAgySource = Boolean(opts && opts.isAgySource);
    const cs = window.getComputedStyle(sourceBtn);
    const h = normalizeCssLength(cs.height);
    btn.style.height = h;
    btn.style.minHeight = h;
    btn.style.paddingLeft = normalizeCssLength(cs.paddingLeft);
    btn.style.paddingRight = normalizeCssLength(cs.paddingRight);
    btn.style.paddingTop = isAgySource ? normalizeCssLength(cs.paddingTop) : '';
    btn.style.paddingBottom = isAgySource ? normalizeCssLength(cs.paddingBottom) : '';
    btn.style.borderRadius = normalizeCssLength(cs.borderRadius);
    btn.style.fontSize = normalizeCssLength(cs.fontSize);
    const fw = cs.fontWeight;
    btn.style.fontWeight = fw === null || fw === undefined || fw === '' ? '' : String(fw);
    const lhRaw = cs.lineHeight === null || cs.lineHeight === undefined ? '' : String(cs.lineHeight).trim();
    btn.style.lineHeight = isAgySource && lhRaw && lhRaw !== 'normal' && lhRaw !== 'auto' ? lhRaw : '';
    const ffRaw = cs.fontFamily === null || cs.fontFamily === undefined ? '' : String(cs.fontFamily).trim();
    btn.style.fontFamily = isAgySource && ffRaw && ffRaw !== 'normal' ? ffRaw : '';
    const lsRaw = cs.letterSpacing === null || cs.letterSpacing === undefined ? '' : String(cs.letterSpacing).trim();
    btn.style.letterSpacing = isAgySource && lsRaw && lsRaw !== 'normal' ? lsRaw : '';
    const gapCss = cs.columnGap && cs.columnGap !== 'normal' ? cs.columnGap : cs.gap;
    let gap = normalizeCssLength(gapCss);
    if (!gap) gap = measureCompactGap(sourceBtn);
    btn.style.gap = gap;
    btn.style.color = '';
    let compactValEl = null;
    let skipValWeight = false;
    const allVals =
      typeof sourceBtn.querySelectorAll === 'function' ? sourceBtn.querySelectorAll('.ag-qb-compact-val') : null;
    if (allVals && typeof allVals.length === 'number') {
      const vals = Array.from(allVals);
      compactValEl =
        vals.find((el) => {
          const lvl = el?.getAttribute?.('data-level');
          return lvl !== 'warn' && lvl !== 'crit';
        }) || null;
    }
    if (!compactValEl) {
      const fallbackVal = sourceBtn.querySelector?.('.ag-qb-compact-val') || null;
      if (fallbackVal) {
        compactValEl = fallbackVal;
        const lvl = fallbackVal.getAttribute?.('data-level');
        skipValWeight = lvl === 'warn' || lvl === 'crit';
      }
    }
    if (compactValEl && typeof window.getComputedStyle === 'function') {
      try {
        const vcs = window.getComputedStyle(compactValEl);
        const vff = vcs.fontFamily === null || vcs.fontFamily === undefined ? '' : String(vcs.fontFamily).trim();
        setMirroredCssVar(btn, '--ag-ext-val-font-family', vff && vff !== 'normal' ? vff : '');
        setMirroredCssVar(btn, '--ag-ext-val-font-size', normalizeCssLength(vcs.fontSize));
        if (skipValWeight) {
          setMirroredCssVar(btn, '--ag-ext-val-font-weight', '');
        } else {
          const vfw = vcs.fontWeight;
          setMirroredCssVar(btn, '--ag-ext-val-font-weight', vfw === null || vfw === undefined ? '' : String(vfw));
        }
        const vfv =
          vcs.fontVariationSettings === null || vcs.fontVariationSettings === undefined
            ? ''
            : String(vcs.fontVariationSettings).trim();
        setMirroredCssVar(btn, '--ag-ext-val-font-variation', vfv);
        const vls = vcs.letterSpacing === null || vcs.letterSpacing === undefined ? '' : String(vcs.letterSpacing).trim();
        setMirroredCssVar(btn, '--ag-ext-val-letter-spacing', vls);
        setMirroredCssVar(btn, '--ag-ext-val-min-width', normalizeCssLength(vcs.minWidth));
      } catch (e) {
        clearMirroredValVars(btn);
      }
    } else {
      clearMirroredValVars(btn);
    }
    const ringEl = sourceBtn.querySelector?.('.ag-qb-compact-ring-btn') || sourceBtn.querySelector?.('svg');
    iconSize = measureSquareElementSize(ringEl);
    return iconSize;
  }

  function resetWrapHorizontalStyle(wrap) {
    if (!wrap?.style) return;
    wrap.style.width = '';
    wrap.style.marginLeft = '';
    wrap.style.marginRight = '';
    wrap.style.paddingLeft = '';
    wrap.style.paddingRight = '';
  }

  function syncWrapHorizontalGeometry(wrap, stylePref) {
    if (!wrap?.style) return;
    if (stylePref !== 'compact' || sidebarCompact) {
      resetWrapHorizontalStyle(wrap);
      return;
    }
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    if (!agyWrap || typeof window.getComputedStyle !== 'function') {
      resetWrapHorizontalStyle(wrap);
      return;
    }
    try {
      const wcs = window.getComputedStyle(agyWrap);
      const ml = normalizeCssLength(wcs.marginLeft);
      const mr = normalizeCssLength(wcs.marginRight);
      wrap.style.marginLeft = ml;
      wrap.style.marginRight = mr;
      wrap.style.paddingLeft = normalizeCssLength(wcs.paddingLeft);
      wrap.style.paddingRight = normalizeCssLength(wcs.paddingRight);
      // Avoid width: 100% + non-zero horizontal margin overflowing a column flex container.
      const hasHorizMargin = (parseFloat(ml) || 0) !== 0 || (parseFloat(mr) || 0) !== 0;
      wrap.style.width = hasHorizMargin ? 'auto' : '';
    } catch (e) {}
  }

  function measureSidebarRowWidth(wrap) {
    if (!wrap) return 0;
    try {
      const cw = Number(wrap.clientWidth);
      if (Number.isFinite(cw) && cw > 0) return cw;
    } catch (e) {}
    try {
      const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
      const rw = rect && Number.isFinite(rect.width) ? rect.width : 0;
      if (rw > 0) return rw;
    } catch (e) {}
    return 0;
  }

  function syncNarrowCompactAttr(wrap) {
    if (!wrap || typeof wrap.setAttribute !== 'function') return false;
    const width = measureSidebarRowWidth(wrap);
    const isNarrow = width > 0 && width < 168;
    if (isNarrow) wrap.setAttribute('data-narrow-compact', '1');
    else wrap.removeAttribute('data-narrow-compact');
    return isNarrow;
  }

  function syncCompactRowGeometry(btn, wrap, stylePref) {
    let iconSize = 16;
    const targetWrap = wrap || btn?.parentElement || null;
    const effStylePref = stylePref || btn?.getAttribute('data-style') || '';
    syncWrapHorizontalGeometry(targetWrap, effStylePref);
    syncNarrowCompactAttr(targetWrap);
    const liveAgyWrap = document.getElementById(AGY_WRAP_ID);
    const liveAgySkin = liveAgyWrap?.getAttribute('data-ui-skin');
    if (targetWrap && (liveAgySkin === 'upstream' || liveAgySkin === 'local')) {
      targetWrap.setAttribute('data-ui-skin', liveAgySkin);
    }
    if (!btn) return iconSize;
    if (typeof window.getComputedStyle !== 'function') return iconSize;

    // Preferred source: mirror the real Antigravity compact row button exactly for BOTH Codex & OpenCode rows.
    const agyBtn = document.querySelector('#ag-sidebar-quota-btn[data-style="compact"]');
    if (agyBtn) {
      try {
        const mirrored = applyMirroredButtonGeometry(btn, agyBtn, { isAgySource: true });
        if (mirrored) iconSize = mirrored;
        if (!btn.style.height) {
          const agyRect = agyBtn.getBoundingClientRect();
          if (agyRect && agyRect.height >= 22 && agyRect.height <= 44) {
            const h = `${Math.round(agyRect.height)}px`;
            btn.style.height = h;
            btn.style.minHeight = h;
          }
        }
      } catch (e) {}
      return iconSize;
    }

    // Fallback ONLY when the real Antigravity compact button is not mounted; still identical for both companion rows.
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    if (!settingsBtn) return iconSize;
    try {
      const mirrored = applyMirroredButtonGeometry(btn, settingsBtn, { isAgySource: false });
      if (mirrored) iconSize = mirrored;
      if (!btn.style.height) {
        const sRect = settingsBtn.getBoundingClientRect();
        if (sRect && sRect.height >= 22 && sRect.height <= 44) {
          const h = `${Math.round(sRect.height)}px`;
          btn.style.height = h;
          btn.style.minHeight = h;
        }
      }
      if (!btn.style.gap) {
        const ringEl = settingsBtn.querySelector('.ag-qb-compact-ring-btn') || settingsBtn.querySelector('svg');
        const textEl =
          Array.from(settingsBtn.querySelectorAll('span')).find((el) => (el.textContent || '').trim().length > 0) || settingsBtn;
        const iconRect = ringEl ? ringEl.getBoundingClientRect() : null;
        const textRect = textEl && textEl !== settingsBtn ? textEl.getBoundingClientRect() : null;
        if (iconRect && textRect && textRect.left > iconRect.right) {
          btn.style.gap = `${Math.max(4, Math.min(10, Math.round(textRect.left - iconRect.right)))}px`;
        }
      }
    } catch (e) {}
    return iconSize;
  }

  function resetBtnInlineStyle(btn) {
    if (!btn?.style) return;
    btn.style.height = '';
    btn.style.minHeight = '';
    btn.style.paddingLeft = '';
    btn.style.paddingRight = '';
    btn.style.paddingTop = '';
    btn.style.paddingBottom = '';
    btn.style.gap = '';
    btn.style.borderRadius = '';
    btn.style.fontSize = '';
    btn.style.fontWeight = '';
    btn.style.lineHeight = '';
    btn.style.fontFamily = '';
    btn.style.letterSpacing = '';
    btn.style.color = '';
    clearMirroredValVars(btn);
  }

  function getOrderedWrapperElements() {
    return {
      agy: document.getElementById(AGY_WRAP_ID),
      gpt: document.getElementById(GPT_WRAP_ID),
      opc: document.getElementById(OPC_WRAP_ID)
    };
  }

  function applySlotOrders(parent) {
    const map = getOrderedWrapperElements();
    for (let i = 0; i < orderPrefs.length; i++) {
      const key = orderPrefs[i];
      const el = map[key];
      if (el && (!parent || el.parentElement === parent)) {
        el.setAttribute('data-ag-ext-slot', String(i));
      }
    }
  }

  function createDragGhost(key, el, origRect) {
    document.getElementById(GHOST_ID)?.remove();
    const ghost = el.cloneNode(true);
    ghost.id = GHOST_ID;
    ghost.className = key === 'agy' ? 'ag-ext-drag-ghost' : `${el.className} ag-ext-drag-ghost`;
    ghost.setAttribute('data-ag-ext-ghost-key', key);
    ghost.removeAttribute('data-ag-ext-slot');
    ghost.removeAttribute('data-ag-ext-dragging-placeholder');
    const liveGhostWrap = document.getElementById(AGY_WRAP_ID);
    const ghostSkin = el.getAttribute('data-ui-skin') || liveGhostWrap?.getAttribute('data-ui-skin');
    if (ghostSkin === 'upstream' || ghostSkin === 'local') ghost.setAttribute('data-ui-skin', ghostSkin);
    const ghostFade = el.getAttribute('data-card-fade') ?? liveGhostWrap?.getAttribute('data-card-fade');
    if (ghostFade === '1' || ghostFade === '0') ghost.setAttribute('data-card-fade', ghostFade);
    ghost.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));

    // Preserve computed visual shell for AGY clone (whose ID was stripped)
    if (key === 'agy' && el.firstElementChild && ghost.firstElementChild) {
      try {
        const cs = window.getComputedStyle(el.firstElementChild);
        const gb = ghost.firstElementChild;
        [
          'display',
          'flexDirection',
          'alignItems',
          'gap',
          'height',
          'minHeight',
          'paddingTop',
          'paddingRight',
          'paddingBottom',
          'paddingLeft',
          'borderRadius',
          'fontSize',
          'fontWeight',
          'fontFamily',
          'lineHeight',
          'letterSpacing',
          'fontVariantNumeric',
          'color',
          'boxSizing'
        ].forEach((prop) => {
          if (cs[prop]) gb.style[prop] = cs[prop];
        });
        if (cs.fontFamily) ghost.style.fontFamily = cs.fontFamily;
        if (cs.letterSpacing) ghost.style.letterSpacing = cs.letterSpacing;
        gb.style.width = '100%';
        gb.style.border = cs.border || '0';
        gb.style.background = 'transparent';
      } catch (e) {}
    }

    ghost.style.width = `${Math.round(origRect.width)}px`;
    ghost.style.left = `${Math.round(origRect.left)}px`;
    ghost.style.top = `${Math.round(origRect.top)}px`;
    ghost.style.transform = 'translateX(0px) scale(1.02)';
    document.body?.appendChild(ghost);
    return ghost;
  }

  function onItemPointerDown(key, el, ev) {
    if (ev.button !== 0) return;
    if (ev.target instanceof Element && ev.target.closest('.ag-qb-compact-ring-btn, .ag-ext-compact-ring-btn')) return;

    pointerPressedInBar = true;
    cancelHoverOpen();
    cancelAgyHoverWait();

    const startX = ev.clientX;
    const startY = ev.clientY;
    const origRect = el.getBoundingClientRect();
    const grabOffsetY = ev.clientY - origRect.top;
    let dragging = false;
    let ghost = null;

    const cleanupDrag = (wasDragging) => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      activeDragCleanup = null;
      activeDrag = null;
      pointerPressedInBar = false;
      document.body?.removeAttribute('data-ag-ext-dragging');
      if (wasDragging && ghost && ghost.isConnected) {
        const dropRect = el.getBoundingClientRect();
        ghost.style.transition = 'top 120ms ease, transform 120ms ease, opacity 120ms ease';
        ghost.style.top = `${Math.round(dropRect.top)}px`;
        ghost.style.transform = 'translateX(0px) scale(1)';
        ghost.style.opacity = '0.96';
        const gRef = ghost;
        setTimeout(() => {
          gRef.remove();
          el.removeAttribute('data-ag-ext-dragging-placeholder');
        }, 125);
      } else {
        ghost?.remove();
        el.removeAttribute('data-ag-ext-dragging-placeholder');
      }
      if (wasDragging) {
        enterPostDragLock();
        dragSuppressUntil = Date.now() + 320;
        const swallowClick = (clickEv) => {
          const t = clickEv?.target;
          const barIds = [GPT_WRAP_ID, OPC_WRAP_ID, AGY_WRAP_ID];
          const inBars = barIds.some((id) => {
            const w = document.getElementById(id);
            return w && t && typeof w.contains === 'function' && w.contains(t);
          });
          if (!inBars) return;
          clickEv.preventDefault();
          clickEv.stopPropagation();
        };
        document.addEventListener('click', swallowClick, true);
        setTimeout(() => document.removeEventListener('click', swallowClick, true), 320);
      }
    };
    activeDragCleanup = () => cleanupDrag(false);

    const onMove = (moveEv) => {
      const dy = moveEv.clientY - startY;
      const dx = moveEv.clientX - startX;
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        activeDrag = { key };
        cancelHoverOpen();
        cancelAgyHoverWait();
        document.body?.setAttribute('data-ag-ext-dragging', '1');
        closeTooltip();
        dismissAgyTooltip();
        ghost = createDragGhost(key, el, origRect);
        el.setAttribute('data-ag-ext-dragging-placeholder', '1');
      }

      moveEv.preventDefault();
      if (document.getElementById('ag-quota-tooltip')?.getAttribute('data-open') === '1') {
        dismissAgyTooltip();
      }
      const ghostTop = moveEv.clientY - grabOffsetY;
      const clampedDx = Math.max(-10, Math.min(10, dx * 0.25));
      if (ghost) {
        ghost.style.top = `${Math.round(ghostTop)}px`;
        ghost.style.transform = `translateX(${Math.round(clampedDx)}px) scale(1.02)`;
      }

      const ghostCenterY = ghostTop + origRect.height / 2;
      const map = getOrderedWrapperElements();
      const items = orderPrefs
        .map((k) => ({ key: k, node: map[k] }))
        .filter((it) => it.node && it.node.isConnected);

      const others = items
        .filter((it) => it.key !== key)
        .map((it) => {
          const r = it.node.getBoundingClientRect();
          return { key: it.key, mid: r.top + r.height / 2 };
        });

      const nextList = [];
      let inserted = false;
      for (let i = 0; i < others.length; i++) {
        if (!inserted && ghostCenterY < others[i].mid) {
          nextList.push(key);
          inserted = true;
        }
        nextList.push(others[i].key);
      }
      if (!inserted) nextList.push(key);

      const normalized = normalizeOrder(nextList);
      if (normalized.join(',') !== orderPrefs.join(',')) {
        orderPrefs = normalized;
        applySlotOrders(el.parentElement);
      }
    };

    const onUp = () => {
      if (dragging) writeOrderPrefs(orderPrefs);
      cleanupDrag(dragging);
    };

    const onCancel = () => {
      cleanupDrag(dragging);
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  }

  function bindDragHandlers(el, key) {
    if (!el || boundDragEls.has(el)) return;
    boundDragEls.add(el);
    const handler = (ev) => onItemPointerDown(key, el, ev);
    el.addEventListener('pointerdown', handler);
    dragCleanups.push(() => el.removeEventListener('pointerdown', handler));
  }

  function bindAgyHoverGuard(agyWrap) {
    if (!agyWrap || boundAgyEls.has(agyWrap)) return;
    boundAgyEls.add(agyWrap);
    const onEnter = () => {
      if (activeDrag || pointerPressedInBar || postDragLocked || Date.now() < dragSuppressUntil) {
        dismissAgyTooltip();
        return;
      }
      if (tooltipOpen && tooltipProvider !== 'agy') {
        // Suppress AGY hover opening completely while our sibling popover is open (especially pinned).
        // Only AGY mouseleave or closing our popover may release data-ag-ext-agy-hover-wait.
        dismissAgyTooltip();
        cancelAgyHoverWait();
        document.body?.setAttribute('data-ag-ext-agy-hover-wait', '1');
        return;
      }
      const agyBtn = document.getElementById('ag-sidebar-quota-btn');
      if (agyBtn?.getAttribute('aria-expanded') === 'true') return;
      cancelAgyHoverWait();
      document.body?.setAttribute('data-ag-ext-agy-hover-wait', '1');
      agyHoverWaitTimer = setTimeout(() => {
        agyHoverWaitTimer = null;
        if (
          !disposed &&
          !activeDrag &&
          !pointerPressedInBar &&
          !postDragLocked &&
          !(tooltipOpen && tooltipProvider !== 'agy')
        ) {
          document.body?.removeAttribute('data-ag-ext-agy-hover-wait');
        }
      }, HOVER_OPEN_DELAY_MS);
    };
    const onLeave = () => {
      cancelAgyHoverWait();
    };
    const onPointerDown = () => {
      cancelHoverOpen();
      cancelAgyHoverWait();
    };
    const onClick = () => {
      if (activeDrag || Date.now() < dragSuppressUntil) return;
      cancelAgyHoverWait();
      if (postDragLocked) exitPostDragLock();
    };
    agyWrap.addEventListener('mouseenter', onEnter);
    agyWrap.addEventListener('mouseleave', onLeave);
    agyWrap.addEventListener('pointerdown', onPointerDown);
    agyWrap.addEventListener('click', onClick, true);
    dragCleanups.push(() => {
      agyWrap.removeEventListener('mouseenter', onEnter);
      agyWrap.removeEventListener('mouseleave', onLeave);
      agyWrap.removeEventListener('pointerdown', onPointerDown);
      agyWrap.removeEventListener('click', onClick, true);
    });
  }

  function ensureMountWrappers() {
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    const mountTarget = resolveSidebarMountTarget(settingsBtn);
    if (!mountTarget) {
      document.getElementById(GPT_WRAP_ID)?.remove();
      document.getElementById(OPC_WRAP_ID)?.remove();
      return null;
    }
    const { parent, anchor } = mountTarget;
    if (parent !== observedSidebarEl) {
      if (sidebarResizeObserver) {
        try { sidebarResizeObserver.disconnect(); } catch (e) {}
      }
      observedSidebarEl = parent;
      const w = parent.getBoundingClientRect().width;
      sidebarCompact = w > 0 && w < COMPACT_WIDTH_PX;
      if (typeof ResizeObserver !== 'undefined') {
        sidebarResizeObserver = new ResizeObserver((entries) => {
          const width = entries?.[0]?.contentRect?.width;
          if (typeof width === 'number' && width > 0) {
            const nextCompact = width < COMPACT_WIDTH_PX;
            if (nextCompact !== sidebarCompact) {
              sidebarCompact = nextCompact;
              renderAllRows();
              if (tooltipOpen && tooltipAnchorEl) positionTooltip(tooltipAnchorEl);
            }
          }
        });
        sidebarResizeObserver.observe(parent);
      }
    }

    anchor.setAttribute('data-ag-ext-qb-settings-anchor', '1');
    try {
      if (!parent.hasAttribute('data-ag-ext-qb-flex')) {
        const pcs = window.getComputedStyle(parent);
        if (pcs.display !== 'flex' && pcs.display !== 'inline-flex') {
          parent.setAttribute('data-ag-ext-qb-flex', '1');
        }
      }
    } catch (e) {}

    // Always insert GPT and OPC in DOM BEFORE #ag-sidebar-quota-wrap (or anchor),
    // keeping QUOTA_BAR_PRO's `agyWrap.nextElementSibling === anchor` guard 100% satisfied.
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    const insertBeforeNode = agyWrap && agyWrap.parentElement === parent ? agyWrap : anchor;

    const ensureOne = (id, provider) => {
      let wrap = document.getElementById(id);
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = id;
        wrap.className = 'ag-ext-wrap';
        wrap.setAttribute('data-ag-ext-quota-ui', '1');
        wrap.setAttribute('data-ag-ext-provider', provider);
      }
      const targetNext =
        provider === 'gpt'
          ? (document.getElementById(OPC_WRAP_ID)?.parentElement === parent ? document.getElementById(OPC_WRAP_ID) : insertBeforeNode)
          : insertBeforeNode;
      if (wrap.parentElement !== parent || wrap.nextElementSibling !== targetNext) {
        parent.insertBefore(wrap, targetNext);
      }
      if (sidebarCompact) wrap.setAttribute('data-compact', '1');
      else wrap.removeAttribute('data-compact');

      let btn = wrap.firstElementChild;
      if (!btn || !btn.classList.contains('ag-ext-btn')) {
        wrap.replaceChildren();
        btn = document.createElement('div');
        btn.className = 'ag-ext-btn';
        btn.setAttribute('role', 'button');
        btn.setAttribute('tabindex', '0');
        btn.setAttribute('aria-expanded', 'false');
        wrap.appendChild(btn);
      }
      bindBtnInteraction(btn, provider);
      bindDragHandlers(wrap, provider);
      return { wrap, btn };
    };

    const gptRefs = ensureOne(GPT_WRAP_ID, 'gpt');
    const opcRefs = ensureOne(OPC_WRAP_ID, 'opc');
    if (agyWrap) {
      bindDragHandlers(agyWrap, 'agy');
      bindAgyHoverGuard(agyWrap);
    }
    applySlotOrders(parent);

    return { gpt: gptRefs, opc: opcRefs, parent };
  }

  function renderOneSidebarRow(refs, data, prefs, isZh, nowMs) {
    const { wrap, btn } = refs;
    const stylePref = prefs.style;
    const liveAgyWrap = document.getElementById(AGY_WRAP_ID);
    const liveAgySkin = liveAgyWrap?.getAttribute('data-ui-skin');
    const upstreamSkin =
      liveAgySkin === 'upstream' || liveAgySkin === 'local' ? liveAgySkin === 'upstream' : prefs.upstreamSkin;
    const liveAgyFade = liveAgyWrap?.getAttribute('data-card-fade');
    const effectiveFade =
      upstreamSkin &&
      (liveAgyFade === '1' || liveAgyFade === '0' ? liveAgyFade === '1' : prefs.cardFade);

    wrap.setAttribute('data-style-mode', stylePref);
    wrap.setAttribute('data-ui-skin', upstreamSkin ? 'upstream' : 'local');
    wrap.setAttribute('data-card-fade', effectiveFade ? '1' : '0');
    btn.setAttribute('data-style', stylePref);
    btn.setAttribute('data-card-fade', effectiveFade ? '1' : '0');
    syncWrapHorizontalGeometry(wrap, stylePref);
    syncNarrowCompactAttr(wrap);
    if (isFetching) btn.setAttribute('data-loading', '1');
    else btn.removeAttribute('data-loading');

    const formalName = PROVIDER_DISPLAY_NAMES[data.provider] || data.code;
    const rcSummary = data.provider === 'gpt' ? getActiveCardsSummary() : null;
    const upcomingTempReset =
      data.provider === 'gpt' ? getLiveUpcomingReset('gpt', nowMs) : null;
    const aria = `${formalName} · 5h ${formatCompactPct(data.rem5h)} · 7d ${formatCompactPct(data.rem7d)}`;
    btn.setAttribute('aria-label', aria);
    btn.removeAttribute('title');

    btn.replaceChildren();

    if (sidebarCompact) {
      resetBtnInlineStyle(btn);
      btn.appendChild(buildRingSvg(data.rem5h, data.rem7d, 16, stylePref === 'compact'));
      return;
    }

    if (stylePref === 'compact') {
      const iconSize = syncCompactRowGeometry(btn, wrap, stylePref);
      const ringBtn = document.createElement('button');
      ringBtn.type = 'button';
      ringBtn.className = isFetching ? 'ag-ext-compact-ring-btn ag-ext-spinning' : 'ag-ext-compact-ring-btn';
      const tip = isZh ? `点击刷新 ${formalName} 配额` : `Click to refresh ${formalName}`;
      ringBtn.setAttribute('aria-label', tip);
      ringBtn.removeAttribute('title');
      ringBtn.style.width = `${iconSize}px`;
      ringBtn.style.height = `${iconSize}px`;
      ringBtn.appendChild(buildRingSvg(data.rem5h, data.rem7d, iconSize, true));
      ringBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void fetchQuota(true);
      });

      const textSpan = document.createElement('span');
      textSpan.className = 'ag-ext-compact-text';
      const segs = [
        { k: '5h', pct: data.rem5h },
        { k: '7d', pct: data.rem7d }
      ];
      segs.forEach((item, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'ag-ext-compact-sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '·';
          textSpan.appendChild(sep);
        }
        const seg = document.createElement('span');
        seg.className = 'ag-ext-compact-seg';
        const kEl = document.createElement('span');
        kEl.className = 'ag-ext-compact-k';
        kEl.textContent = item.k;
        const vEl = document.createElement('span');
        vEl.className = 'ag-ext-compact-val';
        vEl.setAttribute('data-level', levelOfRemaining(item.pct));
        vEl.textContent = formatCompactPct(item.pct);
        seg.appendChild(kEl);
        seg.appendChild(vEl);
        textSpan.appendChild(seg);
      });

      const tag = document.createElement('span');
      tag.className = 'ag-ext-provider-tag';
      if (upcomingTempReset) {
        tag.appendChild(buildTempResetPill(upcomingTempReset, isZh, 'gpt', nowMs, { compact: true }));
      }
      if (rcSummary && rcSummary.count > 0) {
        const dot = document.createElement('span');
        dot.className = 'ag-ext-rc-mini-dot';
        dot.setAttribute('data-urgency', rcSummary.worstUrgency);
        dot.textContent = `↺${rcSummary.count}`;
        tag.appendChild(dot);
      }
      tag.appendChild(buildVendorIconEl(data.provider, 16, ''));

      btn.appendChild(ringBtn);
      btn.appendChild(textSpan);
      btn.appendChild(tag);
      return;
    }

    resetBtnInlineStyle(btn);

    const cardHead = document.createElement('div');
    cardHead.className = 'ag-ext-card-head';
    const brandEl = document.createElement('span');
    brandEl.className = 'ag-ext-card-brand';
    brandEl.appendChild(buildVendorIconEl(data.provider, 13, ''));
    const nameEl = document.createElement('span');
    nameEl.textContent = formalName;
    brandEl.appendChild(nameEl);
    cardHead.appendChild(brandEl);
    if (upcomingTempReset) {
      cardHead.appendChild(buildTempResetPill(upcomingTempReset, isZh, 'gpt', nowMs, { compact: false }));
    }
    if (rcSummary && rcSummary.count > 0) {
      const dot = document.createElement('span');
      dot.className = 'ag-ext-rc-mini-dot';
      dot.setAttribute('data-urgency', rcSummary.worstUrgency);
      dot.textContent = isZh ? `重置卡 ${rcSummary.count}` : `Cards ${rcSummary.count}`;
      cardHead.appendChild(dot);
    }
    btn.appendChild(cardHead);

    const appendResetLine = () => {
      const cdW = formatCompactCountdown(data.reset7dAt, nowMs, isZh);
      const cd5 = formatCompactCountdown(data.reset5hAt, nowMs, isZh);
      const showBoth = prefs.reset5h || (typeof data.rem5h === 'number' && data.rem5h <= 25);
      const parts = [];
      if (cdW) {
        parts.push({
          text: isZh ? `周限额 ${cdW}后重置` : `Weekly resets in ${cdW}`,
          level: levelOfRemaining(data.rem7d) === 'ok' ? 'muted' : levelOfRemaining(data.rem7d)
        });
      }
      if (showBoth && cd5) {
        parts.push({
          text: isZh ? `5h限额 ${cd5}后重置` : `5h resets in ${cd5}`,
          level: levelOfRemaining(data.rem5h) === 'ok' ? 'muted' : levelOfRemaining(data.rem5h)
        });
      }
      if (parts.length === 0) return;

      const sub = document.createElement('div');
      sub.className = 'ag-ext-sub-reset';
      parts.forEach((p, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'ag-ext-sub-sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '|';
          sub.appendChild(sep);
        }
        const s = document.createElement('span');
        s.setAttribute('data-level', p.level);
        s.textContent = p.text;
        sub.appendChild(s);
      });
      btn.appendChild(sub);
    };

    if (stylePref === 'ring') {
      const pair = document.createElement('div');
      pair.className = 'ag-ext-ring-pair';
      [
        { label: isZh ? '周限额' : 'Weekly', pct: data.rem7d },
        { label: isZh ? '5h限额' : '5h', pct: data.rem5h }
      ].forEach((m) => {
        const cell = document.createElement('div');
        cell.className = 'ag-ext-ring-cell';
        cell.appendChild(buildRingSvg(m.pct, null, 22, false));
        const meta = document.createElement('div');
        meta.className = 'ag-ext-ring-cell-meta';
        const k = document.createElement('span');
        k.className = 'ag-ext-ring-k';
        k.textContent = m.label;
        const v = document.createElement('span');
        v.className = 'ag-ext-pct-text';
        v.setAttribute('data-level', levelOfRemaining(m.pct));
        v.textContent = formatCompactPct(m.pct);
        meta.appendChild(k);
        meta.appendChild(v);
        cell.appendChild(meta);
        pair.appendChild(cell);
      });
      btn.appendChild(pair);
      appendResetLine();
      return;
    }

    // Bar style (1:1 parity with Figure 2)
    [
      { label: isZh ? '周限额' : 'Weekly', pct: data.rem7d },
      { label: isZh ? '5h限额' : '5h', pct: data.rem5h }
    ].forEach((m) => {
      const row = document.createElement('div');
      row.className = 'ag-ext-row';
      const lbl = document.createElement('span');
      lbl.className = 'ag-ext-label';
      lbl.textContent = m.label;
      const track = document.createElement('div');
      track.className = 'ag-ext-track';
      const fill = document.createElement('div');
      fill.className = 'ag-ext-fill';
      fill.setAttribute('data-level', levelOfRemaining(m.pct));
      fill.style.width = `${typeof m.pct === 'number' ? Math.max(0, Math.min(100, m.pct)) : 0}%`;
      track.appendChild(fill);
      const pctSpan = document.createElement('span');
      pctSpan.className = 'ag-ext-pct';
      pctSpan.setAttribute('data-level', levelOfRemaining(m.pct));
      pctSpan.textContent = formatCompactPct(m.pct);
      row.appendChild(lbl);
      row.appendChild(track);
      row.appendChild(pctSpan);
      btn.appendChild(row);
    });
    appendResetLine();
  }

  function renderAllRows() {
    const refs = ensureMountWrappers();
    if (!refs) return;
    const isZh = isZhLang();
    const prefs = readUpstreamPrefs();
    const nowMs = Date.now();
    renderOneSidebarRow(refs.gpt, getProviderData('gpt'), prefs, isZh, nowMs);
    renderOneSidebarRow(refs.opc, getProviderData('opc'), prefs, isZh, nowMs);
    syncAgyTempResetPill(isZh, nowMs, prefs.style);
  }

  function buildDetailBarRow(label, remPct, resetIso, isZh, nowMs) {
    const row = document.createElement('div');
    row.className = 'ag-ext-detail-row';

    const top = document.createElement('div');
    top.className = 'ag-ext-detail-top';
    const kEl = document.createElement('span');
    kEl.className = 'ag-ext-detail-k';
    kEl.textContent = label;
    const vEl = document.createElement('span');
    vEl.className = 'ag-ext-detail-v';
    vEl.setAttribute('data-level', levelOfRemaining(remPct));
    vEl.textContent = `${isZh ? '剩余' : 'Left'} ${formatPctOneDecimal(remPct)}`;
    top.appendChild(kEl);
    top.appendChild(vEl);
    row.appendChild(top);

    const track = document.createElement('div');
    track.className = 'ag-ext-detail-track';
    const fill = document.createElement('div');
    fill.className = 'ag-ext-fill';
    fill.setAttribute('data-level', levelOfRemaining(remPct));
    fill.style.width = `${typeof remPct === 'number' ? Math.max(0, Math.min(100, remPct)) : 0}%`;
    track.appendChild(fill);
    row.appendChild(track);

    if (resetIso) {
      const cd = formatResetCountdown(resetIso, nowMs, isZh);
      const dt = formatClockTime(resetIso);
      const rst = document.createElement('div');
      rst.className = 'ag-ext-detail-reset';
      rst.textContent = isZh ? `${cd}后重置 (${dt})` : `Resets in ${cd} (${dt})`;
      row.appendChild(rst);
    }
    return row;
  }

  function defaultExpiryLocalInput() {
    const d = new Date(Date.now() + 7 * 86400_000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T12:00`;
  }

  function formatStaleNotice(staleAtIso, liveError, nowMs, isZh) {
    const errText = liveError || 'offline';
    const ms = staleAtIso ? Date.parse(staleAtIso) : NaN;
    if (!Number.isFinite(ms)) {
      return isZh
        ? `实时刷新失败 (${errText})，当前显示缓存数据`
        : `Live refresh failed (${errText}), showing cached data`;
    }
    const diffMin = Math.max(0, Math.floor((nowMs - ms) / 60000));
    const ageStr =
      diffMin < 1
        ? isZh ? '1分钟内' : '<1m ago'
        : diffMin < 60
          ? isZh ? `${diffMin}分钟前` : `${diffMin}m ago`
          : isZh ? `${Math.floor(diffMin / 60)}小时前` : `${Math.floor(diffMin / 60)}h ago`;
    return isZh
      ? `实时刷新失败 (${errText})，显示 ${ageStr}缓存`
      : `Live refresh failed (${errText}), showing cached data (${ageStr})`;
  }

  function renderGptPopoverBody(poolList, isZh, nowMs) {
    const upcomingTempReset = getLiveUpcomingReset('gpt', nowMs);
    if (upcomingTempReset) {
      poolList.appendChild(
        buildTempResetCard(
          upcomingTempReset,
          isZh,
          isZh ? '⚡ 官方临时重置预告' : '⚡ Upcoming Official Reset',
          'gpt',
        ),
      );
    }

    const g = quotaData?.gpt || {};
    const quotaCard = document.createElement('div');
    quotaCard.className = 'ag-ext-pool-card';

    const head = document.createElement('div');
    head.className = 'ag-ext-pool-head';
    head.textContent = 'Codex';
    quotaCard.appendChild(head);

    if (!g.ok) {
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? '暂无 Codex 会话配额数据' : 'No Codex session quota data';
      quotaCard.appendChild(empty);
    } else {
      quotaCard.appendChild(buildDetailBarRow(isZh ? '每周限额' : 'Weekly', g.rem7d, g.reset7dAt, isZh, nowMs));
      quotaCard.appendChild(buildDetailBarRow(isZh ? '5小时窗口' : '5h Window', g.rem5h, g.reset5hAt, isZh, nowMs));
      if (g.stale && g.liveError) {
        const staleNote = document.createElement('div');
        staleNote.className = 'ag-ext-stale-note';
        staleNote.textContent = formatStaleNotice(g.staleAt, g.liveError, nowMs, isZh);
        quotaCard.appendChild(staleNote);
      }
    }
    poolList.appendChild(quotaCard);

    const rcCard = document.createElement('div');
    rcCard.className = 'ag-ext-pool-card';

    const rcHead = document.createElement('div');
    rcHead.className = 'ag-ext-pool-head';
    const rcTitle = document.createElement('span');
    rcTitle.textContent = isZh ? '重置卡' : 'Reset Cards';
    rcHead.appendChild(rcTitle);

    const rcControls = document.createElement('div');
    rcControls.className = 'ag-ext-rc-actions';

    const allCards = recomputeCardsLive(quotaData?.resetCards, nowMs);
    const activeCards = allCards.filter((c) => c.status === 'active' && !c.expired);
    const inactiveCards = allCards.filter((c) => c.status !== 'active' || c.expired);

    if (inactiveCards.length > 0) {
      const histBtn = document.createElement('button');
      histBtn.type = 'button';
      histBtn.className = 'ag-ext-btn-xs';
      histBtn.textContent = showInactiveCards ? (isZh ? '收起历史' : 'Hide') : `${isZh ? '历史' : 'Past'} (${inactiveCards.length})`;
      histBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        showInactiveCards = !showInactiveCards;
        renderTooltip();
      });
      rcControls.appendChild(histBtn);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'ag-ext-btn-xs';
    addBtn.setAttribute('data-primary', '1');
    addBtn.textContent = addFormOpen ? (isZh ? '收起' : 'Close') : isZh ? '+ 添加重置卡' : '+ Add Card';
    addBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      addFormOpen = !addFormOpen;
      addFormError = '';
      if (!addFormOpen) addFormDraft = null;
      renderTooltip();
    });
    rcControls.appendChild(addBtn);
    rcHead.appendChild(rcControls);
    rcCard.appendChild(rcHead);

    if (cardActionError) {
      const actErrEl = document.createElement('div');
      actErrEl.className = 'ag-ext-rc-error';
      actErrEl.textContent = cardActionError;
      rcCard.appendChild(actErrEl);
    }

    if (addFormOpen) {
      const form = document.createElement('div');
      form.className = 'ag-ext-rc-form';

      const typeSel = document.createElement('select');
      typeSel.className = 'ag-ext-select';
      [
        { val: 'full_reset', text: isZh ? '完全重置（每周 + 5 小时）' : 'Full Reset (Weekly + 5h)' },
        { val: 'window_5h', text: isZh ? '5 小时重置卡' : '5h Window Reset' },
        { val: 'custom', text: isZh ? '自定义重置卡' : 'Custom Reset Card' }
      ].forEach((opt) => {
        const o = document.createElement('option');
        o.value = opt.val;
        o.textContent = opt.text;
        typeSel.appendChild(o);
      });
      if (addFormDraft?.type) typeSel.value = addFormDraft.type;

      const labelInp = document.createElement('input');
      labelInp.type = 'text';
      labelInp.className = 'ag-ext-input';
      labelInp.value =
        addFormDraft && typeof addFormDraft.label === 'string'
          ? addFormDraft.label
          : isZh ? '完全重置（每周 + 5 小时）' : 'Full Reset (Weekly + 5h)';
      labelInp.placeholder = isZh ? '卡片名称' : 'Card label';

      const expInp = document.createElement('input');
      expInp.type = 'datetime-local';
      expInp.className = 'ag-ext-input';
      expInp.value = addFormDraft?.expiresAt || defaultExpiryLocalInput();

      const noteInp = document.createElement('input');
      noteInp.type = 'text';
      noteInp.className = 'ag-ext-input';
      noteInp.value = addFormDraft?.note || '';
      noteInp.placeholder = isZh ? '备注（可选）' : 'Note (optional)';

      const syncDraft = () => {
        addFormDraft = {
          type: typeSel.value,
          label: labelInp.value,
          expiresAt: expInp.value,
          note: noteInp.value,
        };
      };

      typeSel.addEventListener('change', () => {
        const chosen = typeSel.options[typeSel.selectedIndex];
        if (typeSel.value !== 'custom' && chosen) labelInp.value = chosen.textContent || '';
        syncDraft();
      });
      labelInp.addEventListener('input', syncDraft);
      expInp.addEventListener('input', syncDraft);
      noteInp.addEventListener('input', syncDraft);

      form.appendChild(typeSel);
      form.appendChild(labelInp);
      form.appendChild(expInp);
      form.appendChild(noteInp);

      if (addFormError) {
        const errEl = document.createElement('div');
        errEl.className = 'ag-ext-rc-error';
        errEl.textContent = addFormError;
        form.appendChild(errEl);
      }

      const btnRow = document.createElement('div');
      btnRow.className = 'ag-ext-form-row';
      const cancelB = document.createElement('button');
      cancelB.type = 'button';
      cancelB.className = 'ag-ext-btn-xs';
      cancelB.textContent = isZh ? '取消' : 'Cancel';
      cancelB.addEventListener('click', (ev) => {
        ev.stopPropagation();
        addFormOpen = false;
        addFormError = '';
        addFormDraft = null;
        renderTooltip();
      });

      const saveB = document.createElement('button');
      saveB.type = 'button';
      saveB.className = 'ag-ext-btn-xs';
      saveB.setAttribute('data-primary', '1');
      saveB.textContent = isZh ? '保存' : 'Save';
      saveB.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        syncDraft();
        const rawDt = expInp.value;
        const lbl = labelInp.value.trim();
        if (!lbl || !rawDt) {
          addFormError = isZh ? '请填写名称与到期时间' : 'Label and expiry required';
          renderTooltip();
          return;
        }
        const draftSnapshot = addFormDraft ? { ...addFormDraft } : null;
        try {
          addFormOpen = false;
          addFormError = '';
          cardActionError = '';
          await mutateResetCards('POST', '/api/reset-cards', {
            type: typeSel.value,
            label: lbl,
            expiresAt: new Date(rawDt).toISOString(),
            note: noteInp.value.trim()
          });
          addFormDraft = null;
        } catch (err) {
          addFormOpen = true;
          addFormDraft = draftSnapshot;
          addFormError = err?.message || 'Save failed';
          renderTooltip();
        }
      });

      btnRow.appendChild(cancelB);
      btnRow.appendChild(saveB);
      form.appendChild(btnRow);
      rcCard.appendChild(form);
    }

    const displayList = showInactiveCards ? [...activeCards, ...inactiveCards] : activeCards;
    if (displayList.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? '暂无可用重置卡' : 'No active reset cards';
      rcCard.appendChild(empty);
    } else {
      const listEl = document.createElement('div');
      listEl.className = 'ag-ext-rc-list';
      displayList.forEach((c) => {
        const item = document.createElement('div');
        item.className = 'ag-ext-rc-item';
        const top = document.createElement('div');
        top.className = 'ag-ext-rc-top';

        const info = document.createElement('div');
        info.className = 'ag-ext-rc-info';
        const t = document.createElement('div');
        t.className = 'ag-ext-rc-title';
        t.textContent = c.label;
        info.appendChild(t);

        const dtStr = formatClockTime(c.expiresAt);
        const usedDtStr = formatClockTime(c.usedAt || c.expiresAt);
        if (c.status === 'used' || c.expired) {
          const exp = document.createElement('div');
          exp.className = 'ag-ext-rc-expiry';
          exp.setAttribute('data-urgency', c.urgency || 'none');
          exp.textContent =
            c.status === 'used'
              ? isZh ? `已使用 (${usedDtStr})` : `Used (${usedDtStr})`
              : isZh ? `已过期 (${dtStr})` : `Expired (${dtStr})`;
          info.appendChild(exp);
        } else {
          const wrap = document.createElement('div');
          wrap.className = 'ag-ext-rc-expiry-wrap';
          const dateLine = document.createElement('div');
          dateLine.className = 'ag-ext-rc-expiry-date';
          dateLine.textContent = isZh ? `将于 ${dtStr} 到期` : `Expires ${dtStr}`;
          const cdLine = document.createElement('div');
          cdLine.className = 'ag-ext-rc-expiry';
          cdLine.setAttribute('data-urgency', c.urgency || 'none');
          const cd = formatResetCountdown(c.expiresAt, nowMs, isZh);
          cdLine.textContent = isZh ? `剩余 ${cd}` : `${cd} left`;
          wrap.appendChild(dateLine);
          wrap.appendChild(cdLine);
          info.appendChild(wrap);
        }

        const acts = document.createElement('div');
        acts.className = 'ag-ext-rc-actions';
        if (c.status === 'active' && !c.expired) {
          const useB = document.createElement('button');
          useB.type = 'button';
          useB.className = 'ag-ext-btn-xs';
          useB.textContent = isZh ? '标记已用' : 'Mark Used';
          useB.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            cardActionError = '';
            try {
              await mutateResetCards('PATCH', `/api/reset-cards/${encodeURIComponent(c.id)}`, { status: 'used' });
            } catch (err) {
              cardActionError = err?.message || 'Update failed';
              renderTooltip();
            }
          });
          acts.appendChild(useB);
        }
        const delB = document.createElement('button');
        delB.type = 'button';
        delB.className = 'ag-ext-btn-xs';
        delB.textContent = isZh ? '删除' : 'Del';
        delB.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          cardActionError = '';
          try {
            await mutateResetCards('DELETE', `/api/reset-cards/${encodeURIComponent(c.id)}`);
          } catch (err) {
            cardActionError = err?.message || 'Delete failed';
            renderTooltip();
          }
        });
        acts.appendChild(delB);

        top.appendChild(info);
        top.appendChild(acts);
        item.appendChild(top);
        listEl.appendChild(item);
      });
      rcCard.appendChild(listEl);
    }

    poolList.appendChild(rcCard);
  }

  function renderOpcPopoverBody(poolList, isZh, nowMs) {
    const o = quotaData?.opc || {};
    const go = o.go || {};
    const goCard = document.createElement('div');
    goCard.className = 'ag-ext-pool-card';

    const head = document.createElement('div');
    head.className = 'ag-ext-pool-head';
    head.textContent = 'OpenCode Go';
    goCard.appendChild(head);

    if (!go.ok) {
      const empty = document.createElement('div');
      empty.className = 'ag-ext-pool-sub';
      empty.textContent = isZh ? `Go 配额暂不可达 (${go.error || 'offline'})` : `Go unavailable (${go.error || 'offline'})`;
      goCard.appendChild(empty);
    } else {
      if (go.rolling) goCard.appendChild(buildDetailBarRow(isZh ? '5小时窗口' : '5h Window', go.rolling.remPct, go.rolling.resetsAt, isZh, nowMs));
      if (go.weekly) goCard.appendChild(buildDetailBarRow(isZh ? '每周限额' : 'Weekly', go.weekly.remPct, go.weekly.resetsAt, isZh, nowMs));
      if (go.monthly) goCard.appendChild(buildDetailBarRow(isZh ? '每月限额' : 'Monthly', go.monthly.remPct, go.monthly.resetsAt, isZh, nowMs));
      if (go.stale && go.liveError) {
        const staleNote = document.createElement('div');
        staleNote.className = 'ag-ext-stale-note';
        staleNote.textContent = formatStaleNotice(go.staleAt, go.liveError, nowMs, isZh);
        goCard.appendChild(staleNote);
      }
    }
    poolList.appendChild(goCard);

    const zen = o.zen || {};
    const zenCard = document.createElement('div');
    zenCard.className = 'ag-ext-pool-card';
    const zHead = document.createElement('div');
    zHead.className = 'ag-ext-pool-head';
    zHead.textContent = 'OpenCode Zen';
    zenCard.appendChild(zHead);

    const grid = document.createElement('div');
    grid.className = 'ag-ext-zen-grid';
    [
      { k: isZh ? '今日 Step' : 'Today Steps', v: typeof zen.todaySteps === 'number' ? zen.todaySteps.toLocaleString() : '—' },
      { k: isZh ? '今日 Token' : 'Today Tokens', v: typeof zen.todayTokens === 'number' ? zen.todayTokens.toLocaleString() : '—' }
    ].forEach((cell) => {
      const el = document.createElement('div');
      el.className = 'ag-ext-zen-cell';
      const k = document.createElement('span');
      k.className = 'ag-ext-detail-k';
      k.textContent = cell.k;
      const v = document.createElement('span');
      v.className = 'ag-ext-detail-v';
      v.textContent = String(cell.v);
      el.appendChild(k);
      el.appendChild(v);
      grid.appendChild(el);
    });
    zenCard.appendChild(grid);
    poolList.appendChild(zenCard);
  }

  function renderTooltip() {
    if (!tooltipOpen) return;
    let tt = document.getElementById(TOOLTIP_ID);
    if (!tt) {
      tt = document.createElement('div');
      tt.id = TOOLTIP_ID;
      tt.setAttribute('role', 'dialog');
      tt.setAttribute('data-ag-ext-quota-ui', '1');
      tt.addEventListener('mouseenter', () => {
        cancelHoverClose();
        cancelHoverOpen();
      });
      tt.addEventListener('mouseleave', () => {
        if (!tooltipPinned) scheduleHoverClose();
      });
      tt.addEventListener('pointerdown', () => {
        tooltipPinned = true;
        cancelHoverClose();
      });
      tt.addEventListener('focusin', () => {
        tooltipPinned = true;
        cancelHoverClose();
      });
      document.body?.appendChild(tt);
    }
    tt.setAttribute('data-open', '1');
    tt.setAttribute('data-visible', '1');
    tt.replaceChildren();

    const isZh = isZhLang();
    const nowMs = Date.now();

    const head = document.createElement('div');
    head.className = 'ag-ext-tt-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'ag-ext-tt-title-wrap';
    const titleEl = document.createElement('span');
    titleEl.className = 'ag-ext-tt-title';
    titleEl.textContent =
      tooltipProvider === 'gpt'
        ? isZh ? '模型配额' : 'Model Quotas'
        : tooltipProvider === 'agy'
          ? isZh ? 'Antigravity 官方临时重置' : 'Antigravity Official Reset'
          : isZh ? '模型配额' : 'Model Quotas';
    titleWrap.appendChild(titleEl);

    const formatShortPlanBadge = (rawPlan) => {
      const cleaned = String(rawPlan || '')
        .trim()
        .replace(/^chatgpt\s+/i, '');
      if (!cleaned) return '';
      return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
    };

    let badgeText = '';
    if (tooltipProvider === 'gpt') {
      badgeText = formatShortPlanBadge(quotaData?.gpt?.planType) || (quotaData?.gpt?.ok ? 'Plus' : '');
    } else if (tooltipProvider === 'agy') {
      badgeText = 'Antigravity';
    } else {
      const hasGoKey = quotaData?.meta?.hasOpenCodeKey === true;
      const missingGoKey = quotaData?.meta?.hasOpenCodeKey === false || quotaData?.opc?.go?.error === 'missing_api_key';
      badgeText = !quotaData?.opc?.go?.ok && quotaData?.opc?.zen?.ok && !hasGoKey && (missingGoKey || quotaData?.meta?.hasOpenCodeKey === undefined)
        ? 'Zen'
        : 'Go';
    }
    if (badgeText) {
      const badge = document.createElement('span');
      badge.className = 'ag-ext-tier-badge';
      badge.textContent = badgeText;
      titleWrap.appendChild(badge);
    }

    if (
      tooltipProvider === 'gpt' &&
      typeof quotaData?.gpt?.accountEmailMask === 'string' &&
      quotaData.gpt.accountEmailMask.trim()
    ) {
      const maskEl = document.createElement('span');
      maskEl.className = 'ag-ext-acct-mask';
      maskEl.textContent = quotaData.gpt.accountEmailMask.trim();
      titleWrap.appendChild(maskEl);
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = isFetching ? 'ag-ext-icon-btn ag-ext-spinning' : 'ag-ext-icon-btn';
    refreshBtn.setAttribute('aria-label', isZh ? '刷新配额' : 'Refresh Quotas');
    refreshBtn.appendChild(buildRefreshIconSvg());
    refreshBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void fetchQuota(true);
    });

    head.appendChild(titleWrap);
    head.appendChild(refreshBtn);
    tt.appendChild(head);

    const poolList = document.createElement('div');
    poolList.className = 'ag-ext-pool-list';
    if (tooltipProvider === 'gpt') renderGptPopoverBody(poolList, isZh, nowMs);
    else if (tooltipProvider === 'agy') renderAgyTempResetPopoverBody(poolList, isZh, nowMs);
    else renderOpcPopoverBody(poolList, isZh, nowMs);
    tt.appendChild(poolList);

    const foot = document.createElement('div');
    foot.className = 'ag-ext-tt-foot';
    const footText = document.createElement('span');
    footText.textContent = bridgeOk
      ? formatUpdatedClock(quotaData?.fetchedAt, nowMs, isZh)
      : isZh ? `本地数据桥未连接 (${bridgeError || 'offline'})` : `Bridge offline (${bridgeError || 'offline'})`;
    foot.appendChild(footText);
    tt.appendChild(foot);
    if (tooltipOpen && tooltipAnchorEl) {
      positionTooltip(tooltipAnchorEl);
    }
  }

  function handleWindowResize() {
    if (tooltipOpen && tooltipAnchorEl && !disposed) {
      positionTooltip(tooltipAnchorEl);
    }
  }

  function handleDocumentClick(ev) {
    if (!tooltipOpen) return;
    const t = ev?.target;
    if (!(t instanceof Node)) return;
    const tt = document.getElementById(TOOLTIP_ID);
    const gWrap = document.getElementById(GPT_WRAP_ID);
    const oWrap = document.getElementById(OPC_WRAP_ID);
    const agyPill = document.getElementById(AGY_TEMP_RESET_PILL_ID);
    if (
      (tt && tt.contains(t)) ||
      (gWrap && gWrap.contains(t)) ||
      (oWrap && oWrap.contains(t)) ||
      (agyPill && agyPill.contains(t))
    ) {
      return;
    }
    closeTooltip();
  }

  function handleStorageEvent(ev) {
    if (ev?.key === UPSTREAM_PREFS_KEY) {
      renderAllRows();
      if (tooltipOpen) renderTooltip();
    } else if (ev?.key === ORDER_STORAGE_KEY) {
      orderPrefs = readOrderPrefs();
      applySlotOrders();
      if (tooltipOpen && tooltipAnchorEl) positionTooltip(tooltipAnchorEl);
    }
  }

  function handleVisibilityOrFocus() {
    if (disposed) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (!bridgeOk || Date.now() - lastSuccessFetchMs >= POLL_INTERVAL_MS) {
      void fetchQuota(false);
    }
  }

  function teardown() {
    disposed = true;
    cancelHoverClose();
    cancelHoverOpen();
    cancelAgyHoverWait();
    clearReconnectTimer();
    exitPostDragLock();
    if (typeof activeDragCleanup === 'function') {
      try { activeDragCleanup(); } catch (e) {}
    }
    pointerPressedInBar = false;
    if (pollTimer) clearInterval(pollTimer);
    if (syncTimer) clearInterval(syncTimer);
    if (sidebarResizeObserver) {
      try { sidebarResizeObserver.disconnect(); } catch (e) {}
    }
    document.removeEventListener('click', handleDocumentClick, true);
    document.removeEventListener('pointermove', handleDocumentPointerMove);
    document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    window.removeEventListener('focus', handleVisibilityOrFocus);
    window.removeEventListener('storage', handleStorageEvent);
    window.removeEventListener('resize', handleWindowResize);
    window.removeEventListener('scroll', handleWindowResize, true);
    while (dragCleanups.length > 0) {
      try { dragCleanups.pop()(); } catch (e) {}
    }
    document.body?.removeAttribute('data-ag-ext-dragging');
    document.body?.removeAttribute('data-ag-ext-post-drag');
    document.body?.removeAttribute('data-ag-ext-agy-hover-wait');
    document.getElementById(GHOST_ID)?.remove();
    removeHoverBridge();
    document.querySelectorAll('[data-ag-ext-dragging-placeholder]').forEach((el) => el.removeAttribute('data-ag-ext-dragging-placeholder'));
    document.getElementById(AGY_TEMP_RESET_PILL_ID)?.remove();
    document.getElementById(AGY_WRAP_ID)?.removeAttribute('data-ag-ext-agy-host');
    document.getElementById(AGY_WRAP_ID)?.removeAttribute('data-ag-ext-agy-style');
    document.getElementById(GPT_WRAP_ID)?.remove();
    document.getElementById(OPC_WRAP_ID)?.remove();
    document.getElementById(TOOLTIP_ID)?.remove();
    document.getElementById('ag-ext-quota-wrap')?.remove();
    document.querySelectorAll('[data-ag-ext-quota-pos-row="1"]').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-ext-slot]').forEach((el) => el.removeAttribute('data-ag-ext-slot'));
    document.querySelectorAll('[data-ag-ext-qb-flex]').forEach((el) => el.removeAttribute('data-ag-ext-qb-flex'));
    document.querySelectorAll('[data-ag-ext-qb-pos]').forEach((el) => el.removeAttribute('data-ag-ext-qb-pos'));
    document.querySelectorAll('[data-ag-ext-qb-settings-anchor]').forEach((el) => el.removeAttribute('data-ag-ext-qb-settings-anchor'));
  }

  window.__ag_teardown_external_quota_fn = teardown;
  if (ctx && typeof ctx.onCleanup === 'function') {
    ctx.onCleanup(teardown);
  }

  document.addEventListener('click', handleDocumentClick, true);
  document.addEventListener('pointermove', handleDocumentPointerMove);
  document.addEventListener('visibilitychange', handleVisibilityOrFocus);
  window.addEventListener('focus', handleVisibilityOrFocus);
  window.addEventListener('storage', handleStorageEvent);
  window.addEventListener('resize', handleWindowResize);
  window.addEventListener('scroll', handleWindowResize, true);

  // Clean up any leftover legacy Settings row from v1.0.0
  document.querySelectorAll('[data-ag-ext-quota-pos-row="1"]').forEach((el) => el.remove());

  renderAllRows();
  void fetchQuota(false);

  pollTimer = setInterval(() => {
    if (!disposed) void fetchQuota(false);
  }, POLL_INTERVAL_MS);

  syncTimer = setInterval(() => {
    if (disposed) return;
    if (activeDrag || postDragLocked) {
      if (tooltipOpen) closeTooltip();
      if (document.getElementById('ag-quota-tooltip')?.getAttribute('data-open') === '1') {
        dismissAgyTooltip();
      }
    }
    const up = readUpstreamPrefs();
    const lang = getCurrentLang();
    const gWrap = document.getElementById(GPT_WRAP_ID);
    const oWrap = document.getElementById(OPC_WRAP_ID);
    const agyWrap = document.getElementById(AGY_WRAP_ID);
    const agyTooltipOpen = document.getElementById('ag-quota-tooltip')?.getAttribute('data-open') === '1';
    const agySuppressed = document.body?.getAttribute('data-ag-ext-agy-hover-wait') === '1';
    if (agyTooltipOpen && tooltipOpen) {
      if (agySuppressed || tooltipPinned) {
        dismissAgyTooltip();
      } else {
        closeTooltip();
      }
    }

    const nowMs = Date.now();
    const isZh = lang === 'zh-CN';
    const gptUp = getLiveUpcomingReset('gpt', nowMs);
    const agyUp = getLiveUpcomingReset('agy', nowMs);
    const upSig = `${gptUp ? `${gptUp.id}:${tempResetShortLabel(gptUp, isZh, nowMs)}` : ''}|${agyUp ? `${agyUp.id}:${tempResetShortLabel(agyUp, isZh, nowMs)}` : ''}`;
    const agyBtn = document.getElementById('ag-sidebar-quota-btn');
    const liveSkinSig = `${agyWrap?.getAttribute('data-ui-skin') || ''}:${agyWrap?.getAttribute('data-card-fade') || ''}:${agyBtn?.getAttribute('data-style') || ''}`;
    const sig = `${up.style}|${up.click}|${up.reset5h}|${up.upstreamSkin}|${up.cardFade}|${liveSkinSig}|${lang}|${upSig}`;
    if (
      sig !== lastStateSig ||
      !gWrap ||
      !gWrap.isConnected ||
      !oWrap ||
      !oWrap.isConnected ||
      (agyWrap && !agyWrap.hasAttribute('data-ag-ext-slot'))
    ) {
      lastStateSig = sig;
      renderAllRows();
      if (tooltipOpen) renderTooltip();
    }
    document.querySelectorAll('[data-ag-ext-quota-pos-row="1"]').forEach((el) => el.remove());
  }, 450);
})(typeof ctx !== 'undefined' ? ctx : undefined);
/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */
