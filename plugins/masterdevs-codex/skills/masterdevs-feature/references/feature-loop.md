# Codex feature-loop protocol

## Paths and state

`SKILL_DIR` is the directory containing the selected `SKILL.md`; `PLUGIN_ROOT` is two directories above it.

For a new feature run, execute:

```bash
node "$PLUGIN_ROOT/scripts/codex-state.mjs" init --json
```

Use the returned absolute paths for the run, requirements, plan, verification log, repository verification notes, and Playbook. Mutable state defaults to a stable repository-keyed directory under the system temp root, so it is shared by worktrees, stays inside the normal Codex sandbox, and never dirties the application worktree. A user may set an absolute writable `MASTERDEVS_DATA_DIR` when durable cross-repository learning is more important than zero-setup sandbox compatibility.

Before loading Playbook knowledge, see what waits for a person's yes, and read which optional capabilities this repository turned on:

```bash
node "$PLUGIN_ROOT/scripts/playbook.mjs" --playbook-dir "<playbookDir>" --status
node "$PLUGIN_ROOT/scripts/harness.mjs" config
```

If the first lists proposed candidates, say so in one line (`3 lessons wait for your yes in $masterdevs-playbook`); never promote them here. Keep the `capabilities` from the second for the whole run; exit code 2 means `.masterdevs/harness.json` is broken: show its message and stop. No JSON at all means the command did not run: say so and stop. Never go on with an empty or guessed `capabilities` object.

For a continuation, execute `codex-state.mjs latest --status awaiting-approval,running,needs-attention --json`, read its `requirementsPath`, `planPath`, and `run.json`, and resume that run. Do not silently resume a completed run.

## Documents are written once

Each subagent returns JSON, and **you save that JSON as returned** — no second, readable version. The next subagent reads the same files:

| File in the run directory | Holds |
|---|---|
| `requirements.json` | the Research result |
| `plan.json` | the plan |
| `gate.json` | what the plan stop reports: `claimChecks`, `criteriaIssues`, `assumptions`, `liveCheck` |
| `changes.json` | what was built: `outcome`, `changedFiles`, `results`, `environmentIssues`, `unresolvedBlocking`, `hygiene` |

A user may edit one of these files between turns. Reread it before the next step; the edit wins.

Record transitions with:

```bash
node "$PLUGIN_ROOT/scripts/codex-state.mjs" record --run-dir "<runDir>" --phase "<phase>" --status "<status>" --message "<short message>"
```

## 1. Interview

Read `$PLUGIN_ROOT/references/interview.md` and follow it. Skip only when the brief already states outcome, beneficiary, success, constraint, out-of-scope behavior, and verification data at roughly 95% confidence. Otherwise ask one question per turn with a guess attached. The confirmed seven-field intent is authoritative.

## 2. Preflight

Run `node "$PLUGIN_ROOT/scripts/preflight.mjs" --json`. Report warnings and ask whether to continue; never repair checkout state automatically. If clean, continue without another question.

## 3. Research

Delegate one read-only subagent to research the relevant code and turn the confirmed intent into:

```json
{
  "requirements": "settled, terse requirements",
  "researchNotes": "evidence from the code",
  "successCriteria": [{"name": "behavior", "kind": "happy|failure|edge", "check": "how to prove it"}],
  "verifyMethod": {"approach": "live or integration proof", "dataSource": "specific available data", "riskySteps": [],
                   "liveCheck": "required|none", "needs": [{"what": "an account, a record, a running service", "kind": "data|service|access", "status": "ready|prepare|missing", "how": "how the run gets it"}]},
  "openQuestions": [{"question": "…", "recommended": "the answer to take by default", "why": "…", "blocksPlan": false}]
}
```

