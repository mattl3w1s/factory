#!/usr/bin/env node
// Offline, read-only run-efficiency report from a Factory data directory.
// Usage: node docs/tools/run-efficiency.mjs --data DIR [--run ID] | --self-test
// Provider events are untrusted data. Only counts and sanitized names are
// printed: never prompts, tool input or output, file paths or file contents.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const NOT_OBSERVABLE = [
  'Files read through shell commands, search tools or other non-read tools are not counted.',
  'Only events the provider emitted and Factory stored are counted; unreported internal activity is unknown.',
  'When event_stream_complete is false, turn, tool and file counts are lower bounds.',
  'Claude token counts come from the final result event; whether they include subagent calls is not verified.',
  'Cursor turns are not reported. Cursor cache-read share is null because its input token meaning is not verified.',
];
const READ_TOOL = { claude: 'Read', pi: 'read', cursor: 'readToolCall' };

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = v => Array.isArray(v) ? v : [];
const count = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const label = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v) ? v : null;
const toolName = v => label(v) ?? 'unrecognized';
function parse(text) {
  try { const v = JSON.parse(text); return isObject(v) ? v : {}; } catch { return {}; }
}

// One accumulator per run. Calls are keyed by provider call ID so that
// repeated or split events are not counted twice.
function collect(adapter, rows) {
  const calls = new Map();
  let anonymous = 0, complete = false, turns = null, turnEnds = 0;
  let unparsed = 0, assistantMessages = 0;
  const usage = [];
  const call = id => {
    const key = typeof id === 'string' && id ? id : Symbol(anonymous++);
    if (!calls.has(key)) calls.set(key, { name: 'unrecognized', path: null, failed: false });
    return calls.get(key);
  };
  for (const row of rows) {
    const e = parse(row.payload);
    if (row.kind === 'usage') { usage.push(e); continue; }
    if (typeof e.type !== 'string') { unparsed++; continue; }
    if (adapter === 'claude') {
      const content = list(e.message?.content).filter(isObject);
      if (e.type === 'assistant') for (const c of content) {
        if (c.type === 'tool_use') Object.assign(call(c.id), { name: toolName(c.name), path: c.input?.file_path });
      }
      if (e.type === 'user') for (const c of content) {
        if (c.type === 'tool_result' && c.is_error === true && calls.has(c.tool_use_id)) calls.get(c.tool_use_id).failed = true;
      }
      if (e.type === 'result') { complete = true; turns = count(e.num_turns); }
    } else if (adapter === 'pi') {
      if (e.type === 'tool_execution_start') Object.assign(call(e.toolCallId), { name: toolName(e.toolName), path: e.args?.path });
      if (e.type === 'tool_execution_end' && e.isError === true && calls.has(e.toolCallId)) calls.get(e.toolCallId).failed = true;
      if (e.type === 'message_end' && e.message?.role === 'assistant') assistantMessages++;
      if (e.type === 'turn_end') turns = ++turnEnds;
      // A retry or follow-up can continue after agent_end.
      if (e.type === 'agent_start') complete = false;
      if (e.type === 'agent_settled') complete = true;
    } else if (adapter === 'cursor') {
      if (e.type === 'tool_call' && isObject(e.tool_call)) {
        const key = Object.keys(e.tool_call)[0];
        const body = e.tool_call[key];
        const entry = call(e.call_id);
        entry.name = toolName(key === 'function' ? body?.name : key);
        entry.path = body?.args?.path ?? entry.path;
        if (isObject(body?.result) && !('success' in body.result)) entry.failed = true;
      }
      if (e.type === 'result') complete = true;
    }
  }
  return { calls: [...calls.values()], complete, turns, unparsed, assistantMessages, usage };
}

