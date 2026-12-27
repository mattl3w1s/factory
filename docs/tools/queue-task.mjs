#!/usr/bin/env node
// Print one task from one pinned queue commit, so workers need not read the
// whole queue. Usage: node docs/tools/queue-task.mjs --id F-000 [--history] [--ref REV]
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { archivePath, restore } from './queue-archive.mjs';

function git(...args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw Error('Git operation failed: ' + args[0]);
  return r.stdout;
}

try {
  const { values } = parseArgs({ options: { id: { type: 'string' }, ref: { type: 'string' }, history: { type: 'boolean' } } });
  archivePath(values.id);
  if (!values.ref) git('fetch', '--quiet', 'origin', 'main');
  const sha = git('rev-parse', '--verify', (values.ref || 'origin/main') + '^{commit}').trim();
  const queue = JSON.parse(git('show', sha + ':coordination/queue.json'));
  const found = queue.tasks.filter(t => t.id === values.id);
  if (found.length !== 1) throw Error('Task id is missing or duplicated');
  const full = found[0].archived ? restore(found[0], git('show', sha + ':' + archivePath(values.id))) : found[0];
  const { history, attempts = [], reviews = [], ...task } = full;
  const dependencies = (task.depends_on ?? []).map(id => ({ id, status: queue.tasks.find(t => t.id === id)?.status ?? null }));
  console.log(JSON.stringify({ queue_sha: sha, task, latest_attempt: attempts.at(-1) ?? null,
    latest_review: reviews.at(-1) ?? null, dependencies, ...(values.history ? { history } : {}) }, null, 2));
} catch (e) { console.error(e.message); process.exitCode = 1; }
