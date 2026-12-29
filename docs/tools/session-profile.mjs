#!/usr/bin/env node
// Offline, read-only profile of what fills a Claude Code session.
// Usage: node docs/tools/session-profile.mjs FILE.jsonl... | --self-test
// Session files are untrusted private data. Only counts, sizes, fixed Bash
// category names and sanitized tool and record type names are printed: never message, command or file
// contents or paths.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const NOT_MEASURED = [
  'Characters are not tokens. System prompt, tool schemas and attachments are not broken down.',
  'reread_chars_estimate is result characters times later turns in the same chain, up to a compaction. It ignores caching, trimming and pricing.',
  'Non-text results (images, tool references) and calls without a result have unknown size.',
  'Subagent transcripts in separate files are profiled only when those files are given.',
  'Bash categories are a lexical guess from one command of each call; scripts, aliases and later commands in a compound call are not inspected.',
];
const BASH_CATEGORIES = ['task_brief', 'diff', 'file_read', 'search', 'test_run', 'git_show', 'git_log', 'git_status', 'git_commit_push', 'git_other', 'other'];
const GIT_CATEGORIES = { diff: 'diff', grep: 'search', show: 'git_show', log: 'git_log', status: 'git_status', commit: 'git_commit_push', push: 'git_commit_push' };
const FIELDS = { input: 'input_tokens', output: 'output_tokens', cache_read: 'cache_read_input_tokens', cache_write: 'cache_creation_input_tokens' };

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const label = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v) ? v : 'unrecognized';
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const sum = values => values.includes(null) ? null : values.reduce((a, b) => a + b, 0);

function resultChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return null;
  return sum(content.map(b => b?.type === 'text' && typeof b.text === 'string' ? b.text.length : null));
}

// Returns only a member of BASH_CATEGORIES, never any part of the command.
// The first command that is not mere setup, printing or `git add` decides the
// whole call.
function bashCategory(command) {
  if (typeof command !== 'string') return 'other';
  const segments = [''];
  for (const [part] of command.matchAll(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|&&|\|\||[;|\n]|[\s\S]/g)) {
    if (['&&', '||', ';', '|', '\n'].includes(part)) segments.push('');
    else segments[segments.length - 1] += part;
  }
  let staged = false;
  for (const segment of segments) {
    const words = segment.trim().split(/\s+/);
    while (/^[A-Za-z_]\w*=/.test(words[0])) words.shift();
    const [path = '', ...args] = words;
    const program = path.slice(path.lastIndexOf('/') + 1);
    if (['', 'cd', 'echo', 'printf', 'pwd', 'export', 'set'].includes(program) || program.startsWith('#')) continue;
    if (program === 'git') {
      while (args[0]?.startsWith('-')) args.splice(0, ['-C', '-c'].includes(args[0]) ? 2 : 1);
      if (args[0] === 'add') { staged = true; continue; }
      return Object.hasOwn(GIT_CATEGORIES, args[0]) ? GIT_CATEGORIES[args[0]] : 'git_other';
    }
    if (program === 'node') {
      if (args.includes('--test') || args.includes('--self-test')) return 'test_run';
      return /(^|\/)coordination\/work\.mjs$/.test(args[0]) && args[1] === 'brief' ? 'task_brief' : 'other';
    }
    if (program === 'npm') return args[0] === 'test' || (args[0] === 'run' && args[1] === 'test') ? 'test_run' : 'other';
    if (program === 'diff') return 'diff';
    if (['grep', 'rg', 'find'].includes(program)) return 'search';
    // Writing through cat or editing through sed is not a read.
    if (['cat', 'head', 'tail', 'nl'].includes(program)) return /(^|[^0-9&])>|<</.test(segment) ? 'other' : 'file_read';
    if (program === 'sed') return args.includes('-n') ? 'file_read' : 'other';
    return 'other';
  }
  return staged ? 'git_other' : 'other';
}

const newChain = () => ({ messages: new Map(), calls: new Map(), turns: 0, compactions: [], noId: 0, synthetic: 0 });