function summarize(row, rows, dataDir) {
  const spec = parse(row.spec), stored = parse(row.usage);
  const adapter = label(spec.adapter), context = label(spec.context);
  const known = Object.hasOwn(READ_TOOL, adapter ?? '');
  const seen = collect(adapter, rows);

  // Nothing observed in an incomplete or unrecognized stream is unknown, not zero.
  let toolCalls = null, filesRead = null;
  if (known && (seen.calls.length || seen.complete)) {
    const byName = new Map();
    for (const c of seen.calls) byName.set(c.name, (byName.get(c.name) ?? 0) + 1);
    toolCalls = Object.fromEntries([...byName].sort(([a], [b]) => a < b ? -1 : 1));
    const reads = seen.calls.filter(c => c.name === READ_TOOL[adapter] && !c.failed);
    // Relative paths are relative to the directory the solver started in.
    const cwd = resolve(dataDir, 'runs', String(row.id), context === 'projected' ? 'view' : 'candidate');
    const paths = new Set(reads.filter(c => typeof c.path === 'string' && c.path).map(c => resolve(cwd, c.path)));
    const unidentified = reads.some(c => typeof c.path !== 'string' || !c.path);
    if (!unidentified && (paths.size || seen.complete)) filesRead = paths.size;
  }

  const tokens = {
    input: count(stored.input), output: count(stored.output),
    cache_read: count(stored.cacheRead), cache_write: count(stored.cacheWrite),
  };
  const reported = Object.values(tokens).some(v => v !== null);
  // Pi usage is summed per message, so one unreported message makes it partial.
  const tokensComplete = reported && seen.complete && Object.values(tokens).every(v => v !== null) &&
    (adapter !== 'pi' || (seen.usage.length >= seen.assistantMessages &&
      seen.usage.every(u => ['input', 'output', 'cacheRead', 'cacheWrite'].every(k => count(u[k]) !== null))));
  const prompt = tokens.input === null || tokens.cache_read === null || tokens.cache_write === null
    ? 0 : tokens.input + tokens.cache_read + tokens.cache_write;

  return {
    id: label(row.id),
    status: label(row.status),
    adapter, context,
    event_stream_complete: known ? seen.complete : null,
    unparsed_stdout_events: known ? seen.unparsed : null,
    turns: seen.turns,
    turns_is_lower_bound: seen.turns === null ? null : !seen.complete,
    tool_calls: toolCalls,
    distinct_files_read_by_read_tool: filesRead,
    tokens,
    tokens_complete: reported ? tokensComplete : null,
    cache_read_share: prompt > 0 && (adapter === 'claude' || adapter === 'pi')
      ? Math.round(tokens.cache_read / prompt * 10000) / 10000 : null,
  };
}

export function report(dataDir, runId) {
  const file = join(dataDir, 'factory.sqlite');
  if (!existsSync(file)) throw Error('missing_store');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const runs = runId === undefined
      ? db.prepare('SELECT id,status,spec,usage FROM runs ORDER BY created,id').all()
      : db.prepare('SELECT id,status,spec,usage FROM runs WHERE id=?').all(runId);
    if (runId !== undefined && !runs.length) throw Error('unknown_run');
    const events = db.prepare("SELECT kind,payload FROM events WHERE run_id=? AND kind IN ('provider.stdout','usage') ORDER BY seq");
    return { runs: runs.map(r => summarize(r, events.iterate(r.id), dataDir)), not_observable: NOT_OBSERVABLE };
  } finally { db.close(); }
}