- Every open question carries a recommended answer. Only a question whose two answers lead to **different plans** has `blocksPlan: true` and stops for the user; ask it with the recommendation attached, so one word accepts it. The rest are answered with the recommendation and shown at the plan stop as assumptions.
- `needs` names everything the live check requires. `prepare` means the run creates it before the build. `missing` means the run cannot get it.

The subagent must not reopen confirmed preferences. Blocking code contradictions stop for the user. Save the result as `requirements.json`.

## 4. Plan and criteria check

Run two read-only subagents in parallel:

1. An architect explicitly using `$masterdevs-architect`, given requirements, success criteria, relevant Playbook catalogs plus the `testing` catalog on every lens, the two gold lanes in precedence order — `<repoRoot>/.masterdevs/gold` (the team's, and it wins) then `playbook/gold` (this machine's) — telling it to read each lane's `INDEX.md` first and open only the entries whose index line matches, refactor backlog, and absolute output expectations. A lane that does not exist is normal, not an error.
2. A criteria checker looking only for contradictions, unreachable targets, and criteria that cannot be verified with the named data. It returns `{issues:[{kind,criteria,problem,evidence,soWhat}]}` where kind is `contradiction`, `unreachable-target`, or `unverifiable`.

Contradictions and unreachable targets stop before implementation. Unverifiable criteria become plan-gate caveats.

**Approved patterns** (only when `capabilities.patterns` is true). Tell the architect to run `node "$PLUGIN_ROOT/scripts/patterns.mjs" match --files <the files its steps touch> --text "<the problem>"` and read each match with `show <id>`. An approved repository pattern outranks the Playbook catalog and the gold lanes, and is never a reason to add structure the work does not need. It pins each pattern a step follows in `plan.patterns` as `{id, version, use, deviation}`; `deviation` is empty when the pattern is followed as written, else what departs and why. A matched exception permits a departure in its scope; a conflict whose `governs` is null is a deviation too. Nobody edits `.masterdevs/`.

**Decisions** (only when `capabilities.decisions` is true). Tell the architect to list in `plan.decisions` the choices a staff engineer should judge instead of reading every step — boundaries, data models, APIs, workflows and state, ownership, dependencies, persistence, transactions, errors, authorization, concurrency, performance, compatibility, migrations, verification, operations — after reading the related code. One question per decision, one decision for choices with a shared cause, and never a routine detail. Each decision is `{id, class, question, problem, why, existing, example, options, recommended, evidence, uncertainty, constraints, dependsOn, pattern, verify, diagrams, clarifications}`. `class` is `required` (costly to undo, evidence does not settle it), `recommended`, `inherited` (an approved pattern, named in `pattern`, settles it), `delegated` (any option inside the constraints is fine) or `informational`. Each option is real — today's behavior is one when viable — with `{id, summary, components, benefits, drawbacks, failureModes, operations, compatibility, complexity, excludes}`; `excludes` names a choice such as `"D2:B"` it cannot be built with. An option's `summary` starts with what it does in plain words, as a teammate new to this code would say it, and puts code names after, in backticks, in as many sentences as that takes. `recommended` is the option the steps are written on, never favored without evidence. Every decision that changes how data or calls move, or how the code is laid out, gets `diagrams` — `{title, kind: flow|sequence|state|entity, shows: "current" or an option id, nothing else, nodes: [{id, label, ref, change, inferred}], edges: [{from, to, label}]}` — always the recommended option, and today or another option when the difference is easier to see beside it, with only the parts that matter, each `ref` a file:symbol, and `inferred` on a part it did not read. A revision keeps each decision's id and answers a reviewer's question in that decision's `clarifications`.

Fact-check every architect `claim` with a separate read-only subagent. It must run the stated check or a better one and return `verified`, `refuted`, or `unverifiable` with evidence. If any claim is refuted, ask the architect for a **correction, not a new plan**: give it the plan and the refuted claims with their evidence, and it returns `{rewrite, steps: [{number, step}], claims}` as its skill describes. Use the correction only when `rewrite` is false, it has at least one step, each `number` is a step of the plan, and no number repeats: put each returned step in its place, keep every other step, keep the verdict of each claim that was not refuted, and fact-check only the new `claims`. In every other case ask the architect for the complete revised plan and fact-check all of its claims again. Allow one such pass, and no further automatic revisions.

