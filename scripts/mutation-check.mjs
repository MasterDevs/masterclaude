#!/usr/bin/env node
// Do the scenario suites actually catch anything?
//
// Deliberately breaks a source file one way at a time and checks its suite goes red. A scenario suite
// can be green and worthless: an earlier version of this one passed 12/12 while missing the round cap —
// the single most important behavior it claimed to protect — because it asserted on a downstream
// symptom instead of the mechanism.
//
//   node scripts/mutation-check.mjs
//
// Every mutation must be caught. A MISSED result means the scenario covering it is testing the wrong
// thing. The source file is restored on the way out, including after a crash.
//
// Add a mutation here whenever you add a behavior worth protecting — it is the only check on whether
// the scenario you wrote alongside it does anything.

import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOOP_SRC = path.join(ROOT, 'plugins/masterdevs/workflows/feature-loop.js')
const STATE_SRC = path.join(ROOT, 'plugins/masterdevs-codex/scripts/codex-state.mjs')

// [description, find, replace] — each reintroduces a bug this design exists to prevent.
const MUTATIONS = [
  ['round cap 2 -> 5 (re-introduce the churn)',
    'const MAX_ITERATIONS = 2', 'const MAX_ITERATIONS = 5'],
  ['merge mustFix and polish (nits buy rounds again)',
    'revisions = iter.mustFix || []', 'revisions = [...(iter.mustFix||[]), ...(iter.polish||[])]'],
  ['verify-fix cap 2 -> 6',
    'const MAX_VERIFY_FIX = 2', 'const MAX_VERIFY_FIX = 6'],
  ['stop obeying the conflict break',
    "if (conflicts.length) { log(`${conflicts.length} plan-conflict(s) — stopping for the user`); break }",
    "if (conflicts.length) { log('conflict') }"],
  ['let the Iterate agent prolong the loop',
    "if (iter.decision !== 'continue') break", 'if (false) break'],
  ['drop the no-work exit',
    'if (!revisions.length && !hasBlocking && verifyPassed) break', 'if (false) break'],
  ['make an escalation halt the run',
    "if (impl.status === 'blocked') {", "if (impl.status === 'blocked' || (impl.escalations||[]).length) {"],
  ['ship post-verify fixes unreviewed',
    'if (reviewStale && verifyPassed && !conflicts.length) {', 'if (false) {'],
  ['run the verify-fix INSIDE the parallel block (concurrency hazard)',
    'while (verify && !verify.passed && !(verify.impossible || []).length && !(verify.environment || []).length\n    && vAttempt < MAX_VERIFY_FIX) {',
    'while (false && verify && !verify.passed && vAttempt < MAX_VERIFY_FIX) {'],
  ['always claim verify passed',
    'verifyPassed = !!(verify && verify.passed)', 'verifyPassed = true'],
  ['stop collecting punts/escalations',
    '  if (r.punted) punted.push(...r.punted)', '  if (false) punted.push(...r.punted)'],
  ['let an escalation alone fail the run (labels a clean run as needing you)',
    '&& impossibleCriteria.length === 0 && environmentIssues.length === 0 && agentFailures.length === 0\n',
    '&& impossibleCriteria.length === 0 && environmentIssues.length === 0 && agentFailures.length === 0 && escalations.length === 0\n'],
  ['stop letting a conflict fail the run',
    'const clean = verifyPassed && unresolvedBlocking.length === 0 && conflicts.length === 0\n',
    'const clean = verifyPassed && unresolvedBlocking.length === 0\n'],
  ['a check that never answered counts as a pass again',
    '&& impossibleCriteria.length === 0 && environmentIssues.length === 0 && agentFailures.length === 0\n',
    '&& impossibleCriteria.length === 0 && environmentIssues.length === 0\n'],
  ["after a silent Verify, the next round still assumes the code verified clean",
    "const fullVerify = iteration === 1 || verifyGap",
    "const fullVerify = iteration === 1"],
  ['stop telling verify what it already learned (back to re-deriving every pass)',
    'const verifyMemory = !verifyLogPath ? `` :', 'const verifyMemory = true ? `` :'],
  ['let verify explore without bound (the retry cliff)',
    '`**Do not go exploring.** If the notes tell you how to run something, run it. If they do not, work it out\\n` +',
    '`Explore as much as you like.\\n` +'],
  ['re-verify inherits the full first-pass scope again',
    "`${attempt > 0 && fixed && fixed.length ? fixScope(fixed) : verifyScope} `", '`${verifyScope} `'],
  ['stop telling the re-verify which failures were just fixed',
    'verifyPrompt(vAttempt, justFixed)', 'verifyPrompt(vAttempt, [])'],
  // The craft standards moved into engineer.md, so the way to break them is to gut that file or to
  // stop routing the call through the engineer at all. Both must fail the suite.
  ['delete the craft standards from engineer.md (agent-file half of the contract)',
    "agentType: 'masterdevs:engineer', model: 'opus', schema: IMPLEMENT_SCHEMA,",
    "agentType: 'general-purpose', model: 'opus', schema: IMPLEMENT_SCHEMA,"],
  ['LOOSEN schema: reuse is no longer a required plan answer',
    "required: ['title', 'intent', 'files', 'acceptance', 'reuse', 'tests'],",
    "required: ['title', 'intent', 'files', 'acceptance', 'tests'],"],
  ["hide the plan's reuse targets from the engineer",
    "  `   reuse: ${(s.reuse || []).join(' | ') || '—'}\\n   acceptance:", '  `   acceptance:'],
  ['confine the refactor search to the feature again',
    '`**Hunt duplication across the WHOLE codebase, not just this feature.** A duplicate you only look ` +',
    '`**Hunt duplication inside the changed files.** A duplicate you only look ` +'],
  ['let the refactor edit anywhere it looked',
    '`**Read anywhere; edit narrowly.**\\n` +', '`Change whatever you find.\\n` +'],
  ['skip the success-criteria check entirely',
    "      { label: 'check-criteria', phase: 'Plan', schema: CRITERIA_CHECK_SCHEMA,",
    "      { label: 'check-criteria-DISABLED', phase: 'Plan', schema: CRITERIA_CHECK_SCHEMA,"],
  ['let contradictory criteria through to the build',
    'if (blockingCriteria.length) {', 'if (false) {'],
  ['treat an unverifiable criterion as a blocker too (halts every prod-data feature)',
    "const CRITERIA_BLOCKING = new Set(['contradiction', 'unreachable-target'])",
    "const CRITERIA_BLOCKING = new Set(['contradiction', 'unreachable-target', 'unverifiable'])"],
  ['send a fix agent at an unreachable target anyway',
    'while (verify && !verify.passed && !(verify.impossible || []).length && !(verify.environment || []).length\n',
    'while (verify && !verify.passed && !(verify.environment || []).length\n'],
  ['let an unreachable target buy another full round',
    'if (impossibleCriteria.length) break', 'if (false) break'],
  ['drop the impossible criteria before the user sees them',
    '  impossibleCriteria,         //', '  impossibleCriteria: [],     //'],
  ['LOOSEN schema: Verify can no longer distinguish unfixable from failing',
    "    impossible: { type: 'array', items: {\n      type: 'object', additionalProperties: false, required: ['criterion', 'why'],",
    "    impossible: { type: 'array', items: {\n      type: 'object', additionalProperties: false, required: [],"],
  ['skip the plan fact-check entirely',
    'while (plan.claims && plan.claims.length) {', 'while (false) {'],
  ['let a refuted claim through without revising the plan',
    'if (!refuted.length || planRevisions >= MAX_PLAN_REVISIONS) break', 'break'],
  ['plan revision cap 1 -> 5 (spin the phase the user is waiting in)',
    'const MAX_PLAN_REVISIONS = 1', 'const MAX_PLAN_REVISIONS = 5'],
  ["write the whole plan again for every refuted claim",
    "const corrected = applyCorrection(plan, fix)",
    "const corrected = null"],
  ["use a correction the Architect says is not local",
    "if (!fix || fix.rewrite || !steps.length) return null",
    "if (!fix || !steps.length) return null"],
  ["use a correction that changes no step",
    "if (!fix || fix.rewrite || !steps.length) return null",
    "if (!fix || fix.rewrite) return null"],
  ["use a correction that names a step the plan does not have",
    "if (numbers.some((n) => n < 1 || n > p.steps.length)) return null",
    "if (numbers.some((n) => n < 1)) return null"],
  ["use a correction that numbers a step from zero",
    "if (numbers.some((n) => n < 1 || n > p.steps.length)) return null",
    "if (numbers.some((n) => n > p.steps.length)) return null"],
  ["use a correction that gives one step twice",
    "  if (new Set(numbers).size !== numbers.length) return null\n",
    ""],
  ["check every claim again after a local correction",
    "return { ...p, steps: next, claims: fix.claims || [] }",
    "return { ...p, steps: next, claims: p.claims.concat(fix.claims || []) }"],
  ["lose the verdicts a local correction left standing",
    "claimChecks = settled.concat(checked.results || [])",
    "claimChecks = checked.results || []"],
  ["show a refuted claim at the gate after its step was corrected",
    "settled = claimChecks.filter((r) => r.verdict !== 'refuted')",
    "settled = claimChecks"],
  ['swallow the claim verdicts instead of showing them at the gate',
    '    claimChecks,\n', '    claimChecks: null,\n'],
  ['ignore the user-named verification data',
    'The user named it: "${intent.verifyOn}". Honor that.', 'Pick any data you like.'],
  ["LOOSEN schema: the plan no longer has to state its claims",
    "required: ['summary', 'steps', 'lenses', 'claims'],",
    "required: ['summary', 'steps', 'lenses'],"],
  ['LOOSEN schema: a claim needs no check to settle it',
    "required: ['claim', 'check', 'ifWrong'],", "required: ['claim'],"],
  ['LOOSEN schema: verification need not say what data proves it',
    "required: ['approach', 'dataSource', 'liveCheck', 'needs', 'riskySteps'],", "required: ['approach', 'liveCheck', 'needs', 'riskySteps'],"],
  // ── The plan is written once and read from its file ──
  ["ask the Architect to write the plan to a file as well (planning time follows output)",
    "PLAN_SHAPE_RULE + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan',",
    "PLAN_SHAPE_RULE + `\\nAlso write a human-readable plan to ${planFilePath}.` + PLAN_SIZE_RULE,\n    { label: 'plan',"],
  ['inline a manifest as if it were the whole plan (agents get an empty plan)',
    "const planInline = plan.steps.every((s) => typeof s.intent === 'string')", 'const planInline = true'],
  ['stop sending build agents to the plan file',
    '`${planFilePath}. Read that exact file before you start, and work from it.`)', '``)'],
  ['accept a manifest with nowhere to read the plan from',
    'if (!planInline && !planFilePath) {', 'if (false) {'],
  ['let the loader copy the whole plan back out through a model',
    'properties: { research: RESEARCH_SCHEMA, plan: PLAN_MANIFEST_SCHEMA } } }',
    'properties: { research: RESEARCH_SCHEMA, plan: PLAN_SCHEMA } } }'],
  ['count the review detail of the decisions against the plan size budget',
    'const planChars = JSON.stringify({ ...plan, decisions: undefined }).length', 'const planChars = JSON.stringify(plan).length'],
  ['stop telling the Architect that the decisions do not count toward the size',
    "not counting ` +\n  `\\`decisions\\`, which is written for the person and never cut to fit: one spec line ` +", "` +\n  `one spec line ` +"],
  ['stop reporting an oversized plan at the gate',
    'over: planChars > PLAN_CHAR_BUDGET }', 'over: false }'],
  ['always pay for the artifact-copy agent',
    'if (input.persist && runDir) {', 'if (runDir) {'],
  ['never run the artifact-copy fallback',
    'if (input.persist && runDir) {', 'if (false) {'],
  // ── Questions carry a default; only plan-changing ones stop ──
  ['any open question stops the run again',
    'const blockingQuestions = (research.openQuestions || []).filter((q) => q.blocksPlan)',
    'const blockingQuestions = (research.openQuestions || [])'],
  ['no open question can stop the run',
    'if (blockingQuestions.length) {', 'if (false) {'],
  ['hide the assumptions from the Architect',
    'assumptionsBlock() +\n', '\n'],
  ['drop the assumptions from the gate',
    '    assumptions,\n    // What the live check depends on.', '    // What the live check depends on.'],
  ['LOOSEN schema: an open question need not carry a recommended answer',
    "required: ['question', 'recommended', 'why', 'blocksPlan'],", "required: ['question', 'why', 'blocksPlan'],"],
  // ── The environment is not the code ──
  ['send a fix agent at a broken environment',
    " && !(verify.environment || []).length\n    && vAttempt", "\n    && vAttempt"],
  ['buy another round against the same outage',
    'if (environmentIssues.length) break', 'if (false) break'],
  ['drop the environment problem from the result',
    'environmentIssues = verify.environment\n', 'environmentIssues = []\n'],
  ['polish a tree nobody could verify',
    'if (!qualityReady && polish.length && !conflicts.length && !impossibleCriteria.length && !environmentIssues.length) {',
    'if (!qualityReady && polish.length && !conflicts.length && !impossibleCriteria.length) {'],
  ['stop telling Verify to rule out the environment',
    '    ENVIRONMENT_RULE + FITNESS_VERIFY_RULE +\n', '    FITNESS_VERIFY_RULE +\n'],
  ['LOOSEN schema: Verify need not say whether it ran live',
    "required: ['passed', 'ranLive', 'results', 'failures'],", "required: ['passed', 'results', 'failures'],"],
  // ── Passed means proven ──
  ['report green tests with no live check as passed',
    "outcome: !clean ? 'needs-attention' : (liveProven ? 'passed' : 'not-proven'),",
    "outcome: !clean ? 'needs-attention' : 'passed',"],
  ['treat every feature as needing no live check',
    "const liveProven = !liveRequired || ranLive", 'const liveProven = true'],
  ['an old requirements file reads as needing no live check',
    "(r && r.verifyMethod && r.verifyMethod.liveCheck === 'none') ? 'none' : 'required'",
    "(r && r.verifyMethod && r.verifyMethod.liveCheck === 'required') ? 'required' : 'none'"],
  ['forget a live check that ran in a later pass',
    "    verifyNeedsApproval = (verify && verify.needsApprovalFor) || []\n    if (verify && verify.ranLive) ranLive = true",
    "    verifyNeedsApproval = (verify && verify.needsApprovalFor) || []"],
  ['skip preparing the live check',
    'if (liveRequired && toPrepare.length) {', 'if (false) {'],
  ['prepare needs that are already there or cannot be had',
    "const toPrepare = liveNeeds.filter((n) => n.status === 'prepare')", 'const toPrepare = liveNeeds'],
  ['hide the missing needs from Verify',
    '    liveNeedsBlock +\n', ''],
  ['drop the live-check needs from the gate',
    "needs: (research.verifyMethod && research.verifyMethod.needs) || [] },", 'needs: [] },'],
  ['ignore the confirmed intent in Research',
    'const intent = input.intent || null', 'const intent = null'],
  ['drop the soWhat rule from the reviewer prompt',
    'SO_WHAT_RULE + PATTERNS_REVIEW_RULE + DECISIONS_REVIEW + STRUCTURE_REVIEW_RULE', 'PATTERNS_REVIEW_RULE + DECISIONS_REVIEW + STRUCTURE_REVIEW_RULE'],
  ['LOOSEN schema: soWhat no longer required on findings',
    "'summary', 'fix', 'soWhat'],", "'summary', 'fix'],"],
  ['LOOSEN schema: escalations lose soWhat',
    "required: ['issue', 'why', 'soWhat'],", "required: ['issue', 'why'],"],
  // Gold is human-write-only. If the prompt stops saying so, an agent staging an entry would bypass
  // the only gate that lane has.
  ['stop telling agents the gold lane is read-only',
    '`stage or reindex either lane — only /masterdevs:gold writes them.`',
    '``'],
  // Two lanes in unrelated places, and only one of them is under the Playbook root. Drop the repo one
  // and a team's committed examples become invisible to every agent, silently.
  ['hide the team\'s repo lane from the agents',
    '`<repo>/.masterdevs/gold/ (the team\'s, committed alongside their code — it is NOT under the Playbook ` +',
    '`` +'],
  // ── changes the user asks for at the plan gate ──
  ["research the feature again when resuming at the plan",
    " if (startFrom === 'plan') {",
    " if (false) {"],
  ["lose the assumptions when resuming at the plan",
    "  assumptions = (research.openQuestions || []).filter((q) => !q.blocksPlan)\n } else {",
    " } else {"],
  ["drop the user's comments on the plan",
    "    commentsBlock(planFilePath) +\n",
    ""],
  ["let the Architect drop a comment silently",
    "`Where you cannot do what a comment asks, say so in \\`summary\\` with the reason — never drop one ` +\n  `silently.\\n\\n`",
    "`\\n\\n`"],
  ["revise from memory instead of the reviewed plan",
    "`The user has REVIEWED an earlier version of this plan — the JSON file ${file}. Read it first. These `",
    "`The user has REVIEWED an earlier version of this plan. These `"],
  // ── the plan document: a summary for a reader and a test plan ──
  ["drop the plan shape rules from the plan prompt",
    "CLAIMS_RULE + `\\n\\n` + PLAN_SHAPE_RULE + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan'",
    "CLAIMS_RULE + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan'"],
  ["drop the plan shape rules from a revision",
    "`Return the COMPLETE revised plan.\\n\\n` + CLAIMS_RULE + `\\n\\n` + PLAN_SHAPE_RULE + `\\n\\n` + PLAN_SIZE_RULE +",
    "`Return the COMPLETE revised plan.\\n\\n` + CLAIMS_RULE + `\\n\\n` + PLAN_SIZE_RULE +"],
  ['make a step\'s test plan optional',
    "required: ['title', 'intent', 'files', 'acceptance', 'reuse', 'tests'],", "required: ['title', 'intent', 'files', 'acceptance', 'reuse'],"],
  ['let a planned test give no reason',
    "type: 'object', additionalProperties: false, required: ['name', 'protects'],", "type: 'object', additionalProperties: false, required: ['name'],"],
  // ── what the run reports ──
  ['leave refactors out of the record',
    '    refactorsApplied.push(...(refactor.applied || []))', '    void refactor.applied'],
  ['let the closing check erase verdicts it did not re-judge',
    'lastResults = [...lastResults.filter((x) => !rechecked.has(x.name)), ...(finalVerify.results || [])]',
    'lastResults = finalVerify.results || []'],
  ['keep stale verdicts after the closing check',
    'lastResults = [...lastResults.filter((x) => !rechecked.has(x.name)), ...(finalVerify.results || [])]',
    'lastResults = [...lastResults]'],
  // ── the repository's own tools ──
  ['invent a tool run when no plugin folder was passed',
    "    (input.pluginRoot\n      ? `**Then run", "    (true\n      ? `**Then run"],
  ['never run the repository\'s tools',
    "    (input.pluginRoot\n      ? `**Then run", "    (false\n      ? `**Then run"],
  ['run the tools without their fixes',
    'hygiene.mjs --fix --json`', 'hygiene.mjs --json`'],
  ['allow the tool run to weaken a test',
    '`report (\\`remaining\\`). Clear a remaining finding only when the fix cannot change behavior. NEVER ` +\n        `weaken, skip or delete a test to make a tool pass, and never restyle code no tool complained ` +\n        `about.',
    '`report (\\`remaining\\`). ` +\n        `` +\n        `'],
  ['stop pointing the reviewer at the measured functions',
    '(hygienePath ? `For the design and readability lens only:', '(false ? `For the design and readability lens only:'],
  ['let the sample narrow every review lens',
    '`the rest. Security, performance and correctness still cover the whole change.\\n` : ``) +', '`the rest.\\n` : ``) +'],
  ['lose the tool results',
    '    if (refactor.hygiene) hygiene = {', '    if (false) hygiene = {'],
  ['make the tool report optional',
    "required: ['changedFiles', 'applied', 'notes', 'hygiene'],", "required: ['changedFiles', 'applied', 'notes'],"],
  // The quality stage (on only when the repository turns it on).
  ['the quality stage runs when the flag is off',
    "const quality = startFrom === 'quality' || !!(input.capabilities && input.capabilities.quality)", "const quality = true"],
  ['Polish also runs when the quality stage replaces it',
    "if (!qualityReady && polish.length", "if (polish.length"],
  ['a root cause already worked is worked again',
    "if (seen.has(key)) continue", "if (false) continue"],
  ['an escalated finding is fixed without a person',
    "return { fix: list.filter((f) => f.autonomous),", "return { fix: list,"],
  ['a fix with failing tests is accepted',
    "if (fix.testsPassed && !problems.length && !check.unauthorized.length)", "if (!problems.length && !check.unauthorized.length)"],
  ['an edit nobody asked for is accepted',
    "if (fix.testsPassed && !problems.length && !check.unauthorized.length)", "if (fix.testsPassed && !problems.length)"],
  ['an open quality finding still reads as passed',
    "&& qualityOpen.length === 0 && !qualityUnsafe", "&& !qualityUnsafe"],
  ['a batch that could not be put back still reads as passed',
    "&& qualityOpen.length === 0 && !qualityUnsafe", "&& qualityOpen.length === 0"],
  ['patterns run without a plugin root to find the script', "&& !!input.pluginRoot\nconst patternsCli", "\nconst patternsCli"],
  ['patterns are on with the flag off', "const patternsOn = !!(input.capabilities && input.capabilities.patterns)", "const patternsOn = true"],
  ['the Architect is not told to pin patterns', "${PATTERNS_NOTE}${PATTERNS_PLAN_RULE}${DECISIONS_RULE}", "${PATTERNS_NOTE}${DECISIONS_RULE}"],
  ['pinned deviations do not reach the plan gate', "patterns: patternsOn ? (plan.patterns || []) : undefined,", "patterns: patternsOn ? [] : undefined,"],
  ['the build does not hear the pins', "(patternsOn && (plan.patterns || []).length", "(false && (plan.patterns || []).length"],
  ['the reviewer does not check approved patterns', "SO_WHAT_RULE + PATTERNS_REVIEW_RULE + DECISIONS_REVIEW", "SO_WHAT_RULE + DECISIONS_REVIEW"],
  ['the quality evaluator does not check approved patterns', "PATTERNS_REVIEW_RULE + CONTEXT_DISCIPLINE,", "CONTEXT_DISCIPLINE,"],
  ['decision review runs with the flag off', "const decisionsOn = !!(input.capabilities && input.capabilities.decisions)", "const decisionsOn = true"],
  ['the Architect is not asked for decisions', "${PATTERNS_PLAN_RULE}${DECISIONS_RULE}", "${PATTERNS_PLAN_RULE}"],
  ['a plan revision forgets the decisions', "PATTERNS_NOTE + PATTERNS_PLAN_RULE + DECISIONS_RULE,", "PATTERNS_NOTE + PATTERNS_PLAN_RULE,"],
  ['the build starts with decisions still open', "if (openDecisions.length) {", "if (false) {"],
  ['a required decision nobody answered does not stop the build', " || (!d.state && d.class === 'required')", ""],
  ['the reviewer does not check the decisions', "PATTERNS_REVIEW_RULE + DECISIONS_REVIEW + STRUCTURE_REVIEW_RULE", "PATTERNS_REVIEW_RULE + STRUCTURE_REVIEW_RULE"],
  ['the build does not hear the decisions', "  (planDecisionList.length\n", "  (false\n"],
  ['a decision about flow or layout may go undrawn', "gets \\`diagrams\\`: always the recommended option, and", "may get \\`diagrams\\`, and"],
  ['an option may lead with its code names', "option's \\`summary\\` starts with what it does in plain words", "option's \\`summary\\` says what it does"],
  ['the plan gate does not count the decisions', "decisions: decisionsOn ? (plan.decisions || []).reduce(", "decisions: false ? (plan.decisions || []).reduce("],
  ['the structural review runs with the flag off', "const structureOn = !!(input.capabilities && input.capabilities.structure) && !!input.pluginRoot", "const structureOn = true"],
  ['the structural review runs without a plugin root to find the script', "input.capabilities.structure) && !!input.pluginRoot", "input.capabilities.structure)"],
  ['the reviewer does not read the structural review', "DECISIONS_REVIEW + STRUCTURE_REVIEW_RULE + readOnlyRule", "DECISIONS_REVIEW + readOnlyRule"],
  ["the conformance check runs with the flag off", "const conformanceOn = !!(input.capabilities && input.capabilities.conformance) && !!input.pluginRoot && !!runDir", "const conformanceOn = true"],
  ["the conformance check runs without a plugin root", "input.capabilities.conformance) && !!input.pluginRoot && !!runDir", "input.capabilities.conformance) && !!runDir"],
  ["the conformance check runs without a run directory", "input.capabilities.conformance) && !!input.pluginRoot && !!runDir", "input.capabilities.conformance) && !!input.pluginRoot"],
  ["a safe deviation never reaches a quality batch", "const found = round === 1 ? [...conformanceFindings, ...ev.findings]", "const found = round === 1 ? ev.findings"],
  ["a deviation that is not safe goes to an engineer", "conformance.results.filter((r) => r.safe && CONFORMANCE_DEVIATES.includes(r.status))", "conformance.results.filter((r) => CONFORMANCE_DEVIATES.includes(r.status))"],
  ["advice blocks the build", "conformance.results.filter((r) => r.mandatory && (CONFORMANCE_DEVIATES", "conformance.results.filter((r) => (CONFORMANCE_DEVIATES"],
  ["a deviation fixed in a checked batch still needs a person", "\n    && !conformanceFixed.has(`conformance:${r.requirement}`)", ""],
  ["a change the plan never named does not need a person", "  ...conformance.unexpected,\n", ""],
  ["an open deviation still passes the run", " && conformanceOpen.length === 0", ""],
  ["the check reads the implementer's account", "`What it is for:\\n${research.requirements}` + CONTEXT_DISCIPLINE,", "`What it is for:\\n${research.requirements}` + notesBlock() + CONTEXT_DISCIPLINE,"],
  ["the check is done by the engineer", "{ label: 'conform', phase: 'Conform', agentType: 'masterdevs:reviewer'", "{ label: 'conform', phase: 'Conform', agentType: 'masterdevs:engineer'"],
  ["named files are ignored by the quality pass", "const scope = startFrom === 'quality' && files.length", "const scope = startFrom === 'quality' && false"],
  ["a maintenance task's focus is dropped", "(input.focus ? `Check only this one deficiency", "(false ? `Check only this one deficiency"],
  ["every quality pass is told to check one deficiency", "(input.focus ? `Check only this one deficiency", "(true ? `Check only this one deficiency"],
  ['architecture rules run with the flag off', "const fitnessOn = !!(input.capabilities && input.capabilities.fitness)", "const fitnessOn = true"],
  ['architecture rules run without a plugin root to find the script', "&& !!input.pluginRoot\nconst fitnessRun", "\nconst fitnessRun"],
  ['agents that change code do not run the architecture rules', "const MUTATOR_RULES = TEST_SCOPE_RULE + FITNESS_RULE + CHANNELS", "const MUTATOR_RULES = TEST_SCOPE_RULE + CHANNELS"],
  ['a quality fix skips the architecture rules', "`evidence.` + MUTATOR_RULES,", "`evidence.` + TEST_SCOPE_RULE + CHANNELS,"],
  ['Verify does not run the architecture rules', "ENVIRONMENT_RULE + FITNESS_VERIFY_RULE +", "ENVIRONMENT_RULE +"],
  ["the evaluator sees the implementer's reasoning",
    "      PATTERNS_REVIEW_RULE + CONTEXT_DISCIPLINE,\n      { label: `quality:evaluate:${round}`", "      notesBlock() + PATTERNS_REVIEW_RULE + CONTEXT_DISCIPLINE,\n      { label: `quality:evaluate:${round}`"],
  ['quality changes code on a red baseline',
    "if (qualityReady && verifyPassed && !conflicts.length", "if (qualityReady && !conflicts.length"],
  ['the batch limit is ignored',
    "if (batchNo >= QUALITY.maxBatches || failedInARow", "if (failedInARow"],
  ['evaluate-only edits code',
    "if (input.evaluateOnly) { qualityReport.open.push(...fix); break }", "if (false) { break }"],
  ['a retry records a second checkpoint over the first',
    "      (attempt === 1\n", "      (true\n"],
  ['a rejected batch is never undone',
    "status: back && back.done ? 'reverted' : 'revert-failed'", "status: 'reverted'"],
]

