---
name: feature
description: "Run the full masterdevs feature loop on a brief: interview you until the intent is settled, agree the design contract when the feature changes one, plan it (stop for your approval), then build unattended — Implement → Refactor → Verify ∥ Review → Iterate → Polish — in a single worktree, in reviewable batches when the plan is large, stopping only for a dead end or a plan-conflict. Invoke as /masterdevs:feature <brief>. For one phase on its own, use /masterdevs:refine, /masterdevs:plan, /masterdevs:review, or /masterdevs:hygiene."
---

# /masterdevs:feature — orchestrated feature development

You are running the masterdevs feature loop. The user's brief follows the command. Work through these steps in order. Report **outcome first** (per the user's communication rules), demoting mechanism to supporting detail.

The engine is a single RPI-style loop in one worktree — **Refine → Plan → Implement → Refactor → (Verify ∥ Review) → Iterate**, closing with a **Polish** pass — where each phase runs in a fresh context seeded by the prior phase's terse artifact, so context stays small and cheap. Verify and Review run concurrently (both are read-only). The loop buys another round **only** for critical/high findings or a failed verification; medium/low findings are batched into the single closing Polish pass instead. It runs **autonomously**: it stops only when Refine has a blocking question, when Iterate surfaces a plan-conflict, or when it finishes.

Three things the user reads, each on one review page in the same format: the **design contract** (only when the feature changes a table, an API, a message, a query, an algorithm, a flow, a dependency or a UI surface), the **plan**, and the **change review** of what was built. Each agent's result is saved once and rendered from that one copy — no agent writes a second, readable version.

## Step 0 — Resolve paths (do this first)

