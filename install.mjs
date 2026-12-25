#!/usr/bin/env node
/**
 * install.mjs — Safe idempotent installer, uninstaller, and verifier for
 * external-quota-bar (Quota Hub + floating quota bar).
 *
 * Subcommands:
 *   node install.mjs install [--port 48321]    Deploy plugin, back up themes, inject blocks
 *   node install.mjs uninstall [--port 48321]  Remove injected blocks + Recycle Bin plugin dir
 *   node install.mjs status [--port 48321]     Print installation & sidecar health status JSON
 *   node install.mjs verify [--port 48321]     Verify manifest, assets, all APIs, and secret safety
 *   node install.mjs drift [--json] [--accept-baseline] [--exit-code]
 *                                              Read-only upstream drift check (writes only with --accept-baseline)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { syncBuiltins } from './scripts/sync-builtins.mjs';
import {
  acceptUpstreamBaseline,
  checkUpstreamDrift,
  formatDriftReport,
} from './sidecar/lib/upstream-drift.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BLOCK_START = '/* __AG_PLUGIN_EXTERNAL_QUOTA_START__ */';
export const BLOCK_END = '/* __AG_PLUGIN_EXTERNAL_QUOTA_END__ */';
export const QUOTA_BAR_PRO_START = '__AG_PLUGIN_QUOTA_BAR_PRO_START__';
export const QUOTA_BAR_PRO_END = '__AG_PLUGIN_QUOTA_BAR_PRO_END__';

export const REQUIRED_LIB_FILES = [
  'builtin-snapshot.json',
  'codex.mjs',
  'embed-proxy.mjs',
  'hub-diag.mjs',
  'hub-overview.mjs',
  'opencode.mjs',
  'pace.mjs',
  'pricing.mjs',
  'reset-cards.mjs',
  'reset-monitor.mjs',
  'token-analytics.mjs',
  'upstream-baseline.json',
  'upstream-drift.mjs',
];

export const REQUIRED_UI_FILES = [
  'index.html',
  'hub.css',
  'hub.js',
  'logo.svg',
  'logo-diag.svg',
  'logo-token.svg',
  'logo-reset.svg',
];

const DEFAULT_PORT = Number(process.env.EXT_QUOTA_PORT || 48321);

