# Codex feature-loop protocol

## Paths and state

`SKILL_DIR` is the directory containing the selected `SKILL.md`; `PLUGIN_ROOT` is two directories above it.

For a new feature run, execute:

```bash
node "$PLUGIN_ROOT/scripts/codex-state.mjs" init --json
```

Use the returned absolute paths for the run, requirements, design contract, plan, verification log, repository verification notes, and Playbook. Mutable state defaults to a stable repository-keyed directory under the system temp root, so it is shared by worktrees, stays inside the normal Codex sandbox, and never dirties the application worktree. A user may set an absolute writable `MASTERDEVS_DATA_DIR` when durable cross-repository learning is more important than zero-setup sandbox compatibility.

Before loading Playbook knowledge, run the deterministic promotion gate:

```bash
node "$PLUGIN_ROOT/scripts/playbook.mjs" --playbook-dir "<playbookDir>" --promote
```

For a continuation, execute `codex-state.mjs latest --status awaiting-approval,running,needs-attention --json`, read its `requirementsPath`, `designPath` (when the file exists), `planPath`, and `run.json`, and resume that run. Do not silently resume a completed run.

## Documents are written once

Each subagent returns JSON, and **you save that JSON as returned** — no second, readable version. The user reads every document on a review page rendered from these files, and the next subagent reads the same files:

| File in the run directory | Holds |
|---|---|
| `requirements.json` | the Refine result |
| `design.json` | the design contract, when the feature changes one |
| `plan.json` | the plan |
| `gate.json` | what the plan stop reports: `claimChecks`, `criteriaIssues`, `assumptions`, `liveCheck`, `contractDifferences` |
| `changes.json`, or `changes-b<n>.json` for batch *n* | what was built: `outcome`, `batch`, `base`, `changes`, `tests`, `results`, `commit`, `environmentIssues`, `unresolvedBlocking`, `hygiene` |

A user may edit one of these files between turns. Reread it before the next step; the edit wins.

## The review page — one format for every stop

The design contract, the plan, and each change review are shown the same way: an overview first, the detail below it, a comment box on every item, and one action that collects all the comments.

```bash
node "$PLUGIN_ROOT/scripts/review-page.mjs" --run-dir "<runDir>" --kind design|plan|changes [--batch <n>] --standalone
```

It prints `{out, kind, items}`. `out` is one self-contained HTML file that works with no network. Open it for the user (`open` on macOS, `xdg-open` on Linux) or give its path, and ask them to press **Copy** on the page and paste the result into the chat. Do not paste the document itself into the chat: the page is the document.

The pasted answer is `{kind, verdict: "approve" | "changes" | "reject", comments: [{id, label, text, stop}], excludedTests}`. Take only an explicit `approve` as approval. Silence is not approval.


Record transitions with:

```bash
node "$PLUGIN_ROOT/scripts/codex-state.mjs" record --run-dir "<runDir>" --phase "<phase>" --status "<status>" --message "<short message>"
```

## 1. Interview

Read `$PLUGIN_ROOT/references/interview.md` and follow it. Skip only when the brief already states outcome, beneficiary, success, constraint, out-of-scope behavior, and verification data at roughly 95% confidence. Otherwise ask one question per turn with a guess attached. The confirmed seven-field intent is authoritative.

## 2. Preflight

Run `node "$PLUGIN_ROOT/scripts/preflight.mjs" --json`. Report warnings and ask whether to continue; never repair checkout state automatically. If clean, continue without another question.

## 3. Refine

Delegate one read-only subagent to research the relevant code and turn the confirmed intent into:

```json
{
  "requirements": "settled, terse requirements",
  "researchNotes": "evidence from the code",
  "successCriteria": [{"name": "behavior", "kind": "happy|failure|edge", "check": "how to prove it"}],
  "verifyMethod": {"approach": "live or integration proof", "dataSource": "specific available data", "riskySteps": [],
                   "liveCheck": "required|none", "needs": [{"what": "an account, a record, a running service", "kind": "data|service|access", "status": "ready|prepare|missing", "how": "how the run gets it"}]},
  "contractSurfaces": ["table", "api", "payload", "query", "algorithm", "flow", "dependency", "ui-hook", "ui-component"],
  "openQuestions": [{"question": "…", "recommended": "the answer to take by default", "why": "…", "blocksPlan": false}]
}
```

- `contractSurfaces` lists only what the feature **creates or changes**. Leave it empty when the feature changes none of them.
- Every open question carries a recommended answer. Only a question whose two answers lead to **different plans** has `blocksPlan: true` and stops for the user; ask it with the recommendation attached, so one word accepts it. The rest are answered with the recommendation and shown at the plan stop as assumptions.
- `needs` names everything the live check requires. `prepare` means the run creates it before the build. `missing` means the run cannot get it.

The subagent must not reopen confirmed preferences. Blocking code contradictions stop for the user. Save the result as `requirements.json`.

## 4. Design contract — only when `contractSurfaces` is not empty

