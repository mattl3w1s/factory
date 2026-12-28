#!/usr/bin/env node
// Optional stand-in for `claude`, named by FACTORY_CLAUDE_REAL_BIN. Headless
// runs are asked for JSON output; token counts go to the local ledger named by
// FACTORY_USAGE_LEDGER. Nothing else (prompt, result, errors) is stored.
// The ledger is local telemetry that the worker can write to, not evidence.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const number = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
const match = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : null;
const NAME = /^[A-Za-z0-9._:\[\]-]{1,80}$/;
const FIELDS = { input_tokens: 'inputTokens', output_tokens: 'outputTokens',
  cache_read_tokens: 'cacheReadInputTokens', cache_write_tokens: 'cacheCreationInputTokens' };

export function record(result, context) {
  const models = {};
  const totals = Object.fromEntries(Object.keys(FIELDS).map(k => [k, null]));
  const usage = Object.entries(result?.modelUsage ?? {});
  // All-zero or partly missing usage is unknown, never a measured zero.
  const any = usage.some(([, u]) => Object.values(FIELDS).some(f => u?.[f] > 0));
  if (any) {
    for (const [key, source] of Object.entries(FIELDS)) {
      const values = usage.map(([, u]) => count(u?.[source]));
      totals[key] = values.includes(null) ? null : values.reduce((a, b) => a + b, 0);
    }
    for (const [name, u] of usage) if (NAME.test(name)) {
      models[name] = Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, count(u?.[f])]));
    }
  }
  return { schema: 1, ...context, session_id: match(result?.session_id, /^[A-Za-z0-9-]{1,64}$/),
    subtype: match(result?.subtype, /^[a-z_]{1,64}$/),
    is_error: typeof result?.is_error === 'boolean' ? result.is_error : null,
    num_turns: count(result?.num_turns), duration_ms: count(result?.duration_ms),
    duration_api_ms: count(result?.duration_api_ms), models, ...totals,
    estimated_cost_usd: number(result?.total_cost_usd) };
}

export function jsonArgs(args) {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  const headless = options.includes('-p') || options.includes('--print');
  if (!headless || options.some(a => a === '--output-format' || a.startsWith('--output-format='))) return null;
  return [...options, '--output-format', 'json', ...(end < 0 ? [] : args.slice(end))];
}

function main() {
  const args = process.argv.slice(2);
  const bin = process.env.FACTORY_USAGE_CLAUDE_BIN || 'claude';
  const next = jsonArgs(args);
  if (!next) {
    const r = spawnSync(bin, args, { stdio: 'inherit' });
    process.exitCode = r.status ?? 1;
    return;
  }
  const prompt = args.at(-1) ?? '';
  const context = { started_at: new Date().toISOString(), ended_at: null,
    task_id: /Process exactly task (F-[0-9]+)\b/.exec(prompt)?.[1] ?? null,
    role: /\brole (I|R)\b/.exec(prompt)?.[1] ?? null,
    worker_id: match(process.env.FACTORY_WORKER_ID, /^[A-Za-z0-9_-]{1,64}$/), exit_status: null };
  const child = spawn(bin, next, { stdio: ['inherit', 'pipe', 'inherit'] });
  const chunks = [];
  child.stdout.on('data', c => chunks.push(c));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('error', () => { process.exitCode = 1; });
  child.on('close', status => {
    const out = Buffer.concat(chunks).toString('utf8');
    let result = null;
    try { const parsed = JSON.parse(out); if (parsed?.type === 'result') result = parsed; } catch {}
    if (!result) process.stdout.write(out);
    else if (typeof result.result === 'string') process.stdout.write(result.result + '\n');
    else process.stdout.write('Claude ended: ' + (match(result.subtype, /^[a-z_]{1,64}$/) ?? 'unknown') + '\n');
    try {
      const ledger = process.env.FACTORY_USAGE_LEDGER;
      if (ledger && isAbsolute(ledger)) {
        appendFileSync(ledger, JSON.stringify(record(result, { ...context, ended_at: new Date().toISOString(), exit_status: status })) + '\n', { mode: 0o600 });
      }
    } catch {}
    process.exitCode = status ?? 1;
  });
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'factory-usage-'));
  try {
    const probe = join(dir, 'exec-probe');
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    if (spawnSync(probe).status !== 0) {
      console.error('claude-usage-shim self-test not run; missing prerequisite: executable temp directory (set TMPDIR to a writable directory that is not mounted noexec)');
      process.exitCode = 1;
      return;
    }
    const fake = join(dir, 'claude'), ledger = join(dir, 'ledger.jsonl');
    writeFileSync(fake, `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='auth'){process.stdout.write('{"raw":1}');process.exit(3);}
const m=(i)=>({inputTokens:i,outputTokens:2,cacheReadInputTokens:3,cacheCreationInputTokens:4});
if(process.env.FAKE==='garbage'){process.stdout.write('not json');process.exit(1);}
const zero=process.env.FAKE==='zero';
process.stdout.write(JSON.stringify({type:'result',subtype:zero?'success':'error_max_turns',result:'SECRET_RESULT',errors:['SECRET_ERR'],usage:{input_tokens:1},
modelUsage:zero?{x:{inputTokens:0,outputTokens:0,cacheReadInputTokens:0,cacheCreationInputTokens:0}}:{a:m(10),b:m(5)},num_turns:2}));
`);
    chmodSync(fake, 0o755);
    const run = (args, env = {}) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: 'utf8',
      env: { ...process.env, FACTORY_USAGE_CLAUDE_BIN: fake, FACTORY_USAGE_LEDGER: ledger, FACTORY_WORKER_ID: 'I-test', ...env } });
    const auth = run(['auth', 'status']);
    assert.equal(auth.stdout, '{"raw":1}');
    assert.equal(auth.status, 3);
    const prompt = 'role I. Process exactly task F-7 SECRET_PROMPT';
    assert.equal(run(['-p', '--', prompt]).stdout, 'SECRET_RESULT\n');
    run(['-p', '--', prompt], { FAKE: 'zero' });
    const garbage = run(['-p', '--', prompt], { FAKE: 'garbage' });
    assert.equal(garbage.stdout, 'not json');
    assert.equal(garbage.status, 1);
    assert.equal(run(['-p', '--', prompt], { FACTORY_USAGE_LEDGER: join(dir, 'no', 'such') }).status, 0);
    const text = readFileSync(ledger, 'utf8');
    assert.ok(!text.includes('SECRET'));
    const [sum, zero, bad] = text.trim().split('\n').map(JSON.parse);
    assert.deepEqual([sum.task_id, sum.role, sum.input_tokens, sum.output_tokens, sum.cache_write_tokens], ['F-7', 'I', 15, 4, 8]);
    assert.equal(zero.input_tokens, null);
    assert.equal(bad.output_tokens, null);
    assert.equal(jsonArgs(['--version']), null);
    assert.equal(jsonArgs(['-p', '--output-format', 'text']), null);
    console.log('claude-usage-shim self-test passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] === '--self-test') selfTest(); else main();
}
