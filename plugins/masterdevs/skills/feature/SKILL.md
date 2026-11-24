---
name: feature
description: "Run the full masterdevs feature loop on a brief: interview you until the intent is settled, agree the design contract when the feature changes one, plan it (stop for your approval), then build unattended — Implement → Refactor → Verify ∥ Review → Iterate → Polish — in a single worktree, in reviewable batches when the plan is large, stopping only for a dead end or a plan-conflict. Invoke as /masterdevs:feature <brief>. For one phase on its own, use /masterdevs:research, /masterdevs:plan, /masterdevs:review, or /masterdevs:hygiene."
---

# /masterdevs:feature — orchestrated feature development

You are running the masterdevs feature loop. The user's brief follows the command. Work through these steps in order. Report **outcome first** (per the user's communication rules), demoting mechanism to supporting detail.

The engine is a single RPI-style loop in one worktree — **Research → Plan → Implement → Refactor → (Verify ∥ Review) → Iterate**, closing with a **Polish** pass — where each phase runs in a fresh context seeded by the prior phase's terse artifact, so context stays small and cheap. Verify and Review run concurrently (both are read-only). The loop buys another round **only** for critical/high findings or a failed verification; medium/low findings are batched into the single closing Polish pass instead. It runs **autonomously**: it stops only when Research has a blocking question, when Iterate surfaces a plan-conflict, or when it finishes.

Three things the user decides on: the **design contract** (only when the feature changes a table, an API, a message, a query, an algorithm, the structure of a workflow, a flow, a dependency or a UI surface), the **plan**, and the **change review** of what was built. Each one starts as a short summary in the session. The user proceeds from the summary, or asks for the page: one review document for the worktree, with one tab for each thing that was up for review. Each agent's result is saved once and rendered from that one copy — no agent writes a second, readable version.

## Step 0 — Resolve paths (do this first)

