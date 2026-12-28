#!/usr/bin/env node
// Dry-run-by-default preflight for the existing F-135 paired pilot. Never runs a native solver,
// pulls an image, or claims quota. Launch stays fail-closed until a later owner-authorized dispatch.
//   node docs/tools/paired-context-pilot-launch.mjs --pilot DIR [--out DIR] [--manifest-sha256 HEX] ...
//   node docs/tools/paired-context-pilot-launch.mjs --self-test
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { commandFor } from '../../src/adapters.mjs';
import { generate } from './paired-context-pilot.mjs';

const FACTORY = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const WRAPPER = join(FACTORY, 'coordination/claude-subscription.mjs');
const IMAGE = 'node:24.11.0-bookworm';
const MODEL = 'claude-sonnet-5-6';
const TIMEOUT_MS = 600000;
const TURN_CAP = '25';
const OVERRIDES = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'FACTORY_CLAUDE_AUTH', 'FACTORY_CLAUDE_BIN', 'FACTORY_CLAUDE_REAL_BIN'
];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';

class Invalid extends Error {}
const need = (ok, code) => { if (!ok) throw new Invalid(code); };

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const run = spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, timeout: 15000
  });
  need(run.status === 0, 'git_failed');
  return run.stdout;
}

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

function readJson(path, code) {
  try {
    const info = statSync(path);
    need(info.isFile() && info.size <= 4 * 1024 * 1024, code);
    return { bytes: readFileSync(path), data: JSON.parse(readFileSync(path, 'utf8')), mode: info.mode };
  } catch (error) {
    if (error instanceof Invalid) throw error;
    throw new Invalid(code);
  }
}

function privateMode(mode, directory) {
  return directory ? (mode & 0o077) === 0 : (mode & 0o077) === 0;
}

function dockerStatus(probe = defaultDocker) {
  return probe();
}
function defaultDocker() {
  const probe = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], { encoding: 'utf8', timeout: 20000 });
  if (probe.status === 0 && probe.stdout.trim()) return { status: 'available', imageId: probe.stdout.trim() };
  return { status: 'missing', imageId: null, reason: 'docker_unavailable' };
}

function wrapperExecutable() {
  try { return (statSync(WRAPPER).mode & 0o111) !== 0; } catch { return false; }
}

