---
name: playbook
description: "Curate the masterdevs Playbook: review staged pattern and lesson candidates with their provenance, promote or reject them, add a confirmed pattern directly, and prune stale or bloated entries. Also discovers, approves and grants exceptions to a repository's own approved patterns in .masterdevs/patterns/. Invoke as /masterdevs:playbook. This is the ONLY gate through which candidates become promoted knowledge that agents load."
---

# /masterdevs:playbook — curate the self-learning knowledge base

You maintain the Playbook's integrity. Learned knowledge is **gated**: a candidate becomes promoted (loaded by engineers/architects) only when the user says yes here. Recurrence ≥2 makes a candidate **proposed** — first in line for the user's look — never promoted on its own: how often agents repeated something is not evidence that it is right. An ungated promotion is a standing prompt injection into every future agent — treat promotion as a security-relevant action.

## Step 0 — Resolve `PLAYBOOK_DIR`
`${CLAUDE_PLUGIN_DATA}/playbook` if it resolves, else `~/.claude/plugins/data/masterdevs/playbook`.

## Step 1 — Always start here: what is proposed

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/playbook.mjs --playbook-dir "$PLAYBOOK_DIR" --status
```

It lists the proposed candidates by title. Present those first in mode 1, each with your recommendation, so one word from the user settles each.

**Promote with the script, by title, and only what the user approved:**

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/playbook.mjs --playbook-dir "$PLAYBOOK_DIR" --promote --only "<title>" [--only "<title>" …]
```

It refuses a call that names nothing, and a title that is not staged — so a typo promotes nothing. A pattern candidate without the `Intent` / `Reach for when` / `Skip when` fields is reported as not promotable; write that one row by hand (mode 1), with the user's wording.

## Modes (ask the user which, or infer from their request)

### 1. Review candidates (default)

Read every `patterns/<domain>/candidates.md` and `lessons/<lens>.candidates.md`.

**Triage before you present.** There can be hundreds — 229 accumulated before promotion was ever automated, and marching through them one by one is not a review, it is an endurance test. So:

1. **Group by what they actually describe**, not by wording. Near-identical entries written differently are the normal case, because agents used to append instead of bumping. A group of three separate write-ups of one pattern *is* a recurrence-3 pattern — merge them, sum the sightings, and it is now proposed.
2. **Rank groups by sightings, then by how often that area appears in the recent run history.** A pattern in code nobody touches is not worth loading into every future agent.
3. **Present the top ~10 groups**, each in three lines: what it detects, where it was seen and how often, and your recommendation (promote / reject / needs-an-edit). Then ask. Offer the next batch after.
4. **Say plainly what you skipped and why** — "142 singletons in areas untouched since July, left staged." Silent truncation reads as completeness.

For each presented candidate, let the user **promote**, **reject**, or **edit-then-promote**.
- On promote: run `--promote --only` (Step 1) for it. Only when the script reports it not promotable, or the user edited it: append a compressed row/entry to the promoted `catalog.md` / `lessons/<lens>.md` in the required format (patterns: `| Pattern | Intent | Reach for when | Skip when |` — the column is `Pattern`, matching every shipped catalog and the header `playbook.mjs` writes; ≤~30 words/cell, no prose, no code samples; lessons: one `**Lesson** — … **Seen:** … **Why:** …` entry). Then remove it from the candidates file.
- On reject: remove it from candidates (optionally note why, to avoid re-staging).

### 2. Add a pattern directly (human-confirmed)
When the user says e.g. "when you see X, that's chain-of-responsibility — add it": write it straight to the right domain `catalog.md` as human-confirmed — the user's words are the yes. Keep the density format.

### 3. Prune
- Flag catalog files exceeding ~150 lines and lessons lanes that have grown noisy.
- Remove stale, superseded, or never-triggered entries the user confirms. Density is a feature — a bloated catalog stops firing.

### 4. Merge duplicates