- `PLUGIN_ROOT` = `${CLAUDE_PLUGIN_ROOT}` (this plugin's cache dir — read-only seeds; wiped on update).
- `DATA_DIR` = `${CLAUDE_PLUGIN_DATA}` if it resolves to a real absolute path; **otherwise fall back** to `~/.claude/plugins/data/masterdevs-masterclaude/` (the `<plugin>-<marketplace>` id; create it). All mutable state lives here — never write learned data under `PLUGIN_ROOT`.
- `PLAYBOOK_DIR` = `$DATA_DIR/playbook`
- `ROSTER_PATH` = `$PLAYBOOK_DIR/rosters/reviewers.json`
- `RUN_DIR` = a **unique-per-run** scratch dir for this run's documents (`requirements.json`, `design.json`, `plan.json`, `gate.json`, `changes.json`), outside the user's repo so nothing needs gitignoring. Build it as `$DATA_DIR/runs/<repo-slug>/<run-id>/`, where `<repo-slug>` is the basename of the git toplevel (`git rev-parse --show-toplevel`, falling back to `$(pwd)`) and `<run-id>` is a fresh identifier you generate **now** — a timestamp plus a short random suffix (e.g. `20260724-143512-a3f9`), optionally prefixed with a short kebab slug of the brief. Create it. The review document of the worktree is kept beside the run folders, in `$DATA_DIR/runs/<repo-slug>/review/`, so a second run in the same worktree adds its tabs to the same document.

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

**This is the highest-leverage step in the whole command.** Read `${CLAUDE_PLUGIN_ROOT}/references/interview.md` and follow it. It is the shared protocol — `/masterdevs:research` runs the same one standalone.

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

Pass `intent` whenever you interviewed. Research then treats scope as settled and spends its budget researching the code instead of re-deriving what to build. Omit it only when you skipped the interview. `verifyOn` is the seventh restate line — it becomes the verification's `dataSource`, so the run can say up front whether it can actually reach the data that proves the feature works.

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

## Step 5 — Every stop: the summary first, the page on request

Every stop — the design contract, the plan, and each change review — goes the same way. Do not paste the document into chat.

### 1. Print the summary and ask

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/review-page.mjs --run-dir "<RUN_DIR>" --kind design|plan|changes [--batch <n>] --summary
```

It prints `{kind, text, words, recommend, reasons, answers}`. **Print `text` as it is.** Do not rewrite it, and add only the lines the stop sections below name. The script writes it from the same data as the page and keeps it under 300 words. It says what the document does, what in it needs a decision, which answer is recommended, and the answers the user can give. Then end the turn and wait. A change review of a batch is the one exception: see **When the plan has batches**.

### 2. Act on the answer

- **`proceed`** → record that the stage was passed without a review, and continue:

  ```
  node ${CLAUDE_PLUGIN_ROOT}/scripts/review-page.mjs --run-dir "<RUN_DIR>" --kind <kind> [--batch <n>] --doc --not-reviewed
  ```

  The stage gets a tab marked "Not reviewed". **Do not publish for this.** The tab reaches the published document the next time a page is opened for review.
- **`review`** → open the page (below) and wait for the user's Send.
- **`keep the design`** (the plan stop offers it when the plan differs from the agreed design) → see the plan stop.
- **Other words** → they are comments. Treat each one as a comment on the document and revise it, as for a page answer that asks for a revision. When you cannot tell which of the answers the words mean, ask once, with the recommended answer first.

Silence is not an answer. Do not proceed because time passed.

### 3. Open the page

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/review-page.mjs --run-dir "<RUN_DIR>" --kind <kind> [--batch <n>] --doc
```

It prints `{out, kind, items, tab, tabs, waits, waitingTab, closed, url, answerFile}`. `out` is the review document of the worktree. This document is added as a new tab. Every earlier tab stays, read-only, with what the user sent back on it, so the document is also the history of the reviews. A page that was open for another stage is closed by this one: when `closed` is not empty, say in one line which review was closed.

- **Publish `out` with the Artifact tool**, with `capabilities: {db: {}, comments: {}}`. The file path is the same each time, so each publish updates the same artifact. When `url` is not empty and this session did not publish that address itself, an earlier session did: publish to that `url`. Read that artifact first when the host asks for it. The local file is the complete document, built from every tab on disk, so publish it as it is. After the first publish, record the address:

  ```
  node ${CLAUDE_PLUGIN_ROOT}/scripts/review-page.mjs --run-dir "<RUN_DIR>" --doc-url "<the artifact address>"
  ```

- **No Artifact tool on this host, or the user wants it local:** add `--standalone`, open the file in the browser, and ask the user to press **Copy** on the page and paste the result back. The page works from a local file with no network.

**Then say only this:** the link, and that the page waits for their Send. The summary is already in the session.

### 4. Take the answer — the page answer comes before words in chat

**The page has no approve and no reject.** The user comments on any part or on any words they select, saves a choice on each decision, and presses **Send**. Send stores the answer in the artifact's database at `responses/latest`. Where the host allows it, the same press also starts a turn in this session, with one artifact comment that starts with `Review sent from the page`. That comment carries no content. The page tells the user: the session starts in less than a minute, and if it does not, type `sent`.

**While a page waits, every turn starts the same way, whatever started it** — the comment from the page, the word `sent`, or any other words from the user:

1. Read `responses/latest` with the artifact data tool and save it to a file. (On a local page, save what the user pasted.)
2. Give the file to the one gate:

   ```
   node ${CLAUDE_PLUGIN_ROOT}/scripts/review-page.mjs --run-dir "<RUN_DIR>" --answer "<file>"
   ```

3. **It accepts** → it prints `{accepted, tab, kind, batch, goAhead, comments, decisions, excludedTests, line, answerFile}`. **Say `line` first, as it is** ("I have your review: 2 comments, 1 decision."), so the user knows the session has it. Then act on the answer in `answerFile`. The page answer is the answer: when the words in chat say something different, follow the page and say in one line that you did. Then resolve the comment thread, when a comment started the turn.
4. **It refuses (exit code 2)** → there is no new answer from the page: the stored one is for an earlier tab, or nothing waits. **Do not act on it.** When the user wrote words, act on those words by part 2. When the user wrote `sent`, or the comment from the page started the turn, say that no answer arrived and ask them to press Send again.

**The answer** is `{kind, tab, goAhead, comments: [{id, label, text, stop, quote?}], decisions: [{id, label, state: "saved" | "deferred" | "open", choice, planned}], excludedTests}`.

- **`goAhead: true` is the go-ahead.** The page sets it only when there is no comment, no excluded test, and no decision that changes the document or still needs an answer.
- **Anything else asks for a revision.** Revise, then start this step again from the summary of the revised document. A comment that sounds content is not a go-ahead.

Pass each comment and each decision on as one line of text:

- A comment: `"<label>: <text>"`. A comment with a `quote` is about those exact words on the page, not the whole item: `"<label>, on \"<quote>\": <text>"`.
- A decision with `state: "saved"`: `"Decision \"<label>\": chose \"<choice>\""`. Pass every saved decision, also one with `planned: true` (the choice the document is already written on), so that the answer is recorded.
- A decision with `state: "deferred"`: `"Decision \"<label>\": deferred. Keep the present choice and keep the question open."`
- A decision with `state: "open"`: nothing.

After a revision the new tab shows what each of those lines changed, with links to the changed places, and the tab before it shows what the user sent.

### The design contract (`kind: design`)

The summary names the surfaces that change and each departure from the default performance, scale and security rules. It recommends a review when a departure or an open decision needs the user. Add one line in chat for a growth statement worse than linear: the summary cannot tell that from the text.

- **`proceed` or the go-ahead** → write the plan against it:

  ```
  args: { brief, playbookDir, rosterPath, runDir, startFrom: "plan", approved: { research: <manifest.research> } }
  ```

  Get `manifest` from `node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs --manifest --run-dir "<RUN_DIR>"`. That call returns `awaiting-plan-approval`; save its results and start Step 5 again with `kind: plan`.
- **comments or decisions** → the Architect revises its own contract: the same call with `startFrom: "design"` and `comments: [<the lines above>]`. It stops again with `awaiting-design-approval`. Save the results and start Step 5 again with the revised contract.

### The plan (`kind: plan`) — the last stop before the build

Do this **in the same sitting as the interview**. The user's attention is already here; sending them away and pulling them back costs another context load. After this the agents are on their own.

**Does the plan agree with the design?** The summary answers this first, and the answer decides the stop:

- **It agrees** — the summary says "The plan agrees with the design you agreed", with the changes from the user's comments when there were any. The plan page does not show the overview of the design again. The recommended answer is `proceed`, unless one of the items below needs the user.
- **It differs** — the summary names each difference, what the design says, what the plan says, and the effect. **Always ask, and never build past a difference without an answer.** The recommended answer is `review`. The user has three answers:
  - `review` → open the page; each difference is a decision on it.
  - `proceed` → build as the plan says. Say in one line that the build departs from the design in those places.
  - `keep the design` → the Architect corrects the plan to match the design: the revision call below, with one comment for each difference: `"Keep the design: <the difference>. The design says: <what the design says>."`. The corrected plan is checked against the design again. When the check finds no difference, record the stage (`--doc --not-reviewed`), say so in one line, and go to Step 6. When it still finds one, stop again with the new summary.
- **The check did not run** — the summary says so. That is not agreement: the recommended answer is `review`.

The summary also carries, when they apply: the claims nobody could settle from this checkout (`unverifiable`) and the claims still `refuted`, the success criteria this checkout cannot prove, the live check and what it is missing, the batches (**`proceed` or a go-ahead approves the split and one commit for each verified batch on this branch**), a plan larger than agents read reliably, and each check that got no answer. Each of these is a reason the summary recommends a review. Add in chat only what the summary cannot know:

- **An `unverifiable` claim the user can settle from memory.** This is the cheapest moment in the whole run to resolve one. Ask it in one line.
- **`dataSource`**, in one line — what the verification will run against.
- **Where the planning time went** — one line from `timing` in `gate.json`: the three largest entries, in minutes.

Then the answer:

- **`proceed` or the go-ahead** → Step 6.
- **comments or decisions** → the Architect revises its own plan: `startFrom: "plan"`, `approved: { research: <manifest.research> }`, `comments: [<the lines above>]`. The revised plan is fact-checked and checked against the contract again, and stops again at this gate. A user who prefers to edit `plan.json` by hand may: the build reads that file.

Before you hand off, ask yourself the question the rest of the run depends on: **is there anything left that a human could answer now?** If a step's guidance makes you uneasy, or a success criterion is ambiguous, or you're unsure whether something is in scope — raise it here. This is the last free moment.

## Step 6 — Build (`startFrom: "implement"`)

**Get the manifest and the starting point:**

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs --manifest --run-dir "<RUN_DIR>"
git rev-parse HEAD
```

The manifest is `{research, design, plan}`, where `plan` holds the summary, each step's title and files, and the batches. **Pass the manifest, never the whole plan.** The build agents read the full plan from `RUN_DIR/plan.json` themselves; sending a whole plan back through `args` was slow and failed whenever the call had to be sent twice. If the manifest command exits with an error, a hand edit broke one of the files: show the user its one-line message and stop.

```
Workflow({
  scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
  args: { brief: "<the user's brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
          startFrom: "implement",
          approved: { research: <manifest.research>, plan: <manifest.plan> },
          userReviewers: [],            // the array in $PLAYBOOK_DIR/rosters/reviewers.user.json, or [] if absent or empty
          pluginRoot: "<PLUGIN_ROOT>",  // lets the run use the repository's own lint, format, type and complexity tools
          base: "<the commit from git rev-parse HEAD>" }
})
```

Always pass `approved` and `userReviewers`: omitting them makes the workflow spawn an agent to re-read what you already hold.

When the call completes, **save the results** (Step 4), and report (Step 7). The report starts with the summary of the change review (Step 5, `--kind changes`) and ends with its question; act on the answer by Step 5.

### When the plan has batches

Make **one call per batch**, in order. Add to `args`:

```
batch: { index: <1-based>, count: <how many batches>, title: "<its title>", steps: [<its step numbers>] },
commit: true
```

For every batch after the first, `base` is the commit the previous batch made.

1. When a batch call completes: save the results, print the summary (`--kind changes --batch <n> --summary`), and record the batch in the document with `--doc --not-reviewed`. That record does not close a page the user has open for an earlier batch.
2. **Start the next batch at once** when the batch came back `passed` with a commit (`commit.sha` is set). **Do not wait for an answer to the summary.** The user can say `review batch <n>` at any time: open that batch's page by Step 5 part 3, and let the build continue while they read. No answer means the batch stays "Not reviewed".
3. **Stop the train** when a batch is `needs-attention`, `blocked` or `error`, or when its commit was not made (`commit.problem` says why). The next batch would build on work that is not settled. Report per Step 7 and wait.
4. The last batch owes the live check: it can come back `not-proven`. Earlier batches report criteria a later batch satisfies under `notYet` — that is expected, not a failure.

### When review comments arrive on a batch

Take the answer by Step 5 part 4. `goAhead: true` means there is nothing to do for that batch. Otherwise tell the user, in one line per comment, which of these you did with it:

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

Read `${CLAUDE_PLUGIN_ROOT}/references/reporting.md` and follow it. That file owns the structure, the altitude rules, and the 25-line cap. The report starts with the summary of the change review and adds only what the summary does not carry. The review document carries the detail.

Feature-run specifics on top of it:

- **Bottom line** is framed against the success criteria from the confirmed intent — not against the `outcome` word. `not-proven` is never rounded up to "done".
- **Needs you** draws from `conflicts`, `escalations`, `environmentIssues`, `verifyNeedsApproval`, `unresolvedBlocking`, `agentFailures`, a failed `growthChecks` entry, and an unproven live check. Each gets a recommendation and a stated default.
- **For the record** covers changes that departed from the plan (a count; the page lists them), `polishApplied` (say plainly: regression-checked, **not** re-reviewed — that trade is deliberate), `punted` (the backlog this run generated), `deferred`, tests the engineer itself rated low value, and any escalations the agents resolved themselves. One line each.
- **`suiteGreen` is the worktree fingerprint the full test suite last passed on.** It speaks only for the suite — `verifyPassed` covers the live criteria. Do not re-run the suite in this session (before a push, in a pre-push check, when asked "are the tests green?") without first recomputing the fingerprint and comparing: `IDX="$(mktemp -u)"; GIT_INDEX_FILE="$IDX" git add -A >/dev/null && GIT_INDEX_FILE="$IDX" git write-tree; rm -f "$IDX"` (leaves the worktree and real index untouched — stages into a throwaway index). Match → the suite result stands; say so instead of re-running. No match (new edits, a merge, a rebase) → a re-run is justified. A full suite is minutes of wall clock; re-running it on an unchanged tree was one of the largest measured time costs of this loop.
- **Stats line:** wall clock, agents, `outputTokens`, the review document link (when it was published), `RUN_DIR`, and the **interruption count** for this feature — interview and every review stop included. That last number is the metric this design optimizes, so it belongs in every report.
- Note pattern/lesson **candidates** were staged, not promoted — one clause, reviewable with `/masterdevs:playbook`.
- **A bug found after this run is worth recording.** If the user later reports a defect in this feature, offer `/masterdevs:playbook` to record it with its type and the step that should have caught it — that record is what teaches the next run.
