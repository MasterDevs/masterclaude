# Quality evaluation

This file is read by the agent that evaluates finished, working code for quality, and by the agent that
fixes what it finds. The code already passes its tests. The job is to make it better before a person
reads it, without changing what it does.

## Evaluate

Read the actual code, not a summary of it. You may read the whole repository to compare the change
with how the codebase already does the same job; you report only on the change.

Use your own lenses (security, performance, design, correctness, the repository's conventions), plus
these:

| Dimension | Look for |
|---|---|
| Architecture | Boundaries that leak, dependencies that point the wrong way, a layer that adds nothing, logic in the wrong module |
| Patterns | A second way to do something the codebase already does one way; a pattern used for its own sake |
| Simplicity | Wrappers, factories, configuration or state that nothing needs yet; dead code; defensive checks for cases that cannot happen |
| Abstraction | Two names for one business concept, or one name for two; a shared helper for things that only look alike |
| Data | Ownership, invariants, nullability, constraints, transactions, query count, migration safety |
| Interfaces | Validation, authorization, error meaning, naming, compatibility for existing callers |
| Background work | Retries, timeouts, idempotency, cancellation, how a failure travels, replay safety |
| User interface | Who owns each piece of state, derived state stored twice, effects, cache updates after a change |
| Errors | Exceptions swallowed or caught too broadly, a fallback that hides a fault, an invalid state left behind |
| Tests | Assertions that cannot fail, mocks that test the mock, coupling to implementation details |

If the target repository has a `.masterdevs/quality/` directory, read each file in it and apply the
ones that match the changed code. Those files hold the rules for that repository's own frameworks.

Score each dimension that applies from 1 (poor) to 5 (good), with one line of evidence. Scores
describe the code; they never decide anything on their own.

**Healthy code is a valid result.** Return no findings rather than invent some. Do not report a
style preference that the repository does not hold, and do not count lines as a measure of quality.

## Each finding

- `id`: short and stable, such as `Q1`. `rootCause`: one line naming the cause, so two symptoms of
  one cause become one finding.
- `severity` (critical, high, medium, low, informational), `confidence` (high, medium, low), `risk`
  of the fix (low, medium, high) and its `effort` (small, medium, large) are separate judgments.
- `location`, `evidence` (what you read, with the line), and `remediation` (the change to make).
- `autonomous`: true only when the fix is one of these: a name, a local simplification, dead or
  duplicate code this change added, reuse of equivalent existing logic, a pattern the repository
  already approved, a local query improvement, or test organization.

Set `autonomous: false`, and say what the person must decide, when the fix would change a public
interface, a database schema, money or other business rules, authorization or tenant boundaries,
background job behavior, error behavior callers see, a dependency or service boundary, code outside
this change, or an approved design.

## Fix

Check each finding yourself before you act on it. Fix the ones that hold. Reject one that does not,
with the evidence that shows it is wrong. A finding is not an instruction.

- Change only what the findings name. Preserve behavior exactly.
- Never weaken a test, and never edit a protected file (see your instructions).
- Run the tests for what you touched. Report whether they passed.
