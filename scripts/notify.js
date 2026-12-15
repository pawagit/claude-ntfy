#!/usr/bin/env node
// ntfy-notify hook entry point.
//
// As a hook (no arguments): Claude Code pipes the hook event as JSON on stdin;
// config comes from CLAUDE_PLUGIN_OPTION_* env vars (the plugin's userConfig).
// It never prints to stdout and always exits 0, so it can't disturb Claude.
// Failed sends are appended to <CLAUDE_PLUGIN_DATA>/ntfy-notify.log.
//
// By hand:  node scripts/notify.js --test [--topic T] [--server URL] [--auth tk_…|user:pass] [--label NAME]
// sends a test push and prints the result (exit 0 ok, 1 send failed, 2 usage).

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, unlinkSync, existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { readConfig, decide, stateFile, publishUrl, authHeader } from './lib.js';

const LOG_NAME = 'ntfy-notify.log';
const LOG_MAX_LINES = 100;
const STATE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const SEND_TIMEOUT_MS = 5000;

const dataDirFor = (env) => env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'ntfy-notify');

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function loadState(file) {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

function saveState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state));
  } catch {
    // State is best-effort; a lost timestamp only means one extra/missed push.
  }
}

function pruneState(dataDir, now) {
  const dir = join(dataDir, 'state');
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const p = join(dir, name);
      if (now - statSync(p).mtimeMs > STATE_MAX_AGE_MS) unlinkSync(p);
    } catch {
      // ignore
    }
  }
}

function appendLog(dataDir, line) {
  try {
    mkdirSync(dataDir, { recursive: true });
    const p = join(dataDir, LOG_NAME);
    let lines = existsSync(p) ? readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    lines.push(line);
    if (lines.length > LOG_MAX_LINES) lines = lines.slice(-LOG_MAX_LINES);
    writeFileSync(p, lines.join('\n') + '\n');
  } catch {
    // Nowhere left to report to.
  }
}

/** POST one message to ntfy. Resolves { ok, status } or { ok: false, error }. */
async function send(config, notification) {
  const headers = { 'Content-Type': 'application/json' };
  const auth = authHeader(config.auth);
  if (auth) headers.Authorization = auth;
  try {
    const res = await fetch(publishUrl(config.server), {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: config.topic, ...notification }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const text = await res.text().catch(() => '');
    if (res.ok) return { ok: true, status: res.status };
    return { ok: false, error: `HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 200)}`.trim() };
  } catch (err) {
    const code = err?.cause?.code || err?.name || 'Error';
    const msg = err?.cause?.message || err?.message || '';
    return { ok: false, error: msg && !msg.includes(code) ? `${code} ${msg}` : msg || code };
  }
}

async function hookMain(env) {
  const dataDir = dataDirFor(env);
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return;
  }
  if (!input || typeof input !== 'object') return;
  const event = input.hook_event_name;
  try {
    const config = readConfig(env, { hostname: hostname() });
    const file = stateFile(dataDir, input.session_id);
    const state = loadState(file);
    const now = Date.now();
    const { state: next, notification } = decide(input, config, state, now);
    // Write only on change: async hooks (Stop, Notification) must not
    // overwrite a newer turnStart written by the next UserPromptSubmit.
    if (JSON.stringify(next) !== JSON.stringify(state)) saveState(file, next);
    if (event === 'UserPromptSubmit') pruneState(dataDir, now);
    if (!notification || !config.topic) return;
    const r = await send(config, notification);
    if (!r.ok) appendLog(dataDir, `${new Date().toISOString()} ${event} ${r.error}`);
  } catch (err) {
    appendLog(dataDir, `${new Date().toISOString()} ${event} internal error: ${err?.stack || err}`);
  }
}

const USAGE = `Usage: node scripts/notify.js --test [--topic T] [--server URL] [--auth tk_…|user:pass] [--label NAME]
Sends a test push. Values not given fall back to the CLAUDE_PLUGIN_OPTION_* env vars.`;

function hint(error) {
  if (/^HTTP 40[13]/.test(error)) return 'Check ntfy_auth (token or user:password) and the topic permissions on the server.';
  if (/ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|TimeoutError|UND_ERR_CONNECT/.test(error)) {
    return 'Check the server URL and that this machine can reach it (proxy? see README → Troubleshooting).';
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(error)) {
    return 'TLS certificate not trusted by Node — see README → Troubleshooting (NODE_EXTRA_CA_CERTS / NODE_USE_SYSTEM_CA).';
  }
  return '';
}

async function testMain(argv, env) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        test: { type: 'boolean' },
        topic: { type: 'string' },
        server: { type: 'string' },
        auth: { type: 'string' },
        label: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (values.help || !values.test) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const base = readConfig(env, { hostname: hostname() });
  const config = {
    ...base,
    topic: values.topic?.trim() || base.topic,
    server: values.server?.trim() || base.server,
    auth: values.auth?.trim() ?? base.auth,
    machineLabel: values.label?.trim() || base.machineLabel,
  };
  if (!config.topic) {
    console.error(`No topic: pass --topic <topic>.\n${USAGE}`);
    return 2;
  }
  const r = await send(config, {
    title: `${config.machineLabel} · ntfy-notify test`,
    message: 'If you can read this, ntfy-notify can reach your phone.',
    priority: 3,
    tags: ['tada'],
  });
  const where = `topic "${config.topic}" on ${publishUrl(config.server)}`;
  if (r.ok) {
    console.log(`Sent test notification to ${where} (HTTP ${r.status}).`);
    return 0;
  }
  console.error(`Failed to send to ${where}: ${r.error}`);
  const h = hint(r.error);
  if (h) console.error(h);
  return 1;
}

const argv = process.argv.slice(2);
if (argv.length) {
  testMain(argv, process.env).then((code) => {
    process.exitCode = code;
  });
} else {
  hookMain(process.env).finally(() => {
    process.exitCode = 0;
  });
}