async function selfTest() {
  const assert = (await import('node:assert/strict')).default;
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { Store } = await import('../../src/store.mjs');
  const { usageFrom } = await import('../../src/adapters.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'factory-efficiency-'));
  try {
    const store = new Store(dir), secret = 'CANARY-do-not-print';
    const add = (adapter, events, status = 'verified', context = 'minimal') => {
      const id = store.create({ adapter, context, prompt: secret });
      store.event(id, 'prompt.submitted', { prompt: secret });
      for (const e of events) {
        store.event(id, 'provider.stdout', e);
        const u = usageFrom(adapter, e);
        if (u) store.event(id, 'usage', u);
      }
      store.status(id, status, { error: secret });
      return id;
    };
    const use = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const failed = id => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: secret }] } });

    const full = add('claude', [
      use('a', 'Read', { file_path: secret }), use('a', 'Read', { file_path: secret }),
      use('b', 'Read', { file_path: secret }), use('c', 'Read', { file_path: secret + '-missing' }), failed('c'),
      use('d', 'Bash', { command: 'cat ' + secret }),
      { type: 'result', num_turns: 5, result: secret, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 } },
    ]);
    const cut = add('claude', [use('a', 'Grep', { pattern: secret }), { text: secret }], 'failed');
    const empty = add('claude', [], 'cancelled');
    const pi = add('pi', [
      { type: 'agent_start' },
      { type: 'tool_execution_start', toolCallId: 'a', toolName: 'read', args: { path: 'x.js' } },
      { type: 'tool_execution_start', toolCallId: 'b', toolName: secret + ' <b>', args: {} },
      { type: 'message_end', message: { role: 'assistant', content: secret, usage: { input: 5, output: 6, cacheRead: 15, cacheWrite: 0 } } },
      { type: 'turn_end' },
      { type: 'message_end', message: { role: 'assistant', content: secret } },
      { type: 'turn_end' },
      { type: 'agent_settled' },
    ]);
    const cursor = add('cursor', [
      { type: 'tool_call', subtype: 'started', call_id: 'a', tool_call: { readToolCall: { args: { path: secret } } } },
      { type: 'tool_call', subtype: 'completed', call_id: 'a', tool_call: { readToolCall: { result: { success: {} } } } },
      { type: 'result', result: secret },
    ]);
    const mock = add('mock', []);
    const piCut = add('pi', [{ type: 'agent_start' }, { type: 'turn_end' }], 'failed');
    store.close();

    const before = readFileSync(join(dir, 'factory.sqlite'));
    const out = report(dir);
    assert.ok(before.equals(readFileSync(join(dir, 'factory.sqlite'))), 'store unchanged');
    assert.ok(!JSON.stringify(out).includes(secret), 'no untrusted content printed');
    const by = id => out.runs.find(r => r.id === id);
    const noTokens = { input: null, output: null, cache_read: null, cache_write: null };
    assert.equal(out.runs.length, 7);

    assert.equal(by(full).turns, 5);
    assert.equal(by(full).turns_is_lower_bound, false);
    assert.deepEqual(by(full).tool_calls, { Bash: 1, Read: 3 });
    assert.equal(by(full).distinct_files_read_by_read_tool, 1);
    assert.deepEqual(by(full).tokens, { input: 10, output: 20, cache_read: 80, cache_write: 10 });
    assert.equal(by(full).tokens_complete, true);
    assert.equal(by(full).cache_read_share, 0.8);

    // Missing result event: observed calls remain, everything else is unknown.
    assert.equal(by(cut).event_stream_complete, false);
    assert.equal(by(cut).turns, null);
    assert.equal(by(cut).turns_is_lower_bound, null);
    assert.deepEqual(by(cut).tool_calls, { Grep: 1 });
    assert.equal(by(cut).distinct_files_read_by_read_tool, null);
    assert.equal(by(cut).unparsed_stdout_events, 1);
    assert.deepEqual(by(cut).tokens, noTokens);
    assert.equal(by(cut).tokens_complete, null);
    assert.equal(by(cut).cache_read_share, null);
    assert.equal(by(empty).tool_calls, null);
    assert.equal(by(empty).distinct_files_read_by_read_tool, null);

    assert.equal(by(pi).turns, 2);
    assert.equal(by(pi).turns_is_lower_bound, false);
    assert.equal(by(piCut).turns, 1);
    assert.equal(by(piCut).turns_is_lower_bound, true);
    assert.deepEqual(by(pi).tool_calls, { read: 1, unrecognized: 1 });
    assert.equal(by(pi).distinct_files_read_by_read_tool, 1);
    assert.equal(by(pi).tokens_complete, false);
    assert.equal(by(pi).cache_read_share, 0.75);

    assert.equal(by(cursor).turns, null);
    assert.deepEqual(by(cursor).tool_calls, { readToolCall: 1 });
    assert.equal(by(cursor).distinct_files_read_by_read_tool, 1);
    assert.deepEqual(by(cursor).tokens, noTokens);

    assert.equal(by(mock).tool_calls, null);
    assert.equal(by(mock).event_stream_complete, null);
    assert.deepEqual(by(mock).tokens, noTokens);

    assert.deepEqual(report(dir, mock).runs.map(r => r.id), [mock]);
    assert.throws(() => report(dir, 'absent'), /unknown_run/);
    assert.throws(() => report(join(dir, 'absent')), /missing_store/);
    assert.ok(!existsSync(join(dir, 'absent')), 'report does not create a data directory');
    console.log('self-test passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

try {
  const { values } = parseArgs({ options: { data: { type: 'string' }, run: { type: 'string' }, 'self-test': { type: 'boolean' } } });
  if (values['self-test']) await selfTest();
  else if (!values.data) throw Error('invalid_arguments');
  else console.log(JSON.stringify(report(values.data, values.run), null, 2));
} catch (e) {
  // Fixed categories only: raw errors can carry paths or stored content.
  const category = ['invalid_arguments', 'missing_store', 'unknown_run'].includes(e.message) ? e.message
    : e.code?.startsWith?.('ERR_PARSE_ARGS') ? 'invalid_arguments' : 'report_failed';
  console.error(process.argv.includes('--self-test') ? e.stack : category);
  process.exitCode = 1;
}
