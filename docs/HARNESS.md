# Optional capabilities: the shared base

The feature loop can do more than build a feature: check quality on its own, enforce approved
patterns, run architecture checks, and so on. Each of these is **off** until a repository turns it on.
A repository with no configuration runs the loop exactly as before. The one exception is the decision
review, which is **on** unless a repository sets `"decisions": false`.

This note describes the base every such capability builds on, and lists each capability with the one
place it connects to the loop.

## The loop today

Research → Plan (stop for approval) → Implement → Refactor → Verify ∥ Review → Iterate → Polish.

| Part | Where it lives | Reads or writes |
|---|---|---|
| Order of steps, retries, outcome | `workflows/feature-loop.js` (plain JavaScript, no file access) | agent results only |
| What each agent is told | `agents/*.md`, and the prompts in `feature-loop.js` | — |
| Run documents | `scripts/run-artifacts.mjs` | `requirements.json`, `plan.json`, `gate.json`, `changes.json` |
| Checks that need no model | `scripts/preflight.mjs`, `scripts/hygiene.mjs`, `scripts/harness.mjs` | `.masterdevs/*.json` in the target repository |
| Learned knowledge | `scripts/playbook.mjs`, `scripts/gold.mjs` | the Playbook directory; a person approves each promotion |
| The repository's own rules | `scripts/patterns.mjs`, `scripts/fitness.mjs` | `.masterdevs/patterns/`, `.masterdevs/rules/` in the target repository |
| Decision review | `scripts/decisions.mjs`, `scripts/decisions-page.mjs` | `plan.json`, `decisions.json` in the run directory |
| Structural review | `scripts/structure.mjs` | `.masterdevs/extractors/` in the target repository; `structure/` in the run directory |
| Design conformance | `scripts/conformance.mjs`, `references/conformance.md` | `plan.json`, `decisions.json`, pinned patterns; `conformance/` in the run directory |
| Maintenance | `scripts/maintenance.mjs`, `skills/maintain/` | `.masterdevs/maintenance.json` in the target repository; the inventory in the git directory |
| Review pages | `scripts/page.mjs`: escaping, theme, Mermaid diagrams, sending answers back | — |
| Codex | `plugins/masterdevs-codex/` runs the same loop as skills; shared scripts are byte-identical copies | same files |

A workflow script cannot read files, so anything that must be checked without a model is a script
the skill runs before or after a workflow call.

## The base: `scripts/harness.mjs`

**One configuration file**, `.masterdevs/harness.json` in the target repository:

```json
{ "version": 1,
  "capabilities": { "quality": false, "patterns": false, "fitness": false, "decisions": false,
                    "structure": false, "conformance": false, "maintenance": false },
  "protected": ["tests/acceptance/**", ".github/workflows/**"] }
```

Every key is optional, and an unknown key is an error, so a typo cannot quietly turn a capability off.
Rules that belong to one codebase (its frameworks, its business rules) go in that repository's
`.masterdevs/` directory, never in this plugin.

**Protected files.** `.masterdevs/**` is always protected, so an agent cannot rewrite the rules it is
checked against. A repository adds its acceptance tests and verification commands. The engineer is told
to leave them alone, and after the build `harness.mjs protected` lists each one that changed anyway.
A file that an approved plan step names is not reported: approving the plan was the permission.

**The execution record**, `execution.json` in the run directory: the starting revision, the
configuration version, a status, and checkpoints. A checkpoint stores the commit and a fingerprint of
the whole worktree, uncommitted files included. The loop's outcome sets the status; `not-proven` is
recorded as `needs-attention`, never `completed`.

**Record shapes.** Each record has a `schema` field such as `"verification/1"`. A reader accepts fields
it does not know, so a newer writer does not break an older reader. A change to what an existing field
means needs a new version number. Shapes are added when a capability first needs them:

| Shape | Added by | Holds |
|---|---|---|
| `execution/1` | this base | id, capability, starting and current revision, status, checkpoints |
| `evidence/1` | this base | where the fact came from, the revision, the observation, confidence |
| `verification/1` | this base | which check, the revision, the outcome, its evidence, baseline comparison |
| `pattern/1` | `patterns` | id, version, status, scope, problem, constraints (each says how it is checked), references, owner, approval history |
| `exception/1` | `patterns` | which pattern and version, where, why, the alternative, its impact, who approved it, when it expires |
| `decision/1` | `decisions` | one decision's review state: who chose which option, against which revision, and its history |
| `rule/1` | `fitness` | id, version, severity, mode, scope, the command that checks it, how to read its output, remediation, examples |
| `extractor/1` | `structure` | id, the command that extracts one revision's structure, the files it covers, paths to link in |
| `snapshot/1` | `structure` | one revision's tree, the extractor settings, each extractor's outcome, the parts, links and limitations found |
| `requirement/1` | `conformance` | one checkable part of the approved design: where it came from, what must and must not be there, the variation allowed, its scope, how it is checked, whether it is mandatory |
| `debt/1` | `maintenance` | one item of accumulated debt: its cause, files, evidence, severity, confidence, effort, risk, status, when it was first and last found, and what runs and people did with it |
| `conformance/1` | `conformance` | one check of the code against the design: the design and code revisions, each requirement's status with evidence, unexpected changes, conflicts, gaps, the outcome |

**Missing evidence is never success.** `overallOutcome` gives `passed` only when at least one check ran,
every required check passed, and each passed check carries evidence. Otherwise it says which check
fell short and why: `unavailable`, `skipped`, `uncertain`, `failed` or `error`.

## Capabilities

| Flag | What it adds | Where it connects |
|---|---|---|
| — | the base above | `harness.mjs record` after each workflow call; `harness.mjs protected` after the build |
| `patterns` | The repository's approved patterns. The Architect matches them for the files it plans to touch and pins each one it follows at its version; a departure from a mandatory constraint goes to the plan stop. The engineer keeps the pinned constraints; the reviewer and the quality check cite pattern ids. Only a person moves a pattern to `approved`, and only through `/masterdevs:playbook`. | Architect, build, review and quality prompts in `feature-loop.js`; pins in `plan.json`; `patterns.mjs pins` before the build |
| `decisions` | The Architect lists the few consequential choices in the plan, each with options, evidence and diagrams. A person reviews those one at a time on a page instead of reading every step; changing one sends one line to the Architect, and only the decisions that rest on a changed one reopen. The build does not start while a required decision is open, and every build agent and the reviewer get the approved choices. | Architect prompt and a build guard in `feature-loop.js`; `decisions.mjs` at the plan stop; the approved choices travel in the manifest |
| `fitness` | The repository's architecture rules, each run by a tool the repository already has. Every agent that changes code runs them on its files before it returns; Verify reports a blocking failure as a failure; the skill runs them once more on the whole change after the build. | Engineer and Verify prompts in `feature-loop.js`; `fitness.mjs run --since build` after the build |
| `structure` | A map of the finished change for its reviewer: the repository's extractors read the base and the head on their own, and the change is grouped into review units by plan step or by the links between parts, with risk, diagrams and the source of every claim. The reviewer agent uses it high risk first; the person gets a page and a pull request summary. | Reviewer prompt in `feature-loop.js`; `structure.mjs diff --since build` after the build |
| `conformance` | A check that the built code keeps the design a person approved: the plan's decisions and the pinned patterns become requirements, repository rules settle what they can, and a fresh reviewer judges the rest from the code. Safe fixes go to quality batches; every other deviation, anything it could not verify, and every unplanned consequential change goes to a person. | Conform agent in `feature-loop.js` after Polish, before Quality; `conformance.mjs record --since build` after the build |
| `maintenance` | Separate maintenance rounds, never a feature stage: scans keep an inventory of debt with evidence, and one small low-risk item at a time is fixed by the quality pass on its own branch and delivered for review — paused when reviewers are busy, during a freeze, or when the change would touch active feature work. | `/masterdevs:maintain`; `maintenance.mjs`; `files` and `focus` on a quality-only `feature-loop.js` call |
| `quality` | An independent quality check of the finished code, then fix batches of up to 3 findings. A reviewer who did not write a fix checks it; a fix that is not accepted is undone with `harness.mjs restore`. Nothing is committed. Also runs on its own as `/masterdevs:review fix`. | In `feature-loop.js`, in place of Polish; rubric and fix rules in `references/quality.md`; framework rules in the repository's `.masterdevs/quality/` |

## Approved patterns

One file per pattern, `.masterdevs/patterns/<id>.json`, committed with the code it governs:

```json
{ "schema": "pattern/1", "id": "cursor-pagination", "version": 1, "name": "Cursor pagination",
  "category": "api", "status": "approved", "scope": ["src/api/**"],
  "problem": "List endpoints can return more rows than one response should carry",
  "appliesWhen": ["a list can grow past one page"], "notWhen": ["a fixed, small lookup table"],
  "constraints": [
    { "id": "CP1", "rule": "Page with an opaque cursor, never an offset", "mandatory": true, "check": "judgment" },
    { "id": "CP2", "rule": "Cap the page size at 100", "mandatory": false, "check": "page-size test" } ],
  "prohibited": [{ "approach": "offset paging", "consequence": "rows skip or repeat while data changes",
                   "instead": "a cursor on a stable sort key", "detect": "an OFFSET in a list query" }],
  "alternatives": [{ "approach": "offset paging", "strengths": "simple", "weaknesses": "unstable under writes" }],
  "references": [{ "path": "src/api/orders.js", "symbol": "listOrders", "why": "the cursor is opaque and stable" },
                 { "path": ".masterdevs/gold/cursor-paging.md", "why": "the curated example" }],
  "related": [], "conflicts": ["bulk-export"], "owner": "api team",
  "history": [{ "version": 1, "status": "proposed", "by": "discovery", "at": "2026-01-01" },
              { "version": 1, "status": "approved", "by": "<a person>", "at": "2026-01-05" }] }
```

- **Lifecycle:** discovered → proposed → approved or experimental → deprecated or superseded; rejected
  ends it. A new version raises `version` and starts again at `proposed`. How often code does something
  never approves it.
- **Precedence:** of two matched patterns that conflict, the one whose scope is narrower for the files
  governs; equal scopes go to a person. A live exception, for the current version, permits a departure in
  its scope; two or more exceptions to one pattern prompt a person to reconsider it.
- **Examples** are references, never copies: a reference may point at code or at a gold entry.
- **Checks:** `patterns.mjs validate` reports broken references, renamed symbols, expired exceptions and
  impossible lifecycle moves. A constraint whose `check` names a rule in `.masterdevs/rules/` is run by
  `fitness`; `judgment` means a reviewer decides.

## Decision review

The Architect writes `decisions` in `plan.json`; `scripts/decisions.mjs` keeps their review state in
`decisions.json` beside it. It is on by default; `"decisions": false` in `.masterdevs/harness.json`
turns it off. There is no new stop: the review is the plan stop. The page says first
what to do and whether anything blocks the build, then lists each question with its recommended answer,
an Approve button and a Change button; reasons, options and diagrams fold under each question.

- **Classes:** `required` blocks the build until a person decides; `recommended` goes with its
  recommendation unless a person changes it; `inherited` is settled by an approved pattern and asks nobody;
  `delegated` is the engineer's call inside its constraints; `informational` asks nothing. A routine
  feature with no required decision needs no review.
- **Answers:** approve, choose another option, approve with constraints, propose another option, ask a
  question, ask for a redesign, delegate, defer, reject, or comment. A comment is never an approval, and a
  draft changes nothing. An answer to an older revision of a decision is refused.
- **Revisions:** an answer that changes the plan becomes one line for the Architect, sent through the
  plan stop's existing edit path. After the new plan, `sync` keeps every approval that still holds. A
  decision whose chosen option changed reopens, and so does every decision that rests on it; nothing else.
- **Contradictions** stop the build: dependencies in a circle, a dependency that is not in the plan, a
  settled decision that rests on a rejected or deferred one, and two chosen options that exclude each other.
- **The page:** `decisions.mjs page` draws it from the two files: an overview, counts, one question at a
  time with its context, today's behavior, diagrams, options, recommendation and evidence. A Claude
  artifact sends the answers to the session; a local page (`--standalone`, for Codex) copies them for
  pasting. Diagrams are Mermaid source drawn from structured parts, each naming its file and symbol.
- **Handoff:** `decisions.mjs handoff` gives the build each chosen option, its constraints, the options
  it must not build, delegated choices and how each is verified. The review is measured by the number of
  decisions answered and the review minutes, not the plan's length.

## Architecture rules

One file per rule, `.masterdevs/rules/<id>.json`. There is no rule language: a rule names a command the
repository already runs and says how to read its result.

```json
{ "schema": "rule/1", "id": "no-db-in-views", "version": 1, "name": "Views never query the database",
  "category": "architecture", "severity": "high", "mode": "new", "scope": ["src/views/**"],
  "command": "npx eslint --format unix {files}", "adapter": "lines",
  "remediation": "Call a service in src/services/ instead.",
  "examples": { "pass": ["src/views/list.js"], "fail": ["tests/fitness/bad-view.js"] } }
```

- **Reading the result:** `lines` (the default) counts each output line shaped `path:line: message` as one
  violation, and `linePattern` changes that shape; `exit` counts a non-zero exit as one. `{files}` becomes
  the changed files in scope. Exit 127 is `unavailable`; a non-zero exit that names no violation is `error`.
