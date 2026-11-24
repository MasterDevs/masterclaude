---
name: maintain
description: "Pay down accumulated code debt apart from feature work, one small checked change at a time: scan the repository, keep an inventory of debt with evidence, fix the most valuable low-risk item with the quality pass, and deliver it as a small maintenance branch or pull request — pausing when reviewers are busy. Invoke as /masterdevs:maintain [scan <full|recent|module <glob>|hotspot|recurring|deprecated>] | [next] | [health]; with no argument it runs one scheduled round."
---

# /masterdevs:maintain — one small maintenance change at a time

Maintenance is not a feature stage. It runs on its own, finds debt that costs something now, and fixes the
most valuable low-risk item without changing behavior. It never adds features, optimizes on speculation, or
starts a migration nobody approved. `scripts/maintenance.mjs` holds every decision about what to scan, what
to work on next and when to stop; the finding, fixing and checking are the quality pass in
`${CLAUDE_PLUGIN_ROOT}/references/quality.md`.

**Only when the repository turned it on:** `capabilities.maintenance` in `.masterdevs/harness.json`.
Otherwise say how to turn it on and stop. Its limits are in `.masterdevs/maintenance.json`
(`docs/HARNESS.md`, Maintenance).

## Step 0 — Paths

Resolve `PLUGIN_ROOT`, `PLAYBOOK_DIR`, `ROSTER_PATH` and a new `RUN_DIR` exactly as
`${CLAUDE_PLUGIN_ROOT}/skills/feature/SKILL.md` Step 0 says, one `RUN_DIR` per workflow call. Below,
`M` is `node ${CLAUDE_PLUGIN_ROOT}/scripts/maintenance.mjs`.

Run from a clean checkout of the target branch that no feature work uses — a dedicated worktree
(`git worktree add ../<repo>.maintenance <target>`) or a scheduled run's fresh clone. `$M next` refuses any
other branch, and a dirty tree.

## Step 1 — Pick the action

| Argument | Do |
|---|---|
| `scan <mode> [<glob>]` | Step 2 |
| `next` | Steps 3 and 4 |
| `health` | Step 5 |
| none (a scheduled round) | Step 2 with `hotspot`, then Steps 3, 4 and 5 |

Before Step 3, bring the inventory up to date with what people did. For each item `$M health` lists under
`review.waiting` with a pull request, read its state (`gh pr view <pr> --json state,mergedAt`) and record
`$M record --id <id> --outcome merged`, or `--outcome rejected --reason "<why it was closed>"`. A person
reports a reverted maintenance change with `--outcome reverted --reason "<what broke>"`.

## Step 2 — Scan

```
$M scope --mode <mode> [--path <glob>]
```

It prints `files` (most-changed first), `dropped` (left out by the scan limit — say how many), `known` and
`brief`. With no files, say so and stop. Otherwise check the files without changing them:

```
Workflow({
  scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
  args: { brief: "<brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
          startFrom: "quality", evaluateOnly: true, files: <files>, userReviewers: [], pluginRoot: "<PLUGIN_ROOT>" }
})
```

Save the result as `RUN_DIR/changes.json` (the feature skill's Step 4), then `$M ingest --file
"<RUN_DIR>/changes.json"`. Report how many items were added, found again and closed.

## Step 3 — The next task

```
$M next
```

- `none` — nothing to do: the scanned code is healthy, or every item waits for a person. Say so.
- `pause` (exit 1) — give each reason (a full review queue, the weekly limit, a freeze, the token budget,
  a run in progress). Nothing was started.
- `fix` — continue with Step 4.

In every case, list `proposals`: debt above the repository's risk allowance (public interfaces, stored
data, business rules, workflows, architecture). These are projects for a person, never unattended edits.
For each, recommend `/masterdevs:plan` to write the target design, steps, compatibility, verification and
rollback for approval; a person who declines records `--outcome rejected --reason`. List `skipped` in one
line each.

## Step 4 — Fix, check, deliver

1. `git switch -c maintenance/<task.id> <task.base>`.
2. Run the quality pass on the task alone, with the task's own words:

   ```
   Workflow({
     scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
     args: { brief: "<task.brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
             startFrom: "quality", base: "<task.base>", files: <task.scope>, focus: "<task.focus>",
             userReviewers: [], pluginRoot: "<PLUGIN_ROOT>" }
   })
   ```

   It runs the suite once as the baseline, confirms the deficiency is still there, and fixes it in checked
   batches; a batch that is not accepted is put back. Save the result as `RUN_DIR/changes.json`, then
   `$M settle --id <task.id> --run-dir "<RUN_DIR>"`. Anything but `fixed` ends the round: report the
   outcome and its reason, delete the branch, and switch back.
3. When `capabilities.structure` is true: `structure.mjs diff --base <task.base> --out "<RUN_DIR>/structure"`.
4. Commit on the maintenance branch: `git add -A && git commit -m "maintenance: <task.deficiency>"`.
5. Fetch the target, then `$M ready --id <task.id>`. Exit 1 names each problem:
   - `stale` — `git rebase <target>`, then repeat step 2 with `evaluateOnly: true`: the suite must pass and
     the deficiency must be gone. If the rebase conflicts, abort it and record
     `--outcome dropped --reason "<why>"`.
   - `too-big`, `out-of-scope` or `empty` — record `--outcome dropped --reason "<the problem>"`. Never
     deliver it.
6. `$M describe --id <task.id> --run-dir "<RUN_DIR>" --out "<RUN_DIR>/pull-request.md"`.
   - `deliver: "pull-request"` (in `next`'s output): `git push -u origin maintenance/<task.id>`, then
     `gh pr create --label maintenance --title "<title>" --body-file "<RUN_DIR>/pull-request.md"` (create
     the label once if it is missing), and `$M record --id <task.id> --outcome delivered --pr <url>`.
   - `deliver: "branch"` (the default): `$M record --id <task.id> --outcome delivered`, and give the branch
     name and the body. Nothing leaves this machine.

Never merge. A person reviews and merges every maintenance change.

## Step 5 — Health

```
$M health --out "<RUN_DIR>/health.md"
```

Report it under `${CLAUDE_PLUGIN_ROOT}/references/reporting.md`: new, resolved and outstanding debt, the
hotspots, deprecated patterns still in use, review outcomes with the reasons people gave, regressions and
cost. There is no single quality score, and none is made up. Each `prevent` line is a proposal for a new
pattern or architecture rule; a person approves it through `/masterdevs:playbook` or the repository's rules.

## Scheduling

Run it on a schedule with `/schedule` (a weekly routine running `/masterdevs:maintain` in a fresh clone) or
`/loop` in a dedicated maintenance worktree. On Codex, a cron job runs `codex exec '$masterdevs-maintain'`
in that worktree. The limits in `.masterdevs/maintenance.json` decide how much each round may do.
