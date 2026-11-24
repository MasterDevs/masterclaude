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

Each subagent returns JSON, and **you save that JSON as returned** — no second, readable version. The summary of each stop and the review document are rendered from these files, and the next subagent reads the same files:

| File in the run directory | Holds |
|---|---|
| `requirements.json` | the Research result |
| `design.json` | the design contract, when the feature changes one |
| `plan.json` | the plan |
| `gate.json` | what the plan stop reports: `claimChecks`, `criteriaIssues`, `assumptions`, `liveCheck`, `contractDifferences` |
| `changes.json`, or `changes-b<n>.json` for batch *n* | what was built: `outcome`, `batch`, `base`, `changes`, `tests`, `results`, `commit`, `environmentIssues`, `unresolvedBlocking`, `hygiene` |

A user may edit one of these files between turns. Reread it before the next step; the edit wins.

## Every stop — the summary first, the page on request

The design contract, the plan, and each change review go the same way. Do not paste the document into the chat.

**1. Print the summary and ask.**

```bash
node "$PLUGIN_ROOT/scripts/review-page.mjs" --run-dir "<runDir>" --kind design|plan|changes [--batch <n>] --summary
```

It prints `{kind, text, words, recommend, reasons, answers}`. Print `text` as it is: do not rewrite it, and add only the lines the step below names. The script keeps it under 300 words. It says what the document does, what in it needs a decision, which answer is recommended, and the answers the user can give. Then stop the turn. A change review of a batch does not stop the turn: see step 8.

**2. Act on the answer.**

- `proceed` → record that the stage was passed without a review, and continue. The stage gets a tab marked "Not reviewed" in the review document:

  ```bash
  node "$PLUGIN_ROOT/scripts/review-page.mjs" --run-dir "<runDir>" --kind <kind> [--batch <n>] --doc --not-reviewed --standalone
  ```

- `review` → open the page:

  ```bash
  node "$PLUGIN_ROOT/scripts/review-page.mjs" --run-dir "<runDir>" --kind <kind> [--batch <n>] --doc --standalone
  ```

  It prints `{out, kind, items, tab, tabs, waits, waitingTab, closed, url, answerFile}`. `out` is the one review document of this worktree: a self-contained HTML file that works with no network, kept beside the run directories. This document is a new tab in it. Every earlier tab stays, read-only, with what the user sent back on it. When `closed` is not empty, say in one line which earlier review this one closed. Open the file for the user (`open` on macOS, `xdg-open` on Linux) or give its path, and ask them to press **Copy** on the page and paste the result into the chat.
- `keep the design` (offered at the plan stop when the plan differs from the agreed design) → see step 6.
- Other words → they are comments: revise the document with them. When you cannot tell which answer the words mean, ask once, with the recommended answer first.

Silence is not an answer.

**3. Take the answer — the page answer comes before words in the chat.** The page has no approve and no reject. The user comments on any part or on any words they select, saves a choice on each decision, and presses Copy. Save what they paste to a file and give it to the one gate:

```bash
node "$PLUGIN_ROOT/scripts/review-page.mjs" --run-dir "<runDir>" --answer "<file>"
```

- It accepts → it prints `{accepted, tab, kind, batch, goAhead, comments, decisions, excludedTests, line, answerFile}`. **Say `line` first, as it is** ("I have your review: 2 comments, 1 decision."). Then act on the answer in `answerFile`. When the user's words in the same message say something different, follow the pasted answer and say in one line that you did.
- It refuses (exit code 2) → the pasted answer is for an earlier tab, or no tab waits. Do not act on it. Say so, and ask the user to copy from the tab that waits.

The answer is `{kind, tab, goAhead, comments: [{id, label, text, stop, quote?}], decisions: [{id, label, state: "saved" | "deferred" | "open", choice, planned}], excludedTests}`.

