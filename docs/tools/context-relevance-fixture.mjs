#!/usr/bin/env node
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { indexRepo, contextHint, focusPlan } from '../../src/graph.mjs';
import { livePaths, searchFiles, neighbors } from '../../src/context.mjs';
import { initializeProjection, expandProjection } from '../../src/projection.mjs';

const STRATEGIES = ['minimal', 'graph', 'focused', 'tools', 'projected'];

const FIXTURE_FILES = {
  'src/local/add.mjs': "import { twice } from './util.mjs';\nexport function add(a, b) { return twice(a) + b; }\n",
  'src/local/util.mjs': 'export function twice(n) { return n * 2; }\n',
  'src/local/decoy.mjs': 'export function addNoise() { return 0; }\n',
  'src/checkout/pay.mjs': "import { taxRate } from '../../lib/tax.mjs';\nexport function pay(amount) { return amount + amount * taxRate(); }\n",
  'lib/tax.mjs': 'export function taxRate() { return 0.1; }\n',
  'noise/notes.txt': 'unrelated notes\n'
};

// Frozen before measurement. File relevance is not solver correctness.
const TASKS = {
  local: {
    id: 'local',
    prompt: 'Fix add helper in src/local/add.mjs',
    query: 'twice',
    relevant: ['src/local/add.mjs', 'src/local/util.mjs']
  },
  nonlocal: {
    id: 'nonlocal',
    prompt: 'Fix checkout payment rounding',
    query: 'tax',
    relevant: ['src/checkout/pay.mjs', 'lib/tax.mjs']
  }
};

let lastCreated = [];

function fail(code) {
  const err = new Error(code);
  err.code = code;
  throw err;
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  lastCreated.push(dir);
  return dir;
}

function listFiles(root, sub = '') {
  const dir = join(root, sub);
  return readdirSync(dir).flatMap(name => {
    if (name === '.git') return [];
    const rel = sub ? `${sub}/${name}` : name;
    const full = join(root, rel);
    return statSync(full).isDirectory() ? listFiles(root, rel) : [rel];
  }).sort();
}

function writeFixture(root) {
  for (const [path, text] of Object.entries(FIXTURE_FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'user.name', 'fixture']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'fixture']);
}

function bytesOf(graph, paths) {
  const sizes = new Map(graph.nodes.map(n => [n.path, n.bytes]));
  return paths.reduce((sum, path) => sum + (sizes.get(path) || 0), 0);
}

function metrics(relevant, selected, graph, expansions) {
  const selectedSet = new Set(selected);
  const hit = relevant.filter(path => selectedSet.has(path));
  return {
    initial_materialization: selected.length,
    relevant_file_recall: relevant.length ? hit.length / relevant.length : null,
    irrelevant_file_count: selected.filter(path => !relevant.includes(path)).length,
    expansion_needed: expansions,
    bytes: bytesOf(graph, selected)
  };
}

function expandUntilCovered(graph, selected, relevant) {
  const have = new Set(selected);
  let expansions = 0;
  const missing = () => relevant.filter(path => !have.has(path));
  while (missing().length) {
    const before = have.size;
    for (const path of [...have]) {
      for (const edge of neighbors(graph, path, { depth: 1 }).matches) have.add(edge.path);
    }
    if (have.size === before) break;
    expansions += 1;
  }
  return { selected: [...have].sort(), expansions, covered: missing().length === 0 };
}

function runStrategy(repo, graph, task, strategy) {
  const started = performance.now();
  const all = livePaths(repo);
  let selected = [];
  if (strategy === 'minimal') {
    selected = all;
  } else if (strategy === 'graph') {
    selected = contextHint(graph, task.prompt, 12);
  } else if (strategy === 'focused') {
    selected = focusPlan(graph, task.prompt, { maxFiles: 8, maxSeeds: 3 }).files.map(f => f.path);
  } else if (strategy === 'tools') {
    const hits = searchFiles(repo, all, task.query, { limit: 12 });
    selected = [...new Set(hits.matches.map(m => m.path))];
  } else if (strategy === 'projected') {
    const view = tempDir('factory-rel-view-');
    const runRoot = tempDir('factory-rel-run-');
    try {
      const seeds = focusPlan(graph, task.prompt, { maxFiles: 8, maxSeeds: 3 }).files.map(f => f.path);
      initializeProjection({ repo, view, runRoot }, seeds);
      selected = listFiles(view);
    } finally {
      rmSync(view, { recursive: true, force: true });
      rmSync(runRoot, { recursive: true, force: true });
    }
  } else {
    fail('invalid_strategy');
  }
  const expanded = expandUntilCovered(graph, selected, task.relevant);
  const initial = metrics(task.relevant, selected, graph, expanded.expansions);
  const wall = performance.now() - started;
  return {
    strategy,
    task: task.id,
    selected,
    ...initial,
    expansion_covered: expanded.covered,
    wall_time_ms: Number.isFinite(wall) ? wall : null
  };
}

