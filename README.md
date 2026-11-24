# masterclaude

**Build a feature while you do something else.**

Claude Code and Codex plugins that take a one-line brief, interview you until the requirements are actually settled, show you a plan to approve — and then go dark and build it. Implement, refactor, verify, review, iterate, polish. You come back to a decision, not a changelog.

```
/plugin marketplace add MasterDevs/masterclaude
/plugin install masterdevs@masterclaude

/masterdevs:feature add rate limiting to the public API
```

The Codex adapter can be tested directly from a checkout:

```bash
codex plugin marketplace add /absolute/path/to/masterclaude
codex plugin add masterdevs@masterclaude-codex
codex -C /absolute/path/to/your/feature-repository
```

Then invoke `$masterdevs-feature add rate limiting to the public API`. See the [Codex guide](./docs/CODEX.md) for the approval/resume flow and isolated local-testing instructions.

---

## The idea

Most AI coding tools optimize for tokens. This one optimizes for **your interruptions**, because the scarce resource is your attention, not the model's.

The bet: **spend your attention up front, buy back an hour of parallel time.** A question asked at minute 40 costs you a context switch. A wrong assumption costs the whole run. So everything answerable gets answered *before* the handoff — and once the run goes dark, agents have channels to record what they notice without stopping to ask.

That claim is falsifiable, so the repo ships the instruments to check it. Measured across 20 real features:

| | Before | After |
|---|---|---|
| **Unplanned stops per feature** | 2.3 | **1.0** |
| Features finishing with nothing outstanding | 0 / 3 | **4 / 12** |
| Questions asked during the interview | 0.3 | 0.8 |

Attention moved from *after* the handoff to *before* it. See [`evals/BASELINE.md`](./evals/BASELINE.md) for the full measurement and how to reproduce it.

## What a run looks like

```
brief
  → Interview     ── you're here ────────────────────────────
  → Preflight        one question at a time, each with a guess
  → Research         attached. Restate. Explicit yes.
  → Plan             Then: is this checkout fit to work in, and
  → Fact-check       does the plan's story about the code hold?
  → [ you approve ]
  ──────────────────────────────── run goes dark ────────────
  → Implement     build the plan, in reviewable batches when large
  → Refactor      clean up; run the repository's own tools
  → Verify ∥ Review   concurrently — both read-only
  → Iterate       another round ONLY for critical/high findings
  → Polish        batched minor fixes, applied once
```

Each phase runs in a **fresh context** seeded only by the previous phase's terse artifact, so no agent inherits another's token bloat.

You decide on three documents: the **design contract** (only when the feature changes a table, an API, a message, a query, an algorithm, the structure of a workflow, a flow, a dependency or a UI surface), the **plan**, and the **change review** of each built batch. Each one starts as a summary of fewer than 300 words in the session, with a recommended answer: proceed, or review. When you ask for a review, the document opens as a new tab in the one review document of the worktree — a diagram first, one decision for each open question, the detail below, a comment on any part or on any words you select, and one action to send it all back (there is no approve or reject: nothing to change is the go-ahead). The earlier tabs stay, read-only, as the history of what you reviewed. A run reports `passed` only when the running feature was exercised; tests alone give `not-proven`.

## Commands

| Command | What it does |
|---|---|
| `/masterdevs:feature <brief>` | The whole loop. Interviews, plans, stops for approval, then builds unattended. |
| `/masterdevs:research <idea>` | Just the interview — turns a fuzzy idea into settled intent. Builds nothing. |
| `/masterdevs:plan <ask>` | Just the design — a plan to argue with. Builds nothing. |
| `/masterdevs:review` | Just the review panel over your current diff. No plan or loop needed. |
| `/masterdevs:hygiene` | Run the repository's own lint, format, type and complexity tools on the files you changed. Never changes logic or weakens a test. |
| `/masterdevs:playbook` | Curate what the agents have learned — promote, reject, or prune. |
| `/masterdevs:roster` | Register a specialist reviewer into the review panel. |
| `/masterdevs:gold` | Capture a curated example of good code, an abstraction, or a design — and send it to the public repo, your team's repo, or just this machine. The only way entries get there. |

## What makes it different

**It interviews you properly.** Hypothesis and a confidence number, one question at a time with a guess attached, and it stops when it can predict your answers. The restate has a mandatory *"Out of scope"* line — most late surprises are silent disagreement about what wasn't being built.

**It checks its own homework before you approve.** The architect must state the facts its plan rests on ("only three call sites read this") along with the check that settles each one. Those run before the plan reaches you. It has caught a plan naming three call sites where there were five, and an attribute that only exists on IPv6.

**It refuses impossible goals.** If two success criteria contradict, or one names a target correct code can never produce, the run stops and asks. One real feature spent 5.8M tokens chasing an acceptance number that *was* the bug being fixed.

**It reports in your words, not the code's.** Every finding carries a plain-language consequence written by the agent that had the code open:

> ❌ `refresh_stale_invoices`' sweep matches only the schema prefix of the cache key.
>
> ✅ Editing a tax rate makes that invoice recalculate from scratch on every view, permanently — no wrong numbers, just slow. *Recommend: follow-up ticket, don't hold the PR.*

**It learns.** Agents stage patterns and lessons they discover; anything seen twice is promoted automatically into the knowledge every future agent loads. Nothing reaches that lane without recurrence or your explicit confirmation. Alongside it, curated **examples** — code, abstractions, and designs worth copying — are captured by hand rather than learned, so the two mechanisms stay distinct: one earns its place by recurring, the other because you picked it.

## Requirements

- Claude Code with plugin support, Codex with plugin support, or both
- Node.js 18+ (for the bundled scripts)
- A git repository — the loop runs in your current worktree

## Documentation

- **[Plugin reference](./plugins/masterdevs/README.md)** — the loop in depth, model routing, the playbook, extending the review panel
- **[Codex guide](./docs/CODEX.md)** — install the local adapter, exercise each skill, resume a run, and inspect state
- **[Evals](./evals/README.md)** — how the design is measured and how to reproduce it
- **[Contributing](./CONTRIBUTING.md)** — development setup, tests, and the one gotcha that will bite you
- **[Changelog](./CHANGELOG.md)** — release history

## Status

Pre-1.0 and evolving. It's used daily on real work, but interfaces still move between minor versions — schemas gain required fields, result fields change meaning. Pin a version if that matters to you.

## License

MIT — see [LICENSE](./LICENSE).