- **Authority comes from a pattern.** A rule blocks only when an `approved` pattern names it in a
  mandatory constraint (`"check": "no-db-in-views"`). That pattern supplies the owner, the approval and the
  exceptions. Any other rule is advisory at most, whatever its `mode` says, so a rule proposed from
  recurring review findings informs and never blocks until a person approves the pattern behind it.
- **Modes:** `observe` records, `advisory` reports, `new` fails a violation not in the baseline, `worsening`
  fails a file that has more violations than its baseline, `enforce` fails any violation.
- **Baseline:** `.masterdevs/rules/baseline.json` holds the violations a person accepted as known debt,
  by file and message so an edit above a line does not make it new. Only `fitness.mjs baseline --by` writes
  it. A `critical` rule has no baseline.
- **Output:** one `verification/1` record per rule, with `kind: "deterministic"`, the mode, the new, known,
  excepted and resolved counts, the remediation and the command to re-run it.
- **Checks:** `fitness.mjs validate --examples` runs each rule on its own examples: a passing example with a
  violation is a false positive, and a failing example with none is a rule that cannot fail.

## Structural review

`scripts/structure.mjs` shows what a change does to the shape of the code — parts, links, contracts —
grouped by purpose. It complements the diff and never replaces it.

- **Extraction belongs to the repository.** Each `.masterdevs/extractors/<id>.json` names a command the
  repository already has (an AST script, framework metadata, a schema dump) that writes the parts, links and
  limits it found to `{out}`. The plugin knows no language. The command runs in a clean copy of each
  revision, so the base is extracted on its own, never rebuilt from the diff. `{repo}` is the live checkout,
  for installed tools; `links` symlinks paths such as `node_modules` into the copy. A revision's snapshot is
  cached under `.git/masterdevs/snapshots/` by tree and extractor settings; a failed extraction is not cached.