// The Codex run store keeps state a user can lose. Each of these was a real finding.
const STATE_MUTATIONS = [
  ['git-common-dir resolved from the current directory again (run identity moves with cwd)',
    "git(repoRoot, 'rev-parse', '--git-common-dir')", "git(process.cwd(), 'rev-parse', '--git-common-dir')"],
  ['record drops the lock (parallel phases overwrite each other)',
    "const updated = withLock(path.join(runDir, 'run.lock'), () => {", 'const updated = ((fn) => fn())(() => {'],
  ['a stale lock is never broken (a killed process wedges the run)',
    'if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {', 'if (false) {'],
  ['an omitted --message wipes the stored one',
    "const message = flag('--message') ?? state.message ?? ''", "const message = flag('--message') || ''"],
  ['flag() takes the next flag as a value',
    'if (value === undefined || /^--./.test(value)) {', 'if (value === undefined) {'],
  ['the --flag=value escape is removed',
    'const inline = argv.find((token) => token.startsWith(`${name}=`))',
    'const inline = undefined || argv.find((token) => false && token.startsWith(`${name}=`))'],
  ['--run-dir scoping removed (any run.json on disk can be rewritten)',
    'if (runDir !== runsRoot && !runDir.startsWith(runsRoot + path.sep)) {', 'if (false) {'],
  ['--run-dir compared without resolving symlinks',
    'runDir = fs.realpathSync(requested)', 'runDir = path.resolve(requested)'],
  ['one corrupt run.json breaks every listing',
    'try { runs.push(readRun(path.join(root, entry.name)).state) } catch { continue }',
    'runs.push(readRun(path.join(root, entry.name)).state)'],
  ['a seed overwrites a Playbook file the run has already edited',
    '} else if (!existing) {', '} else if (true) {'],
  ['seed upgrades gated on the directory existing (a new lane never arrives)',
    'if (installed !== seedVersion) {', 'if (!fs.existsSync(playbookDir)) {'],
  ['a Playbook path of the wrong kind fails without naming itself',
    'throw new Error(`${to} is a file where the Playbook needs a directory — move it aside`)', 'void 0'],
  ['a state directory we chose is left readable by everyone',
    'if (loose) fs.chmodSync(dir, 0o700)', 'if (false) fs.chmodSync(dir, 0o700)'],
  ['the user\'s own state directory is chmod-ed behind their back',
    'if (chosenByUs) {', 'if (true) {'],
  ['the timeout is no longer floored above the stale window (a killed holder strands the run)',
    'duration(process.env.MASTERDEVS_LOCK_TIMEOUT_MS, 60000),\n  LOCK_STALE_MS * 2,',
    'duration(process.env.MASTERDEVS_LOCK_TIMEOUT_MS, 60000),\n  0,'],
  ['an unbounded lock window is accepted again (the give-up time becomes unreachable)',
    'parsed > 0 && parsed <= MAX_LOCK_WINDOW_MS ? parsed : fallback', 'parsed > 0 ? parsed : fallback'],
  ['a nonsense lock window becomes NaN again (the wait loop spins forever)',
    'return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_LOCK_WINDOW_MS ? parsed : fallback',
    'return parsed'],
  ['the seed stamp goes back to a name both adapters write (our seeds never install)',
    "const stampPath = path.join(playbookDir, 'SEED_VERSION.codex')",
    "const stampPath = path.join(playbookDir, 'SEED_VERSION')"],
  ['running outside a repository loses the explanation',
    "throw new Error('not inside a git repository — run this from the repository you are working in')",
    "throw new Error('failed')"],
]

