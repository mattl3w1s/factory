#!/usr/bin/env node
// Compare the symbol backends on a small embedded fixture. No model calls.
// Usage: node docs/tools/symbol-recall.mjs [--self-test]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
`;
// Lines are 1-based. "settle" is both a method (line 11) and a local (line 17).
const EXPECTED = {
  function: [['loadOrder', 1], ['formatTotal', 4]],
  class: [['Ledger', 7], ['Receipt', 15]],
  method: [['record', 8], ['settle', 11], ['print', 16]],
  collision: [['settle', 11], ['settle', 17]]
};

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

// The self-test runs stand-in Ctags scripts, which a noexec temp directory refuses.
// Without this check the backend would silently fall back and an assertion would fail.
function assertRunnable(file) {
  try {
    execFileSync(file, { input: '', stdio: ['pipe', 'ignore', 'ignore'] });
  } catch (error) {
    throw new Error(`self-test cannot execute scripts in the temp directory ${tmpdir()} (${error.code ?? 'exit ' + error.status}); ` +
      'set TMPDIR to a directory that allows execution (not mounted noexec)');
  }
}

export function measure() {
  return withRepo(repo => {
    // An empty query matches every declaration the backend reports.
    const run = backend => symbols(repo, [PATH], '', { limit: 1000, backend });
    const ctags = run('auto'), regex = run('regex');
    return {
      'declaration-regex': { available: true, kinds: score(regex.matches) },
      'universal-ctags': ctags.backend === 'universal-ctags'
        ? { available: true, kinds: score(ctags.matches) }
        : { available: false, kinds: null }
    };
  });
}

function selfTest() {
  const saved = process.env.FACTORY_CTAGS_BIN;
  try {
    withRepo((repo, root) => {
      const runRoot = join(root, 'run'), dataRoot = join(root, 'data');
      mkdirSync(runRoot);
      const fake = (name, body) => {
        const file = join(root, name);
        writeFileSync(file, `#!/bin/sh\ncat >/dev/null\n${body}\n`);
        chmodSync(file, 0o700);
        return file;
      };
      const tag = JSON.stringify({ _type: 'tag', name: 'settle', path: './' + PATH, line: 11, end: 13, kind: 'method' });
      const good = fake('ctags-good', `printf '%s\\n' '${tag}'`);
      assertRunnable(good);
      const broken = [join(root, 'ctags-missing'), fake('ctags-exit', 'exit 1'), fake('ctags-json', 'echo not-json')];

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
      assert.deepEqual(absent['universal-ctags'], { available: false, kinds: null });
      assert.deepEqual(absent['declaration-regex'].kinds, {
        function: { found: 2, total: 2 }, class: { found: 2, total: 2 },
        method: { found: 0, total: 3 },
        collision: { found: 1, total: 2, returned: [{ line: 17, isMethod: false }] }
      });
      process.env.FACTORY_CTAGS_BIN = good;
      const stubbed = measure()['universal-ctags'].kinds;
      assert.deepEqual(stubbed.method, { found: 1, total: 3 });
      // Same count as the regex, told apart by the returned line.
      assert.deepEqual(stubbed.collision, { found: 1, total: 2, returned: [{ line: 11, isMethod: true }] });
      process.env.FACTORY_CTAGS_BIN = fake('ctags-empty', 'exit 0');
      assert.deepEqual(measure()['universal-ctags'].kinds.collision, { found: 0, total: 2, returned: [] });
    });
  } finally {
    if (saved === undefined) delete process.env.FACTORY_CTAGS_BIN;
    else process.env.FACTORY_CTAGS_BIN = saved;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 0) console.log(JSON.stringify(measure(), null, 2));
  else if (args.length === 1 && args[0] === '--self-test') { selfTest(); console.log('symbol-recall self-test passed'); }
  else { console.error('Usage: node docs/tools/symbol-recall.mjs [--self-test]'); process.exitCode = 1; }
}
