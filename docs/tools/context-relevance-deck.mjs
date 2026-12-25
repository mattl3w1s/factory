#!/usr/bin/env node
// Research-only, no-model context-retrieval deck. Not a promotion oracle and not used by the runtime.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import * as currentGraph from '../../src/graph.mjs';
import { livePaths, neighbors } from '../../src/context.mjs';

// --- Frozen declarations: written and committed before any measurement. ---
// Fixture values are [relative imports, declared symbol].
const FIXTURE_SPEC = {
  'src/ingest/parseManifest.mjs': [['./schemaRules.mjs'], 'parseManifest'],
  'src/ingest/schemaRules.mjs': [[], 'schemaRules'],
  'src/ingest/manifestArchive.mjs': [[], 'manifestArchive'],
  'src/billing/invoice.mjs': [['../shared/money.mjs'], 'invoiceTotal'],
  'src/shared/money.mjs': [['./precision.mjs'], 'addMoney'],
  'src/shared/precision.mjs': [[], 'roundHalfEven'],
  'src/shipping/quote.mjs': [['../pricing/rates.mjs'], 'quote'],
  'src/pricing/rates.mjs': [['../../config/regions.mjs'], 'rates'],
  'config/regions.mjs': [[], 'regions'],
  'src/data/handler.mjs': [[], 'handle'],
  'src/data/dataStore.mjs': [[], 'dataStore'],
  'src/export/csvWriter.mjs': [['./columnLayout.mjs'], 'writeCsv'],
  'src/export/columnLayout.mjs': [[], 'columnLayout'],
  'src/auth/sessionTokenExpiry.ts': [['../time/clock'], 'isExpired'],
  'src/time/clock.ts': [[], 'now'],
  'src/auth/sessionList.ts': [[], 'sessionList'],
  'src/io/XMLParser.mjs': [['./prefixTable.mjs'], 'parse'],
  'src/io/prefixTable.mjs': [[], 'prefixes'],
  'src/io/streamReader.mjs': [[], 'readStream'],
  'src/net/rate_limiter.mjs': [['./slidingWindow.mjs'], 'allow'],
  'src/net/slidingWindow.mjs': [[], 'slide'],
  'src/ui/windowResize.mjs': [[], 'resize'],
  'src/cache/evictionPolicy.mjs': [['./lruList.mjs'], 'evict'],
  'src/cache/lruList.mjs': [[], 'lruList'],
  'src/images/cacheBuster.mjs': [[], 'bust'],
  'scripts/warm-cache.mjs': [[], 'warm'],
  'docs/eviction-notes.md': [[], 'notes'],
  'src/config/loader.mjs': [[], 'loadConfig'],
  'src/plugins/loader.mjs': [[], 'loadPlugin'],
  'src/notify/mailer.mjs': [['./dedupe.mjs'], 'send'],
  'src/notify/dedupe.mjs': [[], 'dedupe'],
  'src/misc/common.mjs': [[], 'common'],
};

// relevant: [] marks a negative case where the correct lexical selection is empty.
const CASES = [
  { id: 'exact-path', category: 'exact-named-path',
    prompt: 'Tighten the required-field check in src/ingest/parseManifest.mjs',
    relevant: ['src/ingest/parseManifest.mjs', 'src/ingest/schemaRules.mjs'] },
  { id: 'invoice-chain', category: 'nonlocal-import-chain',
    prompt: 'Invoice totals drift by one cent on large orders',
    relevant: ['src/billing/invoice.mjs', 'src/shared/money.mjs', 'src/shared/precision.mjs'] },
  { id: 'quote-chain', category: 'nonlocal-import-chain',
    prompt: 'The shipping quote ignores the island surcharge',
    relevant: ['src/shipping/quote.mjs', 'src/pricing/rates.mjs', 'config/regions.mjs'] },
  { id: 'generic-terms', category: 'misleading-generic-terms',
    prompt: 'The data handler should keep every column when writing csv exports',
    relevant: ['src/export/csvWriter.mjs', 'src/export/columnLayout.mjs'] },
  { id: 'compound-camel', category: 'compound-path',
    prompt: 'Session token expiry is off by one second',
    relevant: ['src/auth/sessionTokenExpiry.ts', 'src/time/clock.ts'] },
  { id: 'acronym', category: 'acronym-path',
    prompt: 'The xml parser drops namespace prefixes',
    relevant: ['src/io/XMLParser.mjs', 'src/io/prefixTable.mjs'] },
  { id: 'compound-snake', category: 'compound-path',
    prompt: 'The rate limiter window resets too early',
    relevant: ['src/net/rate_limiter.mjs', 'src/net/slidingWindow.mjs'] },
  { id: 'decoys', category: 'unrelated-file-decoys',
    prompt: 'Cache eviction removes the newest entry first',
    relevant: ['src/cache/evictionPolicy.mjs', 'src/cache/lruList.mjs'] },
  { id: 'ambiguous-loader', category: 'ambiguous',
    prompt: 'The loader silently ignores overrides',
    relevant: ['src/config/loader.mjs', 'src/plugins/loader.mjs'] },
  { id: 'vocabulary-gap', category: 'no-hit-with-relevant-files',
    prompt: 'Customers get every email twice',
    relevant: ['src/notify/mailer.mjs', 'src/notify/dedupe.mjs'] },
  { id: 'negative-startup', category: 'negative-no-hit',
    prompt: 'Make startup feel quicker',
    relevant: [] },
  { id: 'negative-vague', category: 'negative-ambiguous',
    prompt: 'Please tidy things up a little',
    relevant: [] },
];
// --- End of frozen declarations. ---