Save the plan as `plan.json`, and save `{claimChecks, criteriaIssues, assumptions, liveCheck}` as `gate.json`, adding `patterns` from the plan when the capability is on.

## 5. Approval gate

Record `phase=Plan status=awaiting-approval`. Read `$PLUGIN_ROOT/references/reporting.md` and use its
**Plan previews** guidance. Choose the smallest useful form for this plan; sentences and diagrams
are optional. Include compact decision and verification notes and a link to `plan.json`.
Keep ordered implementation steps and complete acceptance criteria in the file. Name the real
verification data source, surface every unverifiable criterion or claim and any still-refuted claim,
and summarize verified claims by count. Mention a corrected claim only if it changed the proposed
design. A revision attempt alone does not establish that a refuted claim was resolved. Show each
assumption with the answer the plan was built on, as the recommendation, and each `missing` need of
the live check: the criteria that depend on it will end as not proven. Give a count of pinned patterns
followed as written, and show each one with a `deviation` as a decision, recommending the pattern
unless the reason holds.

**Decision review** (when `plan.decisions` is not empty). Run `node "$PLUGIN_ROOT/scripts/decisions.mjs" sync --run-dir "<runDir>"`; it keeps earlier answers that still hold. When its `byClass` has no `required` and no `recommended` decision and `contradictions` is empty, every decision is settled or for information: give the counts in one line and continue below. Otherwise, even when nothing blocks the build, run `decisions.mjs page --run-dir "<runDir>" --standalone` and give the user the path of `decisions.html` to open in a browser: approve or change each question, then **Copy answers** and paste them here. Save the pasted JSON as `<runDir>/answers.json` and run `decisions.mjs answer --run-dir "<runDir>" --file "<runDir>/answers.json" --by "<the user>"`. `refused` answers were given to an older version: ask again. Each `revise` line is one change for the architect, as an edit below; after it, run `sync` and `page` again. A draft (`final: false`) changes nothing. The plan is approved when `answer` or `decisions.mjs check` shows no `blocking` and no `contradictions`. On approval, give the engineer and the reviewers the output of `decisions.mjs handoff --run-dir "<runDir>"`: build each chosen option, keep its constraints, never build an option it rules out, decide a delegated choice inside its constraints, and report a departure as an escalation.

Ask the user to approve, edit, or reject. Stop the turn. Tell them that edits to `plan.json` are authoritative and that replying with `$masterdevs-feature continue` resumes implementation. Silence is not an answer.

When the user asks for changes, give the architect `plan.json` and every change as one line of text; it returns the complete revised plan. Fact-check it as in step 4, then stop again at this gate.

## 6. Implementation loop

On approval, reread `requirements.json` and `plan.json`; never rely on an earlier in-memory copy. With decisions, `decisions.mjs check --run-dir "<runDir>"` must exit 0 first; exit 1 goes back to the gate. Record `status=running`, and mark where the build starts in the run's execution record (`execution.json`: starting revision, checkpoints, status), so the check after the build sees exactly what it changed:

```bash
node "$PLUGIN_ROOT/scripts/harness.mjs" record --run-dir "<runDir>" --capability feature --checkpoint build
```

If `plan.json` pins patterns, run `node "$PLUGIN_ROOT/scripts/patterns.mjs" pins --plan "<runDir>/plan.json"`. Exit 1 names each pattern whose version or status changed since approval: tell the user, and recommend re-planning when the change touches a step.

**Prepare the live check first.** When `verifyMethod.needs` has an entry with status `prepare`, create it before any engineer starts. A need you cannot create becomes `missing`: tell the user at once, because the criteria that depend on it will end as not proven.