const CODEX = path.join(ROOT, 'plugins/masterdevs-codex')
const REVIEWER_ROSTER = path.join(CODEX, 'playbook-seeds/rosters/reviewers.codex.defaults.json')
const ARCHITECT_ROSTER = path.join(CODEX, 'playbook-seeds/rosters/architects.codex.defaults.json')
const REVIEW_SKILL = path.join(CODEX, 'skills/masterdevs-review/SKILL.md')
const PLAN_SKILL = path.join(CODEX, 'skills/masterdevs-plan/SKILL.md')
const ROSTER_SKILL = path.join(CODEX, 'skills/masterdevs-roster/SKILL.md')
const LOOP_DOC = path.join(CODEX, 'skills/masterdevs-feature/references/feature-loop.md')
const SHARED_CATALOG = path.join(CODEX, 'playbook-seeds/patterns/core/catalog.md')
const REVIEWER_AGENT = path.join(CODEX, 'skills/masterdevs-reviewer/agents/openai.yaml')
const GOLD_SKILL = path.join(CODEX, 'skills/masterdevs-gold/SKILL.md')
const CODEX_MANIFEST = path.join(CODEX, '.codex-plugin/plugin.json')
const CODEX_MARKETPLACE = path.join(ROOT, '.agents/plugins/marketplace.json')
const CODEX_README = path.join(ROOT, 'README.md')
const ARCHITECT_SKILL = path.join(CODEX, 'skills/masterdevs-architect/SKILL.md')
const SHARED_GOLD_SCRIPT = path.join(CODEX, 'scripts/gold.mjs')