const DECK_SHA256 = 'b7fedc9d278e90a2c5110ab8f0de4d0b1e6254f32080c228a5afba9c286c9285';
const PINNED_REVISION = '384bcffd781f05f7265a5d63a557cdc2a6eae317'; // pre-F-120
const CAPS = { graphMaxPaths: 12, focusedMaxFiles: 8, focusedMaxSeeds: 3, expansionDepth: 1 };
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function fail(code, detail = '') {
  throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code });
}

// GIT_NO_LAZY_FETCH keeps a partial clone from reaching the network for a missing object.
function git(repo, args, env = {}) {
  return execFileSync('git', ['-C', repo, ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024
  });
}

async function pinnedGraph(revision) {
  let source;
  try {
    source = git(ROOT, ['cat-file', 'blob', `${revision}:src/graph.mjs`]);
  } catch {
    fail('pinned_revision_absent', `${revision}:src/graph.mjs is not in the local Git object store`);
  }
  const blob = createHash('sha1').update(`blob ${source.length}\0`).update(source).digest('hex');
  const module = await import(`data:text/javascript;base64,${source.toString('base64')}`);
  return { module, provenance: { revision, graph_blob: blob } };
}

function currentProvenance() {
  const head = git(ROOT, ['rev-parse', 'HEAD']).toString().trim();
  const blob = git(ROOT, ['hash-object', 'src/graph.mjs']).toString().trim();
  const committed = git(ROOT, ['rev-parse', 'HEAD:src/graph.mjs']).toString().trim();
  return { revision: head, graph_blob: blob, graph_matches_head: blob === committed };
}