**Architecture rules** (only when `capabilities.fitness` is true). Every workspace-writing agent below — implement, refactor, verification fix, Polish, quality fix — runs `node "$PLUGIN_ROOT/scripts/fitness.mjs" run --files <the changed files, comma-separated>` before it returns. It fixes each record with `mandatory: true` that is not `passed`, using its `remediation`, and re-checks with its `rerun`; a fix that would depart from the plan is an escalation. A record with `mandatory: false` is advice. Nobody edits `.masterdevs/` to make a rule pass. The verifier runs the same command: a mandatory `failed` record goes in `failures`, and a mandatory `unavailable` or `error` record goes in `environmentIssues`.

Run at most two outer rounds. Only critical/high findings or failed verification may buy round two. Keep medium/low revisions for one final Polish pass.

For each round:

1. **Implement:** delegate one workspace-writing subagent explicitly using `$masterdevs-engineer`. Give it the path of `plan.json` on round one, or only approved blocking revisions on round two; relevant lessons, Playbook path, verification-notes path, and the instruction to run scoped tests only. It reads the plan from the file, keeps the mandatory constraints of each pinned pattern (`patterns.mjs show <id>`), and records in its notes any departure the plan does not list, with the reason.
2. **Refactor:** after implementation finishes, delegate a fresh `$masterdevs-engineer` subagent. It may read repository-wide for duplication but may edit only the feature scope. It applies behavior-preserving improvements and runs scoped tests. As its last action it runs the repository's own tools on the changed files and returns the three lists under `hygiene`:

   ```bash
   node "$PLUGIN_ROOT/scripts/hygiene.mjs" --fix --json --out "<runDir>/hygiene.json"
   ```

3. **Verify and Review in parallel:**
   - A read-only verifier owns the full-suite gate and live success criteria. It reads repository verification notes and this run's verification log, runs the full suite at most once for the current tree fingerprint, and returns `{passed, results, failures, environmentIssues, needsApprovalFor, impossible, suiteFingerprint, liveProven}`. It may update only the two verification note files named by the parent. A failure of the environment — a service that is down, a missing credential, a suite that hangs — goes in `environmentIssues` with its evidence, never in `failures`.
   - A read-only reviewer panel reviews only the changed code. Build it from `playbook/rosters/reviewers.codex.defaults.json` — `$masterdevs-reviewer` alone by default — plus any entries in `playbook/rosters/reviewers.codex.user.json`, where a user entry replaces a shipped default of the same `name`. Run the entries whose triggers match the change; an entry with no `triggers`, or with `lens: "all"`, always runs. If the user file is absent, empty, or unreadable, run the shipped defaults alone. Give each reviewer the hygiene report: for readability and complexity it reads only the functions under `review.over` and `review.sample`; security, performance and correctness still cover the whole change. When `capabilities.patterns` is true, each reviewer also runs `patterns.mjs match` for the changed files and reports a second way to do what an approved pattern already does, code inconsistent with one, or a departure from a mandatory constraint that neither a pinned deviation nor a matched exception permits — citing the pattern id and constraint id, with the line. When `capabilities.structure` is true, each reviewer also runs `node "$PLUGIN_ROOT/scripts/structure.mjs" diff --base HEAD` and takes its units high risk first: a change it marks as able to break callers, or as not in the plan, is a finding unless the plan justifies it, cited by unit id and source line. It is a map, not the review: the reviewer still reads the code, and treats inferred links and files it cannot see as not yet read.
4. **Environment failures stop the round.** When `environmentIssues` is not empty, do not send an engineer at healthy code. Report each problem with its evidence, record `needs-attention`, and wait.
5. **Verification fixes:** after review finishes, if verification failed for fixable behavior, run a fresh `$masterdevs-engineer` fix agent and reverify only those failures plus the full-suite fingerprint gate. At most two fix attempts. An impossible criterion stops immediately for the user.
6. **Iterate:** partition results into `mustFix` (critical/high or failed verification), `polish` (safe medium/low), `conflicts` (approved-scope clash), and `deferred`. A conflict stops. Continue only when `mustFix` is nonempty or verification failed and a round remains.