// The shipped rosters are data, not code, and they are what actually went wrong: the Codex copies
// were byte-identical to Claude's, naming an `opus` model and a `masterdevs:` subagent that no
// OpenAI runtime has. Nothing crashed, so three review rounds read straight past it. These mutations
// exist because a data file can be as wrong as a function and is far easier to leave unguarded.
const REVIEWER_ROSTER_MUTATIONS = [
  ['a Claude model name creeps back into the reviewer roster',
    '"roleSkill": "masterdevs-reviewer"',
    '"roleSkill": "masterdevs-reviewer",\n    "model": "opus"'],
  ['a shipped default is gated behind a trigger match, so it may never run',
    '"lens": "all",', '"lens": "security",\n    "triggers": { "lenses": ["security"] },'],
  ['the reviewer roster names a Claude subagent instead of a Codex skill',
    '"roleSkill": "masterdevs-reviewer"', '"agentType": "masterdevs:reviewer"'],
  ['a Claude-named roster reappears inside the Codex plugin',
    { add: 'plugins/masterdevs-codex/playbook-seeds/rosters/reviewers.json', contents: '[]\n' }],
]

const ARCHITECT_ROSTER_MUTATIONS = [
  ['a Claude model name creeps back into the architect roster',
    '"catalogs": ["core", "frontend"] }', '"catalogs": ["core", "frontend"], "model": "opus" }'],
  ['the architect roster routes a lens to a catalog that does not ship',
    '"catalogs": ["core", "backend", "concurrency"]', '"catalogs": ["core", "backend", "persistence"]'],
]

// A skill that reads a roster nothing ships is the other half of the same bug: the review panel
// named a file that only ever existed as the user's, so the shipped default never loaded.
const REVIEW_SKILL_MUTATIONS = [
  ['the review panel reads a shipped roster no seed provides',
    'playbook/rosters/reviewers.codex.defaults.json', 'playbook/rosters/reviewers.json'],
  ['the user roster stops pairing with the defaults it extends',
    'playbook/rosters/reviewers.codex.user.json', 'playbook/rosters/panel.user.json'],
]

const PLAN_SKILL_MUTATIONS = [
  ['the plan skill routes lenses through a roster that does not ship',
    'playbook/rosters/architects.codex.defaults.json', 'playbook/rosters/architects.json'],
  ['the architect roster loses its only consumer again',
    'read `playbook/rosters/architects.codex.defaults.json` for the catalogs that lens names',
    'use your judgement about which catalogs that lens wants'],
  ['a roster path is written the Claude way, with a stale Claude filename',
    'playbook/rosters/architects.codex.defaults.json', '$PLAYBOOK_DIR/rosters/architects.json'],
]

// The roster skill is the one place a user is *told* what to write. Guarding only the shipped data
// leaves a door open: re-document a field the runtime lacks and the bug returns through the user's
// own file, which no shipped-data check ever looks at.
const ROSTER_SKILL_MUTATIONS = [
  ['the roster skill swaps which file is the shipped one and which is the user\'s',
    'Store user reviewers in `playbook/rosters/reviewers.codex.user.json`; never edit the shipped `playbook/rosters/reviewers.codex.defaults.json`.',
    'Store user reviewers in `playbook/rosters/reviewers.codex.defaults.json`; never edit the shipped `playbook/rosters/reviewers.codex.user.json`.'],
  ['the roster skill documents a per-agent model override again',
    '  "lessonsLane": "accessibility"', '  "model": "optional model override",\n  "lessonsLane": "accessibility"'],
]

// "Exclude rosters from byte-identity" is a change to a *check*, so the thing worth proving is that
// the check still bites everywhere else.
// The feature loop is the main product path, and its only mention of user reviewers named no file
// at all — so a reviewer someone registered would simply never fire, with nothing to show why.
const LOOP_DOC_MUTATIONS = [
  ['the feature loop stops naming the rosters its review panel comes from',
    'Build it from `playbook/rosters/reviewers.codex.defaults.json` — `$masterdevs-reviewer` alone by default — plus any entries in `playbook/rosters/reviewers.codex.user.json`, where a user entry replaces a shipped default of the same `name`.',
    'Any registered Codex reviewers whose triggers match run alongside it.'],
]

// The shipped defaults deliberately carry no `triggers`, so a consumer doc that says an entry
// without triggers is skipped empties the panel — and the loop then reports a clean review with no
// reviewer having run.
const REVIEW_TRIGGER_MUTATIONS = [
  ['the review skill says an untriggered entry is skipped, emptying the panel',
    'An entry with no `triggers`, or with `lens: "all"`, always runs;',
    'An entry without matching `triggers` is skipped;'],
]

const REVIEW_FALLBACK_MUTATIONS = [
  ['the review skill drops the unreadable-roster fallback',
    ' An entry with no `triggers`, or with `lens: "all"`, always runs; if the user file is absent, empty, or unreadable, run the shipped defaults alone.',
    ' An entry with no `triggers`, or with `lens: "all"`, always runs.'],
]

const LOOP_TRIGGER_MUTATIONS = [
  ['the feature loop says an untriggered entry is skipped, emptying the panel',
    'an entry with no `triggers`, or with `lens: "all"`, always runs',
    'entries without matching `triggers` are skipped'],
  ['the feature loop drops the unreadable-roster fallback',
    ' If the user file is absent, empty, or unreadable, run the shipped defaults alone.', ''],
]

const SHARED_CATALOG_MUTATIONS = [
  ['a shared catalog drifts between adapters',
    '# Core Pattern Catalog', '# Core Pattern Catalog (codex)'],
]

// Seed drift that is not a change to any existing file: a new seed on one side only, an orphan
// roster nothing reads, or an empty directory that ships as a phantom lane.
// The rosters carry no model because the agent definition has nowhere to put one. If that ever
// stops being true, the roster decision deserves revisiting rather than silently standing.
const REVIEWER_AGENT_MUTATIONS = [
  ['the reviewer agent gains a model, so the roster decision needs rethinking',
    'policy:', 'model: gpt-5\npolicy:'],
]

const SEED_PARITY_MUTATIONS = [
  ['a seed lands in one adapter and is forgotten in the other',
    { add: 'plugins/masterdevs-codex/playbook-seeds/lessons/codex-only.md', contents: '# codex only\n' }],
  ['a roster ships with nothing reading it',
    { add: 'plugins/masterdevs-codex/playbook-seeds/rosters/architects.spare.codex.defaults.json',
      contents: '[{ "lens": "all", "roleSkill": "masterdevs-architect", "catalogs": ["core"] }]\n' }],
  ['an empty seed directory ships as a phantom Playbook lane',
    { addDir: 'plugins/masterdevs-codex/playbook-seeds/patterns/phantom' }],
  ['the defaults ship again under the path an earlier build gave the user',
    { add: 'plugins/masterdevs-codex/playbook-seeds/rosters/reviewers.codex.json',
      contents: '[]\n' }],
  ["a seed occupies the path reserved for the user's own roster",
    { add: 'plugins/masterdevs-codex/playbook-seeds/rosters/reviewers.codex.user.json',
      contents: '[{ "name": "reviewer", "lens": "all", "roleSkill": "masterdevs-reviewer" }]\n' }],
  ['the roster exclusion widens far enough to swallow a real seed',
    { add: 'plugins/masterdevs/playbook-seeds/rosters/extra.json', contents: '[]\n' }],
  ['a seed lands under the Claude adapter and not this one',
    { add: 'plugins/masterdevs/playbook-seeds/lessons/claude-only.md', contents: '# claude only\n' }],
  ['an empty directory under rosters/ ships unnoticed',
    { addDir: 'plugins/masterdevs-codex/playbook-seeds/rosters/sub' }],
  ['a roster of an unrecognized kind inherits a role pin by default',
    { add: 'plugins/masterdevs-codex/playbook-seeds/rosters/panel.codex.defaults.json',
      contents: '[{ "name": "panel", "lens": "all", "roleSkill": "masterdevs-reviewer" }]\n' }],
]

// Each target pairs a source file with the suite that is supposed to defend it.
// The gold lane reached the Claude adapter a release before this one, so these hold the Codex half to
// the runtime it actually runs on rather than to whatever the Claude copy happens to say.
const GOLD_BOOTSTRAP_MUTATIONS = [
  ['the shipped gold index is copied and never rebuilt',
    'mergeGoldSeeds(playbookDir)', '/* mergeGoldSeeds(playbookDir) */'],
  ['a seed release overwrites a gold entry the user captured',
    "copyMissing(SEEDS, playbookDir)", "fs.cpSync(SEEDS, playbookDir, { recursive: true, force: true })"],
  ['the gold merge runs after the stamp, so a failure records itself as done',
    'mergeGoldSeeds(playbookDir)\n    fs.writeFileSync(stampPath, `${seedVersion}\\n`)',
    'fs.writeFileSync(stampPath, `${seedVersion}\\n`)\n    mergeGoldSeeds(playbookDir)'],
]

const GOLD_SKILL_MUTATIONS = [
  ['capture writes an entry and leaves the index stale',
    '--reindex --scope local --playbook-dir', '--validate --playbook-dir'],
  ['a local capture reindexes the repo lane, leaving an empty directory in the checkout',
    '--reindex --scope repo --repo-root', '--reindex --scope local --repo-root'],
  ['capture stops validating what it wrote', '--validate --gold-dir', '--list --gold-dir'],
  ['the public destination loses its scrub gate', 'upstream-submit.md', 'upstream-notes.md'],
  ['the port keeps the Claude command a Codex user cannot run',
    '`$masterdevs-playbook`', '`/masterdevs:playbook`'],
  ['paths come from a hardcoded data directory instead of the run store',
    'codex-state.mjs" paths --json', 'codex-state.mjs" nothing --json'],
]

const ARCHITECT_GOLD_MUTATIONS = [
  ['the architect hands over an id to open instead of inlining the example',
    'Never hand the engineer a path or an id to open',
    'Hand the engineer the entry id and let it open the file'],
  ['the architect may write the lane it is only meant to read',
    'a human captures those with `$masterdevs-gold`', 'stage one yourself'],
]

// gold.mjs is shared byte-identical with the Claude adapter, the same way playbook.mjs is: the Codex
// skills always pass explicit paths, so the script needs no per-host copy. A divergent copy is drift.
const SHARED_GOLD_SCRIPT_MUTATIONS = [
  ['the shared gold script drifts between adapters',
    "const SEEDS_DEFAULT", "const SEEDS_UNUSED_DEFAULT"],
  ['the shared script advertises the Claude command to Codex users',
    "fs.existsSync(path.join(HERE, '../.codex-plugin'))", 'false'],
]

