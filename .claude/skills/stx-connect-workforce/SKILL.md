---
name: stx-connect-workforce
description: Connect stx-skills to an stx-workforce folder by saving its path as workforceHome in the per-user settings file (~/.claude/stx-skill-settings.json). Walks up from the current folder looking for stx-workforce's workspaces.json, or takes an explicit path; refuses to guess when several are found. After connecting, backfills workspaces-stat.jsonl from Claude Code's transcripts. Use when /stx-report says it is not connected, or when the user wants usage grouped by workspace.
version: 1.12.0
author: STX
zone: any
---

# /stx-connect-workforce

Tells stx-skills where the stx-workforce folder is — the folder holding
`workspaces.json`, `workspaces-stat.jsonl` and the `cos` toolbox. The path is
saved as `workforceHome` in **`~/.claude/stx-skill-settings.json`**, the
per-user settings file: it is a path on this machine, so it never goes into a
repo's checked-in `.claude/stx-skill-settings.json`. One connection covers every
pane and every repo on the host.

## Usage

```
/stx-connect-workforce                       # search from the current folder
/stx-connect-workforce ~/stx-workforce       # connect to this folder (or its workspaces.json)
/stx-connect-workforce --show                # print and check the current setting
/stx-connect-workforce --clear               # remove the setting
```

## How the search works

Starting at the current folder, it walks up `--levels` parents (default 4)
and always includes the home folder. At each level it looks at
`<dir>/workspaces.json` and every direct child's `workspaces.json`, plus
`~/stx-workforce/workspaces.json`. A candidate counts only if it parses as an
stx-workforce config (has a `workspaces` object).

- **Exactly one** candidate → connects to it.
- **Several** → connects to none; lists each with: whether it lists the current
  folder as a workspace, workspace count, whether it has `workforceBaseFolder`,
  whether it is a git checkout, and when it was last modified. (A typical case:
  the live install in `~/stx-workforce` and a stale development checkout.)
- **None** → asks for the path.

After connecting it validates the folder, saves the setting, and backfills
`workspaces-stat.jsonl` from the transcripts still on disk (`--no-sync` skips
that).

## Implementation notes for the assistant

1. If the user gave a path, run:

   ```bash
   node "<skill-dir>/stx-connect-workforce.js" "<path>" --json
   ```

   Otherwise run it with no path (`--json`).

2. Read `status` from the JSON:
   - `connected` — tell the user the folder, the settings file, and how many
     requests were backfilled. If `candidate.listsStartDir` is null, add that
     no workspace covers the current folder, so usage here stays unattributed.
   - `ambiguous` — ask the user which folder to use (AskUserQuestion, one
     option per candidate; label = folder, description = the facts listed for
     it). Recommend the one that lists the current folder and has
     `workforceBaseFolder`, but let the user choose. Then rerun with that path.
   - `not-found` — ask the user for the path of their stx-workforce folder (the
     one containing `workspaces.json`), then rerun with it.
   - `invalid` — show the error; ask for a different path.

3. Never write the setting by hand and never pick between candidates without
   the user.

## Zone

`zone: any` — writes only `~/.claude/stx-skill-settings.json` and
`<workforceHome>/workspaces-stat.jsonl`. Never touches the repo.

## See also

- [`/stx-report`](../stx-report/SKILL.md) — the daily usage report this enables
