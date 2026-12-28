#!/usr/bin/env node
// Compare the symbol backends on a small embedded fixture. No model calls.
// Usage: node docs/tools/symbol-recall.mjs [--self-test]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeContext, invokeContext, symbols } from '../../src/context.mjs';
import { Store } from '../../src/store.mjs';

const PATH = 'fixture.mjs';
const SOURCE = `export function loadOrder(id) {
  return { id };
}
function formatTotal(cents) {
  return cents / 100;
}
export class Ledger {
  record(entry) {
    return entry;
  }
  settle(order) {
    return order;
  }
}
export class Receipt {
  print() {
    const settle = formatTotal(0);
    return settle;
  }
}
export class Vault {
  #secret() { return 1; }
  static create() { return new Vault(); }
  async load(id) { return fetch(id); }
  get total() { return 0; }
  set total(value) { this.value = value; }
  configure(
    name,
    { retries = 3 } = {}
  ) {
    if (name) { check(name); }
    for (const item of [name]) { use(item); }
    while (retries > 0) { retries--; }
    switch (name) { case 'a': { break; } }
    try { run(); } catch (error) { report(error); }
    return this.load(name).then(() => {}).catch(() => {});
  }
}
export const handlers = {
  open(file) { return file; },
  async close() {},
  label: "fake() {",
  note: \`ghost() {\`,
  // phantom() {
};
call({ done() {} });
if (handlers) { call(handlers); }
`;
// Lines are 1-based. "settle" is both a method (line 11) and a local (line 17).
const EXPECTED = {
  function: [['loadOrder', 1], ['formatTotal', 4]],
  class: [['Ledger', 7], ['Receipt', 15], ['Vault', 21]],
  method: [['record', 8], ['settle', 11], ['print', 16], ['#secret', 22], ['create', 23], ['load', 24], ['total', 25], ['total', 26],
    ['configure', 27], ['open', 40], ['close', 41], ['done', 46]],
  collision: [['settle', 11], ['settle', 17]]
};
// Declarations outside the kinds above. Any other returned name and line is a false positive.
const OTHER = [['handlers', 39]];

