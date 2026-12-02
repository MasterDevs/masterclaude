#!/usr/bin/env node
// Control-flow regression test for the feature loop.
//
// Runs the real workflow script against a stubbed agent layer, so every branch is exercised in
// milliseconds for free — no models, no tokens, no repo. This catches the class of bug that is
// otherwise invisible until a two-hour run ends in the wrong state: a loop that won't terminate, an
// escalation that halts when it shouldn't, a result field that silently stops being populated.
//
//   node scripts/loop-scenarios.mjs          # run all, exit 1 on any failure
//   node scripts/loop-scenarios.mjs -v       # also print the agent sequence per scenario
//
// It does NOT test agent judgment (does the reviewer find real bugs, does the interview ask good
// questions). That needs real models — see evals/README.md.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'plugins/masterdevs/workflows/feature-loop.js')
const VERBOSE = process.argv.includes('-v')
// Agent definitions are the other half of the prompt contract: anything a prompt stops repeating must
// still be stated somewhere the agent actually loads. Read them so scenarios can assert that.
const ENGINEER_MD = fs.readFileSync(path.join(ROOT, 'plugins/masterdevs/agents/engineer.md'), 'utf8')
const ARCHITECT_MD = fs.readFileSync(path.join(ROOT, 'plugins/masterdevs/agents/architect.md'), 'utf8')

const src = fs.readFileSync(SCRIPT, 'utf8').replace('export const meta', 'const meta', 1)
const wf = new Function('args', 'agent', 'parallel', 'log', 'phase', 'budget',
  `return (async () => {\n${src}\n})()`)

// ── stub agent results ──────────────────────────────────────────────────────
const RESEARCH = {
  requirements: 'r', openQuestions: [],
  successCriteria: [{ name: 'c1', kind: 'happy', check: 'x' }],
  verifyMethod: { approach: 'a', dataSource: 'the seeded test fixture', liveCheck: 'required', needs: [], riskySteps: [] },
}
const PLAN = {
  summary: 's', lenses: ['correctness'],
  claims: [{ claim: 'only two call sites read the stamp', check: 'grep -c stamp', ifWrong: 'step 2 misses one' }],
  steps: [{ title: 't', intent: 'i', files: ['f.py'], guidance: ['g'],
    reuse: ['extend helpers.py::normalize rather than writing a second one'], acceptance: ['a'],
    tests: [{ name: 'rejects an empty basket', protects: 'c1' }] }],
}
// The Architect's answer to a refuted claim when the correction is not local: write the whole plan again.
const REWRITE = { rewrite: true, steps: [], claims: [] }
// A plan with three steps.
const step = (title, file) => ({ title, intent: 'i', files: [file], guidance: ['g'], reuse: ['nothing fits'],
  acceptance: ['a'], tests: [] })
const PLAN3 = { ...PLAN,
  steps: [step('add the totals table', 'schema.sql'), step('write the totals job', 'job.py'), step('show totals on the page', 'page.tsx')] }
const APPROVED = { research: RESEARCH, plan: PLAN }
// A refuted claim that one step used. The Architect corrects that step and names the claim it now rests on.
const CLAIM_QUEUE = { claim: 'the job runs on the nightly queue', check: 'grep -n queue job.py', ifWrong: 'step 2 runs on the wrong queue' }
const PLAN3C = { ...PLAN3, claims: [PLAN.claims[0], CLAIM_QUEUE] }
const FIXED_STEP = step('update all five readers of the stamp', 'job.py')
const NEW_CLAIM = { claim: 'five call sites read the stamp', check: 'grep -c stamp', ifWrong: 'step 2 misses one' }
const correction = (extra = {}) => ({ rewrite: false, steps: [{ number: 2, step: FIXED_STEP }], claims: [NEW_CLAIM], ...extra })
const claimsMixed = { results: [{ claim: PLAN.claims[0].claim, verdict: 'refuted', evidence: 'there are five' }, { claim: CLAIM_QUEUE.claim, verdict: 'verified', evidence: 'job.py:4' }] }
const claimsNewOk = { results: [{ claim: NEW_CLAIM.claim, verdict: 'verified', evidence: '5 matches' }] }
// What the skill passes on the second call: the plan's summary and each step's title and files.
const MANIFEST = { summary: 's', steps: [{ title: 't', files: ['f.py'] }] }
const ASSUMED = { question: 'Which of the two rounding helpers is canonical?', recommended: 'the older one',
  why: 'it has the tests', blocksPlan: false }
const NEEDS = [
  { what: 'the local app', kind: 'service', status: 'ready', how: 'already running on the dev port' },
  { what: 'three sample orders', kind: 'data', status: 'prepare', how: 'insert three labeled throwaway orders' },
  { what: 'a billing sandbox key', kind: 'account', status: 'prepare', how: 'request one from the sandbox console' },
  { what: 'production read replica', kind: 'permission', status: 'missing', how: 'needs read access granted by an admin' },
]
const claimsOk = { results: [{ claim: 'only two call sites read the stamp', verdict: 'verified', evidence: '2 matches' }] }
const critOk = { issues: [] }
const critIssue = (kind) => ({ issues: [{ kind, criteria: ['c1', 'c13'], problem: 'p', evidence: 'e',
  soWhat: 'the run would spend hours proving correct code wrong' }] })
// Verify distinguishes "an engineer can fix this" from "the target itself is wrong".
const vimpossible = { passed: false, ranLive: true, results: [], failures: [], needsApprovalFor: [],
  impossible: [{ criterion: 'c1', why: 'the stated total is the pre-fix value' }] }
const claimsBad = { results: [{ claim: 'only two call sites read the stamp', verdict: 'refuted', evidence: 'there are five' }] }

const impl = { status: 'done', changedFiles: ['f.py'], notes: 'n', punted: [{ item: 'smell', reason: 'out of scope' }] }
const refac = { changedFiles: ['f.py'], applied: [], notes: 'n', punted: [{ item: 'dead helper', reason: 'elsewhere' }],
  hygiene: { ran: [], fixed: [], remaining: [] } }
const vpass = { passed: true, ranLive: true, results: [], failures: [], needsApprovalFor: [] }
const vfail = { passed: false, ranLive: true, results: [], failures: ['boom'], needsApprovalFor: [] }
const find = (sev) => ({ findings: sev.map((s, i) => ({ severity: s, lens: 'correctness', file: 'f.py', line: i + 1, summary: s, fix: 'x', soWhat: 'users see a stale total until the next refresh' })) })
const venv = { passed: false, ranLive: false, results: [], failures: [], needsApprovalFor: [],
  environment: [{ problem: 'the test database is unreachable', evidence: 'connection refused on the local port' }] }
const iter = (o) => ({ decision: 'stop', mustFix: [], polish: [], conflicts: [], deferred: [], ...o })

const LOOP_ARGS = { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'implement', approved: APPROVED, userReviewers: [] }

// ── schema validation ───────────────────────────────────────────────────────
// Stubs are fiction, and fiction drifts. Every stub return is checked against the REAL schema the
// workflow declares for that agent call, so two different bugs surface: a stub that stops resembling
// what an agent returns, and a schema that gets broken in feature-loop.js. Without this, a required
// field can be deleted from the schema and every scenario still passes.
function validate(value, schema, p) {
  const errs = []
  const walk = (v, s, at) => {
    if (!s || typeof s !== 'object') return
    if (s.type === 'object') {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return errs.push(`${at}: expected object`)
      for (const r of s.required || []) if (!(r in v)) errs.push(`${at}.${r}: missing required field`)
      if (s.additionalProperties === false) {
        for (const k of Object.keys(v)) if (!(s.properties || {})[k]) errs.push(`${at}.${k}: not allowed by schema`)
      }
      for (const [k, sub] of Object.entries(s.properties || {})) if (k in v) walk(v[k], sub, `${at}.${k}`)
    } else if (s.type === 'array') {
      if (!Array.isArray(v)) return errs.push(`${at}: expected array`)
      v.forEach((item, i) => walk(item, s.items, `${at}[${i}]`))
    } else if (s.type === 'string') {
      if (typeof v !== 'string') errs.push(`${at}: expected string`)
      else if (s.enum && !s.enum.includes(v)) errs.push(`${at}: "${v}" not one of ${s.enum.join('|')}`)
    } else if (s.type === 'integer') {
      if (!Number.isInteger(v)) errs.push(`${at}: expected integer`)
    } else if (s.type === 'boolean') {
      if (typeof v !== 'boolean') errs.push(`${at}: expected boolean`)
    }
  }
  walk(value, schema, p)
  return errs
}

async function drive(args, responder) {
  const calls = []
  const schemaErrors = []
  const schemas = {}
  const prompts = {}          // every prompt by label, for scenarios asserting on more than one
  const agentTypes = {}       // which agent definition each call loads — that file carries standards
  const models = {}           // which model each call asked for
  const agent = async (prompt, opts) => {
    calls.push(opts.label)
    schemas[opts.label] = opts.schema
    prompts[opts.label] = prompt
    agentTypes[opts.label] = opts.agentType
    models[opts.label] = opts.model
    const out = await responder(opts.label, prompt)
    // null is a legal agent result (the workflow handles it); anything else must match the contract.
    if (out != null && opts.schema) schemaErrors.push(...validate(out, opts.schema, opts.label))
    return out
  }
  const parallel = async (thunks) =>
    Promise.all(thunks.map(async (t) => { try { return await t() } catch { return null } }))
  const result = await wf(args, agent, parallel, () => {}, () => {}, undefined)
  return { calls, result, schemaErrors, schemas, prompts, agentTypes, models }
}

const rounds = (calls) => calls.filter((c) => /^implement:\d+$/.test(c)).length

