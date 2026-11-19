---
name: hygiene
description: "Run the repository's own lint, format, type and complexity tools on the files your change touched, apply only the fixes those tools make themselves, and report the rest — without changing business logic or weakening a test. Use before a push or a PR, on work you or an agent wrote, or when the feature loop reports hygiene items. Invoke as /masterdevs:hygiene [all] [against <base>]."
---

# /masterdevs:hygiene — the repository's own tools, on what you changed

This command brings **no rules of its own**. It runs the tools the repository already trusts, on the files the change touched, and reports what they said. The feature loop runs the same script as its last build step; this is the same step on its own.

Three things it never does:

- **It never changes business logic.** It applies only the fixes a tool makes by itself (a formatter, a linter's automatic fix). Everything else is a proposal for you.
- **It never weakens a test.** A test file that lost an assertion or gained a skip during fixing is reported as a failure, in capitals, before anything else.
- **It never guesses a command.** Without a config file it runs no tool at all — a guessed formatter can rewrite a repository in a style nobody chose.

## Step 1 — Settle the scope

Say which one you picked, in one line:

| The user said | Scope |
|---|---|
| nothing | The files changed against the default branch — **whole files**, not only the changed lines |
| `against <base>` | The files changed against that commit or branch |
| `all` | Every tracked file. Say first that this can take a while and can report much that this change did not cause; recommend the default unless the user wants a full sweep |

## Step 2 — Is the repository set up?

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/hygiene.mjs --discover --json
```

- `configured: true` → Step 3.
- `configured: false` → the repository has no `.masterdevs/hygiene.json`, so no tool runs. Show the `discovered` list: the lint, format, type and complexity commands found in the repository's own files (package scripts, Makefile targets, tool configs). Propose a config that holds them and ask once, with your recommendation, whether to write it. The file is committed with the repository, so the team decides it once:

  ```json
  { "tools": [
      { "label": "lint", "kind": "lint", "check": "<command> {files}", "fix": "<command that fixes> {files}", "match": ["*.js"] }
    ],
    "thresholds": { "complexity": 10, "functionLines": 60, "lineLength": 120 } }
  ```

  `{files}` is replaced by the files in scope. Leave `fix` out for a tool that has no safe automatic fix. Thresholds are read from the repository's own linter config when it states them; write them here only to override.

  If the user declines, continue: the built-in measures still run, and the report says that no tool was configured.

## Step 3 — Report first

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/hygiene.mjs --json [--scope all] [--base <base>]
```

This changes nothing. From the result, tell the user:

- each tool: passed, failed (with the last lines of its output), or skipped and why;
- the functions over a threshold (`review.over`): estimated complexity, length — these numbers are an estimate for screening, so say "estimated";
- the count of long lines.

When everything passed and nothing is over a threshold, say so in one line and stop.

## Step 4 — Apply the safe fixes

Ask once: "Apply the tools' own automatic fixes? Recommended: yes — they change format and style only." On yes:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/hygiene.mjs --fix --json [--scope all] [--base <base>]
```

Then check `testGuard`. **Any entry with `weakened: true` means a test file lost assertions or gained skips.** Show the file and the before/after counts, restore that file (`git checkout -- <file>` only when it had no other uncommitted change; otherwise show the diff and let the user decide), and do not call the run clean.

## Step 5 — Propose the rest

What the tools still report after fixing, and each function over a threshold, becomes a **proposal** — one line each, with your recommendation: what to change, and why it is safe. Do not apply any of them without a yes. A proposal that would change what the code does, or that needs a test changed to pass, is marked as such and is never the recommended default.

If the user accepts proposals, apply them, run the tests scoped to those files, and run Step 3 again.

## Step 6 — Report

Read `${CLAUDE_PLUGIN_ROOT}/references/reporting.md`. Bottom line: is the changed code inside the repository's own rules? Then what was fixed, what is still reported, and what you propose — each with a recommendation and a default. State that the same tests still pass only when you ran them; otherwise say they were not run.
