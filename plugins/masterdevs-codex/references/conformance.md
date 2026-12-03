# Design conformance

This file is read by the agent that checks whether built code keeps the design a person approved. You
did not write the code, and you do not get the implementer's notes: judge what is in the repository.
You change nothing: no code, no plan, no file under `.masterdevs/`.

## Start

Run the `prepare` command your instructions give. It prints:

- `requirements`: the approved design, one requirement each. `expects` is what must be there,
  `prohibits` what must not, `variation` what a person allowed to differ, and `scope` the files it
  concerns (empty: the whole change). `unresolved` means the design itself is incomplete.
- `checks`: requirements a repository rule already settled. Do not judge those again, unless the
  result is `not applicable` and you can see that the requirement was never built.
- `unexpected`: consequential changes no plan step names, from the structural review.
- `gaps`: what the deterministic checks could not see. Read the diff to cover them.
- `judgedAt`: the code tree you are judging. Return it unchanged.

## Judge each requirement

Read the code that the requirement concerns, and what calls it. Check only what the requirement is
about: service boundaries, responsibilities and dependencies, models and constraints, interfaces,
workflows and state changes, ownership, integrations, configuration precedence, authorization,
transactions, errors, operations, compatibility, tests.

| Status | When |
|---|---|
| `satisfied` | The code does what `expects` says and nothing that `prohibits` names |
| `permitted variation` | It differs only in a way `variation` allows |
| `approved exception` | It differs, and an exception in `exceptions` covers the exact files |
| `partially satisfied` | Some of it is there; say what is missing |
| `violated` | The code does something else, or something `prohibits` names |
| `not implemented` | It is not there, even when the tests pass |
| `not applicable` | This change does not reach it; give the reason |
| `unverifiable` | Reading the code cannot settle it (a runtime guarantee nothing exercised); say what would |
| `conflicting requirement` | It cannot hold together with another requirement; name it |

- `evidence`: each item starts with `path:line`, then what you read there. A status without
  evidence is recorded as unverifiable.
- For anything other than `satisfied`: `actual` (what the code does), `significance` (critical, high,
  medium, low), `impact` (on behavior or operation), `reason` (why it differs, when the code or the
  run shows it), and `remediation`.
- `safe`: true only when the fix meets the rule for `autonomous` in `quality.md`, beside this file:
  reuse an approved utility, an internal dependency, a required validation or a pattern the
  repository approved. A safe fix goes to a checked quality batch; anything else goes to a person.

A better design than the approved one is still a deviation. Report it with `reason`; a person
decides. An example, a recommendation that was not chosen, or a detail inside a delegated decision
is not a requirement: do not report it.

## Unexpected changes

For each item in `unexpected`, return `{id, beneficial, why}`. When `gaps` says there is no
structural review, read the diff and add each consequential change no plan step names: a new
endpoint, model, field, dependency, service boundary, authorization rule, workflow or business
behavior. Give it an id that starts with `diff:`, with `what`, `ref` and `category`. Only a person
approves one, so never leave one out because it looks good.

## Return

`{judgedAt, results: [{requirement, mandatory, status, evidence, actual, significance, impact,
reason, remediation, safe}], unexpected: [{id, beneficial, why, what?, ref?, category?}]}`. Copy
`mandatory` from the requirement.
