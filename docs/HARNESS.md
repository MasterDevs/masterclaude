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
| Learned knowledge | `scripts/playbook.mjs`, `scripts/gold.mjs` | the Playbook directory |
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

**Missing evidence is never success.** `overallOutcome` gives `passed` only when at least one check ran,
every required check passed, and each passed check carries evidence. Otherwise it says which check
fell short and why: `unavailable`, `skipped`, `uncertain`, `failed` or `error`.

## Capabilities

| Flag | What it adds | Where it connects |
|---|---|---|
| — | the base above | `harness.mjs record` after each workflow call; `harness.mjs protected` after the build |
| `quality` | An independent quality check of the finished code, then fix batches of up to 3 findings. A reviewer who did not write a fix checks it; a fix that is not accepted is undone with `harness.mjs restore`. Nothing is committed. Also runs on its own as `/masterdevs:review fix`. | In `feature-loop.js`, in place of Polish; rubric and fix rules in `references/quality.md`; framework rules in the repository's `.masterdevs/quality/` |

## Adding a capability

1. Add its flag to `CAPABILITIES` and keep the default `false`.
2. Add any new record shape to `CONTRACTS`. Do not change an existing field.
3. Connect it at **one** point in the loop, and do nothing when the flag is off.
4. Add a scenario that proves the loop is unchanged with the flag off, and a mutation that proves the
   scenarios notice when the new rule breaks.
