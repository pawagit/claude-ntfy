import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import {
  readConfig,
  publishUrl,
  authHeader,
  truncate,
  formatDuration,
  stateFile,
  decide,
} from '../scripts/lib.js';

const HOST = { hostname: 'PC-042' };
const cfg = (over = {}) => ({
  topic: 'claude-test',
  server: 'https://ntfy.sh',
  auth: '',
  minTurnSeconds: 30,
  includeSnippet: true,
  machineLabel: 'PC-042',
  ...over,
});
const base = { session_id: 's1', cwd: 'C:\\_pawacode\\_pawa\\claude-ntfy' };
const T0 = 1_700_000_000_000;

// ---------- readConfig ----------

test('readConfig: defaults when only the topic is set', () => {
  const c = readConfig({ CLAUDE_PLUGIN_OPTION_NTFY_TOPIC: 'abc' }, HOST);
  assert.deepEqual(c, {
    topic: 'abc',
    server: 'https://ntfy.sh',
    auth: '',
    minTurnSeconds: 30,
    includeSnippet: true,
    machineLabel: 'PC-042',
  });
});

test('readConfig: reads every option and trims strings', () => {
  const c = readConfig(
    {
      CLAUDE_PLUGIN_OPTION_NTFY_TOPIC: ' t1 ',
      CLAUDE_PLUGIN_OPTION_NTFY_SERVER: ' https://ntfy.example.ch ',
      CLAUDE_PLUGIN_OPTION_NTFY_AUTH: ' tk_secret ',
      CLAUDE_PLUGIN_OPTION_MIN_TURN_SECONDS: '90',
      CLAUDE_PLUGIN_OPTION_INCLUDE_SNIPPET: 'false',
      CLAUDE_PLUGIN_OPTION_MACHINE_LABEL: ' Laptop ',
    },
    HOST,
  );
  assert.deepEqual(c, {
    topic: 't1',
    server: 'https://ntfy.example.ch',
    auth: 'tk_secret',
    minTurnSeconds: 90,
    includeSnippet: false,
    machineLabel: 'Laptop',
  });
});

test('readConfig: missing topic is an empty string (sender skips)', () => {
  assert.equal(readConfig({}, HOST).topic, '');
});

test('readConfig: bad or negative numbers fall back sensibly', () => {
  assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_MIN_TURN_SECONDS: 'abc' }, HOST).minTurnSeconds, 30);
  assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_MIN_TURN_SECONDS: '' }, HOST).minTurnSeconds, 30);
  assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_MIN_TURN_SECONDS: '-5' }, HOST).minTurnSeconds, 0);
  assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_MIN_TURN_SECONDS: '0' }, HOST).minTurnSeconds, 0);
});

test('readConfig: boolean parsing', () => {
  for (const v of ['false', 'FALSE', '0', 'no', 'off']) {
    assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_INCLUDE_SNIPPET: v }, HOST).includeSnippet, false, v);
  }
  for (const v of ['true', '1', 'yes', '', undefined]) {
    assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_INCLUDE_SNIPPET: v }, HOST).includeSnippet, true, String(v));
  }
});

// ---------- publishUrl / authHeader ----------

test('publishUrl: normalises server URLs', () => {
  assert.equal(publishUrl('https://ntfy.sh'), 'https://ntfy.sh/');
  assert.equal(publishUrl('https://ntfy.sh///'), 'https://ntfy.sh/');
  assert.equal(publishUrl('ntfy.example.ch'), 'https://ntfy.example.ch/');
  assert.equal(publishUrl('http://10.0.0.5:8080/'), 'http://10.0.0.5:8080/');
  assert.equal(publishUrl(''), 'https://ntfy.sh/');
  assert.equal(publishUrl(undefined), 'https://ntfy.sh/');
});

test('authHeader: token, user:password, empty', () => {
  assert.equal(authHeader(''), null);
  assert.equal(authHeader(undefined), null);
  assert.equal(authHeader('tk_abc123'), 'Bearer tk_abc123');
  // Split at the first colon only: the password may contain colons.
  assert.equal(authHeader('phil:pa:ss'), 'Basic ' + Buffer.from('phil:pa:ss').toString('base64'));
  // Anything else is passed through as a bearer token.
  assert.equal(authHeader('sometoken'), 'Bearer sometoken');
});

// ---------- truncate / formatDuration / stateFile ----------

test('truncate: collapses whitespace and cuts with an ellipsis', () => {
  assert.equal(truncate('  a \n\n b\tc  '), 'a b c');
  assert.equal(truncate('x'.repeat(300)), 'x'.repeat(300));
  const long = truncate('y'.repeat(301));
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('…'));
  assert.equal(truncate('hello world', 6), 'hello…');
  assert.equal(truncate(undefined), '');
});

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(42_400), '42s');
  assert.equal(formatDuration(252_000), '4m 12s');
  assert.equal(formatDuration(3_900_000), '1h 05m');
});

test('stateFile: sanitises the session id', () => {
  assert.equal(stateFile('D', 'abc-123_X'), join('D', 'state', 'abc-123_X.json'));
  assert.equal(stateFile('D', '../../evil'), join('D', 'state', '______evil.json'));
  assert.equal(stateFile('D', undefined), join('D', 'state', 'default.json'));
});

// ---------- decide ----------

test('UserPromptSubmit: records turn start, no push', () => {
  const r = decide({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'hi' }, cfg(), {}, T0);
  assert.equal(r.notification, null);
  assert.equal(r.state.turnStart, T0);
});