const PORTABLE_PARITY_MUTATIONS = [
  ['a reference lands in one adapter and is forgotten in the other',
    { add: 'plugins/masterdevs/references/claude-only.md', contents: '# claude only\n' }],
  ['a script ships to the Codex adapter alone',
    { add: 'plugins/masterdevs-codex/scripts/codex-only.mjs', contents: 'export default 1\n' }],
]

// The installed plugin name lives in two manifests and is retyped in three docs' install commands.
// Nothing at install time reconciles them, so drift fails only for the person following the README.
const PLUGIN_NAME_MUTATIONS = [
  ['the manifests disagree on the installed plugin name',
    '"name": "masterdevs",', '"name": "masterdevs-codex",'],
]
const MARKETPLACE_NAME_MUTATIONS = [
  ['the marketplace entry names a plugin its manifest does not',
    '"name": "masterdevs",', '"name": "masterdevs-renamed",'],
]
const INSTALL_DOC_MUTATIONS = [
  ['the install command names a plugin that no longer exists',
    'codex plugin add masterdevs@masterclaude-codex',
    'codex plugin add masterdevs-codex@masterclaude-codex'],
]

// The Playbook script decides what every later agent loads. A bug recorded after a run may stage a
// lesson, and only stage it: these prove the suite notices when that line moves.
const HARNESS_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/harness.mjs')
// A config that printed nothing once sent every run on with no capabilities, so the decision review
// never appeared. Both feature skills must stop instead.
const CONFIG_STOP_MUTATIONS = [
  ['the review page is skipped when only recommended decisions are open',
    'has no `required` and no `recommended` decision', 'has no `required` decision'],
  ['the feature loop goes on when the config prints nothing',
    ' No JSON at all means the command did not run: say so and stop. Never go on with an empty or guessed `capabilities` object.', ''],
]

const HARNESS_MUTATIONS = [
  ['no checks at all reads as passed',
    "if (!list.length) return { outcome: 'unavailable'", "if (false) return { outcome: 'unavailable'"],
  ['a passed check with no evidence reads as passed',
    "else if (!Array.isArray(v.evidence) || !v.evidence.length) reasons.push", "else if (false) reasons.push"],
  ['a not-proven run is recorded as completed',
    "'not-proven': 'needs-attention',", "'not-proven': 'completed',"],
  ['a completed or cancelled run starts again',
    "if (prev && FINAL.has(prev.status) && status !== prev.status)", "if (false)"],
  ['a command started through a symlinked plugin folder does nothing',
    "fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl))",
    "fileURLToPath(metaUrl) === path.resolve(process.argv[1])"],
  ['the decision review is no longer on by default',
    "export const ON_BY_DEFAULT = ['decisions']", "export const ON_BY_DEFAULT = []"],
  ['an explicit false no longer turns a default capability off',
    "caps[c] ?? ON_BY_DEFAULT.includes(c)", "caps[c] || ON_BY_DEFAULT.includes(c)"],
  ['a capability is on without being turned on',
    "caps[c] ?? ON_BY_DEFAULT.includes(c)", "caps[c] ?? true"],
  ['.masterdevs is no longer always protected',
    "const ALWAYS_PROTECTED = ['.masterdevs/**']", "const ALWAYS_PROTECTED = []"],
  ['a file the approved plan names is still reported',
    "!allow.has(f) && globs.some", "globs.some"],
  ['an untracked file escapes the protected check',
    "git(repo, ['add', '-A'], env)", "git(repo, ['add', '-u'], env)"],
  ['the fingerprint writes to the real index',
    "const env = { GIT_INDEX_FILE: index }", "const env = undefined"],
  ['an unknown capability is accepted',
    "if (!CAPABILITIES.includes(k)) bad(", "if (false) bad("],
  ['evidence inside a record is not checked',
    "if (rule.of) v.forEach", "if (false) v.forEach"],
  ['restore leaves the files a rejected batch created',
    "for (const c of changes) if (c.status === 'A') fs.rmSync", "for (const c of []) if (c.status === 'A') fs.rmSync"],
  ['restore leaves edited files as the batch left them',
    "if (back.length && !git(repo, ['checkout-index', '-f', '--', ...back], env).ok)", "if (false)"],
]

// The repository's approved patterns: authority comes from a person, never from how often code does something.
const PATTERNS_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/patterns.mjs')
const PATTERNS_MUTATIONS = [
  ['a proposal carries authority',
    "const AUTHORITATIVE = new Set(['approved', 'experimental'])", "const AUTHORITATIVE = new Set(['approved', 'experimental', 'proposed'])"],
  ['an experiment applies outside its scope',
    "if (p.status === 'experimental' && !fileHits.length) continue", ""],
  ['the match limit is ignored', "const kept = scored.slice(0, limit)", "const kept = scored"],
  ['the broader scope governs a conflict', "(a.specificity > b.specificity ? a : b).id", "(a.specificity < b.specificity ? a : b).id"],
  ['an equal-scope conflict is settled without a person', "a.specificity === b.specificity ? null :", "false ? null :"],
  ['uncovered files are not named', "const uncovered = files.filter(", "const uncovered = [].filter("],
  ['an exception applies outside its scope',
    "\n        && files.some((f) => (e.scope || []).some((g) => globMatch(g, f)))),", "),"],
  ['an exception outlives the version it was granted for',
    "e.pattern === p.id && e.version === p.version && !expired", "e.pattern === p.id && !expired"],
  ['an expired exception passes validation', "if (expired(e, now)) problems.push", "if (false) problems.push"],
  ['a missing canonical file passes validation', "if (!r.path || !fs.existsSync(abs))", "if (!r.path)"],
  ['a renamed symbol passes validation', "if (r.symbol && !fs.readFileSync(abs, 'utf8').includes(r.symbol))", "if (false)"],
  ['approval with no person recorded passes validation',
    "if (AUTHORITATIVE.has(p.status) && !(p.history || []).some(", "if (false && !(p.history || []).some("],
  ['a history move the lifecycle forbids passes validation',
    "else if (state && state !== h.status && !(TRANSITIONS[state] || []).includes(h.status))", "else if (false)"],
  ['a pattern moves with no person named', "if (!by) throw new UsageError", "if (false) throw new UsageError"],
  ['an approved pattern can go back to proposed', "  if (!(TRANSITIONS[from] || []).includes(next)) {", "  if (false) {"],
  ['a new version is approved without being proposed',
    "const from = last && last.version === p.version ? p.status : 'discovered'", "const from = p.status === 'approved' ? 'proposed' : p.status"],
  ['a moved pin is not reported', "if (p.version !== pin.version || !AUTHORITATIVE.has(p.status))", "if (!AUTHORITATIVE.has(p.status))"],
  ['repeated exceptions do not prompt a rethink', "reconsider: live >= 2 ?", "reconsider: false ?"],
]

// Architecture rules: the repository's own tools, blocking only where an approved pattern says so.
const FITNESS_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/fitness.mjs')
const FITNESS_MUTATIONS = [
  ['a rule no approved pattern backs blocks anyway', "authority || rule.mode === 'observe' ? rule.mode : 'advisory'", "rule.mode"],
  ['a pattern nobody approved makes a rule mandatory', "patterns.find((p) => p.status === 'approved'", "patterns.find((p) => true"],
  ['an optional constraint makes a rule mandatory', "(c) => c && c.mandatory && c.check === rule.id", "(c) => c && c.check === rule.id"],
  ['an expired exception still covers its file', "&& !(e.expires < now))", "&& true)"],
  ["another pattern's exception covers this rule", "e.pattern === pattern.id && ", ""],
  ['excepted violations still count', "const counted = relevant.filter((v) => !excepted.includes(v))", "const counted = relevant"],
  ['a rule that governs no changed file still runs', "if (!targets.length) return record('skipped'", "if (false) return record('skipped'"],
  ['a skipped rule blocks', "record('skipped', { mandatory: false, ", "record('skipped', { "],
  ['a missing tool is not reported as unavailable', "if (result.exit === 127) return", "if (false) return"],
  ['a crash that names no violation passes', "if (result.exit !== 0 && !found.length) {", "if (false) {"],
  ['a whole-repository command counts files outside the change', "found.filter((v) => !v.file || targets.includes(v.file))", "found"],
  ['a critical rule hides behind the baseline', "rule.severity === 'critical' ? [] :", "false ? [] :"],
  ['new mode fails accepted debt', "if (mode === 'new') failing = fresh", "if (mode === 'new') failing = counted"],
  ['worsening mode fails an unchanged count', "(now.get(v.file || '') || 0) > (before.get(v.file || '') || 0)", "(now.get(v.file || '') || 0) >= (before.get(v.file || '') || 0)"],
  ['one accepted violation hides every copy of it', "if (left.get(k)) { left.set(k, left.get(k) - 1); known.push(v) }", "if (left.has(k)) { known.push(v) }"],
  ['a moved line reads as a new violation', "const keyOf = (v) => `${v.file || ''}::${v.message}`", "const keyOf = (v) => `${v.file || ''}:${v.line}:${v.message}`"],
  ['an agent accepts debt without naming a person', "if (!by) throw new UsageError('baseline needs --by", "if (false) throw new UsageError('baseline needs --by"],
  ['a critical rule accepts a baseline', "if (rule.severity === 'critical') throw", "if (false) throw"],
  ['a false positive on a passing example goes unreported', "if (want === 'pass' && n)", "if (false)"],
  ['a rule that cannot fail its failing example goes unreported', "if (want === 'fail' && !n)", "if (false)"],
  ['a rule file named apart from its id is accepted', "if (path.basename(file, '.json') !== r.id)", "if (false)"],
  ['a blocking failure exits 0', "return { code: out.blocking.length ? 1 : 0, out }", "return { code: 0, out }"],
]

