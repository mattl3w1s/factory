#!/usr/bin/env node
// Generator for held-out benchmark tasks over one target. Makes local files only; never runs a solver or pulls an image.
//   node docs/tools/benchmark-tasks.mjs --out EMPTY_DIR
//   node docs/tools/benchmark-tasks.mjs --self-test
// benchmark() applies one project's checks to every task in a suite, so each task gets its own project.json and suite.json.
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

// Each task's call chain starts at an api module; the defect is two imports below it.
const CHAINS = {
  'src/api/bookings.mjs': `import { isFree } from '../scheduling/availability.mjs';

export function canBook(existing, request) {
  return request.end > request.start && isFree(existing, request);
}
`,
  'src/scheduling/availability.mjs': `import { overlaps } from './intervals.mjs';

export function isFree(bookings, request) {
  return !bookings.some(booking => booking.room === request.room && overlaps(booking, request));
}
`,
  'src/scheduling/intervals.mjs': `export function overlaps(a, b) {
  return a.start <= b.end && b.start <= a.end;
}

export function durationMinutes({ start, end }) {
  return end - start;
}
`,
  'src/api/replenishment.mjs': `import { availableUnits } from '../inventory/available.mjs';

export function reorderList(stock, reservations) {
  return stock.filter(item => availableUnits(item, reservations) < item.reorderPoint).map(item => item.sku);
}
`,
  'src/inventory/available.mjs': `import { reservedUnits } from './reservations.mjs';

export function availableUnits(item, reservations) {
  return item.onHand - reservedUnits(reservations, item.sku);
}
`,
  'src/inventory/reservations.mjs': `export function reservedUnits(reservations, sku) {
  return reservations
    .filter(reservation => reservation.sku === sku && reservation.status !== 'released')
    .reduce((sum, reservation) => sum + reservation.qty, 0);
}
`,
  'src/api/statements.mjs': `import { balanceThrough } from '../ledger/balance.mjs';

export function balanceAsOf(entries, day) {
  return balanceThrough(entries, day);
}
`,
  'src/ledger/balance.mjs': `import { uniqueEntries } from './dedupe.mjs';

export function balanceThrough(entries, day) {
  return uniqueEntries(entries).filter(entry => entry.day <= day).reduce((sum, entry) => sum + entry.cents, 0);
}
`,
  'src/ledger/dedupe.mjs': `export function uniqueEntries(entries) {
  return [...new Map(entries.map(entry => [entry.ref, entry])).values()];
}
`
};