Never run two workspace-writing agents concurrently. Never let a reviewer or verifier stash, reset, clean, switch branches, or edit application files.

## 7. Polish and final checks

When `capabilities.quality` (read at the start) is true and verification passed, run **Quality** below instead of Polish. Otherwise:

If safe medium/low revisions remain, run one fresh `$masterdevs-engineer` Polish agent. Skip anything that requires a design decision. Re-run the regression gate only if the tree fingerprint changed.

If verification fixes landed after review, run one final pass with the panel resolved above, scoped only to those fixes. Reviewer and engineer agents return Playbook candidates; serialize candidate-file updates in the parent after all concurrent agents finish. Never let concurrent subagents write candidate files. No loop step ever writes the gold lane — it is human-captured through `$masterdevs-gold` and read-only to every agent here.

### Conform

Only when `capabilities.conformance` is true, and only after Verify passed with no conflicts, impossible criteria or environment issues. It runs after Polish and before Quality. A fresh read-only `$masterdevs-reviewer` reads `$PLUGIN_ROOT/references/conformance.md` and follows it, starting with `node "$PLUGIN_ROOT/scripts/conformance.mjs" prepare --run-dir "<runDir>" --since build`. It judges the code, never the implementer's notes. A deviation it marks `safe` becomes a Quality finding with id `conformance:<requirement>` and `autonomous: true`, fixed and checked in a batch. Every other mandatory deviation, every mandatory requirement it could not verify, and every unexpected consequential change goes to the user, and the run is not `passed` while one remains. Without Quality, a safe deviation also goes to the user, never to an unchecked edit. Save the answer as `conformance` in `changes.json`.

### Quality

An independent check of the working code, fixed in small checked batches. `$PLUGIN_ROOT/references/quality.md` holds the rubric, the finding fields, and the rules for what may be fixed without a person.

1. **Evaluate:** a fresh read-only `$masterdevs-reviewer` reads `quality.md` and the change, with the requirements and plan as intent — never the implementer's notes — plus the medium/low review items to confirm or drop. With `capabilities.patterns` on, it checks the change against approved patterns as the reviewers do, citing pattern and constraint ids. It returns findings and a 1–5 score per dimension.
2. **Triage in the parent:** drop `informational`; keep one finding per `rootCause` (the most severe) and never one whose root cause was already worked; sort by severity. A finding with `autonomous: false` is escalated, never fixed.
3. **Fix in batches** of up to 3 findings, at most 6 batches, stopping after 2 failed batches in a row. For each batch a fresh `$masterdevs-engineer` first records a checkpoint, then follows the Fix section of `quality.md` and returns the ids it fixed, the ids it showed to be wrong with evidence, and whether its tests passed:

   ```bash
   node "$PLUGIN_ROOT/scripts/harness.mjs" record --run-dir "<runDir>" --checkpoint quality-<n>
   ```

   A fresh read-only `$masterdevs-reviewer` checks what changed (`harness.mjs changed --run-dir "<runDir>" --since quality-<n>`): which ids are resolved, what new defects the edits made, and any edit nobody asked for, change in behavior, weakened test or protected file. Accept only when tests passed and none of those is medium or worse. Otherwise give the engineer one more attempt with the reasons; if that is not accepted either, put the files back with `harness.mjs restore --run-dir "<runDir>" --to quality-<n>`.
4. **Evaluate once more** only when a batch was accepted, telling the evaluator which root causes were already worked. Stop when nothing new is found.
5. Accepted fixes get the same final regression gate Polish edits get.