Agents now bump an existing candidate's count instead of appending a new one, but the backlog written before that rule is full of the same lesson recorded several times under different headings. Merging them is not housekeeping — **recurrence is what proposes**, so three separate write-ups of one pattern currently look like three one-offs and none of them is ever put in front of the user. Merge on the shape being detected, keep the clearest wording, and carry every provenance line across so the summed count is honest.

### 5. Gold lane — re-anchor or retire (additive)

The gold lane holds curated examples a human captured with `/masterdevs:gold`. It has no candidate file
and no recurrence gate — a human chose the entry, which *is* the gate — so the only curation it needs
here is what to do when an entry stops matching the code it points at.

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/gold.mjs --validate --playbook-dir "$PLAYBOOK_DIR"
```

Every anchor line carries a **reason code in brackets**. Branch on the code, not on the sentence — the
prose is there for the user, the code is what decides your recommendation.

**Problems (the validator exits non-zero). Each one is real staleness — act on it.**

| Code | What happened | Recommend |
|---|---|---|
| `FILE_GONE` | the file was moved or deleted since capture | re-anchor to its new path |
| `SYMBOL_GONE` | the file is still there, the symbol is not | re-anchor, or retire if the idea is gone too |
| `RANGE_SHORT` | the file is now shorter than the recorded line range | re-anchor to the current range |

A **malformed entry** also lands here — show the id and the field that failed.

**Skips (the validator stays clean). Nothing is wrong. Report and stop.**

| Code | What happened | Recommend |
|---|---|---|
| `NOT_THIS_REPO` | you are in a different repository than the entry describes | nothing — say so in one line |
| `BEHIND_ANCHOR` | the right repository, but this checkout predates the capture | nothing — a newer checkout will judge it |
| `OUTSIDE_REPO` | the recorded path escapes the repository | fix the path; do not read the file |

**Never offer a skipped entry for retirement.** A lane on one machine is shared by every repository that
machine visits, so an entry naming a common path would otherwise be offered up for deletion from any
unrelated directory. The validator does not fail on these, and neither should you.

Offer three actions per problem entry:

1. **Re-anchor** — update the anchor's path, symbol and sha, re-snapshot the excerpt from the file as it
   is now, and re-run `--validate`.
2. **Retire** — delete the entry file, then
   `node ${CLAUDE_PLUGIN_ROOT}/scripts/gold.mjs --reindex --scope <its scope>`.
3. **Leave it** — with a stated reason, so the next pass knows why it is still red.

Recommend **re-anchor** by default. Retiring is how a curated example is lost, and a moved file is the
commonest cause of a red line here.

This mode **shells out to `gold.mjs`** and is a presentation layer over that one detector. It never
re-implements rot detection, never runs `scripts/playbook.mjs`, and never stages a candidate.

### 6. Send a promoted pattern or lesson upstream (additive)

A learned row is worth more than one machine. When the user wants one shared, follow
`${CLAUDE_PLUGIN_ROOT}/references/upstream-submit.md` — the same mechanism `/masterdevs:gold` uses for
its **public** destination, so the scrub gate and the throwaway-clone rule are written once.

Only a **promoted** row is eligible. A candidate has not passed the gate, and passing it is what modes 1
and 2 above are for.

### 7. Record a bug that escaped

A defect found **after** a run finished — by the user, a reviewer, or production — got past every step
of the loop. That is the strongest evidence the Playbook can get, and the loop cannot see it unless it
is recorded here. Settle four things, each with your recommendation, and show them back before writing:

| Field | Values |
|---|---|
| **What went wrong** | one sentence, in the user's words — no file or symbol names |
| **Type** | `logic`, `edge-case`, `data`, `integration`, `concurrency`, `performance`, `security`, `ui`, `requirements`, `other` |
| **The step that should have caught it** | `interview`, `design`, `plan`, `implement`, `tests`, `review`, `verify` — or `none` when no step reasonably could |
| **The lesson** (optional) | the one rule that would have caught it, written so it applies to the next feature too — and the lane it belongs to (`correctness` by default) |

On the user's yes:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/playbook.mjs --playbook-dir "$PLAYBOOK_DIR" --record-escape \
  --type <type> --missed-by <step> --summary "<what went wrong>" [--lens <lane> --lesson "<the lesson>"]
```