function profile(text) {
  const chains = new Map(), other = {};
  let malformed = 0, anonymous = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { r = null; }
    if (!isObject(r)) { malformed++; continue; }
    const key = r.isSidechain === true ? `side:${r.agentId}` : 'main';
    const chain = () => chains.get(key) ?? chains.set(key, newChain()).get(key);
    if (r.type !== 'assistant' && r.type !== 'user') {
      const type = label(r.type);
      other[type] = (Object.hasOwn(other, type) ? other[type] : 0) + 1;
      if (r.type === 'system' && r.subtype === 'compact_boundary') chain().compactions.push(chain().turns);
      continue;
    }
    const m = isObject(r.message) ? r.message : {};
    const blocks = Array.isArray(m.content) ? m.content.filter(isObject) : [];
    const c = chain();
    const call = id => {
      const k = typeof id === 'string' && id ? id : Symbol(anonymous++);
      return c.calls.get(k) ?? c.calls.set(k, { tool: 'unrecognized', used: false, category: null, input: null, result: null, seen: false, at: 0 }).get(k);
    };
    if (r.type === 'assistant') {
      // Locally generated notices are not model calls.
      if (m.model === '<synthetic>') { c.synthetic++; continue; }
      const id = typeof m.id === 'string' && m.id ? m.id : Symbol(c.noId++);
      if (!c.messages.has(id)) { c.messages.set(id, {}); c.turns++; }
      // One response spans several records: keep one value per field, the largest.
      const usage = c.messages.get(id);
      for (const [name, field] of Object.entries(FIELDS)) {
        const v = count(m.usage?.[field]);
        if (v !== null) usage[name] = Math.max(v, usage[name] ?? 0);
      }
      for (const b of blocks) if (b.type === 'tool_use') {
        const input = b.input === undefined ? null : JSON.stringify(b.input).length;
        const category = b.name === 'Bash' ? bashCategory(b.input?.command) : null;
        Object.assign(call(b.id), { tool: label(b.name), used: true, category, input });
      }
    } else for (const b of blocks) if (b.type === 'tool_result') {
      const entry = call(b.tool_use_id);
      if (!entry.seen) Object.assign(entry, { seen: true, result: resultChars(b.content), at: c.turns });
    }
  }
  const main = chains.get('main');
  return {
    main: main?.turns ? summarize(main) : null,
    sidechains: [...chains].filter(([k, c]) => k !== 'main' && c.turns).map(([, c]) => summarize(c)),
    other_record_types: other,
    malformed_lines: malformed,
  };
}

function summarize(c) {
  const messages = [...c.messages.values()];
  const tokens = m => Object.fromEntries(Object.keys(FIELDS).map(n => [n, m[n] ?? null]));
  const first = tokens(messages[0]);
  // A record without a message id cannot be deduplicated, so totals are unknown.
  const totals = Object.fromEntries(Object.keys(FIELDS).map(n => [n, c.noId ? null : sum(messages.map(m => m[n] ?? null))]));
  const calls = [...c.calls.values()].map(e => {
    const later = (c.compactions.find(t => t >= e.at) ?? c.turns) - e.at;
    return { ...e, reread: e.result === null ? null : e.result * later };
  });
  const tools = {};
  for (const name of new Set(calls.map(e => e.tool))) {
    const own = calls.filter(e => e.tool === name);
    tools[name] = {
      calls: own.filter(e => e.used).length,
      input_chars: sum(own.map(e => e.input)),
      result_chars: sum(own.map(e => e.result)),
      known_result_chars: own.reduce((a, e) => a + (e.result ?? 0), 0),
      unknown_results: own.filter(e => e.result === null).length,
      reread_chars_estimate: sum(own.map(e => e.reread)),
    };
  }
  const bash_categories = Object.fromEntries(BASH_CATEGORIES.map(category => {
    const own = calls.filter(e => e.category === category);
    return [category, {
      calls: own.length,
      result_chars: sum(own.map(e => e.result)),
      known_result_chars: own.reduce((a, e) => a + (e.result ?? 0), 0),
      unknown_results: own.filter(e => e.result === null).length,
    }];
  }));
  return {
    first_call_tokens: { ...first, prompt_total: sum([first.input, first.cache_read, first.cache_write]) },
    turns: c.turns,
    tokens: totals,
    tool_calls: calls.filter(e => e.used).length,
    tools,
    bash_categories,
    largest_results: calls.filter(e => e.result !== null).sort((a, b) => b.result - a.result).slice(0, 5)
      .map(e => ({ tool: e.tool, chars: e.result })),
    compactions: c.compactions.length,
    messages_without_id: c.noId,
    synthetic_messages: c.synthetic,
  };
}

function report(files) {
  const sessions = files.map((file, i) => {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { throw Error('unreadable_file'); }
    return { session: i + 1, ...profile(text) };
  });
  return { sessions, not_measured: NOT_MEASURED };
}