// Decision review: a person settles the consequential choices before the build, and a changed choice is looked at again.
const DECISIONS_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/decisions.mjs')
const DECISIONS_MUTATIONS = [
  ['an inherited decision with no pattern is approved', "if (d.class === 'inherited' && txt(d.pattern))", "if (d.class === 'inherited')"],
  ['a chosen option the plan now builds stays under review', "if (was.state === 'reviewing' && was.option && d.recommended === was.option) mark(", "if (false) mark("],
  ['a revised decision keeps an answer given to the old one', "else if (was.state === 'reviewing' && was.rev !== d.rev) mark(", "else if (false) mark("],
  ['a changed decision keeps its approval', "else if (['approved', 'delegated'].includes(was.state) && changed) mark(", "else if (false) mark("],
  ['a rejected decision stays rejected after the plan changes', "else if (['rejected', 'deferred'].includes(was.state) && changed) mark(", "else if (false) mark("],
  ['a decision that rests on a changed one keeps its approval', "if (SETTLED.has(e.state) && !unanswered(e)) mark(e, 'stale'", "if (false) mark(e, 'stale'"],
  ['a decision dropped from the plan still counts', "out.push({ ...was, state: 'superseded',", "out.push({ ...was,"],
  ['decisions that depend on each other in a circle go unreported', "if (stack.has(id)) {", "if (false) {"],
  ['a dependency missing from the plan goes unreported', "if (!byId.has(p)) out.push({ kind: 'missing'", "if (false) out.push({ kind: 'missing'"],
  ['a settled decision on a rejected foundation goes unreported', "if (pe && ['rejected', 'deferred'].includes(pe.state)) out.push(", "if (false) out.push("],
  ['two options that cannot coexist go unreported', "if (od && oe && SETTLED.has(oe.state)", "if (false && od && oe && SETTLED.has(oe.state)"],
  ['a stale or rejected decision does not block the build', "if (['stale', 'reviewing', 'rejected'].includes(e.state)) return true", "if (false) return true"],
  ['an unanswered required decision does not block the build', "return d.class === 'required' && !SETTLED.has(e.state)", "return false"],
  ['an agent answers without naming a person', "if (!txt(by)) throw new UsageError('answer needs --by", "if (false) throw new UsageError('answer needs --by"],
  ['an answer to an old revision is applied', "if (a.rev !== d.rev) {", "if (false) {"],
  ['a select with no such option is applied', "if (a.action === 'select' && !optionOf(d, a.option))", "if (false)"],
  ['a constraint with no text is applied', "if (['constrain', 'custom', 'clarify', 'redesign'].includes(a.action) && !txt(a.text))", "if (false)"],
  ['a draft approves', "if (!final || a.action === 'comment') {", "if (a.action === 'comment') {"],
  ['a comment approves', "if (!final || a.action === 'comment') {", "if (!final) {"],
  ['another option is approved before the plan is rewritten for it', "if (a.action === 'approve' || (a.action === 'select' && a.option === d.recommended))", "if (a.action === 'approve' || a.action === 'select')"],
  ["a reviewer's constraint is lost", "constraints: [...arr(e.constraints), txt(a.text)]", "constraints: arr(e.constraints)"],
  ['an answer that needs a plan change sends no revision', "if (line) result.revise.push(line)", "if (false) result.revise.push(line)"],
  ['a delegated decision hands the build a choice', "e.state === 'delegated' ? null : optionOf(", "optionOf("],
  ["the build does not get the reviewer's constraints", "constraints: [...arr(d.constraints), ...arr(e.constraints)],", "constraints: arr(d.constraints),"],
  ['the build is told not to build the chosen option', "(!chosen || o.id !== chosen.id)", "true"],
  ['a refused answer exits 0', "return { code: result.refused.length ? 1 : 0, out }", "return { code: 0, out }"],
  ['a blocked build exits 0', "return { code: out.blocking.length || out.contradictions.length ? 1 : 0, out }", "return { code: 0, out }"],
]

const DECISIONS_PAGE_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/decisions-page.mjs')
const DECISIONS_PAGE_MUTATIONS = [
  ['a decision shows before the one it rests on', "arr(d.dependsOn).map((id) => byId.get(id)).filter(Boolean).sort((a, b) => rank(a) - rank(b)).forEach(visit)", "void 0"],
  ['approve-all approves a question a person must decide', "    if (d.required) return\n", ""],
  ['an answer approved in an earlier round is asked again', "if (!d.asks || d.done) return false", "if (!d.asks) return false"],
  ['a choice of another option with no option counts as an answer', "if (a.action === 'select') return !a.option", "if (a.action === 'select') return false"],
  ['a constraint with no text is sent as a constraint', "var action = a.action && open.indexOf(d.id) < 0 ? a.action", "var action = a.action ? a.action"],
  ['the chosen option is not sent', "if (action === 'select') one.option = a.option", "void 0"],
  ['settled decisions are asked like the others', "const asks = (d) => !['inherited', 'informational'].includes(d.class)", "const asks = (d) => true"],
  ['the page does not say what blocks the build', "blocking ? `<b>${s(blocking, 'question needs', 'questions need')}", "false ? `<b>${s(blocking, 'question needs', 'questions need')}"],
  ['a diagram title repeats "Recommended:"', ": txt(g.title).replace(/^\\s*recommended\\s*:\\s*/i, '') })", ": txt(g.title) })"],
  ['the recommended diagram is folded away', "const shown = rec.length ? rec : gs.filter((g) => of(g) === 'unknown')", "const shown = []"],
  ['a diagram that names no option is hidden', "const shown = rec.length ? rec : gs.filter((g) => of(g) === 'unknown')", "const shown = rec"],
  ["another option's diagram is labelled as an unnamed one", ": optionOf(d, txt(g && g.shows)) ? 'other' : 'unknown')", ": 'unknown')"],
  ['the recommendation is shown by its id', "${rec ? inline(rec.summary) : esc(d.recommended)}</p>${tags", "${esc(d.recommended)}</p>${tags"],
  ['a standalone page offers a send it cannot do', "const sendWord = standalone ? 'Copy answers' : 'Send answers'", "const sendWord = 'Send answers'"],
]

// The page shell the decision and structural review pages share.
const PAGE_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/page.mjs')
const PAGE_MUTATIONS = [
  ['a review page has no theme button', '<nav class="tools"><button type="button" id="theme" class="btn" aria-pressed="false">Dark mode</button></nav>\n', ''],
  ['the theme button does not change the theme', "var t = now() === 'dark' ? 'light' : 'dark'", "var t = now()"],
  ['the theme choice is not kept', "try { localStorage.setItem('review-theme', t) } catch (e) {}", ""],
  ['a kept theme is not applied when the page opens', "if (kept === 'dark' || kept === 'light') root.setAttribute('data-theme', kept)", ""],
  ['the theme label does not follow the host', "new MutationObserver(function () { label();", "new MutationObserver(function () {"],
  ['a standalone page keeps old diagram colors after a theme change', "window.drawDiagrams = function ()", "window.drawn = function ()"],
  ["agent text can close the data script", "export const jsonForScript = (v) => JSON.stringify(v).replace(", "export const jsonForScript = (v) => JSON.stringify(v); const unescaped = (v) => v.replace("],
  ["an inferred part is not labelled in the diagram", "n && n.inferred ? ' inferred' : ''", "''"],
  ["a standalone page does not load the diagram renderer", "if (!standalone) return page", "return page"],
  ["an inferred link is drawn as a confirmed one", "e.inferred ? '-.->' : '-->'", "'-->'"],
  ["a diagram link opens a non-https address", "if (/^https:\\/\\//.test(txt(n.url))) lines.push(", "if (txt(n.url)) lines.push("],
  ["formatted agent text is not escaped", "export const inline = (v) => esc(v).replace(", "export const inline = (v) => txt(v).replace("],
  ["a list in the plan summary is shown as plain lines", "const item = line.match(", "const item = null && line.match("],
]

const STRUCTURE_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/structure.mjs')
const STRUCTURE_MUTATIONS = [
  ["a removed and an added part with the same body are not seen as a rename", "&& x.fingerprint === b.fingerprint &&", "&& false &&"],
  ["a removed response field does not break", "(SHRINKS.includes(d.key) && arr(d.removed).length) ||", ""],
  ["a new required parameter does not break", "(GROWS.includes(d.key) && arr(d.added).length) ||", ""],
  ["a changed method or path does not break", "(FIXED.includes(d.key) && 'before' in d && d.before !== null) ||", ""],
  ["a field made not nullable does not break", "(/^(null|nullable)$/.test(d.key) && d.before === true && d.after === false)", "false"],
  ["a removed endpoint or table does not break", "(['api', 'data'].includes(category) && change === 'removed') ||", ""],
  ["a security change is not high risk", "if (c.attrs.some((d) => SECURITY.test(d.key))) reasons.push('security')", "void 0"],
  ["a change the plan does not name is not high risk", "if (c.design === 'unexpected' && c.category !== 'tests') reasons.push('not in the plan')", "void 0"],
  ["test changes are not low risk", "const quiet = c.category === 'tests' ||", "const quiet ="],
  ["a new link the plan does not name is not flagged", "r.unexpected = !!planned && r.change === 'added' && ends.some((e) => !planned.has(pathOf(e.ref)))", "r.unexpected = false"],
  ["a snapshot from a failed extractor is cached", "snap.extractors.every((x) => x.outcome === 'passed')", "true"],
  ["a cached snapshot is ignored", "try { return { ...JSON.parse(fs.readFileSync(file, 'utf8')), cached: true } } catch { /* rebuild it */ }", "void 0"],
  ["a source link may use any scheme", "|| !/^https:\\/\\//.test(sourceUrl)", ""],
  ["feedback with no reviewer is accepted", "if (!txt(by)) throw new UsageError('feedback needs --by <person>')", "void 0"],
  ["feedback may name units the review does not have", "reviewed: arr(answer.reviewed).filter((id) => known.has(id))", "reviewed: arr(answer.reviewed)"],
  ["limitations in unchanged files are reported", ".filter((l) => !l.ref || changedFiles.has(pathOf(l.ref)))", ""],
  ["a file no extractor covers is not listed", "const uncovered = files.map((f) => f.file).filter((f) => !coveredBy(f))", "const uncovered = []"],
  ["a protected file is not high risk", "risk: isProtected(f.file) ? 'high' : 'low'", "risk: 'low'"],
]

const CONFORMANCE_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/conformance.mjs')
const CONFORMANCE_MUTATIONS = [
  ["the evaluator outranks the repository's own rule", "if (check && check.status !== 'not applicable') return out(", "if (false) return out("],
  ["a claim without evidence is accepted", "if (['satisfied', 'permitted variation', 'partially satisfied'].includes(j.status) && !evidence.length) {", "if (false) {"],
  ["a difference passes where nobody allowed it", "if (j.status === 'permitted variation' && !r.variation)", "if (false)"],
  ["any exception to the pattern covers any file", "const ex = r.exceptions.find((x) => files.length && files.every(", "const ex = r.exceptions[0] || r.exceptions.find((x) => files.length && files.every("],
  ["an answer about code that changed since still stands", "if (changedAfter.some((f) => inScope(r, f))) return out('unverifiable'", "if (false) return out('unverifiable'"],
  ["a quality fix settles nothing", "if (remediated.has(r.id)) return out(", "if (false) return out("],
  ["a reverted quality batch counts as a fix", ".filter((b) => b.status === 'accepted')\n    .flatMap((b) => arr(b.resolved))", "\n    .flatMap((b) => arr(b.resolved))"],
  ["an open decision is judged as if it were approved", "if (r.unresolved) return out(", "if (false) return out("],
  ["conflicting requirements are judged one by one", "if (conflicted.has(r.id)) return out(", "if (false) return out("],
  ["a build nobody approved can conform", "  if (!g.approved) return 'insufficient'\n", "\n"],
  ["a design with nothing to check conforms", "  if (!mandatory.length && !unexpected.length) return 'insufficient'\n", "\n"],
  ["a change the plan never named passes", "if (mandatory.some((r) => DEVIATES.has(r.status)) || unexpected.length) return 'deviates'", "if (mandatory.some((r) => DEVIATES.has(r.status))) return 'deviates'"],
  ["an unverifiable mandatory requirement passes", "if (mandatory.some((r) => r.status === 'unverifiable')) return 'insufficient'", "void 0"],
  ["a detail inside a delegated decision is flagged", "const isDelegated = (file) => delegated.some(", "const isDelegated = (file) => false && delegated.some("],
  ["a new endpoint the plan never named is not flagged", "|| ['api', 'data', 'workflow'].includes(c.category) ||", "||"],
  ["a delegated constraint allows no variation", "variation: 'any option inside this constraint (delegated)', delegated: true", "variation: null, delegated: true"],
  ["a recommended decision nobody changed is not approved", "(st === 'proposed' && d.class === 'recommended')", "false"],
  ["an option not chosen may be built", "prohibits: arr(d.options).filter((o) => o && o.id !== chosenId)", "prohibits: [].filter((o) => o && o.id !== chosenId)"],
  ["a pattern that moved since the plan pinned it still binds", "if (!p || p.version !== pin.version || p.status !== 'approved') {", "if (!p || p.status !== 'approved') {"],
  ["an expired exception still permits a departure", "x.version === p.version && !(x.expires < now)", "x.version === p.version"],
  ["a departure stated in the pin is not permitted", "const variation = txt(pin.deviation).trim() ? `approved at the plan stop: ${txt(pin.deviation).trim()}` : null", "const variation = null"],
  ["a code change reopens every requirement", "for (const r of g.requirements) if (files.some((f) => inScope(r, f))) affected.add(r.id)", "for (const r of g.requirements) affected.add(r.id)"],
  ["a changed choice does not reopen its requirement", "for (const r of g.requirements) if (!sameRequirement(before.get(r.id), r)) affected.add(r.id)", "for (const r of g.requirements) if (!before.has(r.id)) affected.add(r.id)"],
  ["a deviation exits as a success", "return { code: run.outcome === 'conforms' ? 0 : 1,", "return { code: 0,"],
  ["an out-of-date result reports as current", "return { code: last && f.current && last.outcome === 'conforms' ? 0 : 1,", "return { code: 0,"],
  ["review feedback has no named person", "if (!txt(opts.by).trim()) throw new UsageError('feedback needs --by <person>')", "void 0"],
  ["agent evidence can inject markup into the page", "`<li><code>${esc(e)}</code></li>`", "`<li><code>${e}</code></li>`"],
  ["an earlier result is overwritten", "runs: [...arr(history.runs), run]", "runs: [run]"],
]