- `PLUGIN_ROOT` = `${CLAUDE_PLUGIN_ROOT}` (this plugin's cache dir — read-only seeds; wiped on update).
- `DATA_DIR` = `${CLAUDE_PLUGIN_DATA}` if it resolves to a real absolute path; **otherwise fall back** to `~/.claude/plugins/data/masterdevs-masterclaude/` (the `<plugin>-<marketplace>` id; create it). All mutable state lives here — never write learned data under `PLUGIN_ROOT`.
- `PLAYBOOK_DIR` = `$DATA_DIR/playbook`
- `ROSTER_PATH` = `$PLAYBOOK_DIR/rosters/reviewers.json`
- `RUN_DIR` = a **unique-per-run** scratch dir for this run's documents (`requirements.json`, `design.json`, `plan.json`, `gate.json`, `changes.json`, and the review pages rendered from them), outside the user's repo so nothing needs gitignoring. Build it as `$DATA_DIR/runs/<repo-slug>/<run-id>/`, where `<repo-slug>` is the basename of the git toplevel (`git rev-parse --show-toplevel`, falling back to `$(pwd)`) and `<run-id>` is a fresh identifier you generate **now** — a timestamp plus a short random suffix (e.g. `20260724-143512-a3f9`), optionally prefixed with a short kebab slug of the brief. Create it.

> The Playbook under `$DATA_DIR` is shared across all runs on this machine (that's intentional — it's the cross-run learning), and candidate/lesson **writes there are not locked**, so avoid two runs racing to promote/stage at the exact same moment.

## Step 1 — Bootstrap / merge the Playbook

1. If `$PLAYBOOK_DIR` does **not** exist: copy the shipped seeds wholesale —
   `cp -R "$PLUGIN_ROOT/playbook-seeds/" "$PLAYBOOK_DIR"` — then write `$PLAYBOOK_DIR/SEED_VERSION` with the contents of `$PLUGIN_ROOT/playbook-seeds/VERSION`.
2. If `$PLAYBOOK_DIR` exists and `SEED_VERSION` is missing, unreadable, or < shipped `VERSION`: **merge, don't clobber.** (A missing stamp means another adapter created this Playbook — treat it as older than shipped and merge into it. Never `cp -R` over a `$PLAYBOOK_DIR` that already exists.) Create any seed file that is absent entirely. For each existing seed `catalog.md`, `lessons/<lens>.md` and roster, add only entries whose pattern name, lesson text or roster name is **absent** from the user's file; never modify or delete existing rows (they may carry learned edits). Lessons are included deliberately: a lesson merged upstream is a promoted entry in `lessons/<lens>.md`, and skipping that file would leave it stranded in the shipped seeds forever. Then update `SEED_VERSION`. Handle multi-version jumps (auto-update is off for third-party marketplaces).

   **Gold entries merge as whole files**, keyed by `<id>.md`. One command does the whole thing —
   creates the lane if it is missing, copies in only ids the user does not already have, and refreshes
   the index:

   ```
   node ${CLAUDE_PLUGIN_ROOT}/scripts/gold.mjs --merge-seeds --playbook-dir "$PLAYBOOK_DIR"
   ```

   It never overwrites an entry that is already there, and reports what it declined to touch. Do not
   hand-roll a `cp` for this: an id names **one** curated example, a user's edited copy under a shipped
   id has to survive byte-for-byte, and a Playbook seeded before this lane existed has no `gold/`
   directory to copy into. Then update `SEED_VERSION` as above; the multi-version-jump note applies to
   gold too.
3. Ensure candidate staging files exist (create empty with headers if missing): `patterns/<domain>/candidates.md` (including the two newest domains, `patterns/testing/candidates.md` and `patterns/infra/candidates.md`) and `lessons/<lens>.candidates.md`. Create `gold/` empty if it is absent — gold has no candidate file, because entries are human-written and live on capture.
4. **Close the learning loop before this run's agents load anything:**

   ```
   node ${CLAUDE_PLUGIN_ROOT}/scripts/playbook.mjs --playbook-dir "$PLAYBOOK_DIR" --promote
   ```

   Deterministic, no models, under a second. It promotes every candidate seen ≥2 times into the lanes agents actually load, so **what the last run learned, this run knows.** Report it in one line only if something moved (`promoted 3 pattern(s) into the catalog`); say nothing when there's nothing to promote.

   This exists because the `recurrence ≥2` half of the promotion gate was policy with no code behind it. Candidates piled up for weeks — 229 of them, 16 already past the bar — while every promoted file still held its empty seed header and every agent started from zero. Anything below the bar stays staged for `/masterdevs:playbook`, which is still the only way a one-off gets promoted.

## Step 2 — Interview the user until the intent is settled

**This is the highest-leverage step in the whole command.** Read `${CLAUDE_PLUGIN_ROOT}/references/interview.md` and follow it. It is the shared protocol — `/masterdevs:refine` runs the same one standalone.

In short: skip it only if the brief is already self-contained at ~95% confidence (say so in one line if you do); otherwise open with a hypothesis and a confidence number, ask one question at a time with your guess attached, stop when you can predict the answers to your next three questions, restate in seven lines including an explicit **Out of scope** and an explicit **Verify on**, and take only an explicit yes.

Carry the confirmed seven-field restate forward as `intent`.

## Step 3 — Preflight the checkout

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/preflight.mjs
```

Takes seconds and needs no models. It checks the **machine**, not the requirements: are you on a feature branch, is the working tree clean, is this checkout far behind the default branch, plus any project-specific checks in the repo's `.masterdevs/preflight.json` (test-database freshness, migration collisions — whatever that repo needs).

Run it here, before planning, so a bad starting state is caught before twenty minutes go into a plan written against the wrong tree.

**Report warnings to the user and let them decide.** Do not fix anything yourself — rebuilding a test database or stashing someone's work can break another session that's mid-run. Show each warning with its suggested action in one line and ask whether to proceed or settle it first. If everything passes, say so in one line and move on.

## Step 4 — Research, then the contract or the plan (first call)

The workflow ships as a plain file — call it by path. It runs in the **current worktree**, so invoke `/masterdevs:feature` from the feature's worktree/branch. **Pass `args` as a real JSON object, never a stringified/escaped blob** (a stringified value reaches the script as one string and the run fails). Substitute resolved absolute paths (no `<...>` placeholders or literal `$VARS`):

```
Workflow({
  scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
  args: { brief: "<the user's brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
          intent: {outcome, user, whyNow, success, constraint, outOfScope, verifyOn} }
})
```

Pass `intent` whenever you interviewed. Refine then treats scope as settled and spends its budget researching the code instead of re-deriving what to build. Omit it only when you skipped the interview. `verifyOn` is the seventh restate line — it becomes the verification's `dataSource`, so the run can say up front whether it can actually reach the data that proves the feature works.

The call returns a **run id** at once and notifies you when the workflow completes. Pass no other option: there is no background flag to set. The status pane opens on its own and shows the current step and the expected finish time; `/masterdevs-status` opens it if the user does not see it. **Do not post status messages while a call runs** — the pane is the status. Speak when the call returns.

### Save the results — after EVERY workflow call in this skill

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs <runId> --run-dir "<RUN_DIR>"
```

It copies each agent's result out of the run's own record into `RUN_DIR` — `requirements.json`, `design.json`, `plan.json`, and the call's own result as `gate.json` (a stop for you) or `changes.json` / `changes-b<n>.json` (a build). It costs no model time, and it prints one line of JSON: `{written, missing, invalid, timing}`.

- `invalid` non-empty → an agent's newest result did not have the shape the next step needs. Say which, and stop: do not build from an older copy.
- Exit code 2 with "not found" → this host keeps no readable run record. Relaunch the same call with `resumeFromRunId` and `persist: true` added to `args`: finished agents replay from cache, and one small agent writes the files.

These JSON files are the only copies. A person may edit one between calls; the next call reads the file, so the edit wins.

### What the first call returns

- `{outcome: "needs-clarification", openQuestions, assumptions, criteriaIssues?}` — something must be settled before anything is built. Each open question arrives with a `recommended` answer and a `why`: present it that way, so the user can accept in one word. Only questions where the two answers lead to **different plans** stop the run; the rest are answered with the recommended default and shown later as `assumptions`. When `criteriaIssues` is present, **the success criteria themselves cannot be satisfied**: two of them contradict, or one names a target correct code can never produce — classically a number that is the *current, buggy* output. Get the user's answer and re-run with it folded into the brief. Do not talk them past this; a criterion that can't be met poisons the whole run.
- `{outcome: "awaiting-design-approval", summary, surfaces, sectionCount, qualityDeviations, growth, assumptions, liveCheck, designPath}` — the feature changes a contract, so the Architect stated it before planning. Go to Step 5 with `kind: design`.
- `{outcome: "awaiting-plan-approval", summary, stepCount, batches, claimChecks, criteriaIssues, assumptions, liveCheck, planSize, contractDifferences, planRevised, agentFailures, dataSource, designPath}` — the plan is ready. Go to Step 5 with `kind: plan`.
- `{outcome: "error", reason: "no-answer", failedAgent, notes}` — see **When a model stops answering** below.

**When a model stops answering.** An agent that gets no answer from its model (most often: out of usage credits for that model) stops the run with `outcome: "error"`, `reason: "no-answer"` and the agent's name in `failedAgent`. The contract and the plan are first retried once on a fallback model, so this reaches you only when that also failed. Tell the user in one line which step stopped and the likely cause, and quote the run log's `[<failedAgent>] failed: …` line if `/workflows` shows it. Recommend: fix the credits or switch models, then relaunch with `resumeFromRunId` (same script, same args) so finished agents replay from cache instead of re-running.

## Step 5 — The review page (one format for every stop)

Every stop — the design contract, the plan, and each change review — is one page in one format: an overview first, the detail below it, a comment box on every item, and one action that sends all the comments back. Do not paste the document into chat, and do not summarize it at length: the page is the document.

**Render it:**

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/review-page.mjs --run-dir "<RUN_DIR>" --kind design|plan|changes [--batch <n>]
```

It prints `{out, kind, items}`; `out` is the page file.

**Show it:**

- **Publish `out` with the Artifact tool**, declaring `capabilities: {db: {}}`. The page's **Send** action stores the user's answer in the artifact's database at `responses/latest`. When the user says they sent it, read that document with the artifact data tool.
- **No Artifact tool on this host, or the user wants it local:** render again with `--standalone`, open the file in the browser, and ask the user to press **Copy** on the page and paste the result back. The page works from a local file with no network.

**Then say, in chat, only this:** the bottom line in one or two sentences, the link, anything under "say out loud" below, and how to send. Nothing else — the user reads the page.

**What comes back:** `{kind, verdict: "approve" | "changes" | "reject", comments: [{id, label, text, stop}], excludedTests}`. Take only an explicit `approve` as approval. Silence is not approval, and neither is a comment that sounds content.

### The design contract (`kind: design`)

Say out loud: the surfaces that change, any `qualityDeviations` (a departure from the default performance, scale and security rules is a decision the user should see), and any growth statement worse than linear.

- **approve, no comments** → write the plan against it:

  ```
  args: { brief, playbookDir, rosterPath, runDir, startFrom: "plan", approved: { refine: <manifest.refine> } }
  ```

  Get `manifest` from `node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs --manifest --run-dir "<RUN_DIR>"`. That call returns `awaiting-plan-approval`; save its results and come back to this step with `kind: plan`.
- **comments** → the Architect revises its own contract: the same call with `startFrom: "design"` and `comments: ["<label>: <text>", …]`. It stops again with `awaiting-design-approval`. Save, render, publish to the **same** artifact, ask again.
- **reject** → stop, and ask what should change in the brief.

### The plan (`kind: plan`) — the last stop before the build

Do this **in the same sitting as the interview**. The user's attention is already here; sending them away and pulling them back costs another context load. After this the agents are on their own.

Say out loud, every time they apply — these are the things a page is easy to skim past:

- **`claimChecks` verdict `unverifiable`** — every one. The plan is proceeding on an assumption nobody could settle from this checkout. This is the cheapest moment in the whole run to resolve one, and often the user simply knows the answer. **`refuted`** — check the final verdicts: a revision attempt (`planRevised: true`) does not prove the claim was resolved. **`verified`** — a count, not a list.
- **`assumptions`** — the questions the plan answered with a recommended default. One line each: the question and the answer taken.
- **`liveCheck`** — what the run needs to prove the feature on the running app, with each need's status. `prepare` means the run creates it before the build starts. `missing` means the run cannot get it: the criteria that depend on it will come back **not proven**, so the user either supplies it now or accepts that. If `liveCheck.mode` is `none`, say that the feature has no running surface to check.
- **`contractDifferences`** — every place the plan would build something different from the contract the user approved, with its consequence. The user chooses which of the two changes.
- **`batches`** — when the Architect proposes them, say how many, and that **approving the plan approves the split and one commit per verified batch on this branch**. The user can merge or re-cut batches with a comment.
- **`planSize.over`** — the plan is larger than agents read reliably; recommend a narrower brief or more batches.
- **`dataSource`**, in one line — what the verification will actually run against. Any `criteriaIssues` that reach this point are `unverifiable` ones: say which criterion can't be proven here and what would settle it.
- **`agentFailures`** — which check got no answer. Its silence is not a pass. `plan` in that list means the strongest model gave no plan and the fallback model wrote this one.
- **Where the planning time went** — one line from `timing` in `gate.json`: the three largest entries, in minutes.

Then the answer:

- **approve, no comments** → Step 6.
- **comments** → the Architect revises its own plan: `startFrom: "plan"`, `approved: { refine: <manifest.refine> }`, `comments: ["<label>: <text>", …]`. The revised plan is fact-checked and checked against the contract again, and stops again at this gate. A user who prefers to edit `plan.json` by hand may: the build reads that file.
- **reject** → stop, and ask what should change.

Before you hand off, ask yourself the question the rest of the run depends on: **is there anything left that a human could answer now?** If a step's guidance makes you uneasy, or a success criterion is ambiguous, or you're unsure whether something is in scope — raise it here. This is the last free moment.

## Step 6 — Build (`startFrom: "implement"`)

**Get the manifest and the starting point:**

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs --manifest --run-dir "<RUN_DIR>"
git rev-parse HEAD
```

The manifest is `{refine, design, plan}`, where `plan` holds the summary, each step's title and files, and the batches. **Pass the manifest, never the whole plan.** The build agents read the full plan from `RUN_DIR/plan.json` themselves; sending a whole plan back through `args` was slow and failed whenever the call had to be sent twice. If the manifest command exits with an error, a hand edit broke one of the files: show the user its one-line message and stop.

```
Workflow({
  scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
  args: { brief: "<the user's brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
          startFrom: "implement",
          approved: { refine: <manifest.refine>, plan: <manifest.plan> },
          userReviewers: [],            // the array in $PLAYBOOK_DIR/rosters/reviewers.user.json, or [] if absent or empty
          pluginRoot: "<PLUGIN_ROOT>",  // lets the run use the repository's own lint, format, type and complexity tools
          base: "<the commit from git rev-parse HEAD>" }
})
```

Always pass `approved` and `userReviewers`: omitting them makes the workflow spawn an agent to re-read what you already hold.

When the call completes, **save the results** (Step 4), render the change review (`--kind changes`), publish it, and report (Step 7).

### When the plan has batches

Make **one call per batch**, in order. Add to `args`:

```
batch: { index: <1-based>, count: <how many batches>, title: "<its title>", steps: [<its step numbers>] },
commit: true
```

For every batch after the first, `base` is the commit the previous batch made.

1. When a batch call completes: save the results, render `--kind changes --batch <n>`, publish it, and post **one line with the link**.
2. **Start the next batch at once** when the batch came back `passed` with a commit (`commit.sha` is set). The user reviews batch *n* while batch *n+1* is built — do not wait for them.
3. **Stop the train** when a batch is `needs-attention`, `blocked` or `error`, or when its commit was not made (`commit.problem` says why). The next batch would build on work that is not settled. Report per Step 7 and wait.
4. The last batch owes the live check: it can come back `not-proven`. Earlier batches report criteria a later batch satisfies under `notYet` — that is expected, not a failure.

### When review comments arrive on a batch

Read the answer. Tell the user, in one line per comment, which of these you did with it:

- **It changes work still to come** → pass it to every later batch call as `forward: ["<text>", …]`. The engineer treats it as outranking the plan and records it as a deviation.
- **It changes the batch that was reviewed** → a rework call, after the batch now running has finished: the reviewed batch's `batch`, plus `revisions: ["<text>", …]`, `commit: true`, and `base` set to the current commit. It applies only the comments, verifies only what they touch, and lands as a **new** commit. Then carry on with the remaining batches.
- **`excludedTests`** → one revision each: "Remove the test `<file::name>` — excluded at review."
- **A comment marked `stop`** → stop the running workflow **now** with the task-stop tool, before anything else. The user saw something that makes the work in flight wrong. Then ask how to go on.

A comment you cannot place — you cannot tell whether it is about built work or later work — is asked about once, with your recommendation.

For a plan with no batches the same rules apply to the one change review: comments become a rework call with `revisions` (no `batch`, no `commit`).

### Fields that need you

A build returns `{outcome, batch, changes, tests, results, notYet, verifyPassed, liveProven, liveCheckPrep, environmentIssues, hygiene, growthChecks, commit, conflicts, impossibleCriteria, escalations, punted, polishApplied, deferred, unresolvedBlocking, agentFailures, verifyNeedsApproval, suiteGreen, changedFiles, outputTokens}` (or the `no-answer` stop above).

- **`outcome: "passed"` means proven** — the suite passed **and** the running feature was exercised. **`not-proven`** means the tests pass and nothing else failed, but no live check ran where one was required: say so in those words, name what was missing (`liveCheckPrep.failed`, or the `missing` needs), and never report it as passed.
- **`environmentIssues` non-empty** — the environment failed, not the code: a database or service was down, a credential was missing, the suite hung. The run stopped without sending an engineer at healthy code. Present each problem with its evidence; once it is fixed, relaunch with `resumeFromRunId`.
- **`conflicts` non-empty** — the loop found revisions that clash with the requirements/plan and **stopped there**, because only a human can settle them. Present each (`finding` vs. `conflictsWith`) and ask how to resolve; on the user's decision, re-run this call with that decision in the brief.
- **`escalations` non-empty** — an agent hit something the plan didn't predict. If `outcome` is `blocked`, work stopped there. Otherwise the agent found a way forward and kept going — surface these anyway, since a human should confirm the path it chose.
- **`impossibleCriteria` non-empty** — Verify found that a success criterion **cannot be met by correct code**: the target itself is wrong. Present the criterion and what Verify found, and get a corrected criterion before re-running — **re-running with the same criteria repeats the whole cost for the same result.**
- **`agentFailures` non-empty** — these agents got no answer from their model, so their checks did not happen (a missing review is not a clean review). The run cannot report `passed` while any are listed.
- **`verifyNeedsApproval` non-empty** — Verify declined to run risky/destructive steps. Surface them; the user runs or authorizes them out of band.
- **`growthChecks` with `holds: false`** — a workflow's time grew faster than the design contract said it would. That is a finding against the approved design, not a detail.
- **`hygiene.remaining` non-empty** — what the repository's own tools still report on the changed files. `/masterdevs:hygiene` shows it in full.

## Step 7 — Report

Read `${CLAUDE_PLUGIN_ROOT}/references/reporting.md` and follow it. That file owns the structure, the altitude rules, and the 25-line cap. The change review page carries the detail; the chat report carries the decisions and the link.

Feature-run specifics on top of it:

- **Bottom line** is framed against the success criteria from the confirmed intent — not against the `outcome` word. `not-proven` is never rounded up to "done".
- **Needs you** draws from `conflicts`, `escalations`, `environmentIssues`, `verifyNeedsApproval`, `unresolvedBlocking`, `agentFailures`, a failed `growthChecks` entry, and an unproven live check. Each gets a recommendation and a stated default.
- **For the record** covers changes that departed from the plan (a count; the page lists them), `polishApplied` (say plainly: regression-checked, **not** re-reviewed — that trade is deliberate), `punted` (the backlog this run generated), `deferred`, tests the engineer itself rated low value, and any escalations the agents resolved themselves. One line each.
- **`suiteGreen` is the worktree fingerprint the full test suite last passed on.** It speaks only for the suite — `verifyPassed` covers the live criteria. Do not re-run the suite in this session (before a push, in a pre-push check, when asked "are the tests green?") without first recomputing the fingerprint and comparing: `IDX="$(mktemp -u)"; GIT_INDEX_FILE="$IDX" git add -A >/dev/null && GIT_INDEX_FILE="$IDX" git write-tree; rm -f "$IDX"` (leaves the worktree and real index untouched — stages into a throwaway index). Match → the suite result stands; say so instead of re-running. No match (new edits, a merge, a rebase) → a re-run is justified. A full suite is minutes of wall clock; re-running it on an unchanged tree was one of the largest measured time costs of this loop.
- **Stats line:** wall clock, agents, `outputTokens`, the review page links, `RUN_DIR`, and the **interruption count** for this feature — interview and every review stop included. That last number is the metric this design optimizes, so it belongs in every report.
- Note pattern/lesson **candidates** were staged, not promoted — one clause, reviewable with `/masterdevs:playbook`.
- **A bug found after this run is worth recording.** If the user later reports a defect in this feature, offer `/masterdevs:playbook` to record it with its type and the step that should have caught it — that record is what teaches the next run.
