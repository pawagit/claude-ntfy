// End-to-end tests: spawn scripts/notify.js the way Claude Code runs a hook
// (JSON on stdin, config in CLAUDE_PLUGIN_OPTION_* env vars) against a local
// fake ntfy server — which also stands in for a self-hosted server.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'notify.js');

let server;
let port;
let requests = [];
let respondStatus = 200;
let dataDir;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(respondStatus, { 'Content-Type': 'application/json' });
      res.end(respondStatus === 200 ? '{"id":"x"}' : '{"error":"unauthorized"}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => server.close());

beforeEach(() => {
  requests = [];
  respondStatus = 200;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = mkdtempSync(join(tmpdir(), 'ntfy-notify-test-'));
});

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_PLUGIN_')) delete env[k];
  return env;
}

function run({ stdin = '', args = [], env = {} } = {}) {
  const fullEnv = {
    ...cleanEnv(),
    CLAUDE_PLUGIN_DATA: dataDir,
    CLAUDE_PLUGIN_OPTION_NTFY_TOPIC: 'topic-1',
    CLAUDE_PLUGIN_OPTION_NTFY_SERVER: `http://127.0.0.1:${port}`,
    CLAUDE_PLUGIN_OPTION_MACHINE_LABEL: 'TESTBOX',
    ...env,
  };
  for (const [k, v] of Object.entries(fullEnv)) if (v === undefined) delete fullEnv[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: fullEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

const hook = (obj) => JSON.stringify({ session_id: 'sess-1', cwd: 'C:\\work\\proj', ...obj });
const logText = () => {
  const p = join(dataDir, 'ntfy-notify.log');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};

test('AskUserQuestion → one JSON POST with bearer token, silent stdout, exit 0', async () => {
  const r = await run({
    stdin: hook({
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Deploy now?' }] },
    }),
    env: { CLAUDE_PLUGIN_OPTION_NTFY_AUTH: 'tk_abc' },
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/');
  assert.equal(req.headers.authorization, 'Bearer tk_abc');
  assert.match(req.headers['content-type'], /application\/json/);
  assert.deepEqual(JSON.parse(req.body), {
    topic: 'topic-1',
    title: 'TESTBOX · proj',
    message: 'Claude asks: Deploy now?',
    priority: 4,
    tags: ['question'],
  });
});

test('user:password → Basic auth; umlauts survive', async () => {
  await run({
    stdin: hook({
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Grösse ändern?' }] },
    }),
    env: { CLAUDE_PLUGIN_OPTION_NTFY_AUTH: 'phil:se:cret' },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.authorization, 'Basic ' + Buffer.from('phil:se:cret').toString('base64'));
  assert.equal(JSON.parse(requests[0].body).message, 'Claude asks: Grösse ändern?');
});

test('no auth configured → no Authorization header', async () => {
  await run({ stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'ok' }) });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.authorization, undefined);
});

test('UserPromptSubmit then quick Stop → no push; state recorded', async () => {
  const a = await run({ stdin: hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }) });
  assert.equal(a.code, 0);
  assert.equal(a.stdout, '');
  const state = JSON.parse(readFileSync(join(dataDir, 'state', 'sess-1.json'), 'utf8'));
  assert.equal(typeof state.turnStart, 'number');

  const b = await run({ stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'done' }) });
  assert.equal(b.code, 0);
  assert.equal(requests.length, 0);
});

test('Stop with min_turn_seconds = 0 → push', async () => {
  await run({ stdin: hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }) });
  await run({
    stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'All done.' }),
    env: { CLAUDE_PLUGIN_OPTION_MIN_TURN_SECONDS: '0' },
  });
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].body);
  assert.equal(body.priority, 3);
  assert.match(body.message, /^Finished after \d+s: All done\.$/);
});

test('permission_prompt right after a question push is deduped', async () => {
  await run({
    stdin: hook({ hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: { plan: '# P' } }),
  });
  await run({
    stdin: hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'perm' }),
  });
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].body).tags[0], 'clipboard');
});

test('no topic configured → nothing sent, exit 0', async () => {
  const r = await run({
    stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'x' }),
    env: { CLAUDE_PLUGIN_OPTION_NTFY_TOPIC: undefined },
  });
  assert.equal(r.code, 0);
  assert.equal(requests.length, 0);
});

test('invalid stdin → exit 0, silent', async () => {
  const r = await run({ stdin: 'not json' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('refused connection → exit 0, silent, logged', async () => {
  const closed = createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));

  const r = await run({
    stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'x' }),
    env: { CLAUDE_PLUGIN_OPTION_NTFY_SERVER: `http://127.0.0.1:${deadPort}` },
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.match(logText(), /Stop .*ECONNREFUSED/);
});

test('HTTP 401 from server → exit 0, logged with status', async () => {
  respondStatus = 401;
  const r = await run({ stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'x' }) });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.match(logText(), /HTTP 401/);
});

test('log is capped', async () => {
  const p = join(dataDir, 'ntfy-notify.log');
  writeFileSync(p, Array.from({ length: 150 }, (_, i) => `old line ${i}`).join('\n') + '\n');
  respondStatus = 500;
  await run({ stdin: hook({ hook_event_name: 'Stop', last_assistant_message: 'x' }) });
  const lines = logText().trim().split('\n');
  assert.equal(lines.length, 100);
  assert.match(lines.at(-1), /HTTP 500/);
});

test('old state files are pruned on UserPromptSubmit', async () => {
  const stateDir = join(dataDir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const old = join(stateDir, 'old-session.json');
  writeFileSync(old, '{}');
  const eightDaysAgo = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
  utimesSync(old, eightDaysAgo, eightDaysAgo);

  await run({ stdin: hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }) });
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(join(stateDir, 'sess-1.json')), true);
});

test('--test sends a test push and reports success', async () => {
  const r = await run({ args: ['--test'] });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Sent/);
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].body);
  assert.equal(body.topic, 'topic-1');
  assert.equal(body.title, 'TESTBOX · ntfy-notify test');
});

test('--test flags override env (self-hosted check)', async () => {
  const r = await run({
    args: ['--test', '--topic', 'other', '--server', `http://127.0.0.1:${port}/`, '--auth', 'tk_flag'],
    env: { CLAUDE_PLUGIN_OPTION_NTFY_SERVER: 'http://127.0.0.1:1' },
  });
  assert.equal(r.code, 0);
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].body).topic, 'other');
  assert.equal(requests[0].headers.authorization, 'Bearer tk_flag');
});

test('--test reports HTTP errors with exit 1', async () => {
  respondStatus = 401;
  const r = await run({ args: ['--test'] });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /401/);
});

test('--test without a topic → usage, exit 2', async () => {
  const r = await run({ args: ['--test'], env: { CLAUDE_PLUGIN_OPTION_NTFY_TOPIC: undefined } });
  assert.equal(r.code, 2);
  assert.match(r.stdout + r.stderr, /--topic/);
  assert.equal(requests.length, 0);
});
