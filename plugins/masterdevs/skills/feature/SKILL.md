---
name: feature
description: "Run the full masterdevs feature loop on a brief: interview you until the intent is settled, plan it (stop for your approval), then build unattended — Implement → Refactor → Verify ∥ Review → Iterate → Polish — in a single worktree, stopping only for a dead end or a plan-conflict. Invoke as /masterdevs:feature <brief>. For one phase on its own, use /masterdevs:research, /masterdevs:plan, /masterdevs:review, or /masterdevs:hygiene."
---

# /masterdevs:feature — orchestrated feature development

You are running the masterdevs feature loop. The user's brief follows the command. Work through these steps in order. Report **outcome first** (per the user's communication rules), demoting mechanism to supporting detail.

The engine is a single RPI-style loop in one worktree — **Research → Plan → Implement → Refactor → (Verify ∥ Review) → Iterate**, closing with a **Polish** pass — where each phase runs in a fresh context seeded by the prior phase's terse artifact, so context stays small and cheap. Verify and Review run concurrently (both are read-only). The loop buys another round **only** for critical/high findings or a failed verification; medium/low findings are batched into the single closing Polish pass instead. A repository that turns on `quality` in `.masterdevs/harness.json` gets an independent quality check with checked fix batches in place of Polish. It runs **autonomously**: it stops only when Research has a blocking question, when Iterate surfaces a plan-conflict, or when it finishes.

The user decides on one thing after the interview: the **plan**, shown in the session. Each agent's result is saved once, and every later step reads that one copy — no agent writes a second, readable version.

## Step 0 — Resolve paths (do this first)

