# claude-ntfy

A Claude Code plugin (**`ntfy-notify`**) that sends a push notification to your phone
through [ntfy](https://ntfy.sh) whenever Claude needs you:

- Claude **asks you a question**
- Claude needs **permission** for a tool, or an MCP server needs input
- a **plan is ready** for your approval
- Claude **finished** a turn that took a while (30 s by default)

It was built for running Claude Code in the **VS Code extension over RDP**, where no
desktop notification or sound reaches you. It works the same in the terminal CLI, on
Windows, macOS and Linux. Use **ntfy.sh** (free, zero setup) or your own
**self-hosted ntfy server**.

```
PC-042 · my-project                                   ❓
Claude asks: Which database should the migration target?

PC-042 · my-project                                   ✅
Finished after 4m 12s: All 41 tests pass. I added the retry logic to…
```

The title shows the machine and project folder. One topic can serve all your machines.

## Requirements

- **Node.js 18 or newer** on `PATH` (`node --version`). The hooks run `node`. The plugin
  has no dependencies and no build step.
- The [ntfy app](https://ntfy.sh/docs/subscribe/phone/) on your phone (Android / iOS), or
  the ntfy web app.

## Install

### 1. Pick a topic and subscribe on your phone

On ntfy.sh, a topic is public: anyone who knows its name can read it. Use a random
name:

```bash
node -e "console.log('claude-' + crypto.randomUUID())"
```

In the ntfy app, tap **+** and subscribe to that topic. On a self-hosted server, also
set the server URL there. Use the **same topic on every machine**.

### 2. Install the plugin (once per machine)

In the **VS Code extension's** Claude prompt box (or in the `claude` CLI):

```
/plugin marketplace add pawagit/claude-ntfy
/plugin install ntfy-notify@pawa
```

A dialog asks for the topic and the other settings (see [Configuration](#configuration)).
Start a **new session** afterwards. In VS Code, `/plugins` opens the same dialog as a UI.

From a shell, for scripted setups:

```bash
claude plugin marketplace add pawagit/claude-ntfy
claude plugin install ntfy-notify@pawa --config ntfy_topic=<your-topic>
```

### 3. Updates

Run `/plugin update ntfy-notify@pawa`, or turn on auto-update for the `pawa` marketplace
under `/plugins` → **Marketplaces**.

## Configuration

Change any value later with `/plugin configure ntfy-notify`, then start a new session.

| Setting | Default | |
|---|---|---|
| `ntfy_topic` | (required) | Topic to publish to. |
| `ntfy_server` | `https://ntfy.sh` | Your self-hosted server, e.g. `https://ntfy.example.ch`. `http://` works for internal servers. |
| `ntfy_auth` | (none) | For access-controlled servers or topics: an access token `tk_…` (sent as Bearer) or `user:password` (sent as Basic auth). Stored in Claude Code's credential store, not in `settings.json`. |
| `min_turn_seconds` | `30` | "Finished" pushes only for turns at least this long. `0` = every turn. Questions, permission prompts and plans always push. |
| `include_snippet` | `true` | Include the question text, plan title, tool name in permission prompts, or the start of Claude's reply. Turn off to send only machine, project and event. |
| `machine_label` | hostname | Name shown in the title, handy for cryptic VDI hostnames. |

### ntfy.sh or self-hosted?

- **ntfy.sh (default):** free and nothing to run. Topics are public, so use a random
  topic name. For sensitive repos, set `include_snippet` to `false` so no conversation
  text leaves the machine.
- **Self-hosted ntfy:**
  1. Set `ntfy_server` to your server's URL.
  2. If the server uses access control, set `ntfy_auth`. Create a token with
     `ntfy token add <user>` or in the web UI.
  3. Point the phone app at the same server. The server must be reachable from your
     phone, not only from the PC.
- **Switching back:** set `ntfy_server` to `https://ntfy.sh` again.

The setting is per machine, so different machines can use different servers.

## When does it push?

| Claude Code hook | Push |
|---|---|
| `PreToolUse` → `AskUserQuestion` | ❓ `Claude asks: <question>` (+ N more) |
| `PreToolUse` → `ExitPlanMode` | 📋 `Plan ready for approval: <plan title>` |
| `Notification` → `permission_prompt` | 🔒 e.g. `Claude needs your permission to use Bash` |
| `Notification` → `elicitation_dialog` | 💬 the MCP server's request |
| `Stop`, if the turn took ≥ `min_turn_seconds` | ✅ `Finished after 4m 12s: <start of reply>` |
| `UserPromptSubmit` | none. Records when the turn started. |

Details:

- **Permission pushes in VS Code arrive about 6 s late:** the extension raises them
  about 6 s after the dialog appears.
- **No duplicates for questions:** a permission prompt within 15 s of a question or
  plan push in the same session is skipped, so a question doesn't ping twice.
- **No pings after you interrupt:** turns you interrupt and idle reminders never push.
- **Claude is never slowed down:** the sending hooks run in the background. The hook
  never writes to stdout and always exits 0.

## Test it

Send a test push from any clone of this repo:

```bash
node scripts/notify.js --test --topic <your-topic>
# self-hosted:
node scripts/notify.js --test --server https://ntfy.example.ch --auth tk_... --topic <your-topic>
```

It prints `Sent test notification …` or the exact error, with a hint. Exit code 0 means
OK, 1 means the send failed, 2 means a usage error. The installed copy lives under
`~/.claude/plugins/cache/pawa/ntfy-notify/<version>/scripts/notify.js`.

To test inside Claude, ask: *"Ask me a yes/no question with AskUserQuestion."*

## Troubleshooting

- **No push, no error:** failed sends are logged, never shown in Claude, to
  `~/.claude/plugins/data/ntfy-notify-pawa/ntfy-notify.log`. The log is capped at 100 lines.
- **Run the hook by hand:** use `claude --debug` to see the hook running.
- **`node` not found:** the hooks need `node` on the `PATH` that VS Code or the CLI was
  started with. Restart VS Code after installing Node.
- **`UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN`:** Node doesn't use the
  Windows certificate store by default. This happens with a company CA or TLS inspection.
  Do one of the following:
  - Set `NODE_EXTRA_CA_CERTS` to a PEM file with the CA.
  - On recent Node, set `NODE_USE_SYSTEM_CA=1`.
- **Behind an HTTP proxy:** Node's `fetch` ignores the system proxy. Set `HTTPS_PROXY`,
  and on Node 24+ also `NODE_USE_ENV_PROXY=1`.

Hooks inherit Claude Code's environment, so you can set these variables in the `env`
block of `~/.claude/settings.json`:

```json
{ "env": { "NODE_EXTRA_CA_CERTS": "C:\\certs\\company-root.pem" } }
```

- **401 / 403:** check `ntfy_auth` and the topic's permissions on your server.

## Uninstall

```
/plugin uninstall ntfy-notify@pawa
/plugin marketplace remove pawa
```

## Development

```bash
npm test        # node --test (Node 21+ for the glob); no dependencies
```

- `scripts/lib.js` holds the pure logic: config, message building, the per-event decision.
- `scripts/notify.js` is the hook entry point: stdin, state, HTTP, logging, and `--test`.
- `test/notify.test.js` runs the real script against a local fake ntfy server.

To try local changes:

```
/plugin marketplace add C:\path\to\claude-ntfy
/plugin install ntfy-notify@pawa
```

Remove the local marketplace again before adding the GitHub one, or the hooks run twice.
**Bump `version` in `.claude-plugin/plugin.json`** for every release, or `/plugin update`
won't pick it up.

## License

[MIT](LICENSE)