test('AskUserQuestion: question push with title, priority, tag; records lastAskAt', () => {
  const input = {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [
        { question: 'Which ntfy server should notifications go to?', header: 'Server', options: [] },
        { question: 'Second?', header: 'B', options: [] },
      ],
    },
  };
  const r = decide(input, cfg(), { turnStart: T0 }, T0 + 5000);
  assert.deepEqual(r.notification, {
    title: 'PC-042 · claude-ntfy',
    message: 'Claude asks: Which ntfy server should notifications go to? (+1 more)',
    priority: 4,
    tags: ['question'],
  });
  assert.equal(r.state.lastAskAt, T0 + 5000);
  assert.equal(r.state.turnStart, T0);
});

test('AskUserQuestion without snippet: no question text', () => {
  const input = {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question: 'Secret project name?' }] },
  };
  const r = decide(input, cfg({ includeSnippet: false }), {}, T0);
  assert.equal(r.notification.message, 'Claude has a question for you');
  assert.ok(!JSON.stringify(r.notification).includes('Secret'));
});

test('ExitPlanMode: plan push uses the first heading', () => {
  const input = {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'ExitPlanMode',
    tool_input: { plan: '\n# claude-ntfy: phone push\n\n## Context\nblah' },
  };
  const r = decide(input, cfg(), {}, T0);
  assert.equal(r.notification.message, 'Plan ready for approval: claude-ntfy: phone push');
  assert.deepEqual(r.notification.tags, ['clipboard']);
  assert.equal(r.notification.priority, 4);
  assert.equal(r.state.lastAskAt, T0);

  const r2 = decide(input, cfg({ includeSnippet: false }), {}, T0);
  assert.equal(r2.notification.message, 'Plan ready for your approval');
});

test('PreToolUse for another tool: nothing', () => {
  const r = decide({ ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }, cfg(), {}, T0);
  assert.equal(r.notification, null);
});

test('Notification permission_prompt: push with the hook message', () => {
  const input = {
    ...base,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash',
  };
  const r = decide(input, cfg(), {}, T0);
  assert.deepEqual(r.notification, {
    title: 'PC-042 · claude-ntfy',
    message: 'Claude needs your permission to use Bash',
    priority: 4,
    tags: ['lock'],
  });
});

test('Notification permission_prompt without snippet: generic text only', () => {
  const input = {
    ...base,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use mcp__secret_server__export',
  };
  const r = decide(input, cfg({ includeSnippet: false }), {}, T0);
  assert.equal(r.notification.message, 'Claude needs your permission');
  assert.ok(!JSON.stringify(r.notification).includes('secret'));
});

test('Notification permission_prompt within 15 s of a question push is deduped', () => {
  const input = { ...base, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' };
  assert.equal(decide(input, cfg(), { lastAskAt: T0 }, T0 + 6_000).notification, null);
  assert.notEqual(decide(input, cfg(), { lastAskAt: T0 }, T0 + 16_000).notification, null);
});

test('Notification elicitation_dialog: push; generic text without snippet', () => {
  const input = {
    ...base,
    hook_event_name: 'Notification',
    notification_type: 'elicitation_dialog',
    message: 'MCP server foo asks for your API region',
  };
  const r = decide(input, cfg(), { lastAskAt: T0 }, T0 + 1000);
  assert.equal(r.notification.message, 'MCP server foo asks for your API region');
  assert.deepEqual(r.notification.tags, ['speech_balloon']);
  assert.equal(decide(input, cfg({ includeSnippet: false }), {}, T0).notification.message, 'Claude needs your input');
});

test('Notification of another type: nothing', () => {
  const input = { ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'idle' };
  assert.equal(decide(input, cfg(), {}, T0).notification, null);
});

test('Stop: short turn is silent, long turn pushes with duration and snippet', () => {
  const input = { ...base, hook_event_name: 'Stop', last_assistant_message: 'Done.\n\nAll **tests** pass.' };
  assert.equal(decide(input, cfg(), { turnStart: T0 }, T0 + 29_000).notification, null);

  const r = decide(input, cfg(), { turnStart: T0 }, T0 + 252_000);
  assert.deepEqual(r.notification, {
    title: 'PC-042 · claude-ntfy',
    message: 'Finished after 4m 12s: Done. All **tests** pass.',
    priority: 3,
    tags: ['white_check_mark'],
  });
});

test('Stop: without snippet, no reply text', () => {
  const input = { ...base, hook_event_name: 'Stop', last_assistant_message: 'secret' };
  const r = decide(input, cfg({ includeSnippet: false }), { turnStart: T0 }, T0 + 60_000);
  assert.equal(r.notification.message, 'Finished after 1m 00s');
});

test('Stop: unknown turn start counts as long', () => {
  const input = { ...base, hook_event_name: 'Stop', last_assistant_message: 'ok' };
  const r = decide(input, cfg(), {}, T0);
  assert.equal(r.notification.message, 'Finished: ok');
});

test('Stop: min_turn_seconds = 0 always pushes', () => {
  const input = { ...base, hook_event_name: 'Stop', last_assistant_message: '' };
  const r = decide(input, cfg({ minTurnSeconds: 0 }), { turnStart: T0 }, T0 + 1000);
  assert.equal(r.notification.message, 'Finished after 1s');
});

test('title: POSIX cwd and missing cwd', () => {
  const input = { session_id: 's', hook_event_name: 'Stop', cwd: '/home/pawa/proj/' };
  assert.equal(decide(input, cfg(), {}, T0).notification.title, 'PC-042 · proj');
  const noCwd = { session_id: 's', hook_event_name: 'Stop' };
  assert.equal(decide(noCwd, cfg(), {}, T0).notification.title, 'PC-042');
});

test('unknown event: nothing, state unchanged', () => {
  const r = decide({ ...base, hook_event_name: 'SessionStart' }, cfg(), { turnStart: 1 }, T0);
  assert.equal(r.notification, null);
  assert.deepEqual(r.state, { turnStart: 1 });
});
