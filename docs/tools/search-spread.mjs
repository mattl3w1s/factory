#!/usr/bin/env node
// Compare search file coverage with first-hits-in-path-order on a small embedded fixture. No model calls.
// Usage: node docs/tools/search-spread.mjs [--self-test]
// Bytes are JSON length of the hits and accounting, not tokens; agent behavior and cost are not measured.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { searchFiles } from '../../src/context.mjs';

const lines = (n, text) => Array.from({ length: n }, (_, i) => `${text} ${i}`).join('\n');
const FILES = {
  'README.md': lines(3, 'token queue'),
  'archive/a.json': lines(40, 'token queue'),
  'archive/b.json': lines(40, 'token'),
  'docs/guide.md': lines(12, 'token render'),
  'lib/auth.mjs': lines(4, 'token'),
  'ui/view.mjs': lines(5, 'token render'),
  ...Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`archive/n${String(i).padStart(2, '0')}.json`, 'queue'])),
};
const QUERIES = ['token', 'queue', 'render', 'absent'];
const LIMITS = [1, 5, 30];
const filesIn = matches => new Set(matches.map(m => m.path)).size;

const repo = mkdtempSync(join(tmpdir(), 'search-spread-'));
try {
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const paths = Object.keys(FILES).sort();
  const rows = [];
  for (const query of QUERIES) {
    // Unbounded here because the limit exceeds every fixture hit count.
    const all = searchFiles(repo, paths, query, { limit: 1000 });
    assert.equal(all.truncated, false);
    for (const limit of LIMITS) {
      const before = all.matches.slice(0, limit);
      const after = searchFiles(repo, paths, query, { limit });
      assert.equal(after.matches.length, before.length);
      assert.ok(filesIn(after.matches) >= filesIn(before));
      assert.equal(filesIn(after.matches), Math.min(limit, all.matchingFiles));
      assert.equal(after.matches.length + (after.omittedHits ?? 0), all.matches.length);
      assert.deepEqual(searchFiles(repo, [...paths].reverse(), query, { limit }), after);
      rows.push({ query, limit, matchingFiles: after.matchingFiles, filesBefore: filesIn(before), filesAfter: filesIn(after.matches),
        bytesBefore: JSON.stringify(before).length, bytesAfter: JSON.stringify(after).length });
    }
  }
  const one = searchFiles(repo, ['archive/a.json'], 'token', { limit: 30 });
  assert.equal(one.matches.length, 30);
  assert.deepEqual(one.omitted, [{ path: 'archive/a.json', hits: 10 }]);
  if (process.argv.includes('--self-test')) console.log('search-spread self-test passed');
  else console.table(rows);
} finally {
  rmSync(repo, { recursive: true, force: true });
}
