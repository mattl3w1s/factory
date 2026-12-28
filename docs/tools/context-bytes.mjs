#!/usr/bin/env node
// Response bytes per context operation, as records and as emitted, on a fixed embedded fixture. No model calls.
// Usage: node docs/tools/context-bytes.mjs [--self-test]
// Bytes are not tokens; agent behavior, task success and cost are not measured.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compactResult, emitContext, expandResult, initializeContext, invokeContext } from '../../src/context.mjs';
import { indexRepo } from '../../src/graph.mjs';
import { Store } from '../../src/store.mjs';
import { fileURLToPath } from 'node:url';

const service = `import { charge } from './gateway.mjs';
import { log } from './log.mjs';

export class PaymentService {
  constructor(store) {
    this.store = store;
  }
  async payment(order) {
    const previous = this.store.get(order.id);
    if (previous) return previous;
    const receipt = await charge(order.total, order.id);
    this.store.set(order.id, receipt);
    log('payment accepted', order.id);
    return receipt;
  }
}
`;
const FILES = {
  'src/service.mjs': service,
  'src/gateway.mjs': "export async function charge(total, key) {\n  return { total, key, status: 'payment' };\n}\nexport function refund(receipt) {\n  return { ...receipt, status: 'refunded' };\n}\n",
  'src/log.mjs': "export function log(message, id) {\n  console.log(`${message} ${id}`);\n}\n",
  'src/long.mjs': `export const banner = '${'payment '.repeat(200)}';\n`,
  'tests/service.test.mjs': "import { PaymentService } from '../src/service.mjs';\n// payment retries reuse the receipt\n",
  'tests/gateway.test.mjs': "import { charge } from '../src/gateway.mjs';\n// payment gateway\n",
};
const LOG_ID = '00000000-0000-0000-0000-000000000000';
const size = value => Buffer.byteLength(JSON.stringify(value));

const root = mkdtempSync(join(tmpdir(), 'context-bytes-'));
try {
  const repo = join(root, 'repo'), runRoot = join(root, 'run'), dataRoot = join(root, 'data');
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'add', '.']);
  mkdirSync(runRoot, { recursive: true });
  const session = initializeContext({ repo, runRoot, dataRoot, id: 'fixture', sourceRepo: repo, base: '0'.repeat(40), graph: indexRepo(repo) });
  writeFileSync(join(runRoot, `feedback-${LOG_ID}.json`), JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ stream: 'stdout', line: `not ok ${i + 1} - payment` }))));

  const rows = [];
  const measure = (operation, action, args = {}) => {
    const result = invokeContext(session, action, args);
    const emitted = compactResult(action, result);
    // Every field and value of the result must be recoverable from what is emitted.
    assert.deepEqual(expandResult(JSON.parse(JSON.stringify(emitted))), JSON.parse(JSON.stringify(result)), operation);
    const before = size(result), after = size(emitted);
    assert.ok(after <= before, operation);
    rows.push({ operation, before, after, savedPercent: Math.round((1 - after / before) * 1000) / 10 });
    return result;
  };
  measure('focus', 'focus');
  measure('files', 'files');
  measure('search', 'search', { query: 'payment' });
  measure('search (truncated)', 'search', { query: 'payment', limit: 3 });
  measure('refs', 'refs', { query: 'receipt' });
  measure('symbols', 'symbols', { backend: 'regex' });
  measure('symbol', 'symbol', { query: 'PaymentService', backend: 'regex' });
  measure('outline', 'outline', { path: 'src/service.mjs', backend: 'regex' });
  measure('read', 'read', { path: 'src/service.mjs' });
  measure('read (column)', 'read', { path: 'src/long.mjs', column: 900 });
  measure('tests', 'tests', { path: 'src/gateway.mjs', depth: 2 });
  measure('neighbors', 'neighbors', { path: 'src/service.mjs', depth: 2 });
  const first = measure('remember', 'remember', { path: 'src/service.mjs', statement: 'Payment retries reuse the stored receipt', kind: 'invariant' });
  const second = invokeContext(session, 'remember', { path: 'src/gateway.mjs', statement: 'Charge takes an idempotency key' });
  measure('link', 'link', { from: first.id, relation: 'supports', to: second.id });
  measure('links', 'links', { query: first.id });
  measure('evidence', 'evidence');
  measure('check-log', 'check-log', { query: LOG_ID });
  measure('expand', 'expand', { path: 'src' });

  // The CLI prints the emitted text, and accounting keeps it apart from resultBytes.
  const events = () => { const store = new Store(dataRoot); try { return store.events('fixture', 0).map(e => e.payload); } finally { store.close(); } };
  const args = { query: 'payment' };
  const seen = events().length;
  const plain = invokeContext(session, 'search', args);
  const text = emitContext(session, 'search', args);
  const cli = fileURLToPath(new URL('../../src/context-cli.mjs', import.meta.url));
  const printed = execFileSync(process.execPath, [cli, 'search', 'payment'], { encoding: 'utf8', env: { ...process.env, FACTORY_CONTEXT_SESSION: session }, stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(printed, text + '\n');
  assert.throws(() => emitContext(session, 'search', {}));
  const [direct, emitted, viaCli, failed] = events().slice(seen);
  assert.equal(Object.hasOwn(direct, 'emittedBytes'), false);
  assert.equal(emitted.resultBytes, size(plain));
  assert.equal(emitted.emittedBytes, Buffer.byteLength(text));
  assert.equal(viaCli.emittedBytes, emitted.emittedBytes);
  assert.equal(Object.hasOwn(failed, 'emittedBytes'), false);

  if (process.argv.includes('--self-test')) {
    for (const row of rows) if (row.operation === 'read' || row.operation === 'search') assert.ok(row.savedPercent >= 25, JSON.stringify(row));
    console.log('context-bytes self-test passed');
  } else {
    console.table(rows);
    console.log('check: not measured (needs configured checks; its output is not encoded). Bytes, not tokens.');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