export function runFixture({ tasks = ['local', 'nonlocal'], strategies = STRATEGIES } = {}) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.some(id => !TASKS[id])) fail('invalid_task');
  if (!Array.isArray(strategies) || !strategies.length || strategies.some(s => !STRATEGIES.includes(s))) fail('invalid_strategy');
  lastCreated = [];
  const root = tempDir('factory-rel-');
  try {
    writeFixture(root);
    const graph = indexRepo(root);
    const results = [];
    for (const taskId of tasks) {
      for (const strategy of strategies) {
        results.push(runStrategy(root, graph, TASKS[taskId], strategy));
      }
    }
    return {
      tool: 'context-relevance-fixture',
      research_only: true,
      promotion_oracle: false,
      model_calls: 0,
      tasks: tasks.map(id => ({ id, relevant: TASKS[id].relevant, prompt: TASKS[id].prompt, query: TASKS[id].query })),
      results,
      limitations: [
        'File relevance is not verified solver correctness.',
        'No model calls, token, quota, or code-quality claims.',
        'Wall time is measured locally and is not a quality claim.'
      ]
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function countsOf(report) {
  return report.results.map(row => ({
    strategy: row.strategy,
    task: row.task,
    initial_materialization: row.initial_materialization,
    relevant_file_recall: row.relevant_file_recall,
    irrelevant_file_count: row.irrelevant_file_count,
    expansion_needed: row.expansion_needed,
    bytes: row.bytes,
    expansion_covered: row.expansion_covered
  }));
}

function selfTest() {
  assert.throws(() => runFixture({ tasks: ['missing'] }), /invalid_task/);
  assert.throws(() => runFixture({ strategies: ['nope'] }), /invalid_strategy/);

  const first = runFixture();
  const second = runFixture();
  assert.deepEqual(countsOf(first), countsOf(second));

  const localMinimal = first.results.find(r => r.task === 'local' && r.strategy === 'minimal');
  const localFocused = first.results.find(r => r.task === 'local' && r.strategy === 'focused');
  const localGraph = first.results.find(r => r.task === 'local' && r.strategy === 'graph');
  const localTools = first.results.find(r => r.task === 'local' && r.strategy === 'tools');
  const nonlocalMinimal = first.results.find(r => r.task === 'nonlocal' && r.strategy === 'minimal');
  const nonlocalGraph = first.results.find(r => r.task === 'nonlocal' && r.strategy === 'graph');
  const nonlocalTools = first.results.find(r => r.task === 'nonlocal' && r.strategy === 'tools');
  assert.equal(localMinimal.relevant_file_recall, 1);
  assert.ok(localFocused.relevant_file_recall > 0);
  assert.equal(nonlocalMinimal.relevant_file_recall, 1);
  assert.equal(nonlocalGraph.relevant_file_recall, 0.5);
  assert.equal(nonlocalGraph.expansion_needed, 1);
  assert.equal(nonlocalMinimal.expansion_needed, 0);
  assert.ok(localTools.selected.length > 0);
  assert.ok(nonlocalTools.selected.length > 0);
  if (localTools.relevant_file_recall !== 1 || localGraph.relevant_file_recall !== 1) assert.notDeepEqual(localTools.selected, localGraph.selected);
  assert.notDeepEqual(nonlocalTools.selected, nonlocalGraph.selected);
  assert.equal(nonlocalTools.relevant_file_recall, 1);
  assert.ok(first.results.some(r => r.relevant_file_recall < 1), 'expected at least one incomplete initial coverage');

  const created = [...lastCreated];
  assert.ok(created.length >= 1);
  runFixture({ tasks: ['nonlocal'], strategies: ['projected'] });
  assert.ok(lastCreated.some(path => path.includes('factory-rel-view-') || path.includes('factory-rel-run-')));
  for (const path of [...created, ...lastCreated]) {
    assert.equal(existsSync(path), false);
  }

  console.log('context-relevance-fixture self-test: 14 checks passed');
}

function main() {
  const { values } = parseArgs({
    options: {
      'self-test': { type: 'boolean' },
      task: { type: 'string' },
      strategy: { type: 'string' }
    }
  });
  if (values['self-test']) return selfTest();
  try {
    const report = runFixture({
      tasks: values.task ? [values.task] : ['local', 'nonlocal'],
      strategies: values.strategy ? [values.strategy] : STRATEGIES
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err.code || 'fixture_failed');
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] && process.argv[1].endsWith('context-relevance-fixture.mjs');
if (invoked) main();
