---
name: masterdevs-playbook
description: Curate the MasterDevs pattern and lesson Playbook by reviewing proposed and one-off candidates, promoting only what the user approves, merging duplicates, or pruning stale knowledge; also discovers, approves and grants exceptions to a repository's own approved patterns in .masterdevs/patterns/. Use only for explicit Playbook maintenance requests.
---

# MasterDevs Playbook

Resolve `PLUGIN_ROOT` as two directories above this skill. Resolve paths with `node "$PLUGIN_ROOT/scripts/codex-state.mjs" paths --json`. Run `node "$PLUGIN_ROOT/scripts/playbook.mjs" --playbook-dir "<playbookDir>" --status`. It lists the **proposed** candidates (seen twice or more, or behind a reported bug) by title. Recurrence only proposes: nothing reaches an agent without the user's yes.

For human review, present the proposed ones first, then group the rest by detection shape rather than wording, sum honest recurrence, and present at most ten groups ranked by recurrence and recent relevance. For each, recommend promote, reject, or edit. Promote what the user approves with `--promote --only "<title>"` (repeatable); it refuses a call that names nothing or a title that is not staged. Write by hand only a row the script reports as not promotable, or one the user edited. Never modify shipped seeds.

## Gold lane — re-anchor or retire

The gold lane holds curated examples a human captured with `$masterdevs-gold`. It has no candidate file
and no recurrence gate — a human chose the entry, which *is* the gate — so the only curation it needs
here is what to do when an entry stops matching the code it points at.

```
node "$PLUGIN_ROOT/scripts/gold.mjs" --validate --playbook-dir "<playbookDir>"
```

Every anchor line carries a **reason code in brackets**. Branch on the code, not on the sentence: the
prose is for the user, the code decides your recommendation.

**Problems — the validator exits non-zero. Each is real staleness; act on it.** `FILE_GONE` (moved or
deleted since capture) and `RANGE_SHORT` (file now shorter than the recorded range) both mean re-anchor.
`SYMBOL_GONE` means re-anchor, or retire if the idea is gone too. A malformed entry lands here as well —
show the id and the field that failed.

**Skips — the validator stays clean. Nothing is wrong; report and stop.** `NOT_THIS_REPO` (you are in a
different repository than the entry describes), `BEHIND_ANCHOR` (right repository, checkout predates the
capture), `OUTSIDE_REPO` (the recorded path escapes the repository — fix the path, do not read the file).

**Never offer a skipped entry for retirement.** One machine's lane is shared by every repository that
machine visits, so an entry naming a common path would otherwise be offered for deletion from any
unrelated directory.

Offer three actions per problem entry: **re-anchor** (update path, symbol and sha, re-snapshot the
excerpt, re-run `--validate`), **retire** (delete the file, then `--reindex --scope <its scope>`), or
**leave it** with a stated reason. Recommend re-anchor by default — retiring is how a curated example is
lost, and a moved file is the commonest cause of a red line.

This mode is a presentation layer over `gold.mjs`. Never re-implement rot detection, never run
`playbook.mjs` for it, and never stage a gold candidate.

## Send a promoted pattern or lesson upstream

A learned row is worth more than one machine. When the user wants one shared, follow
`$PLUGIN_ROOT/references/upstream-submit.md` — the same mechanism `$masterdevs-gold` uses for its
**public** destination, so the scrub gate and the throwaway-clone rule are written once. Only a
**promoted** row is eligible; a candidate has not passed the gate.

The gold lane is written only by `$masterdevs-gold`, and the two modes above are its only curation
surface here.

## Record a bug that escaped

A defect found after a run finished got past every step of the loop. Record it, so the next run learns from it. Settle four things, each with a recommendation, and show them back before writing: what went wrong (one sentence, no file or symbol names); its type (`logic`, `edge-case`, `data`, `integration`, `concurrency`, `performance`, `security`, `ui`, `requirements`, `other`); the step that should have caught it (`interview`, `design`, `plan`, `implement`, `tests`, `review`, `verify`, or `none`); and, optionally, the one lesson that would have caught it and its lane (`correctness` by default).

```
node "$PLUGIN_ROOT/scripts/playbook.mjs" --playbook-dir "<playbookDir>" --record-escape --type <type> --missed-by <step> --summary "<what went wrong>" [--lens <lane> --lesson "<the lesson>"]
```

It adds one line to `escapes.jsonl` and, with a lesson, stages it as proposed — it never writes a promoted lane. Ask whether to promote it now (recommend yes: the user just settled its wording) and on yes run `--promote --only "<the lesson>"`. Tell the user that the wording they approve is the wording every later agent reads. Leave the lesson off when it only restates this one bug. `--status` shows where bugs got through, by step and by type.

## Repository patterns (`.masterdevs/patterns/`)

A repository's own approved way to solve a recurring problem, one JSON file per pattern, committed with its code and read by the loop only when `.masterdevs/harness.json` turns on `patterns`. Every command is in the header of `$PLUGIN_ROOT/scripts/patterns.mjs`. Only an `approved` pattern carries authority.

- **Discover:** read representative code, tests, decision records and review findings; group the ways the code solves one problem; write one `proposed` file per group worth a rule, with each approach found under `alternatives` and the one you recommend. Propose a few high-value ones grounded in this code. Never write `approved`: how often code does something is not approval.
- **Approve, reject, deprecate:** show `patterns.mjs show <id>`, recommend, and on the user's explicit answer run `patterns.mjs status <id> <status> --by "<the user>"`. A new version raises `version` and starts again at `proposed`.
- **Exception:** `patterns.mjs except <id> --scope <glob> --reason … --alternative … --impact … --by "<the user>" --expires <date>`. When it answers `reconsider`, recommend revising the pattern; never change it on that basis alone.
- **Check:** `patterns.mjs validate`, and present each problem with a fix.
- **Make a constraint executable:** when a tool the repository already runs can check a mandatory constraint, or a recurring lesson is one such a tool could catch, propose `.masterdevs/rules/<id>.json` with the command, how to read its output, and a passing and a failing example from this code. Set the constraint's `check` to the rule id and run `$PLUGIN_ROOT/scripts/fitness.mjs validate --examples` (its header has the shape). A rule blocks only once its pattern is approved. Run `fitness.mjs baseline --rule <id> --by "<the user>"` only on the user's explicit answer.

Tell the user to commit `.masterdevs/patterns/` and `.masterdevs/rules/`: a pattern changes in review, like the code it governs.

Report promoted, rejected, merged, pruned, and recorded entries by count and name.
