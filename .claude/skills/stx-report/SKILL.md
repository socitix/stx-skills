---
name: stx-report
description: Report total Claude token usage for the day (or a range of days) across every workspace — total, input / cache-write / cache-read / output split, by model, and by workspace → pane / worktree, with the subagent share. Reads Claude Code's own transcripts and, when connected to stx-workforce, keeps them in workspaces-stat.jsonl next to workspaces.json so history outlives transcript pruning. Use when the user asks how many tokens were used today, what a workspace or pane spent, or for a daily usage report.
version: 1.12.0
author: STX
zone: any
---

# /stx-report

Token usage for the day, across every workspace on this host.

## Where the numbers come from

Claude Code already writes every API request to its transcripts
(`~/.claude/projects/**/*.jsonl`, subagents under `<session>/subagents/`) with
the request's time, `cwd`, git branch, session, model and token usage. Nothing
hooks into Claude Code — this skill only reads those files.

- Each request is counted **once** (message id + request id — one response is
  written as several lines that repeat the same usage).
- Each request is attributed by its own `cwd` and its session's name, never by
  the transcript folder (that is named after where the session *started*).

## The persistent store (stx-workforce)

When `workforceHome` is set in `~/.claude/stx-skill-settings.json` (by
[`/stx-connect-workforce`](../stx-connect-workforce/SKILL.md)), the store is
three things in the stx-workforce folder:

| Piece | Role |
|---|---|
| `workspaces.json` | stx-workforce's config — which workspaces and panes exist, and their folders (read-only here) |
| `workspaces-stat.jsonl` | one line per Claude API request: time, day, workspace id, pane, repo, worktree, branch, session, model, subagent, token counts |
| the Chief of Staff (COS) | its own sessions are recorded under workspace id `COS` |

Every run first **syncs**: new requests from the transcripts are appended to
`workspaces-stat.jsonl` (idempotent, under a lock file, so several panes can
run it at once). Transcripts are pruned after 30 days; the stat file is not.

**Workspace attribution:** a session started by COS as `claude -n <PANE>`
names its pane exactly (e.g. `VA-P1` → workspace `VA`). Otherwise the request's
`cwd` is matched to the deepest workspace folder containing it. Folders shared
by several workspaces (every P4 sits in the base folder) are only attributed by
session name — never guessed. The workspace id is the workspace's `id`, else
its `lead_tag` code (`[VA Lead]` → `VA`), else its pane prefix.

## Usage

```
/stx-report                      # today
/stx-report --date 2026-12-16    # one day
/stx-report --days 7             # last 7 days, today included (adds a per-day table)
/stx-report --json               # machine-readable (for COS dashboards)
/stx-report --no-sync            # read workspaces-stat.jsonl without syncing first
```

## Implementation notes for the assistant

1. Run the CLI and show its output to the user as-is (it is already formatted):

   ```bash
   node "<skill-dir>/stx-report.js" [--date YYYY-MM-DD] [--days N] [--json]
   ```

2. **If the output says "Not connected to stx-workforce"**, the numbers shown
   come from transcripts only and are grouped by repo. Tell the user, in one
   line, that they can connect by running `/stx-connect-workforce` with the
   path of their stx-workforce folder (the one containing `workspaces.json`),
   and ask whether to run it now. Do not guess the path yourself.

3. If it prints a `⚠ workforceHome is set … but could not be used` line,
   relay it and suggest `/stx-connect-workforce --show` to check the setting.

4. Keep commentary short. Point out anything notable (one workspace dominating,
   a high subagent share) only if it is clearly there in the numbers. Cache
   reads are usually 90%+ of the total — mention that when quoting a total, so
   the headline figure isn't mistaken for fresh input.

## Zone

`zone: any` — reads transcripts and the stat file; never touches the repo.
Safe on `main` or in any worktree.

## See also

- [`/stx-connect-workforce`](../stx-connect-workforce/SKILL.md) — sets `workforceHome`
- [`/stx-worktree-report`](../stx-worktree-report/SKILL.md) — includes one worktree's spend