const MAINTENANCE_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/maintenance.mjs')
const MAINTENANCE_MUTATIONS = [
  ["maintenance runs with the flag off", "if (!loadConfig(repo).capabilities.maintenance) throw", "if (false) throw"],
  ["high risk may be allowed", "if (!['low', 'moderate'].includes(c.allowRisk))", "if (!['low', 'moderate', 'high'].includes(c.allowRisk))"],
  ["unknown config keys are accepted", "for (const k of Object.keys(raw)) if (!(k in DEFAULTS)) bad(", "for (const k of Object.keys(raw)) if (false) bad("],
  ["a scan reads the rules as debt", "tracked(repo, target.rev).filter((f) => !f.startsWith('.masterdevs/') &&", "tracked(repo, target.rev).filter((f) =>"],
  ["a scan is not ordered by change frequency", "files = [...files].sort((a, b) => (churn.get(b) || 0) - (churn.get(a) || 0) || a.localeCompare(b))", "files = [...files].sort((a, b) => a.localeCompare(b))"],
  ["a capped scan does not say what it dropped", "const dropped = files.slice(cfg.limits.scanFiles)", "const dropped = []"],
  ["the next scan is not told what is known", ".filter((i) => OUTSTANDING.has(i.status) && i.files.some((f) => inScope.has(f)))", ".filter(() => false)"],
  ["informational findings become debt", ".filter((f) => f.severity !== 'informational')", ".filter(Boolean)"],
  ["a reused id is not recognised", "const prior = byId.get(f.id)", "const prior = undefined"],
  ["one cause found twice in a scan counts twice", "    if (seen.has(id)) continue\n", ""],
  ["a cause not found again stays open", "    if (gone || item.files.every((f) => scanned.has(f))) {", "    if (gone) {"],
  ["debt in files the scan did not read is closed", "    if (gone || item.files.every((f) => scanned.has(f))) {", "    if (true) {"],
  ["oscillation is not detected", "    if (undone) {", "    if (false) {"],
  ["high risk is fixed unattended", "if (f.autonomous === false || f.risk === 'high') return 'high'", "if (f.risk === 'high') return 'high'"],
  ["test organization is low risk", "if (f.risk === 'medium' || MODERATE_CATEGORIES.has(norm(f.category))) return 'moderate'", "if (f.risk === 'medium') return 'moderate'"],
  ["change frequency does not raise priority", "* (1 + Math.log2(1 + commits))", ""],
  ["a proposal is worked unattended", "if (RISKS.indexOf(i.risk) > RISKS.indexOf(cfg.allowRisk)) {", "if (false) {"],
  ["active feature branches are ignored", "const clash = branches.find((b) => b.files.some((f) => i.files.includes(f)))", "const clash = null"],
  ["an idle branch counts as active", "if ((now - Number(unix) * 1000) / DAY > days) continue", ""],
  ["two rejections do not stop a kind of change", "if ((declinedKinds.get(norm(i.category)) || 0) >= 2)", "if (false)"],
  ["a task bigger than the file limit is started", "if (i.files.length > cfg.limits.files) {", "if (false) {"],
  ["two runs share files", "if (i.files.some((f) => busy.has(f))) {", "if (false) {"],
  ["a full review queue does not pause", "if (waiting >= cfg.limits.openTasks) reasons.push(", "if (false) reasons.push("],
  ["the weekly limit does not pause", "if (week >= cfg.limits.tasksPerWeek) reasons.push(", "if (false) reasons.push("],
  ["a freeze does not pause", "if (freeze) reasons.push(", "if (false) reasons.push("],
  ["the token budget does not pause", "if (cfg.limits.tokensPerWeek && tokens >= cfg.limits.tokensPerWeek)", "if (false)"],
  ["two runs at once", "if (running >= cfg.limits.concurrent) reasons.push(", "if (false) reasons.push("],
  ["a paused run still starts a task", "  if (reasons.length) return { action: 'pause'", "  if (false) return { action: 'pause'"],
  ["a stuck run keeps its task", "daysAgo(now, x.task.startedAt) > STALE_TASK_DAYS", "false"],
  ["a task starts on a feature branch", "if (branch && branch !== target.ref && branch !== local && !branch.startsWith('maintenance/')) {", "if (false) {"],
  ["a task starts on a dirty tree", "if (git(repo, ['status', '--porcelain']).out.trim()) throw", "if (false) throw"],
  ["a gone deficiency is reported as fixed", "else if (!found) { outcome = 'not-found'", "else if (false) { outcome = 'not-found'"],
  ["a fix that needs a person counts as done", "else if (batches.some((b) => b.status === 'accepted') && !arr(q.open).length && !arr(q.escalated).length) outcome = 'fixed'", "else if (batches.some((b) => b.status === 'accepted')) outcome = 'fixed'"],
  ["a failing baseline counts as an attempt", "if (outcome === 'blocked') item.attempts = Math.max(0, item.attempts - 1)", ""],
  ["failed fixes are retried for ever", "failed: item.attempts >= 2 ? 'escalated' : 'open'", "failed: 'open'"],
  ["a stale base is not noticed", "if (moved.length) problems.push({ kind: 'stale'", "if (false) problems.push({ kind: 'stale'"],
  ["a rebased branch is still stale", "const base = mb.ok ? mb.out.trim() : item.task.base", "const base = item.task.base"],
  ["the line limit is not checked", "if (lines > cfg.limits.lines) problems.push(", "if (false) problems.push("],
  ["edits outside the scope are delivered", "if (outside.length) problems.push(", "if (false) problems.push("],
  ["tests for the scope count as outside it", "!item.files.includes(f) && !cfg.tests.some((g) => globMatch(g, f))", "!item.files.includes(f)"],
  ["an empty change is delivered", "if (!changes.length) problems.push(", "if (false) problems.push("],
  ["a rejection needs no reason", "if (['rejected', 'reverted', 'dropped'].includes(outcome) && !txt(reason).trim())", "if (false)"],
  ["events may come in any order", "if (!rule.from.includes(item.status)) throw", "if (false) throw"],
  ["a reverted change may be redone", "reverted: { from: ['resolved'], to: 'escalated' }", "reverted: { from: ['resolved'], to: 'open' }"],
  ["any kebab word is cited as a pattern", "const patterns = patternIds.filter(", "const patterns = (said.match(/\\b[a-z]+-[a-z-]+\\b/g) || []).filter("],
  ["the pull request hides the structural changes", "...(structure ? ['', '## Structural changes', structure] : []),", ""],
  ["health invents one score", "    prevent: recurring.map(", "    score: 1,\n    prevent: recurring.map("],
  ["health does not find recurring debt", ".filter(([, n]) => n >= 3)", ".filter(() => false)"],
]

const PLAYBOOK_SRC = path.join(ROOT, 'plugins/masterdevs/scripts/playbook.mjs')
const PLAYBOOK_MUTATIONS = [
  ['a lesson a bug escaped past waits for a second sighting again',
    'const escaped = ESCAPED_MARK.test(entry.body) ? THRESHOLD : 0', 'const escaped = 0'],
  ['an unknown bug type is accepted',
    "if (!ESCAPE_TYPES.includes(type)) fail(", "if (false) fail("],
  ['an unknown step is accepted',
    "if (!ESCAPE_STEPS.includes(missedBy)) fail(", "if (false) fail("],
  ['a lane name can leave the lessons folder',
    "if (!/^[a-z][a-z0-9-]{0,39}$/.test(lens)) fail(", "if (false) fail("],
  ['a dry run records the bug anyway',
    "if (!dryRun) fs.appendFileSync(ESCAPES,", "fs.appendFileSync(ESCAPES,"],
  ['a repeated lesson is staged twice instead of gaining a sighting',
    "const hit = entries.find((e) => similarity(e.title, lesson) >= SIMILAR)", "const hit = null"],
  ['recording into a missing playbook looks like a success',
    "if (has('--record-escape')) fail(`no playbook at", "if (false) fail(`no playbook at"],
  ['one damaged line in the bug record hides every other bug',
    "try { return JSON.parse(l) } catch { return null }", "return JSON.parse(l)"],
  ['a lesson seen once is proposed',
    "const proposed = scored.filter((e) => e.recurrence >= THRESHOLD)", "const proposed = scored"],
  ['promote runs with no person naming an entry',
    "  if (!only.size) fail(", "  if (false) fail("],
  ['promote moves every proposed entry, not only the named ones',
    "const approved = has('--promote') ? scored.filter(named) : []", "const approved = has('--promote') ? proposed : []"],
  ['a typo in one name still promotes the others',
    "  if (unknown.length) fail(", "  if (false) fail("],
]

