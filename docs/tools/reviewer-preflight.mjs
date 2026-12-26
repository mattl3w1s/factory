// Run with node docs/tools/reviewer-preflight.mjs before allocating a review worker.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const PROBES = {
  git: /^git version (\d{1,6}\.\d{1,6}\.\d{1,6})(?:[. \t(][^\r\n]*)?$/,
  age: /^(?:age )?v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+][\w.+-]{1,64})?$/,
  'age-keygen': /^(?:age-keygen )?v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+][\w.+-]{1,64})?$/
};

export function parseNodePin(config) {
  const lines = config.split(/\r?\n/);
  let inTools = false;
  const pins = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inTools = /^\[tools\](?:\s*#.*)?$/.test(trimmed);
    } else if (inTools && /^node\s*=/.test(trimmed)) {
      pins.push(/^node\s*=\s*(['"])([^'"]+)\1\s*(?:#.*)?$/.exec(trimmed)?.[2]);
    }
  }
  return pins.length === 1 && VERSION.test(pins[0]) ? pins[0] : null;
}

function checkProgram(name, pattern, run) {
  const result = run(name, ['--version'], {
    encoding: 'utf8',
    timeout: 2_000,
    maxBuffer: 4_096,
    windowsHide: true
  });
  if (result.error?.code === 'ENOENT') return { status: 'missing', version: null };
  if (result.error || result.status !== 0) return { status: 'probe_failed', version: null };

  // Only emit a bounded numeric version. Never print raw process output or errors.
  for (const output of [result.stdout, result.stderr]) {
    if (typeof output !== 'string' || output.length > 4_096) continue;
    const version = pattern.exec(output.trim())?.[1];
    if (version && VERSION.test(version)) return { status: 'ready', version };
  }
  return { status: 'invalid_version_output', version: null };
}

export function inspectPrerequisites({ config, nodeVersion, run = spawnSync }) {
  const required = parseNodePin(config);
  const version = VERSION.test(nodeVersion) ? nodeVersion : null;
  let nodeStatus = 'ready';
  if (required === null) nodeStatus = 'pin_unavailable';
  else if (version === null) nodeStatus = 'invalid_version_output';
  else if (version !== required) nodeStatus = 'version_mismatch';

  const checks = { node: { status: nodeStatus, required, version } };
  for (const [name, pattern] of Object.entries(PROBES)) {
    checks[name] = checkProgram(name, pattern, run);
  }
  return {
    schema: 1,
    advisory: true,
    status: Object.values(checks).every(({ status }) => status === 'ready') ? 'ready' : 'blocked',
    checks
  };
}

function main() {
  if (process.argv.length !== 2) {
    console.error('Usage: node docs/tools/reviewer-preflight.mjs');
    process.exitCode = 2;
    return;
  }
  let config = '';
  try {
    config = readFileSync(new URL('../../mise.toml', import.meta.url), 'utf8');
  } catch {
    // Surface an unavailable pin without printing an absolute path or raw error.
  }
  const report = inspectPrerequisites({ config, nodeVersion: process.versions.node });
  console.log(JSON.stringify(report));
  process.exitCode = report.status === 'ready' ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