- `goAhead: true` is the go-ahead: the page sets it only when there is no comment, no excluded test, and no decision that changes the document or still needs an answer.
- Anything else asks for a revision: revise, then start again from the summary of the revised document. The new tab shows what each comment changed, and the tab before it shows what the user sent.
- Pass a comment on as `"<label>: <text>"`. A comment with a `quote` is about those exact words on the page, not the whole item: `"<label>, on \"<quote>\": <text>"`.
- Pass a saved decision on as `"Decision \"<label>\": chose \"<choice>\""`, and a deferred one as `"Decision \"<label>\": deferred. Keep the present choice and keep the question open."` Pass nothing for an open one.

The one-press send of the hosted page is not available here: Copy and paste is the way back.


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
  "contractSurfaces": ["data-model", "api", "payload", "query", "algorithm", "workflow", "flow", "dependency", "ui-hook", "ui-component"],
  "openQuestions": [{"question": "…", "recommended": "the answer to take by default", "why": "…", "blocksPlan": false}]
}
```

- `contractSurfaces` lists only what the feature **creates or changes**. Leave it empty when the feature changes none of them.
- Every open question carries a recommended answer. Only a question whose two answers lead to **different plans** has `blocksPlan: true` and stops for the user; ask it with the recommendation attached, so one word accepts it. The rest are answered with the recommendation and shown at the plan stop as assumptions.
- `needs` names everything the live check requires. `prepare` means the run creates it before the build. `missing` means the run cannot get it.

The subagent must not reopen confirmed preferences. Blocking code contradictions stop for the user. Save the result as `requirements.json`.

## 4. Design contract — only when `contractSurfaces` is not empty

Delegate one read-only subagent explicitly using `$masterdevs-architect`, and ask it for the **design contract** its skill describes: one section per new or changed surface, in full, with before and after. Give it the requirements, the criteria, the assumptions, the surfaces, the Playbook `data` catalog and the performance lessons lane.

The contract carries `research`: what the architect read to decide it, each fact with where it is. The plan in step 5 starts from those notes.

Save the result as `design.json`. Record `phase=Design status=awaiting-approval` and make the stop (`--kind design`). The summary names the surfaces that change and each departure from the default performance, scale and security rules. Add one line for a growth statement worse than linear.

- **`proceed` or the go-ahead** → continue to step 5.
- **comments or decisions** → give the same architect the file and every line; it returns the complete revised contract, with what each line changed. Save it and make the stop again.

When `contractSurfaces` is empty, skip this step: there is no separate stop.

## 5. Plan and criteria check

Run two read-only subagents in parallel:

1. An architect explicitly using `$masterdevs-architect`, given requirements, success criteria, the approved `design.json` when there is one (tell it to start from the contract's `research` and to read or search again only for what the notes do not cover, and that its `review` does not say the contract again), relevant Playbook catalogs plus the `testing` catalog on every lens, the two gold lanes in precedence order — `<repoRoot>/.masterdevs/gold` (the team's, and it wins) then `playbook/gold` (this machine's) — telling it to read each lane's `INDEX.md` first and open only the entries whose index line matches, refactor backlog, and absolute output expectations. A lane that does not exist is normal, not an error.
2. A criteria checker looking only for contradictions, unreachable targets, and criteria that cannot be verified with the named data. It returns `{issues:[{kind,criteria,problem,evidence,soWhat}]}` where kind is `contradiction`, `unreachable-target`, or `unverifiable`.

Contradictions and unreachable targets stop before implementation. Unverifiable criteria become plan-gate caveats.

Fact-check every architect `claim` with a separate read-only subagent. It must run the stated check or a better one and return `verified`, `refuted`, or `unverifiable` with evidence. If any claim is refuted, ask the architect for a **correction, not a new plan**: give it the plan and the refuted claims with their evidence, and it returns `{rewrite, steps: [{number, step}], claims}` as its skill describes. Use the correction only when `rewrite` is false, it has at least one step, each `number` is a step of the plan, and no number repeats: put each returned step in its place, keep every other step, keep the verdict of each claim that was not refuted, and fact-check only the new `claims`. In every other case ask the architect for the complete revised plan and fact-check all of its claims again. Allow one such pass, and no further automatic revisions.

When there is an approved contract, run one more read-only subagent on the final plan: it compares the plan with `design.json` and returns `{differences:[{item, contract, plan, soWhat}]}` — every place the plan would build a shape, a flow or a state the contract does not state.

Save the plan as `plan.json`, and save `{claimChecks, criteriaIssues, assumptions, liveCheck, contractDifferences}` as `gate.json`.

## 6. Approval gate

Record `phase=Plan status=awaiting-approval` and make the stop (`--kind plan`). Read `$PLUGIN_ROOT/references/reporting.md` for its **Review stops** section.

**Does the plan agree with the design?** The summary answers this first:

- **It agrees** → the summary says so, and the plan page does not show the overview of the design again. The recommended answer is `proceed`, unless another item needs the user.
- **It differs** → the summary names each difference, what the design says, what the plan says, and the effect. Always ask; never build past a difference without an answer. The recommended answer is `review`. The user has three answers: `review` (open the page; each difference is a decision on it), `proceed` (build as the plan says; say in one line that the build departs from the design in those places), or `keep the design` (give the architect one comment for each difference — `"Keep the design: <the difference>. The design says: <what the design says>."` — then fact-check the revised plan and compare it with the contract again; with no difference left, record the stage with `--doc --not-reviewed` and go to step 7; with a difference left, stop again with the new summary).
- **The comparison did not run** → the summary says so. That is not agreement.

The summary also carries the claims that are not confirmed, the success criteria this checkout cannot prove, the missing needs of the live check, and the batches (`proceed` or a go-ahead approves the split and one commit for each verified batch on this branch). Add in the chat only: an unverifiable claim the user can settle from memory, and the real verification data source.

Tell the user that edits to `plan.json` are authoritative and that replying with `$masterdevs-feature continue` resumes.

- **`proceed` or the go-ahead** → step 7.
- **comments or decisions** → give the architect `plan.json` and every line; it returns the complete revised plan, with what each line changed. Fact-check it and compare it with the contract again, then stop again at this gate.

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

**Then print the summary** (`--kind changes`, with `--batch <n>` for a batch) and record the batch in the review document with `--doc --not-reviewed`. That record does not close a page the user has open for an earlier batch. **Start the next batch at once** when this one was committed: do not wait for an answer to the summary. The user can ask for the page of any batch at any time (`--doc`), and reviews batch *n* while batch *n+1* is built. Stop the train when a batch is not clean or was not committed. For the last batch, or a plan with no batches, the summary is the start of the report in step 9, and its question is asked.

**When review comments arrive** (through `--answer`, as above), say in one line per comment which of these you did with it:

- it changes work still to come → give it to the engineer of every later batch, as outranking the plan;
- it changes the batch that was reviewed → after the batch now running finishes, run one engineer on only those comments, verify only what they touch, and make a **new** commit;
- a test under `excludedTests` → remove that test, as a rework of its batch;
- a comment marked `stop` → stop the work in flight **now**, before anything else, and ask how to go on.

Ask once, with a recommendation, about a comment you cannot place.

## 9. Reporting

Read `$PLUGIN_ROOT/references/reporting.md`. Report against the confirmed success criteria, not an internal status. The report starts with the summary of the change review and adds only what the summary does not carry. The review document carries the detail; give its path when it was opened for review.

Needs-you items include conflicts, impossible criteria, environment failures, risky verification steps, unresolved critical/high findings, blocking escalations, a growth statement that did not hold, and a live check that did not run. Each gets a recommendation and default. For the record, summarize the count of changes that departed from the plan, polish, punted items, deferred items, tests the engineer rated low value, and resolved escalations in one line each. State which tests and live checks actually ran, whether the last full-suite fingerprint still matches, and the artifact paths.

Record `completed`, `needs-attention`, or `blocked` before returning; a `not-proven` run is `needs-attention`. Keep the report under the shared 25-line cap.

If the user later reports a defect in this feature, offer `$masterdevs-playbook` to record it with its type and the step that should have caught it.
