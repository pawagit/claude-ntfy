# Changelog

## 0.1.0 — 2026-12-15

First release of the `ntfy-notify` Claude Code plugin.

- Push via ntfy when Claude asks a question (`AskUserQuestion`), a plan is ready
  (`ExitPlanMode`), a permission prompt or MCP input dialog appears, or a turn of at
  least `min_turn_seconds` finishes.
- Works with ntfy.sh and self-hosted servers; optional `tk_…` token or `user:password` auth.
- Title shows machine and project; optional snippet of the question, plan or reply.
- Dedupes the VS Code permission prompt that follows a question or plan push.
- Never writes to stdout, always exits 0; failed sends go to a capped log file.
- `node scripts/notify.js --test` to check a server and topic by hand.