It adds one line to `escapes.jsonl` and, with a lesson, **stages** it as proposed — a bug that got
through is the strongest evidence there is, so it does not wait for a second sighting. Then ask whether
to promote it now (recommend yes: the user just settled its wording), and on yes run `--promote --only
"<the lesson>"`. Say plainly that the wording they approve is the wording every later agent reads. A
lesson that only restates this one bug is not worth loading: leave `--lesson` off and record the bug alone.

`--status` then shows where bugs got through, by step and by type. One entry proves little. A step
whose count keeps growing is the step to improve — say so when you see it.

### 8. Repository patterns (`.masterdevs/patterns/`)

A repository's own approved way to solve a recurring problem, one JSON file per pattern, committed with
its code. The feature loop reads them only when the repository's `.masterdevs/harness.json` turns on
`patterns`. Shape and example: `docs/HARNESS.md` in the plugin repository; every command is in the
header of `${CLAUDE_PLUGIN_ROOT}/scripts/patterns.mjs`. Only an `approved` pattern carries authority.

- **Discover.** Read representative code, tests, decision records and recent review findings. Group the
  ways the code solves one problem. For each group worth a rule, write **one** `proposed` file: the
  problem, each approach found (`alternatives`, each with references, strengths and weaknesses), and the
  one you recommend as canonical, with its constraints. Propose a few high-value ones grounded in this
  code, not generic advice. How often the code does something is not approval: never write `approved`.
  History starts `{"version": 1, "status": "proposed", "by": "discovery", "at": "<date>"}`.
- **Approve, reject, deprecate.** Show `patterns.mjs show <id>`, recommend, and on the user's explicit
  answer run `patterns.mjs status <id> <status> --by "<the user>"`. A new version is an edit that raises
  `version` and starts again at `proposed`.
- **Grant an exception.** `patterns.mjs except <id> --scope <glob> --reason … --alternative … --impact …
  --by "<the user>" --expires <date>`. If it answers `reconsider`, say so: several exceptions to one rule
  suggest the rule is wrong. Recommend a revision; never change the pattern on that basis alone.
- **Check.** `patterns.mjs validate` reports broken references, renamed symbols, expired exceptions,
  impossible lifecycle moves and unknown related patterns. Present each with a fix.
- **Make a constraint executable.** When a tool the repository already runs can check a mandatory
  constraint (a linter rule, an import checker, a query-count test), or a lesson keeps recurring that such
  a tool could catch, propose `.masterdevs/rules/<id>.json`: the command, how to read its output, and a
  passing and a failing example from this code. Set the constraint's `check` to the rule id, and run
  `fitness.mjs validate --examples` (`${CLAUDE_PLUGIN_ROOT}/scripts/fitness.mjs`; its header has the
  shape). A rule blocks only once its pattern is approved. Accepting today's violations as known debt is
  the user's call: run `fitness.mjs baseline --rule <id> --by "<the user>"` only on their explicit answer.

Then tell the user to commit `.masterdevs/patterns/` and `.masterdevs/rules/`: a pattern changes in
review, like the code it governs.

## Rules
- **Never** promote without the user's yes. Recurrence only proposes. Show what you will write before writing it.
- **Never** modify the shipped seeds under `${CLAUDE_PLUGIN_ROOT}` — only the data-dir Playbook.
- Preserve the file headers and `[seed vN]` markers.
- The **gold lane** is written only by `/masterdevs:gold`. It has no candidate lane and no recurrence
  gate, and mode 5 is its only curation surface here.
- Report what changed: promoted, rejected, pruned — counts and names.