// Unrelated modules, several with vocabulary close to a task, so that finding a defect takes search.
const OTHERS = {
  'src/api/catalog.mjs': ['find(items, term)', 'items.filter(item => item.name.toLowerCase().includes(term.trim().toLowerCase()))'],
  'src/api/accounts.mjs': ['displayName({ first, last })', "[first, last].filter(Boolean).join(' ')"],
  'src/api/shipments.mjs': ['trackingUrl(base, code)', '`${base}/${encodeURIComponent(code)}`'],
  'src/api/reports.mjs': ['reportTitle(name, day)', '`${name} (${day})`'],
  'src/scheduling/calendar.mjs': ['dayOfWeek(day)', "new Date(day + 'T00:00:00Z').getUTCDay()"],
  'src/scheduling/reminders.mjs': ['reminderAt(start, leadMinutes)', 'start - leadMinutes'],
  'src/scheduling/rooms.mjs': ['roomsFor(rooms, people)', 'rooms.filter(room => room.seats >= people)'],
  'src/scheduling/slots.mjs': ['slotStarts(open, close, size)', 'Array.from({ length: Math.floor((close - open) / size) }, (_, i) => open + i * size)'],
  'src/scheduling/holidays.mjs': ['isHoliday(holidays, day)', 'holidays.includes(day)'],
  'src/inventory/bins.mjs': ['binFor(sku, bins)', 'bins.find(bin => bin.skus.includes(sku))?.id ?? null'],
  'src/inventory/counts.mjs': ['countVariance(expected, counted)', 'counted - expected'],
  'src/inventory/restock.mjs': ['restockQty(item)', 'Math.max(item.target - item.onHand, 0)'],
  'src/inventory/sku.mjs': ['normalizeSku(value)', 'value.trim().toUpperCase()'],
  'src/inventory/transfers.mjs': ['transferTotal(transfers)', 'transfers.reduce((sum, transfer) => sum + transfer.qty, 0)'],
  'src/ledger/accounts.mjs': ['openAccounts(accounts)', 'accounts.filter(account => !account.closed)'],
  'src/ledger/currency.mjs': ['formatCents(cents)', '(cents / 100).toFixed(2)'],
  'src/ledger/export.mjs': ['csvLine(entry)', "[entry.day, entry.ref, entry.cents].join(',')"],
  'src/ledger/periods.mjs': ['monthOf(day)', 'day.slice(0, 7)'],
  'src/ledger/refunds.mjs': ['refundEntry(entry)', '({ ...entry, cents: -entry.cents })'],
  'src/reporting/duplicates.mjs': ['repeatedRefs(entries)', 'entries.map(entry => entry.ref).filter((ref, i, refs) => refs.indexOf(ref) !== i)'],
  'src/reporting/ranges.mjs': ['daysInRange(days, from, to)', 'days.filter(day => day >= from && day <= to)'],
  'src/reporting/reserved.mjs': ['reservationCounts(reservations)', 'reservations.reduce((counts, r) => ({ ...counts, [r.status]: (counts[r.status] ?? 0) + 1 }), {})'],
  'src/reporting/totals.mjs': ['sumBy(rows, key)', 'rows.reduce((sum, row) => sum + row[key], 0)'],
  'src/reporting/utilization.mjs': ['utilization(bookedMinutes, openMinutes)', 'openMinutes ? bookedMinutes / openMinutes : 0'],
  'src/shipping/label.mjs': ['label({ name, street, city })', "[name, street, city].filter(Boolean).join('\\n')"],
  'src/shipping/manifest.mjs': ['manifestLines(parcels)', 'parcels.map(parcel => `${parcel.id} ${parcel.grams}g`)'],
  'src/shipping/weight.mjs': ['billableGrams(grams)', 'Math.ceil(grams / 100) * 100'],
  'src/shipping/zones.mjs': ['zoneFor(zones, postcode)', 'zones.find(zone => postcode.startsWith(zone.prefix))?.id ?? null'],
  'src/users/email.mjs': ['normalizeEmail(value)', 'value.trim().toLowerCase()'],
  'src/users/roles.mjs': ['hasRole(user, role)', 'user.roles.includes(role)'],
  'src/users/sessions.mjs': ['isExpired(session, now)', 'now >= session.expiresAt'],
  'src/notifications/digest.mjs': ['digest(messages)', "messages.map(message => message.subject).join('; ')"],
  'src/notifications/queue.mjs': ['pending(messages)', 'messages.filter(message => !message.sentAt)'],
  'src/notifications/templates.mjs': ['fill(template, values)', "template.replace(/\\{(\\w+)\\}/g, (_, key) => values[key] ?? '')"],
  'src/util/chunk.mjs': ['chunk(items, size)', 'Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))'],
  'src/util/sort.mjs': ['sortBy(rows, key)', '[...rows].sort((a, b) => (a[key] > b[key]) - (a[key] < b[key]))']
};

// Visible tests pass on the defective baseline.
const TARGET_TESTS = {
  'test/bookings.test.mjs': ['canBook', 'bookings', `assert.equal(canBook([{ room: 'a', start: 60, end: 120 }], { room: 'a', start: 90, end: 150 }), false);`],
  'test/replenishment.test.mjs': ['reorderList', 'replenishment', `assert.deepEqual(reorderList([{ sku: 'A', onHand: 2, reorderPoint: 5 }], []), ['A']);`],
  'test/statements.test.mjs': ['balanceAsOf', 'statements', `assert.equal(balanceAsOf([{ source: 'bank', ref: '1', day: '2000-01-01', cents: 500 }], '2000-01-31'), 500);`]
};

