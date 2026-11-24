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
  contractSurfaces: [],
}
// What the review page shows first: the picture, one decision for each open question, and (after a
// revision) what each comment changed. The plan and the design contract both carry it.
const REVIEW = {
  title: 'Order totals', today: 'A total is worked out on each page load.', outcome: 'A total is stored once and read.',
  howItWorks: [{ event: 'an order changes', starts: 'the totals job', result: 'the page shows the new total' }],
  diagram: { kind: 'flow', title: 'Who writes a total', caption: 'The job writes; the page reads.',
    nodes: [{ id: 'job', label: 'Totals job', change: 'new' }, { id: 'page', label: 'Order page' }],
    edges: [{ from: 'page', to: 'job', label: 'reads the total of' }] },
  decisions: [{ kind: 'contradiction', question: 'Is a total text or a number?', why: 'Clients parse it.',
    example: 'An order of 12.50: "12.50" or 12.5.',
    choices: [{ label: 'Text', consequence: 'Clients see "12.50"', recommended: true }, { label: 'Number', consequence: 'Clients see 12.5', recommended: false }],
    recommendation: 'Text: it keeps the cents.', sources: [{ where: 'criterion c1', says: 'a string' }, { where: 'the brief', says: 'a number' }],
    affects: ['step 1'] }],
  responses: [],
}
const PLAN = {
  summary: 's', lenses: ['correctness'], review: REVIEW,
  claims: [{ claim: 'only two call sites read the stamp', check: 'grep -c stamp', ifWrong: 'step 2 misses one' }],
  steps: [{ title: 't', intent: 'i', files: ['f.py'], guidance: ['g'],
    reuse: ['extend helpers.py::normalize rather than writing a second one'], acceptance: ['a'],
    tests: [{ name: 'rejects an empty basket', protects: 'c1' }] }],
  batches: [],
}
// A feature that changes a contract: research names the surface, and the Architect states the shape.
const RESEARCH_API = { ...RESEARCH, contractSurfaces: ['api'] }
const DESIGN = {
  summary: 'adds one read endpoint for an order total',
  sections: [{ kind: 'api', name: 'GET /orders/{id}/total', change: 'new', before: '', after: '{ "total": "12.50" }' }],
  failureModes: [{ case: 'the order is deleted during the request', behavior: 'answers 404, never a partial total' }],
  quality: { performance: [], scale: ['reads the order lines in one page, because an order has few lines'], security: [] },
  growth: [{ workflow: 'read one total', driver: 'lines per order', growth: 'linear', evidence: 'one indexed read' }],
  patterns: [{ pattern: 'keyset pagination', appliesTo: 'not needed here: one order, few lines' }],
  research: [{ where: 'orders/views.py::OrderView', finding: 'the read endpoints of an order are methods of this class' }],
  review: REVIEW,
}
const contractOk = { differences: [] }
// The Architect's answer to a refuted claim when the correction is not local: write the whole plan again.
const REWRITE = { rewrite: true, steps: [], claims: [] }
const contractDiff = { differences: [{ item: 'GET /orders/{id}/total', contract: 'total is a string',
  plan: 'step 2 returns a number', soWhat: 'clients that parse the agreed string would break' }] }
// A plan large enough to divide: three steps, two batches.
const step = (title, file) => ({ title, intent: 'i', files: [file], guidance: ['g'], reuse: ['nothing fits'],
  acceptance: ['a'], tests: [] })
const PLAN3 = { ...PLAN,
  steps: [step('add the totals table', 'schema.sql'), step('write the totals job', 'job.py'), step('show totals on the page', 'page.tsx')],
  batches: [{ title: 'storage and job', steps: [1, 2], why: 'works without the page', works: 'totals are stored for every order' },
    { title: 'page', steps: [3], why: 'only reads what batch 1 stores', works: 'the page shows the stored total' }] }
const BATCH1 = { index: 1, count: 2, title: 'storage and job', steps: [1, 2] }
const BATCH2 = { index: 2, count: 2, title: 'page', steps: [3] }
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

const impl = { status: 'done', changedFiles: ['f.py'], notes: 'n', punted: [{ item: 'smell', reason: 'out of scope' }],
  changes: [{ purpose: 'reject an empty basket', why: 'c1 asks for it', step: 1, files: ['f.py'], deviation: '' }],
  tests: [{ file: 'test_f.py', name: 'rejects an empty basket', protects: 'c1', value: 'high', valueWhy: 'the only check of c1' }] }
const refac = { changedFiles: ['f.py'], applied: [], notes: 'n', punted: [{ item: 'dead helper', reason: 'elsewhere' }],
  hygiene: { ran: [], fixed: [], remaining: [] } }
