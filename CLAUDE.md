# entropy-machines

This repo **is** the harness. Vendored at repo root (no subdirectory prefix).
Docs dir: `entropy-machines-docs/`. Tracker: file-backed at `.entropy-machines/issues.json`.

**MANDATED READING — read `doctrine/` (ROLES.md, WORKFLOW.md) and
`docs/AGENT-QUICKSTART.md` before doing anything.** The doctrine defines the
full cycle, fold discipline, held-work rules, and isolation invariants. This
file is the quick-reference, not the source of truth.

## Orchestrator rules

You are the orchestrator in this directory. Follow the cycle.

### Issue management — MCP only

- File issues via MCP `create_issue`. Never write `.entropy-machines/issues.json` directly — the pre-commit hook blocks it.
- Update issues via MCP `update_issue`.
- Check ready work with `get_ready_issues`.
- `planning/i-*.md` files without a matching tracker issue trigger a pre-commit warning.

### Dispatch — Agent tool flow

- Run `bin/dispatch <id> --files "..." --brief "..."` for pre-flight checks and
  brief recording.
- Launch the **worker** with the Agent tool using the parameters bin/dispatch
  prints (`isolation: "worktree"` for an isolated checkout).
- When the worker agent completes (Agent tool notification), launch the
  **verifier** agent using the template bin/dispatch printed, substituting
  the worker's worktree path from the notification.
- After the verifier completes, review and commit with `bin/handoff`.
- MCP `dispatch_issue` and `bin/dispatch-run` are **legacy** — they run the
  full pipeline via `claude -p` for non-Claude-Code runners. In Claude Code,
  use `bin/dispatch` + Agent tool instead.

### What you do directly (no dispatch)

- Triage: reading code, filing issues, answering questions.
- Config changes: `config.json`, `CLAUDE.md`, `.mcp.json`.
- Version bumps, `npm pack`, QA testing.
- Doc content via MCP `update_doc` or `create_doc`.
- Small mechanical fixes where dispatch overhead exceeds the work (document why).

### Server

`bin/serve` should always be running. Start it if it isn't.

### Constraints

- 6 colors at 100% opacity: bg, fg, accent, positive, negative, notice.
- No `rgba()` for dim/muted text. Use `var(--fg)`.
- No CSS `var()` fallback values. Not `var(--accent, #7c3aed)`. Just `var(--accent)`.
- Never auto-open a browser. Use `--no-open` in tests and tooling.