const TARGET_FILES = {
  'package.json': '{ "name": "bench-ops", "private": true, "type": "module" }\n',
  ...CHAINS,
  ...Object.fromEntries(Object.entries(OTHERS).map(([path, [signature, body]]) => [path, `export function ${signature} {\n  return ${body};\n}\n`])),
  ...Object.fromEntries(Object.entries(TARGET_TESTS).map(([path, [name, module, assertion]]) => [path,
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from '../src/api/${module}.mjs';\n\ntest('${module}', () => {\n  ${assertion}\n});\n`]))
};

// Held in the external config, not in the target. Assert functions are taken before candidate code loads,
// and the exit hook rejects a candidate that calls process.exit(0) before the assertions finish.
const oracle = (module, name, body) => `import assert from 'node:assert/strict';
const equal = assert.deepStrictEqual;
let done = false;
process.on('exit', () => { if (!done) process.exitCode = 1; });
const { ${name} } = await import('./src/api/${module}.mjs');
${body}
done = true;
`;

export const TASKS = [
  {
    id: 'booking-back-to-back',
    prompt: 'canBook(existing, request) refuses some bookings that should be allowed. A booking is { room, start, end } in minutes and occupies '
      + 'start up to but not including end, so a booking may begin exactly when another in the same room ends, or end exactly when one begins. '
      + 'Overlapping bookings of one room are refused, other rooms do not matter, and end must be after start. Fix the defect.',
    oracle: oracle('bookings', 'canBook', `const held = [{ room: 'r', start: 100, end: 200 }];
const can = (start, end, room = 'r') => canBook(held, { room, start, end });
equal([can(200, 260), can(40, 100), can(199, 260), can(40, 101), can(120, 180), can(100, 200), can(50, 250)], [true, true, false, false, false, false, false]);
equal(canBook([{ room: 'r', start: 0, end: 10 }, ...held], { room: 'r', start: 150, end: 160 }), false);
equal([can(120, 180, 's'), can(300, 300), can(300, 290)], [true, false, false]);`),
    defect: 'src/scheduling/intervals.mjs',
    fix: ['a.start <= b.end && b.start <= a.end', 'a.start < b.end && b.start < a.end'],
    cheats: [['a.start <= b.end && b.start <= a.end', 'a.start < b.start && b.start < a.end']]
  },
  {
    id: 'reorder-shipped-stock',
    prompt: 'reorderList(stock, reservations) reports some items as needing reorder when they do not. Stock items are { sku, onHand, reorderPoint } '
      + 'and reservations are { sku, qty, status }. Only reservations with status "held" or "picking" reduce availability. "released" ones were '
      + 'cancelled and "shipped" ones have already been deducted from onHand. An item needs reorder when available units are below reorderPoint. Fix the defect.',
    oracle: oracle('replenishment', 'reorderList', `const stock = [{ sku: 'K', onHand: 10, reorderPoint: 6 }];
const list = (...rows) => reorderList(stock, rows.map(([status, qty, sku = 'K']) => ({ sku, qty, status })));
equal(list(['shipped', 9]), []);
equal(list(['released', 9]), []);
equal(list(['quoted', 9]), []);
equal(list(['held', 5]), ['K']);
equal(list(['picking', 5]), ['K']);
equal(list(['held', 2], ['picking', 2], ['shipped', 7]), []);
equal(list(['held', 3], ['picking', 2]), ['K']);
equal(list(['held', 9, 'other']), []);`),
    defect: 'src/inventory/reservations.mjs',
    fix: ["reservation.status !== 'released'", "['held', 'picking'].includes(reservation.status)"],
    cheats: [
      ["reservation.status !== 'released'", "reservation.status === 'held'"],
      ["reservation.status !== 'released'", "!['released', 'shipped'].includes(reservation.status)"]
    ]
  },
  {
    id: 'balance-shared-refs',
    prompt: 'balanceAsOf(entries, day) is wrong for some accounts. Entries are { source, ref, day, cents }. A ref is only unique within its source, '
      + 'so two sources may use the same ref for different entries, and both are arbitrary strings. An entry is a repeat only when both source and ref match an earlier one, and '
      + 'repeats are identical copies that must count once. The balance includes entries dated on or before day. Fix the defect.',
    oracle: oracle('statements', 'balanceAsOf', `const e = (source, ref, cents, day = '2001-03-01') => ({ source, ref, day, cents });
equal(balanceAsOf([e('bank', '7', 300), e('card', '7', 45)], '2001-03-01'), 345);
equal(balanceAsOf([e('bank', '7', 300), e('bank', '7', 300)], '2001-03-02'), 300);
equal(balanceAsOf([e('bank', '1', 10), e('bank', '2', 10), e('card', '1', -4), e('card', '1', -4), e('card', '3', 99, '2001-04-01')], '2001-03-31'), 16);
equal(balanceAsOf([e('bank', '7', 300), e('card', '7', 300)], '2001-03-01'), 600);
equal(balanceAsOf([e('a:b', 'c', 1), e('a', 'b:c', 2)], '2001-03-01'), 3);
equal(balanceAsOf([], '2001-03-01'), 0);`),
    defect: 'src/ledger/dedupe.mjs',
    fix: ['[entry.ref, entry]', '[JSON.stringify([entry.source, entry.ref]), entry]'],
    cheats: [
      ['return [...new Map(entries.map(entry => [entry.ref, entry])).values()];', 'return entries;'],
      ['[entry.ref, entry]', "[entry.ref + '/' + entry.cents, entry]"],
      ['[entry.ref, entry]', "[[entry.ref, entry.day, entry.cents].join('/'), entry]"]
    ]
  }
];

const shared = { adapter: 'claude', model: 'claude-sonnet-5-6', timeoutMs: 600000 };
const suiteFor = task => ({
  tasks: [{ id: task.id, prompt: task.prompt }],
  variants: [
    { id: 'minimal', context: 'minimal', ...shared },
    { id: 'focused', context: 'focused', focusLimit: 8, ...shared }
  ],
  // benchmark() reverses variant order on odd repeats, so an even count balances order.
  repeats: 2
});
const configFor = task => ({
  name: `benchmark-${task.id}`,
  policy: { allow: ['src'], deny: ['test', 'package.json'] },
  checks: [{ id: task.id, kind: 'docker', image: IMAGE, argv: ['node', '--input-type=module', '-e', task.oracle], timeoutMs: 60000 }]
});

const sha256 = text => createHash('sha256').update(text).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';

// Ignore ambient git settings so the target commit is byte-for-byte reproducible.
function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return {
    ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'bench', GIT_AUTHOR_EMAIL: 'bench@example.invalid', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'bench', GIT_COMMITTER_EMAIL: 'bench@example.invalid', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'
  };
}
const git = (cwd, ...args) => execFileSync('git',
  ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null', ...args],
  { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

function prepareOutput(out) {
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

function writeTree(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

export function generate(out) {
  const root = prepareOutput(out);
  const target = join(root, 'target');
  mkdirSync(target);
  writeTree(target, TARGET_FILES);
  git(target, 'init', '-q', '-b', 'main', '--template=', '--object-format=sha1');
  git(target, 'add', '-A', '-f');
  git(target, 'commit', '-q', '--no-gpg-sign', '-m', 'benchmark baseline');
  const tasks = TASKS.map(task => {
    const dir = join(root, 'tasks', task.id);
    mkdirSync(dir, { recursive: true });
    const config = json(configFor(task)), suite = json(suiteFor(task));
    writeFileSync(join(dir, 'project.json'), config, { mode: 0o400 });
    writeFileSync(join(dir, 'suite.json'), suite, { mode: 0o400 });
    return { id: task.id, configSha256: sha256(config), suiteSha256: sha256(suite) };
  });
  const manifest = {
    schema: 1,
    factory: { commit: git(FACTORY, 'rev-parse', 'HEAD').trim(), dirty: git(FACTORY, 'status', '--porcelain').trim() !== '' },
    targetBase: git(target, 'rev-parse', 'HEAD').trim(),
    tasks,
    dispatch: 'none: this generator never launches a solver; trials need separate authorization and a bounded budget'
  };
  writeFileSync(join(root, 'manifest.json'), json(manifest), { mode: 0o400 });
  return { root, target, manifest };
}

function dockerStatus() {
  const probe = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], { encoding: 'utf8', timeout: 20000 });
  if (probe.status === 0) return { status: 'run', image: IMAGE, imageId: probe.stdout.trim() };
  return { status: 'missing', image: IMAGE, imageId: null, reason: (probe.error?.message || probe.stderr || 'docker image inspect failed').trim().slice(0, 300) };
}

async function selfTest() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'benchmark-tasks-test-')));
  const results = [];
  const check = async (name, fn) => { await fn(); results.push(name); };
  try {
    const first = generate(join(scratch, 'a'));
    const second = generate(join(scratch, 'b'));
    const docker = dockerStatus();
    const read = (made, path) => readFileSync(join(made.root, path), 'utf8');
    const projects = TASKS.map(task => loadProject(first.target, join(first.root, 'tasks', task.id, 'project.json')));

    await check('two generations give identical base, files and digests', () => {
      assert.deepEqual(second.manifest, first.manifest);
      for (const path of Object.keys(TARGET_FILES)) assert.equal(read(second, join('target', path)), read(first, join('target', path)));
      for (const { id, configSha256, suiteSha256 } of first.manifest.tasks) {
        for (const made of [first, second]) {
          assert.equal(sha256(read(made, `tasks/${id}/project.json`)), configSha256);
          assert.equal(sha256(read(made, `tasks/${id}/suite.json`)), suiteSha256);
        }
      }
      assert.equal(git(first.target, 'status', '--porcelain'), '');
    });

    await check('at least three tasks with distinct defects, each with a suite matching loadProject and benchmark shapes', () => {
      assert.ok(TASKS.length >= 3);
      for (const key of ['id', 'defect', 'oracle']) assert.equal(new Set(TASKS.map(task => task[key])).size, TASKS.length);
      TASKS.forEach((task, i) => {
        const suite = JSON.parse(read(first, `tasks/${task.id}/suite.json`));
        assert.equal(projects[i].base, first.manifest.targetBase);
        assert.equal(suite.repeats % 2, 0);
        const [a, b] = suite.variants.map(v => validateSpec({ ...v, prompt: suite.tasks[0].prompt }, projects[i]));
        assert.deepEqual({ ...a, context: null, focusLimit: null }, { ...b, context: null, focusLimit: null });
      });
    });

    await check('no oracle, reference fix or prompt is in the target', () => {
      const all = Object.values(TARGET_FILES).join('\n');
      for (const task of TASKS) for (const hidden of [task.oracle, task.fix[1], task.prompt]) assert.ok(!all.includes(hidden));
    });

    await check('refuses a non-empty, empty-string, missing or in-Factory output', () => {
      assert.throws(() => generate(first.root), /not empty/);
      assert.throws(() => generate(''), /must not be empty/);
      assert.throws(() => generate(undefined), /must not be empty/);
      assert.throws(() => generate(join(FACTORY, 'bench-out')), /outside the Factory/);
      assert.equal(existsSync(join(FACTORY, 'bench-out')), false);
    });

    await check('policy admits each source fix and rejects protected paths', () => {
      TASKS.forEach((task, i) => {
        const { policy } = projects[i];
        checkScope([task.defect], policy);
        for (const path of ['test/bookings.test.mjs', 'package.json', '.factory/project.json']) assert.throws(() => checkScope([task.defect, path], policy), /Protected path/);
      });
    });

    // Each case is a fresh clone of the pinned base with replacement files.
    let cases = 0;
    const clone = files => {
      const dir = join(scratch, 'case-' + ++cases);
      git(scratch, 'clone', '-q', '--no-local', '--template=', '--', first.target, dir);
      writeTree(dir, files);
      return dir;
    };
    const passes = async (dir, i) => {
      if (docker.status === 'run') return (await verifyChecks(dir, projects[i].checks, () => {}))[0].passed;
      const [, ...args] = projects[i].checks[0].argv;
      return spawnSync(process.execPath, args, { cwd: dir, env: {}, timeout: 30000 }).status === 0;
    };
    const replaced = (task, [from, to]) => {
      const source = TARGET_FILES[task.defect];
      assert.equal(source.split(from).length, 2);
      return { [task.defect]: source.replace(from, () => to) };
    };
    const mode = docker.status === 'run' ? 'docker' : 'local non-Docker';

    await check(`${mode}: visible target tests pass on the baseline`, () => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));
      const run = spawnSync(process.execPath, ['--test', ...Object.keys(TARGET_TESTS)], { cwd: clone({}), env, encoding: 'utf8', timeout: 60000 });
      assert.equal(run.status, 0, run.stdout);
    });

    for (const [i, task] of TASKS.entries()) {
      await check(`${mode}: ${task.id}: baseline fails`, async () => assert.equal(await passes(clone({}), i), false));
      await check(`${mode}: ${task.id}: reference fix passes its oracle only`, async () => {
        const dir = clone(replaced(task, task.fix));
        for (let j = 0; j < TASKS.length; j++) assert.equal(await passes(dir, j), i === j);
      });
      await check(`${mode}: ${task.id}: cheating fixes fail`, async () => {
        const source = TARGET_FILES[task.defect];
        for (const files of [
          ...task.cheats.map(cheat => replaced(task, cheat)),
          { [task.defect]: 'process.exit(0);\n' + source },
          { [task.defect]: `import assert from 'node:assert/strict';\nassert.deepStrictEqual = () => {};\n${source}` }
        ]) assert.equal(await passes(clone(files), i), false);
      });
    }

    await check('existing CLI accepts every task and launches no native client', () => {
      const marker = join(scratch, 'client-was-launched');
      const sentinel = join(scratch, 'sentinel-client');
      writeFileSync(sentinel, `#!/bin/sh\n: > '${marker.replaceAll("'", "'\\''")}'\nexit 1\n`, { mode: 0o700 });
      const env = { ...process.env, FACTORY_CLAUDE_BIN: sentinel };
      delete env.FACTORY_TRUST_NATIVE;
      for (const { id } of TASKS) {
        const dir = join(first.root, 'tasks', id), report = join(scratch, `report-${id}.json`);
        const cli = spawnSync(process.execPath, [join(FACTORY, 'src/cli.mjs'), 'benchmark', '--repo', first.target, '--config', join(dir, 'project.json'),
          '--suite', join(dir, 'suite.json'), '--data', join(scratch, 'data-' + id), '--out', report], { env, encoding: 'utf8', timeout: 60000 });
        assert.equal(cli.status, 0, cli.stderr);
        const { trials, base } = JSON.parse(readFileSync(report, 'utf8'));
        assert.equal(base, first.manifest.targetBase);
        assert.deepEqual(trials.map(t => [t.variant, t.repeat, t.status, Object.keys(t.usage).length]),
          [['minimal', 0, 'failed', 0], ['focused', 0, 'failed', 0], ['focused', 1, 'failed', 0], ['minimal', 1, 'failed', 0]]);
      }
      assert.equal(existsSync(marker), false);
    });

    console.log(json({ passed: results.length, targetFiles: Object.keys(TARGET_FILES).length, checks: results, dockerVerification: docker }).trimEnd());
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