const SECRET_PATTERNS = [
  { reason: 'matched_opencode_secret_prefix', regex: /\boc_sk_[a-zA-Z0-9._-]{6,}/i },
  { reason: 'matched_sk_secret_prefix', regex: /\bsk-[a-zA-Z0-9._-]{16,}/ },
  { reason: 'matched_bearer_token', regex: /\bBearer\s+[a-zA-Z0-9._-]{16,}/i },
  { reason: 'matched_opencode_key_field', regex: /"opencodeGoApiKey"\s*:\s*"[^"]+"/i },
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function copyDirFiles(srcDir, dstDir) {
  ensureDir(dstDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiles(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

/**
 * Extract the exact substring spanning startMarker through the end of endMarker.
 *
 * @param {string} text
 * @param {string} startMarker
 * @param {string} endMarker
 * @returns {string | null}
 */
export function extractMarkedBlock(text, startMarker, endMarker) {
  if (typeof text !== 'string' || !startMarker || !endMarker) return null;
  const startIdx = text.indexOf(startMarker);
  if (startIdx < 0) return null;
  const endIdx = text.indexOf(endMarker, startIdx + startMarker.length);
  if (endIdx < 0) return null;
  return text.slice(startIdx, endIdx + endMarker.length);
}

/**
 * Insert or replace the isolated EXTERNAL_QUOTA block without altering surrounding code.
 *
 * @param {string} existingText
 * @param {string} blockText
 * @returns {string}
 */
function countOccurrences(text, needle) {
  if (!text || !needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = text.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

export function validateMarkedBlocks(text, startMarker = BLOCK_START, endMarker = BLOCK_END) {
  if (typeof text !== 'string') return;
  const starts = countOccurrences(text, startMarker);
  const ends = countOccurrences(text, endMarker);
  if (starts === 0 && ends === 0) return;
  if (starts !== 1 || ends !== 1 || text.indexOf(endMarker) <= text.indexOf(startMarker)) {
    throw new Error(`Corrupt or duplicate injection markers for ${startMarker}`);
  }
}

export function upsertMarkedBlock(existingText, blockText) {
  validateMarkedBlocks(existingText, BLOCK_START, BLOCK_END);
  const cleanBlock = blockText.trim();
  const sIdx = existingText.indexOf(BLOCK_START);
  const eIdx = existingText.indexOf(BLOCK_END);
  if (sIdx >= 0 && eIdx > sIdx) {
    const before = existingText.slice(0, sIdx).replace(/\s*$/, '');
    const after = existingText.slice(eIdx + BLOCK_END.length).replace(/^\s*/, '');
    return [before, cleanBlock, after].filter(Boolean).join('\n\n') + '\n';
  }
  const base = existingText.replace(/\s*$/, '');
  return base ? `${base}\n\n${cleanBlock}\n` : `${cleanBlock}\n`;
}

/**
 * Remove only the isolated EXTERNAL_QUOTA block from existingText.
 *
 * @param {string} existingText
 * @returns {{ changed: boolean, text: string }}
 */
export function removeMarkedBlock(existingText) {
  validateMarkedBlocks(existingText, BLOCK_START, BLOCK_END);
  const sIdx = existingText.indexOf(BLOCK_START);
  const eIdx = existingText.indexOf(BLOCK_END);
  if (sIdx < 0 || eIdx <= sIdx) return { changed: false, text: existingText };
  const before = existingText.slice(0, sIdx).replace(/\s*$/, '');
  const after = existingText.slice(eIdx + BLOCK_END.length).replace(/^\s*/, '');
  const next = [before, after].filter(Boolean).join('\n\n');
  return { changed: true, text: next ? `${next}\n` : '' };
}

/**
 * Validate sidecar.json has_web_ui, display_name, and dual SIDEBAR/AUX_PANE views.
 *
 * @param {unknown} manifest
 */
export function validateSidecarManifest(manifest) {
  const errors = [];
  const obj = manifest && typeof manifest === 'object' ? manifest : {};
  const hasWebUi = obj.has_web_ui === true;
  const displayName = typeof obj.display_name === 'string' ? obj.display_name : '';
  const uiDisplayName = typeof obj.ui_config?.display_name === 'string' ? obj.ui_config.display_name : '';
  const views = Array.isArray(obj.ui_config?.views) ? obj.ui_config.views : [];

  const hasSidebarView = views.some(
    (v) =>
      v &&
      v.path === '/global' &&
      v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_SIDEBAR' &&
      v.title === '额度中枢',
  );
  const hasAuxPaneView = views.some(
    (v) =>
      v &&
      v.path === '/pane' &&
      v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE' &&
      v.title === '额度中枢',
  );
  const portRaw = obj.env?.EXT_QUOTA_PORT;
  const portStr = typeof portRaw === 'string' ? portRaw.trim() : String(portRaw ?? '');
  const portNum = Number(portStr);
  const hasPortEnv =
    portStr.length > 0 && Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;

  if (!hasWebUi) errors.push('has_web_ui must be true');
  if (displayName !== '额度中枢') errors.push('display_name must equal 额度中枢');
  if (uiDisplayName !== '额度中枢') errors.push('ui_config.display_name must equal 额度中枢');
  if (!hasSidebarView) errors.push('missing /global SIDECAR_UI_ENTRYPOINT_SIDEBAR view');
  if (!hasAuxPaneView) errors.push('missing /pane SIDECAR_UI_ENTRYPOINT_AUX_PANE view');
  if (!hasPortEnv) errors.push('env.EXT_QUOTA_PORT must be a valid TCP port (1-65535)');

  return {
    ok: errors.length === 0,
    errors,
    hasWebUi,
    hasSidebarView,
    hasAuxPaneView,
    displayName,
  };
}

/**
 * Scan response texts for generic secret patterns or known local secret values.
 * Never includes the secret value itself in the returned findings.
 *
 * @param {Array<{ source: string, text: string } | string>} entries
 * @param {string[]} [knownSecrets]
 */
export function detectLeakedSecrets(entries, knownSecrets = []) {
  const normalizedSecrets = Array.isArray(knownSecrets)
    ? knownSecrets
        .filter((s) => typeof s === 'string')
        .map((s) => s.trim())
        .filter((s) => s.length >= 6)
    : [];

  /** @type {Array<{ source: string, reason: string }>} */
  const findings = [];

  for (const rawEntry of Array.isArray(entries) ? entries : []) {
    const source =
      rawEntry && typeof rawEntry === 'object' && typeof rawEntry.source === 'string'
        ? rawEntry.source
        : 'unknown';
    const text =
      rawEntry && typeof rawEntry === 'object' && typeof rawEntry.text === 'string'
        ? rawEntry.text
        : String(rawEntry ?? '');

    if (!text) continue;

    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(text)) {
        findings.push({ source, reason: pattern.reason });
      }
    }

    for (const secret of normalizedSecrets) {
      if (text.includes(secret)) {
        findings.push({ source, reason: 'matched_known_secret' });
        continue;
      }
      const encoded = encodeURIComponent(secret);
      if (encoded.length >= 6 && text.includes(encoded)) {
        findings.push({ source, reason: 'matched_encoded_known_secret' });
      }
    }
  }

  return {
    leaked: findings.length > 0,
    findings,
  };
}

function redactSecretsInString(text, knownSecrets = []) {
  let out = String(text ?? '');
  for (const raw of Array.isArray(knownSecrets) ? knownSecrets : []) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (s.length < 6) continue;
    if (out.includes(s)) out = out.split(s).join('[REDACTED]');
    const enc = encodeURIComponent(s);
    if (enc.length >= 6 && out.includes(enc)) out = out.split(enc).join('[REDACTED]');
  }
  out = out.replace(/\boc_sk_[a-zA-Z0-9._-]{6,}/gi, '[REDACTED]');
  out = out.replace(/\bsk-[a-zA-Z0-9._-]{16,}/g, '[REDACTED]');
  out = out.replace(/\bBearer\s+[a-zA-Z0-9._-]{16,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/"opencodeGoApiKey"\s*:\s*"[^"]+"/gi, '"opencodeGoApiKey":"[REDACTED]"');
  return out;
}

function redactSecretsInValue(value, knownSecrets = []) {
  if (typeof value === 'string') {
    return redactSecretsInString(value, knownSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsInValue(item, knownSecrets));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactSecretsInValue(v, knownSecrets);
    }
    return out;
  }
  return value;
}

function moveToRecycleBin(targetPath) {
  if (!fs.existsSync(targetPath)) return false;
  if (process.platform === 'win32') {
    const ps = `
Add-Type -AssemblyName Microsoft.VisualBasic
$p = ${JSON.stringify(targetPath)}
if (Test-Path -LiteralPath $p) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
}
`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });
    return true;
  }
  throw new Error('Recycle bin removal is only implemented for Windows in install.mjs');
}

function isPathStrictlyInside(parentDir, childDir) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childDir);
  const cmpParent = process.platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent;
  const cmpChild = process.platform === 'win32' ? resolvedChild.toLowerCase() : resolvedChild;
  const rel = path.relative(cmpParent, cmpChild);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function readKnownSecrets(secretsPath) {
  try {
    if (!fs.existsSync(secretsPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return [];
    const values = [];
    const collect = (node) => {
      if (typeof node === 'string') {
        const trimmed = node.trim();
        if (trimmed.length >= 6) values.push(trimmed);
      } else if (Array.isArray(node)) {
        for (const item of node) collect(item);
      } else if (node && typeof node === 'object') {
        for (const v of Object.values(node)) collect(v);
      }
    };
    collect(parsed);
    return [...new Set(values)];
  } catch {
    return [];
  }
}

function readChuanbanCoexistence(pluginsRoot, configJsonPath) {
  const diagInstalled = fs.existsSync(
    path.join(pluginsRoot, 'chuanban-diag', 'sidecars', 'diag_server', 'server.mjs'),
  );
  const tokenInstalled = fs.existsSync(
    path.join(pluginsRoot, 'chuanban-token-analytics', 'sidecars', 'token_analytics', 'main.mjs'),
  );

  let pluginEntries = null;
  try {
    if (fs.existsSync(configJsonPath)) {
      const cfg = JSON.parse(fs.readFileSync(configJsonPath, 'utf8'));
      if (cfg && typeof cfg.plugins === 'object' && cfg.plugins !== null) {
        pluginEntries = cfg.plugins;
      }
    }
  } catch {
    pluginEntries = null;
  }

  const readEnabledState = (pluginName, installed) => {
    if (!installed) return false;
    const entry = pluginEntries?.[pluginName];
    if (entry && typeof entry.enabled === 'boolean') return entry.enabled;
    return true;
  };

  return {
    diagInstalled,
    tokenInstalled,
    diagEnabled: readEnabledState('chuanban-diag', diagInstalled),
    tokenEnabled: readEnabledState('chuanban-token-analytics', tokenInstalled),
  };
}

/**
 * Create an isolated installer controller with injectable filesystem/network/recycle seams.
 *
 * @param {{
 *   repoDir?: string,
 *   homeDir?: string,
 *   geminiDir?: string,
 *   pluginsRoot?: string,
 *   pluginDir?: string,
 *   themeUserDir?: string,
 *   themePatchDir?: string,
 *   upstreamBaselinePath?: string,
 *   themeBackupRoot?: string,
 *   configJsonPath?: string,
 *   port?: number,
 *   fetchImpl?: typeof fetch,
 *   recycleDirImpl?: (targetPath: string) => boolean,
 *   waitForSidecarMs?: number,
 *   skipBuiltinSync?: boolean,
 *   syncBuiltinsImpl?: typeof syncBuiltins
 * }} [options]
 */
export function createInstaller(options = {}) {
  const repoDir = path.resolve(options.repoDir || __dirname);
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const geminiDir = path.resolve(options.geminiDir || path.join(homeDir, '.gemini'));
  const pluginsRoot = path.resolve(options.pluginsRoot || path.join(geminiDir, 'config', 'plugins'));
  const pluginDir = path.resolve(options.pluginDir || path.join(pluginsRoot, 'external-quota-bar'));
  const sidecarDir = path.join(pluginDir, 'sidecars', 'quota_bridge');
  const dataDir = path.join(pluginDir, 'data');
  const themeUserDir = path.resolve(
    options.themeUserDir || path.join(geminiDir, 'antigravity', 'theme-patch', 'user'),
  );
  const themePatchDir = path.resolve(options.themePatchDir || path.dirname(themeUserDir));
  const upstreamBaselinePath = path.resolve(
    options.upstreamBaselinePath || path.join(repoDir, 'sidecar', 'lib', 'upstream-baseline.json'),
  );
  const themeBackupRoot = path.resolve(
    options.themeBackupRoot || path.join(geminiDir, 'antigravity', 'theme-patch', 'backups', 'external-quota-bar'),
  );
  const configJsonPath = path.resolve(options.configJsonPath || path.join(geminiDir, 'config', 'config.json'));
  const customJsPath = path.join(themeUserDir, 'custom.js');
  const customCssPath = path.join(themeUserDir, 'custom.css');
  const port = Number(options.port !== undefined && options.port !== null ? options.port : DEFAULT_PORT);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const recycleDirImpl = typeof options.recycleDirImpl === 'function' ? options.recycleDirImpl : moveToRecycleBin;
  const waitForSidecarMs = Number.isFinite(options.waitForSidecarMs) ? options.waitForSidecarMs : 6000;
  const syncBuiltinsImpl = typeof options.syncBuiltinsImpl === 'function' ? options.syncBuiltinsImpl : syncBuiltins;

  let backupSeq = 0;

  function uniqueBackupDir(tag) {
    backupSeq += 1;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let dir = path.join(themeBackupRoot, `${stamp}-${tag}`);
    if (fs.existsSync(dir)) {
      dir = path.join(themeBackupRoot, `${stamp}-${backupSeq}-${tag}`);
    }
    return dir;
  }

  function backupUserFiles(tag = 'backup') {
    const destDir = uniqueBackupDir(tag);
    ensureDir(destDir);
    const files = [];
    const existed = {
      'custom.js': fs.existsSync(customJsPath),
      'custom.css': fs.existsSync(customCssPath),
    };
    for (const file of [customJsPath, customCssPath]) {
      if (fs.existsSync(file)) {
        const dst = path.join(destDir, path.basename(file));
        fs.copyFileSync(file, dst);
        files.push(dst);
      }
    }
    return { backupDir: destDir, files, existed };
  }

  function seedResetCardsIfMissing() {
    ensureDir(dataDir);
    const rcPath = path.join(dataDir, 'reset-cards.json');
    if (fs.existsSync(rcPath)) return { seeded: false, path: rcPath };
    const payload = {
      version: 1,
      cards: [],
    };
    writeFileAtomic(rcPath, JSON.stringify(payload, null, 2) + '\n');
    return { seeded: true, path: rcPath };
  }

  function isNonEmptyFile(filePath) {
    try {
      const st = fs.statSync(filePath);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  function checkDeployedAssets() {
    const missing = [];
    const pluginJsonPath = path.join(pluginDir, 'plugin.json');
    if (!isNonEmptyFile(pluginJsonPath)) {
      missing.push('plugin.json');
    } else {
      try {
        const parsedPlugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
        if (parsedPlugin?.logo !== 'assets/logo.svg') {
          missing.push('plugin.json:logo');
        }
      } catch {
        missing.push('plugin.json:invalid');
      }
    }
    if (!isNonEmptyFile(path.join(pluginDir, 'assets', 'logo.svg'))) missing.push('assets/logo.svg');
    if (!isNonEmptyFile(path.join(sidecarDir, 'sidecar.json'))) missing.push('sidecars/quota_bridge/sidecar.json');
    if (!isNonEmptyFile(path.join(sidecarDir, 'server.mjs'))) missing.push('sidecars/quota_bridge/server.mjs');
    for (const file of REQUIRED_LIB_FILES) {
      if (!isNonEmptyFile(path.join(sidecarDir, 'lib', file))) {
        missing.push(`sidecars/quota_bridge/lib/${file}`);
      }
    }
    for (const file of REQUIRED_UI_FILES) {
      if (!isNonEmptyFile(path.join(sidecarDir, 'ui', file))) {
        missing.push(`sidecars/quota_bridge/ui/${file}`);
      }
    }
    return { complete: missing.length === 0, missing };
  }

  function readManifestCheck() {
    const manifestPath = path.join(sidecarDir, 'sidecar.json');
    if (!fs.existsSync(manifestPath)) {
      return {
        ok: false,
        errors: ['sidecar.json missing'],
        hasWebUi: false,
        hasSidebarView: false,
        hasAuxPaneView: false,
        displayName: '',
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      return validateSidecarManifest(parsed);
    } catch (e) {
      return {
        ok: false,
        errors: [`invalid sidecar.json: ${e?.message || 'parse_error'}`],
        hasWebUi: false,
        hasSidebarView: false,
        hasAuxPaneView: false,
        displayName: '',
      };
    }
  }

  function readSourceBlock(relPath) {
    return fs.readFileSync(path.join(repoDir, relPath), 'utf8').trim();
  }

  function snapshotBlockHashes(filePath) {
    const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const qbpBlock = extractMarkedBlock(text, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END);
    const extBlock = extractMarkedBlock(text, BLOCK_START, BLOCK_END);
    return {
      exists: fs.existsSync(filePath),
      text,
      qbpHash: qbpBlock !== null ? sha256(qbpBlock) : null,
      extHash: extBlock !== null ? sha256(extBlock) : null,
    };
  }

  function writeFileAtomic(filePath, content) {
    ensureDir(path.dirname(filePath));
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  function restoreFromBackup(backupDir, fileName, dstPath, existedBefore = true) {
    const src = path.join(backupDir, fileName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dstPath);
    } else if (existedBefore === false && fs.existsSync(dstPath)) {
      fs.unlinkSync(dstPath);
    }
  }

  function syncInjectedFile(filePath, srcBlockText, preBackupDir) {
    const pre = snapshotBlockHashes(filePath);
    const srcHash = sha256(srcBlockText);
    const nextText = upsertMarkedBlock(pre.text, srcBlockText);
    if (pre.extHash === srcHash) {
      return {
        changed: false,
        quotaBarProByteIdentical: true,
        externalQuotaByteIdentical: true,
      };
    }

    const nextQbp = extractMarkedBlock(nextText, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END);
    const nextQbpHash = nextQbp !== null ? sha256(nextQbp) : null;
    if (pre.qbpHash !== null && nextQbpHash !== pre.qbpHash) {
      restoreFromBackup(preBackupDir, path.basename(filePath), filePath, pre.text.length > 0);
      throw new Error(`Refusing write: QUOTA_BAR_PRO hash changed in ${path.basename(filePath)}`);
    }

    writeFileAtomic(filePath, nextText);
    const postExt = extractMarkedBlock(nextText, BLOCK_START, BLOCK_END);
    return {
      changed: true,
      quotaBarProByteIdentical: pre.qbpHash === null ? true : nextQbpHash === pre.qbpHash,
      externalQuotaByteIdentical: postExt !== null && sha256(postExt) === srcHash,
    };
  }

  function sanitizeHealthResult(health) {
    if (!health || typeof health !== 'object' || health.data === undefined) return health;
    const knownSecrets = readKnownSecrets(path.join(dataDir, 'secrets.local.json'));
    const check = detectLeakedSecrets(
      [{ source: '/health', text: JSON.stringify(health.data) }],
      knownSecrets,
    );
    if (!check.leaked) return health;
    return { ok: false, error: 'secret_leak_redacted', data: { redacted: true } };
  }

  async function checkSidecarHealth(timeoutMs = 2000) {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rawText = await res.text();
      if (!res.ok) return { ok: false, status: res.status, rawText };
      const data = JSON.parse(rawText);
      return { ok: Boolean(data?.ok), data, rawText };
    } catch (e) {
      return { ok: false, error: e?.message || 'unreachable' };
    }
  }

  async function waitForSidecar(maxWaitMs = waitForSidecarMs) {
    if (maxWaitMs <= 0) return checkSidecarHealth(1200);
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const h = await checkSidecarHealth(1200);
      if (h.ok) return h;
      await new Promise((r) => setTimeout(r, 400));
    }
    return checkSidecarHealth(1200);
  }

  async function checkHubRouteLoaded() {
    try {
      const [
        embedRes,
        pageRes,
        diagRes,
        pricingRes,
        ignoredRes,
        quotaRes,
        logoDiagRes,
        logoTokenRes,
        logoResetRes,
        upstreamDriftRes,
      ] = await Promise.all([
        fetchImpl(`http://127.0.0.1:${port}/api/embed/status`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/global`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/api/hub/diag?scope=gpt&range=1h`, {
          signal: AbortSignal.timeout(12000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/api/hub/pricing`, {
          signal: AbortSignal.timeout(12000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/api/hub/ignored-records`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/api/quota`, {
          signal: AbortSignal.timeout(12000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/logo-diag.svg`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/logo-token.svg`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/logo-reset.svg`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetchImpl(`http://127.0.0.1:${port}/api/hub/upstream-drift`, {
          signal: AbortSignal.timeout(12000),
        }),
      ]);
      if (
        !embedRes.ok ||
        !pageRes.ok ||
        !diagRes.ok ||
        !pricingRes.ok ||
        !quotaRes.ok ||
        !logoDiagRes.ok ||
        !logoTokenRes.ok ||
        !logoResetRes.ok ||
        !upstreamDriftRes.ok
      ) {
        return false;
      }
      // A still-running v1 sidecar exposes the removed ignored-records route:
      // the upgraded server must be restarted to drop it.
      if (ignoredRes.ok || ignoredRes.status === 200) return false;
      const [embedJson, html, diagJson, pricingJson, quotaJson, upstreamDriftJson] = await Promise.all([
        embedRes.json(),
        pageRes.text(),
        diagRes.json(),
        pricingRes.json(),
        quotaRes.json(),
        upstreamDriftRes.json(),
      ]);
      const hasBrandLogos = Boolean(
        quotaJson?.brandLogos?.agy?.svg &&
          quotaJson?.brandLogos?.gpt?.svg &&
          quotaJson?.brandLogos?.opc?.svg &&
          pricingJson?.brandLogos?.platforms?.agy?.svg &&
          pricingJson?.brandLogos?.platforms?.gpt?.svg &&
          pricingJson?.brandLogos?.platforms?.opc?.svg &&
          pricingJson?.brandLogos?.providers &&
          typeof pricingJson.brandLogos.providers === 'object',
      );
      return Boolean(
        embedJson?.ok &&
          embedJson?.targets &&
          html.includes('额度中枢') &&
          diagJson?.ok &&
          diagJson?.scope === 'gpt' &&
          pricingJson?.ok === true &&
          pricingJson?.deepseekStatus &&
          typeof pricingJson.deepseekStatus === 'object' &&
          pricingJson?.subscriptions &&
          typeof pricingJson.subscriptions === 'object' &&
          'subscriptionsSyncedAt' in pricingJson &&
          typeof pricingJson.subscriptions?.AGY?.source === 'string' &&
          typeof pricingJson.subscriptions?.GPT?.source === 'string' &&
          typeof pricingJson.subscriptions?.OPC?.source === 'string' &&
          Array.isArray(pricingJson?.providers) &&
          hasBrandLogos &&
          upstreamDriftJson?.readOnly === true &&
          upstreamDriftJson?.canAcceptBaseline === true &&
          typeof upstreamDriftJson?.status === 'string' &&
          Array.isArray(upstreamDriftJson?.plugins),
      );
    } catch {
      return false;
    }
  }

  async function install() {
    ensureDir(themeUserDir);
    const preBackup = backupUserFiles('pre');

    ensureDir(pluginDir);
    ensureDir(sidecarDir);
    ensureDir(dataDir);

    // Best-effort builtin snapshot sync BEFORE deploying any sidecar files so
    // server.mjs and sidecar/lib/ are never left in a mixed state while waiting.
    let builtinSnapshotSync = { ok: true, skipped: true, reason: 'disabled', changed: false };
    if (!(options.skipBuiltinSync === true || process.env.EXT_QUOTA_NO_BUILTIN_SYNC === '1')) {
      try {
        const syncRes = await syncBuiltinsImpl({ repoDir, quiet: true, timeoutMs: 3000 });
        builtinSnapshotSync =
          syncRes && typeof syncRes === 'object'
            ? syncRes
            : { ok: true, skipped: true, changed: false };
      } catch (err) {
        builtinSnapshotSync = {
          ok: true,
          skipped: true,
          reason: 'sync_error',
          changed: false,
          error: err?.message || String(err),
        };
      }
    }

    fs.copyFileSync(
      path.join(repoDir, 'plugin-template', 'plugin.json'),
      path.join(pluginDir, 'plugin.json'),
    );
    copyDirFiles(path.join(repoDir, 'plugin-template', 'assets'), path.join(pluginDir, 'assets'));
    fs.copyFileSync(
      path.join(repoDir, 'plugin-template', 'sidecars', 'quota_bridge', 'sidecar.json'),
      path.join(sidecarDir, 'sidecar.json'),
    );
    fs.copyFileSync(
      path.join(repoDir, 'sidecar', 'server.mjs'),
      path.join(sidecarDir, 'server.mjs'),
    );
    copyDirFiles(path.join(repoDir, 'sidecar', 'lib'), path.join(sidecarDir, 'lib'));
    copyDirFiles(path.join(repoDir, 'sidecar', 'ui'), path.join(sidecarDir, 'ui'));
    writeFileAtomic(
      path.join(dataDir, 'install-origin.json'),
      JSON.stringify({ schemaVersion: 1, sourceBaselinePath: upstreamBaselinePath }, null, 2) + '\n',
    );

    const seedRes = seedResetCardsIfMissing();
    let jsRes;
    let cssRes;
    try {
      jsRes = syncInjectedFile(
        customJsPath,
        readSourceBlock('frontend/external-quota-bar.js'),
        preBackup.backupDir,
      );
      cssRes = syncInjectedFile(
        customCssPath,
        readSourceBlock('frontend/external-quota-bar.css'),
        preBackup.backupDir,
      );
    } catch (err) {
      restoreFromBackup(preBackup.backupDir, 'custom.js', customJsPath, preBackup.existed['custom.js']);
      restoreFromBackup(preBackup.backupDir, 'custom.css', customCssPath, preBackup.existed['custom.css']);
      throw err;
    }

    const postBackup = backupUserFiles('post');
    const assetsCheck = checkDeployedAssets();
    const manifestCheck = readManifestCheck();
    const rawHealth = await waitForSidecar(waitForSidecarMs);
    const { rawText: _healthRaw, ...health } = sanitizeHealthResult(rawHealth);
    const hubRouteLoaded = health.ok ? await checkHubRouteLoaded() : false;

    return {
      action: 'install',
      ok: assetsCheck.complete && manifestCheck.ok && jsRes.quotaBarProByteIdentical && cssRes.quotaBarProByteIdentical,
      pluginDir,
      seededResetCards: seedRes.seeded,
      preBackupDir: preBackup.backupDir,
      postBackupDir: postBackup.backupDir,
      backupDir: postBackup.backupDir,
      customJsChanged: jsRes.changed,
      customCssChanged: cssRes.changed,
      quotaBarProByteIdentical: jsRes.quotaBarProByteIdentical && cssRes.quotaBarProByteIdentical,
      externalQuotaByteIdentical: jsRes.externalQuotaByteIdentical && cssRes.externalQuotaByteIdentical,
      builtinSnapshotSync,
      deployedAssetsComplete: assetsCheck.complete,
      missingAssets: assetsCheck.missing,
      manifestCheck,
      chuanbanCoexistence: readChuanbanCoexistence(pluginsRoot, configJsonPath),
      sidecarHealth: health,
      restartRequired: Boolean(health.ok && !hubRouteLoaded),
    };
  }

  async function uninstall() {
    const baseName = path.basename(pluginDir);
    if (baseName !== 'external-quota-bar' || !isPathStrictlyInside(pluginsRoot, pluginDir)) {
      throw new Error(`Refusing recycle outside pluginsRoot/external-quota-bar: ${pluginDir}`);
    }

    const backupRes = backupUserFiles('uninstall');
    let jsRemoved = false;
    let cssRemoved = false;
    let quotaBarProByteIdentical = true;

    try {
      for (const [filePath, markChanged] of [
        [customJsPath, (v) => { jsRemoved = v; }],
        [customCssPath, (v) => { cssRemoved = v; }],
      ]) {
        if (!fs.existsSync(filePath)) continue;
        const pre = snapshotBlockHashes(filePath);
        const res = removeMarkedBlock(pre.text);
        if (res.changed) {
          const nextQbp = extractMarkedBlock(res.text, QUOTA_BAR_PRO_START, QUOTA_BAR_PRO_END);
          const nextQbpHash = nextQbp !== null ? sha256(nextQbp) : null;
          if (pre.qbpHash !== null && nextQbpHash !== pre.qbpHash) {
            quotaBarProByteIdentical = false;
            throw new Error(`Refusing uninstall edit: QUOTA_BAR_PRO hash changed in ${path.basename(filePath)}`);
          }
          writeFileAtomic(filePath, res.text);
          markChanged(true);
        }
      }
    } catch (err) {
      restoreFromBackup(backupRes.backupDir, 'custom.js', customJsPath);
      restoreFromBackup(backupRes.backupDir, 'custom.css', customCssPath);
      throw err;
    }

    const pluginRecycled = recycleDirImpl(pluginDir);
    const jsAfter = fs.existsSync(customJsPath) ? fs.readFileSync(customJsPath, 'utf8') : '';
    const cssAfter = fs.existsSync(customCssPath) ? fs.readFileSync(customCssPath, 'utf8') : '';
    const residualFree =
      !fs.existsSync(pluginDir) &&
      !jsAfter.includes(BLOCK_START) &&
      !jsAfter.includes(BLOCK_END) &&
      !cssAfter.includes(BLOCK_START) &&
      !cssAfter.includes(BLOCK_END);

    return {
      action: 'uninstall',
      ok: residualFree && quotaBarProByteIdentical,
      backupDir: backupRes.backupDir,
      jsRemoved,
      cssRemoved,
      quotaBarProByteIdentical,
      pluginRecycled,
      residualFree,
    };
  }

  async function status() {
    const jsText = fs.existsSync(customJsPath) ? fs.readFileSync(customJsPath, 'utf8') : '';
    const cssText = fs.existsSync(customCssPath) ? fs.readFileSync(customCssPath, 'utf8') : '';
    const assetsCheck = checkDeployedAssets();
    const manifestCheck = readManifestCheck();
    const rawHealth = await checkSidecarHealth();
    const { rawText: _healthRaw, ...health } = sanitizeHealthResult(rawHealth);

    let externalQuotaExactMatch = false;
    try {
      const jsExpected = readSourceBlock('frontend/external-quota-bar.js');
      const cssExpected = readSourceBlock('frontend/external-quota-bar.css');
      const jsBlock = extractMarkedBlock(jsText, BLOCK_START, BLOCK_END);
      const cssBlock = extractMarkedBlock(cssText, BLOCK_START, BLOCK_END);
      externalQuotaExactMatch = jsBlock === jsExpected && cssBlock === cssExpected;
    } catch {
      externalQuotaExactMatch = false;
    }

    return {
      pluginInstalled:
        fs.existsSync(path.join(pluginDir, 'plugin.json')) &&
        fs.existsSync(path.join(sidecarDir, 'sidecar.json')) &&
        fs.existsSync(path.join(sidecarDir, 'server.mjs')),
      deployedAssetsComplete: assetsCheck.complete,
      missingAssets: assetsCheck.missing,
      manifestCheck,
      resetCardsExists: fs.existsSync(path.join(dataDir, 'reset-cards.json')),
      secretsExists: fs.existsSync(path.join(dataDir, 'secrets.local.json')),
      customJsInjected: jsText.includes(BLOCK_START) && jsText.includes(BLOCK_END),
      customCssInjected: cssText.includes(BLOCK_START) && cssText.includes(BLOCK_END),
      externalQuotaExactMatch,
      quotaBarProIntact:
        jsText.includes(QUOTA_BAR_PRO_START) &&
        jsText.includes(QUOTA_BAR_PRO_END) &&
        cssText.includes(QUOTA_BAR_PRO_START) &&
        cssText.includes(QUOTA_BAR_PRO_END),
      chuanbanCoexistence: readChuanbanCoexistence(pluginsRoot, configJsonPath),
      sidecarHealth: health,
    };
  }

  /**
   * Strictly read-only upstream drift check by default; only passes through
   * baseline writes when acceptBaseline === true.
   */
  function drift({ acceptBaseline = false } = {}) {
    const driftOptions = {
      baselinePath: upstreamBaselinePath,
      homeDir,
      geminiDir,
      pluginsRoot,
      themePatchDir,
      themeUserDir,
    };
    if (acceptBaseline === true) {
      const res = acceptUpstreamBaseline(driftOptions);
      if (res && res.ok === true) {
        const deployedLibDir = path.join(sidecarDir, 'lib');
        const deployedBaselinePath = path.join(deployedLibDir, 'upstream-baseline.json');
        let sidecarDirExists = false;
        let libDirExists = false;
        try {
          sidecarDirExists = fs.statSync(sidecarDir).isDirectory();
          libDirExists = fs.statSync(deployedLibDir).isDirectory();
        } catch {
          sidecarDirExists = false;
          libDirExists = false;
        }
        const canSyncDeployed =
          sidecarDirExists &&
          libDirExists &&
          isPathStrictlyInside(pluginsRoot, pluginDir) &&
          path.basename(pluginDir) === 'external-quota-bar' &&
          path.resolve(deployedBaselinePath) !== path.resolve(upstreamBaselinePath);
        let deployedBaselineSynced = false;
        if (canSyncDeployed && fs.existsSync(upstreamBaselinePath)) {
          const sourceText = fs.readFileSync(upstreamBaselinePath, 'utf8');
          let existingDeployedText = null;
          try {
            existingDeployedText = fs.readFileSync(deployedBaselinePath, 'utf8');
          } catch {
            existingDeployedText = null;
          }
          if (existingDeployedText !== sourceText) {
            writeFileAtomic(deployedBaselinePath, sourceText);
            deployedBaselineSynced = true;
          }
        }
        res.deployedBaselineSynced = deployedBaselineSynced;
      }
      return res;
    }
    return checkUpstreamDrift(driftOptions);
  }

  function buildUpstreamDriftAdvisory() {
    try {
      const res = drift({ acceptBaseline: false });
      const pluginList = Array.isArray(res?.plugins)
        ? res.plugins
        : res?.plugins && typeof res.plugins === 'object'
          ? Object.values(res.plugins)
          : [];
      return {
        status: res?.status || 'error',
        readOnly: true,
        driftedCount: res?.summary?.driftedCount ?? 0,
        installedCount: res?.summary?.installedCount ?? 0,
        driftedPlugins: pluginList
          .filter((plugin) => plugin && plugin.status === 'drifted')
          .map((plugin) => ({
            id: plugin.id,
            displayName: plugin.displayName,
            baselineVersion: plugin.versionBefore ?? null,
            currentVersion: plugin.versionAfter ?? null,
            changedSurfaceCount: Array.isArray(plugin.changedSurfaces)
              ? plugin.changedSurfaces.length
              : 0,
          })),
        hint:
          res?.status === 'drifted'
            ? '运行 node install.mjs drift 查看完整只读差异与对齐建议'
            : null,
      };
    } catch {
      return {
        status: 'error',
        readOnly: true,
        driftedCount: 0,
        installedCount: 0,
        driftedPlugins: [],
        hint: null,
      };
    }
  }

  async function fetchRoute(route, timeoutMs = 12000) {
    const res = await fetchImpl(`http://127.0.0.1:${port}${route}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const contentType = res.headers?.get?.('content-type') || '';
    return { status: res.status, ok: res.ok, contentType, text };
  }

  async function verify() {
    const rawHealth = await checkSidecarHealth();
    const knownSecrets = readKnownSecrets(path.join(dataDir, 'secrets.local.json'));
    /** @type {Array<{ source: string, text: string }>} */
    const rawResponses = [];
    if (typeof rawHealth.rawText === 'string' && rawHealth.rawText.length > 0) {
      rawResponses.push({ source: '/health', text: rawHealth.rawText });
    }
    const { rawText: _healthRaw, ...sanitizedHealth } = sanitizeHealthResult(rawHealth);
    const st = await status();
    st.sidecarHealth = sanitizedHealth;

    let uiCheck = { ok: false };
    let quotaCheck = { ok: false };
    let overviewCheck = { ok: false };
    let diagCheck = { ok: false };
    let pricingCheck = { ok: false };
    let resetMonitorCheck = { ok: false };
    let tokensCheck = { ok: false };
    let embedStatusCheck = { ok: false };
    let upstreamDriftCheck = { ok: false };

    if (rawHealth.ok) {
      const probeJson = async (route, validateFn) => {
        try {
          const res = await fetchRoute(route);
          rawResponses.push({ source: route, text: res.text });
          if (!res.ok) return { ok: false, status: res.status };
          const parsed = JSON.parse(res.text);
          return validateFn(parsed);
        } catch (e) {
          return { ok: false, error: e?.message || 'fetch_failed' };
        }
      };

      try {
        const uiResults = [];
        for (const pageRoute of ['/global', '/pane']) {
          const res = await fetchRoute(pageRoute);
          rawResponses.push({ source: pageRoute, text: res.text });
          uiResults.push({
            route: pageRoute,
            ok: res.status === 200 && res.contentType.includes('text/html') && res.text.includes('额度中枢'),
            status: res.status,
          });
        }
        for (const assetRoute of [
          '/hub.css',
          '/hub.js',
          '/logo.svg',
          '/logo-diag.svg',
          '/logo-token.svg',
          '/logo-reset.svg',
        ]) {
          const res = await fetchRoute(assetRoute);
          rawResponses.push({ source: assetRoute, text: res.text });
          uiResults.push({
            route: assetRoute,
            ok: res.status === 200 && res.text.length > 0,
            status: res.status,
          });
        }
        uiCheck = {
          ok: uiResults.every((r) => r.ok),
          routes: uiResults,
        };
      } catch (e) {
        uiCheck = { ok: false, error: e?.message || 'ui_fetch_failed' };
      }

      quotaCheck = await probeJson('/api/quota', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.gpt &&
            parsed?.opc &&
            Array.isArray(parsed?.resetCards) &&
            parsed?.brandLogos?.agy?.svg &&
            parsed?.brandLogos?.gpt?.svg &&
            parsed?.brandLogos?.opc?.svg,
        ),
        gptOk: Boolean(parsed?.gpt?.ok),
        opcOk: Boolean(parsed?.opc?.ok),
        hasBrandLogos: Boolean(
          parsed?.brandLogos?.agy?.svg &&
            parsed?.brandLogos?.gpt?.svg &&
            parsed?.brandLogos?.opc?.svg,
        ),
        resetCardsCount: Array.isArray(parsed?.resetCards) ? parsed.resetCards.length : 0,
        hasOpenCodeKey: Boolean(parsed?.meta?.hasOpenCodeKey),
      }));

      overviewCheck = await probeJson('/api/hub/overview', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.platforms?.agy &&
            parsed?.platforms?.gpt &&
            parsed?.platforms?.opc &&
            parsed?.recommendation &&
            parsed?.diagnostics,
        ),
        agyAvailable: Boolean(parsed?.platforms?.agy?.available),
        recommendedPlatform: parsed?.recommendation?.recommendedPlatform || null,
      }));

      diagCheck = await probeJson('/api/hub/diag?scope=gpt&range=1h', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.scope === 'gpt' &&
            Array.isArray(parsed?.quotaCards) &&
            parsed?.summary &&
            Array.isArray(parsed?.items),
        ),
        scope: parsed?.scope || null,
        quotaCardsCount: Array.isArray(parsed?.quotaCards) ? parsed.quotaCards.length : 0,
        itemsCount: Array.isArray(parsed?.items) ? parsed.items.length : 0,
      }));

      let ignoredRecordsGone = false;
      try {
        const ignoredRes = await fetchRoute('/api/hub/ignored-records', 5000);
        rawResponses.push({ source: '/api/hub/ignored-records', text: ignoredRes.text });
        ignoredRecordsGone = ignoredRes.status !== 200 && !ignoredRes.ok;
      } catch {
        ignoredRecordsGone = false;
      }

      const pricingProbe = await probeJson('/api/hub/pricing', (parsed) => ({
        ok: Boolean(
          parsed?.ok === true &&
            parsed?.deepseekStatus &&
            typeof parsed.deepseekStatus === 'object' &&
            parsed?.subscriptions &&
            typeof parsed.subscriptions === 'object' &&
            'subscriptionsSyncedAt' in parsed &&
            typeof parsed.subscriptions?.AGY?.source === 'string' &&
            typeof parsed.subscriptions?.GPT?.source === 'string' &&
            typeof parsed.subscriptions?.OPC?.source === 'string' &&
            Array.isArray(parsed?.allModels) &&
            Array.isArray(parsed?.providers) &&
            parsed?.brandLogos?.platforms?.agy?.svg &&
            parsed?.brandLogos?.platforms?.gpt?.svg &&
            parsed?.brandLogos?.platforms?.opc?.svg &&
            parsed?.brandLogos?.providers &&
            typeof parsed.brandLogos.providers === 'object',
        ),
        v2Schema: Boolean(
          parsed?.ok === true &&
            parsed?.deepseekStatus &&
            typeof parsed.deepseekStatus === 'object' &&
            parsed?.subscriptions &&
            typeof parsed.subscriptions === 'object' &&
            'subscriptionsSyncedAt' in parsed &&
            typeof parsed.subscriptions?.AGY?.source === 'string' &&
            typeof parsed.subscriptions?.GPT?.source === 'string' &&
            typeof parsed.subscriptions?.OPC?.source === 'string' &&
            Array.isArray(parsed?.providers) &&
            parsed?.brandLogos?.platforms?.agy?.svg &&
            parsed?.brandLogos?.platforms?.gpt?.svg &&
            parsed?.brandLogos?.platforms?.opc?.svg &&
            parsed?.brandLogos?.providers &&
            typeof parsed.brandLogos.providers === 'object',
        ),
        source: parsed?.source || null,
        modelsCount: Array.isArray(parsed?.allModels) ? parsed.allModels.length : 0,
      }));
      pricingCheck = {
        ...pricingProbe,
        ignoredRecordsGone,
        ok: Boolean(pricingProbe.ok && pricingProbe.v2Schema && ignoredRecordsGone),
      };

      const rmCodex = await probeJson('/api/reset-monitor', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.banner &&
            parsed?.stats &&
            parsed?.calendar &&
            Array.isArray(parsed?.events),
        ),
        eventsCount: Array.isArray(parsed?.events) ? parsed.events.length : 0,
        feedStatus: parsed?.sync?.feedStatus || null,
        offlineFallback: Boolean(parsed?.sync?.offlineFallback),
      }));
      const rmAgy = await probeJson('/api/reset-monitor?platform=antigravity', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.platform === 'antigravity' &&
            parsed?.banner &&
            parsed?.stats &&
            parsed?.calendar,
        ),
        eventsCount: Array.isArray(parsed?.events) ? parsed.events.length : 0,
      }));
      resetMonitorCheck = {
        ...rmCodex,
        antigravityOk: Boolean(rmAgy.ok),
        antigravityEventsCount: rmAgy.eventsCount ?? 0,
        ok: Boolean(rmCodex.ok && rmAgy.ok),
      };

      const tokAll = await probeJson('/api/hub/tokens?range=30d', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.sources &&
            parsed?.summary?.kpi &&
            parsed?.summary?.platforms &&
            parsed?.summary?.heatmap &&
            parsed?.ext?.kpi,
        ),
        agyAvailable: Boolean(parsed?.sources?.agy?.available),
        extTotalTokens: parsed?.ext?.kpi?.totalTokens ?? null,
      }));
      const tokOpc = await probeJson('/api/hub/tokens?scope=opc&range=30d', (parsed) => ({
        ok: Boolean(
          parsed?.ok &&
            parsed?.view?.scope === 'opc' &&
            parsed?.view?.kpi &&
            Array.isArray(parsed?.view?.daily),
        ),
        opcTotalTokens: parsed?.view?.kpi?.totalTokens ?? null,
      }));
      tokensCheck = {
        ...tokAll,
        opcOk: Boolean(tokOpc.ok),
        opcTotalTokens: tokOpc.opcTotalTokens ?? null,
        ok: Boolean(tokAll.ok && tokOpc.ok),
      };

      embedStatusCheck = await probeJson('/api/embed/status', (parsed) => {
        const diag = parsed?.targets?.diag;
        const token = parsed?.targets?.token;
        const diagInstalled = Boolean(diag?.installed);
        const tokenInstalled = Boolean(token?.installed);
        const diagMatchesDisk = !st.chuanbanCoexistence?.diagInstalled || diagInstalled;
        const tokenMatchesDisk = !st.chuanbanCoexistence?.tokenInstalled || tokenInstalled;
        return {
          ok: Boolean(
            parsed?.ok &&
              diag &&
              token &&
              diagMatchesDisk &&
              tokenMatchesDisk &&
              !diag.lastError &&
              !token.lastError,
          ),
          diagInstalled,
          tokenInstalled,
          diagRunning: Boolean(diag?.running),
          tokenRunning: Boolean(token?.running),
          diagReason: diag?.unavailableReason || null,
          tokenReason: token?.unavailableReason || null,
        };
      });

      if (embedStatusCheck.ok && (embedStatusCheck.diagInstalled || embedStatusCheck.tokenInstalled)) {
        try {
          const hostedRoutes = [];
          for (const [targetId, isInstalled] of [
            ['diag', embedStatusCheck.diagInstalled],
            ['token', embedStatusCheck.tokenInstalled],
          ]) {
            if (!isInstalled) continue;
            const pageRes = await fetchRoute(`/embed/${targetId}`, 12000);
            rawResponses.push({ source: `/embed/${targetId}`, text: pageRes.text });
            const ready =
              pageRes.status === 200 &&
              pageRes.contentType.includes('text/html') &&
              pageRes.text.includes(`/embed/${targetId}/preload.js`);
            hostedRoutes.push({ targetId, ok: ready, status: pageRes.status });
          }
          embedStatusCheck.hostedPages = hostedRoutes;
          if (!hostedRoutes.every((r) => r.ok)) {
            embedStatusCheck.ok = false;
          }
        } catch (e) {
          embedStatusCheck.ok = false;
          embedStatusCheck.error = e?.message || 'hosted_probe_failed';
        }
      }

      upstreamDriftCheck = await probeJson('/api/hub/upstream-drift', (parsed) => ({
        ok: Boolean(
          parsed?.readOnly === true &&
            typeof parsed?.status === 'string' &&
            Array.isArray(parsed?.plugins),
        ),
        degraded: parsed?.ok === false,
        status: typeof parsed?.status === 'string' ? parsed.status : null,
        readOnly: parsed?.readOnly === true,
        driftedCount: parsed?.summary?.driftedCount ?? 0,
      }));
    }

    const upstreamDrift = buildUpstreamDriftAdvisory();
    const secretLeakCheck = detectLeakedSecrets(rawResponses, knownSecrets);

    const passed = Boolean(
      st.pluginInstalled &&
        st.deployedAssetsComplete &&
        st.manifestCheck?.ok &&
        st.customJsInjected &&
        st.customCssInjected &&
        st.externalQuotaExactMatch &&
        st.quotaBarProIntact &&
        rawHealth.ok &&
        uiCheck.ok &&
        quotaCheck.ok &&
        overviewCheck.ok &&
        diagCheck.ok &&
        pricingCheck.ok &&
        resetMonitorCheck.ok &&
        tokensCheck.ok &&
        embedStatusCheck.ok &&
        upstreamDriftCheck.ok &&
        !secretLeakCheck.leaked,
    );

    return redactSecretsInValue(
      {
        verify: passed ? 'PASS' : 'FAIL',
        port,
        status: st,
        uiCheck,
        quotaCheck,
        overviewCheck,
        diagCheck,
        pricingCheck,
        resetMonitorCheck,
        tokensCheck,
        embedStatusCheck,
        upstreamDriftCheck,
        upstreamDrift,
        secretLeakCheck,
      },
      knownSecrets,
    );
  }

  return {
    install,
    uninstall,
    status,
    verify,
    drift,
  };
}

export function parseCli(argv = []) {
  let command = 'status';
  let port = DEFAULT_PORT;
  let noSync = false;
  let json = false;
  let acceptBaseline = false;
  let exitCode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--port' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
      i += 1;
    } else if (token.startsWith('--port=')) {
      const parsed = Number(token.slice('--port='.length));
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
    } else if (token === '--no-sync') {
      noSync = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--accept-baseline') {
      acceptBaseline = true;
    } else if (token === '--exit-code') {
      exitCode = true;
    } else if (!token.startsWith('-')) {
      command = token;
    }
  }

  return { command, port, noSync, json, acceptBaseline, exitCode };
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const realEntry = fs.realpathSync(entry);
    const realSelf = fs.realpathSync(__filename);
    return realEntry.toLowerCase() === realSelf.toLowerCase();
  } catch {
    return path.resolve(entry).toLowerCase() === path.resolve(__filename).toLowerCase();
  }
}

if (isDirectExecution()) {
  const { command, port, noSync, json, acceptBaseline, exitCode } = parseCli(process.argv.slice(2));
  const installer = createInstaller({ port, skipBuiltinSync: noSync });

  if (command === 'install') {
    const res = await installer.install();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (command === 'uninstall') {
    const res = await installer.uninstall();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (command === 'verify') {
    const res = await installer.verify();
    console.log(JSON.stringify(res, null, 2));
    if (res.verify !== 'PASS') process.exitCode = 1;
  } else if (command === 'drift') {
    const res = installer.drift({ acceptBaseline });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (acceptBaseline) {
      if (res.ok) {
        if (res.changed) console.log(`已保存上游基准指纹：${res.baselinePath}`);
        else console.log(`上游基准指纹未变化，未写入文件：${res.baselinePath}`);
      } else {
        console.error(`保存上游基准指纹失败：${res.error || res.reason || '未知错误'}`);
      }
    } else {
      console.log(res.reportText || formatDriftReport(res));
    }
    if (acceptBaseline) {
      if (!res.ok) process.exitCode = 1;
    } else if (exitCode && res.status === 'drifted') {
      process.exitCode = 2;
    }
  } else {
    const res = await installer.status();
    console.log(JSON.stringify(res, null, 2));
  }
}