- `PLUGIN_ROOT` = `${CLAUDE_PLUGIN_ROOT}` (this plugin's cache dir — read-only seeds; wiped on update).
- `DATA_DIR` = `${CLAUDE_PLUGIN_DATA}` if it resolves to a real absolute path; **otherwise fall back** to `~/.claude/plugins/data/masterdevs-masterclaude/` (the `<plugin>-<marketplace>` id; create it). All mutable state lives here — never write learned data under `PLUGIN_ROOT`.
- `PLAYBOOK_DIR` = `$DATA_DIR/playbook`
- `ROSTER_PATH` = `$PLAYBOOK_DIR/rosters/reviewers.json`
- `RUN_DIR` = a **unique-per-run** scratch dir for this run's documents (`requirements.json`, `plan.json`, `gate.json`, `changes.json`, `execution.json`), outside the user's repo so nothing needs gitignoring. Build it as `$DATA_DIR/runs/<repo-slug>/<run-id>/`, where `<repo-slug>` is the basename of the git toplevel (`git rev-parse --show-toplevel`, falling back to `$(pwd)`) and `<run-id>` is a fresh identifier you generate **now** — a timestamp plus a short random suffix (e.g. `20260724-143512-a3f9`), optionally prefixed with a short kebab slug of the brief. Create it.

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
4. **Say what the last runs learned that waits for a yes:**

   ```
   node ${CLAUDE_PLUGIN_ROOT}/scripts/playbook.mjs --playbook-dir "$PLAYBOOK_DIR" --status
   ```

   No models, under a second, changes nothing. If it lists proposed candidates (seen twice or more, or behind a reported bug), say so in one line: `3 lessons wait for your yes in /masterdevs:playbook`. Do not promote them here: nothing reaches an agent without a person's yes, and how often agents repeated something is not that yes.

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

Then read which optional capabilities this repository turned on:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/harness.mjs config
```

Keep the `capabilities` object it prints and pass it, with `pluginRoot`, in **every** workflow call below. Exit code 2 means `.masterdevs/harness.json` is broken: show its one-line message and stop. No JSON at all means the command did not run: say so and stop. Never go on with an empty or guessed `capabilities` object.

**Report warnings to the user and let them decide.** Do not fix anything yourself — rebuilding a test database or stashing someone's work can break another session that's mid-run. Show each warning with its suggested action in one line and ask whether to proceed or settle it first. If everything passes, say so in one line and move on.

## Step 4 — Research and plan (first call, stops for approval)

The workflow ships as a plain file — call it by path. It runs in the **current worktree**, so invoke `/masterdevs:feature` from the feature's worktree/branch. **Pass `args` as a real JSON object, never a stringified/escaped blob** (a stringified value reaches the script as one string and the run fails). Substitute resolved absolute paths (no `<...>` placeholders or literal `$VARS`):

```
Workflow({
  scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
  args: { brief: "<the user's brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
          intent: {outcome, user, whyNow, success, constraint, outOfScope, verifyOn},
          capabilities: {…}, pluginRoot: "<PLUGIN_ROOT>" }   // from Step 3
})
```

Pass `intent` whenever you interviewed. Research then treats scope as settled and spends its budget researching the code instead of re-deriving what to build. Omit it only when you skipped the interview. `verifyOn` is the seventh restate line — it becomes the verification's `dataSource`, so the run can say up front whether it can actually reach the data that proves the feature works.

The call returns a **run id** at once and notifies you when the workflow completes. Pass no other option: there is no background flag to set. The status pane opens on its own and shows the current step and the expected finish time; `/masterdevs-status` opens it if the user does not see it. **Do not post status messages while a call runs** — the pane is the status. Speak when the call returns.

### Save the results — after EVERY workflow call in this skill

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs <runId> --run-dir "<RUN_DIR>"
```

It copies each agent's result out of the run's own record into `RUN_DIR` — `requirements.json`, `plan.json`, and the call's own result as `gate.json` (a stop for you) or `changes.json` (a build). It costs no model time, and it prints one line of JSON: `{written, missing, invalid, timing}`.

- `invalid` non-empty → an agent's newest result did not have the shape the next step needs. Say which, and stop: do not build from an older copy.
- Exit code 2 with "not found" → this host keeps no readable run record. Relaunch the same call with `resumeFromRunId` and `persist: true` added to `args`: finished agents replay from cache, and one small agent writes the files.

These JSON files are the only copies. A person may edit one between calls; the next call reads the file, so the edit wins.

Then update the run's execution record — its starting revision, checkpoints and status, kept beside those files as `execution.json`:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/harness.mjs record --run-dir "<RUN_DIR>" --outcome <the call's outcome>
```

### What the first call returns

- `{outcome: "needs-clarification", openQuestions, assumptions, criteriaIssues?}` — something must be settled before anything is built. Each open question arrives with a `recommended` answer and a `why`: present it that way, so the user can accept in one word. Only questions where the two answers lead to **different plans** stop the run; the rest are answered with the recommended default and shown later as `assumptions`. When `criteriaIssues` is present, **the success criteria themselves cannot be satisfied**: two of them contradict, or one names a target correct code can never produce — classically a number that is the *current, buggy* output. Get the user's answer and re-run with it folded into the brief. Do not talk them past this; a criterion that can't be met poisons the whole run.
- `{outcome: "awaiting-plan-approval", summary, stepCount, assumptions, liveCheck, planSize, claimChecks, patterns?, criteriaIssues, planRevised, agentFailures, dataSource, requirementsPath, planPath, outputTokens}` — the plan is ready. Go to Step 5.
- `{outcome: "error", reason: "no-answer", failedAgent, notes}` — see **When a model stops answering** below.

**When a model stops answering.** An agent that gets no answer from its model (most often: out of usage credits for that model) stops the run with `outcome: "error"`, `reason: "no-answer"` and the agent's name in `failedAgent`. The Plan is first retried once on a fallback model, so this reaches you only when that also failed. Tell the user in one line which step stopped and the likely cause, and quote the run log's `[<failedAgent>] failed: …` line if `/workflows` shows it. Recommend: fix the credits or switch models, then relaunch with `resumeFromRunId` (same script, same args) so finished agents replay from cache instead of re-running.

## Step 5 — Plan approval gate (STOP — the last interruption before the run goes dark)

Do this **in the same sitting as the interview**. The user's attention is already here; sending them away and pulling them back costs another context load.

Read `RUN_DIR/plan.json` (and `RUN_DIR/requirements.json` for context), then read `${CLAUDE_PLUGIN_ROOT}/references/reporting.md` and follow its **Plan previews** guidance. Choose the smallest useful form for this plan; sentences and diagrams are optional. Include compact decision and verification notes and a link to the full plan. Keep the full steps, resolved patterns, and acceptance criteria in the artifact. Ask the user to **approve, edit, or reject**. Do not proceed until approved. Silence is not an answer.

**Decision review** — only when `capabilities.decisions` is true and the gate returned `decisions`. The plan names the few choices a person should judge; review those instead of the whole plan.

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/decisions.mjs sync --run-dir "<RUN_DIR>"
```

It keeps earlier answers that still hold and prints `{decisions, byClass, states, blocking, contradictions, reviewMinutes}`. When `byClass` has no `required` and no `recommended` decision and `contradictions` is empty, every decision is settled or for information: give the counts in one line and continue with the preview below. Otherwise, even when nothing blocks the build:

1. `node ${CLAUDE_PLUGIN_ROOT}/scripts/decisions.mjs page --run-dir "<RUN_DIR>"` writes `RUN_DIR/decisions.html`. Publish it with the Artifact tool with `capabilities: {db: {}}`, and publish the same file path again after each revision so the link stays the same. In chat, give one line: how many decisions need the user, the link, and "approve or change each question, press Send answers, then tell me sent".
2. When the user says sent, read the `responses/latest` document of that artifact with `ArtifactData`, save it as `RUN_DIR/answers.json`, and run `decisions.mjs answer --run-dir "<RUN_DIR>" --file "<RUN_DIR>/answers.json" --by "<the user>"`.
3. Act on its output. `refused` lists answers given to an older version of a decision: say which ones and ask again on the page. `revise` lists one change per line for the Architect: run the **Edit** path below with those lines as `comments`, then save the results, run `sync` and `page`, and publish again. A draft (`final: false`) changes nothing: wait for the final answers. Comments are not approvals; say them back in one line.
4. The plan is approved when `answer` (or `decisions.mjs check`) shows no `blocking` and no `contradictions`. Then go to Step 6 without asking again.

**Surface what the plan assumed but couldn't confirm.** The workflow fact-checks the plan's claims about the code before you ever see it, and returns `claimChecks`:

- **`unverifiable`** — say these out loud, every one. The plan is proceeding on an assumption nobody could settle from this checkout ("the production count was never checked"). This is the cheapest moment in the whole run to resolve one, and often the user simply knows the answer.
- **`refuted`** — check the final verdicts: a revision attempt (`planRevised: true`) does not prove the claim was resolved. Surface any still-refuted claim and its consequence. If a correction changed the proposed design, mention the change briefly.
- **`verified`** — a count, not a list.

Also say, in one line each, when they apply:

- **`assumptions`** — what research left open, each with the answer the plan was built on. Present each with that answer as the recommendation, so the user can accept in one word or change it.
- **`patterns`** — the repository's approved patterns the plan follows, each pinned at a version. A count for those followed as written. Each one with a `deviation` is a decision: say what departs and why, and recommend keeping the pattern unless the reason holds.
- **`liveCheck`** — what the live check of the running feature needs. A need with status `missing` means the criteria that depend on it will end as not proven; the user decides that now.
- **`dataSource`** — what the verification will actually run against. If it says the data isn't reachable here, that's a decision the user should make now, not read about at the end.
- **`criteriaIssues`** — any that reach this point are `unverifiable` ones: say which criterion can't be proven here and what would settle it.
- **`planSize.over`** — the plan is larger than agents read reliably. Recommend a cut.
- **`agentFailures`** — say which check got no answer: its silence is not a pass. `plan` in that list means the strongest model gave no plan and the fallback model wrote this one.
- **Where the planning time went** — one line from `timing` in `gate.json`: the three largest entries, in minutes.

Then the answer:

- **Approve** → Step 6.
- **Edit** → the Architect revises its own plan. Pass each change the user asked for as one line of text:

  ```
  args: { brief, playbookDir, rosterPath, runDir, startFrom: "plan", capabilities, pluginRoot,
          approved: { research: <manifest.research> }, comments: ["<one change>", …] }
  ```

  Get `manifest` from `node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs --manifest --run-dir "<RUN_DIR>"`. The revised plan is fact-checked again and stops at this gate again: save its results and start this step again. A user who prefers to edit `plan.json` by hand may: the build reads that file, so the edit wins.
- **Reject** → run `harness.mjs record --run-dir "<RUN_DIR>" --outcome cancelled`, then stop. Ask what to change in the brief.

Before you hand off, ask yourself the question the rest of the run depends on: **is there anything left that a human could answer now?** After this gate the agents are on their own until they finish. If a step's guidance makes you uneasy, or a success criterion is ambiguous, or you're unsure whether something is in scope — raise it here. This is the last free moment.

## Step 6 — Build (`startFrom: "implement"`)

**Get the manifest:**

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/run-artifacts.mjs --manifest --run-dir "<RUN_DIR>"
```

The manifest is `{research, plan}`, where `plan` holds the summary and each step's title and files. **Pass the manifest, never the whole plan.** The build agents read the full plan from `RUN_DIR/plan.json` themselves; sending a whole plan back through `args` was slow and failed whenever the call had to be sent twice. If the manifest command exits with an error, a hand edit broke one of the files: show the user its one-line message and stop.

With `capabilities.decisions` on, run `node ${CLAUDE_PLUGIN_ROOT}/scripts/decisions.mjs check --run-dir "<RUN_DIR>"` first. Exit 1 means a decision still needs the user or two approved choices contradict: go back to Step 5. The manifest carries the approved choices to every build agent; a build sent with an open required decision returns `outcome: "blocked"`, `reason: "decisions-unresolved"`.

**Mark where the build starts**, so the check after it can see exactly what the build changed:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/harness.mjs record --run-dir "<RUN_DIR>" --checkpoint build
```

If the manifest's plan pins patterns, check that none moved since it was approved:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/patterns.mjs pins --plan "<RUN_DIR>/plan.json"
```

Exit 1 names each pattern whose version or status changed. The plan stays as approved; tell the user which rule moved, and recommend re-planning (Step 5, Edit) when the change touches a step.

```
Workflow({
  scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/feature-loop.js",
  args: { brief: "<the user's brief>", playbookDir: "<PLAYBOOK_DIR>", rosterPath: "<ROSTER_PATH>", runDir: "<RUN_DIR>",
          startFrom: "implement",
          approved: { research: <manifest.research>, plan: <manifest.plan> },
          userReviewers: [],            // the array in $PLAYBOOK_DIR/rosters/reviewers.user.json, or [] if absent or empty
          capabilities: {…},            // from Step 3
          pluginRoot: "<PLUGIN_ROOT>" } // lets the run use the repository's own tools, and keep checkpoints
})
```

Always pass `approved` and `userReviewers`: omitting them makes the workflow spawn an agent to re-read what you already hold.

When the call completes, **save the results** (Step 4). Then check that the build left the repository's protected files alone — `.masterdevs/` and the paths its `.masterdevs/harness.json` lists, such as acceptance tests:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/harness.mjs protected --run-dir "<RUN_DIR>" --since build --plan "<RUN_DIR>/plan.json"
```

Exit 1 lists each protected file the build changed that no approved plan step names.

When `capabilities.fitness` is true, run the repository's architecture rules once more on everything the build changed:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/fitness.mjs run --run-dir "<RUN_DIR>" --since build --out "<RUN_DIR>/fitness.json"
```

Exit 1 names each blocking rule in `blocking`. A blocking rule is never reported as passed, whatever the build's `outcome` says: present its evidence and `remediation` as needing the user. Records with `mandatory: false` are advice; list them in one line.

When `capabilities.structure` is true, map what the build changed for the person who reviews it:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/structure.mjs diff --run-dir "<RUN_DIR>" --since build --out "<RUN_DIR>/structure"
```

It writes `structure.json`, `structure.html` and `structure.md` (for a pull request description). The repository's own extractors in `.masterdevs/extractors/` read the base and the head; with none, it lists files only and says so. Publish `structure.html` with the Artifact tool with `capabilities: {db: {}}` and give the link in the report. If the user sends a review from the page, read `responses/latest` with `ArtifactData`, save it as `RUN_DIR/structure/review.json`, and run `structure.mjs feedback --out "<RUN_DIR>/structure" --file "<RUN_DIR>/structure/review.json" --by "<the user>"`.

When `capabilities.conformance` is true, record whether the built code keeps the approved design. It reads the conformance answer the build saved in `changes.json`:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/conformance.mjs record --run-dir "<RUN_DIR>" --since build
```

Exit 1 means it does not conform, or the evidence is not enough to say. It writes `conformance.json` (every earlier result is kept), `conformance.html` and `conformance.md` to `RUN_DIR/conformance/`. Publish `conformance.html` with the Artifact tool with `capabilities: {db: {}}` and give the link in the report. If the user sends a review from the page, read `responses/latest` with `ArtifactData`, save it as `RUN_DIR/conformance/review.json`, and run `conformance.mjs feedback --run-dir "<RUN_DIR>" --file "<RUN_DIR>/conformance/review.json" --by "<the user>"`. Before a push, `conformance.mjs status --run-dir "<RUN_DIR>"` says whether a later change to the code or the design reopened a requirement. Then report (Step 7).

### Fields that need you

A build returns `{outcome, iterations, results, refactors, hygiene, changedFiles, verifyPassed, liveProven, liveCheckPrep, environmentIssues, suiteGreen, verifyNeedsApproval, conflicts, impossibleCriteria, escalations, punted, polishApplied, deferred, unresolvedBlocking, agentFailures, requirementsPath, planPath, outputTokens}` (or the `no-answer` stop above).

- **`outcome: "passed"` means proven** — the suite passed **and** the running feature was exercised. **`not-proven`** means the tests pass and nothing else failed, but no live check ran where one was required: say so in those words, name what was missing (`liveCheckPrep.failed`, or the `missing` needs), and never report it as passed.
- **`environmentIssues` non-empty** — the environment failed, not the code: a database or service was down, a credential was missing, the suite hung. The run stopped without sending an engineer at healthy code. Present each problem with its evidence; once it is fixed, relaunch with `resumeFromRunId`.
- **`conflicts` non-empty** — the loop found revisions that clash with the requirements/plan and **stopped there**, because only a human can settle them. Present each (`finding` vs. `conflictsWith`) and ask how to resolve; on the user's decision, re-run this call with that decision in the brief.
- **`escalations` non-empty** — an agent hit something the plan didn't predict. If `outcome` is `blocked`, work stopped there. Otherwise the agent found a way forward and kept going — surface these anyway, since a human should confirm the path it chose.
- **`impossibleCriteria` non-empty** — Verify found that a success criterion **cannot be met by correct code**: the target itself is wrong. Present the criterion and what Verify found, and get a corrected criterion before re-running — **re-running with the same criteria repeats the whole cost for the same result.**
- **`agentFailures` non-empty** — these agents got no answer from their model, so their checks did not happen (a missing review is not a clean review). The run cannot report `passed` while any are listed.
- **`verifyNeedsApproval` non-empty** — Verify declined to run risky/destructive steps. Surface them; the user runs or authorizes them out of band.
- **`hygiene.remaining` non-empty** — what the repository's own tools still report on the changed files. `/masterdevs:hygiene` shows it in full.
- **`quality`** (present only when the repository turned on `quality`) — an independent check of the finished code replaced Polish: each fix batch was checked by a reviewer who did not write it, and put back when it was not accepted. `quality.needsYou` lists what still needs a person: a finding the stage could not fix, or one it escalated because the fix would change an interface, a schema, business rules or another boundary. Give each one its `decision` and a recommendation. `quality.dimensions` holds a 1–5 score per dimension with evidence: report the lowest two, and never as a pass mark.
- **`conformance.needsYou`** (present only when the repository turned on `conformance`) — where the built code departs from the approved design, or no one could show that it keeps it, and every consequential change no plan step names. A safe fix went to a checked quality batch; these did not. For each, the choice is the user's: fix the code, change the decision (a new plan round), or, for a pattern, grant an exception. Recommend one, and default to fixing the code.

## Step 7 — Report

Read `${CLAUDE_PLUGIN_ROOT}/references/reporting.md` and follow it. That file owns the structure, the altitude rules, and the 25-line cap.

Feature-run specifics on top of it:

- **Bottom line** is framed against the success criteria from the confirmed intent — not against the `outcome` word. `not-proven` is never rounded up to "done".
- **Needs you** draws from `conflicts`, `escalations`, `environmentIssues`, `verifyNeedsApproval`, `unresolvedBlocking`, `agentFailures`, `conformance.needsYou`, an unproven live check, and any protected file the build changed. When conformance ran, give its headline and say `insufficient` in those words: not enough evidence is never conformance. Each gets a recommendation and a stated default.
- **For the record** covers `polishApplied` (say plainly: regression-checked, **not** re-reviewed — that trade is deliberate), `punted` (the backlog this run generated), `deferred`, and any escalations the agents resolved themselves. One line each.
- **`suiteGreen` is the worktree fingerprint the full test suite last passed on.** It speaks only for the suite — `verifyPassed` covers the live criteria. Do not re-run the suite in this session (before a push, in a pre-push check, when asked "are the tests green?") without first recomputing the fingerprint and comparing: `IDX="$(mktemp -u)"; GIT_INDEX_FILE="$IDX" git add -A >/dev/null && GIT_INDEX_FILE="$IDX" git write-tree; rm -f "$IDX"` (leaves the worktree and real index untouched — stages into a throwaway index). Match → the suite result stands; say so instead of re-running. No match (new edits, a merge, a rebase) → a re-run is justified. A full suite is minutes of wall clock; re-running it on an unchanged tree was one of the largest measured time costs of this loop.
- **Stats line:** wall clock, agents, `outputTokens`, `RUN_DIR`, and the **interruption count** for this feature — interview and plan gate included. That last number is the metric this design optimizes, so it belongs in every report.
- **Decision review** (when it ran): the number of decisions a person answered and `reviewMinutes`, from `decisions.mjs check`. Those two numbers, not the plan's length, measure the review.
- **Structural review** (when it ran): its headline lines, the link to the page, and every unit with risk `high`. Say what it could not see (`coverage.uncovered`, `coverage.failed`, `limitations`); never call a part unchanged that no extractor read.
- Note pattern/lesson **candidates** were staged, not promoted — one clause, reviewable with `/masterdevs:playbook`.
- **A bug found after this run is worth recording.** If the user later reports a defect in this feature, offer `/masterdevs:playbook` to record it with its type and the step that should have caught it — that record is what teaches the next run.
