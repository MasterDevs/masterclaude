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
  ['after a silent Verify, the next round still assumes the code verified clean',
    'const fullVerify = firstBuild() || verifyGap',
    'const fullVerify = firstBuild()'],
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
  ["send the review part back with the plan to be corrected",
    "`Previous plan:\\n${JSON.stringify(buildPart(plan), null, 2)}\\n\\n` +\n      `Return ONLY",
    "`Previous plan:\\n${JSON.stringify(plan, null, 2)}\\n\\n` +\n      `Return ONLY"],
  ["a correction is not held to the contract",
    "what the plan does. The whole plan is then written again.\\n\\n` + designBlock() + CLAIMS_RULE,",
    "what the plan does. The whole plan is then written again.\\n\\n` + CLAIMS_RULE,"],
  ["the design contract need not say what was read",
    "'growth', 'patterns', 'review', 'research'],\n  properties: {",
    "'growth', 'patterns', 'review'],\n  properties: {"],
  ["the contract prompt does not ask for the research notes",
    " Fill \\`research\\` as that section defines it: the plan ` +\n      `starts from it.",
    " ` +\n      `"],
  ["the plan is not told to start from the research notes",
    " Its \\`research\\` lists what was already read to decide ` +\n  `the contract, each fact with where it is: start from it, and read or search again only for what it ` +\n  `does not cover.",
    " ` +\n  ` ` +\n  `"],
  ["a plan that follows an agreed design writes the overview again",
    "const planReviewRule = () => !hasDesign() ? REVIEW_RULE :",
    "const planReviewRule = () => true ? REVIEW_RULE :"],
  ["a plan with no design leaves the overview out",
    "const planReviewRule = () => !hasDesign() ? REVIEW_RULE :",
    "const planReviewRule = () => false ? REVIEW_RULE :"],
  ['swallow the claim verdicts instead of showing them at the gate',
    '    claimChecks,\n', '    claimChecks: null,\n'],
  ['ignore the user-named verification data',
    'The user named it: "${intent.verifyOn}". Honor that.', 'Pick any data you like.'],
  ['LOOSEN schema: the plan no longer has to state its claims',
    "required: ['summary', 'steps', 'lenses', 'claims', 'batches', 'review'],", "required: ['summary', 'steps', 'lenses', 'batches', 'review'],"],
  ['LOOSEN schema: a claim needs no check to settle it',
    "required: ['claim', 'check', 'ifWrong'],", "required: ['claim'],"],
  ['LOOSEN schema: verification need not say what data proves it',
    "required: ['approach', 'dataSource', 'liveCheck', 'needs', 'riskySteps'],", "required: ['approach', 'liveCheck', 'needs', 'riskySteps'],"],
  // ── The plan is written once and read from its file ──
  ['ask the Architect to write the plan to a file as well (planning time follows output)',
    'planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: \'plan\',',
    'REVIEW_RULE + `\\nAlso write a human-readable plan to ${planFilePath}.` + PLAN_SIZE_RULE,\n    { label: \'plan\','],
  ['inline a manifest as if it were the whole plan (agents get an empty plan)',
    "const planInline = plan.steps.every((s) => typeof s.intent === 'string')", 'const planInline = true'],
  ['stop sending build agents to the plan file',
    '`${planFilePath}. Read that exact file before you start, and work from it.`)', '``)'],
  ['accept a manifest with nowhere to read the plan from',
    'if (!planInline && !planFilePath) {', 'if (false) {'],
  ['let the loader copy the whole plan back out through a model',
    'properties: { research: RESEARCH_SCHEMA, plan: PLAN_MANIFEST_SCHEMA } } }',
    'properties: { research: RESEARCH_SCHEMA, plan: PLAN_SCHEMA } } }'],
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
    'if (polish.length && !conflicts.length && !impossibleCriteria.length && !environmentIssues.length) {',
    'if (polish.length && !conflicts.length && !impossibleCriteria.length) {'],
  ['stop telling Verify to rule out the environment',
    '    ENVIRONMENT_RULE +\n', ''],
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
    'SO_WHAT_RULE + readOnlyRule', 'readOnlyRule'],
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
  // ── the design contract ──
  ['skip the design contract step',
    'if (surfaces.length && designPath) {', 'if (false) {'],
  ['write a contract with nowhere to keep it',
    'if (surfaces.length && designPath) {', 'if (surfaces.length) {'],
  ['do not stop for design approval',
    "outcome: 'awaiting-design-approval',", "outcome: 'awaiting-plan-approval',"],
  ['write the contract on a weaker model',
    "{ label: designLabel, phase: 'Plan', schema: DESIGN_SCHEMA, agentType: 'masterdevs:architect', model: 'fable' }",
    "{ label: designLabel, phase: 'Plan', schema: DESIGN_SCHEMA, agentType: 'masterdevs:architect', model: 'sonnet' }"],
  ['make the contract-surface answer optional',
    "required: ['requirements', 'successCriteria', 'verifyMethod', 'openQuestions', 'contractSurfaces'],",
    "required: ['requirements', 'successCriteria', 'verifyMethod', 'openQuestions'],"],
  ['let a contract leave out failure cases, quality, growth and patterns',
    "required: ['summary', 'sections', 'failureModes', 'quality', 'growth', 'patterns', 'review', 'research'],",
    "required: ['summary', 'sections', 'review'],"],
  ['let a contract surface leave out its before and after',
    "required: ['kind', 'name', 'change', 'before', 'after'],", "required: ['kind', 'name', 'change'],"],
  ['stop research from naming a changed workflow',
    "const CONTRACT_SURFACES = ['data-model', 'api', 'payload', 'query', 'algorithm', 'workflow', 'flow', 'dependency', 'ui']",
    "const CONTRACT_SURFACES = ['data-model', 'api', 'payload', 'query', 'algorithm', 'flow', 'dependency', 'ui']"],
  ['stop telling research what a workflow surface is',
    '`query (a query whose result shape or cost changes), algorithm, workflow (the structure of a workflow ` +',
    '`query (a query whose result shape or cost changes), algorithm, workflow (a workflow ` +'],
  ['drop the workflow section from the contract',
    "enum: ['data-model', 'api', 'payload', 'query', 'algorithm', 'workflow', 'flow',", "enum: ['data-model', 'api', 'payload', 'query', 'algorithm', 'flow',"],
  ['drop the running-executions answer from a workflow section',
    "inFlight: { type: 'string' },", "inFlightNote: { type: 'string' },"],
  ['stop telling the Architect which surfaces research found',
    '`Research found that this feature creates or changes: ${surfaces.join(\', \')}. State one section per ` +', '`State one section per ` +'],
  ['stop asking the contract for deviations only',
    'ONLY departures ` +', 'the rules ` +'],
  ['treat every run with a folder as having a contract',
    'const hasDesign = () => !!(designPath && research && (research.contractSurfaces || []).length)',
    'const hasDesign = () => !!(designPath && research)'],
  ['research the feature again after design approval',
    " if (startFrom === 'plan' || startFrom === 'design') {", ' if (false) {'],
  ['read the approved requirements only under the new name (a session from before the rename plans blind)',
    'research: input.approved.research || input.approved.refine }', 'research: input.approved.research }'],
  ['ignore the requirements the skill passed after design approval',
    'research = (approved && approved.research) || null', 'research = null'],
  ['plan blind when the requirements cannot be read back',
    "if (!loadedReq) { noAnswer('load-requirements'); return stopNoAnswer('load-requirements') }",
    "if (!loadedReq) { noAnswer('load-requirements') }"],
  ['lose the assumptions across the design stop',
    "  assumptions = (research.openQuestions || []).filter((q) => !q.blocksPlan)\n  if (startFrom === 'design') {", "  if (startFrom === 'design') {"],
  ['stop planning against the approved contract',
    "    assumptionsBlock() +\n    designBlock() +\n    commentsBlock(planFilePath, 'plan') +",
    "    assumptionsBlock() +\n    commentsBlock(planFilePath, 'plan') +"],
  // ── review comments on the contract and the plan ──
  ['drop the user\'s comments on the design contract',
    "      commentsBlock(designPath, 'contract') +\n", ''],
  ['drop the user\'s comments on the plan',
    "    commentsBlock(planFilePath, 'plan') +\n", ''],
  ['label a revised contract as a first one (the newest contract is no longer the one kept)',
    "const designLabel = startFrom === 'design' ? 'design:revised' : 'design'", "const designLabel = 'design'"],
  ['write a plan when the user asked for a revised contract',
    "    throw new Error(`feature-loop: startFrom: 'design' needs a run folder and requirements that name a contract surface`)\n", ''],
  ['let the author drop a review comment silently',
    'reason — never drop one silently.', 'reason.'],
  ['revise from memory instead of the reviewed file',
    '`The user has REVIEWED an earlier version of this ${noun} — the JSON file ${file}. Read it first. These `',
    '`The user has REVIEWED an earlier version of this ${noun}. These `'],
  ['let a revised plan forget the contract',
    'in line with it.\\n\\n` + designBlock() + CLAIMS_RULE', 'in line with it.\\n\\n` + CLAIMS_RULE'],
  ['skip the contract check',
    '  if (hasDesign()) {\n    const contract = await agent(', '  if (false) {\n    const contract = await agent('],
  ['hide contract differences from the gate',
    '    contractDifferences,\n    designPath: hasDesign() ? designPath : null,',
    '    contractDifferences: [],\n    designPath: hasDesign() ? designPath : null,'],
  ['stop pointing the gate at the contract',
    '    designPath: hasDesign() ? designPath : null,\n    // How the Architect', '    designPath: null,\n    // How the Architect'],
  ['count a contract check that never answered as clean',
    "if (!contract) noAnswer('check-contract')", "if (false) noAnswer('check-contract')"],
  ['check the contract against a plan summary instead of the plan',
    '`Plan:\\n${JSON.stringify(buildPart(plan), null, 2)}\\n\\n` + SO_WHAT_RULE + CONTEXT_DISCIPLINE,\n      { label: \'check-contract\'',
    '`Plan:\\n${plan.summary}\\n\\n` + SO_WHAT_RULE + CONTEXT_DISCIPLINE,\n      { label: \'check-contract\''],
  ['stop writing the contract in the persist fallback',
    '    if (input.persist) {\n      const kept = await agent(', '    if (false) {\n      const kept = await agent('],
  // ── the plan document: test plan and batches ──
  ['drop the plan shape rules from the plan prompt',
    "CLAIMS_RULE + `\\n\\n` + PLAN_SHAPE_RULE + `\\n\\n` + planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan'",
    "CLAIMS_RULE + `\\n\\n` + planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan'"],
  ['drop the plan shape rules from a revision',
    'designBlock() + CLAIMS_RULE + `\\n\\n` + PLAN_SHAPE_RULE + `\\n\\n` + planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,',
    'designBlock() + CLAIMS_RULE + `\\n\\n` + planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,'],
  ['make the batch proposal optional',
    "required: ['summary', 'steps', 'lenses', 'claims', 'batches', 'review'],", "required: ['summary', 'steps', 'lenses', 'claims', 'review'],"],
  // ── written for review ──
  ['make the review part of the plan optional',
    "required: ['summary', 'steps', 'lenses', 'claims', 'batches', 'review'],", "required: ['summary', 'steps', 'lenses', 'claims', 'batches'],"],
  ['make the review part of the design contract optional',
    "required: ['summary', 'sections', 'failureModes', 'quality', 'growth', 'patterns', 'review', 'research'],", "required: ['summary', 'sections', 'failureModes', 'quality', 'growth', 'patterns', 'research'],"],
  ['let a review part have no diagram',
    "required: ['title', 'today', 'outcome', 'howItWorks', 'diagram', 'decisions', 'responses'],", "required: ['title', 'today', 'outcome', 'howItWorks', 'decisions', 'responses'],"],
  ['let a decision give no example',
    "required: ['kind', 'question', 'why', 'example', 'choices', 'recommendation'],", "required: ['kind', 'question', 'why', 'choices', 'recommendation'],"],
  ['let a choice not say what follows from it',
    "required: ['label', 'consequence', 'recommended'],", "required: ['label', 'recommended'],"],
  ['let an arrow in a diagram have no label',
    "type: 'object', additionalProperties: false, required: ['from', 'to', 'label'],", "type: 'object', additionalProperties: false, required: ['from', 'to'],"],
  ['let an answer to a comment not say where it changed the document',
    "required: ['to', 'disposition', 'changed', 'where', 'open'],", "required: ['to', 'disposition', 'changed', 'open'],"],
  ['let a batch not say what works when it is complete',
    "required: ['title', 'steps', 'why', 'works'],", "required: ['title', 'steps', 'why'],"],
  ['drop the review rule from the contract prompt',
    "starts from it.\\n\\n` + REVIEW_RULE + `\\n\\n${playbookNote}`,", "starts from it.\\n\\n${playbookNote}`,"],
  ['drop the review rule from the plan prompt',
    "PLAN_SHAPE_RULE + `\\n\\n` + planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan'", "PLAN_SHAPE_RULE + `\\n\\n` + PLAN_SIZE_RULE,\n    { label: 'plan'"],
  ['drop the review rule from a revision',
    'PLAN_SHAPE_RULE + `\\n\\n` + planReviewRule() + `\\n\\n` + PLAN_SIZE_RULE,\n      { label: \'plan:revised\'', 'PLAN_SHAPE_RULE + `\\n\\n` + PLAN_SIZE_RULE,\n      { label: \'plan:revised\''],
  ['count the review part toward the plan size',
    'const planChars = JSON.stringify(buildPart(plan)).length', 'const planChars = JSON.stringify(plan).length'],
  ['hand the review part to the contract check',
    'JSON.stringify(buildPart(plan), null, 2)}\\n\\n` + SO_WHAT_RULE', 'JSON.stringify(plan, null, 2)}\\n\\n` + SO_WHAT_RULE'],
  ['stop asking the Architect to answer each comment',
    "`Answer each one in \\`review.responses\\`, keep each saved decision with its \\`answer\\`, and mark an ` +", "`Keep the rest, and mark an ` +"],
  ['make a step\'s test plan optional',
    "required: ['title', 'intent', 'files', 'acceptance', 'reuse', 'tests'],", "required: ['title', 'intent', 'files', 'acceptance', 'reuse'],"],
  ['let a planned test give no reason',
    "type: 'object', additionalProperties: false, required: ['name', 'protects'],", "type: 'object', additionalProperties: false, required: ['name'],"],
  ['hide the proposed split from the gate',
    '    batches: plan.batches || [],', '    batches: [],'],
  // ── batches ──
  ['hand every step to every batch',
    'const inBatch = (i) => !batch || batch.steps.includes(i + 1)', 'const inBatch = (i) => true'],
  ['accept a batch that names a step the plan does not have',
    '  if (bad.length) {\n    throw new Error(`feature-loop: args.batch names', '  if (false) {\n    throw new Error(`feature-loop: args.batch names'],
  ['stop telling the engineer where the batch ends',
    ").filter(Boolean).join('\\n') + batchRule + (planInline", ").filter(Boolean).join('\\n') + (planInline"],
  ['show progress against the whole plan during a batch',
    "progressRule(`implement:${iteration}`, 'step', batchSteps.map((st) => st.title))",
    "progressRule(`implement:${iteration}`, 'step', plan.steps.map((st) => st.title))"],
  ['demand a live check from every batch',
    "const liveRequired = liveMode(research) === 'required' && lastBatch", "const liveRequired = liveMode(research) === 'required'"],
  ['never demand a live check from a batched build',
    'const lastBatch = !batch || batch.index >= batch.count', 'const lastBatch = !batch'],
  ['let the last batch defer criteria',
    'const lastBatch = !batch || batch.index >= batch.count', 'const lastBatch = !batch || batch.index > batch.count'],
  ['lose the criteria a batch deferred',
    'if (verify) { lastResults = verify.results || []; notYet = verify.notYet || [] }',
    'if (verify) { lastResults = verify.results || []; notYet = [] }'],
  ['drop the batch from the result',
    '  batch: batch ? { index: batch.index, count: batch.count, title: batch.title || \'\' } : null,\n  rework,',
    '  batch: null,\n  rework,'],
  // ── review comments ──
  ['build the plan again when the user asked for a rework',
    'const firstBuild = () => iteration === 1 && !rework', 'const firstBuild = () => iteration === 1'],
  ['drop the user\'s review comments',
    'let revisions = rework ? input.revisions : []', 'let revisions = []'],
  ['stop telling the engineer the revisions are the user\'s words',
    '(rework && iteration === 1 ? `', '(false ? `'],
  ['drop comments forwarded to a later batch',
    'designBlock() + planBlock + forwardBlock', 'designBlock() + planBlock'],
  ['report a forwarded comment as a rework',
    'const rework = Array.isArray(input.revisions) && input.revisions.length > 0',
    'const rework = (Array.isArray(input.revisions) && input.revisions.length > 0) || (Array.isArray(input.forward) && input.forward.length > 0)'],
  // ── the change record ──
  ['stop asking the build engineer for a change record',
    'const implFull = implPrompt + CHANGE_RECORD_RULE + TEST_SCOPE_RULE', 'const implFull = implPrompt + TEST_SCOPE_RULE'],
  ['stop asking the fix engineer for a change record',
    'notesBlock() + CHANGE_RECORD_RULE + TEST_SCOPE_RULE + CHANNELS +\n      progressRule(', 'notesBlock() + TEST_SCOPE_RULE + CHANNELS +\n      progressRule('],
  ['stop asking the polish engineer for a change record',
    'notesBlock() + CHANGE_RECORD_RULE + TEST_SCOPE_RULE + CHANNELS,\n    { label: \'polish\'', 'notesBlock() + TEST_SCOPE_RULE + CHANNELS,\n    { label: \'polish\''],
  ['make the change record optional',
    "required: ['status', 'changedFiles', 'notes', 'changes', 'tests'],", "required: ['status', 'changedFiles', 'notes'],"],
  ['let a change give no reason and hide its deviation',
    "required: ['purpose', 'why', 'step', 'files', 'deviation'],", "required: ['purpose', 'step', 'files'],"],
  ['let a test give no reason and no estimate of its worth',
    "required: ['file', 'name', 'protects', 'value', 'valueWhy'],", "required: ['file', 'name'],"],
  ['stop collecting the change record',
    '  changeLog.push(...(r.changes || []))', '  void r.changes'],
  ['list a test once per report instead of once',
    'if (at >= 0) testLog[at] = t; else testLog.push(t)', 'testLog.push(t)'],
  ['keep the oldest estimate of a test',
    'if (at >= 0) testLog[at] = t; else testLog.push(t)', 'if (at < 0) testLog.push(t)'],
  ['leave verification fixes out of the change record',
    'const fix = record(collect(await agent(', 'const fix = (collect(await agent('],
  ['leave polish out of the change record',
    'const pol = record(collect(await agent(', 'const pol = (collect(await agent('],
  ['lose the change record on a dead end',
    'changes: changeLog, tests: testLog,   // what landed', 'changes: [], tests: [],   // what landed'],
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
  ['measure the whole branch instead of this work',
    "(base ? ` --base ${base}` : ``) +\n        (hygienePath", "(``) +\n        (hygienePath"],
  ['allow the tool run to weaken a test',
    '`report (\\`remaining\\`). Clear a remaining finding only when the fix cannot change behavior. NEVER ` +\n        `weaken, skip or delete a test to make a tool pass, and never restyle code no tool complained ` +\n        `about.',
    '`report (\\`remaining\\`). ` +\n        `` +\n        `'],
  ['stop pointing the reviewer at the measured functions',
    '(hygienePath ? `For the design and readability lens only:', '(false ? `For the design and readability lens only:'],
  ['let the sample narrow every review lens',
    '`the rest. Security, performance and correctness still cover the whole change.\\n` : ``) +', '`the rest.\\n` : ``) +'],
  ['share one tool report between batches',
    '? `${runDir}/hygiene${batch ? `-b${batch.index}` : ``}.json` : null', '? `${runDir}/hygiene.json` : null'],
  ['lose the tool results',
    '    if (refactor.hygiene) hygiene = {', '    if (false) hygiene = {'],
  ['make the tool report optional',
    "required: ['changedFiles', 'applied', 'notes', 'hygiene'],", "required: ['changedFiles', 'applied', 'notes'],"],
  ['stop telling the reviewer where the work started',
    'const baseNote = base ? `', 'const baseNote = false ? `'],
  ['stop echoing where the work started',
    '  commit,                     // {sha, message, problem} when a commit was requested and the work is clean\n  base,',
    '  commit,                     // {sha, message, problem} when a commit was requested and the work is clean\n  base: null,'],
  // ── the contract follows the work ──
  ['build without the approved contract',
    'designBlock() + planBlock + forwardBlock', 'planBlock + forwardBlock'],
  ['review without the approved contract',
    '(hasDesign() ? `The user approved a design contract for this feature:', '(false ? `The user approved a design contract for this feature:'],
  ['measure growth again after every fix',
    '(hasDesign() && attempt === 0 && fullVerify ?', '(hasDesign() ?'],
  ['never measure growth',
    '(hasDesign() && attempt === 0 && fullVerify ?', '(false ?'],
  ['lose the growth measurements',
    'if (verify && (verify.growth || []).length) growthChecks = verify.growth', 'void 0'],
  // ── committing ──
  ['commit work that still needs the user',
    'if (input.commit && clean) {', 'if (input.commit) {'],
  ['commit without being asked',
    'if (input.commit && clean) {', 'if (clean) {'],
  ['allow the commit to amend, push or skip hooks',
    '`Do NOT amend, rebase, push, or skip hooks. If', '`If'],
  ['let the commit stage anything it finds',
    '`Stage exactly the files this work changed — check \\`git status\\` against this list, and stage ` +\n    `nothing else:', '`Stage the files:` +\n    `'],
  ['count a commit that never answered as done',
    "  if (!commit) noAnswer('commit')", "  if (false) noAnswer('commit')"],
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
  ['a lesson seen once is promoted',
    "const eligible = scored.filter((e) => e.recurrence >= THRESHOLD)", "const eligible = scored"],
]

const TARGETS = [
  { name: 'feature-loop', src: LOOP_SRC, suite: 'scripts/loop-scenarios.mjs', mutations: MUTATIONS },
  { name: 'playbook', src: PLAYBOOK_SRC, suite: 'scripts/playbook-scenarios.mjs', mutations: PLAYBOOK_MUTATIONS },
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