function selfTest() {
  const secret = 'SECRET /private/path';
  const usage = { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 20 };
  const say = (id, content, extra = {}) => ({ type: 'assistant', message: { id, usage, content }, ...extra });
  const use = (id, name) => ({ type: 'tool_use', id, name, input: { command: secret } });
  const result = (id, content, extra = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] }, ...extra });
  const side = { isSidechain: true, agentId: 'a' };
  const commands = {
    task_brief: ['node coordination/work.mjs brief F-000'],
    diff: ['git diff HEAD', 'diff a b'],
    file_read: ['cat a', "sed -n '1,9p' a", 'echo "; git diff"; head -5 a 2>/dev/null'],
    search: ['grep -rn x . | head', 'A=1 /usr/bin/rg x', 'git grep x', 'find . -name x'],
    test_run: ['node --test --test-reporter=dot', 'node a.mjs --self-test', 'npm test'],
    git_show: ['cd /x && git -C /y --no-pager show HEAD', 'git show a:b && git log'],
    git_log: ['git log -1 && cat a', 'git -c a=b log | head'],
    git_status: ['git status --short', 'git status && git commit -m x'],
    git_commit_push: ['git commit -m "SECRET; git log"', 'git push origin x', 'git add -A && git commit -m x && git push'],
    git_other: ['git fetch', 'git add a', 'git add a && echo done', 'git', 'git constructor', 'git stash show'],
    other: ['unknown-tool SECRET', 'cat > a <<EOF\ngit diff\nEOF', 'sed -i s/a/b/ a', 'node coordination/work.mjs submit F-000 r.json', 'bash -c "cat a"', 'echo hi', '', 7, undefined],
  };
  const shell = Object.values(commands).flat().flatMap((command, i) => [
    say(`c${i}`, [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command } }]),
    result(`b${i}`, 'ab'),
  ]);
  const records = [
    say('m1', [{ type: 'text', text: secret }]),
    say('m1', [use('t1', 'Bash')]),
    result('t1', secret),
    say('m1', [use('t2', 'Read')]),
    result('t2', [{ type: 'image' }]),
    say('m2', [use('t3', 'Bash')]),
    result('t3', [{ type: 'text', text: 'abc' }]),
    say('m3', [use('t4', secret)]),
    { type: 'system', subtype: 'compact_boundary' },
    say('m4', []),
    say('s1', [use('t5', 'Grep')], side),
    result('t5', '', side),
    { type: 'brand-new-type', content: secret },
    { type: 'brand-new-type' },
    { type: secret },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'factory-profile-'));
  try {
    const file = join(dir, 'a.jsonl'), bare = join(dir, 'b.jsonl');
    writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\nnot json\n');
    writeFileSync(bare, JSON.stringify({ type: 'assistant', message: { content: [] } }));
    const run = args => execFileSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: 'utf8', stdio: 'pipe' });
    const mixed = join(dir, 'c.jsonl');
    writeFileSync(mixed, shell.map(r => JSON.stringify(r)).join('\n'));
    const categorized = run([mixed]);
    assert.ok(!categorized.includes('SECRET') && !categorized.includes('git diff'), 'no command text printed');
    const { bash_categories } = JSON.parse(categorized).sessions[0].main;
    for (const [category, list] of Object.entries(commands)) {
      assert.deepEqual(bash_categories[category], { calls: list.length, result_chars: list.length * 2, known_result_chars: list.length * 2, unknown_results: 0 }, category);
    }
    assert.deepEqual(Object.keys(bash_categories), BASH_CATEGORIES);
    const printed = run([file, bare]);
    assert.ok(!printed.includes('SECRET') && !printed.includes(dir), 'no content or paths printed');
    const [full, unknown] = JSON.parse(printed).sessions;
    const m = full.main;
    assert.deepEqual(m.first_call_tokens, { input: 2, output: 5, cache_read: 10, cache_write: 20, prompt_total: 32 });
    assert.equal(m.turns, 4);
    assert.equal(m.tokens.output, 20, 'usage counted once per message id');
    assert.equal(m.tool_calls, 4);
    assert.equal(m.tools.Bash.result_chars, secret.length + 3);
    // t1 is re-read by m2 and m3, t3 by m3; compaction ends both.
    assert.equal(m.tools.Bash.reread_chars_estimate, secret.length * 2 + 3);
    assert.equal(m.tools.Read.result_chars, null);
    assert.equal(m.tools.Read.reread_chars_estimate, null);
    assert.equal(m.tools.unrecognized.result_chars, null, 'call without a result');
    assert.deepEqual(m.largest_results[0], { tool: 'Bash', chars: secret.length });
    assert.equal(m.bash_categories.other.calls, 2);
    for (const category of BASH_CATEGORIES.filter(c => c.startsWith('git_'))) {
      assert.deepEqual(m.bash_categories[category], { calls: 0, result_chars: 0, known_result_chars: 0, unknown_results: 0 }, category);
    }
    assert.equal(full.sidechains.length, 1);
    assert.equal(full.sidechains[0].tools.Grep.result_chars, 0);
    assert.deepEqual(full.other_record_types, { system: 1, 'brand-new-type': 2, unrecognized: 1 });
    assert.equal(full.malformed_lines, 1);
    assert.equal(unknown.main.first_call_tokens.prompt_total, null);
    assert.equal(unknown.main.tokens.input, null);
    assert.equal(unknown.main.messages_without_id, 1);
    assert.throws(() => run([join(dir, 'absent')]), e => e.stderr.trim() === 'unreadable_file');
    assert.throws(() => run([]), e => e.stderr.trim() === 'invalid_arguments');
    console.log('self-test passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'self-test': { type: 'boolean' } } });
  if (values['self-test']) selfTest();
  else if (!positionals.length) throw Error('invalid_arguments');
  else console.log(JSON.stringify(report(positionals), null, 2));
} catch (e) {
  // Fixed categories only: raw errors can carry paths or file content.
  const category = ['invalid_arguments', 'unreadable_file'].includes(e.message) ? e.message
    : e.code?.startsWith?.('ERR_PARSE_ARGS') ? 'invalid_arguments' : 'report_failed';
  console.error(process.argv.includes('--self-test') ? e.stack : category);
  process.exitCode = 1;
}