The run is not `passed` while a finding of medium or worse is unfixed, a high or critical one is escalated, or a batch could not be put back. Save all of it as `quality` in `changes.json`, with `needsYou` listing those findings.

When `capabilities.fitness` is true, run the architecture rules once more on everything the build changed. Exit 1 names each blocking rule in `blocking`; while one remains, the outcome is not `passed`, and each goes to the user with its evidence and `remediation`.

```bash
node "$PLUGIN_ROOT/scripts/fitness.mjs" run --run-dir "<runDir>" --since build --out "<runDir>/fitness.json"
```

When `capabilities.structure` is true, map what the build changed for the person who reviews it. The repository's extractors in `.masterdevs/extractors/` read the base and the head on their own; with none, the review lists files only and says so. Give the user the path of `structure.html` to open in a browser and put `structure.md` in a pull request description. If the user pastes a review from the page's **Copy answers**, save it as `<runDir>/structure/review.json` and run `structure.mjs feedback --out "<runDir>/structure" --file "<runDir>/structure/review.json" --by "<the user>"`.

```bash
node "$PLUGIN_ROOT/scripts/structure.mjs" diff --run-dir "<runDir>" --since build --out "<runDir>/structure" --standalone
```

**Save the result** — the outcome, the changed files, the criteria results, environment issues, unresolved blocking findings, the hygiene lists, any `quality` report, any `conformance` answer and any blocking architecture rules — as `changes.json`.

**Outcome.** `passed` means proven: the suite passed **and** the running feature was exercised. When the live check was required and did not run, the outcome is `not-proven` — never `passed`.

Close the execution record with that outcome, then check that the build left the repository's protected files alone — `.masterdevs/` and the paths its `.masterdevs/harness.json` lists, such as acceptance tests. Exit 1 lists each protected file the build changed that no approved plan step names; report each one as needing the user.

```bash
node "$PLUGIN_ROOT/scripts/harness.mjs" record --run-dir "<runDir>" --outcome "<outcome>"
node "$PLUGIN_ROOT/scripts/harness.mjs" protected --run-dir "<runDir>" --since build --plan "<runDir>/plan.json"
```

When `capabilities.conformance` is true, record the conformance answer against the approved design and the head tree after `changes.json` is saved. Exit 1 means it does not conform or the evidence is not enough. Give the user the path of `conformance.html`. If the user pastes a review from the page's **Copy answers**, save it as `<runDir>/conformance/review.json` and run `conformance.mjs feedback --run-dir "<runDir>" --file "<runDir>/conformance/review.json" --by "<the user>"`. Before a push, `conformance.mjs status --run-dir "<runDir>"` says whether a later change reopened a requirement.

```bash
node "$PLUGIN_ROOT/scripts/conformance.mjs" record --run-dir "<runDir>" --since build --standalone
```

## 8. Reporting

Read `$PLUGIN_ROOT/references/reporting.md`. Report against the confirmed success criteria, not an internal status.

Needs-you items include conflicts, impossible criteria, environment failures, risky verification steps, unresolved critical/high findings, blocking escalations, a live check that did not run, any protected file the build changed, any blocking architecture rule, and each conformance item that needs the user. Each gets a recommendation and default. For the record, summarize polish, punted items, deferred items, and resolved escalations in one line each. When decisions were reviewed, give the number answered and `reviewMinutes` from `decisions.mjs check`. When the structural review ran, give its headline lines, every high-risk unit, and what it could not see; never call a part unchanged that no extractor read. When conformance ran, give its headline; `insufficient` is never conformance. State which tests and live checks actually ran, whether the last full-suite fingerprint still matches, and the artifact paths.

Record `completed`, `needs-attention`, or `blocked` before returning; a `not-proven` run is `needs-attention`. Keep the report under the shared 25-line cap.

If the user later reports a defect in this feature, offer `$masterdevs-playbook` to record it with its type and the step that should have caught it.