const TARGETS = [
  { name: 'feature-loop', src: LOOP_SRC, suite: 'scripts/loop-scenarios.mjs', mutations: MUTATIONS },
  { name: 'playbook', src: PLAYBOOK_SRC, suite: 'scripts/playbook-scenarios.mjs', mutations: PLAYBOOK_MUTATIONS },
  { name: 'harness', src: HARNESS_SRC, suite: 'scripts/harness-scenarios.mjs', mutations: HARNESS_MUTATIONS },
  { name: 'feature-skill-config', src: path.join(ROOT, 'plugins/masterdevs/skills/feature/SKILL.md'),
    suite: 'scripts/harness-scenarios.mjs', mutations: CONFIG_STOP_MUTATIONS },
  { name: 'codex-loop-config', src: LOOP_DOC, suite: 'scripts/harness-scenarios.mjs', mutations: CONFIG_STOP_MUTATIONS },
  { name: 'patterns', src: PATTERNS_SRC, suite: 'scripts/harness-scenarios.mjs', mutations: PATTERNS_MUTATIONS },
  { name: 'fitness', src: FITNESS_SRC, suite: 'scripts/harness-scenarios.mjs', mutations: FITNESS_MUTATIONS },
  { name: 'decisions', src: DECISIONS_SRC, suite: 'scripts/harness-scenarios.mjs', mutations: DECISIONS_MUTATIONS },
  { name: 'decisions-page', src: DECISIONS_PAGE_SRC, suite: 'scripts/harness-scenarios.mjs', mutations: DECISIONS_PAGE_MUTATIONS },
  { name: 'page', src: PAGE_SRC, suite: 'scripts/harness-scenarios.mjs', mutations: PAGE_MUTATIONS },
  { name: 'structure', src: STRUCTURE_SRC, suite: 'scripts/structure-scenarios.mjs', mutations: STRUCTURE_MUTATIONS },
  { name: 'conformance', src: CONFORMANCE_SRC, suite: 'scripts/conformance-scenarios.mjs', mutations: CONFORMANCE_MUTATIONS },
  { name: 'maintenance', src: MAINTENANCE_SRC, suite: 'scripts/maintenance-scenarios.mjs', mutations: MAINTENANCE_MUTATIONS },
  { name: 'codex-state', src: STATE_SRC, suite: 'scripts/codex-state-scenarios.mjs', mutations: STATE_MUTATIONS },
  { name: 'codex-reviewer-roster', src: REVIEWER_ROSTER, suite: 'scripts/codex-state-scenarios.mjs', mutations: REVIEWER_ROSTER_MUTATIONS },
  { name: 'codex-architect-roster', src: ARCHITECT_ROSTER, suite: 'scripts/codex-state-scenarios.mjs', mutations: ARCHITECT_ROSTER_MUTATIONS },
  { name: 'codex-review-skill', src: REVIEW_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: REVIEW_SKILL_MUTATIONS },
  { name: 'codex-review-triggers', src: REVIEW_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: REVIEW_TRIGGER_MUTATIONS },
  { name: 'codex-review-fallback', src: REVIEW_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: REVIEW_FALLBACK_MUTATIONS },
  { name: 'codex-loop-triggers', src: LOOP_DOC, suite: 'scripts/codex-state-scenarios.mjs', mutations: LOOP_TRIGGER_MUTATIONS },
  { name: 'codex-plan-skill', src: PLAN_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: PLAN_SKILL_MUTATIONS },
  { name: 'codex-roster-skill', src: ROSTER_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: ROSTER_SKILL_MUTATIONS },
  { name: 'codex-loop-doc', src: LOOP_DOC, suite: 'scripts/codex-state-scenarios.mjs', mutations: LOOP_DOC_MUTATIONS },
  { name: 'codex-shared-catalog', src: SHARED_CATALOG, suite: 'scripts/codex-state-scenarios.mjs', mutations: SHARED_CATALOG_MUTATIONS },
  { name: 'codex-reviewer-agent', src: REVIEWER_AGENT, suite: 'scripts/codex-state-scenarios.mjs', mutations: REVIEWER_AGENT_MUTATIONS },
  { name: 'codex-seed-parity', src: null, suite: 'scripts/codex-state-scenarios.mjs', mutations: SEED_PARITY_MUTATIONS },
  { name: 'codex-gold-bootstrap', src: STATE_SRC, suite: 'scripts/codex-state-scenarios.mjs', mutations: GOLD_BOOTSTRAP_MUTATIONS },
  { name: 'codex-gold-skill', src: GOLD_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: GOLD_SKILL_MUTATIONS },
  { name: 'codex-architect-gold', src: ARCHITECT_SKILL, suite: 'scripts/codex-state-scenarios.mjs', mutations: ARCHITECT_GOLD_MUTATIONS },
  { name: 'codex-shared-gold-script', src: SHARED_GOLD_SCRIPT, suite: 'scripts/codex-state-scenarios.mjs', mutations: SHARED_GOLD_SCRIPT_MUTATIONS },
  { name: 'codex-portable-parity', src: null, suite: 'scripts/codex-state-scenarios.mjs', mutations: PORTABLE_PARITY_MUTATIONS },
  { name: 'codex-plugin-name', src: CODEX_MANIFEST, suite: 'scripts/codex-state-scenarios.mjs', mutations: PLUGIN_NAME_MUTATIONS },
  { name: 'codex-marketplace-name', src: CODEX_MARKETPLACE, suite: 'scripts/codex-state-scenarios.mjs', mutations: MARKETPLACE_NAME_MUTATIONS },
  { name: 'codex-install-docs', src: CODEX_README, suite: 'scripts/codex-state-scenarios.mjs', mutations: INSTALL_DOC_MUTATIONS },
]
// A target with no src only creates and removes files; it never edits one.
for (const target of TARGETS) {
  if (target.src) continue
  for (const [name, from] of target.mutations) {
    if (!from || typeof from !== 'object') {
      throw new Error(`target "${target.name}" has no src, so mutation "${name}" must add a file or directory`)
    }
  }
}
const originals = new Map(TARGETS.filter((t) => t.src).map((t) => [t.src, fs.readFileSync(t.src, 'utf8')]))
// Files a mutation created. Some invariants are about a file that must NOT exist, which find/replace
// inside one file cannot express.
const added = new Set()
// Directories created to hold them. An empty directory left in playbook-seeds is invisible to git
// and to the parity walk, but copyMissing still ships it to every user as a phantom lane — so the
// harness has to put these back too, deepest first.
const addedDirs = new Set()
const restoreAll = () => {
  for (const [file, text] of originals) fs.writeFileSync(file, text)
  for (const file of added) {
    try { fs.unlinkSync(file) }
    catch (error) {
      if (error.code === 'ENOENT') continue
      console.error(`could not remove ${file}: ${error.message} — remove it before running again`)
      process.exitCode = 1
    }
  }
  for (const dir of [...addedDirs].sort((a, b) => b.length - a.length)) {
    // Never silently: a directory left under playbook-seeds is invisible to git and poisons the
    // next run's parity check, which is what made a red suite score 100% in the first place.
    try { fs.rmdirSync(dir); addedDirs.delete(dir) }
    catch (error) {
      console.error(`could not remove ${dir}: ${error.message} — remove it before running again`)
      process.exitCode = 1
    }
  }
  added.clear()
}

process.on('exit', restoreAll)   // restore even if this crashes
// 'exit' does not fire on a signal, and these mutations edit files that ship to users. Note that
// the loop below is fully synchronous — execSync blocks the event loop — so these handlers only run
// once it finishes. Ctrl-C therefore looks ignored for the length of a full run; it is not, and the
// tree is restored either way, but a kill -9 in the middle does leave a mutated file behind.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { restoreAll(); process.exit(1) })
}

// Every mutation is judged by "the suite went red", so a suite that is ALREADY red scores a perfect
// report for entirely the wrong reason. That is not hypothetical: an untracked empty directory under
// playbook-seeds fails the parity check, and git shows untracked directories as neither a change nor
// something `git clean -f` removes — so the tree can look clean and score 76/76 while proving nothing.
// This harness exists because a green suite can be worthless; the same has to hold for its own score.
const requireGreen = (when) => {
  for (const suite of new Set(TARGETS.map((target) => target.suite))) {
    try { execSync(`node "${suite}"`, { cwd: ROOT, stdio: 'pipe' }) }
    catch (error) {
      console.error(`\n${suite} fails on an unmutated tree ${when}, so every mutation against it`)
      console.error('would report `caught` for the wrong reason. Either the code has a real regression')
      console.error('— its output is below — or the tree holds a stray untracked directory, which git')
      console.error('reports as neither a change nor something `git clean -f` removes.\n')
      process.stderr.write(error.stdout?.toString() ?? '')
      process.stderr.write(error.stderr?.toString() ?? '')
      process.exit(1)
    }
  }
}
requireGreen('before any mutation')

let caught = 0
let stale = 0
let staleAdds = 0
let total = 0
for (const target of TARGETS) {
  const orig = originals.get(target.src)
  console.log(`\n${target.name} — ${target.mutations.length} mutation(s) against ${target.suite}`)
  for (const [name, from, to] of target.mutations) {
    total++
    if (from && typeof from === 'object' && typeof from.addDir === 'string') {
      const dir = path.join(ROOT, from.addDir)
      if (fs.existsSync(dir)) {
        console.log(`  STALE   ${name}  — ${from.addDir} already exists, so adding it proves nothing`)
        staleAdds++
        stale++
        continue
      }
      for (let at = dir; !fs.existsSync(at); at = path.dirname(at)) addedDirs.add(at)
      fs.mkdirSync(dir, { recursive: true })
    } else if (from && typeof from === 'object') {
      if (typeof from.add !== 'string' || typeof from.contents !== 'string') {
        throw new Error(`mutation "${name}" must give an add path with a contents string, or an addDir`)
      }
      const file = path.join(ROOT, from.add)
      if (fs.existsSync(file)) {
        console.log(`  STALE   ${name}  — ${from.add} already exists, so adding it proves nothing`)
        staleAdds++
        stale++
        continue
      }
      for (let dir = path.dirname(file); !fs.existsSync(dir); dir = path.dirname(dir)) addedDirs.add(dir)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, from.contents)
      added.add(file)
    } else if (!orig.includes(from)) {
      console.log(`  STALE   ${name}  — mutation site no longer exists in the source`)
      stale++
      continue
    } else {
      // replaceAll, not replace. A skill file states the same command in a table and again in the
      // step that runs it, and breaking only the first occurrence leaves the assertion matching the
      // survivor — the mutation reports MISSED while the behavior it names is still documented
      // somewhere in the file. Four gold-lane mutations landed exactly there. A mutation names a
      // behavior, so it has to remove every statement of it.
      fs.writeFileSync(target.src, orig.replaceAll(from, to))
    }
    let suitePassed
    try { execSync(`node "${target.suite}"`, { cwd: ROOT, stdio: 'pipe' }); suitePassed = true }
    catch { suitePassed = false }
    console.log(suitePassed ? `  MISSED  ${name}` : `  caught  ${name}`)
    if (!suitePassed) caught++
    restoreAll()
    // A failed restore poisons every later mutation, so stop rather than print more verdicts.
    if (process.exitCode) {
      console.error('stopping: the tree could not be restored, so no further result would mean anything')
      process.exit(1)
    }
  }
}

restoreAll()
requireGreen('after the run restored it')

console.log(`\n${caught}/${total} mutations caught`)
if (staleAdds) {
  console.log(`${staleAdds} mutation(s) STALE — a file that must not exist is already there; remove it`)
}
if (stale > staleAdds) {
  console.log(`${stale - staleAdds} mutation(s) STALE — the code moved; update the find/replace pair`)
}
if (caught !== total || stale) {
  console.log('\nA MISSED mutation means the scenario covering it asserts a side effect, not the mechanism.')
  process.exitCode = 1
}