function writeShim(dir) {
  const shim = join(dir, 'claude-wrapper-shim');
  const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  writeFileSync(shim, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(WRAPPER)} "$@"\n`, { mode: 0o700 });
  chmodSync(shim, 0o700);
  return shim;
}

function routeFor(outDir) {
  need(existsSync(WRAPPER), 'wrapper_missing');
  if (wrapperExecutable()) return { kind: 'wrapper', bin: WRAPPER };
  need(outDir, 'shim_output_required');
  return { kind: 'shim', bin: writeShim(outDir) };
}

function checkOverrides(env, { allowSyntheticBin = false } = {}) {
  need(env.FACTORY_CLAUDE_PLAN_ONLY === '1', 'plan_only_required');
  need(env.FACTORY_TRUST_NATIVE !== '1', 'native_trust_refused');
  for (const key of OVERRIDES) {
    if (allowSyntheticBin && (key === 'FACTORY_CLAUDE_REAL_BIN' || key === 'FACTORY_CLAUDE_BIN')) continue;
    need(env[key] === undefined || env[key] === '', 'unexpected_override');
  }
}

function checkSuite(suite) {
  need(suite && suite.repeats === 1 && Array.isArray(suite.tasks) && suite.tasks.length === 1, 'suite_contract');
  need(Array.isArray(suite.variants) && suite.variants.length === 2, 'suite_contract');
  const byId = Object.fromEntries(suite.variants.map(v => [v.id, v]));
  need(byId.minimal && byId.focused, 'suite_contract');
  for (const id of ['minimal', 'focused']) {
    const variant = byId[id];
    need(variant.adapter === 'claude' && variant.model === MODEL && variant.timeoutMs === TIMEOUT_MS, 'suite_contract');
    need(variant.context === id, 'suite_contract');
  }
  need(byId.minimal.adapter === byId.focused.adapter && byId.minimal.model === byId.focused.model, 'suite_contract');
  const previous = process.env.FACTORY_CLAUDE_BIN;
  process.env.FACTORY_CLAUDE_BIN = WRAPPER;
  try {
    for (const variant of [byId.minimal, byId.focused]) {
      const command = commandFor({ adapter: variant.adapter, model: variant.model, prompt: 'preflight' });
      need(command.cmd === WRAPPER, 'route_not_wrapper');
      need(command.args.includes('--max-turns') && command.args[command.args.indexOf('--max-turns') + 1] === TURN_CAP, 'turn_cap');
      need(command.args.includes('--model') && command.args[command.args.indexOf('--model') + 1] === MODEL, 'suite_contract');
      need(!command.args.includes('--fallback-model'), 'fallback_refused');
    }
  } finally {
    if (previous === undefined) delete process.env.FACTORY_CLAUDE_BIN;
    else process.env.FACTORY_CLAUDE_BIN = previous;
  }
}

function checkCanonical(pilotFiles) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'paired-launch-canon-')));
  try {
    const generated = generate(join(scratch, 'pilot'));
    need(readFileSync(join(generated.root, 'project.json')).equals(pilotFiles.config.bytes), 'arbitrary_suite');
    need(readFileSync(join(generated.root, 'suite.json')).equals(pilotFiles.suite.bytes), 'arbitrary_suite');
    need(generated.manifest.targetBase === pilotFiles.manifest.data.targetBase, 'target_pin_mismatch');
    need(generated.manifest.configSha256 === pilotFiles.manifest.data.configSha256, 'config_pin_mismatch');
    need(generated.manifest.suiteSha256 === pilotFiles.manifest.data.suiteSha256, 'suite_pin_mismatch');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function preflightWrapper(bin, env, timeoutMs = 30000) {
  const run = spawnSync(bin, ['--check'], { env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  if (run.error?.code === 'ETIMEDOUT' || run.signal === 'SIGTERM') throw new Invalid('wrapper_timeout');
  need(run.status === 0, 'wrapper_preflight_failed');
  let status;
  try { status = JSON.parse(run.stdout); } catch { throw new Invalid('wrapper_preflight_failed'); }
  need(status?.ready === true && status.authMethod === 'claude.ai' && status.apiProvider === 'firstParty', 'auth_invalid');
  need(['pro', 'max', 'ultra'].includes(String(status.subscriptionType).toLowerCase()), 'auth_invalid');
  return {
    ready: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    subscriptionType: String(status.subscriptionType).toLowerCase(),
    requestedModel: 'sonnet',
    extraUsage: 'operator-confirmed-disabled-not-independently-verified'
  };
}

function prepareOut(out) {
  if (out === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'paired-launch-')));
    chmodSync(dir, 0o700);
    return { dir, temporary: true };
  }
  need(out, 'output_invalid');
  const resolved = resolve(out);
  need(!inside(FACTORY, resolved), 'output_not_private');
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  chmodSync(resolved, 0o700);
  need(readdirSync(resolved).length === 0, 'output_not_empty');
  need(privateMode(statSync(resolved).mode, true), 'output_not_private');
  return { dir: realpathSync(resolved), temporary: false };
}

export function preflight(options, deps = {}) {
  const env = deps.env ?? process.env;
  const docker = dockerStatus(deps.docker ?? defaultDocker);
  checkOverrides(env, { allowSyntheticBin: deps.allowSyntheticBin === true });
  need(options.launch !== true, 'launch_not_authorized');

  const factoryHead = git(FACTORY, 'rev-parse', 'HEAD').trim();
  need(git(FACTORY, 'status', '--porcelain').trim() === '', 'factory_dirty');

  const pilot = realpathSync(options.pilot);
  need(!inside(FACTORY, pilot), 'pilot_inside_factory');
  need(privateMode(statSync(pilot).mode, true), 'output_not_private');
  const target = join(pilot, 'target');
  const files = {
    manifest: readJson(join(pilot, 'manifest.json'), 'manifest_unreadable'),
    config: readJson(join(pilot, 'project.json'), 'config_unreadable'),
    suite: readJson(join(pilot, 'suite.json'), 'suite_unreadable')
  };
  for (const file of Object.values(files)) need(privateMode(file.mode, false), 'output_not_private');

  const manifest = files.manifest.data;
  need(manifest?.schema === 1 && manifest.factory?.dirty === false, 'manifest_invalid');
  need(manifest.factory.commit === factoryHead, 'factory_pin_mismatch');
  if (options.expectFactory) need(options.expectFactory === factoryHead, 'factory_pin_mismatch');
  need(sha256(files.config.bytes) === manifest.configSha256, 'config_pin_mismatch');
  need(sha256(files.suite.bytes) === manifest.suiteSha256, 'suite_pin_mismatch');
  if (options.manifestSha256) need(options.manifestSha256 === sha256(files.manifest.bytes), 'manifest_pin_mismatch');
  if (options.configSha256) need(options.configSha256 === manifest.configSha256, 'config_pin_mismatch');
  if (options.suiteSha256) need(options.suiteSha256 === manifest.suiteSha256, 'suite_pin_mismatch');

  const targetHead = git(target, 'rev-parse', 'HEAD').trim();
  need(git(target, 'status', '--porcelain').trim() === '', 'target_dirty');
  need(targetHead === manifest.targetBase, 'target_pin_mismatch');
  if (options.expectTarget) need(options.expectTarget === targetHead, 'target_pin_mismatch');

  checkSuite(files.suite.data);
  checkCanonical(files);

  const output = prepareOut(options.out);
  try {
    return finishPreflight(options, deps, env, docker, factoryHead, targetHead, files, manifest, pilot, output);
  } finally {
    if (output.temporary) rmSync(output.dir, { recursive: true, force: true });
  }
}

function prerequisiteStatus(options, docker) {
  const supplied = {
    factory: Boolean(options.expectFactory),
    target: Boolean(options.expectTarget),
    manifest: Boolean(options.manifestSha256),
    config: Boolean(options.configSha256),
    suite: Boolean(options.suiteSha256)
  };
  const presentCount = Object.values(supplied).filter(Boolean).length;
  const pinsPresent = presentCount === 5;
  const pinReason = presentCount === 0 ? 'external_pins_absent' : pinsPresent ? 'external_pins_verified' : 'external_pins_partial';
  const dockerAvailable = docker.status === 'available' && Boolean(docker.imageId);
  const reasons = [
    pinReason,
    dockerAvailable ? 'docker_image_available' : 'docker_image_missing',
    'dispatch_not_authorized',
    'not_behavioral_oracle_proof',
    'not_pilot_ready'
  ];
  return {
    externalPins: { present: pinsPresent, verified: pinsPresent, supplied, reason: pinReason },
    dockerImage: {
      available: dockerAvailable,
      imageId: dockerAvailable ? docker.imageId : null,
      reason: dockerAvailable ? 'docker_image_available' : 'docker_image_missing'
    },
    dispatchAuthorized: false,
    pilotReady: false,
    behavioralOracleProof: false,
    reasons
  };
}

function finishPreflight(options, deps, env, docker, factoryHead, targetHead, files, manifest, pilot, output) {
  need(!inside(FACTORY, output.dir) && !inside(pilot, output.dir), 'output_not_private');
  const route = routeFor(output.dir);
  const childEnv = { ...env, FACTORY_CLAUDE_PLAN_ONLY: '1' };
  delete childEnv.FACTORY_TRUST_NATIVE;
  for (const key of OVERRIDES) {
    if (deps.allowSyntheticBin && key === 'FACTORY_CLAUDE_REAL_BIN' && env.FACTORY_CLAUDE_REAL_BIN) {
      childEnv.FACTORY_CLAUDE_REAL_BIN = env.FACTORY_CLAUDE_REAL_BIN;
      continue;
    }
    delete childEnv[key];
  }
  const auth = preflightWrapper(route.bin, childEnv, deps.wrapperTimeoutMs ?? 30000);
  const prerequisites = prerequisiteStatus(options, docker);

  const receipt = {
    ok: true,
    mode: 'dry-run',
    dispatch: 'not-authorized',
    factoryCommit: factoryHead,
    targetBase: targetHead,
    pins: {
      manifestSha256: sha256(files.manifest.bytes),
      configSha256: manifest.configSha256,
      suiteSha256: manifest.suiteSha256
    },
    prerequisites,
    contract: { adapter: 'claude', model: MODEL, repeats: 1, timeoutMs: TIMEOUT_MS, maxTurns: 25, fallback: false },
    route: { kind: route.kind, wrapper: 'coordination/claude-subscription.mjs' },
    auth,
    docker: docker.status === 'available'
      ? { status: 'available', image: IMAGE, imageId: docker.imageId }
      : { status: 'missing', image: IMAGE, imageId: null },
    nativeTrust: false,
    usage: null,
    cost: null,
    quota: null
  };
  if (!output.temporary) writeFileSync(join(output.dir, 'receipt.json'), json(receipt), { mode: 0o600 });
  return receipt;
}

function sentinelScript(marker, authJson, { hang = false, failAuth = false } = {}) {
  const auth = failAuth ? '{"loggedIn":false}' : authJson;
  return `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  ${hang ? 'sleep 5' : `printf '%s\\n' '${auth.replaceAll("'", "'\\''")}'`}
  exit ${failAuth ? 1 : 0}
fi
printf '%s\\n' "$@" > '${marker.replaceAll("'", "'\\''")}'
exit 1
`;
}

async function selfTest() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'paired-launch-test-')));
  const results = [];
  const check = (name, fn) => { fn(); results.push(name); };
  const auth = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro', email: 'hidden@example.invalid' });
  try {
    const probe = join(scratch, 'exec-probe');
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const missing = [];
    if (spawnSync(probe).status !== 0) missing.push('executable temp directory (set TMPDIR to a writable directory that is not mounted noexec)');
    try { git(FACTORY, 'rev-parse', 'HEAD'); }
    catch { missing.push('git on PATH and a Factory checkout it can read (owned by the current uid)'); }
    if (missing.length) {
      console.error(`paired-context-pilot-launch self-test not run; missing prerequisite: ${missing.join('; ')}`);
      process.exitCode = 1;
      return;
    }
    const generated = generate(join(scratch, 'pilot'));
    const fake = join(scratch, 'fake-claude');
    const marker = join(scratch, 'claude-args');
    writeFileSync(fake, sentinelScript(marker, auth), { mode: 0o700 });
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      FACTORY_CLAUDE_PLAN_ONLY: '1',
      FACTORY_CLAUDE_REAL_BIN: fake
    };
    const dockerMissing = () => ({ status: 'missing', imageId: null });
    const dockerPresent = () => ({ status: 'available', imageId: 'sha256:synthetic' });

    const readyOut = join(scratch, 'ready-out');
    const receipt = preflight(
      { pilot: generated.root, out: readyOut },
      { env, docker: dockerMissing, allowSyntheticBin: true }
    );
    check('dry-run receipt is sanitized and keeps unknown usage', () => {
      assert.equal(receipt.ok, true);
      assert.equal(receipt.mode, 'dry-run');
      assert.equal(receipt.dispatch, 'not-authorized');
      assert.equal(receipt.usage, null);
      assert.equal(receipt.cost, null);
      assert.equal(receipt.quota, null);
      assert.equal(receipt.nativeTrust, false);
      assert.equal(receipt.docker.status, 'missing');
      assert.equal(receipt.route.kind, wrapperExecutable() ? 'wrapper' : 'shim');
      const text = JSON.stringify(receipt) + readFileSync(join(readyOut, 'receipt.json'), 'utf8');
      for (const leak of [generated.root, scratch, fake, 'hidden@example.invalid', 'Fix the defect', 'src/checkout/invoice.mjs']) {
        assert.equal(text.includes(leak), false);
      }
    });

    check('existing CLI invokes the wrapper route with exact args when trust is explicit', () => {
      const shimDir = join(scratch, 'cli-route');
      mkdirSync(shimDir, { mode: 0o700 });
      const route = wrapperExecutable() ? WRAPPER : writeShim(shimDir);
      const report = join(scratch, 'cli-report.json');
      const cliEnv = {
        ...env,
        FACTORY_CLAUDE_BIN: route,
        FACTORY_TRUST_NATIVE: '1'
      };
      const cli = spawnSync(process.execPath, [
        join(FACTORY, 'src/cli.mjs'), 'benchmark', '--repo', generated.target,
        '--config', join(generated.root, 'project.json'), '--suite', join(generated.root, 'suite.json'),
        '--data', join(scratch, 'cli-data'), '--out', report
      ], { env: cliEnv, encoding: 'utf8', timeout: 60000 });
      assert.equal(cli.status, 0, cli.stderr);
      const args = readFileSync(marker, 'utf8').trim().split('\n');
      assert.equal(args[0], '-p');
      assert.equal(args.includes('--verbose'), true);
      assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
      assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
      assert.equal(args[args.indexOf('--max-turns') + 1], '25');
      assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-5-6');
      assert.equal(args.includes('--fallback-model'), false);
      assert.equal(args.includes('--model') && args.filter(a => a === '--model').length, 1);
      const parsed = JSON.parse(readFileSync(report, 'utf8'));
      assert.deepEqual(parsed.trials.map(t => [t.variant, t.status, Object.keys(t.usage).length]), [['minimal', 'failed', 0], ['focused', 'failed', 0]]);
    });

    check('CLI does not launch the client when native trust is off', () => {
      rmSync(marker, { force: true });
      const report = join(scratch, 'cli-no-trust.json');
      const cliEnv = { ...env, FACTORY_CLAUDE_BIN: fake };
      delete cliEnv.FACTORY_TRUST_NATIVE;
      const cli = spawnSync(process.execPath, [
        join(FACTORY, 'src/cli.mjs'), 'benchmark', '--repo', generated.target,
        '--config', join(generated.root, 'project.json'), '--suite', join(generated.root, 'suite.json'),
        '--data', join(scratch, 'cli-data-off'), '--out', report
      ], { env: cliEnv, encoding: 'utf8', timeout: 60000 });
      assert.equal(cli.status, 0, cli.stderr);
      assert.equal(existsSync(marker), false);
    });

    const refuse = (name, mutate, code) => check(name, () => {
      assert.throws(() => mutate(), error => error instanceof Invalid && error.message === code);
    });
    refuse('refuses missing plan-only confirmation', () => preflight({ pilot: generated.root, out: join(scratch, 'no-plan') }, { env: { ...env, FACTORY_CLAUDE_PLAN_ONLY: undefined }, docker: dockerPresent, allowSyntheticBin: true }), 'plan_only_required');
    refuse('refuses API auth override', () => preflight({ pilot: generated.root, out: join(scratch, 'api') }, { env: { ...env, FACTORY_CLAUDE_AUTH: 'api' }, docker: dockerPresent, allowSyntheticBin: true }), 'unexpected_override');
    refuse('refuses native trust during preflight', () => preflight({ pilot: generated.root, out: join(scratch, 'trust') }, { env: { ...env, FACTORY_TRUST_NATIVE: '1' }, docker: dockerPresent, allowSyntheticBin: true }), 'native_trust_refused');
    refuse('refuses launch without later owner authorization', () => preflight({ pilot: generated.root, out: join(scratch, 'launch'), launch: true }, { env, docker: dockerPresent, allowSyntheticBin: true }), 'launch_not_authorized');
    refuse('refuses invalid synthetic auth', () => {
      const bad = join(scratch, 'bad-claude');
      writeFileSync(bad, sentinelScript(join(scratch, 'bad-args'), auth, { failAuth: true }), { mode: 0o700 });
      preflight({ pilot: generated.root, out: join(scratch, 'bad-auth') }, { env: { ...env, FACTORY_CLAUDE_REAL_BIN: bad }, docker: dockerPresent, allowSyntheticBin: true });
    }, 'wrapper_preflight_failed');
    refuse('refuses wrapper timeout', () => {
      const hung = join(scratch, 'hung-claude');
      writeFileSync(hung, sentinelScript(join(scratch, 'hung-args'), auth, { hang: true }), { mode: 0o700 });
      preflight({ pilot: generated.root, out: join(scratch, 'hung') }, { env: { ...env, FACTORY_CLAUDE_REAL_BIN: hung }, docker: dockerPresent, allowSyntheticBin: true, wrapperTimeoutMs: 200 });
    }, 'wrapper_timeout');
    refuse('refuses a mismatched factory pin', () => preflight({ pilot: generated.root, out: join(scratch, 'pin'), expectFactory: '0'.repeat(40) }, { env, docker: dockerPresent, allowSyntheticBin: true }), 'factory_pin_mismatch');
    refuse('refuses an arbitrary suite even with matching self-hashes', () => {
      const copy = join(scratch, 'tampered');
      generate(copy);
      const suitePath = join(copy, 'suite.json');
      const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
      suite.repeats = 2;
      const text = json(suite);
      chmodSync(suitePath, 0o600);
      writeFileSync(suitePath, text);
      const manifestPath = join(copy, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.suiteSha256 = sha256(text);
      chmodSync(manifestPath, 0o600);
      writeFileSync(manifestPath, json(manifest));
      preflight({ pilot: copy, out: join(scratch, 'tampered-out') }, { env, docker: dockerPresent, allowSyntheticBin: true });
    }, 'suite_contract');
    refuse('refuses output inside the Factory checkout', () => preflight({ pilot: generated.root, out: join(FACTORY, 'paired-launch-out') }, { env, docker: dockerPresent, allowSyntheticBin: true }), 'output_not_private');
    check('missing Docker stays labeled and is not treated as available', () => {
      assert.equal(receipt.docker.status, 'missing');
      assert.equal(receipt.docker.imageId, null);
    });
    check('available Docker records the image id without pulling', () => {
      const out = join(scratch, 'docker-out');
      const labeled = preflight({ pilot: generated.root, out }, { env, docker: dockerPresent, allowSyntheticBin: true });
      assert.equal(labeled.docker.status, 'available');
      assert.equal(labeled.docker.imageId, 'sha256:synthetic');
    });
    check('omitted external pins are not described as pilot-ready', () => {
      assert.equal(receipt.ok, true);
      assert.equal(receipt.prerequisites.externalPins.present, false);
      assert.equal(receipt.prerequisites.externalPins.verified, false);
      assert.equal(receipt.prerequisites.externalPins.reason, 'external_pins_absent');
      assert.equal(receipt.prerequisites.dockerImage.available, false);
      assert.equal(receipt.prerequisites.dockerImage.reason, 'docker_image_missing');
      assert.equal(receipt.prerequisites.dispatchAuthorized, false);
      assert.equal(receipt.prerequisites.pilotReady, false);
      assert.equal(receipt.prerequisites.behavioralOracleProof, false);
      assert.deepEqual(receipt.prerequisites.reasons, [
        'external_pins_absent',
        'docker_image_missing',
        'dispatch_not_authorized',
        'not_behavioral_oracle_proof',
        'not_pilot_ready'
      ]);
    });
    check('partial external pins stay unverified and not pilot-ready', () => {
      const partial = preflight({
        pilot: generated.root,
        out: join(scratch, 'partial-out'),
        expectFactory: generated.manifest.factory.commit
      }, { env, docker: dockerPresent, allowSyntheticBin: true });
      assert.equal(partial.ok, true);
      assert.equal(partial.prerequisites.externalPins.present, false);
      assert.equal(partial.prerequisites.externalPins.reason, 'external_pins_partial');
      assert.equal(partial.prerequisites.pilotReady, false);
    });
    check('complete external pins and a present image still do not authorize dispatch', () => {
      const pins = {
        expectFactory: generated.manifest.factory.commit,
        expectTarget: generated.manifest.targetBase,
        manifestSha256: sha256(readFileSync(join(generated.root, 'manifest.json'))),
        configSha256: generated.manifest.configSha256,
        suiteSha256: generated.manifest.suiteSha256
      };
      const complete = preflight({
        pilot: generated.root,
        out: join(scratch, 'complete-out'),
        ...pins
      }, { env, docker: dockerPresent, allowSyntheticBin: true });
      assert.equal(complete.ok, true);
      assert.equal(complete.prerequisites.externalPins.present, true);
      assert.equal(complete.prerequisites.externalPins.verified, true);
      assert.equal(complete.prerequisites.externalPins.reason, 'external_pins_verified');
      assert.equal(complete.prerequisites.dockerImage.available, true);
      assert.equal(complete.prerequisites.dockerImage.imageId, 'sha256:synthetic');
      assert.equal(complete.prerequisites.dispatchAuthorized, false);
      assert.equal(complete.prerequisites.pilotReady, false);
      assert.equal(complete.prerequisites.behavioralOracleProof, false);
      assert.equal(complete.dispatch, 'not-authorized');
    });

    console.log(json({ passed: results.length, checks: results }).trimEnd());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(join(FACTORY, 'paired-launch-out'), { recursive: true, force: true });
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      allowPositionals: false,
      options: {
        pilot: { type: 'string' },
        out: { type: 'string' },
        'expect-factory': { type: 'string' },
        'expect-target': { type: 'string' },
        'manifest-sha256': { type: 'string' },
        'config-sha256': { type: 'string' },
        'suite-sha256': { type: 'string' },
        launch: { type: 'boolean' },
        'self-test': { type: 'boolean' }
      }
    }));
  } catch { throw new Invalid('usage'); }
  if (values['self-test']) return selfTest();
  need(values.pilot, 'usage');
  const receipt = preflight({
    pilot: values.pilot,
    out: values.out,
    expectFactory: values['expect-factory'],
    expectTarget: values['expect-target'],
    manifestSha256: values['manifest-sha256'],
    configSha256: values['config-sha256'],
    suiteSha256: values['suite-sha256'],
    launch: values.launch === true
  });
  console.log(json(receipt).trimEnd());
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    if (error instanceof Invalid) console.log(JSON.stringify({ ok: false, error: error.message }));
    else if (process.argv.includes('--self-test')) console.error(error.stack || error.message);
    else console.log(JSON.stringify({ ok: false, error: 'internal' }));
    process.exitCode = 1;
  });
}