function withRepo(run) {
  const root = mkdtempSync(join(tmpdir(), 'factory-symbol-recall-'));
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, PATH), SOURCE);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'add', PATH]);
    return run(repo, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function score(matches) {
  const found = new Set(matches.map(m => m.name + ':' + m.line));
  const kinds = Object.fromEntries(Object.entries(EXPECTED).map(([kind, expected]) =>
    [kind, { found: expected.filter(([name, line]) => found.has(name + ':' + line)).length, total: expected.length }]));
  // Equal counts can hide which same-named declaration answered, so list the lines.
  const [name] = EXPECTED.collision[0];
  const methodLine = EXPECTED.method.find(([method]) => method === name)[1];
  kinds.collision.returned = matches.filter(m => m.name === name).map(m => m.line).sort((a, b) => a - b)
    .map(line => ({ line, isMethod: line === methodLine }));
  return kinds;
}

function falsePositives(matches) {
  const declared = new Set([...Object.values(EXPECTED).flat(), ...OTHER].map(([name, line]) => name + ':' + line));
  return matches.map(m => m.name + ':' + m.line).filter(key => !declared.has(key));
}

// The self-test's stand-in Ctags commands are links to this script, chosen by link name. Execution
// permission is then taken from this file's mount, so a noexec temp directory works.
const SELF = fileURLToPath(import.meta.url);
const STAND_INS = {
  'ctags-good': () => console.log(JSON.stringify({ _type: 'tag', name: 'settle', path: './' + PATH, line: 11, end: 13, kind: 'method' })),
  'ctags-exit': () => { process.exitCode = 1; },
  'ctags-json': () => console.log('not-json'),
  'ctags-empty': () => {}
};

// Without this check the backend would silently fall back and an assertion would fail.
function assertRunnable(file) {
  try {
    execFileSync(file, { input: '', stdio: ['pipe', 'ignore', 'ignore'] });
  } catch (error) {
    throw new Error(`self-test cannot execute ${SELF} (${error.code ?? 'exit ' + error.status}); ` +
      'it needs its executable bit, node on PATH and a checkout that allows execution');
  }
}

export function measure() {
  return withRepo(repo => {
    // An empty query matches every declaration the backend reports.
    const run = backend => symbols(repo, [PATH], '', { limit: 1000, backend });
    const ctags = run('auto'), regex = run('regex');
    return {
      'declaration-regex': { available: true, kinds: score(regex.matches), falsePositives: falsePositives(regex.matches) },
      'universal-ctags': ctags.backend === 'universal-ctags'
        ? { available: true, kinds: score(ctags.matches), falsePositives: falsePositives(ctags.matches) }
        : { available: false, kinds: null, falsePositives: null }
    };
  });
}

function selfTest() {
  const saved = process.env.FACTORY_CTAGS_BIN;
  try {
    withRepo((repo, root) => {
      const runRoot = join(root, 'run'), dataRoot = join(root, 'data');
      mkdirSync(runRoot);
      const fake = name => {
        const link = join(root, name);
        symlinkSync(SELF, link);
        return link;
      };
      const good = fake('ctags-good');
      assertRunnable(good);
      const broken = [join(root, 'ctags-missing'), fake('ctags-exit'), fake('ctags-json')];

      const store = new Store(dataRoot);
      try {
        const id = store.create({ prompt: 'symbol recall self-test' });
        const session = initializeContext({ repo, runRoot, dataRoot, id, sourceRepo: repo, base: 'fixture',
          graph: { nodes: [], edges: [] }, focus: { files: [] } });
        // Returns the backend recorded by the one event this call writes.
        const recorded = (ctags, action, args, fails = false) => {
          process.env.FACTORY_CTAGS_BIN = ctags;
          const count = () => store.events(id).filter(e => e.kind === 'context.tool');
          const before = count().length;
          if (fails) assert.throws(() => invokeContext(session, action, args));
          else invokeContext(session, action, args);
          const events = count();
          assert.equal(events.length, before + 1);
          return events.at(-1).payload.backend;
        };

        for (const action of ['symbols', 'symbol']) {
          const query = { query: 'settle' };
          assert.equal(recorded(good, action, query), 'universal-ctags');
          for (const ctags of broken) assert.equal(recorded(ctags, action, query), 'declaration-regex');
          assert.equal(recorded(good, action, { ...query, backend: 'regex' }), 'declaration-regex');
        }
        // The ambiguous or unmatched return path of "symbol" records the backend too.
        assert.equal(recorded(good, 'symbol', { query: 'absent' }), 'universal-ctags');
        assert.equal(recorded(good, 'read', { path: PATH }), null);
        assert.equal(recorded(good, 'symbol', {}, true), null);
        assert.equal(recorded(good, 'symbols', { query: 'settle', backend: 'nonsense' }, true), null);
      } finally {
        store.close();
      }

      process.env.FACTORY_CTAGS_BIN = join(root, 'ctags-missing');
      const absent = measure();
      assert.deepEqual(absent['universal-ctags'], { available: false, kinds: null, falsePositives: null });
      assert.deepEqual(absent['declaration-regex'].kinds, {
        function: { found: 2, total: 2 }, class: { found: 3, total: 3 },
        method: { found: 12, total: 12 },
        collision: { found: 2, total: 2, returned: [{ line: 11, isMethod: true }, { line: 17, isMethod: false }] }
      });
      assert.deepEqual(absent['declaration-regex'].falsePositives, []);
      process.env.FACTORY_CTAGS_BIN = good;
      const stubbed = measure()['universal-ctags'].kinds;
      assert.deepEqual(stubbed.method, { found: 1, total: 12 });
      // One of the two declarations, identified by the returned line.
      assert.deepEqual(stubbed.collision, { found: 1, total: 2, returned: [{ line: 11, isMethod: true }] });
      process.env.FACTORY_CTAGS_BIN = fake('ctags-empty');
      assert.deepEqual(measure()['universal-ctags'].kinds.collision, { found: 0, total: 2, returned: [] });
    });
  } finally {
    if (saved === undefined) delete process.env.FACTORY_CTAGS_BIN;
    else process.env.FACTORY_CTAGS_BIN = saved;
  }
}

if (process.argv[1] && Object.hasOwn(STAND_INS, basename(process.argv[1]))) {
  STAND_INS[basename(process.argv[1])]();
} else if (process.argv[1] && realpathSync(process.argv[1]) === SELF) {
  const args = process.argv.slice(2);
  if (args.length === 0) console.log(JSON.stringify(measure(), null, 2));
  else if (args.length === 1 && args[0] === '--self-test') { selfTest(); console.log('symbol-recall self-test passed'); }
  else { console.error('Usage: node docs/tools/symbol-recall.mjs [--self-test]'); process.exitCode = 1; }
}
