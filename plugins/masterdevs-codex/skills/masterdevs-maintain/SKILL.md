---
name: masterdevs-maintain
description: Pay down accumulated code debt apart from feature work, one small checked change at a time — scan, keep an inventory of debt with evidence, fix the most valuable low-risk item, and deliver it as a small maintenance branch or pull request, pausing when reviewers are busy. Use for `scan <mode>`, `next`, `health`, or a scheduled maintenance round.
---

# MasterDevs maintain

Maintenance is not a feature stage: it finds debt that costs something now and fixes the most valuable low-risk item without changing behavior. No new features, no speculative optimization, no migration nobody approved. Run it only when `.masterdevs/harness.json` sets `capabilities.maintenance`; the limits are in `.masterdevs/maintenance.json`.

Resolve `PLUGIN_ROOT` as two directories above this skill and create a run with `node "$PLUGIN_ROOT/scripts/codex-state.mjs" init --json` for each quality pass. `M` is `node "$PLUGIN_ROOT/scripts/maintenance.mjs"`. Work from a clean checkout of the target branch that no feature work uses (a dedicated worktree, or a fresh clone); `$M next` refuses any other branch.

With no argument, run one round: scan `hotspot`, the next task, then health.

Before a task, bring the inventory up to date: for each item under `review.waiting` in `$M health` with a pull request, read its state with `gh pr view` and record `$M record --id <id> --outcome merged`, or `rejected --reason`. A reverted maintenance change is `--outcome reverted --reason`.

**Scan** — `$M scope --mode <full|recent|module|hotspot|recurring|deprecated> [--path <glob>]` prints the files (most-changed first), how many the limit left out (say it), and a brief. Follow the **Quality** section of [../masterdevs-feature/references/feature-loop.md](../masterdevs-feature/references/feature-loop.md) with evaluate only, with those files as they stand (not a diff) as the change and the brief as the intent. Save the result as `changes.json` in the run, then `$M ingest --file <run>/changes.json`.

**Next** — `$M next`. `none`: nothing to do. `pause` (exit 1): give the reasons; nothing was started. `fix`: continue. Always list `proposals` — debt above the risk allowance, a project for a person: recommend `$masterdevs-plan` for its target design, steps, compatibility, verification and rollback — and `skipped`, one line each.

**Fix** — `git switch -c maintenance/<task.id> <task.base>`. Follow the **Quality** section with `task.scope` as the change, `task.brief` as the intent, and only `task.focus` checked: if the code no longer has it, there are no findings. Save `changes.json`, then `$M settle --id <task.id> --run-dir <run>`; anything but `fixed` ends the round (report it, delete the branch). With `capabilities.structure`, run `structure.mjs diff --base <task.base> --out <run>/structure --standalone`. Commit on the branch as `maintenance: <task.deficiency>`. Fetch the target and run `$M ready --id <task.id>`: `stale` means rebase, then repeat the check evaluate only (the suite passes and the deficiency is gone), or, if the rebase conflicts, `record --outcome dropped --reason`; `too-big`, `out-of-scope` or `empty` means `dropped`, never delivered.

**Deliver** — `$M describe --id <task.id> --run-dir <run> --out <run>/pull-request.md`. With `deliver: "pull-request"`, push the branch, open a pull request labelled `maintenance` with that body, and `record --outcome delivered --pr <url>`; with `branch` (the default), record `delivered` and give the branch name. Never merge.

**Health** — `$M health --out <run>/health.md`. Report it with `$PLUGIN_ROOT/references/reporting.md`: new, resolved and outstanding debt, hotspots, deprecated patterns in use, review outcomes and reasons, regressions and cost. No single quality score. Each `prevent` line is a proposal a person approves through `$masterdevs-playbook` or the repository's rules.

To schedule rounds, run `codex exec '$masterdevs-maintain'` from cron in the maintenance worktree.
