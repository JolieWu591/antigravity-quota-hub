#!/usr/bin/env node
/**
 * check-upstream-drift.mjs — Thin CLI entrypoint for strictly read-only upstream
 * fingerprint drift detection (QUOTA_BAR_PRO / chuanban-diag / chuanban-token-analytics).
 *
 * CLI:
 *   node scripts/check-upstream-drift.mjs [--json] [--exit-code] [--accept-baseline]
 *     [--baseline <path>] [--plugins-root <path>] [--theme-patch-dir <path>]
 *
 * Without --accept-baseline this script NEVER writes anything.
 * With --exit-code: 0 (clean / no_baseline), 2 (drifted), 1 (accept-baseline error).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  acceptUpstreamBaseline,
  checkUpstreamDrift,
} from '../sidecar/lib/upstream-drift.mjs';

const __filename = fileURLToPath(import.meta.url);

const VALUE_FLAGS = Object.freeze({
  '--baseline': 'baselinePath',
  '--plugins-root': 'pluginsRoot',
  '--theme-patch-dir': 'themePatchDir',
  '--home-dir': 'homeDir',
  '--gemini-dir': 'geminiDir',
  '--theme-user-dir': 'themeUserDir',
});

const BOOLEAN_FLAGS = Object.freeze({
  '--json': 'json',
  '--exit-code': 'exitCode',
  '--accept-baseline': 'acceptBaseline',
});

/**
 * Parse CLI arguments into a plain options object.
 */
export function parseDriftCliArgs(argv = []) {
  const parsed = {
    json: false,
    exitCode: false,
    acceptBaseline: false,
    baselinePath: undefined,
    pluginsRoot: undefined,
    themePatchDir: undefined,
    homeDir: undefined,
    geminiDir: undefined,
    themeUserDir: undefined,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (Object.prototype.hasOwnProperty.call(BOOLEAN_FLAGS, token)) {
      parsed[BOOLEAN_FLAGS[token]] = true;
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      const flag = token.slice(0, eqIdx);
      const value = token.slice(eqIdx + 1);
      if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, flag)) {
        parsed[VALUE_FLAGS[flag]] = value;
      }
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, token)) {
      const value = args[i + 1];
      if (value !== undefined && !String(value).startsWith('--')) {
        parsed[VALUE_FLAGS[token]] = String(value);
        i += 1;
      }
    }
  }
  return parsed;
}

function makeWriter(channel, fallback) {
  if (typeof channel === 'function') {
    return (line) => channel(`${line}\n`);
  }
  if (channel && typeof channel.write === 'function') {
    return (line) => channel.write(`${line}\n`);
  }
  return (line) => fallback.write(`${line}\n`);
}

function buildModuleOptions(args) {
  const options = {};
  for (const key of ['baselinePath', 'pluginsRoot', 'themePatchDir', 'homeDir', 'geminiDir', 'themeUserDir']) {
    if (typeof args[key] === 'string' && args[key]) options[key] = args[key];
  }
  return options;
}

/**
 * Execute the drift CLI. Returns a numeric process exit code.
 * `io` may provide `stdout` / `stderr` as functions or writable streams.
 */
export function runDriftCli(argv = [], io = {}) {
  const args = parseDriftCliArgs(argv);
  const writeOut = makeWriter(io.stdout, process.stdout);
  const writeErr = makeWriter(io.stderr, process.stderr);
  const options = buildModuleOptions(args);

  if (args.acceptBaseline) {
    const res = acceptUpstreamBaseline(options);
    if (args.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      if (res.changed) writeOut(`已保存上游基准指纹：${res.baselinePath}`);
      else writeOut(`上游基准指纹未变化，未写入文件：${res.baselinePath}`);
    } else {
      writeErr(`保存上游基准指纹失败：${res.error || res.reason || '未知错误'}`);
    }
    return res.ok ? 0 : 1;
  }

  const result = checkUpstreamDrift(options);
  if (args.json) {
    writeOut(JSON.stringify(result, null, 2));
  } else {
    writeOut(result.reportText);
  }
  if (args.exitCode && result.status === 'drifted') return 2;
  return 0;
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
  process.exitCode = runDriftCli(process.argv.slice(2));
}