function writeFixture(root) {
  for (const [path, [imports, name]] of Object.entries(FIXTURE_SPEC)) {
    const text = path.endsWith('.md')
      ? `${name}\n`
      : `${imports.map((from, i) => `import * as dep${i} from '${from}';\n`).join('')}export function ${name}() {}\n`;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const isolated = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  git(root, ['init', '-q', '-b', 'main'], isolated);
  git(root, ['add', '-f', '--', ...Object.keys(FIXTURE_SPEC)], isolated);
}

const ratio = (part, whole) => (whole ? part / whole : null);

export function score(relevant, selected) {
  const wanted = new Set(relevant);
  const hits = selected.filter(path => wanted.has(path)).length;
  return {
    recall: ratio(hits, relevant.length),
    precision: ratio(hits, selected.length),
    irrelevant_count: selected.length - hits
  };
}

export function mean(values) {
  const defined = values.filter(v => v !== null);
  return { value: ratio(defined.reduce((a, b) => a + b, 0), defined.length), cases: defined.length };
}

// Relevance-aware stopping: a best-case count of one-hop rounds, not a model of agent behavior.
export function expansion(graph, selected, relevant) {
  if (!relevant.length) {
    return { covered: null, rounds: null, paths: null, neighbor_truncated: false };
  }
  const have = new Set(selected);
  let rounds = 0, truncated = false;
  while (relevant.some(path => !have.has(path))) {
    const before = have.size;
    for (const path of [...have]) {
      const found = neighbors(graph, path, { depth: CAPS.expansionDepth });
      truncated ||= found.truncated;
      for (const edge of found.matches) have.add(edge.path);
    }
    if (have.size === before) return { covered: false, rounds: null, paths: null, neighbor_truncated: truncated };
    rounds += 1;
  }
  return { covered: true, rounds, paths: [...have].sort(), neighbor_truncated: truncated };
}

function measure(graph, sizes, testCase, selected) {
  const bytes = paths => paths.reduce((sum, path) => {
    if (!sizes.has(path)) fail('unknown_selected_path', path);
    return sum + sizes.get(path);
  }, 0);
  const expanded = expansion(graph, selected, testCase.relevant);
  return {
    case: testCase.id,
    ...score(testCase.relevant, selected),
    materialized_count: selected.length,
    materialized_bytes: bytes(selected),
    materialized_paths: selected,
    expansion_covered: expanded.covered,
    expansion_rounds: expanded.rounds,
    expanded_count: expanded.paths ? expanded.paths.length : null,
    expanded_bytes: expanded.paths ? bytes(expanded.paths) : null,
    neighbor_truncated: expanded.neighbor_truncated
  };
}

function aggregate(rows) {
  const negatives = rows.filter(r => r.recall === null);
  const sum = (list, key) => list.reduce((total, r) => total + r[key], 0);
  return {
    cases: rows.length,
    macro_recall: mean(rows.map(r => r.recall)),
    macro_precision: mean(rows.map(r => r.precision)),
    irrelevant_total: sum(rows, 'irrelevant_count'),
    materialized_count_total: sum(rows, 'materialized_count'),
    materialized_bytes_total: sum(rows, 'materialized_bytes'),
    zero_recall_cases: rows.filter(r => r.recall === 0).map(r => r.case),
    uncoverable_cases: rows.filter(r => r.expansion_covered === false).map(r => r.case),
    negative_cases: {
      total: negatives.length,
      empty_selection: negatives.filter(r => !r.materialized_count).length,
      irrelevant_total: sum(negatives, 'irrelevant_count')
    }
  };
}

export function deckDigest() {
  return createHash('sha256').update(JSON.stringify([FIXTURE_SPEC, CASES])).digest('hex');
}

export async function runDeck({ caseIds, pinnedRevision = PINNED_REVISION, onRoot } = {}) {
  if (deckDigest() !== DECK_SHA256) fail('deck_drift');
  const cases = caseIds ? CASES.filter(c => caseIds.includes(c.id)) : CASES;
  if (!cases.length || (caseIds && cases.length !== caseIds.length)) fail('invalid_case');
  const pinned = await pinnedGraph(pinnedRevision);
  const revisions = {
    pinned: pinned.provenance,
    current: currentProvenance()
  };
  const modules = { pinned: pinned.module, current: currentGraph };
  const root = mkdtempSync(join(tmpdir(), 'factory-deck-'));
  try {
    onRoot?.(root);
    writeFixture(root);
    const graphs = { pinned: modules.pinned.indexRepo(root), current: modules.current.indexRepo(root) };
    const tracked = livePaths(root);
    const expected = Object.keys(FIXTURE_SPEC).length;
    if (tracked.length !== expected || Object.values(graphs).some(g => g.nodes.length !== expected)) {
      fail('fixture_index_mismatch');
    }
    const variants = [{ id: 'unrestricted', graph: graphs.current, select: () => tracked }];
    for (const revision of ['pinned', 'current']) {
      const graph = graphs[revision], module = modules[revision];
      variants.push({
        id: `graph@${revision}`, graph,
        select: prompt => module.contextHint(graph, prompt, CAPS.graphMaxPaths)
      }, {
        id: `focused@${revision}`, graph,
        select: prompt => module.focusPlan(graph, prompt, {
          maxFiles: CAPS.focusedMaxFiles, maxSeeds: CAPS.focusedMaxSeeds
        }).files.map(f => f.path)
      });
    }
    const results = variants.map(({ id, graph, select }) => {
      const sizes = new Map(graph.nodes.map(n => [n.path, n.bytes]));
      const rows = cases.map(c => measure(graph, sizes, c, select(c.prompt)));
      return { variant: id, aggregate: aggregate(rows), cases: rows };
    });
    return {
      tool: 'context-relevance-deck',
      research_only: true,
      promotion_oracle: false,
      model_calls: 0,
      deck_sha256: DECK_SHA256,
      revisions,
      caps: CAPS,
      fixture_files: expected,
      declarations: cases,
      results,
      limitations: [
        'Synthetic hand-written cases; no statistical generalization.',
        'The case author had read both graph implementations; cases are not blind.',
        'File relevance is a declaration, not solver accuracy.',
        'No token, quota, cost or latency claims; bytes are tiny fixture file sizes.',
        'Expansion counts assume a stop-when-covered oracle that no agent has.'
      ]
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function selfTest() {
  let checks = 0;
  const check = (actual, expected) => { assert.deepStrictEqual(actual, expected); checks += 1; };
  const rejects = async (promise, code) => { await assert.rejects(promise, { code }); checks += 1; };

  // Scoring: missing, relevant, irrelevant, no-hit and negative.
  check(score(['a', 'b'], ['a']), { recall: 0.5, precision: 1, irrelevant_count: 0 });
  check(score(['a'], ['a', 'z']), { recall: 1, precision: 0.5, irrelevant_count: 1 });
  check(score(['a'], []), { recall: 0, precision: null, irrelevant_count: 0 });
  check(score([], []), { recall: null, precision: null, irrelevant_count: 0 });
  check(score([], ['z']), { recall: null, precision: 0, irrelevant_count: 1 });
  check(mean([1, null, 0]), { value: 0.5, cases: 2 });
  check(mean([null]), { value: null, cases: 0 });

  const chain = { nodes: [{ path: 'a' }, { path: 'b' }, { path: 'c' }, { path: 'd' }],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }] };
  check(expansion(chain, ['a'], ['c']).rounds, 2);
  check(expansion(chain, ['a'], ['d']).covered, false);
  check(expansion(chain, ['a'], ['d']).rounds, null);
  check(expansion(chain, [], ['a']).covered, false);
  check(expansion(chain, ['a'], []).covered, null);

  // Frozen deck shape.
  check(deckDigest(), DECK_SHA256);
  check(CASES.length >= 8, true);
  check(new Set(CASES.map(c => c.id)).size, CASES.length);
  check(CASES.flatMap(c => c.relevant).filter(p => !FIXTURE_SPEC[p]), []);

  const roots = [];
  const onRoot = root => roots.push(root);
  const first = await runDeck({ onRoot });
  check(await runDeck({ onRoot }), first);
  check(first.results.map(r => r.variant),
    ['unrestricted', 'graph@pinned', 'focused@pinned', 'graph@current', 'focused@current']);
  check(first.results[0].aggregate.macro_recall, { value: 1, cases: 10 });
  check(first.results[0].aggregate.negative_cases.empty_selection, 0);
  check(first.revisions.pinned.revision, PINNED_REVISION);
  check(first.revisions.pinned.graph_blob,
    git(ROOT, ['rev-parse', `${PINNED_REVISION}:src/graph.mjs`]).toString().trim());
  for (const { variant, cases } of first.results.slice(1)) {
    const cap = variant.startsWith('graph@') ? CAPS.graphMaxPaths : CAPS.focusedMaxFiles;
    check(cases.every(r => r.materialized_count <= cap), true);
    check(cases.find(r => r.case === 'negative-startup').materialized_count, 0);
    check(cases.find(r => r.case === 'vocabulary-gap').recall, 0);
  }

  // Failures are explicit and the temporary checkout is always removed.
  await rejects(runDeck({ caseIds: ['nope'] }), 'invalid_case');
  await rejects(runDeck({ pinnedRevision: '0'.repeat(40), onRoot }), 'pinned_revision_absent');
  let failedRoot;
  await assert.rejects(runDeck({ onRoot: root => { failedRoot = root; throw new Error('injected'); } }), /injected/);
  checks += 1;
  check(roots.length, 2);
  check([...roots, failedRoot].filter(existsSync), []);

  console.log(`context-relevance-deck self-test: ${checks} checks passed`);
}

async function main() {
  try {
    const { values } = parseArgs({
      options: { 'self-test': { type: 'boolean' }, summary: { type: 'boolean' }, case: { type: 'string' } }
    });
    if (values['self-test']) return await selfTest();
    const report = await runDeck({ caseIds: values.case ? [values.case] : undefined });
    if (values.summary) {
      delete report.declarations;
      report.results = report.results.map(({ variant, aggregate: totals }) => ({ variant, ...totals }));
    }
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err.code === 'ERR_ASSERTION' ? err.message : err.code || 'deck_failed');
    process.exitCode = 1;
  }
}

// Compare real paths so a symlinked invocation still runs. An argv[1] that names no file is not this module.
function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) await main();