- **Comparison:** parts match by id. A removed and an added part with the same `fingerprint` are one rename
  or move, with that evidence. Links are compared after renames, and a link whose attributes changed (a
  workflow step's `order` or `parallel` group) is one modified link.
- **Risk is consequence, not size.** High: can break a caller or stored data (a removed response field, a
  new required input, a changed method, path, type or auth, a field made not nullable, a removed model or
  API), touches security, is hard to reverse, disables a test, edits a protected file, or is outside the
  plan. Tests, fixtures and renames that keep the body are low, however many lines they have.
- **Plan status:** with a plan, a change in a file a step names is `expected`; a test beside it is
  `permitted detail`; anything else is `unexpected`, and so is a new link to an unplanned part. Without a
  plan, everything is `unclassified`. Approved exceptions and contradictions with decisions belong to design
  conformance.
- **Units:** one per plan step, then the rest joined by the links between parts. Each has a purpose, risk,
  the changes with their base and head lines, focused diagrams (a model diagram with removed and new links
  in place, a workflow's order before and after, the changed links), verification from the plan step, and
  related decision ids. Tests and fixtures with no link to changed code are one low-risk unit.
- **Honesty:** the page and `structure.md` say which changed files no extractor covers, which extractions
  failed, and what the extractors could not resolve (dynamic imports, registration, generated code).
  Inferred links are drawn dashed and labelled. `--source-url` turns each source line into a link to the
  exact revision.
- **Measured** by review minutes and the material changes the reviewer says the page missed, recorded with
  `structure.mjs feedback --by`.

## Design conformance

`scripts/conformance.mjs` checks whether the built code keeps the approved design. It never changes the
design to match the code.

- **Requirements come from what a person approved.** Each decision gives one requirement for its chosen
  option (the other options are prohibited) and one per constraint. A delegated decision gives only its
  constraints, with any option inside them as a permitted variation. A deferred decision is advice. Each
  pinned pattern gives one requirement per constraint and one per prohibited approach; a pinned deviation
  is a permitted variation. Examples, evidence and options nobody chose are never requirements.
- **Deterministic checks first.** A requirement that names a repository rule is settled by that rule
  (`fitness.mjs`). Consequential changes no plan step names come from the structural review: a change to an
  API, data or a workflow, a breaking change, a security change, or a new link to an unplanned part.
- **The evaluator judges the rest** (`references/conformance.md`), reading the code and never the
  implementer's notes. `record` checks its answers: a status without evidence, a variation nobody allowed,
  an exception that does not cover the files, or a judgment made before the code in its scope changed again
  does not count.
- **Outcome:** `insufficient` when the design was not approved, there is nothing to check, or a mandatory
  requirement could not be verified; `deviates` for a mandatory deviation or any unexpected change;
  otherwise `conforms`. Not enough evidence is never conformance.
- **An exception to a decision is a new decision.** Only patterns have exceptions (`exception/1`).
- **History:** `conformance.json` keeps every run. `status` names the requirements a later change to the
  code or the design reopened.
- **Measured** by review minutes and the deviations the reviewer says the page missed, recorded with
  `conformance.mjs feedback --by`.
- **Limit:** a conflict between an approved choice and a pinned pattern is found by text only, when the
  choice names an approach the pattern prohibits.

## Maintenance

`scripts/maintenance.mjs` decides what a maintenance round looks at, what it works on next, and when it
stops. The finding, fixing and checking are the quality pass (`references/quality.md`), run on named files
as they stand (`files`) and, for a task, on one deficiency only (`focus`).

```json
{ "version": 1, "allowRisk": "low",
  "limits": { "openTasks": 2, "tasksPerWeek": 3, "files": 5, "lines": 200, "scanFiles": 40, "concurrent": 1, "tokensPerWeek": 0 },
  "hotspotDays": 90, "activeDays": 14, "exclude": ["vendor/**"],
  "freezes": [{ "from": "2026-12-20", "to": "2027-01-04", "reason": "release" }], "deliver": "branch" }
```

`.masterdevs/maintenance.json` in the target repository; every key is optional, and those are the defaults
(no freezes and no exclusions by default).

- **Scans:** `full`, `recent`, `module`, `hotspot` (files changed in the last `hotspotDays`), `recurring`
  (files of debt found more than once) and `deprecated` (files in the scope of a deprecated pattern). The
  most-changed files come first; a scan capped by `scanFiles` says how many it left out.
- **Inventory:** one `debt/1` item per cause, in the git directory, so every worktree shares it and it is
  never part of a change. A scan is told the known items in its files and reuses their ids. An item in the
  scanned files that is not found again is closed. Healthy code gives an empty scan and nothing to do.
- **Risk:** high for a fix the quality rubric does not allow without a person (interfaces, stored data,
  business rules, authorization, workflows, boundaries); moderate for consolidation, responsibilities,
  shared utilities and tests; else low. Above `allowRisk` (at most `moderate`) an item becomes a proposal
  for a person, with a plan written by the plan skill. It is never edited unattended.
- **Order:** severity × confidence × how often the files change × how often the debt was found again,
  divided by effort × risk. The parts are returned with the order. Nothing reports a single quality score.
- **Backpressure:** no new task during a freeze, while `concurrent` runs are in progress, while
  `openTasks` changes wait for review, after `tasksPerWeek` deliveries in 7 days, or past `tokensPerWeek`.
  An item is skipped when its files are above the `files` limit, are changed on a branch with commits in
  the last `activeDays`, or are held by another maintenance change.
- **Isolation:** a task starts only on a clean checkout of the target or a `maintenance/` branch, on its
  own branch from the target. Before delivery, `ready` compares the change with the latest target: a
  target that changed the task's files means rebase and check again; a change above the `files` or `lines`
  limit, outside the task's files (tests excepted), or empty is not delivered.
- **Lifecycle:** `settle` reads the fix run: fixed, already gone (closed), blocked by a failing baseline
  (not an attempt), or failed (put back; the second failure stops for a person). `record` keeps delivery,
  merge, rejection with its reason, and revert. A revert, two rejections of one kind of change, or new
  debt that would rework a maintenance change merged in the last 60 days stops for a person.
- **Delivery:** `describe` writes the pull request body: the debt, why now, the change, its scope, the
  behavior kept, verification, risk, the approved patterns it cites, and the structural review when one
  ran. `deliver: "branch"` (the default) commits on the maintenance branch and pushes nothing.
- **Health:** new, resolved and outstanding debt, hotspots, deprecated patterns still in use, recurring
  kinds of debt, review outcomes with reasons, regressions and cost, with proposals to prevent recurring
  debt through a pattern or a rule that a person approves.
- **Measured** by changes merged against the review load (`review.waiting`) and the regression count.

## Adding a capability

1. Add its flag to `CAPABILITIES` and keep the default `false`. Put it in `ON_BY_DEFAULT` only when it
   adds no new stop and no new cost a repository must agree to, as the decision review does.
2. Add any new record shape to `CONTRACTS`. Do not change an existing field.
3. Connect it at **one** point in the loop, and do nothing when the flag is off.
4. Add a scenario that proves the loop is unchanged with the flag off, and a mutation that proves the
   scenarios notice when the new rule breaks.