Delegate one read-only subagent explicitly using `$masterdevs-architect`, and ask it for the **design contract** its skill describes: one section per new or changed surface, in full, with before and after. Give it the requirements, the criteria, the assumptions, the surfaces, the Playbook `data` catalog and the performance lessons lane.

Save the result as `design.json`. Record `phase=Design status=awaiting-approval`, render the review page with `--kind design`, and stop the turn. In chat say only: the surfaces that change, every entry under `quality` (a departure from the default performance, scale and security rules), any growth statement worse than linear, and where the page is.

- **approve** → continue to step 5.
- **comments** → give the same architect the file and every comment; it returns the complete revised contract. Save it, render again, and stop again.
- **reject** → stop and ask what should change in the brief.

When `contractSurfaces` is empty, skip this step: there is no separate stop.

## 5. Plan and criteria check

Run two read-only subagents in parallel:

1. An architect explicitly using `$masterdevs-architect`, given requirements, success criteria, the approved `design.json` when there is one, relevant Playbook catalogs plus the `testing` catalog on every lens, the two gold lanes in precedence order — `<repoRoot>/.masterdevs/gold` (the team's, and it wins) then `playbook/gold` (this machine's) — telling it to read each lane's `INDEX.md` first and open only the entries whose index line matches, refactor backlog, and absolute output expectations. A lane that does not exist is normal, not an error.
2. A criteria checker looking only for contradictions, unreachable targets, and criteria that cannot be verified with the named data. It returns `{issues:[{kind,criteria,problem,evidence,soWhat}]}` where kind is `contradiction`, `unreachable-target`, or `unverifiable`.

Contradictions and unreachable targets stop before implementation. Unverifiable criteria become plan-gate caveats.

Fact-check every architect `claim` with a separate read-only subagent. It must run the stated check or a better one and return `verified`, `refuted`, or `unverifiable` with evidence. If any claim is refuted, give the architect one revision pass, then fact-check again. Do not allow further automatic revisions.

When there is an approved contract, run one more read-only subagent on the final plan: it compares the plan with `design.json` and returns `{differences:[{item, contract, plan, soWhat}]}` — every place the plan would build a shape, a flow or a state the contract does not state.

Save the plan as `plan.json`, and save `{claimChecks, criteriaIssues, assumptions, liveCheck, contractDifferences}` as `gate.json`.

## 6. Approval gate

Record `phase=Plan status=awaiting-approval`. Render the review page with `--kind plan` and stop the turn. Read `$PLUGIN_ROOT/references/reporting.md`; in chat say only what its **Review stops** section lists:

- every unverifiable claim or criterion, and every claim that is still refuted — a revision attempt alone does not establish that a refuted claim was resolved; verified claims as a count;
- each assumption taken, in one line;
- what the live check needs, and that a `missing` need leaves its criteria **not proven**;
- every contract difference, with its consequence;
- the batches, when the plan has them, and that **approving the plan approves the split and one commit per verified batch on this branch**;
- the real verification data source.

Tell the user that edits to `plan.json` are authoritative and that replying with `$masterdevs-feature continue` resumes.

- **approve** → step 7.
- **comments** → give the architect `plan.json` and every comment; it returns the complete revised plan. Fact-check it and compare it with the contract again, then stop again at this gate.
- **reject** → stop and ask what should change.

## 7. Implementation loop

On approval, reread `requirements.json`, `design.json` and `plan.json`; never rely on an earlier in-memory copy. Record `status=running`, and record the current commit (`git rev-parse HEAD`) as the batch's `base`.

**Prepare the live check first.** When `verifyMethod.needs` has an entry with status `prepare`, create it before any engineer starts. A need you cannot create becomes `missing`: tell the user at once, because the criteria that depend on it will end as not proven.

**A plan with batches is built one batch at a time**, in order. A batch is the steps it names, verified on their own and then committed. Only the last batch owes the live check; an earlier batch reports the criteria a later batch satisfies as `notYet`, and that is not a failure. A plan with no batches is one pass over every step.

Run at most two outer rounds per batch. Only critical/high findings or failed verification may buy round two. Keep medium/low revisions for one final Polish pass.

For each round:

1. **Implement:** delegate one workspace-writing subagent explicitly using `$masterdevs-engineer`. Give it the path of `plan.json` and the step numbers to build on round one, or only approved blocking revisions on round two; the path of `design.json` when there is one; relevant lessons, Playbook path, verification-notes path, and the instruction to run scoped tests only. It reads the plan from the file. It returns the change record its skill describes.
2. **Refactor:** after implementation finishes, delegate a fresh `$masterdevs-engineer` subagent. It may read repository-wide for duplication but may edit only the feature scope. It applies behavior-preserving improvements and runs scoped tests. As its last action it runs the repository's own tools on the changed files and returns the three lists under `hygiene`:

   ```bash
   node "$PLUGIN_ROOT/scripts/hygiene.mjs" --fix --json --base "<base>" --out "<runDir>/hygiene.json"
   ```

