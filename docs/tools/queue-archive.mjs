#!/usr/bin/env node
// Keep coordination/queue.json small: completed task bodies move to write-once
// files and leave a stub. `hydrate` rebuilds the full queue for audit/summary.
// Usage: node docs/tools/queue-archive.mjs archive | verify | hydrate OUTFILE | --self-test
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

export const KEEP = ['id', 'title', 'kind', 'priority', 'depends_on', 'status', 'requires_host'];
const ID = /^F-[0-9]+$/;
export const serialize = value => JSON.stringify(value, null, 2) + '\n';
const sha = text => createHash('sha256').update(text).digest('hex');
export const archivePath = id => {
  if (typeof id !== 'string' || !ID.test(id)) throw Error('Unsafe task id');
  return 'coordination/archive/tasks/' + id + '.json';
};
function checkIds(tasks) {
  if (new Set(tasks.map(t => t.id)).size !== tasks.length) throw Error('Duplicate task id');
}

// Resolve one stub against its archived bytes. Fails closed on any drift.
export function restore(stub, body) {
  if (sha(body) !== stub.archived?.sha256) throw Error('Archive hash mismatch: ' + stub.id);
  const task = JSON.parse(body);
  if (task.status !== 'complete') throw Error('Archived task is not complete: ' + stub.id);
  const expected = { archived: stub.archived };
  for (const key of KEEP) if (key in task) expected[key] = task[key];
  if (!isDeepStrictEqual(stub, expected)) throw Error('Stub differs from archive: ' + stub.id);
  return task;
}

export function hydrate(queue, read) {
  checkIds(queue.tasks);
  return { ...queue, tasks: queue.tasks.map(t => t.archived ? restore(t, read(archivePath(t.id))) : t) };
}

const reader = root => path => {
  if (!lstatSync(join(root, path)).isFile()) throw Error('Archive entry is not a regular file: ' + path);
  return readFileSync(join(root, path), 'utf8');
};
const load = root => JSON.parse(readFileSync(join(root, 'coordination/queue.json'), 'utf8'));

export function archive(root) {
  const queue = load(root);
  const before = serialize(hydrate(queue, reader(root)));
  mkdirSync(join(root, 'coordination/archive/tasks'), { recursive: true });
  let moved = 0;
  const tasks = queue.tasks.map(t => {
    if (t.status !== 'complete' || t.archived) return t;
    const path = join(root, archivePath(t.id)), body = serialize(t);
    if (!existsSync(path)) writeFileSync(path, body, { flag: 'wx' });
    else if (readFileSync(path, 'utf8') !== body) throw Error('A different archive already exists: ' + t.id);
    const stub = {};
    for (const key of KEEP) if (key in t) stub[key] = t[key];
    stub.archived = { sha256: sha(body) };
    moved++;
    return stub;
  });
  const next = { ...queue, tasks };
  if (serialize(hydrate(next, reader(root))) !== before) throw Error('Round trip is not byte-identical');
  writeFileSync(join(root, 'coordination/queue.json'), serialize(next));
  return moved;
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'factory-archive-'));
  try {
    mkdirSync(join(root, 'coordination'), { recursive: true });
    const original = serialize({ schema_version: 1, tasks: [
      { id: 'F-001', title: 't', status: 'complete', priority: 1, depends_on: [], history: [{ a: 1 }], extra: 'kept' },
      { id: 'F-002', title: 'u', status: 'ready', priority: 2, depends_on: ['F-001'], history: [] }
    ], decisions: [] });
    const file = join(root, 'coordination/queue.json');
    writeFileSync(file, original);
    assert.equal(archive(root), 1);
    assert.equal(archive(root), 0);
    const small = load(root);
    assert.equal(small.tasks[0].history, undefined);
    assert.equal(small.tasks[1].history.length, 0);
    assert.equal(serialize(hydrate(small, reader(root))), original);
    const drift = structuredClone(small);
    drift.tasks[0].status = 'ready';
    assert.throws(() => hydrate(drift, reader(root)), /Stub differs/);
    assert.throws(() => hydrate({ tasks: [small.tasks[0], small.tasks[0]] }, reader(root)), /Duplicate/);
    assert.throws(() => archivePath('../x'), /Unsafe/);
    const body = join(root, archivePath('F-001'));
    writeFileSync(body, readFileSync(body, 'utf8').replace('kept', 'changed'));
    assert.throws(() => hydrate(small, reader(root)), /hash mismatch/);
    writeFileSync(file, original);
    assert.throws(() => archive(root), /different archive/);
    rmSync(body);
    assert.throws(() => hydrate(small, reader(root)));
    console.log('queue-archive self-test passed');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, out] = process.argv.slice(2), root = process.cwd();
    if (command === '--self-test') selfTest();
    else if (command === 'archive') console.log('archived ' + archive(root));
    else if (command === 'verify') console.log('verified ' + hydrate(load(root), reader(root)).tasks.length + ' tasks');
    else if (command === 'hydrate' && out) writeFileSync(out, serialize(hydrate(load(root), reader(root))));
    else throw Error('Usage: queue-archive.mjs archive | verify | hydrate OUTFILE | --self-test');
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
