---
name: masterdevs-hygiene
description: "Run the repository's own lint, format, type and complexity tools on the files a change touched, apply only the fixes those tools make themselves, and report the rest, without changing business logic or weakening a test. Use before a push or a pull request, or when a feature run reports hygiene items."
---

# MasterDevs hygiene

Resolve `PLUGIN_ROOT` as two directories above this skill. This skill brings no rules of its own: it runs the tools the repository already trusts and reports what they said. It never changes business logic, never weakens a test, and never guesses a command — without a config file it runs no tool.

1. **Scope.** State the one you picked. Default: the files changed against the default branch, as whole files. `against <base>` uses that commit or branch (`--base <base>`). `all` checks every tracked file (`--scope all`); say first that a full sweep is slow and reports much that this change did not cause, and recommend the default.

2. **Setup.** Run `node "$PLUGIN_ROOT/scripts/hygiene.mjs" --discover --json`. When `configured` is false, the repository has no `.masterdevs/hygiene.json`. Show the `discovered` commands, propose a config that holds them, and ask once, with a recommendation, whether to write it:

   ```json
   { "tools": [
       { "label": "lint", "kind": "lint", "check": "<command> {files}", "fix": "<command that fixes> {files}", "match": ["*.js"] }
     ],
     "thresholds": { "complexity": 10, "functionLines": 60, "lineLength": 120 } }
   ```

   Leave `fix` out for a tool with no safe automatic fix. If the user declines, continue: the built-in measures still run.

3. **Report first.** Run `node "$PLUGIN_ROOT/scripts/hygiene.mjs" --json` with the scope flags. It changes nothing. Report each tool as passed, failed (with the last lines of its output) or skipped; the functions under `review.over` with their estimated complexity and length (say "estimated"); and the count of long lines. When all is clear, say so in one line and stop.

4. **Safe fixes.** Ask once whether to apply the tools' own automatic fixes; recommend yes. Then run the same command with `--fix`. Check `testGuard`: an entry with `weakened: true` means a test file lost assertions or gained skips. Show the file and the counts, restore it when it had no other uncommitted change (otherwise show the diff and let the user decide), and do not call the run clean.

5. **Proposals.** Everything the tools still report, and each function over a threshold, is a proposal: one line each, with a recommendation. Apply none without a yes. A proposal that changes what the code does, or that needs a test changed to pass, is marked as such and is never the recommended default. After accepted proposals, run the tests scoped to those files and run step 3 again.

6. **Report.** Read `$PLUGIN_ROOT/references/reporting.md`. Say whether the changed code is inside the repository's own rules, what was fixed, what is still reported, and what you propose. State that the same tests still pass only when you ran them.
