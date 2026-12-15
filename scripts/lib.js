// Pure logic for ntfy-notify: config parsing, message building, and the
// per-event decision. No I/O here, so it can be unit-tested directly.

import { join } from 'node:path';

export const DEFAULT_SERVER = 'https://ntfy.sh';
export const DEFAULT_MIN_TURN_SECONDS = 30;
export const SNIPPET_MAX = 300;
// In the VS Code extension a permission_prompt notification follows the
// question/plan dialog about 6 s later; ignore it if it lands this soon.
export const DEDUPE_MS = 15_000;

const OPT = 'CLAUDE_PLUGIN_OPTION_';
const str = (v) => (typeof v === 'string' ? v.trim() : '');

function parseBool(v, fallback) {
  const s = str(v).toLowerCase();
  if (!s) return fallback;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return true;
}

function parseSeconds(v, fallback) {
  const s = str(v);
  if (!s) return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, n);
}

/** Read the plugin's userConfig values from the hook's environment. */
export function readConfig(env, { hostname = '' } = {}) {
  return {
    topic: str(env[OPT + 'NTFY_TOPIC']),
    server: str(env[OPT + 'NTFY_SERVER']) || DEFAULT_SERVER,
    auth: str(env[OPT + 'NTFY_AUTH']),
    minTurnSeconds: parseSeconds(env[OPT + 'MIN_TURN_SECONDS'], DEFAULT_MIN_TURN_SECONDS),
    includeSnippet: parseBool(env[OPT + 'INCLUDE_SNIPPET'], true),
    machineLabel: str(env[OPT + 'MACHINE_LABEL']) || hostname,
  };
}

/** The URL to POST a JSON message to (ntfy publishes JSON at the server root). */
export function publishUrl(server) {
  let s = str(server) || DEFAULT_SERVER;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s.replace(/\/+$/, '') + '/';
}

/** Authorization header value: `tk_…` access token, `user:password`, or none. */
export function authHeader(auth) {
  const a = str(auth);
  if (!a) return null;
  if (!a.startsWith('tk_') && a.includes(':')) {
    return 'Basic ' + Buffer.from(a, 'utf8').toString('base64');
  }
  return 'Bearer ' + a;
}

/** Collapse whitespace and cut to `max` characters, ending in an ellipsis. */
export function truncate(text, max = SNIPPET_MAX) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + '…';
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/** Per-session state file; the session id is reduced to a safe file name. */
export function stateFile(dataDir, sessionId) {
  const id = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || 'default';
  return join(dataDir, 'state', `${id}.json`);
}

function projectName(cwd) {
  const parts = String(cwd ?? '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? '';
}

function titleFor(input, config) {
  return [config.machineLabel, projectName(input.cwd)].filter(Boolean).join(' · ');
}

function firstPlanLine(plan) {
  const lines = String(plan ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const heading = lines.find((l) => /^#{1,6}\s+/.test(l));
  return (heading ?? lines[0] ?? '').replace(/^#{1,6}\s+/, '');
}

/**
 * Decide what a hook event means.
 * Returns { state, notification } where notification is
 * { title, message, priority, tags } or null (no push).
 */
export function decide(input, config, state, now) {
  const event = input?.hook_event_name;
  const next = { ...state };
  const push = (message, priority, tags) => ({
    state: next,
    notification: { title: titleFor(input, config), message, priority, tags },
  });
  const none = { state: next, notification: null };

  switch (event) {
    case 'UserPromptSubmit':
      next.turnStart = now;
      return none;

    case 'PreToolUse': {
      if (input.tool_name === 'AskUserQuestion') {
        next.lastAskAt = now;
        const qs = Array.isArray(input.tool_input?.questions) ? input.tool_input.questions : [];
        const first = qs[0]?.question;
        if (!config.includeSnippet || !first) return push('Claude has a question for you', 4, ['question']);
        const more = qs.length > 1 ? ` (+${qs.length - 1} more)` : '';
        return push(`Claude asks: ${truncate(first)}${more}`, 4, ['question']);
      }
      if (input.tool_name === 'ExitPlanMode') {
        next.lastAskAt = now;
        const line = firstPlanLine(input.tool_input?.plan);
        if (!config.includeSnippet || !line) return push('Plan ready for your approval', 4, ['clipboard']);
        return push(`Plan ready for approval: ${truncate(line, 120)}`, 4, ['clipboard']);
      }
      return none;
    }

    case 'Notification': {
      const type = input.notification_type;
      if (type === 'permission_prompt') {
        if (state.lastAskAt && now - state.lastAskAt < DEDUPE_MS) return none;
        // The message names the tool (MCP tools include server and tool names),
        // so it counts as conversation detail and obeys include_snippet too.
        const msg = config.includeSnippet ? truncate(input.message) : '';
        return push(msg || 'Claude needs your permission', 4, ['lock']);
      }
      if (type === 'elicitation_dialog') {
        const msg = config.includeSnippet ? truncate(input.message) : '';
        return push(msg || 'Claude needs your input', 4, ['speech_balloon']);
      }
      return none;
    }

    case 'Stop': {
      let head = 'Finished';
      if (typeof state.turnStart === 'number') {
        const elapsed = now - state.turnStart;
        if (elapsed < config.minTurnSeconds * 1000) return none;
        head = `Finished after ${formatDuration(elapsed)}`;
      }
      const snippet = config.includeSnippet ? truncate(input.last_assistant_message) : '';
      return push(snippet ? `${head}: ${snippet}` : head, 3, ['white_check_mark']);
    }

    default:
      return none;
  }
}