3. **Verify and Review in parallel:**
   - A read-only verifier owns the full-suite gate and live success criteria. It reads repository verification notes and this run's verification log, runs the full suite at most once for the current tree fingerprint, and returns `{passed, results, failures, environmentIssues, notYet, needsApprovalFor, impossible, suiteFingerprint, liveProven}`. It may update only the two verification note files named by the parent. A failure of the environment — a service that is down, a missing credential, a suite that hangs — goes in `environmentIssues` with its evidence, never in `failures`. When the contract has growth statements, the verifier measures each one at two data volumes where that is feasible and reports whether it holds.
   - A read-only reviewer panel reviews only the changed code (`git diff <base>`). Build it from `playbook/rosters/reviewers.codex.defaults.json` — `$masterdevs-reviewer` alone by default — plus any entries in `playbook/rosters/reviewers.codex.user.json`, where a user entry replaces a shipped default of the same `name`. Run the entries whose triggers match the change; an entry with no `triggers`, or with `lens: "all"`, always runs. If the user file is absent, empty, or unreadable, run the shipped defaults alone. Give each reviewer the path of `design.json` when there is one, and the hygiene report: for readability and complexity it reads only the functions under `review.over` and `review.sample`; security, performance and correctness still cover the whole change.
4. **Environment failures stop the round.** When `environmentIssues` is not empty, do not send an engineer at healthy code. Report each problem with its evidence, record `needs-attention`, and wait.
5. **Verification fixes:** after review finishes, if verification failed for fixable behavior, run a fresh `$masterdevs-engineer` fix agent and reverify only those failures plus the full-suite fingerprint gate. At most two fix attempts. An impossible criterion stops immediately for the user.
6. **Iterate:** partition results into `mustFix` (critical/high or failed verification), `polish` (safe medium/low), `conflicts` (approved-scope clash), and `deferred`. A conflict stops. Continue only when `mustFix` is nonempty or verification failed and a round remains.

Never run two workspace-writing agents concurrently. Never let a reviewer or verifier stash, reset, clean, switch branches, or edit application files.

## 8. Polish, the change review, and the next batch

If safe medium/low revisions remain, run one fresh `$masterdevs-engineer` Polish agent. Skip anything that requires a design decision. Re-run the regression gate only if the tree fingerprint changed.

If verification fixes landed after review, run one final pass with the panel resolved above, scoped only to those fixes. Reviewer and engineer agents return Playbook candidates; serialize candidate-file updates in the parent after all concurrent agents finish. Never let concurrent subagents write candidate files. No loop step ever writes the gold lane — it is human-captured through `$masterdevs-gold` and read-only to every agent here.

**Write the change record.** Merge the `changes` and `tests` every engineer returned (a later entry for the same test replaces the earlier one), and save them with the outcome, the criteria results, the hygiene lists and the `base` commit as `changes.json` — `changes-b<n>.json` for batch *n*.

**Outcome.** `passed` means proven: the suite passed **and** the running feature was exercised. When the live check was required and did not run, the outcome is `not-proven` — never `passed`.

**Commit a batch** only when it is clean: verification passed and nothing blocking is left. Make one new commit; never amend, rebase, push, or skip hooks. If the commit is refused, record why and stop the batches there.

**Then render the review page** (`--kind changes`, with `--batch <n>` for a batch), give the user the path in one line, and **start the next batch at once** when this one was committed. The user reviews batch *n* while batch *n+1* is built. Stop the train when a batch is not clean or was not committed.

**When review comments arrive**, say in one line per comment which of these you did with it:

- it changes work still to come → give it to the engineer of every later batch, as outranking the plan;
- it changes the batch that was reviewed → after the batch now running finishes, run one engineer on only those comments, verify only what they touch, and make a **new** commit;
- a test under `excludedTests` → remove that test, as a rework of its batch;
- a comment marked `stop` → stop the work in flight **now**, before anything else, and ask how to go on.

Ask once, with a recommendation, about a comment you cannot place.

## 9. Reporting

Read `$PLUGIN_ROOT/references/reporting.md`. Report against the confirmed success criteria, not an internal status. The change review page carries the detail; the chat report carries the decisions and the page path.

Needs-you items include conflicts, impossible criteria, environment failures, risky verification steps, unresolved critical/high findings, blocking escalations, a growth statement that did not hold, and a live check that did not run. Each gets a recommendation and default. For the record, summarize the count of changes that departed from the plan, polish, punted items, deferred items, tests the engineer rated low value, and resolved escalations in one line each. State which tests and live checks actually ran, whether the last full-suite fingerprint still matches, and the artifact paths.

Record `completed`, `needs-attention`, or `blocked` before returning; a `not-proven` run is `needs-attention`. Keep the report under the shared 25-line cap.

If the user later reports a defect in this feature, offer `$masterdevs-playbook` to record it with its type and the step that should have caught it.
