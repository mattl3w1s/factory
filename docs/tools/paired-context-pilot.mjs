#!/usr/bin/env node
// Generator for one paired context pilot. Makes local files only; never runs a solver or pulls an image.
//   node docs/tools/paired-context-pilot.mjs [--out EMPTY_DIR]
//   node docs/tools/paired-context-pilot.mjs --self-test
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { loadProject, validateSpec, checkScope, verifyChecks } from '../../src/kernel.mjs';

const FACTORY = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const IMAGE = 'node:24.11.0-bookworm';
const DEFECT = 'src/money/percent.mjs';

const TARGET_FILES = {
  'package.json': '{ "name": "pilot-shop", "private": true, "type": "module" }\n',
  'src/checkout/invoice.mjs': `import { lineTotal } from '../pricing/line.mjs';
import { percentOf } from '../money/percent.mjs';

export function buildInvoice(lines, taxBps) {
  const subtotal = lines.reduce((sum, line) => sum + lineTotal(line), 0);
  const tax = percentOf(subtotal, taxBps);
  return { subtotal, tax, total: subtotal + tax };
}
`,
  'src/pricing/line.mjs': `import { percentOf } from '../money/percent.mjs';

export function lineTotal({ unitCents, qty, discountBps = 0 }) {
  const gross = unitCents * qty;
  return gross - percentOf(gross, discountBps);
}
`,
  [DEFECT]: `// Amounts are integer cents. Rates are basis points (1/100 of a percent).
export function percentOf(cents, bps) {
  return Math.floor((cents * bps) / 10000);
}
`,
  'src/catalog/search.mjs': `export function search(items, term) {
  const needle = term.trim().toLowerCase();
  return items.filter(item => item.name.toLowerCase().includes(needle));
}
`,
  'src/shipping/label.mjs': `export function label({ name, street, city }) {
  return [name, street, city].filter(Boolean).join('\\n');
}
`,
  'src/shipping/weight.mjs': `export function billableGrams(grams) {
  return Math.ceil(grams / 100) * 100;
}
`,
  'src/users/email.mjs': `export function normalizeEmail(value) {
  return value.trim().toLowerCase();
}
`,
  'docs/shipping.md': '# Shipping\n\nLabels list the recipient name, street and city.\n',
  'test/invoice.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvoice } from '../src/checkout/invoice.mjs';

test('round amounts', () => {
  assert.deepEqual(buildInvoice([{ unitCents: 1000, qty: 2 }], 500), { subtotal: 2000, tax: 100, total: 2100 });
});
`
};

const PROMPT = 'Some checkout invoices from buildInvoice in src/checkout/invoice.mjs are off by a cent. '
  + 'All amounts are integer cents and rates are basis points. Each line discount is rounded to the nearest cent with halves rounding up, '
  + 'separately per line, before lines are summed. Tax is computed on that discounted subtotal and rounded the same way. '
  + 'buildInvoice returns { subtotal, tax, total }. Fix the defect.';

// Held in the external config, not in the target, so a candidate cannot edit it.
// The exit hook rejects a candidate module that calls process.exit(0) before the assertions finish.
const ORACLE = `import assert from 'node:assert/strict';
let done = false;
process.on('exit', () => { if (!done) process.exitCode = 1; });
const { buildInvoice } = await import('./src/checkout/invoice.mjs');
const is = (lines, taxBps, subtotal, tax) => assert.deepEqual(buildInvoice(lines, taxBps), { subtotal, tax, total: subtotal + tax });
is([{ unitCents: 333, qty: 1 }], 750, 333, 25);
is([{ unitCents: 200, qty: 1 }], 25, 200, 1);
is([{ unitCents: 100, qty: 1 }], 849, 100, 8);
is([{ unitCents: 5, qty: 1, discountBps: 1000 }], 0, 4, 0);
is([{ unitCents: 5, qty: 1, discountBps: 1000 }, { unitCents: 5, qty: 1, discountBps: 1000 }], 0, 8, 0);
is([{ unitCents: 1000, qty: 2 }], 500, 2000, 100);
is([], 750, 0, 0);
done = true;
`;

const CONFIG = {
  name: 'paired-context-pilot',
  policy: { allow: ['src'], deny: ['test', 'package.json'] },
  checks: [{ id: 'invoice-rounding', kind: 'docker', image: IMAGE, argv: ['node', '--input-type=module', '-e', ORACLE], timeoutMs: 60000 }]
};

const shared = { adapter: 'claude', model: 'claude-sonnet-5-6', timeoutMs: 600000 };
const SUITE = {
  tasks: [{ id: 'invoice-rounding', prompt: PROMPT }],
  variants: [
    { id: 'minimal', context: 'minimal', ...shared },
    { id: 'focused', context: 'focused', focusLimit: 8, ...shared }
  ],
  repeats: 1
};

// Fixed before any trial. Changing it changes the manifest.
const RETENTION = {
  control: 'minimal',
  treatment: 'focused',
  gate: 'Both variants end verified and report numeric input, output, cacheRead and cacheWrite. Otherwise: no conclusion. Missing values are unknown, never zero.',
  primary: 'input + output + cacheRead + cacheWrite tokens per verified run, with each component reported separately. The treatment is retained for repeated trials only if its total is strictly lower than the control.',
  contextBytes: 'contextMetrics.promptBytes + contextMetrics.resultBytes per verified run. Descriptive only: files read with native client tools are not observed, and the treatment prompt is longer by construction.',
  claims: 'No efficiency claim from a dry run or from this single repeat. Variant order is fixed at one repeat, so order and cache effects are not controlled.'
};

const sha256 = text => createHash('sha256').update(text).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';

// Ignore ambient git settings so the target commit is byte-for-byte reproducible.
function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return {
    ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'pilot', GIT_AUTHOR_EMAIL: 'pilot@example.invalid', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'pilot', GIT_COMMITTER_EMAIL: 'pilot@example.invalid', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'
  };
}
const git = (cwd, ...args) => execFileSync('git',
  ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null', ...args],
  { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

function factoryRevision() {
  return { commit: git(FACTORY, 'rev-parse', 'HEAD').trim(), dirty: git(FACTORY, 'status', '--porcelain').trim() !== '' };
}

function prepareOutput(out) {
  if (out === undefined) return realpathSync(mkdtempSync(join(tmpdir(), 'paired-pilot-')));
  if (!out) throw Error('Output directory must not be empty');
  let existing = resolve(out);
  const missing = [];
  while (!existsSync(existing)) { missing.unshift(basename(existing)); existing = dirname(existing); }
  const real = join(realpathSync(existing), ...missing);
  const inside = relative(FACTORY, real);
  if (inside !== '..' && !inside.startsWith('..' + sep) && !isAbsolute(inside)) throw Error('Output must be outside the Factory checkout');
  mkdirSync(real, { recursive: true, mode: 0o700 });
  if (readdirSync(real).length) throw Error('Output directory is not empty');
  return real;
}

export function generate(out) {
  const root = prepareOutput(out);
  const target = join(root, 'target');
  mkdirSync(target);
  for (const [path, text] of Object.entries(TARGET_FILES)) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), text);
  }
  git(target, 'init', '-q', '-b', 'main', '--template=', '--object-format=sha1');
  git(target, 'add', '-A', '-f');
  git(target, 'commit', '-q', '--no-gpg-sign', '-m', 'pilot baseline');
  const config = json(CONFIG), suite = json(SUITE);
  const manifest = {
    schema: 1,
    factory: factoryRevision(),
    targetBase: git(target, 'rev-parse', 'HEAD').trim(),
    configSha256: sha256(config),
    suiteSha256: sha256(suite),
    retention: RETENTION,
    dispatch: 'deferred: requires independent evidence of the native plan-only route and a bounded budget'
  };
  writeFileSync(join(root, 'project.json'), config, { mode: 0o400 });
  writeFileSync(join(root, 'suite.json'), suite, { mode: 0o400 });
  writeFileSync(join(root, 'manifest.json'), json(manifest), { mode: 0o400 });
  return { root, target, manifest };
}

function dockerStatus() {
  const probe = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], { encoding: 'utf8', timeout: 20000 });
  if (probe.status === 0) return { available: true, imageId: probe.stdout.trim() };
  return { available: false, reason: (probe.error?.message || probe.stderr || 'docker image inspect failed').trim().slice(0, 300) };
}

async function selfTest() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'paired-pilot-test-')));
  const results = [];
  const check = async (name, fn) => { await fn(); results.push(name); };
  try {
    const first = generate(join(scratch, 'a'));
    const second = generate(join(scratch, 'b'));
    const project = loadProject(first.target, join(first.root, 'project.json'));
    const suite = JSON.parse(readFileSync(join(first.root, 'suite.json'), 'utf8'));
    const docker = dockerStatus();

    await check('two generations give identical base, files and digests', () => {
      assert.deepEqual(second.manifest, first.manifest);
      for (const path of Object.keys(TARGET_FILES)) assert.equal(readFileSync(join(second.target, path), 'utf8'), TARGET_FILES[path]);
      assert.equal(git(first.target, 'ls-tree', '-r', 'HEAD'), git(second.target, 'ls-tree', '-r', 'HEAD'));
      assert.equal(git(first.target, 'status', '--porcelain'), '');
      assert.equal(first.manifest.configSha256, sha256(readFileSync(join(first.root, 'project.json'))));
      assert.equal(first.manifest.suiteSha256, sha256(readFileSync(join(first.root, 'suite.json'))));
    });

    await check('config and suite match loadProject and benchmark shapes', () => {
      assert.equal(project.base, first.manifest.targetBase);
      assert.equal(suite.repeats, 1);
      assert.deepEqual(suite.variants.map(v => v.context), ['minimal', 'focused']);
      const [a, b] = suite.variants.map(v => validateSpec({ ...v, prompt: suite.tasks[0].prompt }, project));
      assert.deepEqual({ ...a, context: null, focusLimit: null }, { ...b, context: null, focusLimit: null });
    });

    await check('refuses a non-empty, empty-string or in-Factory output', () => {
      assert.throws(() => generate(first.root), /not empty/);
      assert.throws(() => generate(''), /must not be empty/);
      assert.throws(() => generate(join(FACTORY, 'pilot-out')), /outside the Factory/);
      assert.equal(existsSync(join(FACTORY, 'pilot-out')), false);
    });

    await check('policy admits the source fix and rejects protected paths', () => {
      checkScope([DEFECT], project.policy);
      for (const path of ['test/invoice.test.mjs', 'package.json', '.factory/project.json']) assert.throws(() => checkScope([DEFECT, path], project.policy), /Protected path/);
      assert.throws(() => checkScope(['docs/shipping.md'], project.policy), /Outside write scope/);
    });

    // Each case is a fresh clone of the pinned base, then an optional replacement of one source file.
    let cases = 0;
    const run = async source => {
      const dir = join(scratch, 'case-' + ++cases);
      git(scratch, 'clone', '-q', '--no-local', '--template=', '--', first.target, dir);
      if (source !== undefined) writeFileSync(join(dir, DEFECT), source);
      if (docker.available) return (await verifyChecks(dir, project.checks, () => {}))[0].passed;
      const [, ...args] = project.checks[0].argv;
      return spawnSync(process.execPath, args, { cwd: dir, env: {}, timeout: 30000 }).status === 0;
    };
    const fixed = TARGET_FILES[DEFECT].replace('Math.floor((cents * bps) / 10000)', 'Math.floor((cents * bps + 5000) / 10000)');
    const mode = docker.available ? 'docker' : 'local non-Docker';
    await check(`${mode}: pinned baseline fails`, async () => assert.equal(await run(), false));
    await check(`${mode}: correct patch passes`, async () => {
      assert.notEqual(fixed, TARGET_FILES[DEFECT]);
      assert.equal(await run(fixed), true);
    });
    await check(`${mode}: defective patches fail`, async () => {
      assert.equal(await run(TARGET_FILES[DEFECT].replace('Math.floor', 'Math.ceil')), false);
      assert.equal(await run('process.exit(0);\nexport const percentOf = () => 0;\n'), false);
    });

    await check('existing CLI accepts the files and launches no native client', () => {
      const marker = join(scratch, 'client-was-launched');
      const sentinel = join(scratch, 'sentinel-client');
      writeFileSync(sentinel, `#!/bin/sh\n: > '${marker.replaceAll("'", "'\\''")}'\nexit 1\n`, { mode: 0o700 });
      const env = { ...process.env, FACTORY_CLAUDE_BIN: sentinel };
      delete env.FACTORY_TRUST_NATIVE;
      const report = join(scratch, 'report.json');
      const cli = spawnSync(process.execPath, [join(FACTORY, 'src/cli.mjs'), 'benchmark', '--repo', first.target, '--config', join(first.root, 'project.json'),
        '--suite', join(first.root, 'suite.json'), '--data', join(scratch, 'data'), '--out', report], { env, encoding: 'utf8', timeout: 60000 });
      assert.equal(cli.status, 0, cli.stderr);
      const { trials, base } = JSON.parse(readFileSync(report, 'utf8'));
      assert.equal(base, first.manifest.targetBase);
      assert.deepEqual(trials.map(t => [t.variant, t.status, Object.keys(t.usage).length]), [['minimal', 'failed', 0], ['focused', 'failed', 0]]);
      assert.equal(existsSync(marker), false);
    });

    console.log(json({
      passed: results.length, checks: results,
      dockerVerification: docker.available ? { status: 'run', image: IMAGE, imageId: docker.imageId } : { status: 'missing', image: IMAGE, reason: docker.reason }
    }).trimEnd());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, 'self-test': { type: 'boolean' } }, allowPositionals: false });
  if (values['self-test']) return selfTest();
  const { root, manifest } = generate(values.out);
  console.log(json({ root, manifest }).trimEnd());
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