// ── scenarios ───────────────────────────────────────────────────────────────
// Each asserts on the OUTCOME and the AGENT SEQUENCE — the two things a control-flow bug corrupts.
const scenarios = [
  {
    name: 'nits only — must not buy a second round',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['medium', 'low', 'low']) :
      iter({ polish: ['p1', 'p2'] }),
    expect: ({ result, calls }) => [
      [result.iterations === 1, `iterations should be 1, got ${result.iterations}`],
      [result.outcome === 'passed', `outcome should be passed, got ${result.outcome}`],
      [result.polishApplied.length === 2, 'both nits should reach the Polish pass'],
      [calls.filter((c) => c.startsWith('review')).length === 1, 'nits must not trigger a second review'],
    ],
  },
  {
    name: 'one high finding — buys exactly one more round',
    args: LOOP_ARGS,
    responder: (() => {
      let round = 0
      return (l) => {
        if (l.startsWith('implement') || l === 'polish') return impl
        if (l.startsWith('refactor')) return refac
        if (l.startsWith('verify')) return vpass
        if (l.startsWith('review')) return (++round === 1) ? find(['high', 'low']) : find(['low'])
        return round === 1 ? iter({ decision: 'continue', mustFix: ['fix it'] }) : iter({})
      }
    })(),
    expect: ({ result }) => [
      [result.iterations === 2, `iterations should be 2, got ${result.iterations}`],
      [result.outcome === 'passed', `outcome should be passed, got ${result.outcome}`],
    ],
  },
  {
    name: 'agent votes continue on nits — script must overrule it',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['medium', 'low']) :
      iter({ decision: 'continue', mustFix: [], polish: ['p'] }),
    expect: ({ result }) => [
      [result.iterations === 1, `the agent may vote to stop, never to prolong; got ${result.iterations} rounds`],
    ],
  },
  {
    // The cap is the whole point of the churn fix. Every other signal here screams "keep going" —
    // high findings, non-empty mustFix, an Iterate agent voting continue every round — so the ONLY
    // thing that can stop this loop is MAX_ITERATIONS. 2 is the design contract, deliberately written
    // as a literal: if someone changes the constant, this must fail and make them think about it.
    name: 'loop is capped even when every signal says continue',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['high', 'high']) :
      iter({ decision: 'continue', mustFix: ['still broken'], polish: [] }),
    expect: ({ result, calls }) => [
      [result.iterations === 2, `the loop must cap at 2 rounds, ran ${result.iterations}`],
      [rounds(calls) === 2, `expected 2 implement rounds, got ${rounds(calls)}`],
    ],
  },
  {
    // Previously this only asserted Polish was skipped — which is separately guarded by
    // `!conflicts.length`, so deleting the conflict break changed nothing observable. Now there is
    // blocking work outstanding too, so the ONLY reason to stop after round 1 is the conflict itself.
    name: 'plan conflict — stops the loop dead, even with work outstanding',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['high']) :
      iter({ decision: 'continue', mustFix: ['would otherwise continue'],
             conflicts: [{ finding: 'f', conflictsWith: 'req' }], polish: ['p'] }),
    expect: ({ result, calls }) => [
      [result.conflicts.length === 1, 'the conflict must come back'],
      [result.iterations === 1, `must stop at round 1 on a conflict, ran ${result.iterations}`],
      [rounds(calls) === 1, `must not start another round, got ${rounds(calls)} implement rounds`],
      [result.outcome === 'needs-attention', `outcome should be needs-attention, got ${result.outcome}`],
      [!calls.includes('polish'), 'Polish must not run while a conflict is unresolved'],
    ],
  },
  {
    // Companion to the scenario above, and to 'escalate-and-continue'. Together the three pin the
    // verdict rule: an escalation is report content, a conflict is a stop. Here the conflict must be
    // the ONLY thing wrong — verify green, nothing blocking outstanding — or `unresolvedBlocking`
    // would fail the run on its own and deleting the conflict check would change nothing observable.
    name: 'a conflict alone fails the run, with every other signal green',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) :
      iter({ conflicts: [{ finding: 'f', conflictsWith: 'req' }] }),
    expect: ({ result }) => [
      [result.verifyPassed === true, 'verify must be green, or it would fail the run by itself'],
      [result.unresolvedBlocking.length === 0, 'nothing blocking may be outstanding, for the same reason'],
      [result.conflicts.length === 1, 'the conflict must come back'],
      [result.outcome === 'needs-attention',
        `a scope clash is yours to decide — got ${result.outcome}`],
    ],
  },
  {
    // The agent may vote to stop, and that vote is binding even when there is blocking work left —
    // it has context the script doesn't. Without blocking work present, the no-work exit would stop
    // the loop anyway and this would prove nothing.
    name: "agent's stop vote is honored even with blocking work outstanding",
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['high']) :
      iter({ decision: 'stop', mustFix: ['deliberately left'], polish: [] }),
    expect: ({ result, calls }) => [
      [result.iterations === 1, `a stop vote must end the loop, ran ${result.iterations}`],
      [rounds(calls) === 1, `must not start another round, got ${rounds(calls)} implement rounds`],
      [result.unresolvedBlocking.length === 1, 'the unaddressed high finding must be reported, not hidden'],
    ],
  },
  {
    // Verification is 22% of an average run and its cost curve was FLAT — every pass re-derived how to
    // operate the repo. Two things fix that, and both are prompt contracts, so this asserts on prompts.
    name: 'verify is told what it already knows, and told not to go exploring',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({}),
    capturePrompt: 'verify:1.0',
    expect: ({ prompt }) => [
      [/verify-repo-notes\.md/.test(prompt), 'verify must be pointed at the durable per-repo notes'],
      [/verify-log\.md/.test(prompt), "verify must be pointed at this run's log"],
      [/TRUST IT; do not re-derive it/.test(prompt), 'reading the notes is pointless if it re-derives anyway'],
      [/Do not go exploring/.test(prompt), 'unbounded exploration is what makes verify blow up and retry'],
      [/mark it unproven with the reason and return/.test(prompt),
        'verify needs a cheap way out, or it hunts until it dies'],
    ],
  },
  {
    // Re-verifies measured MORE expensive than first passes (143K vs 114K) because they inherited the
    // first-pass scope and redid the whole job. The fix agent addressed named failures; only those need
    // live re-proving.
    name: 're-verify after a fix is scoped to what the fix touched',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) => {
        if (l.startsWith('implement') || l === 'polish') return impl
        if (l.startsWith('refactor')) return refac
        if (l.startsWith('verify')) return (++v === 1)
          ? { passed: false, ranLive: true, results: [], failures: ['the total is off by one'], needsApprovalFor: [] }
          : vpass
        if (l === 'review:post-fix') return find([])
        if (l.startsWith('review')) return find(['low'])
        return iter({})
      }
    })(),
    capturePrompt: 'verify:1.1',
    expect: ({ prompt }) => [
      [/the total is off by one/.test(prompt), 'the re-verify must be told which failures were just fixed'],
      [/re-exercise LIVE ONLY the criteria above/.test(prompt),
        'a re-verify that redoes the full first pass is why this phase cost more on retry, not less'],
      [/regression net/.test(prompt), 'the suite still runs once, as the net'],
      [!/boot the app, hit endpoints/.test(prompt),
        'the first-pass scope must NOT leak into a re-verify — that was the actual bug'],
    ],
  },
  {
    name: 'verify fails then fixed — fixes get re-verified AND re-reviewed',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) => {
        if (l.startsWith('implement') || l === 'polish') return impl
        if (l.startsWith('refactor')) return refac
        if (l.startsWith('verify')) return (++v === 1) ? vfail : vpass
        if (l === 'review:post-fix') return find([])
        if (l.startsWith('review')) return find(['low'])
        return iter({ polish: ['p'] })
      }
    })(),
    expect: ({ result, calls }) => [
      [result.verifyPassed === true, 'verify should pass after the fix'],
      [calls.includes('review:post-fix'), 'fixes applied after review must not ship unreviewed'],
      [calls.indexOf('implement:1.fix1') > calls.indexOf('review:reviewer:1'),
        'the mutating fix must run AFTER the reviewer finished reading'],
    ],
  },
  {
    name: 'verify never passes — bounded, and reported honestly',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vfail :
      l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ result, calls }) => [
      [result.verifyPassed === false, 'must not claim success'],
      [result.outcome === 'needs-attention', `outcome should be needs-attention, got ${result.outcome}`],
      [calls.filter((c) => c.startsWith('implement:1.fix')).length === 2, 'fix attempts must be capped at MAX_VERIFY_FIX'],
      [!calls.includes('verify:final'), 'no point regression-checking an already-red tree'],
    ],
  },
  {
    name: 'escalate-and-continue — a surprise must not halt the run',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish'
        ? { ...impl, escalations: [{ issue: 'file not as planned', why: 'took adjacent seam', soWhat: 'no user-visible change; the seam moved one layer out' }] } :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({ polish: ['p'] }),
    expect: ({ result }) => [
      [result.escalations.length >= 1, 'the escalation must surface'],
      [result.verifyPassed === true, 'the run should have finished its work'],
      [result.outcome === 'passed',
        `an escalation is reported, not a verdict — the run finished clean, got ${result.outcome}`],
    ],
  },
  {
    name: 'hard block — still returns what it collected',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement')
        ? { status: 'blocked', changedFiles: [], notes: 'dead end',
            escalations: [{ issue: 'dependency absent', why: 'no path', soWhat: 'the feature cannot ship until this is decided' }], punted: [{ item: 'x', reason: 'y' }] }
        : null,
    expect: ({ result }) => [
      [result.outcome === 'blocked', `outcome should be blocked, got ${result.outcome}`],
      [result.escalations.length === 1, 'the escalation explaining the block must come back'],
      [result.punted.length === 1, 'punts collected before the block must not be lost'],
    ],
  },
  {
    name: 'first call WITH confirmed intent — scope and verification arrive settled',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run',
      intent: { outcome: 'O', user: 'U', whyNow: 'W', success: 'S', constraint: 'C', outOfScope: 'NOPE',
        verifyOn: 'account 4821 in the staging database' } },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l.startsWith('verify-plan') ? claimsOk : null),
    capturePrompt: 'research',
    expect: ({ result, prompt, schemas, prompts }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [/Out of scope: NOPE/.test(prompt), 'the confirmed intent must reach Research'],
      [/SETTLED/.test(prompt), 'Research must be told not to reopen scope'],
      [/something in the CODE that the interview could not have anticipated/.test(prompt),
        'open questions must be narrowed to code surprises'],
      [/do not reopen them/.test(prompt), 'Research must not turn settled scope back into questions'],
      [/account 4821 in the staging database/.test(prompt),
        "the user's answer to 'verify on what data' must reach Research, or it cannot honor it"],
      // Arriving is not enough — it rides along in the intent block regardless. Research has to be told
      // it is binding, or it will quietly verify against whatever is convenient and report success.
      [/Honor that/.test(prompt) && /silently substituting/.test(prompt),
        'Research must be told the named data source is binding, not a suggestion'],
      [result.dataSource === 'the seeded test fixture', 'the gate must show what verification runs against'],
      // The claims contract, asserted here because this is where the plan schema is actually declared.
      [(schemas['plan']?.required || []).includes('claims'), 'the plan must be required to state its claims'],
      [['claim', 'check', 'ifWrong'].every((k) =>
        (schemas['plan']?.properties?.claims?.items?.required || []).includes(k)),
        'a claim needs the statement, the check that settles it, and what breaks if it is false'],
      [(schemas['research']?.properties?.verifyMethod?.required || []).includes('dataSource'),
        'verifyMethod must name where the proof comes from'],
      // Reuse is REQUIRED, not optional: an optional field simply goes unanswered, and the Architect is
      // the only agent that reads the codebase with the whole design in view.
      [(schemas['plan']?.properties?.steps?.items?.required || []).includes('reuse'),
        'every plan step must answer what existing code it should reuse'],
      [/Search the whole repository, not just/.test(prompts['plan'] || ''),
        "the Architect must look beyond the step's own files for what to reuse"],
    ],
  },
  {
    name: 'first call WITHOUT intent — falls back to deriving requirements',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l.startsWith('verify-plan') ? claimsOk : null),
    capturePrompt: 'research',
    expect: ({ result, prompt }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [/Resolve the brief into a clear, terse/.test(prompt), 'must still derive requirements when no interview ran'],
      [!/SETTLED/.test(prompt), 'must not claim settled scope that nobody confirmed'],
    ],
  },
  {
    // The roll-up-weight failure, in miniature. One real run carried an acceptance target that WAS the
    // bug being fixed, so correct code could never produce it; verification ran five times and three
    // fix agents chased it, ~1.2M tokens, before ending red. Both kinds must stop at the gate — where
    // the user is standing and the fix is a sentence.
    name: 'contradictory criteria — stops before anyone builds',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN
      : l === 'check-criteria' ? critIssue('contradiction') : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result, calls }) => [
      [result.outcome === 'needs-clarification',
        `impossible criteria are the user's to settle — got ${result.outcome}`],
      [(result.openQuestions || []).length === 1, 'the contradiction must reach the user as a question'],
      [!calls.some((c) => c.startsWith('implement')), 'nothing may be built against criteria that cannot hold'],
      [calls.includes('check-criteria'), 'the criteria must be checked at all'],
    ],
  },
  {
    name: 'unreachable numeric target — same stop, different kind',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN
      : l === 'check-criteria' ? critIssue('unreachable-target') : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result }) => [
      [result.outcome === 'needs-clarification', `got ${result.outcome}`],
      [/Impossible target/.test(((result.openQuestions || [])[0] || {}).question || ''), 'the question must name what is wrong'],
      [/value correct code produces/.test(((result.openQuestions || [])[0] || {}).recommended || ''),
        'a question never reaches the user without a recommended answer'],
    ],
  },
  {
    // The counterweight: `unverifiable` must NOT stop the run, or every feature touching production
    // data would halt at the gate. It is a caveat the user reads before approving.
    name: 'unverifiable criterion — a caveat at the gate, not a stop',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN
      : l === 'check-criteria' ? critIssue('unverifiable') : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result }) => [
      [result.outcome === 'awaiting-plan-approval',
        `an unprovable criterion is a caveat, not a blocker — got ${result.outcome}`],
      [(result.criteriaIssues || []).length === 1, 'it must still reach the user at the gate'],
    ],
  },
  {
    // Every other signal says "keep fixing": verify is red and there are attempts left on the clock.
    // The ONLY thing that can stop the fix loop here is the impossible flag.
    name: 'verify reports an impossible target — no fix agent is sent at it',
    args: LOOP_ARGS,
    // Iterate votes CONTINUE with outstanding must-fix work, and verify is red — so every ordinary
    // signal says "run another round". Only the impossible flag can stop this.
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vimpossible :
      l.startsWith('review') ? find(['high']) :
      iter({ decision: 'continue', mustFix: ['would otherwise continue'], polish: ['p'] }),
    expect: ({ result, calls }) => [
      [!calls.some((c) => /^implement:\d+\.fix/.test(c)),
        'no engineer may be sent to fix a criterion whose target is wrong'],
      [calls.filter((c) => /^verify:/.test(c)).length === 1,
        `verification must run once, not chase it — ran ${calls.filter((c) => /^verify:/.test(c)).length}`],
      [rounds(calls) === 1, `a wrong target cannot be fixed by another round, ran ${rounds(calls)}`],
      [result.impossibleCriteria.length === 1, 'the impossible criterion must come back to the user'],
      [result.outcome === 'needs-attention', `got ${result.outcome}`],
      [!calls.includes('polish'), 'no polish on code that is about to be reworked'],
    ],
  },
  {
    name: 'plan claims all check out — no revision, verdicts reach the gate',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result, calls }) => [
      [calls.includes('verify-plan:1'), 'the plan must be fact-checked before the human sees it'],
      [!calls.includes('plan:revised'), 'nothing was refuted — the plan must not be rewritten'],
      [calls.filter((c) => c.startsWith('verify-plan')).length === 1, 'one check is enough when it comes back clean'],
      [result.planRevised === false, 'the gate must say the plan is the first draft'],
      [(result.claimChecks || []).length === 1, 'the verdicts must reach the user, not be swallowed'],
    ],
  },
  {
    // The whole point: a false claim is caught HERE, in the window the user is waiting in, rather than
    // by an engineer four hours later with nobody to ask. The revision is capped so a stubbornly
    // refuted claim cannot spin the plan phase — it goes to the user as a caveat instead.
    name: 'plan claim refuted — revised once, then capped even if still refuted',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' || l === 'plan:revised' ? PLAN
      : l.startsWith('verify-plan') ? claimsBad : null),
    expect: ({ result, calls, prompts }) => [
      [calls.filter((c) => c === 'plan:revised').length === 1,
        `a refuted claim must send the plan back exactly once, got ${calls.filter((c) => c === 'plan:revised').length}`],
      [/written for a reader who did not write it/.test(prompts['plan:revised'] || '') && /`tests` per step/.test(prompts['plan:revised'] || ''),
        'the revised plan is held to the same shape rules as the first one'],
      [calls.filter((c) => c.startsWith('verify-plan')).length === 2,
        'the revised plan must itself be re-checked'],
      [result.planRevised === true, 'the gate must say the plan was corrected'],
      [result.outcome === 'awaiting-plan-approval',
        `a refuted claim is fixed and reported, never a dead end — got ${result.outcome}`],
    ],
  },
  {
    // The first real plan step measured spent 3.1 of its 13.1 minutes writing the whole plan again because
    // one count was three and not four. A local correction writes the one step, and checks the one claim.
    name: 'a refuted claim that one step used corrects that step only, and only its new claim is checked again',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH }, persist: true },
    responder: (l) => (l === 'plan' ? PLAN3C : l === 'plan:corrected' ? correction() : l === 'check-criteria' ? critOk
      : l === 'verify-plan:1' ? claimsMixed : l === 'verify-plan:2' ? claimsNewOk
      : l === 'persist-artifacts' ? { written: ['/run/requirements.json', '/run/plan.json'] } : null),
    expect: ({ result, calls, prompts, schemas }) => [
      [calls.filter((c) => c === 'plan:corrected').length === 1 && !calls.includes('plan:revised'), `the whole plan must not be written again — ran ${calls.join(', ')}`],
      [/there are five/.test(prompts['plan:corrected']) && /Return ONLY what changes/.test(prompts['plan:corrected']), 'the Architect is told what is true and asked only for what changes'],
      [schemas['plan:corrected'].required.includes('rewrite') && schemas['plan:corrected'].properties.steps.items.required.includes('number')
        && schemas['plan:corrected'].properties.steps.items.properties.step.required.includes('reuse'), 'a corrected step is a complete step, at a number, and the Architect must say whether the correction is local'],
      [/five call sites read the stamp/.test(prompts['verify-plan:2']) && !/nightly queue/.test(prompts['verify-plan:2']), 'only the new claim is checked again'],
      [/update all five readers of the stamp/.test(prompts['persist-artifacts']) && /add the totals table/.test(prompts['persist-artifacts'])
        && /show totals on the page/.test(prompts['persist-artifacts']) && !/write the totals job/.test(prompts['persist-artifacts']), 'step 2 is replaced; steps 1 and 3 stay'],
      [result.claimChecks.length === 2 && result.claimChecks.every((r) => r.verdict === 'verified') && result.claimChecks.some((r) => /nightly queue/.test(r.claim)),
        `the gate shows the verdict that was kept and the new one, and no refuted claim that is gone — got ${JSON.stringify(result.claimChecks)}`],
      [result.planRevised === true && result.stepCount === 3, 'the gate says the plan was corrected; its steps are the same in number'],
    ],
  },
  ...[
    ['says it is not local', correction({ rewrite: true })],
    ['names a step the plan does not have', correction({ steps: [{ number: 4, step: FIXED_STEP }] })],
    ['numbers a step from zero', correction({ steps: [{ number: 0, step: FIXED_STEP }] })],
    ['gives one step twice', correction({ steps: [{ number: 2, step: FIXED_STEP }, { number: 2, step: FIXED_STEP }] })],
    ['changes no step', correction({ steps: [] })],
  ].map(([what, fix]) => ({
    name: `a correction that ${what} is not used: the whole plan is written again`,
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' || l === 'plan:revised' ? PLAN3C : l === 'plan:corrected' ? fix
      : l === 'check-criteria' ? critOk : l === 'verify-plan:1' ? claimsMixed : claimsOk),
    expect: ({ result, calls, prompts }) => [
      [calls.includes('plan:corrected') && calls.filter((c) => c === 'plan:revised').length === 1, `ran ${calls.join(', ')}`],
      [/nightly queue/.test(prompts['verify-plan:2']), 'every claim of a plan that was written again is checked again'],
      [result.claimChecks.length === 1 && result.stepCount === 3, 'the gate shows the plan that was written again, and its verdicts only'],
    ],
  })),
  {
    name: 'reviewer is told to write for a human who will not read the diff',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({}),
    capturePrompt: 'review:reviewer:1',
    expect: ({ prompt }) => [
      [/soWhat/.test(prompt), 'the reviewer must be asked for a plain-language consequence'],
      [/No file names, no function or symbol names/.test(prompt),
        'the rule banning identifiers from soWhat must reach the reviewer'],
      [/vocabulary to write/.test(prompt),
        'the reviewer must be pointed at the requirements as the vocabulary to use'],
    ],
  },
  {
    // Validation above proves stubs MATCH the schemas — it cannot notice a schema being loosened,
    // because the stub would still supply the dropped field. These assert the contract itself, so
    // deleting a required field from feature-loop.js fails here instead of silently degrading every
    // future report back into code-speak.
    name: 'schema contract — the plain-language fields stay required',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ schemas }) => {
      const findings = schemas['review:reviewer:1']?.properties?.findings?.items?.required || []
      const impl1 = schemas['implement:1']?.properties || {}
      const esc = impl1.escalations?.items?.required || []
      const punt = impl1.punted?.items?.required || []
      const it = schemas['iterate:1']?.properties || {}
      return [
        [findings.includes('soWhat'), 'findings must require soWhat — it is what the human reads'],
        [findings.includes('severity'), 'findings must require severity — the loop routes on it'],
        [esc.includes('soWhat'), 'escalations must require soWhat'],
        [punt.includes('item') && punt.includes('reason'), 'punted items must require item and reason'],
        [(it.deferred?.items?.required || []).includes('soWhat'), 'deferred items must require soWhat'],
        [!!it.mustFix && !!it.polish, 'Iterate must keep mustFix and polish separate — merging them restores the churn'],
        // Verify has to be able to say "the target is wrong" distinctly from "this is failing", or an
        // unreachable criterion reads as ordinary breakage and gets fix agents thrown at it.
        [['criterion', 'why'].every((k) =>
          (schemas['verify:1.0']?.properties?.impossible?.items?.required || []).includes(k)),
          'an impossible criterion must name itself and say why it cannot be met'],
      ]
    },
  },
  {
    // The design/modularity lens has produced ZERO findings across 38 blocking results, so the three
    // craft goals are enforced as prompt contracts rather than hoped for. Reuse in particular is a
    // required PLAN field: the Architect is the only agent reading the codebase with the whole design
    // in view, so a duplicate it misses is one nobody catches.
    name: 'craft goals reach the engineer, and reuse is a required plan answer',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({}),
    capturePrompt: 'implement:1',
    expect: ({ prompt, agentTypes }) => [
      // The three standards live in engineer.md rather than being restated in every prompt — one
      // source of truth, no drift. So the contract is: the call loads that definition, AND the
      // definition still says the thing. Asserting only the first would let the content be deleted.
      [agentTypes['implement:1'] === 'masterdevs:engineer',
        'implement must run as the engineer, whose definition carries the craft standards'],
      [/Branching is the thing to watch/.test(ENGINEER_MD), 'engineer.md must state the branching bar'],
      [/never seen this file/.test(ENGINEER_MD), 'engineer.md must state the cold-reader bar'],
      [/Look repo-wide/.test(ENGINEER_MD), 'engineer.md must state the repo-wide reuse obligation'],
      [/soWhat/.test(ENGINEER_MD),
        'engineer.md must carry the plain-language rule — the prompt no longer repeats it'],
      [/extend helpers\.py::normalize/.test(prompt),
        "the plan's concrete reuse targets must reach the engineer, or naming them achieves nothing"],
    ],
  },
  {
    // Gold is the one Playbook lane no agent may write. That rule has two halves — the loop has to
    // pass the lane and the rule, and the Architect's own definition has to still carry it — and
    // asserting only one half would let the other be deleted with the suite still green.
    name: 'the gold lane reaches the agents read-only',
    // The Playbook note rides the PLAN prompt (and the Refactor prompt), so the plan phase is where
    // this contract is observable — hence the first-call args rather than the loop's.
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l.startsWith('verify-plan') ? claimsOk : null),
    capturePrompt: 'plan',
    expect: ({ prompt }) => [
      [/\/gold\//.test(prompt), 'the prompt must name where the gold lane lives'],
      // Both lanes, because they live in unrelated places: one under the Playbook root, one inside the
      // user's own repo. An agent told only about the first never sees a team's curated examples at all.
      [/\.masterdevs\/gold\//.test(prompt),
        "the prompt must also name the team's repo lane — it is not under the Playbook root"],
      [/NEVER write, stage or reindex either lane/.test(prompt),
        'the prompt must state the read-only rule — an agent that stages gold bypasses the human gate'],
      [/testing.{0,60}on every lens/is.test(ARCHITECT_MD),
        'architect.md must load the testing gold lane whatever the lens'],
      [/Never write to the gold lane in any form/.test(ARCHITECT_MD),
        'architect.md must still carry the never-write rule the prompt no longer has to repeat'],
      // A plan that names an entry id and stops has already failed once: the engineer runs elsewhere,
      // cannot open a machine-local lane, and reads the missing file as "no guidance" rather than an
      // error. The Architect holds the entry open at planning time, so the quote has to happen there.
      [/inline the part that matters/i.test(ARCHITECT_MD),
        'architect.md must require the example be inlined into the step, not cited as a path to open'],
      [/[Nn]ever hand the engineer a path or an id to open/.test(ARCHITECT_MD),
        'architect.md must forbid handing the engineer a path the engineer may not be able to open'],
    ],
  },
  {
    // A duplicate only ever found inside the changed files is one that will never be found: the copy
    // that matters is almost always in a module the feature never touched.
    name: 'refactor hunts reuse across the whole repo, but edits only in scope',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({}),
    capturePrompt: 'refactor:1',
    expect: ({ prompt }) => [
      [/WHOLE codebase, not just this feature/.test(prompt),
        'refactor must search beyond the feature or it cannot find the copy that matters'],
      [/Read anywhere; edit narrowly/.test(prompt), 'searching wide must not license editing wide'],
      [/refactor-backlog\.md/.test(prompt), 'out-of-scope reuse work needs somewhere to land'],
      [/EDITING scope — it is not a limit on where you may look/.test(prompt),
        'the old "the plan is your scope" wording confined the search to the feature'],
      [/not a tour of the repository/.test(prompt),
        'the search still has to be bounded — that lesson was expensive'],
    ],
  },
  {
    name: 'standalone — no inlined args, falls back to loader agents',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'implement' },
    responder: (l) =>
      l === 'load-approved' ? { research: RESEARCH, plan: MANIFEST } :
      l === 'roster' ? { reviewers: [] } :
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ calls, prompts, schemas }) => [
      [calls.includes('load-approved'), 'must load the approved artifacts when not handed them'],
      [calls.includes('roster'), 'must read the roster when not handed it'],
      [/\/run\/requirements\.json/.test(prompts['load-approved']) && /\/run\/plan\.json/.test(prompts['load-approved']),
        'the loader must read the two JSON artifacts'],
      // Copying a whole plan back out through a model cost ~69K tokens a run. The loader's schema is
      // what stops that coming back: it has no room for anything but the manifest.
      [!('intent' in (schemas['load-approved']?.properties?.plan?.properties?.steps?.items?.properties || { intent: 1 })),
        'the loader must return step titles and files only, never the whole plan'],
    ],
  },
  {
    // The plan used to be written three times: the structured result, a readable file, and that file's
    // trailing JSON block. Planning time follows the amount written, so it is now written once.
    name: 'the plan is written once — no agent is asked for a second copy',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan:corrected' ? REWRITE : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk
      : l.startsWith('verify-plan') ? claimsBad : null),
    expect: ({ result, prompts, calls }) => [
      [calls.includes('plan:revised'), 'this scenario must reach the revision prompt too'],
      ...['research', 'plan', 'plan:revised'].map((l) =>
        [!/Also write|Rewrite \/run|human-readable|plan\.md|requirements\.md/.test(prompts[l] || 'Also write'), `${l} must not be asked to write its result to a file as well`]),
      [result.planPath === '/run/plan.json' && result.requirementsPath === '/run/requirements.json',
        `the artifacts are the JSON results, got ${result.planPath} / ${result.requirementsPath}`],
      [!calls.includes('persist-artifacts'), 'no agent copies the artifacts unless the caller asked for the fallback'],
    ],
  },
  {
    name: 'persist fallback — one agent writes both artifacts when the host cannot read the run records',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', persist: true },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l === 'check-criteria' ? critOk
      : l.startsWith('verify-plan') ? claimsOk : l === 'persist-artifacts' ? { written: ['/run/requirements.json', '/run/plan.json'] } : null),
    expect: ({ result, prompts, calls }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [calls[calls.length - 1] === 'persist-artifacts', `the copy must come last, after the plan is final — ran ${calls.join(', ')}`],
      [/\/run\/requirements\.json/.test(prompts['persist-artifacts'] || '') && /\/run\/plan\.json/.test(prompts['persist-artifacts'] || ''),
        'the agent must be given both exact paths'],
      [/extend helpers\.py::normalize/.test(prompts['persist-artifacts'] || ''), 'the agent must be handed the plan itself'],
    ],
  },
  {
    // The skill passes a manifest: step titles and files. The build agents read the plan from its file,
    // so the main session never writes a 30-75K plan back out as arguments.
    name: 'a manifest sends every build agent to the one plan file',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: MANIFEST } },
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? find(['low']) : iter({ polish: ['p'] }),
    expect: ({ result, prompts, calls }) => [
      [result.outcome === 'passed', `got ${result.outcome}`],
      [!calls.includes('load-approved'), 'a manifest in args needs no loader agent'],
      ...['implement:1', 'refactor:1', 'polish'].map((l) =>
        [/Read that exact file before you start/.test(prompts[l] || '') && /\/run\/plan\.json/.test(prompts[l] || ''),
          `${l} must be sent to the plan file by its exact path`]),
      [/1\. t\n   files: f\.py/.test(prompts['implement:1']), 'the step titles and files still ride in the prompt'],
      [!/intent: undefined|guidance: —/.test(prompts['implement:1']), 'a manifest must not be rendered as an empty plan'],
      [/Do NOT go looking for any other plan file/.test(prompts['refactor:1']),
        'with a plan file on disk, the agent is told it is the only one'],
      [/Step <k> of 1/.test(prompts['implement:1']), 'step markers still count the manifest steps'],
    ],
  },
  {
    name: 'a whole plan passed inline is still inlined, and no plan file is named',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
        : l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ prompts }) => [
      [/intent: i/.test(prompts['implement:1']) && !/plan\.json/.test(prompts['implement:1']), 'an inline plan needs no file'],
      [/there isn't one/.test(prompts['refactor:1']), 'with no plan file, the agent is told not to hunt for one'],
    ],
  },
  {
    name: 'a manifest with no run folder is refused before any agent runs',
    args: { brief: 'b', playbookDir: '/pb', startFrom: 'implement', approved: { research: RESEARCH, plan: MANIFEST }, userReviewers: [] },
    responder: () => impl,
    throws: /runDir must name the folder that holds plan\.json/,
    expect: () => [],
  },
  {
    name: 'an oversized plan is reported at the gate, and the Architect is given the budget',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH
      : l === 'plan' ? { ...PLAN, steps: [{ ...PLAN.steps[0], guidance: ['x'.repeat(60000)] }] }
      : l === 'check-criteria' ? critOk : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result, prompts }) => [
      [result.planSize && result.planSize.over === true && result.planSize.chars > 60000,
        `the gate must say the plan is over budget, got ${JSON.stringify(result.planSize)}`],
      [result.planSize.budget === 48000 && /about 48000 characters/.test(prompts['plan']),
        'the Architect must be told the same budget the gate reports against'],
    ],
  },
  {
    name: 'the decisions are not counted against the plan size budget',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH
      : l === 'plan' ? { ...PLAN, decisions: [{ id: 'D1', class: 'recommended', question: 'q', why: 'x'.repeat(60000), existing: 'e',
          options: [{ id: 'A', summary: 'a' }, { id: 'B', summary: 'b' }], recommended: 'A', evidence: [] }] }
      : l === 'check-criteria' ? critOk : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result, prompts }) => [
      [result.planSize && result.planSize.over === false && result.planSize.chars < 48000,
        `a plan whose size is all review detail is not over budget, got ${JSON.stringify(result.planSize)}`],
      [/not counting `decisions`/.test(prompts['plan']), 'the Architect is told the decisions do not count'],
    ],
  },
  {
    name: 'a plan inside the budget is not flagged',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l === 'check-criteria' ? critOk
      : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result }) => [[result.planSize.over === false, 'a small plan must not be flagged']],
  },
  {
    // Any open question used to stop the run. Most have an obvious answer, so each now carries one,
    // and only a question whose answers lead to different plans may interrupt the user.
    name: 'a question with a default becomes an assumption at the gate, not a stop',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? { ...RESEARCH, openQuestions: [ASSUMED] } : l === 'plan' ? PLAN
      : l === 'check-criteria' ? critOk : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result, prompts }) => [
      [result.outcome === 'awaiting-plan-approval', `an answerable question must not stop the run, got ${result.outcome}`],
      [(result.assumptions || []).length === 1 && result.assumptions[0].recommended === 'the older one',
        'the gate must show the assumption and the answer the plan was built on'],
      [/Which of the two rounding helpers is canonical\? → the older one/.test(prompts['plan'] || ''),
        'the Architect must build on the recommended answer'],
    ],
  },
  {
    name: 'a question that changes the plan stops the run, with its recommended answer',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? { ...RESEARCH, openQuestions: [ASSUMED, { ...ASSUMED, question: 'Sync or async?', blocksPlan: true }] } : PLAN),
    expect: ({ result, calls }) => [
      [result.outcome === 'needs-clarification', `got ${result.outcome}`],
      [(result.openQuestions || []).length === 1 && result.openQuestions[0].question === 'Sync or async?',
        'only the plan-changing question is asked'],
      [typeof result.openQuestions[0].recommended === 'string', 'it still carries a recommended answer'],
      [(result.assumptions || []).length === 1, 'the answerable one is shown as an assumption alongside it'],
      [!calls.includes('plan'), 'nothing is planned until the user answers'],
    ],
  },
  {
    name: 'schema contract — every open question carries a recommended answer',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? PLAN : l === 'check-criteria' ? critOk
      : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ schemas }) => [
      [['question', 'recommended', 'why', 'blocksPlan'].every((k) =>
        (schemas['research']?.properties?.openQuestions?.items?.required || []).includes(k)),
        'an open question needs the question, a recommended answer, why, and whether it changes the plan'],
      [['liveCheck', 'needs'].every((k) => (schemas['research']?.properties?.verifyMethod?.required || []).includes(k)),
        'Research must say whether a live check is required and what it needs'],
    ],
  },
  {
    // A database that went away fails every check exactly like broken code does. Before this class
    // existed, fix agents were sent at a healthy tree until the attempts ran out.
    name: 'environment failure — no fix agent is sent, and the run says why',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') || l === 'polish' ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? venv :
      l.startsWith('review') ? find(['low']) : iter({ decision: 'continue', mustFix: ['m'], polish: ['p'] }),
    expect: ({ result, calls }) => [
      [!calls.some((c) => /\.fix\d/.test(c)), `no code change fixes an outage — ran ${calls.join(', ')}`],
      [result.iterations === 1, `another round would fail the same way, got ${result.iterations} rounds`],
      [!calls.includes('polish'), 'nothing is polished on a tree nobody could verify'],
      [result.outcome === 'needs-attention', `got ${result.outcome}`],
      [(result.environmentIssues || []).length === 1 && /test database/.test(result.environmentIssues[0].problem),
        'the result must name the environment problem'],
      [result.verifyPassed === false, 'an environment that could not run the check proved nothing'],
    ],
  },
  {
    name: 'an environment problem after a fix also ends the fix loop',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) =>
        l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac :
        l.startsWith('verify') ? (++v === 1 ? vfail : venv) :
        l.startsWith('review') ? find(['low']) : iter({})
    })(),
    expect: ({ result, calls }) => [
      [calls.filter((c) => /\.fix\d/.test(c)).length === 1, `one fix, then stop — ran ${calls.join(', ')}`],
      [(result.environmentIssues || []).length === 1, 'the outage must be reported'],
    ],
  },
  {
    name: 'verify is told to rule out the environment before blaming the code',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
        : l.startsWith('review') ? find(['low']) : iter({}),
    capturePrompt: 'verify:1.0',
    expect: ({ prompt, schemas }) => [
      [/rule out the ENVIRONMENT/.test(prompt), 'Verify must check the environment first'],
      [/\.masterdevs\/preflight\.json/.test(prompt), "it must use the repository's own health checks"],
      [/no-output limit/.test(prompt), 'a silent suite must be stopped, not waited on'],
      [(schemas['verify:1.0']?.required || []).includes('ranLive'), 'Verify must always say whether it ran live'],
      [!!schemas['verify:1.0']?.properties?.environment, 'Verify needs a place to report an environment failure'],
    ],
  },
  {
    // `passed` used to mean "the suite is green". A feature nobody exercised is not proven.
    name: 'tests pass but nothing ran live — reported as not proven, never as passed',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? { ...vpass, ranLive: false } :
      l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ result }) => [
      [result.outcome === 'not-proven', `a run with no live check must not read as passed, got ${result.outcome}`],
      [result.liveProven === false && result.verifyPassed === true, 'the suite result and the live result are reported apart'],
    ],
  },
  {
    name: 'a feature with no live surface passes on its tests — the user approved that at the gate',
    args: { ...LOOP_ARGS, approved: { research: { ...RESEARCH, verifyMethod: { ...RESEARCH.verifyMethod, liveCheck: 'none' } }, plan: PLAN } },
    responder: (l) =>
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? { ...vpass, ranLive: false } :
      l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ result }) => [[result.outcome === 'passed', `got ${result.outcome}`]],
  },
  {
    name: 'requirements written before the live-check field existed count as needing one',
    args: { ...LOOP_ARGS, approved: { research: { ...RESEARCH, verifyMethod: { approach: 'a', dataSource: 'd', riskySteps: [] } }, plan: PLAN } },
    responder: (l) =>
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? { ...vpass, ranLive: false } :
      l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ result }) => [[result.outcome === 'not-proven', `an old artifact must not turn "nobody checked" into passed, got ${result.outcome}`]],
  },
  {
    name: 'a live check in a later pass still counts when the first pass did not run live',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) =>
        l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac :
        l.startsWith('verify') ? (++v === 1 ? { ...vfail, ranLive: false } : vpass) :
        l.startsWith('review') ? find([]) : iter({})
    })(),
    expect: ({ result }) => [[result.outcome === 'passed' && result.liveProven === true, `got ${result.outcome}`]],
  },
  {
    // The needs were approved at the gate. Arranging them first means a missing piece is known before
    // the build is spent, and Verify is told what is and is not there.
    name: 'the live check is prepared before the build, and Verify is told what is missing',
    args: { ...LOOP_ARGS, approved: { research: { ...RESEARCH, verifyMethod: { ...RESEARCH.verifyMethod, needs: NEEDS } }, plan: PLAN } },
    responder: (l) =>
      l === 'prepare-live-check' ? { prepared: [{ what: 'three sample orders', how: 'ids 9001-9003 in the local database' }],
        failed: [{ what: 'a billing sandbox key', why: 'no key in this environment' }] } :
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
        : l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ result, calls, prompts }) => [
      [calls[0] === 'prepare-live-check' && calls[1] === 'implement:1', `preparation comes before the build — ran ${calls.join(', ')}`],
      [/three sample orders/.test(prompts['prepare-live-check']) && /billing sandbox key/.test(prompts['prepare-live-check']),
        'the agent is given the needs to prepare'],
      [!/production read replica/.test(prompts['prepare-live-check']) && !/the local app/.test(prompts['prepare-live-check'].split('Needs to prepare:')[1].split('For each one')[0]),
        'needs that are ready or missing are not handed over for preparation'],
      [/never change a password/.test(prompts['prepare-live-check']), "preparation must not alter the user's existing state"],
      [/ids 9001-9003 in the local database/.test(prompts['verify:1.0']), 'Verify must be told what was prepared'],
      [/billing sandbox key — could not be prepared: no key in this environment/.test(prompts['verify:1.0'])
        && /production read replica — missing/.test(prompts['verify:1.0']),
        'Verify must be told what is NOT available, from both the plan and the preparation'],
      [/is NOT proven/.test(prompts['verify:1.0']), 'a criterion that depends on a missing need must be reported unproven'],
      [result.liveCheckPrep && result.liveCheckPrep.failed.length === 1, 'the result must carry what could not be prepared'],
    ],
  },
  {
    name: 'nothing to prepare — no preparation agent runs',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
        : l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ calls, prompts }) => [
      [!calls.includes('prepare-live-check'), 'no agent is spent when every need is ready'],
      [!/NOT available for the live check/.test(prompts['verify:1.0']), 'Verify is not warned about needs that do not exist'],
    ],
  },
  {
    name: 'preparation that gets no answer does not stop the build, and is not a pass',
    args: { ...LOOP_ARGS, approved: { research: { ...RESEARCH, verifyMethod: { ...RESEARCH.verifyMethod, needs: NEEDS } }, plan: PLAN } },
    responder: (l) =>
      l === 'prepare-live-check' ? null :
      l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
        : l.startsWith('review') ? find(['low']) : iter({}),
    expect: ({ result, calls }) => [
      [calls.includes('implement:1'), 'the build still runs'],
      [result.agentFailures.includes('prepare-live-check') && result.outcome === 'needs-attention',
        `silence is recorded, got ${result.outcome}`],
    ],
  },
  {
    name: 'the gate shows what the live check needs',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? { ...RESEARCH, verifyMethod: { ...RESEARCH.verifyMethod, needs: NEEDS } } : l === 'plan' ? PLAN
      : l === 'check-criteria' ? critOk : l.startsWith('verify-plan') ? claimsOk : null),
    capturePrompt: 'research',
    expect: ({ result, prompt }) => [
      [result.liveCheck && result.liveCheck.mode === 'required' && result.liveCheck.needs.length === 4,
        'the user approves the list of needs at the plan gate'],
      [/a need you leave\s+out is one nobody arranges/.test(prompt.replace(/\s+/g, ' ')) && /"missing"/.test(prompt),
        'Research must be asked for the needs and their checked status'],
    ],
  },
  {
    // The pane can only say "step 3 of 7" if the engineer says which step it started, in the one
    // shape the pane accepts, with the plan's real step count.
    name: 'the build agent is told to mark each plan step, and each fix in a later round',
    args: LOOP_ARGS,
    responder: (() => {
      let round = 0
      return (l) => {
        if (l.startsWith('implement')) return impl
        if (l.startsWith('refactor')) return refac
        if (l.startsWith('verify')) return vpass
        if (l.startsWith('review')) return (++round === 1) ? find(['high']) : find([])
        return round === 1 ? iter({ decision: 'continue', mustFix: ['close the dialog on Escape', 'debounce the key'] }) : iter({})
      }
    })(),
    expect: ({ prompts }) => [
      [prompts['implement:1'].includes('/run/progress/implement-1-<k>.txt'), 'round 1 must name its progress file'],
      [prompts['implement:1'].includes('"Step <k> of 1: <its title>"'), 'round 1 must count the plan steps'],
      [/1\. t$/m.test(prompts['implement:1']), 'the steps must be listed with their titles'],
      [prompts['implement:2'].includes('"Fix <k> of 2: <what it fixes, in plain words'), 'round 2 must count its fixes'],
      [prompts['implement:1'].includes('Read it first'), 'a resumed engineer must be told how to replace its marker'],
    ],
  },
  {
    // Fixes are raw failure text, which can hold paths and commands the pane must never show.
    name: 'a fix marker names the fix in plain words, never the raw failure text',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
        : l.startsWith('verify') ? (++v === 1 ? { ...vpass, passed: false, failures: ['pytest tests/test_x.py::test_secret_path failed'] } : vpass)
        : l.startsWith('review') ? find([]) : iter({})
    })(),
    expect: ({ prompts }) => {
      const rule = (prompts['implement:1.fix1'] || '').split('Progress:')[1] || ''
      return [
        [/"Fix <k> of 1: <what it fixes, in plain words/.test(rule), 'the fix agent must be asked for a plain title'],
        [!rule.includes('test_secret_path'), 'the marker rule must not repeat the raw failure text'],
      ]
    },
  },
  {
    name: 'a Verify that got no answer does not buy another round by itself',
    args: LOOP_ARGS,
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
      : l.startsWith('verify') ? null : l.startsWith('review') ? find([]) : iter({ decision: 'continue' }),
    expect: ({ result, calls, prompts }) => [
      [!calls.includes('implement:2'), `no second round may run, ran ${calls.join(', ')}`],
      [/Verify passed: unknown/.test(prompts['iterate:1'] || ''), 'Iterate must hear that Verify is unknown, not failed'],
      [result.outcome === 'needs-attention' && result.agentFailures.includes('verify:1.0'), 'the missing Verify must still be named'],
    ],
  },
  {
    // Round 2's Verify normally checks only the revisions. After a silent round-1 Verify nothing was ever
    // checked in full, so that scoped pass must not stand in for it.
    name: 'after a silent Verify, the next round verifies in full, and only that clears it',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0, r = 0
      return (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
        : l.startsWith('verify') ? (++v === 1 ? null : vpass)
        : l.startsWith('review') ? (++r === 1 ? find(['high']) : find([]))
        : r === 1 ? iter({ decision: 'continue', mustFix: ['close the dialog on Escape'] }) : iter({})
    })(),
    expect: ({ result, calls, prompts }) => [
      [calls.includes('verify:2.0'), `the second round must verify again, ran ${calls.join(', ')}`],
      [!/verified clean in an earlier round/.test(prompts['verify:2.0'] || ''), 'round 2 must not claim an earlier clean Verify'],
      [/Run the test suite, then exercise it LIVE/.test(prompts['verify:2.0'] || ''), 'round 2 must verify in full'],
      [!result.agentFailures.some((l) => l.startsWith('verify')), `got ${result.agentFailures.join(', ')}`],
      [result.outcome === 'passed', `a later full Verify settles it, got ${result.outcome}`],
    ],
  },
  {
    name: 'a silent re-verify after a fix also makes the next round verify in full',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
        : l.startsWith('verify') ? (++v === 1 ? { ...vpass, passed: false, failures: ['the dialog stays open'] } : v === 2 ? null : vpass)
        : l.startsWith('review') ? find(['high']) : iter({ decision: 'continue', mustFix: ['close the dialog on Escape'] })
    })(),
    expect: ({ result, prompts }) => [
      [/Run the test suite, then exercise it LIVE/.test(prompts['verify:2.0'] || ''), 'round 2 must verify in full after the silent re-verify'],
      [!result.agentFailures.includes('verify:1.1'), `the full round-2 Verify must clear it, got ${result.agentFailures.join(', ')}`],
    ],
  },
  {
    name: 'a standalone run with no run folder asks for no step markers',
    args: { ...LOOP_ARGS, runDir: undefined },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ prompts }) => [[!/Progress: the user follows/.test(prompts['implement:1']), 'no folder, no marker']],
  },
  // ── a model that stops answering (out of usage credits, or any terminal API error) ──
  // agent() returns null then. These pin that the run says so plainly instead of throwing, and that a
  // check which never ran is never counted as one that passed.
  {
    name: 'Plan gets no answer on the strongest model — asked once more on opus, run carries on',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' ? null : l === 'plan (retry 1)' ? PLAN
      : l === 'check-criteria' ? critOk : l.startsWith('verify-plan') ? claimsOk : null),
    expect: ({ result, calls, models }) => [
      [result.outcome === 'awaiting-plan-approval', `the fallback plan should reach the gate, got ${result.outcome}`],
      [calls.includes('plan (retry 1)'), 'the Plan must be retried once'],
      [models['plan'] === 'fable' && models['plan (retry 1)'] === 'opus', 'the retry must move to the fallback model'],
      [result.agentFailures.includes('plan'), 'the gate must say the strongest model gave no plan'],
    ],
  },
  {
    name: 'Plan gets no answer on either model — stops with a plain outcome, not a crash',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l === 'check-criteria' ? critOk : null),
    expect: ({ result, calls }) => [
      [result.outcome === 'error' && result.reason === 'no-answer', `got ${result.outcome}/${result.reason}`],
      [result.failedAgent === 'plan', `the stop must name the agent, got ${result.failedAgent}`],
      [/usage credits/.test(result.notes) && /resume/.test(result.notes), 'the notes must name the likely cause and the way back'],
      [calls.filter((c) => c.startsWith('plan')).length === 2, 'exactly one retry, not a loop'],
      [!calls.some((c) => c.startsWith('verify-plan')), 'nothing may fact-check a plan that does not exist'],
    ],
  },
  {
    name: 'Research gets no answer — stops before planning',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: () => null,
    expect: ({ result, calls }) => [
      [result.outcome === 'error' && result.failedAgent === 'research', `got ${result.outcome}/${result.failedAgent}`],
      [calls.length === 1, `nothing may run after the failed Research, ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'a reviewer that never answered is not a clean review',
    args: LOOP_ARGS,
    responder: (l) =>
      l.startsWith('implement') ? impl :
      l.startsWith('refactor') ? refac :
      l.startsWith('verify') ? vpass :
      l.startsWith('review') ? null : iter({}),
    expect: ({ result }) => [
      [result.verifyPassed === true && result.unresolvedBlocking.length === 0, 'every other signal must be green'],
      [result.outcome === 'needs-attention', `a missing review must not read as passed, got ${result.outcome}`],
      [result.agentFailures.includes('review:reviewer:1'), 'the result must name the review that did not happen'],
    ],
  },
  {
    name: 'Implement gets no answer — stops and keeps what earlier agents reported',
    args: LOOP_ARGS,
    responder: () => null,
    expect: ({ result, calls }) => [
      [result.outcome === 'error' && result.failedAgent === 'implement:1', `got ${result.outcome}/${result.failedAgent}`],
      [Array.isArray(result.changedFiles), 'the stop must still carry changedFiles'],
      [calls.length === 1, `nothing may run after the failed Implement, ran ${calls.join(', ')}`],
    ],
  },

  {
    name: 'a session that loaded the skill before the rename sends the requirements under the old name; they are used, not read again',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { refine: RESEARCH } },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, calls }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [!calls.includes('load-requirements') && !calls.includes('research'), `ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'resuming at the plan with no requirements in hand reads them from the run folder',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan' },
    responder: (l) => (l === 'load-requirements' ? { research: RESEARCH } : l.startsWith('plan') ? PLAN
      : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, calls, prompts }) => [
      [calls[0] === 'load-requirements' && /\/run\/requirements\.json/.test(prompts['load-requirements']), `ran ${calls.join(', ')}`],
      [result.outcome === 'awaiting-plan-approval' && calls.includes('verify-plan:1'), `got ${result.outcome}`],
    ],
  },
  {
    name: 'the requirements cannot be read back — stops instead of planning blind',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan' },
    responder: () => null,
    expect: ({ result, calls }) => [
      [result.outcome === 'error' && result.failedAgent === 'load-requirements', `got ${result.outcome}/${result.failedAgent}`],
      [calls.length === 1, `ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'the plan carries a summary for a reader and a test plan',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l.startsWith('plan') ? PLAN3 : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, prompts, schemas }) => [
      [result.stepCount === 3 && result.batches === undefined, 'the gate shows the plan, with no split to approve'],
      [/`summary`/.test(prompts.plan) && /`tests`/.test(prompts.plan) && !/`batches`/.test(prompts.plan), 'the prompt must ask for both parts, and for no batches'],
      [/someone who did not write the plan/.test(ARCHITECT_MD), 'architect.md: the summary is for an outside reviewer'],
      [/each with what it `protects`/.test(ARCHITECT_MD), 'architect.md: each planned test states what it protects'],
      [/The repository's conventions are not yours to change/.test(ARCHITECT_MD), 'architect.md: plan inside the repository’s own conventions'],
      [/apply \*\*every\*\* one/.test(ARCHITECT_MD), 'architect.md: the user’s comments are all applied'],
      [!('batches' in schemas.plan.properties) && !('review' in schemas.plan.properties) && schemas.plan.properties.steps.items.required.includes('tests'), 'a test plan is required; batches and a review part are gone'],
      [schemas.plan.properties.steps.items.properties.tests.items.required.includes('protects'), 'a planned test without a reason is refused'],
    ],
  },
  // ── changes the user asks for at the plan gate ─────────────────────────────
  {
    name: 'comments on the plan reach the Architect together with the plan they were made on',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: { ...RESEARCH, openQuestions: [ASSUMED] } },
      comments: ['build the importer before the page'] },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, prompts }) => [
      [result.outcome === 'awaiting-plan-approval', `the revised plan goes back through the gate, got ${result.outcome}`],
      [(result.assumptions || []).length === 1 && result.assumptions[0].recommended === 'the older one',
        'the assumptions research made are shown again at the revised plan'],
      [/importer before the page/.test(prompts.plan) && /JSON file \/run\/plan\.json\. Read it first/.test(prompts.plan), 'the Architect revises the reviewed plan'],
      [/COMPLETE revised plan/.test(prompts.plan), 'the whole plan comes back'],
      [/never drop one\s+silently/.test(prompts.plan), 'a comment that cannot be met is said so, not dropped'],
    ],
  },
  {
    name: 'a first plan is told nothing about comments',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ prompts }) => [[!/has REVIEWED/.test(prompts.plan), 'no review has happened yet']],
  },
  {
    name: 'the result carries the refactors and the newest verdicts, and the engineer is held to the test rules',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      return (l) => l.startsWith('implement') || l === 'polish' ? impl
        : l.startsWith('refactor') ? { ...refac, applied: ['merged two guards (branching)'] }
        : l.startsWith('verify') ? (++v === 1 ? vfail : { ...vpass, results: [{ name: 'c1', passed: true }] })
        : l.startsWith('review') ? find(['low']) : iter({ polish: ['clearer error text'] })
    })(),
    expect: ({ result, prompts, schemas }) => [
      [!('changes' in schemas['implement:1'].properties) && !('tests' in schemas['implement:1'].properties), 'an engineer is not asked for a change record'],
      [!/change record/.test(prompts['implement:1']), 'no prompt asks for one'],
      [schemas['refactor:1'].required.includes('hygiene'), 'the tool report is a required part of the refactor answer'],
      // The standard is stated once, in the definition every engineer loads.
      [/Every test protects something you can name/.test(ENGINEER_MD), 'engineer.md: a test states what it protects'],
      [/Arrange, act, assert/.test(ENGINEER_MD) && /Never weaken a test to make something pass/.test(ENGINEER_MD), 'engineer.md: test shape, and no weakened tests'],
      [/follows the naming, layout and structure already there/.test(ENGINEER_MD), 'engineer.md: the repository’s conventions win'],
      [/read that file, and work from it/.test(ENGINEER_MD) && !/There is no plan file on disk/.test(ENGINEER_MD), 'engineer.md must not deny the one plan file the prompt names'],
      [result.refactors.length === 1, 'refactors are part of the result'],
      [result.results.some((r) => r.name === 'c1' && r.passed), 'the newest verdict per criterion is part of the result'],
    ],
  },
  {
    name: 'the closing regression check replaces only the verdicts it re-judged',
    args: LOOP_ARGS,
    responder: (l) => l.startsWith('implement') || l === 'polish' ? impl : l.startsWith('refactor') ? refac
      : l === 'verify:final' ? { ...vpass, results: [{ name: 'c1', passed: true, detail: 'after polish' }] }
      : l.startsWith('verify') ? { ...vpass, results: [{ name: 'c1', passed: true, detail: 'first' }, { name: 'c2', passed: true, detail: 'first' }] }
      : l.startsWith('review') ? find(['low']) : iter({ polish: ['p'] }),
    expect: ({ result }) => [
      [result.results.length === 2, `got ${result.results.length}`],
      [result.results.find((r) => r.name === 'c1').detail === 'after polish' && result.results.find((r) => r.name === 'c2').detail === 'first', 'c1 is replaced, c2 is kept'],
    ],
  },
  // ── the repository's own tools ─────────────────────────────────────────────
  {
    name: 'with the plugin folder passed, the repository’s own tools run and the reviewer reads the sample',
    args: { ...LOOP_ARGS, pluginRoot: '/plugin' },
    responder: (l) => l.startsWith('implement') ? impl
      : l.startsWith('refactor') ? { ...refac, hygiene: { ran: ['lint', 'format'], fixed: ['format: 2 files'], remaining: ['lint: unused import in f.py'] } }
      : l.startsWith('verify') ? vpass : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [/node \/plugin\/scripts\/hygiene\.mjs --fix --json --out \/run\/hygiene\.json/.test(prompts['refactor:1']), 'the exact command must be given'],
      [/NEVER\s+weaken, skip or delete a test/.test(prompts['refactor:1'].replace(/\n/g, ' ')) && /never restyle code no tool complained\s+about/.test(prompts['refactor:1'].replace(/\n/g, ' ')), 'the tool run must not become a licence to rewrite'],
      [/\/run\/hygiene\.json/.test(prompts['review:reviewer:1']) && /`review\.over` and `review\.sample`/.test(prompts['review:reviewer:1']), 'the reviewer reads the flagged functions and the sample'],
      [/Security, performance and correctness still cover the whole change/.test(prompts['review:reviewer:1']), 'the sample narrows one lens only'],
      [result.hygiene.ran.length === 2 && result.hygiene.remaining.length === 1 && result.hygienePath === '/run/hygiene.json', 'the tool results reach the report'],
    ],
  },
  {
    name: 'without the plugin folder no tool run is asked for, and the reviewer reads everything',
    args: LOOP_ARGS,
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [!/hygiene\.mjs/.test(prompts['refactor:1']) && /three empty lists/.test(prompts['refactor:1']), 'no command may be invented'],
      [!/review\.sample/.test(prompts['review:reviewer:1']), 'no sample file may be promised'],
      [result.hygienePath === null && result.hygiene.ran.length === 0, 'the result says no tool ran'],
    ],
  },
]

// ── the quality stage (on when the repository's harness config turns on `quality`) ──
const QARGS = { ...LOOP_ARGS, pluginRoot: '/plugin', capabilities: { quality: true } }
const qf = (id, severity, o = {}) => ({ id, category: 'simplicity', severity, confidence: 'high', risk: 'low',
  location: 'f.py:3', evidence: 'a wrapper nothing else calls', remediation: `inline the wrapper (${id})`,
  rootCause: `cause of ${id}`, autonomous: true, ...o })
const qeval = (findings) => ({ findings, dimensions: [{ name: 'simplicity', score: 3, evidence: 'one needless wrapper' }] })
const idsIn = (p) => [...p.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1])
const qfix = (p, o = {}) => ({ applied: idsIn(p), rejected: [], testsPassed: true, changedFiles: ['f.py'], ...o })
const qcheck = (p, o = {}) => ({ resolved: idsIn(p), newProblems: [], unauthorized: [], ...o })
// A build that passes cleanly, so only the quality stage decides the outcome.
const IMPL_NOTES = 'I chose the wrapper because the old helper felt risky'
const qbuild = (l) =>
  l.startsWith('implement') || l === 'polish' ? { ...impl, notes: IMPL_NOTES } : l.startsWith('refactor') ? refac :
  l.startsWith('verify') ? vpass : l.startsWith('review') ? find(['low']) : iter({ polish: ['rename tmp to basket'] })
const quality = (stage) => (l, p) =>
  l.startsWith('quality:evaluate') ? stage.evaluate(l, p) :
  l.startsWith('quality:fix') ? (stage.fix ? stage.fix(p, l) : qfix(p)) :
  l.startsWith('quality:check') ? (stage.check ? stage.check(p, l) : qcheck(p)) :
  l.startsWith('quality:revert') ? { done: true } : qbuild(l)
const count = (calls, prefix) => calls.filter((c) => c.startsWith(prefix)).length

scenarios.push(
  {
    name: 'quality off — the loop is unchanged: Polish runs and no quality agent is called',
    args: LOOP_ARGS,
    responder: qbuild,
    expect: ({ result, calls }) => [
      [calls.includes('polish'), 'Polish should run when quality is off'],
      [count(calls, 'quality') === 0, 'no quality agent may run when the flag is off'],
      [result.quality === undefined, 'no quality report when the flag is off'],
    ],
  },
  {
    name: 'quality on — overengineered code improves in one checked batch, and replaces Polish',
    args: QARGS,
    responder: quality({ evaluate: (l) => l === 'quality:evaluate:1' ? qeval([qf('Q1', 'medium'), qf('Q2', 'low')]) : qeval([]) }),
    expect: ({ result, calls, prompts, agentTypes }) => [
      [result.outcome === 'passed', `outcome should be passed, got ${result.outcome}`],
      [!calls.includes('polish'), 'Polish must not run when the quality stage replaces it'],
      [result.quality.batches.length === 1 && result.quality.batches[0].status === 'accepted', 'the batch should be accepted'],
      [result.polishApplied.length === 2 && /inline the wrapper/.test(result.polishApplied[0]), 'accepted fixes reach the regression net'],
      [calls.includes('verify:final'), 'accepted fixes must get the final regression net'],
      [count(calls, 'quality:evaluate') === 2, 'a round that changed code is evaluated once more'],
      [prompts['quality:evaluate:1'].includes('rename tmp to basket'), "the reviewer's smaller items reach the evaluator"],
      [!prompts['quality:evaluate:1'].includes(IMPL_NOTES) && !prompts['quality:evaluate:1'].includes("Prior agent's notes"),
        "the evaluator must not see the implementer's reasoning"],
      [agentTypes['quality:evaluate:1'] === 'masterdevs:reviewer' && agentTypes['quality:check:1.1'] === 'masterdevs:reviewer',
        'evaluation and the check are independent of the engineer'],
      [prompts['quality:fix:1.1'].includes('harness.mjs record --checkpoint quality-1'), 'a checkpoint comes before the first edit'],
      [prompts['quality:check:1.1'].includes('harness.mjs changed --since quality-1'), 'the check reads exactly what the batch changed'],
    ],
  },
  {
    name: 'quality — a fix that breaks tests is corrected on the second attempt',
    args: QARGS,
    responder: quality({
      evaluate: (l) => l === 'quality:evaluate:1' ? qeval([qf('Q1', 'medium')]) : qeval([]),
      fix: (p, l) => qfix(p, { testsPassed: l !== 'quality:fix:1.1' }),
    }),
    expect: ({ result, prompts }) => [
      [result.quality.batches[0].status === 'accepted' && result.quality.batches[0].attempts === 2, 'the second attempt should be accepted'],
      [prompts['quality:fix:1.2'].includes('the tests for the changed code failed'), 'the retry is told why'],
      [!prompts['quality:fix:1.2'].includes('record --checkpoint'), 'the retry keeps the original checkpoint'],
      [result.outcome === 'passed', `outcome should be passed, got ${result.outcome}`],
    ],
  },
  {
    name: 'quality — a fix that keeps failing is put back, and the finding stays open',
    args: QARGS,
    responder: quality({ evaluate: () => qeval([qf('Q1', 'medium')]), fix: (p) => qfix(p, { testsPassed: false }) }),
    expect: ({ result, calls, prompts }) => [
      [calls.includes('quality:revert:1'), 'a batch that is not accepted must be undone'],
      [prompts['quality:revert:1'].includes('harness.mjs restore --to quality-1'), 'undo goes back to the batch checkpoint'],
      [result.quality.batches[0].status === 'reverted', `status should be reverted, got ${result.quality.batches[0].status}`],
      [result.outcome === 'needs-attention', `an open medium finding is not passed, got ${result.outcome}`],
      [result.quality.needsYou.some((f) => f.id === 'Q1'), 'the open finding is named for the user'],
      [count(calls, 'quality:evaluate') === 1, 'nothing was accepted, so no second evaluation'],
    ],
  },
  {
    name: 'quality — a batch that cannot be put back is never reported as passed',
    args: QARGS,
    responder: (l, p) => l.startsWith('quality:revert') ? { done: false }
      : quality({ evaluate: () => qeval([qf('Q1', 'low')]), fix: (pp) => qfix(pp, { testsPassed: false }) })(l, p),
    expect: ({ result }) => [
      [result.quality.batches[0].status === 'revert-failed', 'the failed undo is recorded'],
      [result.outcome === 'needs-attention', `outcome should be needs-attention, got ${result.outcome}`],
    ],
  },
  {
    name: 'quality — a change to a public interface is escalated, never fixed',
    args: QARGS,
    responder: quality({ evaluate: () => qeval([
      qf('Q1', 'high', { autonomous: false, decision: 'change the public order endpoint?' }),
      qf('Q2', 'medium', { autonomous: false }),
    ]) }),
    expect: ({ result, calls }) => [
      [count(calls, 'quality:fix') === 0, 'an escalated finding must not be fixed'],
      [result.quality.escalated.length === 2, 'both are reported'],
      [result.outcome === 'needs-attention', `a high escalation needs the user, got ${result.outcome}`],
      [result.quality.needsYou.map((f) => f.id).join() === 'Q1', 'only the high one blocks; the medium one is reported'],
    ],
  },
  {
    name: 'quality — two evaluations that disagree cannot send the code back and forth',
    args: QARGS,
    responder: quality({ evaluate: (l) => qeval([qf('Q1', 'medium', l === 'quality:evaluate:1'
      ? { rootCause: 'the extra wrapper' } : { rootCause: ' The extra wrapper', remediation: 'put the wrapper back' })]) }),
    expect: ({ result, calls, prompts }) => [
      [count(calls, 'quality:fix') === 1, `a root cause is worked once; got ${count(calls, 'quality:fix')} fix calls`],
      [prompts['quality:evaluate:2'].includes('- the extra wrapper'), 'the second evaluation is told what was already worked'],
      [result.outcome === 'passed', `outcome should be passed, got ${result.outcome}`],
    ],
  },
  {
    name: 'quality — healthy code is left alone',
    args: QARGS,
    responder: quality({ evaluate: () => qeval([]) }),
    expect: ({ result, calls }) => [
      [count(calls, 'quality:fix') === 0, 'no findings, no edits'],
      [!calls.includes('verify:final'), 'nothing changed, so no regression net'],
      [result.outcome === 'passed', `outcome should be passed, got ${result.outcome}`],
      [result.quality.rounds === 1 && result.quality.dimensions.length === 1, 'the scores are still reported'],
    ],
  },
  {
    name: 'quality — a finding the engineer shows to be wrong is rejected, with no check and no undo',
    args: QARGS,
    responder: quality({
      evaluate: () => qeval([qf('Q1', 'medium')]),
      fix: () => ({ applied: [], rejected: [{ id: 'Q1', evidence: 'the wrapper is the documented extension point' }],
        testsPassed: true, changedFiles: [] }),
    }),
    expect: ({ result, calls }) => [
      [count(calls, 'quality:check') === 0 && count(calls, 'quality:revert') === 0, 'nothing changed, so nothing to check or undo'],
      [result.quality.rejected.length === 1 && result.quality.batches[0].status === 'rejected', 'the rejection is recorded with its evidence'],
      [result.outcome === 'passed', `a refuted finding does not block, got ${result.outcome}`],
    ],
  },
  {
    name: 'quality — a weakened test is not accepted, and the engineer is told why',
    args: QARGS,
    responder: quality({
      evaluate: (l) => l === 'quality:evaluate:1' ? qeval([qf('Q1', 'medium')]) : qeval([]),
      check: (p, l) => qcheck(p, l === 'quality:check:1.1' ? { unauthorized: ['loosened the assertion in test_totals'] } : {}),
    }),
    expect: ({ result, prompts }) => [
      [prompts['quality:fix:1.2'].includes('not asked for: loosened the assertion in test_totals'), 'the retry names the problem'],
      [result.quality.batches[0].attempts === 2, 'the first attempt must not be accepted'],
    ],
  },
  {
    name: 'quality — the batch limit leaves the rest open, and the run does not report passed',
    args: QARGS,
    responder: quality({ evaluate: (l) => l === 'quality:evaluate:1'
      ? qeval(Array.from({ length: 19 }, (_, i) => qf(`Q${i + 1}`, 'medium'))) : qeval([]) }),
    expect: ({ result }) => [
      [result.quality.batches.length === 6, `at most 6 batches, got ${result.quality.batches.length}`],
      [result.quality.open.map((f) => f.id).join() === 'Q19', 'the finding past the limit stays open'],
      [result.polishApplied.length === 18, `18 accepted fixes, got ${result.polishApplied.length}`],
      [result.outcome === 'needs-attention', `outcome should be needs-attention, got ${result.outcome}`],
    ],
  },
  {
    name: 'quality on without the plugin folder — Polish runs as before',
    args: { ...QARGS, pluginRoot: undefined },
    responder: qbuild,
    expect: ({ calls }) => [
      [calls.includes('polish') && count(calls, 'quality') === 0, 'without checkpoints there is no quality stage, so Polish runs'],
    ],
  },
  {
    name: 'standalone quality check — a failing baseline means nothing is changed',
    args: { brief: 'tidy the orders module', playbookDir: '/pb', runDir: '/run', startFrom: 'quality', base: 'main',
      pluginRoot: '/plugin', userReviewers: [] },
    responder: (l) => l === 'verify:baseline' ? { ...vpass, passed: false, failures: ['test_totals fails'] } : qbuild(l),
    expect: ({ result, calls }) => [
      [calls[0] === 'verify:baseline', `the baseline comes first, got ${calls[0]}`],
      [count(calls, 'implement') === 0 && count(calls, 'quality') === 0, 'no build, and no quality change on a red baseline'],
      [result.outcome === 'needs-attention', `outcome should be needs-attention, got ${result.outcome}`],
    ],
  },
  {
    name: 'standalone quality check, evaluate only — findings are reported, nothing is edited',
    args: { brief: 'tidy the orders module', playbookDir: '/pb', runDir: '/run', startFrom: 'quality', base: 'main',
      pluginRoot: '/plugin', userReviewers: [], evaluateOnly: true, capabilities: { conformance: true } },
    responder: quality({ evaluate: () => qeval([qf('Q1', 'medium')]) }),
    expect: ({ result, calls, prompts }) => [
      [calls.join() === 'verify:baseline,quality:evaluate:1', `only the baseline and one evaluation, got ${calls.join()}`],
      [prompts['quality:evaluate:1'].includes('git diff main'), 'the evaluation covers the branch since its base'],
      [!prompts['quality:evaluate:1'].includes('Check only this one deficiency'), 'without a focus every finding counts'],
      [result.quality.open.length === 1, 'the finding is reported'],
      [result.outcome === 'needs-attention', `open findings are not passed, got ${result.outcome}`],
    ],
  },
  {
    name: 'maintenance task — the quality pass checks named files as they stand, for one deficiency only',
    args: { brief: 'Maintenance task D-1', playbookDir: '/pb', runDir: '/run', startFrom: 'quality', base: 'main',
      pluginRoot: '/plugin', userReviewers: [], files: ['src/orders.js'], focus: 'orders repeats the paging rule' },
    responder: quality({ evaluate: () => qeval([]) }),
    expect: ({ result, prompts }) => [
      [prompts['quality:evaluate:1'].includes('these files as they stand, not a diff: src/orders.js'), 'the named files, not the diff'],
      [!prompts['quality:evaluate:1'].includes('git diff main'), 'no branch diff when files are named'],
      [prompts['quality:evaluate:1'].includes('Check only this one deficiency') && prompts['quality:evaluate:1'].includes('orders repeats the paging rule'),
        'the evaluator checks only the task'],
      [result.quality.batches.length === 0 && result.quality.open.length === 0, 'a deficiency already gone gives nothing to fix'],
    ],
  },
)


// ── approved patterns (on when the repository's harness config turns on `patterns`) ──
const PINS = [{ id: 'cursor-pagination', version: 2, use: 'the order list endpoint', deviation: '' },
  { id: 'bulk-export', version: 1, use: 'the finance export', deviation: 'offset paging for the one-off export' }]
const PARGS = { brief: 'b', playbookDir: '/pb', runDir: '/run', pluginRoot: '/plugin', capabilities: { patterns: true } }
const planCall = (plan) => (l) => (l === 'research' ? RESEARCH : l === 'plan' ? plan : l.startsWith('verify-plan') ? claimsOk : null)
const PBUILD = { ...LOOP_ARGS, pluginRoot: '/plugin', approved: { research: RESEARCH, plan: { ...PLAN, patterns: PINS } } }
const noPatterns = (prompts) => Object.values(prompts).every((p) => !p.includes('patterns.mjs'))

scenarios.push(
  {
    name: 'patterns off — no agent hears of patterns, and the plan gate has no patterns field',
    args: { ...PARGS, capabilities: {} },
    responder: planCall(PLAN),
    expect: ({ result, prompts }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [noPatterns(prompts), 'with the flag off no prompt names the pattern script'],
      [result.patterns === undefined, 'the gate carries no patterns field'],
    ],
  },
  {
    name: 'patterns on — the Architect matches and pins, and a deviation reaches the plan gate',
    args: PARGS,
    responder: planCall({ ...PLAN, patterns: PINS }),
    expect: ({ result, prompts }) => [
      [prompts.plan.includes('node /plugin/scripts/patterns.mjs match'), 'the Architect is given the match command'],
      [/outranks the Playbook catalog/.test(prompts.plan), 'an approved repository pattern outranks the generic catalog'],
      [/`deviation`/.test(prompts.plan) && /a person decides it at the plan gate/.test(prompts.plan), 'departures go to the person'],
      [/not a reason to add structure/.test(prompts.plan), 'a pattern never justifies architecture the work does not need'],
      [result.patterns.length === 2 && result.patterns[1].deviation.startsWith('offset'), 'the pinned deviation reaches the gate'],
    ],
  },
  {
    name: 'patterns on without pluginRoot — treated as off, since the script cannot be named',
    args: { ...PARGS, pluginRoot: undefined },
    responder: planCall(PLAN),
    expect: ({ result, prompts }) => [
      [noPatterns(prompts), 'no prompt names a script it cannot find'],
      [result.patterns === undefined, 'the gate carries no patterns field'],
    ],
  },
  {
    name: 'patterns on — the build hears each pin and its approved deviation; review and quality check against them',
    args: { ...PBUILD, capabilities: { patterns: true, quality: true } },
    responder: quality({ evaluate: () => qeval([]) }),
    expect: ({ result, prompts }) => [
      [/cursor-pagination v2: the order list endpoint/.test(prompts['implement:1']), 'the engineer sees the pinned version'],
      [/approved deviation: offset paging/.test(prompts['implement:1']), 'and the deviation the person approved'],
      [/departure the plan does not list goes in your notes/.test(prompts['implement:1']), 'an unlisted departure is recorded'],
      [/Cite the pattern id and constraint id/.test(prompts['review:reviewer:1']), 'the reviewer cites pattern ids'],
      [/Cite the pattern id and constraint id/.test(prompts['quality:evaluate:1']), 'so does the quality evaluator'],
      [result.outcome === 'passed', `got ${result.outcome}`],
    ],
  },
  {
    name: 'patterns off — a plan that carries pins changes nothing in the build',
    args: PBUILD,
    responder: qbuild,
    expect: ({ result, prompts }) => [
      [noPatterns(prompts) && !prompts['implement:1'].includes('cursor-pagination'), 'no pattern text reaches the build'],
      [result.outcome === 'passed', `got ${result.outcome}`],
    ],
  },
)

// ── architecture rules (on when the repository's harness config turns on `fitness`) ──
const FARGS = { ...LOOP_ARGS, pluginRoot: '/plugin', capabilities: { fitness: true } }
const FITNESS_RUN = 'node /plugin/scripts/fitness.mjs run --files'
const noFitness = (prompts) => Object.values(prompts).every((p) => !p.includes('fitness.mjs'))
// The first verification fails, so the fix agent runs too.
const fbuild = (l, p) => (l === 'verify:1.0' ? vfail : qbuild(l, p))

scenarios.push(
  {
    name: 'fitness on — every agent that changes code runs the rules, and Verify treats a mandatory failure as a failure',
    args: FARGS,
    responder: fbuild,
    expect: ({ result, prompts }) => [
      [['implement:1', 'refactor:1', 'implement:1.fix1', 'polish'].every((l) => prompts[l] && prompts[l].includes(FITNESS_RUN)),
        'implement, refactor, the verify fix and polish each run the rules before returning'],
      [/Fix each record with `mandatory: true`/.test(prompts['implement:1']), 'mandatory records must be fixed'],
      [/`mandatory: false` is advice/.test(prompts['implement:1']), 'advisory records never block the engineer'],
      [/Never edit \.masterdevs\/ to make a rule pass/.test(prompts['implement:1']), 'a rule is never weakened to pass'],
      [prompts['verify:1.0'].includes(FITNESS_RUN) && /is a failure: put its `check`/.test(prompts['verify:1.0']),
        'Verify runs the rules and reports a mandatory failure in failures'],
      [/could not run: that goes in `environment`, never counts as passed/.test(prompts['verify:1.0']),
        'a rule that could not run is an environment problem, never a pass'],
      [!prompts['review:reviewer:1'].includes('fitness.mjs'), 'the reviewer judges; the tool already checked'],
      [result.outcome === 'passed', `got ${result.outcome}`],
    ],
  },
  {
    name: 'fitness on with quality — each quality fix batch runs the rules too',
    args: { ...FARGS, capabilities: { fitness: true, quality: true } },
    responder: quality({ evaluate: (l) => l === 'quality:evaluate:1' ? qeval([qf('Q1', 'medium')]) : qeval([]) }),
    expect: ({ prompts }) => [
      [prompts['quality:fix:1.1'] && prompts['quality:fix:1.1'].includes(FITNESS_RUN), 'the quality fix agent runs the rules'],
    ],
  },
  {
    name: 'fitness off — no agent hears of the rules',
    args: { ...FARGS, capabilities: {} },
    responder: fbuild,
    expect: ({ prompts }) => [[noFitness(prompts), 'with the flag off no prompt names the fitness script']],
  },
  {
    name: 'fitness on without pluginRoot — treated as off, since the script cannot be named',
    args: { ...FARGS, pluginRoot: undefined },
    responder: fbuild,
    expect: ({ prompts }) => [[noFitness(prompts), 'no prompt names a script it cannot find']],
  },
)

// ── structural review (on when the repository's harness config turns on `structure`) ──
const SARGS = { ...LOOP_ARGS, pluginRoot: '/plugin', capabilities: { structure: true } }
const STRUCTURE_RUN = 'node /plugin/scripts/structure.mjs diff --base HEAD'
const noStructure = (prompts) => Object.values(prompts).every((p) => !p.includes('structure.mjs'))

scenarios.push(
  {
    name: 'structure on — the reviewer maps the change by unit, high risk first, and still reads the code',
    args: SARGS,
    responder: qbuild,
    expect: ({ result, prompts }) => [
      [prompts['review:reviewer:1'].includes(STRUCTURE_RUN), 'the reviewer runs the structural diff'],
      [/able to break callers, or as not in the plan, is a finding unless the plan justifies it/.test(prompts['review:reviewer:1']),
        'a breaking or unplanned change is a finding'],
      [/It is a map, not the review/.test(prompts['review:reviewer:1']), 'the map never replaces reading the code'],
      [['implement:1', 'refactor:1', 'verify:1.0'].every((l) => !prompts[l].includes('structure.mjs')), 'only the reviewer uses it'],
      [result.outcome === 'passed', `got ${result.outcome}`],
    ],
  },
  {
    name: 'structure off — no agent hears of it',
    args: { ...SARGS, capabilities: {} },
    responder: qbuild,
    expect: ({ prompts }) => [[noStructure(prompts), 'with the flag off no prompt names the structure script']],
  },
  {
    name: 'structure on without pluginRoot — treated as off, since the script cannot be named',
    args: { ...SARGS, pluginRoot: undefined },
    responder: qbuild,
    expect: ({ prompts }) => [[noStructure(prompts), 'no prompt names a script it cannot find']],
  },
)

// ── design conformance (on when the repository's harness config turns on `conformance`) ──
const CARGS = { ...LOOP_ARGS, pluginRoot: '/plugin', capabilities: { conformance: true } }
const CONFORM_RUN = 'node /plugin/scripts/conformance.mjs prepare --run-dir /run --since build'
const cres = (requirement, status, o = {}) => ({ requirement, mandatory: true, status, evidence: ['src/orders.js:3 pages by cursor'], safe: false, ...o })
const conformed = (results = [cres('D1', 'satisfied')], unexpected = []) => ({ judgedAt: 'tree1', results, unexpected })
const withConform = (answer, base = qbuild) => (l, p) => (l === 'conform' ? answer : base(l, p))
const noConformance = (prompts) => Object.values(prompts).every((p) => !p.includes('conformance.mjs'))

scenarios.push(
  {
    name: 'conformance on — an independent reviewer checks the built code against the approved design, after Polish',
    args: CARGS,
    responder: withConform(conformed()),
    expect: ({ result, calls, prompts, agentTypes }) => [
      [prompts.conform.includes(CONFORM_RUN) && prompts.conform.includes('/plugin/references/conformance.md'), 'it prepares the evidence and follows the reference'],
      [agentTypes.conform === 'masterdevs:reviewer', 'the check is independent of the engineer'],
      [!prompts.conform.includes(IMPL_NOTES), "the check must not see the implementer's reasoning"],
      [calls.indexOf('conform') > calls.indexOf('polish'), 'it judges the code as Polish left it'],
      [result.outcome === 'passed' && result.conformance.needsYou.length === 0, `got ${result.outcome}`],
      [result.conformance.judgedAt === 'tree1', 'the answer travels to the skill, which records it'],
    ],
  },
  {
    name: 'conformance on — a mandatory deviation or a change the plan never named needs a person; advice does not',
    args: CARGS,
    responder: withConform(conformed([cres('D1', 'violated', { actual: 'offset paging' }), cres('P.CP3', 'violated', { mandatory: false })],
      [{ id: 'added:api:POST /orders/export', beneficial: true, why: 'customers asked' }])),
    expect: ({ result }) => [
      [result.outcome === 'needs-attention', `got ${result.outcome}`],
      [result.conformance.needsYou.map((x) => x.requirement || x.id).join() === 'D1,added:api:POST /orders/export',
        `only the mandatory deviation and the unexpected change, got ${JSON.stringify(result.conformance.needsYou)}`],
    ],
  },
  {
    name: 'conformance and quality on — a safe deviation joins the first checked quality batch, and is settled there',
    args: { ...CARGS, capabilities: { conformance: true, quality: true } },
    responder: withConform(conformed([cres('D1.C1', 'violated', { safe: true, significance: 'medium', remediation: 'cap the page at 100' }),
      cres('D3', 'not implemented', { safe: false }), cres('D1', 'satisfied')]), quality({ evaluate: () => qeval([]) })),
    expect: ({ result, calls, prompts }) => [
      [calls.indexOf('conform') < calls.indexOf('quality:evaluate:1'), 'conformance runs before the quality stage'],
      [prompts['quality:fix:1.1'].includes('conformance:D1.C1') && prompts['quality:fix:1.1'].includes('cap the page at 100'), 'the safe deviation is a quality finding'],
      [!Object.values(prompts).some((p) => p.includes('conformance:D3')), 'a deviation that is not safe never reaches an engineer'],
      [result.quality.batches[0].status === 'accepted', 'a reviewer who did not write the fix accepted it'],
      [result.conformance.needsYou.map((x) => x.requirement).join() === 'D3', `only the unsafe one is left, got ${JSON.stringify(result.conformance.needsYou)}`],
    ],
  },
  {
    name: 'conformance and quality on — a safe deviation whose fix is not accepted still needs a person',
    args: { ...CARGS, capabilities: { conformance: true, quality: true } },
    responder: withConform(conformed([cres('D1.C1', 'violated', { safe: true })]),
      quality({ evaluate: () => qeval([]), check: (p) => qcheck(p, { resolved: [] }) })),
    expect: ({ result }) => [
      [result.conformance.needsYou.map((x) => x.requirement).join() === 'D1.C1', `got ${JSON.stringify(result.conformance.needsYou)}`],
      [result.outcome === 'needs-attention', `got ${result.outcome}`],
    ],
  },
  {
    name: 'conformance on — no answer from the check is a failure, never a pass',
    args: CARGS,
    responder: withConform(null),
    expect: ({ result }) => [[result.agentFailures.includes('conform') && result.outcome === 'needs-attention', `got ${result.outcome}`]],
  },
  {
    name: 'conformance off — no agent hears of it',
    args: { ...CARGS, capabilities: {} },
    responder: qbuild,
    expect: ({ result, calls, prompts }) => [
      [!calls.includes('conform') && result.conformance === undefined, 'no check and no field with the flag off'],
      [noConformance(prompts), 'no prompt names the conformance script'],
    ],
  },
  {
    name: 'conformance on without pluginRoot — treated as off, since the script cannot be named',
    args: { ...CARGS, pluginRoot: undefined },
    responder: qbuild,
    expect: ({ calls }) => [[!calls.includes('conform'), 'no check it cannot run']],
  },
  {
    name: 'conformance on without a run directory — treated as off, since there is no approved plan to read',
    args: { ...CARGS, runDir: undefined },
    responder: qbuild,
    expect: ({ calls }) => [[!calls.includes('conform'), 'no check without the plan it checks against']],
  },
)

// ── decision review (on when the repository's harness config turns on `decisions`) ──
const RAW_DECISION = { id: 'D1', class: 'required', question: 'Where does an order total live?', why: 'w', existing: 'e',
  options: [{ id: 'A', summary: 'store it on the order row' }, { id: 'B', summary: 'compute it on read' }], recommended: 'A', evidence: [] }
const HANDOFF = [
  { id: 'D1', question: 'Where does an order total live?', class: 'required', state: 'approved', chosen: 'A: store it on the order row',
    constraints: ['one transaction per refund'], notThese: ['B: compute it on read'], verify: 'the totals test' },
  { id: 'D2', question: 'Which cache key?', class: 'delegated', state: 'delegated', constraints: ['expire within a minute'], notThese: [] },
]
const DARGS = { ...PARGS, capabilities: { decisions: true } }
const DBUILD = (decisions) => ({ ...LOOP_ARGS, capabilities: { decisions: true }, approved: { research: RESEARCH, plan: { ...PLAN, decisions } } })

scenarios.push(
  {
    name: 'decisions off — the Architect is not asked for decisions, and the gate has no decisions field',
    args: { ...DARGS, capabilities: {} },
    responder: planCall(PLAN),
    expect: ({ result, prompts }) => [
      [!/Decisions: list in `decisions`/.test(prompts.plan), 'no decision rule with the flag off'],
      [result.decisions === undefined, 'the gate carries no decisions field'],
    ],
  },
  {
    name: 'decisions on — the Architect lists the consequential choices, and the gate counts them by class',
    args: DARGS,
    responder: planCall({ ...PLAN, decisions: [RAW_DECISION, { ...RAW_DECISION, id: 'D2', class: 'inherited', pattern: 'p' }] }),
    expect: ({ result, prompts }) => [
      [/Decisions: list in `decisions`/.test(prompts.plan), 'the Architect is given the decision rule'],
      [/Never ask about a routine detail/.test(prompts.plan), 'routine details are not decisions'],
      [/keep today's behavior as one when it is viable/.test(prompts.plan), 'the status quo is an option'],
      [/`inferred` on a part you did not read/.test(prompts.plan), 'diagrams label what they infer'],
      [/gets `diagrams`: always the recommended option/.test(prompts.plan), 'a decision about flow or layout always draws its recommendation'],
      [/`summary` starts with what it does in plain words/.test(prompts.plan), 'an option says its effect before its code names'],
      [JSON.stringify(result.decisions) === JSON.stringify({ required: 1, inherited: 1 }), `got ${JSON.stringify(result.decisions)}`],
    ],
  },
  {
    name: 'decisions on — a plan sent back for a refuted claim is still asked for its decisions',
    args: DARGS,
    responder: (l) => (l === 'research' ? RESEARCH : l === 'plan' || l === 'plan:revised' ? PLAN
      : l.startsWith('verify-plan') ? claimsBad : null),
    expect: ({ prompts }) => [
      [/Decisions: list in `decisions`/.test(prompts['plan:revised'] || ''), 'the revised plan keeps the decision rule'],
    ],
  },
  {
    name: 'decisions on — the build refuses to start while a required decision is open',
    args: DBUILD([{ ...HANDOFF[0], state: 'proposed', blocking: true }, HANDOFF[1]]),
    responder: qbuild,
    expect: ({ result, calls }) => [
      [result.outcome === 'blocked' && result.reason === 'decisions-unresolved', `got ${result.outcome}/${result.reason}`],
      [JSON.stringify(result.openDecisions) === '["D1"]', `got ${JSON.stringify(result.openDecisions)}`],
      [!calls.some((c) => c.startsWith('implement')), 'no engineer starts'],
    ],
  },
  {
    name: 'decisions on — a plan passed whole, with nobody having reviewed its required decision, does not build',
    args: { ...DBUILD([RAW_DECISION]), approved: { research: RESEARCH, plan: { ...PLAN, decisions: [RAW_DECISION] } } },
    responder: qbuild,
    expect: ({ result }) => [[result.outcome === 'blocked', `got ${result.outcome}`]],
  },
  {
    name: 'decisions on — every build agent gets the approved choices, their constraints, and what not to build',
    args: DBUILD(HANDOFF),
    responder: qbuild,
    expect: ({ result, prompts }) => [
      [/D1 Where does an order total live\? → build A: store it on the order row; constraints: one transaction per refund; do not build: B: compute it on read; verify: the totals test/.test(prompts['implement:1']),
        'the engineer holds to the chosen option'],
      [/D2 Which cache key\? → yours to choose; constraints: expire within a minute/.test(prompts['implement:1']), 'a delegated choice is the engineer\'s, inside its constraints'],
      [/Engineering decisions a person approved[\s\S]*do not build: B: compute it on read/.test(prompts['review:reviewer:1']), 'the reviewer checks the code against the same choices'],
      [result.outcome === 'passed', `got ${result.outcome}`],
    ],
  },
  {
    name: 'decisions off — decisions in a plan change nothing in the build',
    args: { ...DBUILD([{ ...HANDOFF[0], blocking: true }]), capabilities: {} },
    responder: qbuild,
    expect: ({ result, prompts }) => [
      [!/Engineering decisions/.test(prompts['implement:1']), 'no decision text reaches the build'],
      [result.outcome === 'passed', `got ${result.outcome}`],
    ],
  },
)

// ── runner ──────────────────────────────────────────────────────────────────
let failed = 0
for (const s of scenarios) {
  let prompt = ''
  const responder = (label, p) => {
    if (s.capturePrompt && label === s.capturePrompt) prompt = p
    return s.responder(label, p)
  }
  let out
  try {
    out = await drive(s.args, responder)
  } catch (e) {
    // A scenario may assert that the script refuses its input outright.
    if (s.throws && s.throws.test(e.message)) { console.log(`✓ ${s.name}`); continue }
    console.log(`✗ ${s.name}\n    threw: ${e.message}`)
    failed++
    continue
  }
  if (s.throws) {
    console.log(`✗ ${s.name}\n    expected a refusal matching ${s.throws}, but the run completed`)
    failed++
    continue
  }
  // Schema conformance is asserted for every scenario, not opt-in per scenario.
  const checks = [
    [out.schemaErrors.length === 0, `stub/schema mismatch:\n      ${out.schemaErrors.join('\n      ')}`],
    ...s.expect({ ...out, prompt }),
  ]
  const bad = checks.filter(([ok]) => !ok)
  if (bad.length) {
    failed++
    console.log(`✗ ${s.name}`)
    for (const [, msg] of bad) console.log(`    ${msg}`)
    console.log(`    agents: ${out.calls.join(' | ')}`)
  } else {
    console.log(`✓ ${s.name}${VERBOSE ? `\n    ${out.calls.join(' | ')}` : ''}`)
  }
}

console.log(`\n${scenarios.length - failed}/${scenarios.length} scenarios passed`)
process.exit(failed ? 1 : 0)