const committed = { sha: 'abc1234', message: 'feat: reject an empty basket', problem: '' }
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
        ? { status: 'blocked', changedFiles: [], notes: 'dead end', tests: [],
            changes: [{ purpose: 'half of the importer', why: 'landed before the dead end', step: 1, files: ['f.py'], deviation: '' }],
            escalations: [{ issue: 'dependency absent', why: 'no path', soWhat: 'the feature cannot ship until this is decided' }], punted: [{ item: 'x', reason: 'y' }] }
        : null,
    expect: ({ result }) => [
      [result.outcome === 'blocked', `outcome should be blocked, got ${result.outcome}`],
      [result.escalations.length === 1, 'the escalation explaining the block must come back'],
      [result.punted.length === 1, 'punts collected before the block must not be lost'],
      [result.changes.length === 1, 'what landed before the dead end must still be reviewable'],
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
    expect: ({ result, calls }) => [
      [calls.filter((c) => c === 'plan:revised').length === 1,
        `a refuted claim must send the plan back exactly once, got ${calls.filter((c) => c === 'plan:revised').length}`],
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
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH_API } },
    responder: (l) => (l === 'plan' ? PLAN3C : l === 'plan:corrected' ? correction() : l === 'check-criteria' ? critOk
      : l === 'check-contract' ? contractOk : l === 'verify-plan:1' ? claimsMixed : l === 'verify-plan:2' ? claimsNewOk : null),
    expect: ({ result, calls, prompts, schemas }) => [
      [calls.filter((c) => c === 'plan:corrected').length === 1 && !calls.includes('plan:revised'), `the whole plan must not be written again — ran ${calls.join(', ')}`],
      [/there are five/.test(prompts['plan:corrected']) && /Return ONLY what changes/.test(prompts['plan:corrected']), 'the Architect is told what is true and asked only for what changes'],
      [!/"review"/.test(prompts['plan:corrected'].split('Previous plan:')[1].split('Return ONLY')[0]), 'the review part is not sent back to be read again'],
      [/\/run\/design\.json/.test(prompts['plan:corrected']), 'a correction is held to the same contract'],
      [schemas['plan:corrected'].required.includes('rewrite') && schemas['plan:corrected'].properties.steps.items.required.includes('number')
        && schemas['plan:corrected'].properties.steps.items.properties.step.required.includes('reuse'), 'a corrected step is a complete step, at a number, and the Architect must say whether the correction is local'],
      [/five call sites read the stamp/.test(prompts['verify-plan:2']) && !/nightly queue/.test(prompts['verify-plan:2']), 'only the new claim is checked again'],
      [/update all five readers of the stamp/.test(prompts['check-contract']) && /add the totals table/.test(prompts['check-contract'])
        && /show totals on the page/.test(prompts['check-contract']) && !/write the totals job/.test(prompts['check-contract']), 'step 2 is replaced; steps 1 and 3 stay'],
      [result.claimChecks.length === 2 && result.claimChecks.every((r) => r.verdict === 'verified') && result.claimChecks.some((r) => /nightly queue/.test(r.claim)),
        `the gate shows the verdict that was kept and the new one, and no refuted claim that is gone — got ${JSON.stringify(result.claimChecks)}`],
      [result.planRevised === true && result.stepCount === 3 && result.batches.length === 2, 'the gate says the plan was corrected; its steps and batches are the same in number'],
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
    name: 'the design contract says what was read to decide it',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH_API : l === 'design' ? DESIGN : null),
    expect: ({ schemas, prompts }) => [
      [schemas.design.required.includes('research') && ['where', 'finding'].every((k) => schemas.design.properties.research.items.required.includes(k)), 'a contract with no research notes is refused'],
      [/Fill `research` as that section defines it/.test(prompts.design), 'the contract prompt asks for the notes'],
      [/\*\*Research notes\.\*\*/.test(ARCHITECT_MD) && /start from its `research`/.test(ARCHITECT_MD), 'architect.md: what the notes hold, and that the plan starts from them'],
    ],
  },
  {
    // The plan agent used to find again about half of the files the design agent had read, and to write a
    // second overview that made the plan page look like the design page.
    name: 'a plan that follows an agreed design starts from its research notes and does not write the overview again',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH_API } },
    responder: (l) => (l === 'plan:corrected' ? REWRITE : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk
      : l === 'check-contract' ? contractOk : claimsBad),
    expect: ({ prompts }) => [
      ...['plan', 'plan:corrected', 'plan:revised'].map((l) =>
        [/Its `research` lists what was already read to decide the contract/.test(prompts[l]) && /read or search again only for what it does not cover/.test(prompts[l]), `${l}: starts from the research notes`]),
      ...['plan', 'plan:revised'].map((l) =>
        [/ALREADY agreed the design contract/.test(prompts[l]) && /Leave `today` and `howItWorks` empty/.test(prompts[l])
          && /never ask again what the contract settled/.test(prompts[l]) && !/what happens today and after, a diagram of the whole change/.test(prompts[l]), `${l}: the review part holds only what the plan adds`]),
      [/A plan that follows an agreed contract does not say it again/.test(ARCHITECT_MD), 'architect.md: the standard for that review part'],
      [/you are asked for a correction, not a new plan/.test(ARCHITECT_MD), 'architect.md: what a refuted claim asks for'],
    ],
  },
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
    // The review part is for the user. The build never reads it, so it must not make a plan "too large".
    name: 'the review part does not count toward the plan size, and the contract check does not read it',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH_API, design: DESIGN } },
    responder: (l) => (l === 'plan' ? { ...PLAN, review: { ...REVIEW, today: 'y'.repeat(60000) } }
      : l === 'check-criteria' ? critOk : l.startsWith('verify-plan') ? claimsOk : l === 'check-contract' ? contractOk : null),
    expect: ({ result, prompts }) => [
      [result.planSize && result.planSize.over === false && result.planSize.chars < 2000,
        `only what the build reads is counted, got ${JSON.stringify(result.planSize)}`],
      [/does not count toward this size/.test(prompts['plan']), 'the Architect is told that the review part is not counted'],
      [prompts['check-contract'] && !/yyyyyyyy/.test(prompts['check-contract']) && /"steps"/.test(prompts['check-contract']),
        'the contract check reads the steps, not the review part'],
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

  // ── the design contract: agreed before the plan, checked after it ──────────
  {
    name: 'a feature that changes a contract stops for design approval before any plan is written',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? { ...RESEARCH_API, openQuestions: [ASSUMED], verifyMethod: { ...RESEARCH.verifyMethod, needs: NEEDS } }
      : l === 'design' ? DESIGN : null),
    expect: ({ result, calls, models, agentTypes, prompts, schemas }) => [
      [result.outcome === 'awaiting-design-approval', `got ${result.outcome}`],
      [['failureModes', 'quality', 'growth', 'patterns'].every((k) => schemas.design.required.includes(k)), 'failure cases, quality, growth and patterns are required answers'],
      [['before', 'after'].every((k) => schemas.design.properties.sections.items.required.includes(k)), 'every surface states its shape before and after'],
      [calls.join(',') === 'research,design', `only research and the contract may run, ran ${calls.join(', ')}`],
      [models.design === 'fable' && agentTypes.design === 'masterdevs:architect', 'the Architect writes the contract on the planning model'],
      [result.designPath === '/run/design.json' && result.sectionCount === 1, 'the stop must say where the contract is and how big'],
      [result.qualityDeviations === 1, `deviations from the defaults are counted, got ${result.qualityDeviations}`],
      [result.assumptions.length === 1 && result.liveCheck.needs.length === NEEDS.length, 'assumptions and live-check needs are shown at this stop too'],
      [/creates or changes: api/.test(prompts.design), 'the Architect must be told which surfaces research found'],
      [/older one/.test(prompts.design), 'the assumed answers must reach the contract'],
      [/"Design contract" section of your instructions/.test(prompts.design) && /ONLY departures\s+from the defaults/.test(prompts.design.replace(/\n/g, ' ')), 'the prompt points at the standard and asks for deviations only'],
      // The standard is stated once, in the definition the design agent loads.
      [/`quality` lists only where the design departs from one/.test(ARCHITECT_MD), 'architect.md must hold the quality defaults'],
      [/No query runs once per item of a list/.test(ARCHITECT_MD) && /Concurrent writers to the same record cannot lose/.test(ARCHITECT_MD)
        && /Every new entry point checks who is calling/.test(ARCHITECT_MD), 'performance, scale and security each need real defaults'],
      [/how that time grows as the volume grows/.test(ARCHITECT_MD), 'architect.md must require the growth statement'],
      [/when two requests arrive at once/.test(ARCHITECT_MD), 'architect.md must require failure and concurrency cases'],
      [/every state it can be in/.test(ARCHITECT_MD) && /the endpoints it calls in `uses`/.test(ARCHITECT_MD), 'architect.md must require component states and the endpoints a hook uses'],
      [/Read the Playbook's `data` catalog and the performance lessons lane/.test(ARCHITECT_MD), 'architect.md must load the baseline patterns'],
      // A workflow's structure is a contract of its own: research can name it, the contract can hold it,
      // and the Architect must say what happens to executions that are already running.
      [schemas.research.properties.contractSurfaces.items.enum.includes('workflow'), 'research must be able to name a changed workflow'],
      [/workflow \(the structure of a workflow/.test(prompts.research.replace(/\s+/g, ' ')), 'research must be told what a workflow surface is'],
      [schemas.design.properties.sections.items.properties.kind.enum.includes('workflow'), 'the contract must have a workflow section'],
      [schemas.design.properties.sections.items.properties.inFlight?.type === 'string', 'a workflow section must be able to say what happens to running executions'],
      [/In `inFlight`, say what happens to executions that are \*\*already running\*\*/.test(ARCHITECT_MD), 'architect.md must require the running-executions answer'],
    ],
  },
  {
    name: 'a feature that changes no contract gets no design step and no contract check',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, calls, prompts, schemas }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [!calls.includes('design') && !calls.includes('check-contract'), `ran ${calls.join(', ')}`],
      [result.designPath === null && result.contractDifferences.length === 0, 'the gate must say there is no contract'],
      [!/DESIGN CONTRACT/.test(prompts.plan), 'the Architect must not be sent to a contract that does not exist'],
      [/contractSurfaces/.test(prompts.research), 'research must be asked which contracts the feature changes'],
      [schemas.research.required.includes('contractSurfaces'), 'and it must be a required answer'],
    ],
  },
  {
    name: 'without a run folder the contract has nowhere to live, so the step is skipped',
    args: { brief: 'b', playbookDir: '/pb' },
    responder: (l) => (l === 'research' ? RESEARCH_API : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, calls }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [!calls.includes('design') && !calls.includes('check-contract'), `ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'the design contract gets no answer — stops and names it',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH_API : null),
    expect: ({ result, calls }) => [
      [result.outcome === 'error' && result.failedAgent === 'design', `got ${result.outcome}/${result.failedAgent}`],
      [calls.join(',') === 'research,design,design (retry 1)', `one retry on the fallback model, ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'the persist fallback also writes the design contract',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', persist: true },
    responder: (l) => (l === 'research' ? RESEARCH_API : l === 'design' ? DESIGN : { written: ['/run/requirements.json', '/run/design.json'] }),
    expect: ({ calls, prompts }) => [
      [calls.includes('persist-artifacts'), `ran ${calls.join(', ')}`],
      [/\/run\/design\.json/.test(prompts['persist-artifacts']) && /GET \/orders/.test(prompts['persist-artifacts']), 'the contract itself must be in the write order'],
    ],
  },
  {
    name: 'after design approval the plan is written against the contract, with no second research pass',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: { ...RESEARCH_API, openQuestions: [ASSUMED] } } },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : l === 'check-contract' ? contractOk : claimsOk),
    expect: ({ result, calls, prompts }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [!calls.includes('research') && !calls.includes('design') && !calls.includes('load-requirements'), `ran ${calls.join(', ')}`],
      [/\/run\/design\.json/.test(prompts.plan) && /must build exactly those shapes/.test(prompts.plan), 'the Architect must plan against the approved contract'],
      [calls.indexOf('check-contract') > calls.indexOf('verify-plan:1'), 'the contract check runs on the final, fact-checked plan'],
      [result.designPath === '/run/design.json', 'the gate must point at the contract'],
      [result.assumptions.length === 1 && /older one/.test(prompts.plan), 'assumptions survive the design stop'],
    ],
  },
  {
    name: 'a session that loaded the skill before the rename sends the requirements under the old name; they are used, not read again',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { refine: RESEARCH_API } },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : l === 'check-contract' ? contractOk : claimsOk),
    expect: ({ result, calls }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [!calls.includes('load-requirements') && !calls.includes('research'), `ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'resuming at the plan with no requirements in hand reads them from the run folder',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan' },
    responder: (l) => (l === 'load-requirements' ? { research: RESEARCH_API } : l.startsWith('plan') ? PLAN
      : l === 'check-criteria' ? critOk : l === 'check-contract' ? contractOk : claimsOk),
    expect: ({ result, calls, prompts }) => [
      [calls[0] === 'load-requirements' && /\/run\/requirements\.json/.test(prompts['load-requirements']), `ran ${calls.join(', ')}`],
      [result.outcome === 'awaiting-plan-approval' && calls.includes('check-contract'), `got ${result.outcome}`],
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
    name: 'where the plan departs from the approved contract, the gate says so',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH_API } },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : l === 'check-contract' ? contractDiff : claimsOk),
    expect: ({ result, prompts, schemas }) => [
      [result.outcome === 'awaiting-plan-approval', 'a difference is the user’s call, not a stop'],
      [result.contractDifferences.length === 1 && /parse the agreed string/.test(result.contractDifferences[0].soWhat), 'the difference and its consequence reach the gate'],
      [/\/run\/design\.json/.test(prompts['check-contract']) && /"intent"/.test(prompts['check-contract']), 'the checker needs the contract file and the whole plan'],
      [/READ-ONLY/.test(prompts['check-contract']) && /empty list is the expected answer/.test(prompts['check-contract']), 'the checker must not invent differences'],
      [schemas['check-contract'].properties.differences.items.required.includes('soWhat'), 'a difference must carry its consequence'],
    ],
  },
  {
    name: 'a contract check that never answered is named, and is not a clean check',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH_API } },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : l === 'check-contract' ? null : claimsOk),
    expect: ({ result }) => [
      [result.outcome === 'awaiting-plan-approval', `got ${result.outcome}`],
      [result.agentFailures.includes('check-contract'), 'the gate must say the check did not happen'],
    ],
  },
  {
    name: 'a revised plan is still held to the contract',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH_API } },
    responder: (() => {
      let n = 0
      return (l) => (l === 'plan:corrected' ? REWRITE : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : l === 'check-contract' ? contractOk
        : (++n === 1 ? claimsBad : claimsOk))
    })(),
    expect: ({ calls, prompts }) => [
      [calls.includes('plan:revised'), `ran ${calls.join(', ')}`],
      [/\/run\/design\.json/.test(prompts['plan:revised']), 'the revision must be planned against the same contract'],
      [/`batches`/.test(prompts['plan:revised']) && /`tests`/.test(prompts['plan:revised']), 'a revision must keep the plan shape rules'],
    ],
  },
  {
    name: 'the plan carries a test plan and a batch proposal, and the gate shows the split',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l.startsWith('plan') ? PLAN3 : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, prompts, schemas }) => [
      [result.batches.length === 2 && result.batches[0].steps.join() === '1,2', 'the proposed split must reach the gate'],
      [/`summary`/.test(prompts.plan) && /`tests`/.test(prompts.plan) && /`batches`/.test(prompts.plan), 'the prompt must ask for all three parts'],
      [/someone who did not write the plan/.test(ARCHITECT_MD), 'architect.md: the summary is for an outside reviewer'],
      [/can be verified without the batches after it/.test(ARCHITECT_MD) && /a small plan cut into batches/.test(ARCHITECT_MD), 'architect.md: when to split and when not to'],
      [/each with what it `protects`/.test(ARCHITECT_MD), 'architect.md: each planned test states what it protects'],
      [/The repository's conventions are not yours to change/.test(ARCHITECT_MD), 'architect.md: plan inside the repository’s own conventions'],
      [/apply \*\*every\*\* one/.test(ARCHITECT_MD), 'architect.md: review comments are all applied'],
      [schemas.plan.required.includes('batches') && schemas.plan.properties.steps.items.required.includes('tests'), 'both are required answers'],
      [schemas.plan.properties.steps.items.properties.tests.items.required.includes('protects'), 'a planned test without a reason is refused'],
    ],
  },
  // ── written for review: a picture, one decision for each question ──────────
  {
    name: 'the plan and the design contract must each carry the review part, and are told how to write it',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH_API : l === 'design' ? DESIGN : null),
    expect: ({ schemas, prompts }) => {
      const review = schemas.design.properties.review
      const decision = review.properties.decisions.items
      return [
        [schemas.design.required.includes('review'), 'a contract with no review part is refused'],
        [['title', 'today', 'outcome', 'howItWorks', 'diagram', 'decisions', 'responses'].every((k) => review.required.includes(k)), 'every part of the first screen is asked for'],
        [['kind', 'question', 'why', 'example', 'choices', 'recommendation'].every((k) => decision.required.includes(k)), 'a decision states its question, why, an example, its choices and a recommendation'],
        [['label', 'consequence', 'recommended'].every((k) => decision.properties.choices.items.required.includes(k)), 'a choice says what follows from it'],
        [review.properties.diagram.required.includes('nodes') && review.properties.diagram.properties.edges.items.required.includes('label'), 'every arrow in a diagram says what it does'],
        [['to', 'disposition', 'changed', 'where', 'open'].every((k) => review.properties.responses.items.required.includes(k)), 'an answer to a comment says what changed, where, and what is open'],
        [/"Written for review" section of your instructions/.test(prompts.design) && /never choose a side without saying so/.test(prompts.design), 'the contract prompt points at the standard'],
        [/## Written for review/.test(ARCHITECT_MD) && /write the rest of the document on that choice/.test(ARCHITECT_MD), 'architect.md: the standard is stated where the Architect loads it'],
        [/Quote both in `sources`/.test(ARCHITECT_MD) && /A diagram, always/.test(ARCHITECT_MD), 'architect.md: contradictions and the diagram'],
      ]
    },
  },
  {
    name: 'the plan prompt asks for the review part, and so does a revision after a refuted claim',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l, n) => (l === 'research' ? RESEARCH : l === 'plan:corrected' ? REWRITE : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk
      : l.startsWith('verify-plan') ? claimsBad : null),
    expect: ({ schemas, prompts }) => [
      [schemas.plan.required.includes('review'), 'a plan with no review part is refused'],
      [schemas.plan.properties.batches.items.required.includes('works'), 'a batch says what works when it is complete'],
      [/"Written for review" section of your instructions/.test(prompts.plan), 'the plan prompt points at the standard'],
      [/what happens today and after, a diagram of the whole change/.test(prompts.plan) && !/ALREADY agreed/.test(prompts.plan), 'with no contract, the plan carries the whole first screen'],
      [/"Written for review" section of your instructions/.test(prompts['plan:revised']) && /bring `review` in line/.test(prompts['plan:revised']), 'a revised plan keeps its review part true'],
      [/what works when the batch is complete/.test(ARCHITECT_MD), 'architect.md: a batch leads with its outcome'],
    ],
  },
  // ── review comments at the design and plan stops ──────────────────────────
  {
    name: 'comments on the design contract send it back to the Architect, and the run stops for another look',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'design', approved: { research: RESEARCH_API },
      comments: ['return the total as a whole number of cents'] },
    responder: (l) => (l === 'design:revised' ? DESIGN : null),
    expect: ({ result, calls, prompts }) => [
      [calls.join(',') === 'design:revised', `only the contract is rewritten, ran ${calls.join(', ')}`],
      [result.outcome === 'awaiting-design-approval', `the user looks again before any plan, got ${result.outcome}`],
      [/whole number of cents/.test(prompts['design:revised']), 'the comment must reach the Architect'],
      [/JSON file \/run\/design\.json\. Read it first/.test(prompts['design:revised']), 'the Architect revises the version the user reviewed'],
      [/COMPLETE revised contract/.test(prompts['design:revised']) && /never drop one silently/.test(prompts['design:revised']), 'the whole contract comes back, and no comment is dropped'],
      [/Answer each one in `review\.responses`/.test(prompts['design:revised']), 'each comment gets an answer the user can follow'],
      [/keep each saved decision with its `answer`/.test(prompts['design:revised']) && /`invalidated`/.test(prompts['design:revised']), 'a saved decision is kept, and a broken one is flagged'],
      [/\*\*`review\.responses`\*\* has one entry for each comment and each saved decision/.test(ARCHITECT_MD) && /set `invalidated` on that decision/.test(ARCHITECT_MD), 'architect.md: how a revision is made easy to follow'],
      [/no approve and no reject/.test(ARCHITECT_MD), 'architect.md: the page sends comments, not a verdict'],
    ],
  },
  {
    name: 'a revised contract is asked for where the feature has none — refused',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'design', approved: { research: RESEARCH }, comments: ['x'] },
    responder: () => null,
    throws: /startFrom: 'design' needs a run folder and requirements that name a contract surface/,
    expect: () => [],
  },
  {
    name: 'comments on the plan reach the Architect together with the plan they were made on',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run', startFrom: 'plan', approved: { research: RESEARCH },
      comments: ['build the importer before the page'] },
    responder: (l) => (l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ result, prompts }) => [
      [result.outcome === 'awaiting-plan-approval', `the revised plan goes back through the gate, got ${result.outcome}`],
      [/importer before the page/.test(prompts.plan) && /JSON file \/run\/plan\.json\. Read it first/.test(prompts.plan), 'the Architect revises the reviewed plan'],
      [/COMPLETE revised plan/.test(prompts.plan), 'the whole plan comes back'],
      [/Answer each one in `review\.responses`/.test(prompts.plan), 'each comment on the plan gets an answer'],
    ],
  },
  {
    name: 'a first contract and a first plan are told nothing about a review',
    args: { brief: 'b', playbookDir: '/pb', runDir: '/run' },
    responder: (l) => (l === 'research' ? RESEARCH : l.startsWith('plan') ? PLAN : l === 'check-criteria' ? critOk : claimsOk),
    expect: ({ prompts }) => [[!/has REVIEWED/.test(prompts.plan), 'no review has happened yet']],
  },
  // ── batches: one call per slice of the plan ────────────────────────────────
  {
    name: 'a batch builds only its own steps',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH1 },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [/add the totals table/.test(prompts['implement:1']) && /write the totals job/.test(prompts['implement:1']), 'the batch’s steps must be there'],
      [!/show totals on the page/.test(prompts['implement:1']), 'a later batch’s step must not be handed over'],
      [/batch 1 of 2 \("storage and job"\)/.test(prompts['implement:1']) && /do\s+not start them/.test(prompts['implement:1'].replace(/\n/g, ' ')), 'the engineer must know where the batch ends'],
      [/2\. write the totals job/.test(prompts['implement:1']), 'steps keep the plan’s own numbers'],
      [result.batch && result.batch.index === 1 && result.batch.count === 2, 'the result must say which batch it is'],
      [!/show totals on the page/.test(prompts['refactor:1']), 'the refactor scope is the batch too'],
    ],
  },
  {
    name: 'a later batch keeps its step numbers',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH2 },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ prompts }) => [
      [/3\. show totals on the page/.test(prompts['implement:1']), 'step 3 must still be called step 3'],
      [!/add the totals table/.test(prompts['implement:1']), 'an earlier batch’s step must not be rebuilt'],
      [/already built and committed/.test(prompts['implement:1']), 'the engineer must know earlier batches exist'],
    ],
  },
  {
    name: 'a batch that names a step the plan does not have is refused',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: { index: 1, count: 2, title: 'x', steps: [2, 7] } },
    responder: () => null,
    throws: /names step\(s\) 7, but the plan has steps 1 to 3/,
    expect: () => [],
  },
  {
    name: 'a batch that is not the last owes no live check, and may defer criteria to a later one',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH1 },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
      : l.startsWith('verify') ? { ...vpass, ranLive: false, notYet: [{ criterion: 'c1', why: 'needs the page from batch 2' }] }
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [result.outcome === 'passed', `a verified partial build is passed, got ${result.outcome}`],
      [result.notYet.length === 1, 'the deferred criterion must be reported, not lost'],
      [/goes in `notYet`/.test(prompts['verify:1.0']) && /does not make `passed`\s+false/.test(prompts['verify:1.0'].replace(/\n/g, ' ')), 'Verify must be told how to treat a criterion a later batch satisfies'],
    ],
  },
  {
    name: 'the last batch owes the live check, and defers nothing',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH2 },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
      : l.startsWith('verify') ? { ...vpass, ranLive: false } : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [result.outcome === 'not-proven', `the finished feature was never exercised, got ${result.outcome}`],
      [!/`notYet`/.test(prompts['verify:1.0']), 'nothing may be deferred from the last batch'],
    ],
  },
  {
    name: 'review comments rework the built batch: the comments are applied, not the plan',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH1, revisions: ['name the column total_cents'] },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [/Apply ONLY these approved revisions/.test(prompts['implement:1']) && /total_cents/.test(prompts['implement:1']), 'the engineer applies the comment'],
      [/the user's comments from reviewing this work/.test(prompts['implement:1']), 'the engineer must know whose words these are'],
      [!/Implement this plan/.test(prompts['implement:1']), 'the plan must not be built a second time'],
      [/verified clean in an earlier round/.test(prompts['verify:1.0']), 'verification is scoped to the rework'],
      [/Review ONLY what changed since then/.test(prompts['review:reviewer:1']), 'review is scoped to the rework'],
      [/fix 1 of 1/.test(prompts['implement:1']) || !/step 1 of/.test(prompts['implement:1']), 'progress markers follow the comments, not the plan steps'],
      [result.rework === true, 'the result must say this was a rework'],
    ],
  },
  {
    name: 'a comment on an earlier batch reaches the engineer of the next one',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH2, forward: ['show totals in the account currency'] },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [/Implement this plan/.test(prompts['implement:1']) && /account currency/.test(prompts['implement:1']), 'the plan is built, with the comment added'],
      [/the user's comment wins/.test(prompts['implement:1']) && /`deviation`/.test(prompts['implement:1']), 'the comment outranks the plan and is recorded as a deviation'],
      [result.rework === false, 'a forwarded comment is not a rework'],
    ],
  },
  // ── the change record: what the user reviews ──────────────────────────────
  {
    name: 'every engineer is asked for a change record, and the result carries it',
    args: LOOP_ARGS,
    responder: (() => {
      let v = 0
      const fixed = { ...impl,
        changes: [{ purpose: 'accept a basket of one', why: 'verification failed on it', step: 0, files: ['f.py'], deviation: 'the plan missed this case' }],
        tests: [{ file: 'test_f.py', name: 'rejects an empty basket', protects: 'c1', value: 'medium', valueWhy: 'now shared with a second test' },
          { file: 'test_f.py', name: 'accepts a basket of one', protects: 'the off-by-one risk', value: 'high', valueWhy: 'caught the failure' }] }
      return (l) => /^implement:1$/.test(l) ? impl : l.includes('.fix') ? fixed
        : l === 'polish' ? { ...impl, changes: [{ purpose: 'clearer error text', why: 'a reviewer asked', step: 1, files: ['f.py'], deviation: '' }], tests: [] }
        : l.startsWith('refactor') ? { ...refac, applied: ['merged two guards (branching)'] }
        : l.startsWith('verify') ? (++v === 1 ? vfail : { ...vpass, results: [{ name: 'c1', passed: true }] })
        : l.startsWith('review') ? find(['low']) : iter({ polish: ['clearer error text'] })
    })(),
    expect: ({ result, prompts, schemas }) => [
      [['changes', 'tests'].every((k) => schemas['implement:1'].required.includes(k)), 'the record is a required part of an engineer’s answer'],
      [['why', 'deviation'].every((k) => schemas['implement:1'].properties.changes.items.required.includes(k)), 'a change without its reason or its deviation is refused'],
      [['protects', 'value'].every((k) => schemas['implement:1'].properties.tests.items.required.includes(k)), 'a test without what it protects or its worth is refused'],
      [schemas['refactor:1'].required.includes('hygiene'), 'the tool report is a required part of the refactor answer'],
      [result.changes.length === 3, `one entry per purpose across build, fix and polish, got ${result.changes.length}`],
      [result.changes.some((c) => c.deviation), 'a departure from the plan must survive into the record'],
      [result.tests.length === 2, `a test reported twice is listed once, got ${result.tests.length}`],
      [result.tests.find((t) => t.name === 'rejects an empty basket').value === 'medium', 'the newest estimate of a test replaces the older one'],
      [['implement:1', 'implement:1.fix1', 'polish'].every((l) => /change record your instructions describe/.test(prompts[l])), 'all three engineers must be asked'],
      // The standard is stated once, in the definition every engineer loads.
      [/one entry per \*\*purpose\*\*, not per file/.test(ENGINEER_MD) && /never leave a difference out/.test(ENGINEER_MD), 'engineer.md: changes by purpose, with every deviation'],
      [/better deleted than listed/.test(ENGINEER_MD) && /Every test protects something you can name/.test(ENGINEER_MD), 'engineer.md: a test states what it protects'],
      [/Arrange, act, assert/.test(ENGINEER_MD) && /Never weaken a test to make something pass/.test(ENGINEER_MD), 'engineer.md: test shape, and no weakened tests'],
      [/follows the naming, layout and structure already there/.test(ENGINEER_MD), 'engineer.md: the repository’s conventions win'],
      [/read that file, and work from it/.test(ENGINEER_MD) && !/There is no plan file on disk/.test(ENGINEER_MD), 'engineer.md must not deny the one plan file the prompt names'],
      [result.refactors.length === 1, 'refactors are part of the record'],
      [result.results.some((r) => r.name === 'c1' && r.passed), 'the newest verdict per criterion is part of the record'],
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
    args: { ...LOOP_ARGS, pluginRoot: '/plugin', base: 'abc123', batch: undefined },
    responder: (l) => l.startsWith('implement') ? impl
      : l.startsWith('refactor') ? { ...refac, hygiene: { ran: ['lint', 'format'], fixed: ['format: 2 files'], remaining: ['lint: unused import in f.py'] } }
      : l.startsWith('verify') ? vpass : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [/node \/plugin\/scripts\/hygiene\.mjs --fix --json --base abc123 --out \/run\/hygiene\.json/.test(prompts['refactor:1']), 'the exact command must be given'],
      [/NEVER\s+weaken, skip or delete a test/.test(prompts['refactor:1'].replace(/\n/g, ' ')) && /never restyle code no tool complained\s+about/.test(prompts['refactor:1'].replace(/\n/g, ' ')), 'the tool run must not become a licence to rewrite'],
      [/\/run\/hygiene\.json/.test(prompts['review:reviewer:1']) && /`review\.over` and `review\.sample`/.test(prompts['review:reviewer:1']), 'the reviewer reads the flagged functions and the sample'],
      [/Security, performance and correctness still cover the whole change/.test(prompts['review:reviewer:1']), 'the sample narrows one lens only'],
      [/git diff abc123/.test(prompts['review:reviewer:1']), 'the reviewer is told where the work started'],
      [result.hygiene.ran.length === 2 && result.hygiene.remaining.length === 1 && result.hygienePath === '/run/hygiene.json', 'the tool results reach the change review'],
      [result.base === 'abc123', 'the starting point is echoed for the change review'],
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
  {
    name: 'each batch keeps its own tool report',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH2, pluginRoot: '/plugin' },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result }) => [[result.hygienePath === '/run/hygiene-b2.json', `got ${result.hygienePath}`]],
  },
  // ── the approved contract follows the work into the build ─────────────────
  {
    name: 'the engineer builds to the contract, the reviewer checks against it, and Verify measures growth',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH_API, plan: PLAN } },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
      : l.startsWith('verify') ? { ...vpass, growth: [{ workflow: 'read one total', measured: '4 ms at 10 lines, 38 ms at 100', holds: true }] }
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [/\/run\/design\.json/.test(prompts['implement:1']), 'the engineer must be pointed at the contract'],
      [/\/run\/design\.json/.test(prompts['review:reviewer:1']) && /is a finding/.test(prompts['review:reviewer:1']), 'the reviewer must hold the code to it'],
      [/two clearly\s+different data volumes/.test(prompts['verify:1.0'].replace(/\n/g, ' ')) && /grows faster than stated IS a failure/.test(prompts['verify:1.0']), 'Verify must measure the growth the contract states'],
      [result.growthChecks.length === 1 && result.growthChecks[0].holds, 'the measurement reaches the result'],
    ],
  },
  {
    name: 'with no contract nothing is said about one, and no growth measurement is asked',
    args: LOOP_ARGS,
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, prompts }) => [
      [!/design\.json/.test(prompts['implement:1'] + prompts['review:reviewer:1'] + prompts['verify:1.0']), 'no agent may be sent to a missing file'],
      [result.growthChecks.length === 0, 'nothing was measured'],
    ],
  },
  {
    name: 'growth is measured once, not again after every fix',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH_API, plan: PLAN } },
    responder: (() => {
      let v = 0
      return (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac
        : l.startsWith('verify') ? (++v === 1 ? vfail : vpass) : l.startsWith('review') ? find([]) : iter({})
    })(),
    expect: ({ prompts }) => [
      [/data volumes/.test(prompts['verify:1.0']), 'the first pass measures'],
      [!/data volumes/.test(prompts['verify:1.1']), 'the re-check after a fix does not'],
    ],
  },
  // ── committing a verified batch ────────────────────────────────────────────
  {
    name: 'a clean batch is committed when the caller asks, as a new commit of its own files',
    args: { ...LOOP_ARGS, approved: { research: RESEARCH, plan: PLAN3 }, batch: BATCH1, commit: true },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : l === 'commit' ? committed : iter({}),
    expect: ({ result, calls, prompts }) => [
      [calls[calls.length - 1] === 'commit', `the commit is the last thing a batch does, ran ${calls.join(', ')}`],
      [result.commit.sha === 'abc1234' && result.outcome === 'passed', 'the result names the commit'],
      [/- f\.py/.test(prompts.commit) && /stage\s+nothing else/.test(prompts.commit.replace(/\n/g, ' ')), 'only this work’s files may be staged'],
      [/Do NOT amend, rebase, push, or skip hooks/.test(prompts.commit), 'the commit must be new, local and hook-checked'],
      [/reject an empty basket/.test(prompts.commit) && /batch 1 of 2/.test(prompts.commit), 'the message is built from the change record'],
    ],
  },
  {
    name: 'work that still needs the user is never committed',
    args: { ...LOOP_ARGS, commit: true },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find(['high']) : iter({ conflicts: [{ finding: 'adds a table', conflictsWith: 'the plan forbids a new table' }] }),
    expect: ({ result, calls }) => [
      [result.outcome === 'needs-attention', `got ${result.outcome}`],
      [!calls.includes('commit') && result.commit === null, `ran ${calls.join(', ')}`],
    ],
  },
  {
    name: 'nothing is committed unless the caller asks',
    args: LOOP_ARGS,
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : iter({}),
    expect: ({ result, calls }) => [[!calls.includes('commit') && result.commit === null, `ran ${calls.join(', ')}`]],
  },
  {
    name: 'a commit the hooks refused is reported with its reason',
    args: { ...LOOP_ARGS, commit: true },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : l === 'commit' ? { sha: '', message: '', problem: 'the pre-commit hook failed on formatting' } : iter({}),
    expect: ({ result }) => [
      [result.commit.sha === '' && /pre-commit hook/.test(result.commit.problem), 'the reason must reach the caller'],
    ],
  },
  {
    name: 'a commit that got no answer is named',
    args: { ...LOOP_ARGS, commit: true },
    responder: (l) => l.startsWith('implement') ? impl : l.startsWith('refactor') ? refac : l.startsWith('verify') ? vpass
      : l.startsWith('review') ? find([]) : l === 'commit' ? null : iter({}),
    expect: ({ result }) => [[result.commit === null && result.agentFailures.includes('commit'), `got ${result.agentFailures.join(', ')}`]],
  },
]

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
