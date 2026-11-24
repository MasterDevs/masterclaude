# Optional capabilities: the shared base

The feature loop can do more than build a feature: check quality on its own, enforce approved
patterns, run architecture checks, and so on. Each of these is **off** until a repository turns it on.
A repository with no configuration runs the loop exactly as before.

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
| The repository's own rules | `scripts/patterns.mjs` | `.masterdevs/patterns/` in the target repository |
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

**Missing evidence is never success.** `overallOutcome` gives `passed` only when at least one check ran,
every required check passed, and each passed check carries evidence. Otherwise it says which check
fell short and why: `unavailable`, `skipped`, `uncertain`, `failed` or `error`.

## Capabilities

| Flag | What it adds | Where it connects |
|---|---|---|
| — | the base above | `harness.mjs record` after each workflow call; `harness.mjs protected` after the build |
| `patterns` | The repository's approved patterns. The Architect matches them for the files it plans to touch and pins each one it follows at its version; a departure from a mandatory constraint goes to the plan stop. The engineer keeps the pinned constraints; the reviewer and the quality check cite pattern ids. Only a person moves a pattern to `approved`, and only through `/masterdevs:playbook`. | Architect, build, review and quality prompts in `feature-loop.js`; pins in `plan.json`; `patterns.mjs pins` before the build |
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
  impossible lifecycle moves. A constraint whose `check` names a deterministic check is the hook a later
  capability (`fitness`) runs by that name; `judgment` means a reviewer decides.

## Adding a capability

1. Add its flag to `CAPABILITIES` and keep the default `false`.
2. Add any new record shape to `CONTRACTS`. Do not change an existing field.
3. Connect it at **one** point in the loop, and do nothing when the flag is off.
4. Add a scenario that proves the loop is unchanged with the flag off, and a mutation that proves the
   scenarios notice when the new rule breaks.
